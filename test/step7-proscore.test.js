// Step 7 — proscore integration: deep signals (U3/U4/U6) replace the
// explicit not-available entries when supplied; absent input keeps
// them; core score/band/gate pass through untouched.
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildProAssessment, ProScoreInputError } from "../src/lib/scoring/proscore.js";
import { scoreMint } from "../src/lib/risk.js";

function cleanCore() {
  return scoreMint({
    mintAuthorityActive: false, freezeAuthorityActive: false,
    topHolderPct: 5, top10HolderPct: 20, holderCount: 100, supplyUi: 1000000,
    liquidity: { status: "detected" },
  });
}

const fundingCluster = {
  kind: "shared-funding-report",
  groups: [
    { funder: "Funder1111111111111111111111111111111111111", ownersFunded: 3, sharePct: 34, flagConfiguration: "shared-funder-is-deployer" },
  ],
  coverage: { distinctOwners: 12, truncatedOwners: 1, budgetPerOwner: 30, signaturesScanned: 40, txRead: 25, truncated: true },
  signalCandidate: {
    key: "funding-linked-cluster-share", class: 2, status: "observed", weight: null,
    weightNote: "§9 names two flag configurations and assigns neither a level; carried fact-only.",
    flagConfigurations: ["shared-funder-is-deployer"],
    evidence: { largestGroupSharePct: 34 },
  },
};

const creatorFacts = {
  kind: "creator-facts",
  applicable: true,
  observedLaunches: { count: 4, summary: "4 observed launches in scanned history (coverage: 900 signatures, 210 transactions read)" },
  coverage: { signaturesScanned: 900, txRead: 210, truncated: false },
  signalCandidate: {
    key: "deployer-history", class: 2, status: "observed", weight: null,
    weightNote: "Strongest Class-2 signal per §10.2; no §1(a) level assigned, weight null.",
    evidence: { creator: "Creator11111111111111111111111111111111111", launchesObserved: 4 },
  },
};

const firstSlot = {
  kind: "first-slot-concentration",
  applicable: true,
  coverage: { txRead: 12, truncated: false },
  signalCandidate: {
    key: "first-slot-buyer-concentration", class: 2, status: "observed", weight: null,
    weightNote: "§9 U6 assigns no weight level; fact-only.",
    evidence: { creationSlot: 123, firstSlotOver5Pct: [{ buyer: "Buyer111111111111111111111111111111111111", sharePct: 6 }] },
  },
};

test("step7 proscore: without deep signals, deployer/funding/U6 stay explicit not-available", () => {
  const { proAssessment } = buildProAssessment({ core: cleanCore() });
  for (const key of ["deployer-history", "funding-linked-cluster-share", "first-slot-buyer-concentration"]) {
    const c = proAssessment.contributions.find((x) => x.signal === key);
    assert.ok(c, key);
    assert.equal(c.status, "not-available");
    assert.equal(c.weight, null);
    assert.equal(c.numericEffect, "none");
  }
});

test("step7 proscore: supplied deep signals become real itemised contributions with coverage", () => {
  const core = cleanCore();
  const { proAssessment } = buildProAssessment({
    core,
    deepSignals: { fundingCluster, creatorFacts, firstSlot },
  });
  const dep = proAssessment.contributions.find((x) => x.signal === "deployer-history");
  assert.equal(dep.status, "fact-only");
  assert.equal(dep.evidence.coverage.signaturesScanned, 900);
  const fund = proAssessment.contributions.find((x) => x.signal === "funding-linked-cluster-share");
  assert.equal(fund.status, "fact-only");
  assert.equal(fund.evidence.truncated, true); // truncated coverage visible on the contribution
  assert.match(fund.note, /truncated/i);
  const u6 = proAssessment.contributions.find((x) => x.signal === "first-slot-buyer-concentration");
  assert.equal(u6.status, "fact-only");
  assert.equal(u6.evidence.coverage.txRead, 12);
  // Fact rows ride along
  assert.ok(proAssessment.facts.some((f) => f.key === "shared-funding-group"));
  assert.ok(proAssessment.facts.some((f) => f.key === "creator-observed-launches"));
  // Core untouched
  assert.equal(proAssessment.coreScore.score, core.score);
  assert.equal(proAssessment.coreScore.band, core.band);
  assert.equal(proAssessment.coreScore.gate, core.gate);
  assert.equal(proAssessment.coreScoreUnchanged, true);
  assert.equal(proAssessment.scoreAdjustment, null);
});

test("step7 proscore: a not-available deep result stays not-available (no silent zero-fill)", () => {
  const na = {
    kind: "creator-facts", applicable: false,
    reason: "not a pump.fun mint: creator history is not available",
    coverage: null,
    signalCandidate: { key: "deployer-history", class: 2, status: "not-available", weight: null, evidence: {} },
  };
  const { proAssessment } = buildProAssessment({ core: cleanCore(), deepSignals: { creatorFacts: na } });
  const dep = proAssessment.contributions.find((x) => x.signal === "deployer-history");
  assert.equal(dep.status, "not-available");
});

test("step7 proscore: malformed deep signals fail typed", () => {
  assert.throws(
    () => buildProAssessment({ core: cleanCore(), deepSignals: { fundingCluster: { kind: "wrong-kind", signalCandidate: { weight: null } } } }),
    ProScoreInputError,
  );
  assert.throws(
    () => buildProAssessment({ core: cleanCore(), deepSignals: { creatorFacts: { kind: "creator-facts", signalCandidate: { weight: "enormous" } } } }),
    ProScoreInputError,
  );
});
