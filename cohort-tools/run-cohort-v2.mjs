// LaunchGuard Pro — prospective study v2 collection runner (Prompt 15).
//
// Modes:
//   node cohort-tools/run-cohort-v2.mjs init
//   node cohort-tools/run-cohort-v2.mjs once [windowYYYY-MM-DD]
//   node cohort-tools/run-cohort-v2.mjs run [maxMinutes] [windowYYYY-MM-DD]
//   node cohort-tools/run-cohort-v2.mjs horizons
//   node cohort-tools/run-cohort-v2.mjs close-window <YYYY-MM-DD>
//   node cohort-tools/run-cohort-v2.mjs status

import { createHash } from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
} from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

import { scoreMint } from "../src/lib/risk.js";
import { fetchMintFacts } from "../src/lib/solana.js";
import { scoreMint as shadowScoreMint } from "./shadow-risk-v1.js";
import {
  FROZEN_RISK_SHA256,
  WINDOW_MIN_MINUTES,
  WINDOW_MAX_MINUTES,
  TARGET_AGE_MINUTES,
  ENROLLMENT_QUOTA_PER_WINDOW,
  ageMinutes,
  inWindow,
  parseRugCheck,
  parseDexScreenerAggregate,
  buyerAction,
  verdictClass,
  enrollmentOrder,
  horizonPlan,
  rugcheckVerdict,
  rugcheckAction,
  classifyScanError,
  runShadowScore,
  utcDayString,
  validateCalendar,
} from "./lib-v2.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = join(HERE, "..", "cohort-v2");
const RISK_PATH = join(HERE, "..", "src", "lib", "risk.js");
const PAGE_SIZE = 200;
const MAX_OFFSET = 4000;
const HOUR_MS = 3600_000;

function pathsFor(dataDir = DEFAULT_DATA_DIR) {
  return {
    dataDir,
    calendarPath: join(dataDir, "calendar.json"),
    statePath: join(dataDir, "state.json"),
    enrollmentPath: join(dataDir, "enrollment.jsonl"),
    scoresPath: join(dataDir, "scores.jsonl"),
    horizonsPath: join(dataDir, "horizons.jsonl"),
  };
}

function sha256Hex(textOrBuf) {
  return createHash("sha256").update(textOrBuf).digest("hex");
}

function writeJsonAtomic(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2));
  renameSync(tmp, filePath);
}

function appendJsonl(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(obj)}\n`);
}

function readJsonl(filePath) {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8");
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    rows.push(JSON.parse(line));
  }
  return rows;
}

export function verifyFrozenHash(riskPath = RISK_PATH) {
  const h = sha256Hex(readFileSync(riskPath));
  if (h !== FROZEN_RISK_SHA256) {
    throw new Error(
      `FROZEN CORE HASH MISMATCH: got ${h}, expected ${FROZEN_RISK_SHA256}. Aborting — do not score.`,
    );
  }
  return h;
}

export function loadCalendar(dataDir = DEFAULT_DATA_DIR) {
  const { calendarPath } = pathsFor(dataDir);
  if (!existsSync(calendarPath)) {
    throw new Error(
      `Refusing: ${calendarPath} is missing. Register fixed study windows { "windows": ["YYYY-MM-DD", ...] } first.`,
    );
  }
  const cal = JSON.parse(readFileSync(calendarPath, "utf8"));
  return validateCalendar(cal);
}

function loadOrCreateState(dataDir, windows) {
  const { statePath } = pathsFor(dataDir);
  if (existsSync(statePath)) return JSON.parse(readFileSync(statePath, "utf8"));
  return {
    version: 2,
    study: "launchguard-pro-study-v2",
    frozen_risk_sha256: FROZEN_RISK_SHA256,
    windows,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    entries: {},
  };
}

function saveState(dataDir, state) {
  const { statePath } = pathsFor(dataDir);
  state.updated_at = new Date().toISOString();
  writeJsonAtomic(statePath, state);
}

export function initCohortV2({
  dataDir = DEFAULT_DATA_DIR,
  riskPath = RISK_PATH,
  nowMs = () => Date.now(),
} = {}) {
  verifyFrozenHash(riskPath);
  const windows = loadCalendar(dataDir);
  const { statePath } = pathsFor(dataDir);
  const nowIso = new Date(nowMs()).toISOString();
  const state = existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, "utf8"))
    : {
        version: 2,
        study: "launchguard-pro-study-v2",
        frozen_risk_sha256: FROZEN_RISK_SHA256,
        windows,
        created_at: nowIso,
        updated_at: nowIso,
        entries: {},
      };
  state.windows = windows;
  state.updated_at = nowIso;
  writeJsonAtomic(statePath, state);
  return state;
}

async function getJsonWithRaw(fetchImpl, url, timeoutMs = 20000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: ctl.signal,
      headers: { accept: "application/json" },
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, text, json };
  } finally {
    clearTimeout(t);
  }
}

export async function captureRugCheck(mint, { fetchImpl = globalThis.fetch, nowMs = () => Date.now() } = {}) {
  const fetched_at = new Date(nowMs()).toISOString();
  const url = `https://api.rugcheck.xyz/v1/tokens/${mint}/report/summary`;
  try {
    const res = await getJsonWithRaw(fetchImpl, url);
    if (!res.ok || !res.json || typeof res.json !== "object") {
      return {
        raw: null,
        score_normalised: null,
        verdict: null,
        action: null,
        fetched_at,
        http_status: res.status,
        error: `HTTP ${res.status}`,
      };
    }
    const verdict = rugcheckVerdict(res.json);
    return {
      raw: res.json,
      score_normalised: parseRugCheck(res.json),
      verdict,
      action: rugcheckAction(verdict),
      fetched_at,
      http_status: res.status,
      error: null,
    };
  } catch (err) {
    return {
      raw: null,
      score_normalised: null,
      verdict: null,
      action: null,
      fetched_at,
      http_status: null,
      error: String(err?.message ?? err),
    };
  }
}

