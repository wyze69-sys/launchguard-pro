// LaunchGuard Pro — watch mode + change alerts (LAUNCHGUARD_PRO_PREP.md
// §1(e), §9 U2 feasibility note, §10.3, §10.4; contract
// docs/JSON_CONTRACT_V1.md).
//
// Watch is a local, buyer-run tool (their cron / Task Scheduler /
// agent loop — no daemon, no hosted component). Each run re-scans
// every watched mint through the SAME scan path as the gate tier
// (gate.js verdict logic over batchfetch.js facts over the frozen
// scorer), diffs the new observation against the stored history, and
// emits only changes.
//
// State file (default ./launchguard-pro-state.json) — this file is
// also the input contract for the U2 risk timeline, which renders the
// stored history; the full field list is documented in
// validation/step9-watch-batch.md. Per mint it holds the HISTORY of
// full reports (not just the last one): each entry carries the facts
// summary, score, band, flagKeys, LP summary, sell verdict, report
// digest (report.js digestReport), timestamp and slot. Observation
// gaps stay gaps: a run that did not happen leaves an absence in the
// history, never an interpolated entry. A failed rescan appends an
// ERROR observation and never produces a diff or an alert.
//
// Fact-class caching (§10.4): the persisted factcache snapshot rides
// inside the state file. Immutable facts (programId, decimals,
// extensions) are cached forever across runs; volatile facts are
// always re-read. On a steady-state run (immutable bundle cached,
// pools already learned, last LP status "detected") the rescan reads
// only the volatile set — parsed mint account, largest accounts, and
// one batched read of the known pool accounts — ~3–4 calls/mint
// instead of the full 14-call gate round. Any other situation takes
// the full gate path. Both paths feed the frozen scorer and the gate
// verdict logic; a differential test pins fact parity between them.
//
// Alerts (§1(e) trigger set, §10.3 delivery rules):
//   band change · score movement >= 10 · any new high-severity flag ·
//   mint/freeze authority flipping either way · LP bucket change
//   (incl. lock expiring inside 30 days, pool appearing/disappearing)
//   · sell verdict change · confidence dropping to low.
// Hysteresis + dedup: a transition must be observed in TWO
// consecutive runs before it alerts (pending state per trigger per
// mint lives in the state file), and the same transition never
// alerts twice — band flapping produces one alert, not five.
// Delivery is buyer-owned and OFF by default: Telegram (buyer's bot
// token + chat id), Discord (buyer's webhook URL), or a generic
// webhook POST of the JSON diff. Delivery failure never fails the
// run; per-channel status is recorded in the run output.
//
// Exit codes (§1(e)): 0 = no changes, 3 = alerts found, 1 = run
// error, 2 = bad input. The library returns them; the CLI maps them
// to the process exit code. Like batch, watch refuses up front on a
// public RPC endpoint (§10.4, exit 2, public_rpc_refused), and the
// state file's per-mint entries are validated at load — a malformed
// entry is a classified run error (exit 1), never a mid-run crash.
//
// CLI surface (wired by a later integration step; documented in
// validation/step9-watch-batch.md):
//   launchguard-pro watch [mints.txt] [--state <file>]
//     [--webhook <url>] [--test-alert]
//   Exit codes as above.

import { readFile, writeFile } from "node:fs/promises";
import {
  runGate,
  evaluateVerdict,
  formatVerdictLine,
  resolvePolicy,
  classifyEndpoint,
  SCHEMA_VERSION,
} from "../scoring/gate.js";
import { fetchGateFacts, extractParsedExtensions } from "../chain/batchfetch.js";
import { buildCustodyFacts } from "../chain/custody.js";
import { createFactCache, restoreFactCache, FACT_CLASS } from "../chain/factcache.js";
import { scoreMint } from "../risk.js";
import { assessConfidence, digestReport } from "../report.js";
import { supplyUiFromRaw } from "../solana.js";
import { createCountingTransport, scanMintWithBackoff } from "./batch.js";

export const WATCH_EXIT = Object.freeze({ noChanges: 0, runError: 1, badInput: 2, alerts: 3 });
export const DEFAULT_STATE_PATH = "./launchguard-pro-state.json";
export const SCORE_MOVEMENT_THRESHOLD = 10;
export const LOCK_EXPIRY_WINDOW_MS = 30 * 24 * 3600 * 1000;

// GPA program ids whose responses teach watch the mint's pool
// accounts during a full scan (the same venue set as the fetch
// layer's liquidity probe). Learned pools let the steady-state run
// re-check pool presence with one batched account read.
const POOL_PROGRAM_VENUES = {
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "raydiumAmmV4", // status-decoded
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo": "meteoraDlmm",
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG": "meteoraDammV2",
  "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB": "meteoraDammV1",
  "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc": "orcaWhirlpool",
};

// ---------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------

export function emptyState() {
  return {
    schema_version: SCHEMA_VERSION,
    version: 1,
    updated_at: null,
    mints: {},
    fact_cache: null,
  };
}

// Per-mint state validation (L9-D3). loadState used to check only
// the top level, so a malformed per-mint entry (history as a string,
// the entry itself a bare number, …) loaded fine and the run later
// died on an uncaught TypeError, mis-rendered by the CLI as a gate
// rpc_unreachable. Every field the watch code actually consumes is
// validated here, at load: the entry object itself, its history
// array and every history record in it, pending transitions,
// alerted signatures and learned pools. A malformed state throws
// the same way a truncated / wrong-version file does, and runWatch
// classifies it as a run_error (exit 1) with the file untouched.
const isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isStringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");

