// Step 2 phase 1 — fact-class cache tests (§10.4 semantics).

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createFactCache,
  restoreFactCache,
  classOfFact,
  FACT_CLASS,
} from "../src/lib/chain/factcache.js";

const MINT = "TestMintClassic1111111111111111111111111111";
const MINT2 = "TestMint2022Fee2222222222222222222222222222";

test("classOfFact maps the §10.4 classes and refuses unknown facts", () => {
  assert.equal(classOfFact("extensions"), "immutable");
  assert.equal(classOfFact("curveIdentity"), "immutable");
  assert.equal(classOfFact("creation"), "immutable");
  assert.equal(classOfFact("supply"), "volatile");
  assert.equal(classOfFact("holders"), "volatile");
  assert.equal(classOfFact("poolState"), "volatile");
  assert.equal(classOfFact("signatures"), "cursor");
  assert.equal(classOfFact("somethingElse"), null);
});

test("immutable facts are cached forever and served per mint + class + key", () => {
  const cache = createFactCache();
  assert.equal(cache.put(MINT, FACT_CLASS.IMMUTABLE, "extensions", { hasTransferFee: true }), true);
  assert.deepEqual(cache.get(MINT, FACT_CLASS.IMMUTABLE, "extensions"), { hasTransferFee: true });
  assert.equal(cache.has(MINT, FACT_CLASS.IMMUTABLE, "extensions"), true);
  // Keyed per mint: another mint misses.
  assert.equal(cache.get(MINT2, FACT_CLASS.IMMUTABLE, "extensions"), undefined);
  // Keyed per fact key: another key misses.
  assert.equal(cache.get(MINT, FACT_CLASS.IMMUTABLE, "curveIdentity"), undefined);
});

test("volatile facts are never retained and never served (always re-read)", () => {
  const cache = createFactCache();
  assert.equal(cache.put(MINT, FACT_CLASS.VOLATILE, "supply", 12345), false);
  assert.equal(cache.get(MINT, FACT_CLASS.VOLATILE, "supply"), undefined);
  assert.equal(cache.has(MINT, FACT_CLASS.VOLATILE, "supply"), false);
  assert.equal(cache.put(MINT, FACT_CLASS.VOLATILE, "liquidity", { status: "detected" }), false);
  assert.equal(cache.get(MINT, FACT_CLASS.VOLATILE, "liquidity"), undefined);
});

test("cursor state: advance persists, is per mint + stream, and never moves backwards by slot", () => {
  const cache = createFactCache();
  assert.equal(cache.getCursor(MINT, "history"), null);

  const first = cache.advanceCursor(MINT, "history", "sigAAA", 100);
  assert.deepEqual(first, { signature: "sigAAA", slot: 100 });
  assert.deepEqual(cache.getCursor(MINT, "history"), { signature: "sigAAA", slot: 100 });

  const second = cache.advanceCursor(MINT, "history", "sigBBB", 105);
  assert.deepEqual(second, { signature: "sigBBB", slot: 105 });

  // An older-slot signature must not rewind the walk.
  const rewound = cache.advanceCursor(MINT, "history", "sigOLD", 90);
  assert.deepEqual(rewound, { signature: "sigBBB", slot: 105 });
  assert.deepEqual(cache.getCursor(MINT, "history"), { signature: "sigBBB", slot: 105 });

  // Separate stream and separate mint are independent.
  assert.equal(cache.getCursor(MINT, "deployer"), null);
  assert.equal(cache.getCursor(MINT2, "history"), null);
  cache.advanceCursor(MINT2, "history", "sigXXX", 50);
  assert.deepEqual(cache.getCursor(MINT2, "history"), { signature: "sigXXX", slot: 50 });
  assert.deepEqual(cache.getCursor(MINT, "history"), { signature: "sigBBB", slot: 105 });
});

test("snapshot / restore round-trips immutable facts and cursors (persistence for watch runs)", () => {
  const cache = createFactCache();
  cache.put(MINT, FACT_CLASS.IMMUTABLE, "extensions", { hasTransferFee: false });
  cache.put(MINT, FACT_CLASS.VOLATILE, "supply", 999); // must NOT persist
  cache.advanceCursor(MINT, "history", "sigZZZ", 42);

  const snapshot = JSON.parse(JSON.stringify(cache.snapshot())); // through real JSON
  const restored = restoreFactCache(snapshot);

  assert.deepEqual(restored.get(MINT, FACT_CLASS.IMMUTABLE, "extensions"), { hasTransferFee: false });
  assert.equal(restored.get(MINT, FACT_CLASS.VOLATILE, "supply"), undefined);
  assert.deepEqual(restored.getCursor(MINT, "history"), { signature: "sigZZZ", slot: 42 });

  // The restored cache keeps advancing from the restored cursor.
  restored.advanceCursor(MINT, "history", "sigNEW", 43);
  assert.deepEqual(restored.getCursor(MINT, "history"), { signature: "sigNEW", slot: 43 });
});

test("cursor class cannot be smuggled through put/get; unknown classes throw", () => {
  const cache = createFactCache();
  assert.throws(() => cache.put(MINT, FACT_CLASS.CURSOR, "history", "sig"), TypeError);
  assert.throws(() => cache.get(MINT, "eternal", "extensions"), TypeError);
  assert.throws(() => restoreFactCache({ version: 99 }), TypeError);
});
