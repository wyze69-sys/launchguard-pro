// LaunchGuard Pro — prospective mini-cohort LABELLING tool (T+7d).
//
// Governing spec: VALIDATION_PLAN.md §0 (went-bad rule), §3.1 (metrics),
// §3.2 (gate — referenced, never verdicted here), §V.2 (already-collapsed
// line — NOT PRODUCIBLE for window 1, see report), §4 Part 2 step 6;
// cohort/RUNBOOK.md (amendment governance, append-only discipline).
//
// Built 2026-11-28 following the studio-build skill, closing Lane 5
// finding L5-1 (no production labelling tool existed) per lane5 B.5.
//
// Discipline, mirroring run-cohort.mjs:
//   - Cohort dir resolves relative to this tool's own location
//     (HERE/../cohort) unless --cohort-dir <path> is given.
//   - The frozen risk.js hash is verified at startup against
//     FROZEN_RISK_SHA256 (from lib.mjs) and the tool ABORTS BEFORE ANY
//     WRITE on mismatch. The frozen core is never imported or executed:
//     this check is a read-only integrity guard, not a rescore.
//   - NO RESCORE, EVER: this tool imports nothing from src/lib/* and
//     uses no RPC. Its only network reads are keyless DexScreener GETs.
//     Warned status in every metric comes from the FROZEN score stored
//     in scores.jsonl.
//   - References come ONLY from the governing amendment per mint
//     (highest amendment_version, missing field = 1; tie-break latest
//     amended_at) in dexscreener_amendments.jsonl. The superseded
//     dexscreener_ref / label_excluded fields on the frozen lines are
//     never used for labelling.
//   - Due-date guard: a record is labelled ONLY when
//     scored_at + 7 days <= now. There is deliberately NO --force-early
//     flag and NO environment override.
//   - Output is append-only <cohort-dir>/labels.jsonl. scores.jsonl,
//     state.json and the amendments file are never written.
//   - Idempotent: mints already in labels.jsonl are skipped; a re-run
//     appends zero lines. A per-mint fetch/parse failure is reported in
//     the run output as a per-mint error (retryable next run) — it is
//     never written as a label line and never silently dropped.
//
// Usage:
//   node label.mjs [--cohort-dir <path>]            label due records
//   node label.mjs --dry-run [--cohort-dir <path>]  print plan, write nothing
//   node label.mjs --report [--cohort-dir <path>]   §3.1 metrics summary only

import { createHash } from "node:crypto";
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

import { parseDexScreenerRef, FROZEN_RISK_SHA256 } from "./lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const RISK_PATH = join(HERE, "..", "src", "lib", "risk.js");
const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000;
const PACE_MS = 400; // DexScreener public pacing, as proven in Lane 5 scratch

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round2 = (x) => (x === null || x === undefined ? null : Math.round(x * 100) / 100);

// ---------- frozen-core integrity guard (read-only; never imports it) ----------
export function verifyFrozenHash(riskPath = RISK_PATH) {
  const h = createHash("sha256").update(readFileSync(riskPath)).digest("hex");
  if (h !== FROZEN_RISK_SHA256) {
    throw new Error(`FROZEN CORE HASH MISMATCH: got ${h}, expected ${FROZEN_RISK_SHA256}. Aborting before any write — do not label against an unverified freeze.`);
  }
  return h;
}

// ---------- inputs ----------
function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/**
 * Governing amendment per mint: highest amendment_version (a missing
 * field counts as version 1); tie-break by latest amended_at.
 * Returns Map mint -> { version, amendment }.
 */
export function governingAmendments(amendments) {
  const byMint = new Map();
  for (const a of amendments) {
    if (!a?.mint) continue;
    const version = typeof a.amendment_version === "number" ? a.amendment_version : 1;
    const cur = byMint.get(a.mint);
    if (!cur || version > cur.version || (version === cur.version && String(a.amended_at ?? "") > String(cur.amendment.amended_at ?? ""))) {
      byMint.set(a.mint, { version, amendment: a });
    }
  }
  return byMint;
}

/** Is this record amendment-excluded under its governing amendment (or frozen fields if unamended)? */
export function isAmendmentExcluded(rec, gov) {
  const g = gov.get(rec.mint);
  if (g) {
    if (g.amendment.label_excluded_corrected === true) return true;
    const refPrice = g.amendment.dexscreener_ref_corrected?.price_usd;
    return !(typeof refPrice === "number" && Number.isFinite(refPrice) && refPrice > 0);
  }
  if (rec.label_excluded === true) return true;
  const refPrice = rec.dexscreener_ref?.price_usd;
  return !(typeof refPrice === "number" && Number.isFinite(refPrice) && refPrice > 0);
}

