// Offline unit tests for §13 analyzeStudy decision rules (Prompt 16 §3 & Prompt 16b Rulings 3–4).
import test from "node:test";
import assert from "node:assert/strict";
import { analyzeStudy } from "./lib-v2.mjs";

const WINDOWS = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"];

function makeMint(idx, {
  action = 0,
  verdictClass = "determinate",
  reasons = [],
  failureClass = null,
  outcome = "false",
  rcAction = 0,
  shadowBand = "LOWER OBSERVED RISK",
  horizon12Action = null,
  horizon24Action = null,
} = {}) {
  const mint = `Mint_${String(idx).padStart(3, "0")}`;
  const window = WINDOWS[idx % WINDOWS.length];
  const enrollee = {
    mint,
    window,
    buyer_action: action,
    verdict_class:
      verdictClass === "scan-failed"
        ? { class: "scan-failed", failureClass: failureClass ?? "rpc-error" }
        : verdictClass === "indeterminate"
          ? { class: "indeterminate", reasons }
          : { class: "determinate" },
    rugcheck: rcAction === null ? { verdict: null, action: null } : { verdict: rcAction === 1 ? "DANGER" : "GOOD", action: rcAction },
    shadow: shadowBand === null ? { unavailable: "missing" } : { score: shadowBand === "HIGH RISK" ? 65 : 10, band: shadowBand, gate: null },
  };
  const label = { mint, window, went_bad: outcome };
  const hRows = [];
  if (horizon12Action !== null) hRows.push({ mint, window, horizon: "12h", buyer_action: horizon12Action });
  if (horizon24Action !== null) hRows.push({ mint, window, horizon: "24h", buyer_action: horizon24Action });
  return { enrollee, label, hRows };
}

/**
 * Helper building a clean 100-enrollee dataset where every bar passes:
 * TP=28, FN=7 (bad=35, hit=80%), FP=7, TN=58 (FDP=7/35=20%, FPR=7/65=10.8%),
 * RugCheck TP_rc=14, FN_rc=21, FP_rc=14, TN_rc=51 (rcHit=40%, rcFDP=50%).
 */
function buildCleanPassingDataset() {
  const enrollees = [];
  const labels = [];
  const horizons = [];
  let idx = 0;
  const push = (opts, count) => {
    for (let k = 0; k < count; k++) {
      const m = makeMint(idx++, opts);
      enrollees.push(m.enrollee);
      labels.push(m.label);
      horizons.push(...m.hRows);
    }
  };
  // TP = 28 (rc catches 14, misses 14)
  push({ action: 1, outcome: "true", rcAction: 1, shadowBand: "HIGH RISK", horizon12Action: 1, horizon24Action: 1 }, 14);
  push({ action: 1, outcome: "true", rcAction: 0, shadowBand: "LOWER OBSERVED RISK", horizon12Action: 1, horizon24Action: 1 }, 14);
  // FN = 7
  push({ action: 0, outcome: "true", rcAction: 0, shadowBand: "LOWER OBSERVED RISK", horizon12Action: 1, horizon24Action: 1 }, 7);
  // FP = 7 (rc false-alarms on 14)
  push({ action: 1, outcome: "false", rcAction: 1, shadowBand: "HIGH RISK", horizon12Action: 1, horizon24Action: 0 }, 7);
  push({ action: 0, outcome: "false", rcAction: 1, shadowBand: "HIGH RISK", horizon12Action: 0, horizon24Action: 0 }, 7);
  // TN = 51
  push({ action: 0, outcome: "false", rcAction: 0, shadowBand: "LOWER OBSERVED RISK", horizon12Action: 0, horizon24Action: 0 }, 51);
  return { enrollees, labels, horizons, controls: { overall: "pass" } };
}

test("clean passing dataset meets all §13 bars and populates shadow/horizon secondary tables", () => {
  const ds = buildCleanPassingDataset();
  const out = analyzeStudy(ds);
  assert.equal(out.disposition, "met the pre-registered acceptance bars");
  assert.equal(out.bars.resolved.hit.hitRate, 28 / 35);
  assert.equal(out.bars.resolved.fdp.fdp, 7 / 35);
  assert.ok(out.bars.resolved.cost.margin >= 5);
  assert.equal(out.bars.resolved.paired.pass, true);
  assert.equal(out.shadow.coveredResolved, 100);
  assert.equal(out.horizons["12h"].pairedResolvedCount, 100);
  assert.equal(out.horizons["12h"].actionChangedCount, 7); // 7 FN flipped to action=1 at 12h
  assert.equal(out.horizons["24h"].pairedResolvedCount, 100);
});