function validateHistoryEntry(entry, where, fail) {
  if (!isPlainObject(entry)) fail(`${where} must be an object`);
  if (entry.kind !== "report" && entry.kind !== "error") fail(`${where}.kind must be "report" or "error"`);
  if (typeof entry.timestamp !== "string") fail(`${where}.timestamp must be a string`);
  if (entry.callsUsed !== undefined && (typeof entry.callsUsed !== "number" || !Number.isFinite(entry.callsUsed))) {
    fail(`${where}.callsUsed must be a finite number`);
  }
  if (entry.kind === "error") {
    if (!isPlainObject(entry.error) || typeof entry.error.kind !== "string" || typeof entry.error.message !== "string") {
      fail(`${where}.error must be an object with string kind and message`);
    }
    return;
  }
  // kind "report": the fields computeCandidates / candidatePersists /
  // lastReportObservation / the steady-state precondition consume.
  if (typeof entry.score !== "number" || !Number.isFinite(entry.score)) fail(`${where}.score must be a finite number`);
  if (typeof entry.band !== "string") fail(`${where}.band must be a string`);
  if (!isStringArray(entry.gatesFired)) fail(`${where}.gatesFired must be an array of strings`);
  if (!isStringArray(entry.flagKeys)) fail(`${where}.flagKeys must be an array of strings`);
  if (
    !Array.isArray(entry.flags) ||
    !entry.flags.every(
      (f) => isPlainObject(f) && typeof f.key === "string" && typeof f.severity === "string" && typeof f.points === "number" && Number.isFinite(f.points),
    )
  ) {
    fail(`${where}.flags must be an array of {key, severity, points} records`);
  }
  if (!isPlainObject(entry.facts)) fail(`${where}.facts must be an object`);
  if (!isPlainObject(entry.lpSummary)) fail(`${where}.lpSummary must be an object`);
  if (!isPlainObject(entry.sellVerdict)) fail(`${where}.sellVerdict must be an object`);
  if (!isPlainObject(entry.confidence)) fail(`${where}.confidence must be an object`);
}

export function validateState(state, label = "watch state") {
  const fail = (msg) => {
    throw new Error(`${label} is not a version-1 LaunchGuard Pro state file: ${msg}`);
  };
  if (!isPlainObject(state) || state.version !== 1 || !isPlainObject(state.mints)) {
    fail("top level must be an object with version 1 and a mints object");
  }
  for (const [mint, entry] of Object.entries(state.mints)) {
    const where = `mints[${JSON.stringify(mint)}]`;
    if (!isPlainObject(entry)) fail(`${where} must be an object`);
    // Fields defaulted by mintState when absent; when present they
    // must carry the shape the code consumes.
    if (entry.history !== undefined) {
      if (!Array.isArray(entry.history)) fail(`${where}.history must be an array`);
      entry.history.forEach((h, i) => validateHistoryEntry(h, `${where}.history[${i}]`, fail));
    }
    if (entry.pending !== undefined) {
      if (!isPlainObject(entry.pending)) fail(`${where}.pending must be an object`);
      for (const [key, p] of Object.entries(entry.pending)) {
        if (!isPlainObject(p) || typeof p.candidateKey !== "string" || typeof p.signature !== "string" || typeof p.trigger !== "string") {
          fail(`${where}.pending[${JSON.stringify(key)}] must be a pending transition with string candidateKey, signature and trigger`);
        }
      }
    }
    if (entry.alerted_signatures !== undefined && !isStringArray(entry.alerted_signatures)) {
      fail(`${where}.alerted_signatures must be an array of strings`);
    }
    if (entry.pools !== undefined) {
      if (!Array.isArray(entry.pools) || !entry.pools.every((p) => isPlainObject(p) && typeof p.pubkey === "string" && typeof p.venue === "string")) {
        fail(`${where}.pools must be an array of {pubkey, venue} records`);
      }
    }
  }
  return state;
}

export async function loadState(path) {
  try {
    const text = await readFile(path, "utf8");
    const parsed = JSON.parse(text);
    return validateState(parsed, `watch state file ${path}`);
  } catch (err) {
    if (err?.code === "ENOENT") return emptyState();
    throw err;
  }
}

