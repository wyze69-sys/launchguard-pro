// LaunchGuard Pro — prospective mini-cohort runner (Step 0c).
//
// Governing spec: VALIDATION_PLAN.md §1.2 (Source B), §1.3 (RugCheck),
// §4 Part 2 (prospective mini-cohort protocol), Notes §V.2.
//
// Walking skeleton (studio-build): sampler -> queue/state -> frozen-core
// scorer -> append-only scores.jsonl, plus RugCheck + DexScreener refs
// captured in the same hour. NO labelling here — labels happen at T+7d.
//
// Usage:
//   LAUNCHGUARD_RPC_MAINNET=http://127.0.0.1:18777 node run-cohort.mjs once [targetTotal]
//   LAUNCHGUARD_RPC_MAINNET=http://127.0.0.1:18777 node run-cohort.mjs run [maxMinutes] [targetTotal]
//   node run-cohort.mjs status
//
// targetTotal is an OPTIONAL CUMULATIVE target: the total number of
// lines frozen in scores.jsonl at which scoring stops (window 1 froze
// 40, so window 2 runs with targetTotal=80 to add 40 more). When absent
// it defaults to 40 — exactly the historical behaviour. An invalid
// value (non-integer or <= 0) aborts the run; see parseTargetTotal.
//
// The frozen core under ../src/lib is imported read-only and its hash is
// verified before ANY scoring; a mismatch aborts the run.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, appendFileSync, existsSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { scoreMint } from "../src/lib/risk.js";
import { fetchMintFacts } from "../src/lib/solana.js";
import {
  WINDOW_MIN_MINUTES, WINDOW_MAX_MINUTES, FROZEN_RISK_SHA256,
  ageMinutes, inWindow, parseDexScreenerRef, parseDexScreenerMarketCap, parseRugCheck, collapsedAudit,
  sweepAgedOutQueued, registerDiscoveredCoin, discoverStopReason,
  DEFAULT_TARGET, parseTargetTotal,
} from "./lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const COHORT_DIR = join(HERE, "..", "cohort");
const STATE_PATH = join(COHORT_DIR, "state.json");
const SCORES_PATH = join(COHORT_DIR, "scores.jsonl");
const RISK_PATH = join(HERE, "..", "src", "lib", "risk.js");
// Cumulative freeze target; main() may replace it with the optional
// CLI override (parseTargetTotal). Default = DEFAULT_TARGET (40).
let TARGET = DEFAULT_TARGET;
const PAGE_SIZE = 200; // requested; the API may return fewer per page
const MAX_OFFSET = 4000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function verifyFrozenHash() {
  const h = createHash("sha256").update(readFileSync(RISK_PATH)).digest("hex");
  if (h !== FROZEN_RISK_SHA256) {
    throw new Error(`FROZEN CORE HASH MISMATCH: got ${h}, expected ${FROZEN_RISK_SHA256}. Aborting — do not score.`);
  }
  return h;
}

// ---------- state ----------
function loadState() {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, "utf8"));
  return {
    version: 1,
    cohort: "launchguard-pro-prospective-mini-cohort",
    frozen_risk_sha256: FROZEN_RISK_SHA256,
    sampling_rule: "pump.fun frontend API, created_timestamp DESC, no filters; score at age 45-75 min (target T+60)",
    created_at: nowIso(),
    entries: {}, // mint -> entry
  };
}
function saveState(state) {
  state.updated_at = nowIso();
  const tmp = STATE_PATH + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_PATH);
}
function scoredMints() {
  if (!existsSync(SCORES_PATH)) return new Set();
  return new Set(
    readFileSync(SCORES_PATH, "utf8").split("\n").filter(Boolean).map((l) => {
      try { return JSON.parse(l).mint; } catch { return null; }
    }).filter(Boolean),
  );
}

// ---------- external GETs (read-only, keyless) ----------
async function getJson(url, timeoutMs = 20000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal, headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(t); }
}