test("controls failed overrides every bar -> controls failed disposition", () => {
  const ds = buildCleanPassingDataset();
  ds.controls = { overall: "fail" };
  const out = analyzeStudy(ds);
  assert.equal(out.disposition, "controls failed — no disposition");
});

test("sample, coverage (79%), and comparator-sample gates fire in strict priority order", () => {
  // 24 resolved bad -> inconclusive — insufficient sample
  {
    const ds = buildCleanPassingDataset();
    for (let i = 0; i < 11; i++) ds.labels[i].went_bad = "false"; // 35 -> 24 bad
    const out = analyzeStudy(ds);
    assert.equal(out.disposition, "inconclusive — insufficient sample");
  }

  // Coverage 79% (< 80%) -> inconclusive — scoring coverage
  {
    const ds = buildCleanPassingDataset();
    for (let i = 0; i < 21; i++) {
      ds.enrollees[i + 50].verdict_class = { class: "indeterminate", reasons: ["exit-depth"] };
    }
    const out = analyzeStudy(ds);
    assert.equal(out.coverage.determinateShare, 0.79);
    assert.equal(out.disposition, "inconclusive — scoring coverage");
  }

  // Paired comparator minimums unmet (< 60 paired) -> inconclusive — comparator sample
  {
    const ds = buildCleanPassingDataset();
    for (let i = 45; i < 100; i++) {
      ds.enrollees[i].rugcheck = { verdict: null, action: null }; // only 45 paired left
    }
    const out = analyzeStudy(ds);
    assert.equal(out.bars.comparatorSample.pairedEnrolled, 45);
    assert.equal(out.disposition, "inconclusive — comparator sample");
  }
});

test("hit below bar and FDP above bar -> did not meet the pre-registered acceptance bars", () => {
  // Hit < 0.50 (TP=10, FN=25 -> hit=28.6%)
  {
    const ds = buildCleanPassingDataset();
    for (let i = 0; i < 18; i++) ds.enrollees[i].buyer_action = 0;
    const out = analyzeStudy(ds);
    assert.equal(out.disposition, "did not meet the pre-registered acceptance bars");
    assert.equal(out.bars.resolved.hit.pass, false);
  }

  // FDP > 0.40 (make 22 TN into FP: FP=29, TP=28 -> FDP=29/57=50.9%)
  {
    const ds = buildCleanPassingDataset();
    for (let i = 55; i < 77; i++) ds.enrollees[i].buyer_action = 1;
    const out = analyzeStudy(ds);
    assert.equal(out.disposition, "did not meet the pre-registered acceptance bars");
    assert.equal(out.bars.resolved.fdp.pass, false);
  }
});

test("abstention-heavy dataset includes indeterminate and scan-failed bad tokens in denominator", () => {
  // 100 determinate? No, 80 determinate (passes coverage >=80%), 15 indeterminate bad (action=0), 5 scan-failed bad (action=0)
  // Determinate has 15 TP bad + 65 TN good (would look like 100% hit if abstentions were excluded!)
  // Across ALL 35 bad: TP=15, FN=20 -> hit = 15/35 = 42.9% < 0.50 -> did not meet!
  const enrollees = [];
  const labels = [];
  let idx = 0;
  const add = (opts, n) => {
    for (let i = 0; i < n; i++) {
      const m = makeMint(idx++, opts);
      enrollees.push(m.enrollee);
      labels.push(m.label);
    }
  };
  add({ action: 1, outcome: "true", rcAction: 1, shadowBand: "HIGH RISK" }, 15);
  add({ action: 0, verdictClass: "indeterminate", reasons: ["concentration"], outcome: "true", rcAction: 0 }, 15);
  add({ action: 0, verdictClass: "scan-failed", failureClass: "rpc-timeout", outcome: "true", rcAction: 0 }, 5);
  add({ action: 0, outcome: "false", rcAction: 1 }, 20);
  add({ action: 0, outcome: "false", rcAction: 0 }, 45);
  const out = analyzeStudy({ enrollees, labels, controls: { overall: "pass" } });
  assert.equal(out.coverage.determinateShare, 0.80);
  assert.equal(out.primaryMetrics.hitRate, 15 / 35);
  assert.equal(out.disposition, "did not meet the pre-registered acceptance bars");
});