export async function captureDexBaseline(
  mint,
  { fetchImpl = globalThis.fetch, nowMs = () => Date.now(), closeTimeBaseline = false } = {},
) {
  const fetched_at = new Date(nowMs()).toISOString();
  const url = `https://api.dexscreener.com/tokens/v1/solana/${mint}`;
  const base = closeTimeBaseline ? { close_time_baseline: true } : {};
  try {
    const res = await getJsonWithRaw(fetchImpl, url);
    if (!res.ok || res.json === null) {
      return {
        raw: null,
        raw_sha256: res.text ? sha256Hex(res.text) : null,
        fetched_at,
        http_status: res.status,
        readable: false,
        price_usd: null,
        liquidity_usd: null,
        pools: [],
        error: `HTTP ${res.status}`,
        ...base,
      };
    }
    const agg = parseDexScreenerAggregate(res.json);
    return {
      raw: res.json,
      raw_sha256: sha256Hex(res.text),
      fetched_at,
      http_status: res.status,
      readable: agg.readable,
      price_usd: agg.priceUsd,
      liquidity_usd: agg.liquidityUsd,
      pools: agg.pools,
      error: null,
      ...base,
    };
  } catch (err) {
    return {
      raw: null,
      raw_sha256: null,
      fetched_at,
      http_status: null,
      readable: false,
      price_usd: null,
      liquidity_usd: null,
      pools: [],
      error: String(err?.message ?? err),
      ...base,
    };
  }
}

async function fetchPumpLaunches({
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  stopBeforeMs = null,
} = {}) {
  const coins = [];
  const seen = new Set();
  let offset = 0;
  let pages = 0;
  let stopReason = null;
  let stopError = null;

  while (offset <= MAX_OFFSET) {
    const url = `https://frontend-api-v3.pump.fun/coins?offset=${offset}&limit=${PAGE_SIZE}&sort=created_timestamp&order=DESC&includeNsfw=false`;
    let page;
    try {
      const res = await getJsonWithRaw(fetchImpl, url);
      if (!res.ok || !Array.isArray(res.json)) throw new Error(`HTTP ${res.status}`);
      page = res.json;
    } catch (err) {
      stopError = err;
      stopReason = "page-fetch-failed";
      break;
    }
    pages++;
    if (page.length === 0) {
      stopReason = "empty-page";
      break;
    }
    let pageOldestMs = Infinity;
    for (const coin of page) {
      if (typeof coin?.created_timestamp === "number") {
        pageOldestMs = Math.min(pageOldestMs, coin.created_timestamp);
      }
      if (coin?.mint && typeof coin.created_timestamp === "number" && !seen.has(coin.mint)) {
        seen.add(coin.mint);
        coins.push(coin);
      }
    }
    if (stopBeforeMs !== null && pageOldestMs < stopBeforeMs) {
      stopReason = "cutoff-reached";
      break;
    }
    offset += page.length;
    await sleepImpl(300);
  }
  if (!stopReason) stopReason = "max-offset-reached";
  return { coins, pages, offset, stopReason, stopError: stopError ? String(stopError.message ?? stopError) : null };
}

