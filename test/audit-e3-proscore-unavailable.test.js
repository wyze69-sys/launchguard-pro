// Part E3 regression tests: proscore handles status === "not-available" +
// string reason variants directly without signalCandidate, and CLI scan --deep
// passes deep results directly without the proReady null-replacement workaround.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildProAssessment, ProScoreInputError } from "../src/lib/scoring/proscore.js";
import { fetchFirstSlotConcentration } from "../src/lib/checks/deep.js";
import { scoreMint } from "../src/lib/risk.js";
import { makeResponder, MINT_CLASSIC } from "./step2-stub.js";

const execFileAsync = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

function cleanCore() {
  return scoreMint({
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    topHolderPct: 5,
    top10HolderPct: 20,
    holderCount: 100,
    supplyUi: 1000000,
    liquidity: { status: "detected" },
  });
}

const PRE_FIX_AVAILABLE_PRO_ASSESSMENT = {
  kind: "pro-assessment",
  version: 1,
  headline: "Pro assessment adds the itemised Class-2 signal coverage on top of the core score; each signal’s availability is listed entry by entry below.",
  coreScore: { score: 0, band: "LOWER OBSERVED RISK", gate: null, gatesFired: [], flags: [] },
  coreScoreUnchanged: true,
  scoreAdjustment: null,
  assessment: {
    lpControlRisk: "unknown",
    highestAppliedWeight: null,
    riskReductionApplies: false,
    appliedContributionCount: 0,
    notAvailableCount: 4,
  },
  contributions: [
    {
      signal: "lp-majority-single-plain-wallet",
      source: "step5 lp.js (§1(a) indicative weighting, §10.2 Class 2)",
      status: "not-available",
      weight: null,
      direction: "none",
      numericEffect: "none",
      evidence: null,
      note: "LP evidence was not supplied for this mint, so this signal could not be evaluated. Recorded as not available; it contributes nothing and hides nothing.",
    },
    {
      signal: "lp-lock-expiring-within-30-days",
      source: "step5 lp.js (§1(a) indicative weighting, §10.2 Class 2)",
      status: "not-available",
      weight: null,
      direction: "none",
      numericEffect: "none",
      evidence: null,
      note: "LP evidence was not supplied for this mint, so this signal could not be evaluated. Recorded as not available; it contributes nothing and hides nothing.",
    },
    {
      signal: "lp-majority-burned-or-long-locked",
      source: "step5 lp.js (§1(a) indicative weighting, §10.2 Class 2)",
      status: "not-available",
      weight: null,
      direction: "none",
      numericEffect: "none",
      evidence: null,
      note: "LP evidence was not supplied for this mint, so the risk-reduction check could not be evaluated. Recorded as not available.",
    },
    {
      signal: "pool-origin",
      source: "step5 lp.js (§1(a) indicative weighting, §10.2 Class 2)",
      status: "not-available",
      weight: null,
      direction: "none",
      numericEffect: "none",
      evidence: null,
      note: "LP evidence was not supplied for this mint, so pool origin is not available.",
    },
    {
      signal: "deployer-history",
      source: "step7 deep.js U4 creator facts (§10.2 Class 2, strongest published signal)",
      status: "fact-only",
      weight: null,
      direction: "none",
      numericEffect: "none",
      evidence: {
        launchesObserved: 2,
        coverage: { signaturesScanned: 20, txRead: 10, truncated: false },
        truncated: false,
      },
      note: "weight null",
    },
    {
      signal: "funding-linked-cluster-share",
      source: "step7 deep.js U3 shared-funding report (§10.2 Class 2)",
      status: "fact-only",
      weight: null,
      direction: "none",
      numericEffect: "none",
      evidence: {
        largestGroupSharePct: 34,
        coverage: {
          distinctOwners: 12,
          truncatedOwners: 0,
          budgetPerOwner: 30,
          signaturesScanned: 40,
          txRead: 25,
          truncated: false,
        },
        truncated: false,
      },
      note: "carried fact-only",
    },
    {
      signal: "first-slot-buyer-concentration",
      source: "step7 deep.js U6 first-slot concentration (§9 U6, pump.fun only)",
      status: "fact-only",
      weight: null,
      direction: "none",
      numericEffect: "none",
      evidence: {
        creationSlot: 100,
        coverage: { txRead: 12, truncated: false },
        truncated: false,
      },
      note: "fact-only",
    },
  ],
  facts: [
    {
      key: "shared-funding-group",
      class: 3,
      text: "Owners of 34% of supply share earliest observed funder Funder1111111111111111111111111111111111111 (funded 3 of the top-holder owners). Shared funding is evidence of a relationship, not proof of coordination.",
      source: "step7 deep.js U3 shared-funding report",
    },
    {
      key: "creator-observed-launches",
      class: 3,
      text: "2 observed launches",
      source: "step7 deep.js U4 creator facts",
    },
  ],
};

