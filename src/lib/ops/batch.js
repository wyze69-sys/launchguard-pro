// LaunchGuard Pro — batch scanning (LAUNCHGUARD_PRO_PREP.md §1(e),
// §10.3, §10.4; contract docs/JSON_CONTRACT_V1.md).
//
// Batch runs the SAME single-scan path as the gate tier — gate.js
// runGate over batchfetch.js fetchGateFacts over the frozen scorer —
// for a list of mints. There is no second scan implementation here:
// this module adds only orchestration around runGate:
//
//   - a concurrency limiter (default 2 scans in flight),
//   - exponential backoff + jitter when a scan comes back
//     `rate_limited` (the house 429 pattern, extended per §1(e)),
//   - a short-TTL fact cache (default 60 s, §10.3): a repeat mint
//     inside the window replays the original report object, whose
//     `data_as_of` stays the ORIGINAL observation time — a cached row
//     is never freshened,
//   - per-mint failure isolation: one bad mint (including a locally
//     invalid address) is one typed error row in contract shape,
//     never a failed batch,
//   - input-order results with an `onRow` streaming callback fired
//     as each mint completes, so a killed run keeps finished rows,
//     plus an `onOrderedRow` callback that streams the longest
//     completed IN-ORDER prefix (see runBatch): the CLI writes batch
//     NDJSON through it, so stdout is both streamed and input-ordered,
//   - calls-used accounting, counted at the transport layer,
//   - the §10.4 public-RPC refusal: on a public endpoint the batch
//     refuses UP FRONT, before any fetch, with `public_rpc_refused`.
//
// CLI surface (wired by a later integration step; documented in
// validation/step9-watch-batch.md):
//   launchguard-pro batch [mints.txt] [--concurrency 2]
//     [--cache-ttl <seconds>] [--policy <file>] [--preset <name>]
//   Exit codes: 0 = batch completed (per-mint errors are rows),
//   2 = batch-level error (public_rpc_refused / bad input).

import {
  runGate,
  classifyEndpoint,
  resolvePolicy,
  GateError,
  buildErrorObject,
  SCHEMA_VERSION,
} from "../scoring/gate.js";
import { fetchGateFacts } from "../chain/batchfetch.js";

export const DEFAULT_CONCURRENCY = 2;
export const DEFAULT_CACHE_TTL_MS = 60_000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_BACKOFF_BASE_MS = 500;

const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Wrap a transport so every RPC call through it is counted.
 * @returns {{transport: object, callsUsed: () => number}}
 */
export function createCountingTransport(transport) {
  let count = 0;
  return {
    transport: {
      async call(method, params) {
        count += 1;
        return transport.call(method, params);
      },
    },
    callsUsed: () => count,
  };
}

/**
 * Scan one mint through the gate path with 429 backoff.
 * Never throws for expected failures: runGate already converts them
 * to typed error objects; this loop only retries `rate_limited`.
 * @returns {Promise<{output: object, exitCode: number, headline: string, attempts: number}>}
 */
export async function scanMintWithBackoff(mint, ctx) {
  const {
    transport,
    endpoint = null,
    cluster = "mainnet-beta",
    policy,
    policySource,
    blacklist = new Set(),
    cache = null,
    maxRetries = DEFAULT_MAX_RETRIES,
    backoffBaseMs = DEFAULT_BACKOFF_BASE_MS,
    sleep = sleepDefault,
    random = Math.random,
    now = Date.now,
  } = ctx;
  let attempt = 0;
  for (;;) {
    attempt += 1;
    const res = await runGate(mint, {
      transport,
      endpoint,
      cluster,
      policy,
      policySource,
      blacklist,
      now,
      fetchFacts: (m, opts) => fetchGateFacts(m, { transport: opts.transport, cache }),
    });
    const kind = res.output?.error?.kind;
    if (kind !== "rate_limited" || attempt > maxRetries) {
      return { ...res, attempts: attempt };
    }
    // Exponential backoff + jitter (house pattern, §1(e) extension).
    const delay = backoffBaseMs * 2 ** (attempt - 1) + Math.floor(random() * backoffBaseMs);
    await sleep(delay);
  }
}

/**
 * Run a batch scan over a list of mints.
 *
 * @param {string[]} mints mint addresses, in the order rows must be returned
 * @param {object} options
 * @param {object} options.transport injectable transport ({call(method, params)})
 * @param {string|null} [options.endpoint] endpoint URL for classification;
 *        when it classifies as public the batch refuses up front (§10.4)
 * @param {string} [options.cluster]
 * @param {object} [options.policy] resolved policy (gate.js resolvePolicy)
 * @param {string} [options.policySource]
 * @param {Set<string>} [options.blacklist]
 * @param {number} [options.concurrency=2] max scans in flight
 * @param {number} [options.cacheTtlMs=60000] short-TTL cache window; 0 disables
 * @param {Map} [options.cache] caller-owned TTL cache (mint -> {output, storedAtMs});
 *        a fresh Map is used when omitted
 * @param {object|null} [options.factCache] fact-class cache passed to the fetch layer
 * @param {(row: object) => void} [options.onRow] fired as each mint completes
 *        (completion order); `rows` in the result are always input order
 * @param {(row: object, index: number) => void} [options.onOrderedRow] fired
 *        in input order: whenever a row completes, every not-yet-emitted row
 *        of the longest completed in-order prefix is emitted, in order.
 *        A completed row whose predecessors are still scanning is held
 *        until they finish — so a slow early mint delays later rows on
 *        this stream (inherent to ordered streaming), but any row of the
 *        prefix is on the sink before a mid-run kill loses the rest.
 * @param {number} [options.maxRetries=3] extra attempts per mint on 429
 * @param {number} [options.backoffBaseMs=500]
 * @param {(ms:number)=>Promise<void>} [options.sleep] injectable for tests
 * @param {()=>number} [options.random] injectable jitter source for tests
 * @param {()=>number} [options.now] injectable clock (ms)
 * @returns {Promise<{schema_version: string, command: "batch", rows: object[],
 *   callsUsed: number, summary: object, error: object|null, exitCode: number}>}
 */