export function dueAtMs(rec) {
  return Date.parse(rec.scored_at) + SEVEN_DAYS_MS;
}

/**
 * Plan partition (mutually exclusive, in priority order):
 * already-labelled > amendment-excluded > due > pending.
 * Excluded records are counted as excluded even when past due, and are
 * never counted as pending.
 */
export function computePlan(records, gov, alreadyLabelled, nowMs) {
  const plan = { total: records.length, amendmentExcluded: 0, alreadyLabelled: 0, due: 0, pending: 0, dueRecords: [], pendingRecords: [] };
  for (const rec of records) {
    if (alreadyLabelled.has(rec.mint)) { plan.alreadyLabelled++; continue; }
    if (isAmendmentExcluded(rec, gov)) { plan.amendmentExcluded++; continue; }
    if (dueAtMs(rec) <= nowMs) { plan.due++; plan.dueRecords.push(rec); }
    else { plan.pending++; plan.pendingRecords.push(rec); }
  }
  return plan;
}

/**
 * Apply the plan §0 went-bad rule to one mint's corrected reference and
 * its parsed day-7 read. Pure — unit-testable without network.
 *   went-bad iff price fell >=90% vs corrected reference price, OR
 *   (corrected reference liquidity non-null AND day-7 liquidity present
 *    AND it fell >=90%).
 *   No readable pair at day 7 = went-bad, leg "vanished-pair".
 * Returns { outcome, leg, priceDropPct, liquidityDropPct }.
 */
export function applyLabelRule(ref, day7) {
  const refPrice = ref?.price_usd ?? null;
  const refLiq = ref?.liquidity_usd ?? null;
  if (!day7 || !day7.readable) {
    return { outcome: "went-bad", leg: "vanished-pair", priceDropPct: null, liquidityDropPct: null };
  }
  const priceDropPct = (1 - day7.priceUsd / refPrice) * 100;
  let liquidityDropPct = null;
  if (refLiq !== null && refLiq !== undefined && day7.liquidityUsd !== null && day7.liquidityUsd !== undefined) {
    liquidityDropPct = (1 - day7.liquidityUsd / refLiq) * 100;
  }
  if (priceDropPct >= 90) return { outcome: "went-bad", leg: "price", priceDropPct, liquidityDropPct };
  if (liquidityDropPct !== null && liquidityDropPct >= 90) return { outcome: "went-bad", leg: "liquidity", priceDropPct, liquidityDropPct };
  return { outcome: "survived", leg: "none", priceDropPct, liquidityDropPct };
}

