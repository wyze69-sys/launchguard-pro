// Offline unit + integration tests for §1 label math, §2 label-v2.mjs, and §4 controls-v2.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  priceCollapse,
  liquidityCollapse,
  vanishedStatus,
  compositeWentBad,
  deriveVenueCheckFromFacts,
} from "./lib-v2.mjs";
import {
  ATTEMPT_OFFSETS_HOURS,
  TARGET_OFFSET_HOURS,
  labelTargetMs,
  runLabelV2,
  getLabelStatus,
} from "./label-v2.mjs";
import { checkControls, runSyntheticLabelControls } from "./controls-v2.mjs";

const H = 3600_000;

function readJsonl(p) {
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

// ---------------------------------------------------------------------------
// 1. §1 Pure label mathematics (every branch)
// ---------------------------------------------------------------------------

test("priceCollapse covers null/invalid, <=10%, and >10% branches", () => {
  assert.equal(priceCollapse(null, 0.01), "unknown"); // absent baseline -> unknown, never collapse
  assert.equal(priceCollapse(1.0, null), "unknown");  // outage follow-up -> unknown
  assert.equal(priceCollapse(0, 0.01), "unknown");
  assert.equal(priceCollapse(1.0, 0.1), "true");      // exact 10% boundary -> true
  assert.equal(priceCollapse(1.0, 0.05), "true");
  assert.equal(priceCollapse(1.0, 0.101), "false");
  assert.equal(priceCollapse(1.0, 0.4), "false");
});

test("liquidityCollapse covers null, base>0 (with/without vanished), and base==0 branches", () => {
  // baseline null -> unknown
  assert.equal(liquidityCollapse(null, 500, "false"), "unknown");
  assert.equal(liquidityCollapse(undefined, null, "true"), "unknown");

  // baseline > 0, follow null: true when vanished === "true", else unknown
  assert.equal(liquidityCollapse(5000, null, "true"), "true");
  assert.equal(liquidityCollapse(5000, null, "false"), "unknown");
  assert.equal(liquidityCollapse(5000, null, "unknown"), "unknown");

  // baseline > 0, follow present
  assert.equal(liquidityCollapse(10000, 1000, "false"), "true"); // 10% boundary
  assert.equal(liquidityCollapse(10000, 0, "false"), "true");
  assert.equal(liquidityCollapse(10000, 1001, "false"), "false");

  // baseline === 0
  assert.equal(liquidityCollapse(0, 0, "false"), "true");  // base 0 + follow 0 + no vanish -> true
  assert.equal(liquidityCollapse(0, 0, "true"), "false");
  assert.equal(liquidityCollapse(0, 250, "false"), "false");
  assert.equal(liquidityCollapse(0, null, "false"), "unknown");
});

test("vanishedStatus & compositeWentBad cover A.5 three-condition test and migration", () => {
  // Condition (a) fails (baseline null or 0) -> vanished false
  assert.equal(vanishedStatus({ baselineLiquidityUsd: null, followReadable: false, followHasLivePool: false, venueCheck: { performed: true, livePoolFound: false } }), "false");
  assert.equal(vanishedStatus({ baselineLiquidityUsd: 0, followReadable: false, followHasLivePool: false, venueCheck: { performed: true, livePoolFound: false } }), "false");

  // Follow-up shows live pool -> false (migration: old pool gone, new pool live at 40% price)
  const vMig = vanishedStatus({ baselineLiquidityUsd: 10000, followReadable: true, followHasLivePool: true, venueCheck: { performed: false, livePoolFound: null } });
  const pMig = priceCollapse(1.0, 0.4);
  const lMig = liquidityCollapse(10000, 6000, vMig);
  assert.equal(vMig, "false");
  assert.equal(compositeWentBad({ price: pMig, liquidity: lMig, vanished: vMig }), "false");

  // Outage-only follow-up + venueCheck not performed or null -> unknown
  assert.equal(vanishedStatus({ baselineLiquidityUsd: 5000, followReadable: false, followHasLivePool: false, venueCheck: { performed: false, livePoolFound: null } }), "unknown");
  assert.equal(vanishedStatus({ baselineLiquidityUsd: 5000, followReadable: false, followHasLivePool: false, venueCheck: { performed: true, livePoolFound: null } }), "unknown");

  // Venue check finds live pool on chain -> false
  assert.equal(vanishedStatus({ baselineLiquidityUsd: 5000, followReadable: false, followHasLivePool: false, venueCheck: { performed: true, livePoolFound: true } }), "false");

  // All three A.5 conditions hold -> true
  assert.equal(vanishedStatus({ baselineLiquidityUsd: 5000, followReadable: false, followHasLivePool: false, venueCheck: { performed: true, livePoolFound: false } }), "true");

  // compositeWentBad branches
  assert.equal(compositeWentBad({ price: "true", liquidity: "unknown", vanished: "unknown" }), "true");
  assert.equal(compositeWentBad({ price: "unknown", liquidity: "false", vanished: "true" }), "true");
  assert.equal(compositeWentBad({ price: "false", liquidity: "false", vanished: "false" }), "false");
  assert.equal(compositeWentBad({ price: "false", liquidity: "unknown", vanished: "false" }), "unknown");
});

test("deriveVenueCheckFromFacts uses BOTH liquidity GPA and verified custody pools (Ruling 2)", () => {
  assert.deepEqual(deriveVenueCheckFromFacts(null), { performed: false, livePoolFound: null });
  // GPA not-detected, NO verified custody pool -> false
  assert.deepEqual(
    deriveVenueCheckFromFacts({ liquidity: { status: "not-detected" }, holderClasses: [{ holderClass: "wallet", evidence: "verified" }] }),
    { performed: true, livePoolFound: false },
  );
  // GPA not-detected (e.g. PumpSwap pool!), YES verified custody pool-vault -> true (blocks false vanished)
  assert.deepEqual(
    deriveVenueCheckFromFacts({ liquidity: { status: "not-detected" }, holderClasses: [{ holderClass: "pool-vault", evidence: "verified" }] }),
    { performed: true, livePoolFound: true },
  );
  // GPA unknown, verified bonding-curve -> true
  assert.deepEqual(
    deriveVenueCheckFromFacts({ liquidity: { status: "unknown" }, holderClasses: [{ holderClass: "bonding-curve", evidence: "verified" }] }),
    { performed: true, livePoolFound: true },
  );
  // GPA unknown, no verified custody pool -> null
  assert.deepEqual(
    deriveVenueCheckFromFacts({ liquidity: { status: "unknown" }, holderClasses: [] }),
    { performed: true, livePoolFound: null },
  );
});

// ---------------------------------------------------------------------------
// 2. §2 label-v2.mjs scheduling (Ruling 1 anchor), earliest-valid, retries, cutoff
// ---------------------------------------------------------------------------

test("label-v2 anchors at scheduled_at + 168h, honors offsets + earliest-valid, runs venueCheck, and stops at +12h", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lg-label-v2-"));
  try {
    const W = "2026-12-01";
    writeFileSync(join(dir, "calendar.json"), JSON.stringify({ windows: [W, "2026-12-02", "2026-12-03", "2026-12-04"] }));
    const createdMs = Date.parse("2026-12-01T01:00:00.000Z");
    const scheduledMs = createdMs + 1 * H; // scheduled_at = 02:00 UTC (+1h)
    const targetMs = scheduledMs + TARGET_OFFSET_HOURS * H; // +168h from scheduled_at (created + 169h)

    const pMint = {
      mint: "MintPrimary1",
      window: W,
      created_timestamp: createdMs,
      scheduled_at: new Date(scheduledMs).toISOString(),
      baseline: { price_usd: 1.0, liquidity_usd: 10000 },
    };
    const pVanish = {
      mint: "MintVanish2",
      window: W,
      created_timestamp: createdMs,
      scheduled_at: new Date(scheduledMs).toISOString(),
      baseline: { price_usd: 1.0, liquidity_usd: 10000 },
    };
    const pAllErr = {
      mint: "MintAllErr3",
      window: W,
      created_timestamp: createdMs,
      scheduled_at: new Date(scheduledMs).toISOString(),
      baseline: { price_usd: 1.0, liquidity_usd: 10000 },
    };
    writeFileSync(
      join(dir, "scores.jsonl"),
      [pMint, pVanish, pAllErr].map((r) => JSON.stringify(r)).join("\n") + "\n",
    );

    assert.equal(labelTargetMs(pMint), targetMs);
    assert.deepEqual([...ATTEMPT_OFFSETS_HOURS], [0, 1, 3, 6, 12]);

    // At created + 168h (1h BEFORE scheduled_at + 168h), NO attempts should run (Ruling 1 check)
    const earlyRun = await runLabelV2({
      dataDir: dir,
      fetchImpl: async () => { throw new Error("must not fetch before scheduled_at + 168h"); },
      nowMs: () => createdMs + 168 * H,
      paceMs: 0,
    });
    assert.equal(earlyRun.attemptsWritten.length, 0);

    // Stub fetches:
    // Attempt 0 (+0h): MintPrimary1 fails 503, MintVanish2 gets empty [], MintAllErr3 fails 503
    // Attempt 1 (+1h): MintPrimary1 gets valid survivor (price 0.5, liq 8000), MintAllErr3 fails 503
    // Attempts 2..4 (+3h,+6h,+12h): MintAllErr3 fails 503 all 5 times -> no label line
    let currentClock = targetMs;
    const stubFetch = async (url) => {
      if (url.includes("MintPrimary1")) {
        if (currentClock === targetMs) return { ok: false, status: 503, text: async () => "err" };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify([{ pairAddress: "P1", dexId: "raydium", priceUsd: "0.5", liquidity: { usd: 8000 } }]),
        };
      }
      if (url.includes("MintVanish2")) {
        return { ok: true, status: 200, text: async () => "[]" };
      }
      return { ok: false, status: 503, text: async () => "down" };
    };
    const stubFacts = async () => ({ liquidity: { status: "not-detected", poolCount: 0 }, holderClasses: [] });

    for (const offsetH of ATTEMPT_OFFSETS_HOURS) {
      currentClock = targetMs + offsetH * H;
      await runLabelV2({
        dataDir: dir,
        fetchImpl: stubFetch,
        fetchFactsImpl: stubFacts,
        nowMs: () => currentClock,
        paceMs: 0,
        sleepImpl: async () => {},
      });
    }

    // Attempt after target + 12h must NEVER fetch
    const pastCutoff = await runLabelV2({
      dataDir: dir,
      fetchImpl: async () => { throw new Error("must never fetch after target + 12h"); },
      nowMs: () => targetMs + 12 * H + 1,
      paceMs: 0,
    });
    assert.equal(pastCutoff.attemptsWritten.length, 0);

    const labels = readJsonl(join(dir, "labels.jsonl"));
    assert.equal(labels.length, 2); // MintAllErr3 has NO label line!
    const l1 = labels.find((l) => l.mint === "MintPrimary1");
    assert.equal(l1.went_bad, "false");
    assert.equal(l1.attempt_count, 2);
    assert.equal(l1.observed_at, new Date(targetMs + 1 * H).toISOString());

    const l2 = labels.find((l) => l.mint === "MintVanish2");
    assert.equal(l2.vanished_from_covered_venues, "true");
    assert.equal(l2.liquidity_collapse, "true");
    assert.equal(l2.went_bad, "true");
    assert.equal(l2.attempt_count, 1);

    const attemptsAllErr = readJsonl(join(dir, "label-attempts.jsonl")).filter((a) => a.mint === "MintAllErr3");
    assert.equal(attemptsAllErr.length, 5);

    const st = getLabelStatus({ dataDir: dir, nowMs: () => targetMs + 12 * H + 1 });
    assert.equal(st.per_window[W].labels_written, 2);
    assert.equal(st.per_window[W].by_composite.true, 1);
    assert.equal(st.per_window[W].by_composite.false, 1);
    assert.equal(st.per_window[W].unresolved, 1);
    assert.equal(st.per_window[W].attempts_remaining, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. §4 Controls check integration (no repo-root cohort-v2 side effects)
// ---------------------------------------------------------------------------

test("controls-v2 check passes byte-identical fixture replay and all 5 A.6 label cases", () => {
  const dir = mkdtempSync(join(tmpdir(), "lg-ctrl-v2-"));
  try {
    const res = checkControls({ dataDir: dir });
    assert.equal(res.overall, "pass");
    assert.equal(Object.values(res.perMint).every((p) => p.pass && p.hashMatch && p.outputMatch), true);
    const labelCases = runSyntheticLabelControls();
    assert.equal(Object.values(labelCases).every((c) => c.pass), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
