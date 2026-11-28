// Unit tests for cohort-tools pure helpers (studio-build: tests with the build).
import assert from "node:assert/strict";
import { ageMinutes, inWindow, parseDexScreenerRef, parseDexScreenerMarketCap, parseRugCheck, collapsedAudit, parseTargetTotal, DEFAULT_TARGET, sweepAgedOutQueued, registerDiscoveredCoin, discoverStopReason, AGED_OUT_WHILE_QUEUED_REASON } from "./lib.mjs";

// age / window
assert.equal(ageMinutes(0, 60 * 60000), 60);
assert.ok(inWindow(45) && inWindow(75) && inWindow(60));
assert.ok(!inWindow(44.9) && !inWindow(75.1));

// DexScreener: picks highest-liquidity readable pair
const ref = parseDexScreenerRef({ pairs: [
  { priceUsd: "0.001", liquidity: { usd: 500 }, pairAddress: "A", dexId: "raydium" },
  { priceUsd: "0.002", liquidity: { usd: 5000 }, pairAddress: "B", dexId: "pumpfun" },
  { priceUsd: "bad", liquidity: { usd: 99999 }, pairAddress: "C", dexId: "x" },
]});
assert.equal(ref.readable, true);
assert.equal(ref.pairAddress, "B");
assert.equal(ref.liquidityUsd, 5000);

// DexScreener: live tokens/v1 shape is a top-level ARRAY of pairs
const arrRef = parseDexScreenerRef([
  { priceUsd: "0.003", liquidity: { usd: 1234 }, pairAddress: "P", dexId: "pumpfun" },
]);
assert.equal(arrRef.readable, true);
assert.equal(arrRef.priceUsd, 0.003);
assert.equal(arrRef.liquidityUsd, 1234);
// Live dead-token shape: pair exists but carries no priceUsd/liquidity at all
assert.equal(parseDexScreenerRef([{ priceNative: "0.0000", pairAddress: "Q", dexId: "pumpfun" }]).readable, false);
// Live bonding-curve shape: priceUsd present, NO liquidity object (pre-graduation)
const bc = parseDexScreenerRef([{ priceUsd: "0.000003232", pairAddress: "R", dexId: "pumpfun" }]);
assert.equal(bc.readable, true);
assert.equal(bc.priceUsd, 0.000003232);
assert.equal(bc.liquidityUsd, null);

// DexScreener: nothing readable -> excluded shape
for (const raw of [null, {}, { pairs: [] }, { pairs: [{ priceUsd: "0", liquidity: { usd: 10 } }] }, { pairs: null }]) {
  const r = parseDexScreenerRef(raw);
  assert.equal(r.readable, false);
  assert.equal(r.priceUsd, null);
}

// RugCheck score extraction
assert.equal(parseRugCheck({ score_normalised: 42 }), 42);
assert.equal(parseRugCheck({}), null);
assert.equal(parseRugCheck(null), null);
assert.equal(parseRugCheck({ score_normalised: "high" }), null);

// --- L5-2 regression: age-out sweep runs independently of TARGET ---
// Simulates the target-met state: entries exist, scoring is done, and the
// sweep alone must reclassify every stale queued entry in the same pass.
{
  const now = 1_000_000_000_000;
  const entries = {
    stale1: { mint: "stale1", status: "queued", created_timestamp: now - 100 * 60000, skip_reason: null },
    stale2: { mint: "stale2", status: "queued", created_timestamp: now - 76 * 60000, skip_reason: null },
    young: { mint: "young", status: "queued", created_timestamp: now - 50 * 60000, skip_reason: null },
    done: { mint: "done", status: "scored", created_timestamp: now - 100 * 60000, skip_reason: null },
    alreadyOut: { mint: "alreadyOut", status: "excluded", created_timestamp: now - 100 * 60000, skip_reason: "earlier" },
  };
  assert.equal(sweepAgedOutQueued(entries, now), 2);
  assert.equal(entries.stale1.status, "excluded");
  assert.equal(entries.stale1.skip_reason, AGED_OUT_WHILE_QUEUED_REASON);
  assert.equal(entries.stale1.skip_reason, "aged-out-of-window-while-queued (not scored)");
  assert.equal(entries.stale2.status, "excluded");
  assert.equal(entries.young.status, "queued"); // in-window entries untouched
  assert.equal(entries.done.status, "scored");
  assert.equal(entries.alreadyOut.skip_reason, "earlier");
  assert.equal(sweepAgedOutQueued(entries, now), 0); // idempotent
  // Boundary: exactly 75 min is still in window, not swept.
  const edge = { e: { mint: "e", status: "queued", created_timestamp: now - 75 * 60000, skip_reason: null } };
  assert.equal(sweepAgedOutQueued(edge, now), 0);
  assert.equal(edge.e.status, "queued");
}

