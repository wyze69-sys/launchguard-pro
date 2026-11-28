// LaunchGuard Pro — fact-class cache (LAUNCHGUARD_PRO_PREP.md §10.4).
//
// Watch mode (§1(e)) cannot afford a full rescan per run. Facts are
// classified by how they change, and each class gets different cache
// semantics:
//
//   immutable — creation facts, extensions, curve identity, program id,
//               decimals. These are fixed when the mint is created and
//               (per §10.4) are cached FOREVER: a stored value is always
//               served, never expires inside this cache.
//   volatile  — supply, holders, pool state / liquidity. These change
//               constantly, so the cache NEVER serves them: `put`
//               retains nothing (returns false) and `get` always
//               misses. Callers always re-read them from the chain.
//               The class exists so call sites can ask uniformly and
//               get an honest "re-read it" answer, never a stale fact
//               dressed up as fresh.
//   cursor    — signature-cursor state for history walks (U3/U4/U6).
//               Not a fact value: per mint + stream, the cache stores
//               the newest signature a walker has processed, and
//               `advanceCursor` moves it forward so a later walk only
//               walks NEW signatures. This step ships the storage and
//               the advance API only — no walkers.
//
// The cache is keyed per mint + fact class (+ a caller-chosen fact key
// inside the class) and is transport-agnostic: it knows nothing about
// RPC, endpoints, or fetch. It is an in-memory store; `snapshot()` /
// `restoreFactCache()` serialize it to plain JSON so a watch process
// can persist it between runs.

/** The three fact classes of §10.4. */
export const FACT_CLASS = Object.freeze({
  IMMUTABLE: "immutable",
  VOLATILE: "volatile",
  CURSOR: "cursor",
});

/**
 * Which class a named fact belongs to. Names not listed here are
 * unknown facts: `classOfFact` returns null and the cache refuses to
 * store them under a guessed class.
 */
export const FACT_CLASS_BY_NAME = Object.freeze({
  // immutable
  creation: FACT_CLASS.IMMUTABLE,
  extensions: FACT_CLASS.IMMUTABLE,
  curveIdentity: FACT_CLASS.IMMUTABLE,
  programId: FACT_CLASS.IMMUTABLE,
  decimals: FACT_CLASS.IMMUTABLE,
  // volatile
  supply: FACT_CLASS.VOLATILE,
  holders: FACT_CLASS.VOLATILE,
  poolState: FACT_CLASS.VOLATILE,
  liquidity: FACT_CLASS.VOLATILE,
  authorities: FACT_CLASS.VOLATILE,
  // cursor-managed (stored via advanceCursor, not put/get)
  signatures: FACT_CLASS.CURSOR,
  history: FACT_CLASS.CURSOR,
});

/** @returns {"immutable"|"volatile"|"cursor"|null} */
export function classOfFact(factName) {
  return Object.prototype.hasOwnProperty.call(FACT_CLASS_BY_NAME, factName)
    ? FACT_CLASS_BY_NAME[factName]
    : null;
}

function assertMint(mint) {
  if (typeof mint !== "string" || mint.length === 0) {
    throw new TypeError("factcache: mint must be a non-empty string");
  }
}

function assertValueClass(cls) {
  if (cls !== FACT_CLASS.IMMUTABLE && cls !== FACT_CLASS.VOLATILE) {
    throw new TypeError(
      `factcache: put/get class must be "immutable" or "volatile" (cursor state uses advanceCursor/getCursor), got ${JSON.stringify(cls)}`,
    );
  }
}

/**
 * Create an empty fact cache.
 * @returns {{
 *   put(mint: string, cls: string, key: string, value: unknown): boolean,
 *   get(mint: string, cls: string, key: string): unknown,
 *   has(mint: string, cls: string, key: string): boolean,
 *   getCursor(mint: string, stream: string): ({signature: string, slot: number|null}|null),
 *   advanceCursor(mint: string, stream: string, signature: string, slot?: number|null): {signature: string, slot: number|null},
 *   snapshot(): object,
 * }}
 * `put` returns true when the value was retained (immutable class),
 * false when it was deliberately not retained (volatile class).
 */