// ---------- default DexScreener fetcher (keyless HTTPS GET only) ----------
export async function fetchDexScreenerRaw(mint, timeoutMs = 20000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${mint}`, {
      signal: ctl.signal,
      headers: { accept: "application/json" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(t); }
}

// ---------- pre-flight ----------
export function preflight(cohortDir) {
  const scoresPath = join(cohortDir, "scores.jsonl");
  const amendmentsPath = join(cohortDir, "dexscreener_amendments.jsonl");
  for (const p of [scoresPath, amendmentsPath]) {
    if (!existsSync(p)) throw new Error(`pre-flight failed: required cohort file missing: ${p}`);
  }
  const hash = verifyFrozenHash(); // aborts before any write on mismatch
  const records = readJsonl(scoresPath);
  const gov = governingAmendments(readJsonl(amendmentsPath));
  const labelsPath = join(cohortDir, "labels.jsonl");
  const existingLabels = readJsonl(labelsPath);
  const alreadyLabelled = new Set(existingLabels.map((l) => l.mint).filter(Boolean));
  return { scoresPath, amendmentsPath, labelsPath, hash, records, gov, existingLabels, alreadyLabelled };
}

function printPlan(plan, hash) {
  console.log(`[label] frozen risk.js verified: ${hash}`);
  console.log(`[label] plan: total=${plan.total} amendment-excluded=${plan.amendmentExcluded} already-labelled=${plan.alreadyLabelled} due=${plan.due} pending(not-yet-due)=${plan.pending}`);
}

// ---------- labelling run ----------
/**
 * Run one labelling pass. Injectable seams for tests:
 *   fetcher: async (mint) => raw DexScreener JSON (default: live GET)
 *   nowMs:   clock override (tests only — NOT a CLI/env override)
 *   paceMs:  pacing between fetches (default 400)
 * In dryRun mode nothing is fetched and nothing is written; the pass
 * prints exactly which mints it would label.
 */
export async function runLabel({ cohortDir, dryRun = false, fetcher = fetchDexScreenerRaw, nowMs = Date.now(), paceMs = PACE_MS, log = console.log } = {}) {
  const pf = preflight(cohortDir);
  const plan = computePlan(pf.records, pf.gov, pf.alreadyLabelled, nowMs);
  printPlan(plan, pf.hash);
  const result = { plan, labelled: [], errors: [], wouldLabel: [] };

  if (dryRun) {
    for (const rec of plan.dueRecords) {
      log(`[label] DRY-RUN would label: ${rec.mint} (scored_at=${rec.scored_at})`);
      result.wouldLabel.push(rec.mint);
    }
    log(`[label] dry-run: no fetches made, nothing written. would-label=${result.wouldLabel.length}`);
    return result;
  }

  let first = true;
  for (const rec of plan.dueRecords) {
    const g = pf.gov.get(rec.mint);
    const ref = g ? g.amendment.dexscreener_ref_corrected : rec.dexscreener_ref;
    let raw;
    try {
      if (!first && paceMs > 0) await sleep(paceMs);
      first = false;
      raw = await fetcher(rec.mint);
    } catch (e) {
      // Per-mint error: reported, retryable next run, NEVER written as a label.
      log(`[label] ERROR ${rec.mint}: fetch failed: ${String(e?.message ?? e)} (not labelled; retryable next run)`);
      result.errors.push({ mint: rec.mint, error: String(e?.message ?? e) });
      continue;
    }
    let day7;
    try {
      day7 = parseDexScreenerRef(raw);
    } catch (e) {
      log(`[label] ERROR ${rec.mint}: parse failed: ${String(e?.message ?? e)} (not labelled; retryable next run)`);
      result.errors.push({ mint: rec.mint, error: String(e?.message ?? e) });
      continue;
    }
    const r = applyLabelRule(ref, day7);
    const line = {
      mint: rec.mint,
      scored_at: rec.scored_at,
      labelled_at: new Date(nowMs).toISOString(),
      outcome: r.outcome,
      leg: r.leg,
      amendment_version_used: g ? g.version : null,
      reference_price_usd: ref?.price_usd ?? null,
      reference_liquidity_usd: ref?.liquidity_usd ?? null,
      day7_price_usd: day7.readable ? day7.priceUsd : null,
      day7_liquidity_usd: day7.readable ? day7.liquidityUsd : null,
      price_drop_pct: round2(r.priceDropPct),
      liquidity_drop_pct: round2(r.liquidityDropPct),
      day7_pair_address: day7.readable ? day7.pairAddress : null,
      day7_dex_id: day7.readable ? day7.dexId : null,
    };
    appendFileSync(pf.labelsPath, JSON.stringify(line) + "\n"); // append-only
    result.labelled.push(line);
    log(`[label] labelled ${rec.mint}: outcome=${line.outcome} leg=${line.leg} price_drop_pct=${line.price_drop_pct} liquidity_drop_pct=${line.liquidity_drop_pct}`);
  }
  log(`[label] run complete: newly-labelled=${result.labelled.length} errors=${result.errors.length} excluded=${plan.amendmentExcluded} pending=${plan.pending} already-labelled=${plan.alreadyLabelled}`);
  return result;
}

// ---------- §3.1 metrics summary ----------
function rate(num, den) {
  return den > 0 ? `${num}/${den} = ${((num / den) * 100).toFixed(1)}%` : `${num}/${den} = undefined (no events in denominator)`;
}

export function computeMetrics(records, gov, labels, nowMs) {
  const byMint = new Map(records.map((r) => [r.mint, r]));
  const labelledRecs = labels.filter((l) => byMint.has(l.mint)).map((l) => ({ label: l, rec: byMint.get(l.mint) }));
  const labelledMints = new Set(labels.map((l) => l.mint));
  let excluded = 0, pending = 0;
  for (const rec of records) {
    if (labelledMints.has(rec.mint)) continue;
    if (isAmendmentExcluded(rec, gov)) { excluded++; continue; }
    if (dueAtMs(rec) > nowMs) pending++;
  }
  const bad = labelledRecs.filter((x) => x.label.outcome === "went-bad");
  const survived = labelledRecs.filter((x) => x.label.outcome === "survived");
  const warned = (rec, t) => typeof rec.score === "number" && rec.score >= t;
  const baselineWarned = (rec) => rec.facts?.mintAuthorityActive === true || rec.facts?.freezeAuthorityActive === true;
  const m = {
    total: records.length,
    labelled: labelledRecs.length,
    amendmentExcluded: excluded,
    pending,
    alreadyLabelled: labelledRecs.length,
    wentBad: bad.length,
    survived: survived.length,
  };
  m.baseRate = labelledRecs.length ? bad.length / labelledRecs.length : null;
  for (const t of [30, 60]) {
    m[`hit${t}`] = { num: bad.filter((x) => warned(x.rec, t)).length, den: bad.length };
    m[`fa${t}`] = { num: survived.filter((x) => warned(x.rec, t)).length, den: survived.length };
  }
  m.baselineHit = { num: bad.filter((x) => baselineWarned(x.rec)).length, den: bad.length };
  m.baselineFa = { num: survived.filter((x) => baselineWarned(x.rec)).length, den: survived.length };
  m.rugcheckPresent = labelledRecs.filter((x) => typeof x.rec.rugcheck?.score_normalised === "number").length;
  m.rugcheckValues = labelledRecs.map((x) => x.rec.rugcheck?.score_normalised).filter((v) => typeof v === "number");
  return m;
}

export function printMetrics(m, log = console.log) {
  log(`[report] counts: labelled=${m.labelled} amendment-excluded=${m.amendmentExcluded} pending(not-yet-due)=${m.pending} already-labelled=${m.alreadyLabelled} (total records=${m.total})`);
  log(`[report] base rate (went-bad / labelled): ${m.labelled ? `${m.wentBad}/${m.labelled} = ${(m.baseRate * 100).toFixed(1)}%` : "undefined (no labels yet)"}`);
  log(`[report] hit rate warned>=30: ${rate(m.hit30.num, m.hit30.den)} | false-alarm rate warned>=30: ${rate(m.fa30.num, m.fa30.den)}`);
  log(`[report] hit rate warned>=60: ${rate(m.hit60.num, m.hit60.den)} | false-alarm rate warned>=60: ${rate(m.fa60.num, m.fa60.den)}`);
  log(`[report] trivial baseline (mintAuthorityActive OR freezeAuthorityActive, frozen facts): hit rate ${rate(m.baselineHit.num, m.baselineHit.den)} | false-alarm rate ${rate(m.baselineFa.num, m.baselineFa.den)}`);
  const rc = m.rugcheckValues;
  log(`[report] RugCheck score_normalised (stored at scoring time): present for ${m.rugcheckPresent}/${m.labelled} labelled records${rc.length ? `; values min=${Math.min(...rc)} max=${Math.max(...rc)}` : ""}. Reported as DATA ONLY: the plan defines no warned threshold for RugCheck score_normalised, so no RugCheck hit/false-alarm rate is computed (none is invented here).`);
  log(`[report] §3.2 gate: the full gate needs >=100 tokens / >=25 went-bad / >=4 sampling windows. This is window 1 (n=${m.total}, went-bad=${m.wentBad}); these numbers are a wide-interval estimate, NOT a gate verdict.`);
  log(`[report] §V.2 already-collapsed count: NOT PRODUCIBLE for window 1 pending the owner's L5-4 decision (the frozen audit inputs do not support a recompute; this tool does not recompute it).`);
}

