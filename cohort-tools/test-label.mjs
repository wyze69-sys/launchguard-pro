// Unit tests for the production labelling tool (label.mjs).
// Style mirrors test.mjs: node:assert/strict, plain `node test-label.mjs`.
// NO network: the DexScreener fetch is stubbed through label.mjs's
// injectable fetcher seam, and the clock is injected (nowMs) — the CLI
// itself exposes no clock or due-date override.
// Every scenario runs on a synthetic cohort COPY in a scratch dir, and
// scores.jsonl / dexscreener_amendments.jsonl hashes are asserted
// byte-identical before/after every scenario (the tool must never
// write to its inputs).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runLabel, computeMetrics, governingAmendments } from "./label.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRATCH_BASE = join(HERE, "..", "..", "tmp-label-build", "test-scratch");
rmSync(SCRATCH_BASE, { recursive: true, force: true });
mkdirSync(SCRATCH_BASE, { recursive: true });

const NOW = Date.parse("2026-12-10T00:00:00.000Z");
const AGED = "2026-11-28T00:00:00.000Z";   // > 7 days before NOW -> due
const YOUNG = "2026-12-09T00:00:00.000Z";  // < 7 days before NOW -> pending
const silent = () => {};

const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

function rec(mint, scored_at, extra = {}) {
  return {
    mint, scored_at, score: 60, band: "HIGH RISK",
    facts: { mintAuthorityActive: false, freezeAuthorityActive: false },
    rugcheck: { score_normalised: 50 },
    // Superseded fields: present on real frozen lines, must be IGNORED.
    dexscreener_ref: { price_usd: 999, liquidity_usd: 999 },
    label_excluded: true,
    ...extra,
  };
}
function amend(mint, { version, excluded, price = null, liq = null, amended_at = "2026-11-27T15:00:00.000Z" } = {}) {
  return {
    mint,
    ...(version !== undefined ? { amendment_version: version } : {}),
    amended_at,
    label_excluded_corrected: excluded,
    dexscreener_ref_corrected: { price_usd: price, liquidity_usd: liq, pair_address: "REFPAIR", dex_id: "pumpfun" },
  };
}