export function createFactCache(seed = null) {
  // mint -> { immutable: Map<key, value>, cursors: Map<stream, {signature, slot}> }
  const byMint = new Map();

  const entryFor = (mint) => {
    let entry = byMint.get(mint);
    if (!entry) {
      entry = { immutable: new Map(), cursors: new Map() };
      byMint.set(mint, entry);
    }
    return entry;
  };

  if (seed && typeof seed === "object") {
    for (const [mint, data] of Object.entries(seed.mints ?? {})) {
      const entry = entryFor(mint);
      for (const [key, value] of Object.entries(data.immutable ?? {})) {
        entry.immutable.set(key, value);
      }
      for (const [stream, cursor] of Object.entries(data.cursors ?? {})) {
        if (cursor && typeof cursor.signature === "string") {
          entry.cursors.set(stream, {
            signature: cursor.signature,
            slot: typeof cursor.slot === "number" ? cursor.slot : null,
          });
        }
      }
    }
  }

  return {
    put(mint, cls, key, value) {
      assertMint(mint);
      assertValueClass(cls);
      if (typeof key !== "string" || key.length === 0) {
        throw new TypeError("factcache: key must be a non-empty string");
      }
      // Volatile facts are always re-read: retaining them would let a
      // caller serve a stale supply/holder/pool fact as if fresh.
      if (cls === FACT_CLASS.VOLATILE) return false;
      entryFor(mint).immutable.set(key, value);
      return true;
    },

    get(mint, cls, key) {
      assertMint(mint);
      assertValueClass(cls);
      if (cls === FACT_CLASS.VOLATILE) return undefined; // always a miss: re-read
      return byMint.get(mint)?.immutable.get(key);
    },

    has(mint, cls, key) {
      assertMint(mint);
      assertValueClass(cls);
      if (cls === FACT_CLASS.VOLATILE) return false;
      return byMint.get(mint)?.immutable.has(key) ?? false;
    },

    /** The stored cursor for a mint's history stream, or null. */
    getCursor(mint, stream) {
      assertMint(mint);
      const cursor = byMint.get(mint)?.cursors.get(stream);
      return cursor ? { ...cursor } : null;
    },

    /**
     * Advance a mint's history-stream cursor to a newer signature.
     * Monotonic by slot when both the stored and the incoming cursor
     * carry one: an older-slot signature never moves the cursor
     * backwards. A slot-less advance always replaces (the caller is
     * asserting order). Returns the cursor now stored.
     */
    advanceCursor(mint, stream, signature, slot = null) {
      assertMint(mint);
      if (typeof signature !== "string" || signature.length === 0) {
        throw new TypeError("factcache: cursor signature must be a non-empty string");
      }
      const cleanSlot =
        typeof slot === "number" && Number.isInteger(slot) && slot >= 0 ? slot : null;
      const entry = entryFor(mint);
      const existing = entry.cursors.get(stream);
      if (
        existing &&
        existing.slot !== null &&
        cleanSlot !== null &&
        cleanSlot < existing.slot
      ) {
        return { ...existing }; // never move backwards
      }
      const next = { signature, slot: cleanSlot };
      entry.cursors.set(stream, next);
      return { ...next };
    },

    /** Plain-JSON snapshot of everything stored (immutable + cursors). */
    snapshot() {
      // Build `mints` with Object.fromEntries (as for the sub-objects
      // below), NOT plain assignment into {}: assigning the key
      // "__proto__" on a plain object sets its prototype instead of
      // creating an own property, so that mint would silently vanish
      // from the snapshot (L6-1). fromEntries defines own properties
      // for arbitrary string keys while keeping the same JSON shape.
      const mints = Object.fromEntries(
        [...byMint].map(([mint, entry]) => [
          mint,
          {
            immutable: Object.fromEntries(entry.immutable),
            cursors: Object.fromEntries(
              [...entry.cursors].map(([stream, c]) => [stream, { ...c }]),
            ),
          },
        ]),
      );
      return { version: 1, mints };
    },
  };
}

/** Rebuild a cache from a `snapshot()` object (e.g. parsed from disk). */
export function restoreFactCache(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || snapshot.version !== 1) {
    throw new TypeError("factcache: snapshot must be a version-1 fact-cache snapshot");
  }
  return createFactCache(snapshot);
}