export async function discoverAndEnroll({
  dataDir = DEFAULT_DATA_DIR,
  riskPath = RISK_PATH,
  windowDate = null,
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  nowMs = () => Date.now(),
} = {}) {
  verifyFrozenHash(riskPath);
  const windows = loadCalendar(dataDir);
  const state = loadOrCreateState(dataDir, windows);
  const tNow = nowMs();
  const activeWindow = windowDate ?? utcDayString(tNow);
  const windowActive = windows.includes(activeWindow);

  const horizonCutoffMs = tNow - (WINDOW_MAX_MINUTES + 15) * 60_000;
  const dayStartCutoffMs = windowActive ? Date.parse(`${activeWindow}T00:00:00.000Z`) : horizonCutoffMs;
  const pull = await fetchPumpLaunches({
    fetchImpl,
    sleepImpl,
    stopBeforeMs: Math.min(horizonCutoffMs, dayStartCutoffMs),
  });

  const { enrollmentPath } = pathsFor(dataDir);
  const existingEnrollment = readJsonl(enrollmentPath);
  const enrolledMints = new Set(existingEnrollment.map((r) => r.mint));
  const enrolledInWindow = existingEnrollment.filter((r) => r.window === activeWindow).length;

  const candidatesForWindow = [];
  for (const coin of pull.coins) {
    const coinWindow = utcDayString(coin.created_timestamp);
    if (!state.entries[coin.mint]) {
      state.entries[coin.mint] = {
        mint: coin.mint,
        created_timestamp: coin.created_timestamp,
        window: coinWindow,
        observed_at: new Date(tNow).toISOString(),
        status: windows.includes(coinWindow) ? "observed" : "observed-outside-window",
        enrolled_at: null,
        scored_at: null,
      };
    }
    if (windowActive && coinWindow === activeWindow && !enrolledMints.has(coin.mint)) {
      candidatesForWindow.push(coin);
    }
  }

  let newlyEnrolled = 0;
  let observedNotEnrolled = 0;
  const ordered = enrollmentOrder(candidatesForWindow);
  let totalInWindow = enrolledInWindow;

  for (const coin of ordered) {
    const entry = state.entries[coin.mint];
    if (totalInWindow < ENROLLMENT_QUOTA_PER_WINDOW) {
      const enrolledAt = new Date(tNow).toISOString();
      const rec = {
        mint: coin.mint,
        created_timestamp: coin.created_timestamp,
        enrolled_at: enrolledAt,
        window: activeWindow,
        status: "enrolled",
      };
      appendJsonl(enrollmentPath, rec);
      enrolledMints.add(coin.mint);
      entry.status = "enrolled";
      entry.enrolled_at = enrolledAt;
      totalInWindow++;
      newlyEnrolled++;
    } else if (entry.status !== "enrolled" && entry.status !== "enrolled-missed" && entry.status !== "scored" && entry.status !== "scan-failed") {
      entry.status = "observed-not-enrolled";
      observedNotEnrolled++;
    }
  }

  state.last_discover = {
    at: new Date(tNow).toISOString(),
    active_window: activeWindow,
    window_active: windowActive,
    pages: pull.pages,
    coins_seen: pull.coins.length,
    newly_enrolled: newlyEnrolled,
    observed_not_enrolled: observedNotEnrolled,
    stop_reason: pull.stopReason,
    ...(pull.stopError ? { error: pull.stopError } : {}),
  };
  saveState(dataDir, state);
  return {
    activeWindow,
    windowActive,
    newlyEnrolled,
    observedNotEnrolled,
    totalEnrolledInWindow: totalInWindow,
    stopReason: pull.stopReason,
  };
}

function emptyScoreFields() {
  return {
    score: null,
    band: null,
    gate: null,
    gatesFired: null,
    flags: null,
    determinate: null,
    indeterminateReasons: null,
  };
}