// --- L5-3 regression: discover stop reasons are named, never silent ---
assert.equal(discoverStopReason({ pageLength: 0, oldestAgeSeenMin: 33 }), "empty-page-before-age-horizon");
assert.equal(discoverStopReason({ pageLength: 0, oldestAgeSeenMin: 120 }), "empty-page-after-age-horizon");
assert.equal(discoverStopReason({ fetchError: new Error("boom"), pageLength: 10 }), "page-fetch-failed");
assert.equal(discoverStopReason({ pageLength: 64, pageOldestAgeMin: 91, oldestAgeSeenMin: 91 }), "age-horizon-reached");
assert.equal(discoverStopReason({ pageLength: 64, pageOldestAgeMin: 30, offset: 4001, maxOffset: 4000 }), "max-offset-reached");
assert.equal(discoverStopReason({ pageLength: 64, pageOldestAgeMin: 30, oldestAgeSeenMin: 30, offset: 64, maxOffset: 4000 }), null);

// --- L5-3 regression: aged-out-before-first-observation path is exercisable ---
{
  const now = 1_000_000_000_000;
  const state = { entries: {} };
  const seen = new Set();
  const oldCoin = { mint: "OLD", created_timestamp: now - 100 * 60000, market_cap_usd: 5000 };
  assert.equal(registerDiscoveredCoin(state, oldCoin, now, seen), "excluded");
  assert.equal(state.entries.OLD.status, "excluded");
  assert.match(state.entries.OLD.skip_reason, /^aged-out-before-first-observation \(age 100\.0 min at sampling\)$/);
  const youngCoin = { mint: "NEW", created_timestamp: now - 10 * 60000 };
  assert.equal(registerDiscoveredCoin(state, youngCoin, now, seen), "queued");
  assert.equal(state.entries.NEW.status, "queued");
  assert.equal(registerDiscoveredCoin(state, youngCoin, now, seen), "duplicate");
  assert.equal(registerDiscoveredCoin(state, { mint: "NEW", created_timestamp: now }, now, new Set()), "existing");
  assert.equal(registerDiscoveredCoin(state, { created_timestamp: now }, now, seen), "invalid");
  assert.equal(Object.keys(state.entries).length, 2); // nothing silently dropped or duplicated
}

// --- L5-4 fix (window 2): DexScreener market-cap extraction ---
// marketCap present on the selected (highest-liquidity readable) pair
assert.equal(parseDexScreenerMarketCap({ pairs: [
  { priceUsd: "0.001", liquidity: { usd: 500 }, marketCap: 111 },
  { priceUsd: "0.002", liquidity: { usd: 5000 }, marketCap: 222 },
]}), 222);
// live tokens/v1 array shape; string-valued marketCap converts
assert.equal(parseDexScreenerMarketCap([
  { priceUsd: "0.003", liquidity: { usd: 10 }, marketCap: "12345" },
]), 12345);
// fdv fallback when marketCap absent or malformed
assert.equal(parseDexScreenerMarketCap([{ priceUsd: "0.001", fdv: 777 }]), 777);
assert.equal(parseDexScreenerMarketCap([{ priceUsd: "0.001", marketCap: "bad", fdv: 888 }]), 888);
// both absent -> null; malformed / unreadable / empty -> null (never fabricated)
assert.equal(parseDexScreenerMarketCap([{ priceUsd: "0.001", liquidity: { usd: 5 } }]), null);
assert.equal(parseDexScreenerMarketCap([{ priceUsd: "0.001", marketCap: "bad", fdv: NaN }]), null);
assert.equal(parseDexScreenerMarketCap([{ priceUsd: "0.001", marketCap: 0, fdv: -3 }]), null);
assert.equal(parseDexScreenerMarketCap([{ marketCap: 999 }]), null); // no readable price -> no selected pair
assert.equal(parseDexScreenerMarketCap(null), null);
assert.equal(parseDexScreenerMarketCap([]), null);
assert.equal(parseDexScreenerMarketCap({ pairs: null }), null);