test("E3: real deep.js U6 non-pump not-available result + U3/U4 not-available variants without signalCandidate pass proscore and preserve reason notes", async () => {
  const realU6NonPump = await fetchFirstSlotConcentration({
    mint: MINT_CLASSIC,
    transport: { async call() { return { value: null }; } },
  });
  assert.equal(realU6NonPump.status, "not-available");
  assert.equal(realU6NonPump.signalCandidate, undefined);

  const u3NotAvailable = {
    kind: "shared-funding-report",
    status: "not-available",
    reason: "Shared funding evidence not available: no walkable non-excluded holder owners.",
    coverage: null,
  };
  const u4NotAvailable = {
    kind: "creator-facts",
    status: "not-available",
    reason: "Creator lineage not available: mint creation history could not be inspected.",
    coverage: null,
  };

  const { proAssessment } = buildProAssessment({
    core: cleanCore(),
    deepSignals: {
      fundingCluster: u3NotAvailable,
      creatorFacts: u4NotAvailable,
      firstSlot: realU6NonPump,
    },
  });

  const checks = [
    ["funding-linked-cluster-share", u3NotAvailable.reason],
    ["deployer-history", u4NotAvailable.reason],
    ["first-slot-buyer-concentration", realU6NonPump.reason],
  ];
  for (const [signal, expectedReason] of checks) {
    const row = proAssessment.contributions.find((c) => c.signal === signal);
    assert.ok(row, `missing contribution for ${signal}`);
    assert.equal(row.status, "not-available");
    assert.equal(row.weight, null);
    assert.equal(row.direction, "none");
    assert.equal(row.numericEffect, "none");
    assert.equal(row.note, expectedReason);
  }
  assert.equal(proAssessment.scoreAdjustment, null);
  assert.equal(proAssessment.assessment.appliedContributionCount, 0);
});

test("E3: malformed deep fields without signalCandidate or valid not-available reason still throw ProScoreInputError", () => {
  const cases = [
    { firstSlot: { kind: "first-slot-concentration", status: "ok", reason: "no candidate" } },
    { fundingCluster: { kind: "shared-funding-report", status: "ok" } },
    { creatorFacts: { kind: "creator-facts" } },
    { firstSlot: { kind: "first-slot-concentration", status: "not-available" } },
    { firstSlot: { kind: "first-slot-concentration", status: "not-available", reason: 42 } },
    { firstSlot: { kind: "first-slot-concentration", status: "not-available", reason: "   " } },
    { firstSlot: { kind: "wrong-kind", status: "not-available", reason: "wrong kind" } },
  ];
  for (const deepSignals of cases) {
    assert.throws(
      () => buildProAssessment({ core: cleanCore(), deepSignals }),
      ProScoreInputError,
      JSON.stringify(deepSignals),
    );
  }
});

test("E3: available deep-signal fixtures produce contributions and assessment byte-identical to pre-fix baseline", () => {
  const actual = buildProAssessment({
    core: cleanCore(),
    deepSignals: {
      fundingCluster: {
        kind: "shared-funding-report",
        groups: [{ funder: "Funder1111111111111111111111111111111111111", ownersFunded: 3, sharePct: 34, flagConfiguration: "shared-funder-is-deployer" }],
        coverage: { distinctOwners: 12, truncatedOwners: 0, budgetPerOwner: 30, signaturesScanned: 40, txRead: 25, truncated: false },
        signalCandidate: { key: "funding-linked-cluster-share", class: 2, status: "observed", weight: null, weightNote: "carried fact-only", evidence: { largestGroupSharePct: 34 } },
      },
      creatorFacts: {
        kind: "creator-facts",
        applicable: true,
        observedLaunches: { count: 2, summary: "2 observed launches" },
        coverage: { signaturesScanned: 20, txRead: 10, truncated: false },
        signalCandidate: { key: "deployer-history", class: 2, status: "observed", weight: null, weightNote: "weight null", evidence: { launchesObserved: 2 } },
      },
      firstSlot: {
        kind: "first-slot-concentration",
        applicable: true,
        coverage: { txRead: 12, truncated: false },
        signalCandidate: { key: "first-slot-buyer-concentration", class: 2, status: "observed", weight: null, weightNote: "fact-only", evidence: { creationSlot: 100 } },
      },
    },
  });

  assert.equal(JSON.stringify(actual.proAssessment), JSON.stringify(PRE_FIX_AVAILABLE_PRO_ASSESSMENT));
});

test("E3: CLI scan --deep preserves stdout keys and verdict while propagating deep not-available reason directly", async () => {
  const respond = makeResponder();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      const { method, params } = JSON.parse(body);
      try {
        const result = await respond(method, params);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
      } catch (err) {
        res.statusCode = 500;
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: err.message } }));
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI, "scan", MINT_CLASSIC, "--deep"],
      { env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint } },
    );
    const out = JSON.parse(stdout);
    assert.deepEqual(
      Object.keys(out),
      ["schema_version", "command", "mint", "cluster", "elapsed_ms", "slot", "data_as_of", "endpoint", "score", "band", "gate", "gates_fired", "flags", "digest", "report", "deep", "proAssessment"],
    );
    assert.equal(out.score, 15);
    assert.equal(out.band, "LOWER OBSERVED RISK");
    assert.equal(out.gate, null);
    const firstSlotContrib = out.proAssessment.contributions.find(
      (c) => c.signal === "first-slot-buyer-concentration",
    );
    assert.equal(firstSlotContrib.status, "not-available");
    assert.equal(firstSlotContrib.weight, null);
    assert.equal(firstSlotContrib.numericEffect, "none");
    assert.equal(firstSlotContrib.note, out.deep.firstSlot.reason);
  } finally {
    server.close();
  }
});