test("worst-case vs straddle resolved fail (Ruling 3): flips pass->inconclusive vs resolved fail->did not meet", () => {
  // Case A: resolved passes FDP at boundary (TP=15, FP=10 -> FDP=10/25=0.40, hit=15/26=57.7%),
  // plus ONE unresolved flagged mint (action=1, outcome=unknown).
  // Resolved passes FDP (10/25 = 0.40 <= 0.40), worst case makes it 11/26 = 42.3% > 0.40 -> inconclusive — unresolved outcomes!
  {
    const enrollees = [];
    const labels = [];
    let idx = 0;
    const add = (opts, n) => {
      for (let i = 0; i < n; i++) {
        const m = makeMint(idx++, opts);
        enrollees.push(m.enrollee);
        labels.push(m.label);
      }
    };
    add({ action: 1, outcome: "true", rcAction: 0 }, 15);
    add({ action: 0, outcome: "true", rcAction: 0 }, 11); // bad=26, hit=15/26=57.7%, rcHit=0
    add({ action: 1, outcome: "false", rcAction: 1 }, 10); // FDP=10/25=0.40, rcFDP=1.0
    add({ action: 0, outcome: "false", rcAction: 0 }, 63);
    // 1 unresolved flagged mint -> breaks FDP in worst case (11/26 = 0.423 > 0.40)
    add({ action: 1, outcome: "unknown", rcAction: 0 }, 1);
    const out = analyzeStudy({ enrollees, labels, controls: { overall: "pass" } });
    assert.equal(out.bars.resolved.allPass, true);
    assert.equal(out.bars.worstCase.fdp.pass, false);
    assert.equal(out.bars.worstCase.fdp.minLabelsToOverturn, 1);
    assert.equal(out.disposition, "inconclusive — unresolved outcomes");
  }

  // Case B (Straddle per Ruling 3): resolved FAILS FDP (TP=15, FP=11 -> FDP=11/26=0.423 > 0.40),
  // even though 2 unresolved action=1 mints exist (best case 17/28? No: 11/28 = 39.3% would pass!).
  // Per Ruling 3 resolved fails FIRST -> did not meet the pre-registered acceptance bars!
  {
    const enrollees = [];
    const labels = [];
    let idx = 0;
    const add = (opts, n) => {
      for (let i = 0; i < n; i++) {
        const m = makeMint(idx++, opts);
        enrollees.push(m.enrollee);
        labels.push(m.label);
      }
    };
    add({ action: 1, outcome: "true", rcAction: 0 }, 15);
    add({ action: 0, outcome: "true", rcAction: 0 }, 11);
    add({ action: 1, outcome: "false", rcAction: 1 }, 11); // resolved FDP = 11/26 = 42.3% > 40%
    add({ action: 0, outcome: "false", rcAction: 0 }, 61);
    add({ action: 1, outcome: "unknown", rcAction: 0 }, 2);
    const out = analyzeStudy({ enrollees, labels, controls: { overall: "pass" } });
    assert.equal(out.bars.resolved.fdp.pass, false);
    assert.equal(out.disposition, "did not meet the pre-registered acceptance bars");
  }

  // Case C: best case also fails (TP=15, FP=20, 1 unresolved) -> did not meet
  {
    const enrollees = [];
    const labels = [];
    let idx = 0;
    const add = (opts, n) => {
      for (let i = 0; i < n; i++) {
        const m = makeMint(idx++, opts);
        enrollees.push(m.enrollee);
        labels.push(m.label);
      }
    };
    add({ action: 1, outcome: "true", rcAction: 0 }, 15);
    add({ action: 0, outcome: "true", rcAction: 0 }, 11);
    add({ action: 1, outcome: "false", rcAction: 1 }, 20);
    add({ action: 0, outcome: "false", rcAction: 0 }, 53);
    add({ action: 1, outcome: "unknown", rcAction: 0 }, 1);
    const out = analyzeStudy({ enrollees, labels, controls: { overall: "pass" } });
    assert.equal(out.disposition, "did not meet the pre-registered acceptance bars");
  }
});

test("shadow unavailable and incomplete horizon tables never disturb disposition", () => {
  const ds = buildCleanPassingDataset();
  ds.enrollees[0].shadow = { unavailable: "missing-legacy-field" };
  ds.horizons = ds.horizons.filter((h) => h.horizon === "12h"); // zero 24h rows
  const out = analyzeStudy(ds);
  assert.equal(out.disposition, "met the pre-registered acceptance bars");
  assert.equal(out.shadow.coveredResolved, 99);
  assert.equal(out.horizons["12h"].pairedResolvedCount, 100);
  assert.equal(out.horizons["24h"].pairedResolvedCount, 0);
});