export async function scorePrimaryReady({
  dataDir = DEFAULT_DATA_DIR,
  riskPath = RISK_PATH,
  fetchImpl = globalThis.fetch,
  fetchFactsImpl = fetchMintFacts,
  scoreMintImpl = scoreMint,
  shadowScoreImpl = shadowScoreMint,
  nowMs = () => Date.now(),
} = {}) {
  verifyFrozenHash(riskPath);
  const windows = loadCalendar(dataDir);
  const state = loadOrCreateState(dataDir, windows);
  const { enrollmentPath, scoresPath } = pathsFor(dataDir);
  const enrollments = enrollmentOrder(
    readJsonl(enrollmentPath).filter((e) => e.status !== "enrolled-missed"),
  );
  const existingScores = new Set(readJsonl(scoresPath).map((r) => r.mint));

  const recorded = [];
  for (const enrollee of enrollments) {
    if (existingScores.has(enrollee.mint)) continue;
    const tNow = nowMs();
    const ageMin = ageMinutes(enrollee.created_timestamp, tNow);
    if (ageMin < WINDOW_MIN_MINUTES) continue;

    const scheduledAt = new Date(enrollee.created_timestamp + TARGET_AGE_MINUTES * 60_000).toISOString();
    const scoredAt = new Date(tNow).toISOString();
    let record;

    if (ageMin > WINDOW_MAX_MINUTES) {
      const failureClass = "missed-deadline";
      const [rugcheck, baseline] = await Promise.all([
        captureRugCheck(enrollee.mint, { fetchImpl, nowMs: () => tNow }),
        captureDexBaseline(enrollee.mint, { fetchImpl, nowMs: () => tNow }),
      ]);
      record = {
        mint: enrollee.mint,
        window: enrollee.window,
        created_timestamp: enrollee.created_timestamp,
        horizon: "1h",
        scheduled_at: scheduledAt,
        scored_at: scoredAt,
        age_minutes_at_scoring: Math.round(ageMin * 10) / 10,
        ...emptyScoreFields(),
        verdict_class: verdictClass({ failureClass }),
        buyer_action: buyerAction({ scanCompleted: false, band: null, gate: null }),
        facts: null,
        shadow: { unavailable: `scan-failed: ${failureClass}` },
        rugcheck,
        baseline,
      };
    } else {
      let facts = null;
      let result = null;
      let failureClass = null;
      try {
        facts = await fetchFactsImpl(enrollee.mint, "mainnet-beta");
        result = scoreMintImpl(facts);
      } catch (err) {
        failureClass = classifyScanError(err);
      }
      const [rugcheck, baseline] = await Promise.all([
        captureRugCheck(enrollee.mint, { fetchImpl, nowMs: () => tNow }),
        captureDexBaseline(enrollee.mint, { fetchImpl, nowMs: () => tNow }),
      ]);
      if (failureClass) {
        record = {
          mint: enrollee.mint,
          window: enrollee.window,
          created_timestamp: enrollee.created_timestamp,
          horizon: "1h",
          scheduled_at: scheduledAt,
          scored_at: scoredAt,
          age_minutes_at_scoring: Math.round(ageMin * 10) / 10,
          ...emptyScoreFields(),
          verdict_class: verdictClass({ failureClass }),
          buyer_action: buyerAction({ scanCompleted: false, band: null, gate: null }),
          facts: null,
          shadow: { unavailable: `scan-failed: ${failureClass}` },
          rugcheck,
          baseline,
        };
      } else {
        const gatesFired = Array.isArray(result.gatesFired) ? [...result.gatesFired] : [];
        const flags = Array.isArray(result.flags) ? result.flags : [];
        const determinate = Boolean(result.determinate);
        const indeterminateReasons = Array.isArray(result.indeterminateReasons)
          ? [...result.indeterminateReasons]
          : [];
        record = {
          mint: enrollee.mint,
          window: enrollee.window,
          created_timestamp: enrollee.created_timestamp,
          horizon: "1h",
          scheduled_at: scheduledAt,
          scored_at: scoredAt,
          age_minutes_at_scoring: Math.round(ageMin * 10) / 10,
          score: result.score,
          band: result.band,
          gate: result.gate ?? null,
          gatesFired,
          flags,
          determinate,
          indeterminateReasons,
          verdict_class: verdictClass({ result }),
          buyer_action: buyerAction({ scanCompleted: true, band: result.band, gate: result.gate }),
          facts,
          shadow: runShadowScore(facts, shadowScoreImpl),
          rugcheck,
          baseline,
        };
      }
    }

    appendJsonl(scoresPath, record);
    existingScores.add(enrollee.mint);
    if (!state.entries[enrollee.mint]) {
      state.entries[enrollee.mint] = {
        mint: enrollee.mint,
        created_timestamp: enrollee.created_timestamp,
        window: enrollee.window,
        observed_at: enrollee.enrolled_at,
        enrolled_at: enrollee.enrolled_at,
      };
    }
    state.entries[enrollee.mint].status =
      record.verdict_class.class === "scan-failed" ? "scan-failed" : "scored";
    state.entries[enrollee.mint].scored_at = scoredAt;
    saveState(dataDir, state);
    recorded.push(record);
  }
  return recorded;
}