function buildCohort(name, records, amendments) {
  const dir = join(SCRATCH_BASE, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "scores.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(dir, "dexscreener_amendments.jsonl"), amendments.map((a) => JSON.stringify(a)).join("\n") + "\n");
  return dir;
}
function inputHashes(dir) {
  return { scores: sha(join(dir, "scores.jsonl")), amendments: sha(join(dir, "dexscreener_amendments.jsonl")) };
}
function assertInputsUnchanged(dir, before) {
  const after = inputHashes(dir);
  assert.equal(after.scores, before.scores, "scores.jsonl must be byte-identical after the run");
  assert.equal(after.amendments, before.amendments, "dexscreener_amendments.jsonl must be byte-identical after the run");
}
function readLabels(dir) {
  const p = join(dir, "labels.jsonl");
  return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
}

// Canned day-7 DexScreener payloads (tokens/v1 top-level array shape).
const DAY7 = {
  M_PRICE: [{ priceUsd: "0.04", liquidity: { usd: 900 }, pairAddress: "P1", dexId: "raydium" }],   // -96% price
  M_SURV: [{ priceUsd: "1.25", liquidity: { usd: 12000 }, pairAddress: "P2", dexId: "raydium" }],  // survivor
  M_VANISH: [],                                                                                    // pair gone
  M_LIQ: [{ priceUsd: "0.90", liquidity: { usd: 400 }, pairAddress: "P4", dexId: "raydium" }],     // price -10%, liq -96%
  M_V2GOV: [{ priceUsd: "2.00", pairAddress: "P5", dexId: "pumpfun" }],                            // flat vs v2 ref
};
const fetched = [];
async function stubFetcher(mint) {
  fetched.push(mint);
  if (mint === "M_ERR") throw new Error("HTTP 503 (stubbed)");
  if (!(mint in DAY7)) throw new Error(`stub fetcher: unexpected mint ${mint}`);
  return DAY7[mint];
}

// ---------- governing-amendment selection ----------
{
  const gov = governingAmendments([
    amend("X", { excluded: true, amended_at: "2026-11-27T14:56:00.000Z" }),                    // versionless = v1
    amend("X", { version: 2, excluded: false, price: 2, amended_at: "2026-11-27T14:56:44.000Z" }),
    amend("Y", { version: 2, excluded: true, amended_at: "2026-11-27T14:56:44.000Z" }),
    amend("Y", { version: 2, excluded: false, price: 1, amended_at: "2026-11-27T14:56:53.000Z" }), // tie -> latest amended_at wins
  ]);
  assert.equal(gov.get("X").version, 2);
  assert.equal(gov.get("X").amendment.label_excluded_corrected, false);
  assert.equal(gov.get("Y").amendment.label_excluded_corrected, false);
}

// ---------- main scenario cohort ----------
const records = [
  rec("M_PRICE", AGED), rec("M_SURV", AGED), rec("M_VANISH", AGED), rec("M_LIQ", AGED),
  rec("M_YOUNG", YOUNG), rec("M_EXCL", AGED), rec("M_ERR", AGED), rec("M_V2GOV", AGED),
];
const amendments = [
  amend("M_PRICE", { version: 2, excluded: false, price: 1.0 }),
  amend("M_SURV", { version: 2, excluded: false, price: 1.0 }),
  amend("M_VANISH", { version: 2, excluded: false, price: 1.0 }),
  amend("M_LIQ", { version: 2, excluded: false, price: 1.0, liq: 10000 }),
  amend("M_YOUNG", { version: 2, excluded: false, price: 1.0 }),
  amend("M_EXCL", { version: 2, excluded: true }),
  amend("M_ERR", { version: 2, excluded: false, price: 1.0 }),
  amend("M_V2GOV", { excluded: true }), // v1 says excluded...
  amend("M_V2GOV", { version: 2, excluded: false, price: 2.0, amended_at: "2026-11-27T14:56:44.000Z" }), // ...v2 governs: readable
];
const dir = buildCohort("main", records, amendments);
const before = inputHashes(dir);

fetched.length = 0;
const run1 = await runLabel({ cohortDir: dir, fetcher: stubFetcher, nowMs: NOW, paceMs: 0, log: silent });
assertInputsUnchanged(dir, before);
assert.equal(run1.plan.total, 8);
assert.equal(run1.plan.amendmentExcluded, 1); // M_EXCL only; M_V2GOV governed by v2
assert.equal(run1.plan.pending, 1);           // M_YOUNG
assert.equal(run1.plan.due, 6);
assert.equal(run1.errors.length, 1);
assert.equal(run1.errors[0].mint, "M_ERR");   // per-mint error, reported, not labelled
assert.ok(!fetched.includes("M_YOUNG"), "pending record must never be fetched");
assert.ok(!fetched.includes("M_EXCL"), "excluded record must never be fetched");

const labels = readLabels(dir);
assert.equal(labels.length, 5);
const byMint = new Map(labels.map((l) => [l.mint, l]));
assert.equal(byMint.get("M_PRICE").outcome, "went-bad");
assert.equal(byMint.get("M_PRICE").leg, "price");
assert.equal(byMint.get("M_PRICE").price_drop_pct, 96);
assert.equal(byMint.get("M_PRICE").reference_price_usd, 1.0); // corrected ref, NOT the superseded 999
assert.equal(byMint.get("M_PRICE").day7_pair_address, "P1");
assert.equal(byMint.get("M_SURV").outcome, "survived");
assert.equal(byMint.get("M_SURV").leg, "none");
assert.equal(byMint.get("M_VANISH").outcome, "went-bad");
assert.equal(byMint.get("M_VANISH").leg, "vanished-pair");
assert.equal(byMint.get("M_VANISH").day7_price_usd, null);
assert.equal(byMint.get("M_LIQ").outcome, "went-bad");
assert.equal(byMint.get("M_LIQ").leg, "liquidity");
assert.equal(byMint.get("M_LIQ").liquidity_drop_pct, 96);
assert.equal(byMint.get("M_LIQ").reference_liquidity_usd, 10000);
assert.equal(byMint.get("M_V2GOV").outcome, "survived");
assert.equal(byMint.get("M_V2GOV").amendment_version_used, 2);
assert.ok(!byMint.has("M_EXCL") && !byMint.has("M_YOUNG") && !byMint.has("M_ERR"));
for (const l of labels) {
  assert.equal(typeof l.mint, "string");
  assert.equal(l.scored_at, AGED);
  assert.ok(l.labelled_at);
  assert.ok(["went-bad", "survived"].includes(l.outcome));
  assert.ok(["price", "liquidity", "vanished-pair", "none"].includes(l.leg));
}

// Metrics on the labelled set: 3 went-bad / 5 labelled, all frozen scores 60.
{
  const gov = governingAmendments(amendments);
  const m = computeMetrics(records, gov, labels, NOW);
  assert.equal(m.labelled, 5);
  assert.equal(m.wentBad, 3);
  assert.equal(m.baseRate, 3 / 5);
  assert.deepEqual(m.hit60, { num: 3, den: 3 });
  assert.deepEqual(m.fa60, { num: 2, den: 2 });
  assert.deepEqual(m.baselineHit, { num: 0, den: 3 }); // no authority flags set
  assert.equal(m.rugcheckPresent, 5);
}

// ---------- idempotency: second run appends 0 lines ----------
{
  const labelsBefore = readFileSync(join(dir, "labels.jsonl"), "utf8");
  const run2 = await runLabel({ cohortDir: dir, fetcher: stubFetcher, nowMs: NOW, paceMs: 0, log: silent });
  assertInputsUnchanged(dir, before);
  assert.equal(run2.labelled.length, 0, "second run must append zero label lines");
  assert.equal(run2.plan.alreadyLabelled, 5);
  assert.equal(readFileSync(join(dir, "labels.jsonl"), "utf8"), labelsBefore, "labels.jsonl must be untouched by an idempotent re-run");
  // M_ERR is still due and retryable: it errors again, still writes nothing.
  assert.equal(run2.errors.length, 1);
  assert.equal(run2.errors[0].mint, "M_ERR");
}

// ---------- dry-run: creates/writes nothing ----------
{
  const dryDir = buildCohort("dryrun", records, amendments);
  const dryBefore = inputHashes(dryDir);
  const res = await runLabel({ cohortDir: dryDir, dryRun: true, fetcher: stubFetcher, nowMs: NOW, paceMs: 0, log: silent });
  assertInputsUnchanged(dryDir, dryBefore);
  assert.equal(existsSync(join(dryDir, "labels.jsonl")), false, "dry-run must not create labels.jsonl");
  assert.equal(res.wouldLabel.length, 6); // the 6 due, non-excluded, unlabelled mints
  assert.equal(res.labelled.length, 0);
}

// ---------- CLI: there is no early-labelling override ----------
{
  let threw = false;
  try {
    execFileSync(process.execPath, [join(HERE, "label.mjs"), "--force-early", "--cohort-dir", dir], { stdio: "pipe" });
  } catch { threw = true; }
  assert.ok(threw, "CLI must reject --force-early (no due-date override exists)");
  assertInputsUnchanged(dir, before);
}

// ---------- #8 claim 1: unamended window-2 records fall back to frozen dexscreener_ref ----------
{
  const w2Records = [
    rec("M_V2GOV", AGED), // amended: frozen says excluded:true, amendment overrides to excluded:false price 2.0
    rec("W2_READABLE", AGED, { label_excluded: false, dexscreener_ref: { price_usd: 1.0, liquidity_usd: 5000 } }),
    rec("W2_EXCL", AGED, { label_excluded: true, dexscreener_ref: { price_usd: null, liquidity_usd: null } }),
    rec("W2_ZERO", AGED, { label_excluded: false, dexscreener_ref: { price_usd: 0, liquidity_usd: null } }),
  ];
  const w2Amendments = [
    amend("M_V2GOV", { version: 2, excluded: false, price: 2.0, amended_at: "2026-11-27T14:56:44.000Z" }),
  ];
  const w2Dir = buildCohort("w2-fallback", w2Records, w2Amendments);
  const w2Fetcher = async (mint) => {
    if (mint === "W2_READABLE") return [{ priceUsd: "0.02", liquidity: { usd: 200 }, pairAddress: "W2P", dexId: "raydium" }];
    if (mint === "M_V2GOV") return DAY7.M_V2GOV;
    throw new Error(`unexpected fetch for ${mint}`);
  };
  const res = await runLabel({ cohortDir: w2Dir, fetcher: w2Fetcher, nowMs: NOW, paceMs: 0, log: silent });
  assert.equal(res.plan.amendmentExcluded, 2); // W2_EXCL + W2_ZERO
  assert.equal(res.plan.due, 2); // M_V2GOV + W2_READABLE
  assert.equal(res.labelled.length, 2);
  const w2Label = res.labelled.find((l) => l.mint === "W2_READABLE");
  assert.equal(w2Label.outcome, "went-bad");
  assert.equal(w2Label.leg, "price");
  assert.equal(w2Label.amendment_version_used, null);
  assert.equal(w2Label.reference_price_usd, 1.0);
  const govLabel = res.labelled.find((l) => l.mint === "M_V2GOV");
  assert.equal(govLabel.amendment_version_used, 2);
  assert.equal(govLabel.reference_price_usd, 2.0);
}

console.log("label-tools tests: all assertions passed");