export async function runBatch(mints, options = {}) {
  const now = options.now ?? Date.now;
  const started = now();
  if (!Array.isArray(mints) || mints.some((m) => typeof m !== "string")) {
    throw new TypeError("batch: mints must be an array of mint address strings");
  }
  const cluster = options.cluster ?? "mainnet-beta";
  const endpoint = options.endpoint ?? null;

  // §10.4 refusal, up front, before any fetch: batch on a public
  // (unkeyed) endpoint refuses rather than degrading into unknowns.
  // The localhost proxy classifies as "local" (gate.js
  // classifyEndpoint), so keyed/local endpoints pass this check.
  if (endpoint && classifyEndpoint(endpoint).kind === "public") {
    const err = new GateError(
      "public_rpc_refused",
      `Refusing a batch scan on the public RPC endpoint (${classifyEndpoint(endpoint).host}): batch scans are refused on public RPC (§10.4), not degraded.`,
      "Set LAUNCHGUARD_RPC_MAINNET to a free keyed endpoint (e.g. a free Helius key) and retry.",
    );
    return {
      schema_version: SCHEMA_VERSION,
      command: "batch",
      rows: [],
      callsUsed: 0,
      summary: { total: mints.length, ok: 0, errors: 0, cache_hits: 0, refused: true },
      error: buildErrorObject({ command: "batch", cluster, error: err, started, now }),
      exitCode: 2,
    };
  }
  if (!options.transport || typeof options.transport.call !== "function") {
    throw new TypeError("batch: options.transport with a call(method, params) function is required");
  }

  const policy = options.policy ?? resolvePolicy();
  const policySource = options.policySource ?? `preset:${policy.name}`;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY));
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const ttlCache = options.cache ?? new Map();
  // Per-scan counting transports: a global counter cannot attribute
  // calls to rows when scans run concurrently.
  let totalCalls = 0;
  const inFlight = new Map(); // mint -> Promise<row> (duplicate dedup)

  const rows = new Array(mints.length);
  let cacheHits = 0;
  let nextIndex = 0;
  let nextOrderedEmit = 0; // longest completed in-order prefix frontier

  const scanRow = async (mint) => {
    const counter = createCountingTransport(options.transport);
    const res = await scanMintWithBackoff(mint, {
      transport: counter.transport,
      endpoint,
      cluster,
      policy,
      policySource,
      blacklist: options.blacklist ?? new Set(),
      cache: options.factCache ?? null,
      maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
      backoffBaseMs: options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS,
      sleep: options.sleep ?? sleepDefault,
      random: options.random ?? Math.random,
      now,
    });
    totalCalls += counter.callsUsed();
    const row = { ...res.output, calls_used: counter.callsUsed(), attempts: res.attempts };
    if (cacheTtlMs > 0 && !row.error) {
      ttlCache.set(mint, { output: res.output, storedAtMs: now() });
    }
    return row;
  };

  const worker = async () => {
    for (;;) {
      const i = nextIndex;
      nextIndex += 1;
      if (i >= mints.length) return;
      const mint = mints[i];
      let row;
      const cached = cacheTtlMs > 0 ? ttlCache.get(mint) : undefined;
      if (cached && now() - cached.storedAtMs < cacheTtlMs) {
        // Short-TTL replay (§10.3): the ORIGINAL report object, with
        // its original data_as_of; only an additive marker is added.
        cacheHits += 1;
        row = { ...cached.output, cache: { hit: true, ttl_ms: cacheTtlMs } };
      } else if (cacheTtlMs > 0 && inFlight.has(mint)) {
        // Same mint already being scanned in this run: share that
        // scan instead of paying for a second one; only count/mark as a
        // TTL cache hit when the shared result succeeded (errors are
        // never cached).
        const shared = await inFlight.get(mint);
        if (shared?.error) {
          row = { ...shared };
        } else {
          cacheHits += 1;
          row = { ...shared, cache: { hit: true, ttl_ms: cacheTtlMs } };
        }
      } else {
        const promise = scanRow(mint);
        if (cacheTtlMs > 0) inFlight.set(mint, promise);
        try {
          row = await promise;
        } finally {
          if (inFlight.get(mint) === promise) inFlight.delete(mint);
        }
      }
      rows[i] = row;
      // Streaming: fire as each mint completes so a killed run keeps
      // the rows already emitted by the caller's sink.
      if (typeof options.onRow === "function") options.onRow(row);
      // Ordered streaming (L9-D1): emit the longest completed in-order
      // prefix. Rows behind a still-scanning predecessor stay buffered
      // (only inside this process — a kill loses exactly the rows that
      // were never part of a completed prefix, never their order).
      if (typeof options.onOrderedRow === "function") {
        while (nextOrderedEmit < rows.length && rows[nextOrderedEmit] !== undefined) {
          const emitIndex = nextOrderedEmit;
          nextOrderedEmit += 1;
          options.onOrderedRow(rows[emitIndex], emitIndex);
        }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, mints.length || 1) }, worker));

  const errors = rows.filter((r) => r?.error).length;
  return {
    schema_version: SCHEMA_VERSION,
    command: "batch",
    rows,
    callsUsed: totalCalls,
    summary: {
      total: mints.length,
      ok: mints.length - errors,
      errors,
      cache_hits: cacheHits,
      elapsed_ms: Math.max(0, Math.round(now() - started)),
    },
    error: null,
    exitCode: 0,
  };
}