export async function saveState(path, state) {
  await writeFile(path, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function mintState(state, mint) {
  let entry = state.mints[mint];
  if (!entry) {
    entry = { history: [], pending: {}, alerted_signatures: [], pools: [] };
    state.mints[mint] = entry;
  }
  entry.history ??= [];
  entry.pending ??= {};
  entry.alerted_signatures ??= [];
  entry.pools ??= [];
  return entry;
}

/** The last successful (report-kind) observation for a mint, or null. */
export function lastReportObservation(entry) {
  for (let i = entry.history.length - 1; i >= 0; i--) {
    if (entry.history[i].kind === "report") return entry.history[i];
  }
  return null;
}

// ---------------------------------------------------------------------------
// Observations
// ---------------------------------------------------------------------------

export function lpBucketOf(lpSummary) {
  if (lpSummary?.bucket) return lpSummary.bucket;
  const status = lpSummary?.status ?? "unknown";
  return status === "detected" ? "pool-present" : status === "not-detected" ? "no-pool" : "unknown";
}

function lpSummaryFromFacts(factsSummary, liquidityStatus, poolCount) {
  const status = liquidityStatus ?? "unknown";
  return {
    status,
    poolCount: poolCount ?? null,
    bucket: status === "detected" ? "pool-present" : status === "not-detected" ? "no-pool" : "unknown",
    lockExpiresAt: null,
    lockedPct: null,
    unlockedPct: null,
  };
}

/**
 * Build one stored history entry from a gate-shaped report object.
 * `report` is the full gate output (full path) or the equivalent
 * object assembled by the steady-state path — same keys either way.
 */
export async function buildObservation({ mint, report, callsUsed, scanPath }) {
  const flags = report.flags ?? [];
  const digest = await digestReport(report);
  return {
    kind: "report",
    timestamp: report.data_as_of,
    slot: report.slot ?? null,
    score: report.score,
    band: report.band,
    gate: report.gate ?? null,
    gatesFired: report.gates_fired ?? [],
    flagKeys: flags.map((f) => f.key).sort(),
    flags: flags.map((f) => ({ key: f.key, severity: f.severity, points: f.points })),
    facts: report.facts,
    lpSummary: lpSummaryFromFacts(report.facts, report.facts?.liquidity_status, null),
    sellVerdict: { status: "not-checked", verdict: null },
    confidence: report.confidence ?? { level: "unknown", reasons: [] },
    verdict: report.verdict ? { decision: report.verdict.decision, headline: report.verdict.headline } : null,
    digest,
    callsUsed,
    scanPath,
    report,
  };
}

export function errorObservation({ error, callsUsed }) {
  return {
    kind: "error",
    timestamp: new Date().toISOString(),
    slot: null,
    score: null,
    band: null,
    gate: null,
    gatesFired: [],
    flagKeys: [],
    flags: [],
    facts: null,
    lpSummary: null,
    sellVerdict: null,
    confidence: null,
    verdict: null,
    digest: null,
    callsUsed,
    scanPath: null,
    error: { kind: error?.kind ?? "rpc_unreachable", message: error?.message ?? String(error) },
    report: null,
  };
}

// ---------------------------------------------------------------------------
// Trigger engine (pure; operates on structured fields only)
// ---------------------------------------------------------------------------

const shortMint = (mint) => (mint.length > 12 ? `${mint.slice(0, 4)}…${mint.slice(-4)}` : mint);

/**
 * Candidate transitions between two report observations. A candidate
 * is NOT an alert yet — the hysteresis engine decides.
 * @returns {Array<{candidateKey, signature, trigger, headline, detail, from, to}>}
 */
export function computeCandidates(prev, curr, mint, nowMs = Date.now()) {
  const out = [];
  const add = (candidateKey, signature, trigger, headline, detail, from, to) =>
    out.push({ candidateKey, signature, trigger, headline, detail, from, to });

  if (prev.band !== curr.band) {
    add(
      "band",
      `band:${prev.band}->${curr.band}`,
      "band-change",
      `${shortMint(mint)} band moved to ${curr.band} (was ${prev.band}) — score ${curr.score}/100`,
      `Band changed from ${prev.band} to ${curr.band}.`,
      prev.band,
      curr.band,
    );
  }
  const delta = curr.score - prev.score;
  if (Math.abs(delta) >= SCORE_MOVEMENT_THRESHOLD) {
    add(
      "score",
      `score:${prev.score}->${curr.score}`,
      "score-movement",
      `${shortMint(mint)} score ${delta > 0 ? "rose" : "fell"} ${Math.abs(delta)} points to ${curr.score}/100 (was ${prev.score})`,
      `Score moved from ${prev.score} to ${curr.score} (${delta > 0 ? "+" : ""}${delta}), at or beyond the ${SCORE_MOVEMENT_THRESHOLD}-point alert threshold.`,
      prev.score,
      curr.score,
    );
  }
  const prevFlags = new Set(prev.flagKeys ?? []);
  for (const flag of curr.flags ?? []) {
    if ((flag.severity === "high" || flag.severity === "gate") && !prevFlags.has(flag.key)) {
      const headline = flag.severity === "gate"
        ? `${shortMint(mint)} triggered a Class-1 BLOCK gate: ${flag.key}`
        : `${shortMint(mint)} gained a high-severity flag: ${flag.key}`;
      add(
        `new-high-flag:${flag.key}`,
        `new-high-flag:${flag.key}`,
        "new-high-severity-flag",
        headline,
        `Flag ${flag.key} (severity ${flag.severity}, ${flag.points} points) was not present in the previous observation.`,
        null,
        flag.key,
      );
    }
  }
  for (const [factKey, label] of [
    ["mint_authority_active", "Mint authority"],
    ["freeze_authority_active", "Freeze authority"],
  ]) {
    const a = prev.facts?.[factKey];
    const b = curr.facts?.[factKey];
    if (typeof a === "boolean" && typeof b === "boolean" && a !== b) {
      add(
        `authority:${factKey}`,
        `authority:${factKey}:${a}->${b}`,
        "authority-flip",
        `${shortMint(mint)} — ${label} flipped ${a ? "active → revoked" : "revoked → active"}`,
        `${label} changed from ${a ? "active" : "revoked"} to ${b ? "active" : "revoked"}.`,
        a,
        b,
      );
    }
  }
  const prevBucket = lpBucketOf(prev.lpSummary);
  const currBucket = lpBucketOf(curr.lpSummary);
  if (prevBucket !== currBucket) {
    add(
      "lp-bucket",
      `lp-bucket:${prevBucket}->${currBucket}`,
      "lp-bucket-change",
      `${shortMint(mint)} LP bucket changed: ${prevBucket} → ${currBucket}`,
      `LP bucket changed from ${prevBucket} to ${currBucket} (liquidity status ${prev.lpSummary?.status ?? "unknown"} → ${curr.lpSummary?.status ?? "unknown"}).`,
      prevBucket,
      currBucket,
    );
  }
  const lockExp = curr.lpSummary?.lockExpiresAt ? Date.parse(curr.lpSummary.lockExpiresAt) : null;
  const prevLockExp = prev.lpSummary?.lockExpiresAt ? Date.parse(prev.lpSummary.lockExpiresAt) : null;
  const within = (t) => t !== null && Number.isFinite(t) && t >= nowMs && t - nowMs <= LOCK_EXPIRY_WINDOW_MS;
  if (within(lockExp) && !within(prevLockExp)) {
    add(
      "lp-lock-expiring",
      `lp-lock-expiring:${curr.lpSummary.lockExpiresAt}`,
      "lp-lock-expiring",
      `${shortMint(mint)} LP lock expires inside 30 days (${curr.lpSummary.lockExpiresAt})`,
      `The LP lock expiry ${curr.lpSummary.lockExpiresAt} is inside the 30-day window.`,
      prev.lpSummary?.lockExpiresAt ?? null,
      curr.lpSummary.lockExpiresAt,
    );
  }
  const prevSell = prev.sellVerdict?.status ?? "not-checked";
  const currSell = curr.sellVerdict?.status ?? "not-checked";
  if (prevSell !== currSell) {
    add(
      "sell-verdict",
      `sell-verdict:${prevSell}->${currSell}`,
      "sell-verdict-change",
      `${shortMint(mint)} sell verdict changed: ${prevSell} → ${currSell}`,
      `Sell verdict changed from ${prevSell} to ${currSell}.`,
      prevSell,
      currSell,
    );
  }
  if (prev.confidence?.level !== "low" && curr.confidence?.level === "low") {
    add(
      "confidence-low",
      `confidence:${prev.confidence?.level ?? "unknown"}->low`,
      "confidence-dropped-to-low",
      `${shortMint(mint)} data confidence dropped to low — treat this read with care`,
      `Confidence level changed from ${prev.confidence?.level ?? "unknown"} to low (${(curr.confidence?.reasons ?? []).join("; ")}).`,
      prev.confidence?.level ?? null,
      "low",
    );
  }
  return out;
}

/**
 * Does a pending transition's target state still hold in `curr`?
 * This is the "stayed crossed" half of hysteresis: on the run after
 * a transition is first seen, the diff against the new baseline is
 * empty (the new value IS the baseline now), so confirmation checks
 * the pending target value directly against the fresh observation.
 */
export function candidatePersists(pending, curr, nowMs = Date.now()) {
  switch (pending.trigger) {
    case "band-change":
      return curr.band === pending.to;
    case "score-movement": {
      const delta = curr.score - pending.from;
      return Math.abs(delta) >= SCORE_MOVEMENT_THRESHOLD && Math.sign(delta) === Math.sign(pending.to - pending.from);
    }
    case "new-high-severity-flag":
      return (curr.flags ?? []).some((f) => f.key === pending.to && (f.severity === "high" || f.severity === "gate"));
    case "authority-flip": {
      const factKey = pending.candidateKey.slice("authority:".length);
      return curr.facts?.[factKey] === pending.to;
    }
    case "lp-bucket-change":
      return lpBucketOf(curr.lpSummary) === pending.to;
    case "lp-lock-expiring": {
      const t = curr.lpSummary?.lockExpiresAt ? Date.parse(curr.lpSummary.lockExpiresAt) : null;
      return t !== null && Number.isFinite(t) && t >= nowMs && t - nowMs <= LOCK_EXPIRY_WINDOW_MS;
    }
    case "sell-verdict-change":
      return (curr.sellVerdict?.status ?? "not-checked") === pending.to;
    case "confidence-dropped-to-low":
      return curr.confidence?.level === "low";
    default:
      return false;
  }
}

/**
 * Hysteresis + dedup engine. Mutates `entry.pending` /
 * `entry.alerted_signatures` (the caller persists them).
 *
 * A transition alerts when it was first observed in one run
 * (recorded as pending) and its target state still holds in the
 * NEXT run (candidatePersists) — crossed and stayed crossed. The
 * same signature never alerts twice. A pending transition whose
 * target no longer holds and which did not re-occur as a candidate
 * is cleared — the flap reset, which is why band flapping produces
 * at most one alert.
 */
export function applyHysteresis(entry, candidates, { mint, timestamp, curr, nowMs = Date.now() }) {
  const alerts = [];
  const fire = (p) => {
    alerts.push({
      mint,
      trigger: p.trigger,
      signature: p.signature,
      headline: p.headline,
      detail: p.detail,
      from: p.from,
      to: p.to,
      timestamp,
    });
    entry.alerted_signatures.push(p.signature);
    if (entry.alerted_signatures.length > 200) {
      entry.alerted_signatures = entry.alerted_signatures.slice(-200);
    }
  };

  const candByKey = new Map(candidates.map((c) => [c.candidateKey, c]));
  // 1. Confirm or clear last run's pending transitions. A pending
  //    transition survives only if its target state persisted in
  //    this run's observation (confirm) or the identical transition
  //    re-occurred as a candidate (re-crossed after a revert — it
  //    stays pending for the next run). Anything else flapped away
  //    or was superseded and is cleared.
  for (const [key, pending] of Object.entries(entry.pending)) {
    if (curr && candidatePersists(pending, curr, nowMs)) {
      if (!entry.alerted_signatures.includes(pending.signature)) fire(pending);
      delete entry.pending[key];
    } else if (candByKey.get(key)?.signature !== pending.signature) {
      delete entry.pending[key];
    }
  }
  // 2. Record this run's fresh candidates as pending (unless the
  //    transition already alerted or is already pending).
  for (const cand of candidates) {
    if (entry.alerted_signatures.includes(cand.signature)) {
      delete entry.pending[cand.candidateKey];
      continue;
    }
    if (!entry.pending[cand.candidateKey]) {
      entry.pending[cand.candidateKey] = { ...cand, firstSeenAt: timestamp };
    }
  }
  return alerts;
}

// ---------------------------------------------------------------------------
// Scans
// ---------------------------------------------------------------------------

// Observe GPA responses during a full scan and learn the mint's live
// pool accounts for later steady-state presence checks. Learning is
// capped per venue (MAX_LEARNED_POOLS_PER_VENUE): a heavily-pooled
// mint (BONK has ~1,700 GPA pool entries) would otherwise turn the
// steady-state presence check into dozens of batched reads and break
// the ~5 calls/mint budget. The cap bounds TRACKED pools only — the
// full scan path remains authoritative whenever it runs, and the
// steady-state LP bucket is computed over the tracked set (the
// stored lpSummary says so via the full report's own fields on full
// runs; tracked-set semantics are documented in the step-9 record).
export const MAX_LEARNED_POOLS_PER_VENUE = 20;

function learningTransport(inner, entry, mint) {
  return {
    async call(method, params) {
      const value = await inner.call(method, params);
      if (method === "getProgramAccounts" && Array.isArray(value)) {
        const venue = POOL_PROGRAM_VENUES[params?.[0]];
        if (venue) {
          for (const item of value) {
            if (!item || typeof item.pubkey !== "string") continue;
            if (entry.pools.some((p) => p.pubkey === item.pubkey)) continue;
            if (entry.pools.filter((p) => p.venue === venue).length >= MAX_LEARNED_POOLS_PER_VENUE) continue;
            entry.pools.push({ pubkey: item.pubkey, venue });
          }
        }
      }
      return value;
    },
  };
}

function parseAmountBig(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return null;
}

// Steady-state volatile rescan: immutable facts come from the
// fact-class cache; only volatile facts are re-read. Returns a
// gate-shaped report object, or null when the cheap path does not
// apply (caller falls back to the full gate path).
async function steadyStateScan(mint, { transport, cache, entry, policy, cluster, now, blacklist = null }) {
  const programId = cache.get(mint, FACT_CLASS.IMMUTABLE, "programId");
  const extensions = cache.get(mint, FACT_CLASS.IMMUTABLE, "extensions");
  if (programId === undefined || extensions === undefined || !entry.pools.length) return null;

  const started = now();
  const poolChunks = [];
  for (let i = 0; i < entry.pools.length; i += 100) poolChunks.push(entry.pools.slice(i, i + 100));
  const [mintRes, largestRes, sigsRes, ...poolChunkRes] = await Promise.all([
    transport.call("getMultipleAccounts", [[mint], { encoding: "jsonParsed" }]),
    transport.call("getTokenLargestAccounts", [mint]).then(
      (v) => ({ ok: true, value: v }),
      (e) => ({ ok: false, error: e }),
    ),
    transport.call("getSignaturesForAddress", [mint, { limit: 20 }]).then(
      (v) => ({ ok: true, value: v }),
      (e) => ({ ok: false, error: e }),
    ),
    ...poolChunks.map((chunk) =>
      transport.call("getMultipleAccounts", [chunk.map((p) => p.pubkey), { encoding: "base64" }]),
    ),
  ]);
  const poolsRes = { value: poolChunkRes.flatMap((r) => r?.value ?? []) };
  const account = mintRes?.value?.[0] ?? null;
  const info = account?.data?.parsed?.info;
  if (!account || !info || account.owner !== programId) return null; // shape drift: full path decides
  const slot = typeof mintRes?.context?.slot === "number" ? mintRes.context.slot : null;
  const totalRaw = parseAmountBig(info.supply);
  if (totalRaw === null) return null;
  const decimals = typeof info.decimals === "number" ? info.decimals : 0;

  // Holder facts: same math and degradation contract as the fetch
  // layer (parity-pinned by test against fetchGateFacts).
  let accounts = null;
  let largestFailed = false;
  if (!largestRes.ok) {
    largestFailed = true;
  } else if (Array.isArray(largestRes.value?.value)) {
    accounts = largestRes.value.value
      .map((e) => ({ address: typeof e?.address === "string" ? e.address : null, amount: parseAmountBig(e?.amount) ?? 0n }))
      .sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0));
  }
  const pctOf = (amt) => (totalRaw === 0n ? 0 : Number((amt * 10000n) / totalRaw) / 100);
  let topHolderPct = null;
  let top10HolderPct = null;
  let top20HolderPct = null;
  let exceeds = false;
  if (accounts?.length) {
    if (accounts.reduce((s, a) => s + a.amount, 0n) > totalRaw) exceeds = true;
    else if (!(totalRaw === 0n && accounts.some((a) => a.amount > 0n))) {
      topHolderPct = pctOf(accounts[0].amount);
      top10HolderPct = pctOf(accounts.slice(0, 10).reduce((s, a) => s + a.amount, 0n));
      top20HolderPct = pctOf(accounts.slice(0, 20).reduce((s, a) => s + a.amount, 0n));
      if (topHolderPct > 100) topHolderPct = null;
      if (top10HolderPct > 100) top10HolderPct = null;
      if (top20HolderPct > 100) top20HolderPct = null;
    }
  }

  // Pool presence from the learned pool accounts.
  let livePools = 0;
  const venues = {};
  const poolValues = poolsRes?.value ?? [];
  entry.pools.forEach((pool, i) => {
    const acc = poolValues[i];
    if (!acc) return;
    if (pool.venue === "raydiumAmmV4") {
      const raw = Array.isArray(acc.data) ? acc.data[0] : null;
      const bytes = typeof raw === "string" ? Buffer.from(raw, "base64") : null;
      if (bytes && bytes.length >= 8 && bytes[0] >= 1 && bytes[0] <= 7 && bytes.subarray(1, 8).every((b) => b === 0)) {
        livePools += 1;
        venues[pool.venue] = (venues[pool.venue] ?? 0) + 1;
      }
    } else {
      livePools += 1; // discriminator-filtered at discovery: existence is presence
      venues[pool.venue] = (venues[pool.venue] ?? 0) + 1;
    }
  });
  const liquidity = {
    status: livePools > 0 ? "detected" : "not-detected",
    poolCount: livePools,
    lpStatus: "not-checked",
    venues,
  };

  // Token-2022 extension presence is cached, but mutable extension state
  // (pausable, fees, hook, defaultAccountState) must come from fresh info.
  const freshParsed = extractParsedExtensions(info, programId);
  const activeExtensions = freshParsed ? freshParsed.extensions : extensions;
  const scaledUiAmountConfig = freshParsed ? freshParsed.scaledUiAmountConfig : null;
  const blacklisted = blacklist instanceof Set ? blacklist.has(mint) : false;

  const preFetchedSignatures = {
    value: sigsRes.ok ? sigsRes.value : { error: sigsRes.error?.message ?? String(sigsRes.error) },
  };
  const { custody } = await buildCustodyFacts({
    rpcCall: (method, params) => transport.call(method, params),
    mintAddress: mint,
    mintProgramId: programId,
    mintSupply: totalRaw,
    totalRaw,
    decimals,
    extensions: activeExtensions,
    accounts,
    largestAccountsFailed: largestFailed,
    discoveredPoolsByVenue: new Map(),
    liquidityPromise: Promise.resolve(liquidity),
    preFetchedSignatures,
    options: { poolVerification: false, solPriceUsd: null },
  });

  const facts = {
    mintAuthorityActive: info.mintAuthority ? true : info.mintAuthority === null ? false : null,
    freezeAuthorityActive: info.freezeAuthority ? true : info.freezeAuthority === null ? false : null,
    topHolderPct,
    top10HolderPct,
    top20HolderPct,
    slot,
    holderCount: accounts === null ? null : accounts.length,
    holderCountIsFloor: accounts === null ? false : accounts.length >= 20,
    ...(exceeds ? { holderSetExceedsSupply: true } : {}),
    ...(largestFailed ? { largestAccountsUnavailable: true } : {}),
    supplyUi: supplyUiFromRaw(totalRaw, decimals),
    supplyRaw: totalRaw.toString(),
    programId,
    extensions: activeExtensions,
    scaledUiAmountConfig,
    liquidity,
    ...custody,
  };
  const result = scoreMint(facts);
  const { decision, reasons } = evaluateVerdict({ result, policy, blacklisted });
  const headline = formatVerdictLine({ decision, result, reasons });
  const confidence = assessConfidence(facts);
  return {
    schema_version: SCHEMA_VERSION,
    command: "watch",
    mint,
    cluster,
    elapsed_ms: Math.max(0, Math.round(now() - started)),
    slot,
    data_as_of: new Date(now()).toISOString(),
    endpoint: { host: null, kind: "injected-transport" },
    policy: { name: policy.name, source: `preset:${policy.name}` },
    verdict: { decision, reasons, headline },
    score: result.score,
    band: result.band,
    gate: result.gate,
    gates_fired: result.gatesFired,
    flags: result.flags,
    blacklist: { listed: blacklisted },
    confidence,
    facts: {
      mint_authority_active: facts.mintAuthorityActive,
      freeze_authority_active: facts.freezeAuthorityActive,
      top_holder_pct: facts.topHolderPct,
      top10_holder_pct: facts.top10HolderPct,
      holder_count: facts.holderCount,
      supply_ui: facts.supplyUi,
      program_id: facts.programId,
      liquidity_status: liquidity.status,
    },
  };
}