// ---------- CLI ----------
function parseArgs(argv) {
  const opts = { mode: "run", cohortDir: join(HERE, "..", "cohort") };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") opts.mode = "dry-run";
    else if (a === "--report") opts.mode = "report";
    else if (a === "--cohort-dir") {
      if (!argv[i + 1]) throw new Error("--cohort-dir requires a path argument");
      opts.cohortDir = argv[++i];
    } else {
      throw new Error(`unknown argument: ${a} (supported: --dry-run, --report, --cohort-dir <path>; there is intentionally no early-labelling override)`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode === "report") {
    const pf = preflight(opts.cohortDir);
    const plan = computePlan(pf.records, pf.gov, pf.alreadyLabelled, Date.now());
    printPlan(plan, pf.hash);
    printMetrics(computeMetrics(pf.records, pf.gov, pf.existingLabels, Date.now()));
    return;
  }
  const res = await runLabel({ cohortDir: opts.cohortDir, dryRun: opts.mode === "dry-run" });
  if (opts.mode === "run") {
    const pf = preflight(opts.cohortDir);
    printMetrics(computeMetrics(pf.records, pf.gov, pf.existingLabels, Date.now()));
    if (res.errors.length) console.log(`[label] note: ${res.errors.length} per-mint error(s) above were NOT labelled and remain retryable on the next run.`);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
