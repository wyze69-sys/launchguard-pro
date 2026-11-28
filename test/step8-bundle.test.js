// Step 8 / §9 U1 — reproducible evidence bundle tests (offline).
//
// Fixture scans run over the step-2 stub transport wrapped in the
// recording transport; verification must replay the recorded pairs
// through the same batchfetch derivation code and reproduce the
// report exactly. Tamper cases must fail loudly, naming the check.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BUNDLE_VERSION,
  RULE_SET,
  createRecordingTransport,
  createReplayTransport,
  buildBundle,
  serializeBundle,
  captureScan,
  verifyBundle,
  groupForCall,
} from "../src/lib/evidence/bundle.js";
import { fetchGateFacts } from "../src/lib/chain/batchfetch.js";
import { scoreMint } from "../src/lib/risk.js";
import { buildReport, digestReport } from "../src/lib/report.js";
import { buildReportMemo } from "../src/lib/memo.js";
import { makeResponder, createStubTransport, MINT_CLASSIC, MINT_2022 } from "./step2-stub.js";

const cloneBundle = (bundle) => JSON.parse(serializeBundle(bundle));
const failedChecks = (verdict) => verdict.checks.filter((c) => !c.ok).map((c) => c.name);

test("recording transport records every pair verbatim, grouped per fact", async () => {
  const recorder = createRecordingTransport(createStubTransport(makeResponder()));
  const facts = await fetchGateFacts(MINT_CLASSIC, { transport: recorder.transport });
  assert.ok(recorder.pairs.length >= 14, `expected >=14 pairs, got ${recorder.pairs.length}`);
  const groups = new Set(recorder.pairs.map((p) => p.group));
  for (const g of ["mint-account", "mint-account-raw", "holders", "epoch", "liquidity"]) {
    assert.ok(groups.has(g), `missing group ${g}`);
  }
  for (const p of recorder.pairs) {
    assert.equal(typeof p.method, "string");
    assert.ok(Array.isArray(p.params));
    assert.ok("result" in p);
    assert.equal(typeof p.fetchedAt, "string");
  }
  const largest = recorder.pairs.find((p) => p.group === "holders");
  assert.equal(largest.slot, 777); // slot read from the response context
  assert.equal(largest.result.value[0].amount, "400000"); // verbatim
  assert.equal(facts.topHolderPct, 40); // scan itself unaffected by recording
  assert.equal(groupForCall("getMultipleAccounts", [[MINT_CLASSIC], { encoding: "base64" }]), "mint-account-raw");
  assert.equal(groupForCall("getMultipleAccounts", [["a", "b"], { encoding: "jsonParsed" }]), "holder-accounts");
});

test("fixture deep-scan bundle round-trips: verify reproduces score, band and digest exactly", async () => {
  const { bundle, digest } = await captureScan({
    mint: MINT_CLASSIC,
    transport: createStubTransport(makeResponder()),
    tier: "deep",
  });
  assert.equal(bundle.bundleVersion, BUNDLE_VERSION);
  assert.equal(bundle.ruleSet.riskJsSha256, RULE_SET.riskJsSha256);
  assert.equal(bundle.digest, digest);
  assert.equal(bundle.report.digest, digest);
  assert.ok(bundle.about.doesNotProve.includes("authenticity"), "honest limit rides in the about field");

  const verdict = await verifyBundle(cloneBundle(bundle));
  assert.equal(verdict.ok, true, JSON.stringify(verdict.checks, null, 2));
  assert.equal(verdict.digestMatch, true);
  assert.equal(verdict.recomputedScore, bundle.report.score);
  assert.equal(verdict.recomputedBand, bundle.report.band);
  assert.equal(verdict.anchorMatch, null); // no anchor in this bundle
});

test("fixture gate-tier Token-2022 bundle round-trips (gated mint)", async () => {
  const { bundle } = await captureScan({
    mint: MINT_2022,
    transport: createStubTransport(makeResponder()),
    tier: "gate",
  });
  assert.equal(bundle.report.score, scoreMint(bundle.report.facts).score);
  const verdict = await verifyBundle(cloneBundle(bundle));
  assert.equal(verdict.ok, true, JSON.stringify(verdict.checks, null, 2));
  assert.equal(verdict.recomputedScore, bundle.report.score);
});

