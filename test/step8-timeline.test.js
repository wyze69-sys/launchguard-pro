// Step 8 / §9 U2 — risk timeline tests (offline, synthetic state).
//
// The timeline renders the Step-9 watch state format. These tests
// pin: observation order + digests carried through, gaps drawn as
// gaps by the stated median-multiple rule (never interpolated),
// fired alerts reconstructed from alerted_signatures with the
// confirming observation's timestamp + digest, pending transitions
// shown as pending (never as fired), memo-anchor linking, HTML
// escaping of untrusted report-derived strings, and the typed
// mint_not_found error for an absent mint.

import { test } from "node:test";
import assert from "node:assert/strict";

import { buildTimeline, renderTimelineHtml, TimelineError, GAP_MULTIPLE } from "../src/lib/evidence/timeline.js";

const MINT = "MintTimeline1111111111111111111111111111111";
const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQU";
const H = 3600_000;
const T0 = Date.parse("2026-11-20T00:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

function reportObs(ms, { score = 6, band = "LOWER OBSERVED RISK", digest, anchor = false } = {}) {
  return {
    kind: "report",
    timestamp: iso(ms),
    slot: 1000,
    score,
    band,
    gate: null,
    gatesFired: [],
    flagKeys: [],
    flags: [],
    facts: {},
    lpSummary: { status: "detected", poolCount: 1, bucket: "pool-present", lockExpiresAt: null, lockedPct: null, unlockedPct: null },
    sellVerdict: { status: "not-checked", verdict: null },
    confidence: { level: "high", reasons: [] },
    verdict: { decision: "allow", headline: "ALLOW" },
    digest,
    callsUsed: 3,
    scanPath: "steady-state",
    report: {
      cluster: "mainnet-beta",
      ...(anchor ? { anchor: { signature: SIG, memoText: "LG1 test" } } : {}),
    },
  };
}

function stateWith(history, extra = {}) {
  return {
    schema_version: "1",
    version: 1,
    updated_at: iso(T0 + 13 * H),
    fact_cache: null,
    mints: {
      [MINT]: {
        history,
        pending: extra.pending ?? {},
        alerted_signatures: extra.alerted ?? [],
        pools: [],
      },
    },
  };
}

test("timeline: observations in order with score/band/digest carried through", () => {
  const history = [
    reportObs(T0, { digest: "d1" }),
    reportObs(T0 + H, { digest: "d2", score: 20 }),
    reportObs(T0 + 2 * H, { digest: "d3", score: 40, band: "CAUTION" }),
  ];
  const tl = buildTimeline(stateWith(history), MINT);
  assert.equal(tl.kind, "launchguard-timeline");
  assert.equal(tl.observation_count, 3);
  assert.equal(tl.report_count, 3);
  assert.deepEqual(tl.observations.map((o) => o.digest), ["d1", "d2", "d3"]);
  assert.deepEqual(tl.observations.map((o) => o.score), [6, 20, 40]);
  assert.equal(tl.gaps.length, 0); // uniform intervals: no gap
});

test("timeline: a long silence is an explicit gap entry, never interpolated", () => {
  const history = [
    reportObs(T0, { digest: "d1" }),
    reportObs(T0 + H, { digest: "d2" }),
    reportObs(T0 + 2 * H, { digest: "d3" }),
    reportObs(T0 + 12 * H, { digest: "d4" }), // 10h after d3; median interval 1h
    reportObs(T0 + 13 * H, { digest: "d5" }),
  ];
  const tl = buildTimeline(stateWith(history), MINT);
  assert.equal(tl.gap_rule.multiple, GAP_MULTIPLE);
  assert.equal(tl.gap_rule.median_interval_ms, H);
  assert.equal(tl.gaps.length, 1);
  assert.equal(tl.gaps[0].duration_ms, 10 * H);
  assert.equal(tl.gaps[0].multiple_of_median, 10);
  const gapEvents = tl.events.filter((e) => e.type === "gap");
  assert.equal(gapEvents.length, 1);
  // No fabricated observation appears inside the gap.
  assert.equal(tl.observations.length, 5);
  const html = renderTimelineHtml(tl);
  assert.ok(html.includes("observation gap"), html);
});

test("timeline: fired alert reconstructed with confirming timestamp + digest", () => {
  const history = [
    reportObs(T0, { digest: "d1", score: 60, band: "HIGH RISK" }),
    reportObs(T0 + H, { digest: "d2", score: 6, band: "LOWER OBSERVED RISK" }),
    reportObs(T0 + 2 * H, { digest: "d3" }),
  ];
  const tl = buildTimeline(stateWith(history, { alerted: ["band:HIGH RISK->LOWER OBSERVED RISK", "score:60->6"] }), MINT);
  const fired = tl.alerts.filter((a) => a.status === "fired");
  assert.equal(fired.length, 2);
  const band = fired.find((a) => a.trigger === "band-change");
  assert.equal(band.timestamp, iso(T0 + H));
  assert.equal(band.digest, "d2");
  assert.deepEqual(tl.unmatched_alerted_signatures, []);
});

test("timeline: alerted signature with no matching pair is listed unmatched, not given an invented time", () => {
  const history = [reportObs(T0, { digest: "d1" }), reportObs(T0 + H, { digest: "d2" })];
  const tl = buildTimeline(stateWith(history, { alerted: ["band:CAUTION->HIGH RISK"] }), MINT);
  assert.equal(tl.alerts.filter((a) => a.status === "fired").length, 0);
  assert.deepEqual(tl.unmatched_alerted_signatures, ["band:CAUTION->HIGH RISK"]);
});

test("timeline: pending transition renders as pending, never as a fired alert", () => {
  const history = [reportObs(T0, { digest: "d1" }), reportObs(T0 + H, { digest: "d2", score: 25 })];
  const pending = {
    score: {
      candidateKey: "score",
      signature: "score:6->25",
      trigger: "score-movement",
      headline: "score rose 19 points",
      detail: "Score moved from 6 to 25.",
      from: 6,
      to: 25,
      firstSeenAt: iso(T0 + H),
    },
  };
  const tl = buildTimeline(stateWith(history, { pending }), MINT);
  const pend = tl.alerts.filter((a) => a.status === "pending");
  assert.equal(pend.length, 1);
  assert.equal(pend[0].digest, "d2"); // the observation that first showed it
  const html = renderTimelineHtml(tl);
  assert.ok(html.includes("PENDING"), html);
});

test("timeline: memo anchor on a stored report becomes an explorer link", () => {
  const history = [reportObs(T0, { digest: "d1", anchor: true }), reportObs(T0 + H, { digest: "d2" })];
  const tl = buildTimeline(stateWith(history), MINT);
  assert.equal(tl.observations[0].anchor.signature, SIG);
  assert.equal(tl.observations[0].anchor.explorer_url, `https://explorer.solana.com/tx/${SIG}`);
  assert.equal(tl.observations[1].anchor, null);
  const html = renderTimelineHtml(tl);
  assert.ok(html.includes(`href="https://explorer.solana.com/tx/${SIG}"`), html);
});

test("timeline: error observations are shown as errors, not as reports", () => {
  const errObs = {
    kind: "error", timestamp: iso(T0 + H), slot: null, score: null, band: null, gate: null,
    gatesFired: [], flagKeys: [], flags: [], facts: null, lpSummary: null, sellVerdict: null,
    confidence: null, verdict: null, digest: null, callsUsed: 1, scanPath: null,
    error: { kind: "rpc_unreachable", message: "timed out" }, report: null,
  };
  const tl = buildTimeline(stateWith([reportObs(T0, { digest: "d1" }), errObs]), MINT);
  assert.equal(tl.error_count, 1);
  assert.equal(tl.observations[1].error.kind, "rpc_unreachable");
  assert.ok(renderTimelineHtml(tl).includes("scan error"), "html shows the error row");
});

test("timeline: HTML escapes untrusted report-derived strings and contains no script", () => {
  const evil = reportObs(T0, { digest: "d1", band: "<script>alert(1)</script>" });
  const history = [evil, reportObs(T0 + H, { digest: "d2" })];
  const tl = buildTimeline(stateWith(history), MINT);
  const html = renderTimelineHtml(tl);
  assert.ok(!html.includes("<script>alert(1)</script>"), "raw injection must not survive");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "escaped form present");
  assert.ok(!html.includes("<script"), "the view itself ships zero JavaScript");
  assert.ok(!/src=|href="http/.test(html.replace(`href="https://explorer.solana.com`, "")), "no external resources besides anchor links");
});

test("timeline: mint absent from the state file -> typed mint_not_found error", () => {
  assert.throws(
    () => buildTimeline(stateWith([]), "SomeOtherMint111111111111111111111111111111"),
    (err) => err instanceof TimelineError && err.kind === "mint_not_found",
  );
  assert.throws(() => buildTimeline({}, MINT), (err) => err.kind === "mint_not_found");
  assert.throws(() => buildTimeline(null, MINT), (err) => err.kind === "mint_not_found");
});