export async function runHorizonsPass({
  dataDir = DEFAULT_DATA_DIR,
  riskPath = RISK_PATH,
  fetchFactsImpl = fetchMintFacts,
  scoreMintImpl = scoreMint,
  nowMs = () => Date.now(),
} = {}) {
  verifyFrozenHash(riskPath);
  loadCalendar(dataDir);
  const { scoresPath, horizonsPath } = pathsFor(dataDir);
  const primaries = readJsonl(scoresPath);
  const recordedKeys = new Set(readJsonl(horizonsPath).map((h) => `${h.mint}:${h.horizon}`));

  const added = [];
  for (const primary of primaries) {
    const tNow = nowMs();
    const plan = horizonPlan(primary.created_timestamp, tNow);
    for (const horizon of ["12h", "24h"]) {
      const key = `${primary.mint}:${horizon}`;
      if (recordedKeys.has(key) || !plan[horizon].due) continue;

      const hours = horizon === "12h" ? 12 : 24;
      const scheduledAt = new Date(primary.created_timestamp + hours * HOUR_MS).toISOString();
      const scoredAt = new Date(tNow).toISOString();
      const ageMin = Math.round(ageMinutes(primary.created_timestamp, tNow) * 10) / 10;

      let record;
      if (plan[horizon].deadlinePassed) {
        const failureClass = "missed-deadline";
        record = {
          mint: primary.mint,
          window: primary.window,
          created_timestamp: primary.created_timestamp,
          horizon,
          scheduled_at: scheduledAt,
          scored_at: scoredAt,
          age_minutes_at_scoring: ageMin,
          ...emptyScoreFields(),
          verdict_class: verdictClass({ failureClass }),
          buyer_action: 0,
          facts: null,
        };
      } else {
        let facts = null;
        let result = null;
        let failureClass = null;
        try {
          facts = await fetchFactsImpl(primary.mint, "mainnet-beta");
          result = scoreMintImpl(facts);
        } catch (err) {
          failureClass = classifyScanError(err);
        }
        if (failureClass) {
          record = {
            mint: primary.mint,
            window: primary.window,
            created_timestamp: primary.created_timestamp,
            horizon,
            scheduled_at: scheduledAt,
            scored_at: scoredAt,
            age_minutes_at_scoring: ageMin,
            ...emptyScoreFields(),
            verdict_class: verdictClass({ failureClass }),
            buyer_action: 0,
            facts: null,
          };
        } else {
          record = {
            mint: primary.mint,
            window: primary.window,
            created_timestamp: primary.created_timestamp,
            horizon,
            scheduled_at: scheduledAt,
            scored_at: scoredAt,
            age_minutes_at_scoring: ageMin,
            score: result.score,
            band: result.band,
            gate: result.gate ?? null,
            gatesFired: Array.isArray(result.gatesFired) ? [...result.gatesFired] : [],
            flags: Array.isArray(result.flags) ? result.flags : [],
            determinate: Boolean(result.determinate),
            indeterminateReasons: Array.isArray(result.indeterminateReasons)
              ? [...result.indeterminateReasons]
              : [],
            verdict_class: verdictClass({ result }),
            buyer_action: buyerAction({ scanCompleted: true, band: result.band, gate: result.gate }),
            facts,
          };
        }
      }

      appendJsonl(horizonsPath, record);
      recordedKeys.add(key);
      added.push(record);
    }
  }
  return added;
}

