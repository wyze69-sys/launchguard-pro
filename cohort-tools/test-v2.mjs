// Offline unit + runner-level tests for study v2 collection tooling (Prompt 15 §6).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  parseDexScreenerAggregate,
  buyerAction,
  verdictClass,
  enrollmentOrder,
  horizonPlan,
  rugcheckVerdict,
  rugcheckAction,
  classifyScanError,
  runShadowScore,
} from "./lib-v2.mjs";
import {
  initCohortV2,
  discoverAndEnroll,
  scorePrimaryReady,
  runHorizonsPass,
  closeWindow,
  getStatus,
} from "./run-cohort-v2.mjs";
import { scoreMint as shadowScoreMint } from "./shadow-risk-v1.js";
import { MintNotFoundError, RpcError } from "../src/lib/solana.js";

function readJsonlFile(p) {
  return readFileSync(p, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function cleanClassicFacts() {
  return {
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    topHolderPct: 35,
    top10HolderPct: 95,
    top20HolderPct: 95,
    holderCount: 15,
    holderCountIsFloor: false,
    supplyUi: 1000000,
    supplyRaw: "1000000000000",
    programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    extensions: null,
    liquidity: { status: "detected", poolCount: 1, lpStatus: "not-checked", venues: { raydiumAmmV4: 1 } },
    holderClasses: [
      { address: "A1", authority: "W1", rawBalance: "350000000000", holderClass: "wallet", evidence: "verified" },
      { address: "A2", authority: "W2", rawBalance: "300000000000", holderClass: "wallet", evidence: "verified" },
      { address: "A3", authority: "W3", rawBalance: "300000000000", holderClass: "wallet", evidence: "verified" },
    ],
    authorityBalances: [
      { authority: "W1", rawBalance: "350000000000", accountCount: 1 },
      { authority: "W2", rawBalance: "300000000000", accountCount: 1 },
      { authority: "W3", rawBalance: "300000000000", accountCount: 1 },
    ],
    creatorHoldings: { creator: null, creatorHeldRaw: null, creatorHeldPctOfSupply: null, evidence: "not-observed" },
    exitProbe: {
      inputUsd: 1000,
      netOutUsd: 950,
      routesChecked: [{ route: "pump-curve", disposition: "probed", netOutUsd: 950 }],
      complete: true,
    },
    withdrawalControl: [],
    shadowSignatures: [],
    observationSlot: 100,
  };
}

// ---------------------------------------------------------------------------
// 1. Pure helper unit tests
// ---------------------------------------------------------------------------

test("parseDexScreenerAggregate: multi-pair sum, duplicate pairAddress dedup, curve null liquidity, highest-liq price & tiebreak", () => {
  // Multi-pair sum over distinct pairAddresses + duplicate pairAddress counted once (higher liq wins)
  const multi = parseDexScreenerAggregate([
    { pairAddress: "PairB", dexId: "pumpswap", priceUsd: "0.02", liquidity: { usd: 1500 } },
    { pairAddress: "PairA", dexId: "raydium", priceUsd: "0.01", liquidity: { usd: 500 } },
    { pairAddress: "PairA", dexId: "raydium", priceUsd: "0.03", liquidity: { usd: 2500 } }, // duplicate higher liq
    { pairAddress: "PairZero", dexId: "dead", priceUsd: "0", liquidity: { usd: 99999 } }, // ignored: price <= 0
  ]);
  assert.equal(multi.readable, true);
  assert.equal(multi.liquidityUsd, 1500 + 2500);
  assert.equal(multi.priceUsd, 0.03); // PairA now has 2500 > 1500
  assert.deepEqual(
    multi.pools.map((p) => [p.pairAddress, p.liquidityUsd]),
    [
      ["PairB", 1500],
      ["PairA", 2500],
    ],
  );

  // Ties on liquidity.usd break by pairAddress ascending
  const tied = parseDexScreenerAggregate({
    pairs: [
      { pairAddress: "PoolZ", dexId: "x", priceUsd: "0.9", liquidity: { usd: 1000 } },
      { pairAddress: "PoolA", dexId: "x", priceUsd: "0.4", liquidity: { usd: 1000 } },
    ],
  });
  assert.equal(tied.readable, true);
  assert.equal(tied.priceUsd, 0.4);
  assert.equal(tied.liquidityUsd, 2000);

  // Curve pair with price but no liquidity object -> liquidityUsd null, readable true
  const curve = parseDexScreenerAggregate([{ pairAddress: "CurveZ", dexId: "pumpfun", priceUsd: "0.0000123" }]);
  assert.equal(curve.readable, true);
  assert.equal(curve.priceUsd, 0.0000123);
  assert.equal(curve.liquidityUsd, null);
  assert.deepEqual(curve.pools, [{ pairAddress: "CurveZ", dexId: "pumpfun", liquidityUsd: null }]);

  // Empty / garbage -> readable false
  for (const bad of [null, undefined, [], {}, { pairs: null }, [{ priceNative: "0.1" }], [{ priceUsd: "bad" }]]) {
    const r = parseDexScreenerAggregate(bad);
    assert.equal(r.readable, false);
    assert.equal(r.priceUsd, null);
    assert.equal(r.liquidityUsd, null);
    assert.deepEqual(r.pools, []);
  }
});

test("buyerAction: full matrix over scanCompleted x band x gate", () => {
  const bands = ["LOWER OBSERVED RISK", "CAUTION", "HIGH RISK", null];
  const gates = [null, "BLOCK"];
  for (const scanCompleted of [false, true]) {
    for (const band of bands) {
      for (const gate of gates) {
        const expected = scanCompleted && (band === "HIGH RISK" || band === "CAUTION" || gate === "BLOCK") ? 1 : 0;
        assert.equal(buyerAction({ scanCompleted, band, gate }), expected);
      }
    }
  }
});

test("verdictClass: determinate, indeterminate with reasons, and scan-failed passthrough", () => {
  assert.deepEqual(verdictClass({ result: { determinate: true, indeterminateReasons: [] } }), { class: "determinate" });
  assert.deepEqual(
    verdictClass({ result: { determinate: false, indeterminateReasons: ["concentration", "exit-depth"] } }),
    { class: "indeterminate", reasons: ["concentration", "exit-depth"] },
  );
  assert.deepEqual(
    verdictClass({ result: { determinate: true }, failureClass: "missed-deadline" }),
    { class: "scan-failed", failureClass: "missed-deadline" },
  );
});

test("enrollmentOrder: sorts by created_timestamp asc then mint asc without mutating input", () => {
  const input = [
    { mint: "MintB", created_timestamp: 200 },
    { mint: "MintC", created_timestamp: 100 },
    { mint: "MintA", created_timestamp: 100 },
  ];
  const snapshot = JSON.stringify(input);
  const sorted = enrollmentOrder(input);
  assert.equal(JSON.stringify(input), snapshot);
  assert.deepEqual(
    sorted.map((x) => x.mint),
    ["MintA", "MintC", "MintB"],
  );
});

test("horizonPlan: exact due and deadline boundaries for 12h (+14h) and 24h (+26h)", () => {
  const t0 = 1_700_000_000_000;
  const H = 3600_000;
  assert.deepEqual(horizonPlan(t0, t0 + 12 * H - 1), {
    "12h": { due: false, deadlinePassed: false },
    "24h": { due: false, deadlinePassed: false },
  });
  assert.deepEqual(horizonPlan(t0, t0 + 12 * H), {
    "12h": { due: true, deadlinePassed: false },
    "24h": { due: false, deadlinePassed: false },
  });
  assert.deepEqual(horizonPlan(t0, t0 + 14 * H), {
    "12h": { due: true, deadlinePassed: false },
    "24h": { due: false, deadlinePassed: false },
  });
  assert.deepEqual(horizonPlan(t0, t0 + 14 * H + 1), {
    "12h": { due: true, deadlinePassed: true },
    "24h": { due: false, deadlinePassed: false },
  });
  assert.deepEqual(horizonPlan(t0, t0 + 24 * H), {
    "12h": { due: true, deadlinePassed: true },
    "24h": { due: true, deadlinePassed: false },
  });
  assert.deepEqual(horizonPlan(t0, t0 + 26 * H), {
    "12h": { due: true, deadlinePassed: true },
    "24h": { due: true, deadlinePassed: false },
  });
  assert.deepEqual(horizonPlan(t0, t0 + 26 * H + 1), {
    "12h": { due: true, deadlinePassed: true },
    "24h": { due: true, deadlinePassed: true },
  });
});

test("rugcheckVerdict & rugcheckAction: real verified /report/summary shapes", () => {
  // Real pilot archived DANGER shape (Gy4RCwe19sw5MPnipmMNCojhYuuLmAtj7LhYNt2Cpump)
  const dangerRaw = {
    tokenProgram: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
    tokenType: "",
    risks: [{ name: "Creator history of rugged tokens", value: "", description: "...", score: 120000, level: "danger" }],
    score: 120001,
    score_normalised: 80,
    lpLockedPct: 100,
  };
  assert.equal(rugcheckVerdict(dangerRaw), "DANGER");
  assert.equal(rugcheckAction("DANGER"), 1);

  // Real live BONK shape (DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263) -> WARNING (action 0)
  const bonkRaw = {
    tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    tokenType: "",
    risks: [{ name: "Mutable metadata", value: "", description: "Token metadata can be changed by the owner", score: 100, level: "warn" }],
    score: 101,
    score_normalised: 7,
    lpLockedPct: 21.75636132110605,
  };
  assert.equal(rugcheckVerdict(bonkRaw), "WARNING");
  assert.equal(rugcheckAction("WARNING"), 0);

  // Real live/archived empty-risks GOOD shape
  const goodRaw = { tokenProgram: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", tokenType: "", risks: [], score: 1, score_normalised: 1, lpLockedPct: 100 };
  assert.equal(rugcheckVerdict(goodRaw), "GOOD");
  assert.equal(rugcheckAction("GOOD"), 0);

  // Missing / HTTP 400 shapes (4wopERxt..., EHPugw1g...)
  assert.equal(rugcheckVerdict({ error: "unable to generate report" }), null);
  assert.equal(rugcheckVerdict(null), null);
  assert.equal(rugcheckAction(null), null);
});

test("classifyScanError & runShadowScore match Prompt 15/15b specifications", () => {
  assert.equal(classifyScanError(new MintNotFoundError("MintX")), "mint-not-found");
  assert.equal(classifyScanError(new RpcError("timed out", "timeout")), "rpc-timeout");
  assert.equal(classifyScanError(new RpcError("rate limited", "rate-limited", 429)), "rpc-error");
  assert.equal(classifyScanError(Object.assign(new Error("sparse"), { kind: "insufficient-evidence" })), "insufficient-evidence");

  const okShadow = runShadowScore(cleanClassicFacts(), shadowScoreMint);
  assert.equal(typeof okShadow.score, "number");
  assert.equal(typeof okShadow.band, "string");

  const brokenShadow = runShadowScore(cleanClassicFacts(), () => {
    throw new Error("missing-legacy-field");
  });
  assert.deepEqual(brokenShadow, { unavailable: "missing-legacy-field" });
  assert.deepEqual(runShadowScore(null, shadowScoreMint), { unavailable: "facts-unavailable" });
});

// ---------------------------------------------------------------------------
// 2. Runner-level offline integration tests (stubbed fetch + facts fetcher)
// ---------------------------------------------------------------------------

function makeTempStudyDir() {
  return mkdtempSync(join(tmpdir(), "lg-cohort-v2-"));
}

test("runner enforces calendar gate, caps enrollment at 25 in canonical order, and marks 26..30 observed-not-enrolled", async () => {
  const dir = makeTempStudyDir();
  try {
    assert.throws(() => initCohortV2({ dataDir: dir }), /calendar\.json is missing/);
    writeFileSync(join(dir, "calendar.json"), JSON.stringify({ windows: ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"] }));
    const stateInit = initCohortV2({ dataDir: dir, nowMs: () => Date.parse("2026-12-01T00:01:00.000Z") });
    assert.equal(stateInit.version, 2);

    const dayBase = Date.parse("2026-12-01T01:00:00.000Z");
    const coins = [];
    for (let i = 1; i <= 30; i++) {
      coins.push({ mint: `Mint_${String(i).padStart(2, "0")}`, created_timestamp: dayBase + (31 - i) * 1000 });
    }
    const stubFetch = async (url) => {
      if (url.includes("offset=0")) {
        return { ok: true, status: 200, text: async () => JSON.stringify(coins) };
      }
      return { ok: true, status: 200, text: async () => "[]" };
    };

    const res = await discoverAndEnroll({
      dataDir: dir,
      windowDate: "2026-12-01",
      fetchImpl: stubFetch,
      sleepImpl: async () => {},
      nowMs: () => dayBase + 5 * 60_000,
    });
    assert.equal(res.newlyEnrolled, 25);
    assert.equal(res.observedNotEnrolled, 5);

    const enrolled = readJsonlFile(join(dir, "enrollment.jsonl"));
    assert.equal(enrolled.length, 25);
    assert.equal(enrolled[0].mint, "Mint_30"); // earliest created_timestamp (+1000ms)
    assert.equal(enrolled[24].mint, "Mint_06");
    const stateAfter = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    for (let i = 1; i <= 5; i++) {
      assert.equal(stateAfter.entries[`Mint_${String(i).padStart(2, "0")}`].status, "observed-not-enrolled");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runner primary scoring, missed-deadline baseline capture, horizons arm, and close-window reconciliation", async () => {
  const dir = makeTempStudyDir();
  try {
    const W = "2026-12-01";
    writeFileSync(join(dir, "calendar.json"), JSON.stringify({ windows: [W, "2026-12-02", "2026-12-03", "2026-12-04"] }));
    initCohortV2({ dataDir: dir });

    const tLaunch1 = Date.parse("2026-12-01T02:00:00.000Z"); // will be scored cleanly at +60m
    const tLaunch2 = Date.parse("2026-12-01T01:20:00.000Z"); // already age 100m at +60m of Mint1 -> missed-deadline!
    const tLaunch3 = Date.parse("2026-12-01T01:55:00.000Z"); // enrolled in primary pass, RPC fails
    const tMissed = Date.parse("2026-12-01T01:00:00.000Z");  // missed during live window, caught at close-window

    // Enroll Mint1, Mint2, Mint3 via API pull omitting MintMissed initially
    const liveCoins = [
      { mint: "MintOk111", created_timestamp: tLaunch1 },
      { mint: "MintLate2", created_timestamp: tLaunch2 },
      { mint: "MintErr33", created_timestamp: tLaunch3 },
    ];
    let apiMode = "live";
    const stubFetch = async (url) => {
      if (url.includes("frontend-api-v3.pump.fun")) {
        if (!url.includes("offset=0")) return { ok: true, status: 200, text: async () => "[]" };
        const payload = apiMode === "live" ? liveCoins : [...liveCoins, { mint: "MintMiss4", created_timestamp: tMissed }];
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      }
      if (url.includes("api.rugcheck.xyz")) {
        if (url.includes("MintLate2")) {
          return { ok: false, status: 400, text: async () => JSON.stringify({ error: "unable to generate report" }) };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ risks: [{ level: "warn", name: "x" }], score_normalised: 10 }),
        };
      }
      if (url.includes("api.dexscreener.com")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify([{ pairAddress: "Pool1", dexId: "pumpswap", priceUsd: "0.05", liquidity: { usd: 4000 } }]),
        };
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const tDiscover = tLaunch1 + 60 * 60_000; // Mint1=60m, Mint2=100m, Mint3=65m
    await discoverAndEnroll({
      dataDir: dir,
      windowDate: W,
      fetchImpl: stubFetch,
      sleepImpl: async () => {},
      nowMs: () => tDiscover,
    });

    const primaryRecords = await scorePrimaryReady({
      dataDir: dir,
      fetchImpl: stubFetch,
      fetchFactsImpl: async (mint) => {
        if (mint === "MintErr33") throw new RpcError("RPC timed out", "timeout");
        return cleanClassicFacts();
      },
      nowMs: () => tDiscover,
    });
    assert.equal(primaryRecords.length, 3);

    const lateRec = primaryRecords.find((r) => r.mint === "MintLate2");
    assert.deepEqual(lateRec.verdict_class, { class: "scan-failed", failureClass: "missed-deadline" });
    assert.equal(lateRec.buyer_action, 0);
    assert.equal(lateRec.score, null);
    assert.equal(lateRec.baseline.readable, true); // baseline STILL captured on missed-deadline!
    assert.equal(lateRec.rugcheck.verdict, null); // HTTP 400 recorded as missing

    const errRec = primaryRecords.find((r) => r.mint === "MintErr33");
    assert.deepEqual(errRec.verdict_class, { class: "scan-failed", failureClass: "rpc-timeout" });
    assert.equal(errRec.buyer_action, 0);

    const okRec = primaryRecords.find((r) => r.mint === "MintOk111");
    assert.equal(okRec.verdict_class.class, "determinate");
    assert.equal(typeof okRec.shadow.score, "number");
    assert.equal(okRec.rugcheck.verdict, "WARNING");
    assert.equal(okRec.rugcheck.action, 0);

    // Horizon pass at tLaunch1 + 12h: MintOk111 gets 12h, MintLate2 (already > 14h since tLaunch2) gets missed-deadline 12h!
    const hRes12 = await runHorizonsPass({
      dataDir: dir,
      fetchFactsImpl: async () => cleanClassicFacts(),
      nowMs: () => tLaunch1 + 12 * 3600_000,
    });
    const hOk12 = hRes12.find((h) => h.mint === "MintOk111" && h.horizon === "12h");
    assert.equal(hOk12.verdict_class.class, "determinate");
    assert.equal("shadow" in hOk12, false);
    assert.equal("baseline" in hOk12, false);

    // Close-window reconciliation finds MintMiss4 missed during live enrollment
    apiMode = "close";
    const recon = await closeWindow(W, {
      dataDir: dir,
      fetchImpl: stubFetch,
      sleepImpl: async () => {},
      nowMs: () => Date.parse("2026-12-02T00:05:00.000Z"),
    });
    assert.deepEqual(recon.enrolled_missed_added, ["MintMiss4"]);
    assert.equal(recon.total_enrolled_after_close, 4);
    assert.equal(existsSync(join(dir, `reconciliation-${W}.json`)), true);

    const finalEnrolled = readJsonlFile(join(dir, "enrollment.jsonl"));
    assert.equal(finalEnrolled.find((e) => e.mint === "MintMiss4").status, "enrolled-missed");
    const finalScores = readJsonlFile(join(dir, "scores.jsonl"));
    const missedScore = finalScores.find((r) => r.mint === "MintMiss4");
    assert.deepEqual(missedScore.verdict_class, { class: "scan-failed", failureClass: "missed-enrollment" });
    assert.equal(missedScore.buyer_action, 0);
    assert.equal(missedScore.baseline.close_time_baseline, true);
    assert.equal(missedScore.baseline.readable, true);

    const status = getStatus({ dataDir: dir });
    assert.equal(status.per_window[W].enrolled, 3);
    assert.equal(status.per_window[W].enrolled_missed, 1);
    assert.equal(status.per_window[W].scored_primary, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