async function fetchPumpPage(offset) {
  const url = `https://frontend-api-v3.pump.fun/coins?offset=${offset}&limit=${PAGE_SIZE}&sort=created_timestamp&order=DESC&includeNsfw=false`;
  const data = await getJson(url);
  return Array.isArray(data) ? data : [];
}

async function fetchRugCheck(mint) {
  try {
    const raw = await getJson(`https://api.rugcheck.xyz/v1/tokens/${mint}/report/summary`);
    return { raw, score_normalised: parseRugCheck(raw), error: null };
  } catch (e) {
    return { raw: null, score_normalised: null, error: String(e?.message ?? e) };
  }
}

async function fetchDexRef(mint) {
  try {
    const raw = await getJson(`https://api.dexscreener.com/tokens/v1/solana/${mint}`);
    return { raw, ref: parseDexScreenerRef(raw), error: null };
  } catch (e) {
    return { raw: null, ref: parseDexScreenerRef(null), error: String(e?.message ?? e) };
  }
}

// ---------- sampler ----------
// Page newest -> older, deduplicating by mint (the API's page size may be
// smaller than the requested limit, so step by the returned count).
// Registers every coin first seen at age <= WINDOW_MAX as queued, and
// coins first seen already past the window (only reachable on the tail
// page) as excluded/aged-out, so nothing encountered is silently dropped.
// Stops when a whole page is older than the window + 15 min grace.
async function discover(state) {
  const now = Date.now();
  let offset = 0;
  let added = 0;
  let excludedAgedOut = 0;
  let pages = 0;
  let coinsSeen = 0;
  let oldestAgeSeen = 0;
  let stopReason = null;
  let stopError = null;
  const seenThisPass = new Set();
  while (offset <= MAX_OFFSET) {
    let page;
    try { page = await fetchPumpPage(offset); }
    catch (e) {
      stopError = e;
      stopReason = discoverStopReason({ fetchError: e, offset, maxOffset: MAX_OFFSET, oldestAgeSeenMin: oldestAgeSeen });
      console.log(`[sampler] page offset=${offset} failed: ${e.message}`);
      break;
    }
    pages++;
    let pageOldestAge = 0;
    for (const coin of page) {
      if (typeof coin?.created_timestamp === "number") {
        pageOldestAge = Math.max(pageOldestAge, ageMinutes(coin.created_timestamp, now));
      }
      const r = registerDiscoveredCoin(state, coin, now, seenThisPass);
      if (r === "queued") { added++; coinsSeen++; }
      else if (r === "excluded") { excludedAgedOut++; coinsSeen++; }
      else if (r === "existing" || r === "duplicate") coinsSeen++;
    }
    oldestAgeSeen = Math.max(oldestAgeSeen, pageOldestAge);
    stopReason = discoverStopReason({
      pageLength: page.length, pageOldestAgeMin: pageOldestAge,
      oldestAgeSeenMin: oldestAgeSeen, offset, maxOffset: MAX_OFFSET,
    });
    if (stopReason) break;
    offset += page.length;
    await sleep(300);
  }
  if (!stopReason) stopReason = discoverStopReason({ offset, maxOffset: MAX_OFFSET, oldestAgeSeenMin: oldestAgeSeen }) ?? "max-offset-reached";
  // L5-3: discovery NEVER exits silently — the stop reason is logged and
  // recorded in state metadata, with the counters that explain it.
  state.last_discover = {
    at: nowIso(),
    stop_reason: stopReason,
    ...(stopError ? { error: String(stopError?.message ?? stopError) } : {}),
    pages, coins_seen: coinsSeen, added, excluded_aged_out: excludedAgedOut,
    final_offset: offset, oldest_age_seen_minutes: Math.round(oldestAgeSeen * 10) / 10,
  };
  console.log(`[sampler] discover stopped: reason=${stopReason} pages=${pages} coins_seen=${coinsSeen} added=${added} excluded_aged_out=${excludedAgedOut} final_offset=${offset} oldest_age_seen=${oldestAgeSeen.toFixed(1)}m`);
  saveState(state);
  return added;
}