export async function closeWindow(
  windowDate,
  {
    dataDir = DEFAULT_DATA_DIR,
    riskPath = RISK_PATH,
    fetchImpl = globalThis.fetch,
    sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
    nowMs = () => Date.now(),
  } = {},
) {
  verifyFrozenHash(riskPath);
  const windows = loadCalendar(dataDir);
  if (!windowDate || !windows.includes(windowDate)) {
    throw new Error(`close-window: ${JSON.stringify(windowDate)} is not in calendar windows ${JSON.stringify(windows)}`);
  }
  const state = loadOrCreateState(dataDir, windows);
  const { enrollmentPath, scoresPath } = pathsFor(dataDir);

  const dayStartMs = Date.parse(`${windowDate}T00:00:00.000Z`);
  const pull = await fetchPumpLaunches({ fetchImpl, sleepImpl, stopBeforeMs: dayStartMs });
  const dayCoins = enrollmentOrder(
    pull.coins.filter((c) => utcDayString(c.created_timestamp) === windowDate),
  );
  const canonicalFirst25 = dayCoins.slice(0, ENROLLMENT_QUOTA_PER_WINDOW);
  const canonicalSet = new Set(canonicalFirst25.map((c) => c.mint));

  const existingEnrollments = readJsonl(enrollmentPath).filter((e) => e.window === windowDate);
  const enrolledSet = new Set(existingEnrollments.map((e) => e.mint));
  const existingScores = new Set(readJsonl(scoresPath).map((r) => r.mint));

  const tNow = nowMs();
  const nowIso = new Date(tNow).toISOString();
  const newlyMissed = [];

  for (const coin of canonicalFirst25) {
    if (enrolledSet.has(coin.mint)) continue;
    appendJsonl(enrollmentPath, {
      mint: coin.mint,
      created_timestamp: coin.created_timestamp,
      enrolled_at: nowIso,
      window: windowDate,
      status: "enrolled-missed",
    });
    enrolledSet.add(coin.mint);
    newlyMissed.push(coin.mint);

    if (!existingScores.has(coin.mint)) {
      const scheduledAt = new Date(coin.created_timestamp + TARGET_AGE_MINUTES * 60_000).toISOString();
      const failureClass = "missed-enrollment";
      const [rugcheck, baseline] = await Promise.all([
        captureRugCheck(coin.mint, { fetchImpl, nowMs: () => tNow }),
        captureDexBaseline(coin.mint, { fetchImpl, nowMs: () => tNow, closeTimeBaseline: true }),
      ]);
      appendJsonl(scoresPath, {
        mint: coin.mint,
        window: windowDate,
        created_timestamp: coin.created_timestamp,
        horizon: "1h",
        scheduled_at: scheduledAt,
        scored_at: nowIso,
        age_minutes_at_scoring: Math.round(ageMinutes(coin.created_timestamp, tNow) * 10) / 10,
        ...emptyScoreFields(),
        verdict_class: verdictClass({ failureClass }),
        buyer_action: 0,
        facts: null,
        shadow: { unavailable: `scan-failed: ${failureClass}` },
        rugcheck,
        baseline,
      });
      existingScores.add(coin.mint);
    }
    state.entries[coin.mint] = {
      mint: coin.mint,
      created_timestamp: coin.created_timestamp,
      window: windowDate,
      observed_at: nowIso,
      enrolled_at: nowIso,
      scored_at: nowIso,
      status: "enrolled-missed",
    };
  }
  saveState(dataDir, state);

  const enrolledOutsideCanonical25 = existingEnrollments
    .map((e) => e.mint)
    .filter((m) => !canonicalSet.has(m));
  const finalEnrollments = readJsonl(enrollmentPath).filter((e) => e.window === windowDate);
  const finalScores = readJsonl(scoresPath).filter((r) => r.window === windowDate);

  const report = {
    window: windowDate,
    closed_at: nowIso,
    day_launches_seen: dayCoins.length,
    canonical_quota_count: canonicalFirst25.length,
    enrolled_before_close: existingEnrollments.length,
    enrolled_missed_added: newlyMissed,
    enrolled_outside_canonical_25: enrolledOutsideCanonical25,
    total_enrolled_after_close: finalEnrollments.length,
    total_primary_records: finalScores.length,
    pull_stop_reason: pull.stopReason,
    ...(pull.stopError ? { pull_error: pull.stopError } : {}),
  };
  writeJsonAtomic(join(dataDir, `reconciliation-${windowDate}.json`), report);
  return report;
}