// ---------------------------------------------------------------------------
// Alert delivery (buyer-owned, off by default)
// ---------------------------------------------------------------------------

export function resolveChannels(options = {}) {
  const env = options.env ?? process.env;
  const channels = {};
  const telegramToken = options.telegramBotToken ?? env.LAUNCHGUARD_TELEGRAM_BOT_TOKEN;
  const telegramChat = options.telegramChatId ?? env.LAUNCHGUARD_TELEGRAM_CHAT_ID;
  if (telegramToken && telegramChat) {
    channels.telegram = {
      botToken: telegramToken,
      chatId: telegramChat,
      url: options.telegramApiBase
        ? `${options.telegramApiBase}/bot${telegramToken}/sendMessage`
        : `https://api.telegram.org/bot${telegramToken}/sendMessage`,
    };
  }
  const discord = options.discordWebhook ?? env.LAUNCHGUARD_DISCORD_WEBHOOK;
  if (discord) channels.discord = { url: discord };
  if (options.webhook) channels.webhook = { url: options.webhook };
  return channels;
}

export function formatAlertText(alerts) {
  return alerts.map((a) => `ALERT — ${a.headline}\n${a.detail}`).join("\n\n");
}

/**
 * POST alerts to every configured channel. Never throws: each
 * channel's outcome is recorded as { ok, status?, error? }.
 */
