// Step 5 regression — L6-1: snapshot() must preserve arbitrary mint
// strings exactly, including "__proto__" (plain-object assignment in
// the old snapshot() set the prototype instead of an own property and
// the mint silently vanished from the documented persistence path).
// Append-only: no existing test file is modified by this repair.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createFactCache,
  restoreFactCache,
  FACT_CLASS,
} from "../src/lib/chain/factcache.js";

const NORMAL = "NormalMint1111111111111111111111111111111";

function roundTrip(cache) {
  return restoreFactCache(JSON.parse(JSON.stringify(cache.snapshot())));
}

test('factcache proto: mint "__proto__" survives snapshot / JSON / restore (immutable + cursor)', () => {
  const cache = createFactCache();
  cache.put("__proto__", FACT_CLASS.IMMUTABLE, "decimals", 6);
  cache.advanceCursor("__proto__", "history", "sigP", 7);

  const snap = cache.snapshot();
  assert.equal(Object.prototype.hasOwnProperty.call(snap.mints, "__proto__"), true);
  assert.deepEqual(Object.keys(snap.mints), ["__proto__"]);

  const restored = roundTrip(cache);
  assert.equal(restored.get("__proto__", FACT_CLASS.IMMUTABLE, "decimals"), 6);
  assert.deepEqual(restored.getCursor("__proto__", "history"), { signature: "sigP", slot: 7 });
  // No prototype pollution leaked into unrelated objects.
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.decimals, undefined);
});

test('factcache proto: "__proto__" mint coexists with normal mints in one snapshot', () => {
  const cache = createFactCache();
  cache.put("__proto__", FACT_CLASS.IMMUTABLE, "decimals", 6);
  cache.put(NORMAL, FACT_CLASS.IMMUTABLE, "decimals", 9);

  const restored = roundTrip(cache);
  assert.equal(restored.get("__proto__", FACT_CLASS.IMMUTABLE, "decimals"), 6);
  assert.equal(restored.get(NORMAL, FACT_CLASS.IMMUTABLE, "decimals"), 9);
  assert.deepEqual(Object.keys(restored.snapshot().mints).sort(), ["__proto__", NORMAL].sort());
});

test('factcache proto: neighbouring keys "constructor" / "toString" / "hasOwnProperty" round-trip as mints', () => {
  // Probe result (repair log): these were NOT affected by L6-1 — plain
  // assignment creates an own shadowing property for them — but they
  // are pinned here so the whole defect class stays covered.
  for (const mint of ["constructor", "toString", "hasOwnProperty"]) {
    const cache = createFactCache();
    cache.put(mint, FACT_CLASS.IMMUTABLE, "decimals", 3);
    cache.advanceCursor(mint, "history", "sigN", 11);
    const restored = roundTrip(cache);
    assert.equal(restored.get(mint, FACT_CLASS.IMMUTABLE, "decimals"), 3, mint);
    assert.deepEqual(restored.getCursor(mint, "history"), { signature: "sigN", slot: 11 }, mint);
  }
});

test('factcache proto: "__proto__" as fact key and as cursor stream round-trips', () => {
  const cache = createFactCache();
  cache.put(NORMAL, FACT_CLASS.IMMUTABLE, "__proto__", { v: 1 });
  cache.advanceCursor(NORMAL, "__proto__", "sigS", 5);
  const restored = roundTrip(cache);
  assert.deepEqual(restored.get(NORMAL, FACT_CLASS.IMMUTABLE, "__proto__"), { v: 1 });
  assert.deepEqual(restored.getCursor(NORMAL, "__proto__"), { signature: "sigS", slot: 5 });
  assert.equal({}.polluted, undefined);
});

test("factcache proto: normal-mint control round-trips unchanged", () => {
  const cache = createFactCache();
  cache.put(NORMAL, FACT_CLASS.IMMUTABLE, "extensions", { hasTransferFee: true });
  cache.advanceCursor(NORMAL, "history", "sigZZZ", 42);
  const restored = roundTrip(cache);
  assert.deepEqual(restored.get(NORMAL, FACT_CLASS.IMMUTABLE, "extensions"), { hasTransferFee: true });
  assert.deepEqual(restored.getCursor(NORMAL, "history"), { signature: "sigZZZ", slot: 42 });
});

test("factcache proto: hand-written OLD-format snapshot JSON restores correctly (format compatibility)", () => {
  // Exactly the shape the pre-fix snapshot() produced for normal mints
  // (plain JSON, version 1, mints -> { immutable, cursors }).
  const oldJson =
    '{"version":1,"mints":{"' +
    NORMAL +
    '":{"immutable":{"decimals":6,"extensions":{"hasTransferFee":false}},"cursors":{"history":{"signature":"sigOLD","slot":42}}}}}';
  const restored = restoreFactCache(JSON.parse(oldJson));
  assert.equal(restored.get(NORMAL, FACT_CLASS.IMMUTABLE, "decimals"), 6);
  assert.deepEqual(restored.get(NORMAL, FACT_CLASS.IMMUTABLE, "extensions"), { hasTransferFee: false });
  assert.deepEqual(restored.getCursor(NORMAL, "history"), { signature: "sigOLD", slot: 42 });
  // And a snapshot taken by the NEW code for a normal mint is byte-shape
  // identical to the old format (same keys, same nesting).
  const cache = createFactCache();
  cache.put(NORMAL, FACT_CLASS.IMMUTABLE, "decimals", 6);
  cache.advanceCursor(NORMAL, "history", "sigOLD", 42);
  assert.equal(
    JSON.stringify(cache.snapshot()),
    '{"version":1,"mints":{"' +
      NORMAL +
      '":{"immutable":{"decimals":6},"cursors":{"history":{"signature":"sigOLD","slot":42}}}}}',
  );
});