export function getStatus({ dataDir = DEFAULT_DATA_DIR } = {}) {
  const { calendarPath, enrollmentPath, scoresPath, horizonsPath } = pathsFor(dataDir);
  const windows = existsSync(calendarPath) ? validateCalendar(JSON.parse(readFileSync(calendarPath, "utf8"))) : [];
  const enrollments = readJsonl(enrollmentPath);
  const scores = readJsonl(scoresPath);
  const horizons = readJsonl(horizonsPath);

  const perWindow = {};
  for (const w of windows) {
    const we = enrollments.filter((e) => e.window === w);
    const ws = scores.filter((s) => s.window === w);
    const wh = horizons.filter((h) => h.window === w);
    const failureClasses = {};
    for (const s of ws) {
      if (s.verdict_class?.class === "scan-failed" && s.verdict_class.failureClass) {
        const fc = s.verdict_class.failureClass;
        failureClasses[fc] = (failureClasses[fc] ?? 0) + 1;
      }
    }
    perWindow[w] = {
      enrolled: we.filter((e) => e.status !== "enrolled-missed").length,
      enrolled_missed: we.filter((e) => e.status === "enrolled-missed").length,
      scored_primary: ws.length,
      determinate: ws.filter((s) => s.verdict_class?.class === "determinate").length,
      indeterminate: ws.filter((s) => s.verdict_class?.class === "indeterminate").length,
      failed: ws.filter((s) => s.verdict_class?.class === "scan-failed").length,
      failure_classes: failureClasses,
      horizons_12h: wh.filter((h) => h.horizon === "12h").length,
      horizons_24h: wh.filter((h) => h.horizon === "24h").length,
    };
  }
  return {
    study: "launchguard-pro-study-v2",
    frozen_risk_sha256: FROZEN_RISK_SHA256,
    windows,
    totals: {
      enrolled: enrollments.length,
      scored_primary: scores.length,
      determinate: scores.filter((s) => s.verdict_class?.class === "determinate").length,
      indeterminate: scores.filter((s) => s.verdict_class?.class === "indeterminate").length,
      failed: scores.filter((s) => s.verdict_class?.class === "scan-failed").length,
      horizons_12h: horizons.filter((h) => h.horizon === "12h").length,
      horizons_24h: horizons.filter((h) => h.horizon === "24h").length,
    },
    per_window: perWindow,
  };
}

export async function runCohortV2Cli(argv = process.argv.slice(2), deps = {}) {
  const mode = argv[0] ?? "status";
  const sleepImpl = deps.sleepImpl ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const nowMs = deps.nowMs ?? (() => Date.now());

  if (mode === "status") {
    const st = getStatus(deps);
    console.log(JSON.stringify(st, null, 2));
    return st;
  }
  if (mode === "init") {
    const st = initCohortV2(deps);
    console.log(JSON.stringify({ initialized: true, windows: st.windows, frozen_risk_sha256: st.frozen_risk_sha256 }));
    return st;
  }
  if (mode === "once") {
    const windowDate = argv[1] ?? null;
    const disc = await discoverAndEnroll({ ...deps, windowDate });
    const scored = await scorePrimaryReady(deps);
    console.log(JSON.stringify({ mode: "once", discovery: disc, primary_scored: scored.length }));
    return { disc, scored };
  }
  if (mode === "run") {
    const maxMinutes = Number(argv[1] ?? 55);
    const windowDate = argv[2] ?? null;
    const deadline = nowMs() + maxMinutes * 60_000;
    while (nowMs() < deadline) {
      await discoverAndEnroll({ ...deps, windowDate });
      await scorePrimaryReady(deps);
      await runHorizonsPass(deps);
      const remain = deadline - nowMs();
      if (remain <= 0) break;
      await sleepImpl(Math.min(60_000, remain));
    }
    return getStatus(deps);
  }
  if (mode === "horizons") {
    const added = await runHorizonsPass(deps);
    console.log(JSON.stringify({ mode: "horizons", added: added.length }));
    return added;
  }
  if (mode === "close-window") {
    const date = argv[1];
    const report = await closeWindow(date, deps);
    console.log(JSON.stringify(report, null, 2));
    return report;
  }
  throw new Error(`unknown mode: ${mode}`);
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  runCohortV2Cli().catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
}