// L5-2: the age-out sweep is a standalone pass, independent of scoring
// and of TARGET, so accounting completes in the same run.
function ageOutSweep(state) {
  const swept = sweepAgedOutQueued(state.entries, Date.now());
  if (swept > 0) {
    saveState(state);
    console.log(`[cohort] age-out sweep: ${swept} queued entr${swept === 1 ? "y" : "ies"} past the ${WINDOW_MAX_MINUTES} min window marked excluded (aged-out-of-window-while-queued)`);
  }
  return swept;
}

// ---------- scorer ----------
async function scoreOne(state, entry) {
  const mint = entry.mint;
  const facts = await fetchMintFacts(mint, "mainnet-beta");
  const result = scoreMint(facts);
  const scoredAt = new Date();
  const age = ageMinutes(entry.created_timestamp, scoredAt.getTime());

  const [rc, dex] = await Promise.all([fetchRugCheck(mint), fetchDexRef(mint)]);

  let labelExcluded = false;
  let labelExcludeReason = null;
  if (!dex.ref.readable) {
    labelExcluded = true;
    labelExcludeReason = dex.error
      ? `no readable DexScreener price/liquidity at scoring time (fetch error: ${dex.error})`
      : "no readable DexScreener price/liquidity at scoring time (no pair with readable price/liquidity)";
  }

  const record = {
    mint,
    created_timestamp: entry.created_timestamp,
    scored_at: scoredAt.toISOString(),
    age_minutes_at_scoring: Math.round(age * 10) / 10,
    score: result.score,
    band: result.band,
    gate: result.gate,
    gatesFired: result.gatesFired,
    flags: result.flags,
    facts,
    rugcheck: rc.raw === null && rc.error ? null : { raw: rc.raw, score_normalised: rc.score_normalised },
    ...(rc.error ? { rugcheck_error: rc.error } : {}),
    dexscreener_ref: {
      price_usd: dex.ref.priceUsd,
      liquidity_usd: dex.ref.liquidityUsd,
      pair_address: dex.ref.pairAddress,
      dex_id: dex.ref.dexId,
      fetched_at: scoredAt.toISOString(),
      ...(dex.error ? { fetch_error: dex.error } : {}),
    },
    pump_first_observation: entry.pump_first_observation ?? null,
    // L5-4 fix (window 2): the audit block now also stores the RAW
    // §V.2 inputs from data already fetched in this pass — the Dex
    // pair's own marketCap/fdv from dex.raw and facts.supplyUi. No new
    // external call, no computed drop %, no threshold logic.
    already_collapsed_audit: collapsedAudit(entry.pump_first_observation, dex.ref, {
      scoringMarketCapUsd: parseDexScreenerMarketCap(dex.raw),
      supplyUi: facts.supplyUi,
    }),
    label_excluded: labelExcluded,
    ...(labelExcludeReason ? { label_exclude_reason: labelExcludeReason } : {}),
  };
  appendFileSync(SCORES_PATH, JSON.stringify(record) + "\n"); // append-only
  entry.status = "scored";
  entry.scored_at = record.scored_at;
  entry.skip_reason = null;
  saveState(state);
  console.log(`[scorer] ${mint} age=${record.age_minutes_at_scoring}m score=${result.score} band=${result.band} gate=${result.gate} rugcheck=${rc.score_normalised} label_excluded=${labelExcluded}`);
  return record;
}