export async function deliverAlerts(alerts, options = {}) {
  const channels = options.channels ?? resolveChannels(options);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const diff = { type: "launchguard-pro-watch-alerts", alerts };
  const text = formatAlertText(alerts);
  const deliveries = {};
  for (const [name, ch] of Object.entries(channels)) {
    try {
      let body;
      if (name === "telegram") body = { chat_id: ch.chatId, text };
      else if (name === "discord") body = { content: text.slice(0, 1900) };
      else body = diff;
      const res = await fetchImpl(ch.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      deliveries[name] = { ok: Boolean(res?.ok), status: res?.status ?? null };
    } catch (err) {
      deliveries[name] = { ok: false, status: null, error: err?.message ?? String(err) };
    }
  }
  return deliveries;
}

/** `--test-alert`: one clearly-labelled synthetic alert per channel. */
export async function sendTestAlert(options = {}) {
  const synthetic = [
    {
      mint: "TEST",
      trigger: "test",
      signature: "test",
      headline: "TEST ALERT — LaunchGuard Pro watch delivery is wired up",
      detail: "This is a synthetic test alert sent by sendTestAlert (--test-alert). No token changed; it only proves the delivery channel works.",
      from: null,
      to: null,
      timestamp: new Date().toISOString(),
    },
  ];
  const deliveries = await deliverAlerts(synthetic, options);
  return { alerts: synthetic, deliveries };
}

// ---------------------------------------------------------------------------
// Watch run
// ---------------------------------------------------------------------------

/**
 * Run one watch pass over `mints`.
 * @param {string[]} mints
 * @param {object} options { transport, endpoint, cluster, policy, statePath,
 *   state (preloaded state object; skips load/save when given together
 *   with saveState:false), lpSummaryProvider, sellVerdictProvider,
 *   fullScan, now, fetchImpl, channels..., onMint }
 * @returns {Promise<{exitCode, alerts, results, callsUsed, deliveries, state, headline}>}
 */
export async function runWatch(mints, options = {}) {
  const now = options.now ?? Date.now;
  if (!Array.isArray(mints) || mints.some((m) => typeof m !== "string") || mints.length === 0) {
    return {
      exitCode: WATCH_EXIT.badInput,
      alerts: [],
      results: [],
      callsUsed: 0,
      deliveries: {},
      state: null,
      headline: "ERROR — bad input: watch needs a non-empty list of mint addresses",
      error: { kind: "bad_input", message: "mints must be a non-empty array of strings" },
    };
  }
  // §10.4 refusal, up front, before any scan call (L9-D2): watch is
  // a deep-tier command, so on a public endpoint it refuses exactly
  // like batch does — same gate.js classifyEndpoint, same error kind,
  // same exit code 2 — instead of silently running full scans.
  const endpoint = options.endpoint ?? null;
  if (endpoint && classifyEndpoint(endpoint).kind === "public") {
    const message = `Refusing a watch scan on the public RPC endpoint (${classifyEndpoint(endpoint).host}): watch scans are refused on public RPC (§10.4), not degraded.`;
    return {
      exitCode: WATCH_EXIT.badInput,
      alerts: [],
      results: [],
      callsUsed: 0,
      deliveries: {},
      state: null,
      headline: `ERROR — public_rpc_refused: ${message}`,
      error: {
        kind: "public_rpc_refused",
        message,
        fix: "Set LAUNCHGUARD_RPC_MAINNET to a free keyed endpoint (e.g. a free Helius key) and retry.",
      },
    };
  }
  if (!options.transport || typeof options.transport.call !== "function") {
    throw new TypeError("watch: options.transport with a call(method, params) function is required");
  }
  const cluster = options.cluster ?? "mainnet-beta";
  const policy = options.policy ?? resolvePolicy();
  const statePath = options.statePath ?? DEFAULT_STATE_PATH;
  const blacklist = options.blacklist instanceof Set
    ? options.blacklist
    : new Set(Array.isArray(options.blacklist) ? options.blacklist : []);

  let state = options.state ?? null;
  try {
    if (!state) {
      state = await loadState(statePath);
    } else {
      // A caller-supplied state object gets the same per-mint
      // validation as a loaded file (L9-D3), so malformed entries
      // classify identically instead of crashing mid-run.
      validateState(state);
    }
  } catch (err) {
    return {
      exitCode: WATCH_EXIT.runError,
      alerts: [],
      results: [],
      callsUsed: 0,
      deliveries: {},
      state: null,
      headline: `ERROR — run error: ${err.message}`,
      error: { kind: "run_error", message: err.message },
    };
  }
  let cache;
  try {
    cache = state.fact_cache ? restoreFactCache(state.fact_cache) : createFactCache();
  } catch {
    cache = createFactCache();
  }

  const { transport: counting, callsUsed } = createCountingTransport(options.transport);
  const alerts = [];
  const results = [];
  let errorCount = 0;

  for (const mint of mints) {
    const entry = mintState(state, mint);
    const baseline = lastReportObservation(entry);
    const before = callsUsed();
    let observation = null;
    let scanError = null;

    // Steady-state cheap path only when its preconditions hold.
    let report = null;
    let scanPath = "full";
    if (!options.fullScan && baseline && baseline.lpSummary?.status === "detected") {
      try {
        report = await steadyStateScan(mint, { transport: counting, cache, entry, policy, cluster, now, blacklist });
        if (report) scanPath = "steady-state";
      } catch {
        report = null; // fall through to the full path, which classifies the error
      }
    }
    if (!report) {
      const learning = learningTransport(counting, entry, mint);
      const res = await scanMintWithBackoff(mint, {
        transport: learning,
        endpoint: options.endpoint ?? null,
        cluster,
        policy,
        blacklist,
        cache,
        maxRetries: options.maxRetries ?? 3,
        backoffBaseMs: options.backoffBaseMs ?? 500,
        sleep: options.sleep,
        random: options.random,
        now,
      });
      if (res.output?.error) scanError = res.output.error;
      else report = res.output;
    }

    if (scanError) {
      errorCount += 1;
      observation = errorObservation({ error: scanError, callsUsed: callsUsed() - before });
      entry.history.push(observation);
      results.push({ mint, status: "error", callsUsed: observation.callsUsed, error: observation.error });
      continue;
    }

    observation = await buildObservation({ mint, report, callsUsed: callsUsed() - before, scanPath });
    // Optional Pro-layer providers (LP evidence / sell probe) enrich
    // the summaries the trigger engine diffs; absent providers, the
    // gate-tier summaries stand and say "not-checked" honestly.
    if (typeof options.lpSummaryProvider === "function") {
      const lp = await options.lpSummaryProvider(mint, report);
      if (lp) observation.lpSummary = { ...observation.lpSummary, ...lp, bucket: lp.bucket ?? lpSummaryFromFacts(null, lp.status, lp.poolCount).bucket };
    }
    if (typeof options.sellVerdictProvider === "function") {
      const sell = await options.sellVerdictProvider(mint, report);
      if (sell) observation.sellVerdict = sell;
    }
    entry.history.push(observation);

    if (!baseline) {
      results.push({ mint, status: "baseline", callsUsed: observation.callsUsed, observation });
      continue;
    }
    const candidates = computeCandidates(baseline, observation, mint, now());
    const fired = applyHysteresis(entry, candidates, { mint, timestamp: observation.timestamp, curr: observation, nowMs: now() });
    alerts.push(...fired);
    results.push({
      mint,
      status: fired.length ? "alerts" : candidates.length ? "pending" : "unchanged",
      callsUsed: observation.callsUsed,
      observation,
      pendingCandidates: candidates.filter((c) => !fired.some((a) => a.signature === c.signature)).map((c) => c.signature),
    });
  }

  state.fact_cache = cache.snapshot();
  state.updated_at = new Date(now()).toISOString();
  if (options.saveState !== false) {
    try {
      await saveState(statePath, state);
    } catch (err) {
      return {
        exitCode: WATCH_EXIT.runError,
        alerts,
        results,
        callsUsed: callsUsed(),
        deliveries: {},
        state,
        headline: `ERROR — run error: could not save state: ${err.message}`,
        error: { kind: "run_error", message: err.message },
      };
    }
  }

  let deliveries = {};
  if (alerts.length) {
    deliveries = await deliverAlerts(alerts, options);
  }

  const baselineCount = results.filter((r) => r.status === "baseline").length;
  const allErrored = errorCount === mints.length;
  const exitCode = allErrored ? WATCH_EXIT.runError : alerts.length ? WATCH_EXIT.alerts : WATCH_EXIT.noChanges;
  const headline = alerts.length
    ? `WATCH — ${alerts.length} alert${alerts.length === 1 ? "" : "s"}: ${alerts[0].headline}${alerts.length > 1 ? ` (+${alerts.length - 1} more)` : ""}`
    : errorCount
      ? `WATCH — no alerts; ${errorCount} mint${errorCount === 1 ? "" : "s"} could not be rescanned (error recorded, no diff taken)`
      : baselineCount === mints.length && mints.length > 0
        ? `WATCH — baseline established for ${baselineCount} mint${baselineCount === 1 ? "" : "s"} (first observation recorded; no prior run to diff against)`
        : baselineCount > 0
          ? `WATCH — no changes detected on previously watched mints (${baselineCount} new mint${baselineCount === 1 ? "" : "s"} recorded baseline)`
          : "WATCH — no changes detected";
  return { exitCode, alerts, results, callsUsed: callsUsed(), deliveries, state, headline };
}