test("verify-bundle is fully offline: it succeeds while global fetch throws", async () => {
  const { bundle } = await captureScan({
    mint: MINT_CLASSIC,
    transport: createStubTransport(makeResponder()),
    tier: "deep",
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("network is disabled in this test");
  };
  try {
    const verdict = await verifyBundle(cloneBundle(bundle));
    assert.equal(verdict.ok, true, JSON.stringify(verdict.checks, null, 2));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("tamper: flipping one stored response value fails, naming the recompute checks", async () => {
  const { bundle } = await captureScan({
    mint: MINT_CLASSIC,
    transport: createStubTransport(makeResponder()),
    tier: "deep",
  });
  const tampered = cloneBundle(bundle);
  const pair = tampered.evidence.pairs.find((p) => p.group === "holders");
  pair.result.value[0].amount = "100000"; // top holder 40% -> 10% (Owner1 50% -> 20% of float)
  const verdict = await verifyBundle(tampered);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.digestMatch, false);
  assert.ok(failedChecks(verdict).includes("facts-recompute"), JSON.stringify(verdict.checks));
  assert.ok(failedChecks(verdict).includes("score-recompute"), JSON.stringify(verdict.checks));
  assert.notEqual(verdict.recomputedScore, bundle.report.score);
});

test("tamper: removing one recorded pair fails, naming evidence-completeness", async () => {
  const { bundle } = await captureScan({
    mint: MINT_CLASSIC,
    transport: createStubTransport(makeResponder()),
    tier: "deep",
  });
  const tampered = cloneBundle(bundle);
  const idx = tampered.evidence.pairs.findIndex((p) => p.group === "liquidity");
  tampered.evidence.pairs.splice(idx, 1);
  tampered.evidence.pairCount -= 1;
  const verdict = await verifyBundle(tampered);
  assert.equal(verdict.ok, false);
  assert.ok(failedChecks(verdict).includes("evidence-completeness"), JSON.stringify(verdict.checks));
});

test("tamper: truncating the pair list fails loudly", async () => {
  const { bundle } = await captureScan({
    mint: MINT_CLASSIC,
    transport: createStubTransport(makeResponder()),
    tier: "deep",
  });
  const tampered = cloneBundle(bundle);
  tampered.evidence.pairs = tampered.evidence.pairs.slice(0, 3);
  const verdict = await verifyBundle(tampered);
  assert.equal(verdict.ok, false);
  assert.ok(failedChecks(verdict).length >= 1);
});

test("tamper: swapping the stored digest fails, naming report-digest", async () => {
  const { bundle } = await captureScan({
    mint: MINT_CLASSIC,
    transport: createStubTransport(makeResponder()),
    tier: "gate",
  });
  const tampered = cloneBundle(bundle);
  tampered.digest = "0".repeat(64);
  tampered.report.digest = "0".repeat(64);
  const verdict = await verifyBundle(tampered);
  assert.equal(verdict.ok, false);
  assert.ok(failedChecks(verdict).includes("report-digest"), JSON.stringify(verdict.checks));
});

test("tamper: rule-version mismatch fails, naming rule-version", async () => {
  const { bundle } = await captureScan({
    mint: MINT_CLASSIC,
    transport: createStubTransport(makeResponder()),
    tier: "gate",
  });
  const tampered = cloneBundle(bundle);
  tampered.ruleSet.riskJsSha256 = "f".repeat(64);
  const verdict = await verifyBundle(tampered);
  assert.equal(verdict.ok, false);
  assert.deepEqual(failedChecks(verdict), ["rule-version"]);
});

test("anchor-present bundle: memo anchor fields are compared and match", async () => {
  const recorder = createRecordingTransport(createStubTransport(makeResponder()));
  const facts = await fetchGateFacts(MINT_CLASSIC, { transport: recorder.transport });
  const result = scoreMint(facts);
  const report = buildReport({ mint: MINT_CLASSIC, cluster: "mainnet-beta", facts, result });
  const digest = await digestReport(report);
  const memoText = buildReportMemo(MINT_CLASSIC, result, { digest, timestamp: report.observedAt });
  const bundle = buildBundle({
    report,
    digest,
    pairs: recorder.pairs,
    anchor: { signature: "4".repeat(64), memoText },
    tier: "gate",
  });
  const verdict = await verifyBundle(cloneBundle(bundle));
  assert.equal(verdict.ok, true, JSON.stringify(verdict.checks, null, 2));
  assert.equal(verdict.anchorMatch, true);

  // A memo whose plain fields were hand-edited after anchoring fails.
  const edited = cloneBundle(bundle);
  edited.anchor.memoText = memoText.replace(`score=${report.score}/100`, "score=99/100");
  const editedVerdict = await verifyBundle(edited);
  assert.equal(editedVerdict.ok, false);
  assert.equal(editedVerdict.anchorMatch, false);
  assert.ok(failedChecks(editedVerdict).includes("anchor"));
});

test("recorded failures reproduce: a degraded scan's bundle still verifies", async () => {
  const respond = makeResponder({
    getTokenLargestAccounts: () => {
      throw new Error("Too many accounts requested");
    },
  });
  const { bundle } = await captureScan({
    mint: MINT_CLASSIC,
    transport: createStubTransport(respond),
    tier: "deep",
  });
  const errorPair = bundle.evidence.pairs.find((p) => p.group === "holders");
  assert.ok(errorPair.error.includes("Too many accounts"));
  assert.equal(bundle.report.facts.largestAccountsUnavailable, true);
  const verdict = await verifyBundle(cloneBundle(bundle));
  assert.equal(verdict.ok, true, JSON.stringify(verdict.checks, null, 2));
});

test("replay transport serves only recorded pairs and reports leftovers", async () => {
  const { bundle } = await captureScan({
    mint: MINT_CLASSIC,
    transport: createStubTransport(makeResponder()),
    tier: "gate",
  });
  const replay = createReplayTransport(bundle.evidence.pairs);
  await assert.rejects(() => replay.transport.call("getSlot", []), /no recorded pair/);
  assert.equal(replay.missing.length, 1);
  assert.equal(replay.leftover, bundle.evidence.pairs.length);
});