async function scoreReady(state) {
  const done = scoredMints();
  let scored = 0;
  // L5-2: sweep FIRST, unconditionally — even when TARGET is already met,
  // stale queued entries are aged out in this same pass, not left queued.
  ageOutSweep(state);
  for (;;) {
    if (done.size + scored >= TARGET) break;
    const now = Date.now();
    const ready = Object.values(state.entries)
      .filter((e) => e.status === "queued" && !done.has(e.mint))
      .map((e) => ({ e, age: ageMinutes(e.created_timestamp, now) }))
      .filter(({ age }) => inWindow(age))
      .sort((a, b) => b.age - a.age); // oldest first: closest to ageing out
    // Age out queued coins that passed the window unscored.
    ageOutSweep(state);
    if (ready.length === 0) break;
    const { e } = ready[0];
    try {
      await scoreOne(state, e);
      scored++;
    } catch (err) {
      const age = ageMinutes(e.created_timestamp, Date.now());
      console.log(`[scorer] ${e.mint} FAILED age=${age.toFixed(1)}m: ${err?.message ?? err}`);
      if (age > WINDOW_MAX_MINUTES || err?.kind === "mint-not-found") {
        e.status = "excluded";
        e.skip_reason = `unscorable: ${err?.kind ?? "error"}: ${String(err?.message ?? err).slice(0, 300)}`;
        saveState(state);
      } else {
        e.last_error = String(err?.message ?? err).slice(0, 300);
        saveState(state);
        await sleep(5000); // transient RPC failure: back off, try next ready coin later
        // Avoid a tight retry loop on the same mint this pass.
        e._skipPass = true;
        const others = ready.slice(1).filter((r) => !r.e._skipPass);
        if (others.length === 0) break;
        try { await scoreOne(state, others[0].e); scored++; } catch { break; }
      }
    }
  }
  return scored;
}

// ---------- main ----------
async function main() {
  const mode = process.argv[2] ?? "once";
  // Optional cumulative target override: `once [targetTotal]`,
  // `run [maxMinutes] [targetTotal]`. Absent -> DEFAULT_TARGET (40),
  // exactly the historical behaviour; invalid -> throws before any work.
  if (mode === "once") TARGET = parseTargetTotal(process.argv[3]);
  else if (mode === "run") TARGET = parseTargetTotal(process.argv[4]);
  const state = loadState();
  if (mode === "status") {
    const counts = {};
    for (const e of Object.values(state.entries)) counts[e.status] = (counts[e.status] ?? 0) + 1;
    console.log(JSON.stringify({ state_counts: counts, scores_frozen: scoredMints().size, target: TARGET }, null, 2));
    return;
  }
  const hash = verifyFrozenHash();
  console.log(`[cohort] frozen risk.js verified: ${hash}`);

  if (mode === "once") {
    await discover(state);
    await scoreReady(state);
  } else if (mode === "run") {
    const maxMinutes = Number(process.argv[3] ?? 55);
    const deadline = Date.now() + maxMinutes * 60000;
    await discover(state);
    while (Date.now() < deadline && scoredMints().size < TARGET) {
      await scoreReady(state);
      if (scoredMints().size >= TARGET) break;
      // Sleep until the next queued coin enters the window (bounded).
      const now = Date.now();
      const nextAges = Object.values(state.entries)
        .filter((e) => e.status === "queued")
        .map((e) => WINDOW_MIN_MINUTES - ageMinutes(e.created_timestamp, now))
        .filter((m) => m > 0)
        .sort((a, b) => a - b);
      let waitMs = nextAges.length ? Math.min(nextAges[0] * 60000 + 5000, 120000) : 60000;
      waitMs = Math.max(waitMs, 15000);
      waitMs = Math.min(waitMs, Math.max(deadline - Date.now(), 0));
      if (waitMs <= 0) break;
      console.log(`[cohort] frozen=${scoredMints().size}/${TARGET}; waiting ${(waitMs / 1000).toFixed(0)}s for next window entry`);
      await sleep(waitMs);
      await discover(state);
    }
  } else {
    throw new Error(`unknown mode: ${mode}`);
  }
  // L5-2: final sweep before exit, on every mode — a run that met TARGET
  // still leaves complete accounting behind in the same run.
  ageOutSweep(state);
  const counts = {};
  for (const e of Object.values(state.entries)) counts[e.status] = (counts[e.status] ?? 0) + 1;
  console.log(`[cohort] done. frozen=${scoredMints().size} state=${JSON.stringify(counts)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