// --- L5-4 fix (window 2): extended collapsedAudit raw-input block ---
{
  const first = { market_cap_usd: 10000 };
  const dexRef = { readable: true, priceUsd: 0.002, liquidityUsd: 5000 };
  const a = collapsedAudit(first, dexRef, { scoringMarketCapUsd: 8000, supplyUi: 1000000000 });
  // existing fields: identical semantics
  assert.equal(a.first_observation_market_cap_usd, 10000);
  assert.equal(a.scoring_liquidity_readable, true);
  assert.equal(a.market_cap_drop_pct_vs_first_observation, null); // inputs only, never computed here
  // new raw-input fields
  assert.equal(a.scoring_market_cap_usd, 8000);
  assert.equal(a.scoring_price_usd, 0.002);
  assert.equal(a.scoring_liquidity_usd, 5000);
  assert.equal(a.scoring_liquidity_value_readable, true);
  assert.equal(a.supply_ui_at_scoring, 1000000000);
}
{
  // Price readable but liquidity UNREADABLE (bonding-curve shape): the
  // two readability flags must disagree — that is why the new one exists.
  const dexRef = { readable: true, priceUsd: 0.000003232, liquidityUsd: null };
  const a = collapsedAudit({ market_cap_usd: 5000 }, dexRef, {});
  assert.equal(a.scoring_liquidity_readable, true);        // existing pair/price flag, unchanged
  assert.equal(a.scoring_liquidity_value_readable, false); // new liquidity-specific flag
  assert.equal(a.scoring_price_usd, 0.000003232);
  assert.equal(a.scoring_liquidity_usd, null); // NOT 0 — null inputs stay null
  assert.equal(a.scoring_market_cap_usd, null);
  assert.equal(a.supply_ui_at_scoring, null);
}
{
  // Nothing readable at all; exact-string supply preserved verbatim.
  const a = collapsedAudit(null, { readable: false, priceUsd: null, liquidityUsd: null },
    { scoringMarketCapUsd: null, supplyUi: "1000000000000000.5" });
  assert.equal(a.scoring_liquidity_readable, false);
  assert.equal(a.scoring_price_usd, null);
  assert.equal(a.scoring_liquidity_usd, null);
  assert.equal(a.scoring_liquidity_value_readable, false);
  assert.equal(a.scoring_market_cap_usd, null);
  assert.equal(a.supply_ui_at_scoring, "1000000000000000.5");
  // Back-compat: no extra argument at all -> new fields null/false, old shape intact.
  const b = collapsedAudit({ market_cap_usd: 42 }, { readable: true, priceUsd: 1, liquidityUsd: 2 });
  assert.equal(b.first_observation_market_cap_usd, 42);
  assert.equal(b.scoring_market_cap_usd, null);
  assert.equal(b.supply_ui_at_scoring, null);
  assert.equal(b.scoring_liquidity_value_readable, true);
}

// --- Window-2 target override parsing ---
assert.equal(DEFAULT_TARGET, 40);
assert.equal(parseTargetTotal(undefined), 40);
assert.equal(parseTargetTotal(null), 40);
assert.equal(parseTargetTotal(""), 40);
assert.equal(parseTargetTotal("80"), 80);
assert.equal(parseTargetTotal(120), 120);
for (const bad of ["abc", "0", "-5", "40.5", 0, -1, 2.5, NaN]) {
  assert.throws(() => parseTargetTotal(bad), /invalid target total/);
}

console.log("cohort-tools tests: all assertions passed");
