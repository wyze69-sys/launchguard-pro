// LaunchGuard Pro — study v2 three-valued labeller (§9, §10, A.4, A.5).
//
// Label target is anchored at scheduled scoring time + 168 h per
// study/STUDY-DESIGN-V2.md §9 & A.4 (Prompt 16b Ruling 1).
// Attempts run at target + [0 h, +1 h, +3 h, +6 h, +12 h].
// Never fetches label data after target + 12 h.
//
// Modes:
//   node cohort-tools/label-v2.mjs run
//   node cohort-tools/label-v2.mjs status

import { createHash } from "node:crypto";
import { readFileSync, appendFileSync, existsSync, mkdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

import { fetchMintFacts } from "../src/lib/solana.js";
import {
  FROZEN_RISK_SHA256,
  parseDexScreenerAggregate,
  priceCollapse,
  liquidityCollapse,
  vanishedStatus,
  compositeWentBad,
  deriveVenueCheckFromFacts,
  validateCalendar,
} from "./lib-v2.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = join(HERE, "..", "cohort-v2");
const RISK_PATH = join(HERE, "..", "src", "lib", "risk.js");
const HOUR_MS = 3600_000;
export const TARGET_OFFSET_HOURS = 168;
export const ATTEMPT_OFFSETS_HOURS = Object.freeze([0, 1, 3, 6, 12]);

function pathsFor(dataDir = DEFAULT_DATA_DIR) {
  return {
    dataDir,
    calendarPath: join(dataDir, "calendar.json"),
    scoresPath: join(dataDir, "scores.jsonl"),
    attemptsPath: join(dataDir, "label-attempts.jsonl"),
    labelsPath: join(dataDir, "labels.jsonl"),
  };
}

function sha256Hex(textOrBuf) {
  return createHash("sha256").update(textOrBuf).digest("hex");
}

function appendJsonl(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(obj)}\n`);
}

function readJsonl(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

export function verifyFrozenHash(riskPath = RISK_PATH) {
  const h = sha256Hex(readFileSync(riskPath));
  if (h !== FROZEN_RISK_SHA256) {
    throw new Error(
      `FROZEN CORE HASH MISMATCH: got ${h}, expected ${FROZEN_RISK_SHA256}. Aborting — do not label.`,
    );
  }
  return h;
}

export function loadCalendar(dataDir = DEFAULT_DATA_DIR) {
  const { calendarPath } = pathsFor(dataDir);
  if (!existsSync(calendarPath)) {
    throw new Error(`Refusing: ${calendarPath} is missing.`);
  }
  return validateCalendar(JSON.parse(readFileSync(calendarPath, "utf8")));
}

/** Anchor per §9 / A.4 / Prompt 16b Ruling 1: scheduled_at + 168 h. */
export function labelTargetMs(primaryRecord) {
  const schedMs =
    typeof primaryRecord?.scheduled_at === "string"
      ? Date.parse(primaryRecord.scheduled_at)
      : Number(primaryRecord?.created_timestamp) + HOUR_MS;
  if (!Number.isFinite(schedMs)) {
    throw new Error(`Invalid scheduled_at for mint ${primaryRecord?.mint}`);
  }
  return schedMs + TARGET_OFFSET_HOURS * HOUR_MS;
}

async function fetchDexObservation(mint, fetchImpl, timeoutMs = 20000) {
  const url = `https://api.dexscreener.com/tokens/v1/solana/${mint}`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: ctl.signal,
      headers: { accept: "application/json" },
    });
    const text = await res.text();
    const rawSha = text ? sha256Hex(text) : null;
    if (!res.ok) {
      return { outcome: "source-error", aggregate: null, rawSha, error: `HTTP ${res.status}` };
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return { outcome: "source-error", aggregate: null, rawSha, error: "invalid JSON" };
    }
    return { outcome: "valid", aggregate: parseDexScreenerAggregate(json), rawSha, error: null };
  } catch (err) {
    return {
      outcome: "source-error",
      aggregate: null,
      rawSha: null,
      error: String(err?.message ?? err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runLabelV2({
  dataDir = DEFAULT_DATA_DIR,
  riskPath = RISK_PATH,
  fetchImpl = globalThis.fetch,
  fetchFactsImpl = fetchMintFacts,
  nowMs = () => Date.now(),
  paceMs = 400,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  verifyFrozenHash(riskPath);
  loadCalendar(dataDir);
  const { scoresPath, attemptsPath, labelsPath } = pathsFor(dataDir);
  const primaries = readJsonl(scoresPath);
  const existingAttempts = readJsonl(attemptsPath);
  const existingLabels = readJsonl(labelsPath);

  const labelledMints = new Set(existingLabels.map((l) => l.mint));
  const attemptsByMint = new Map();
  for (const a of existingAttempts) {
    if (!attemptsByMint.has(a.mint)) attemptsByMint.set(a.mint, []);
    attemptsByMint.get(a.mint).push(a);
  }

  const attemptsWritten = [];
  const labelsWritten = [];
  let fetchedAny = false;

  for (const rec of primaries) {
    if (!rec?.mint || labelledMints.has(rec.mint)) continue;

    const targetMs = labelTargetMs(rec);
    const maxWindowMs = targetMs + ATTEMPT_OFFSETS_HOURS[ATTEMPT_OFFSETS_HOURS.length - 1] * HOUR_MS;
    const tNow = nowMs();

    // Never fetch label data after target + 12 h (§9 / Prompt 16 §2)
    if (tNow < targetMs || tNow > maxWindowMs) continue;

    const prior = attemptsByMint.get(rec.mint) ?? [];
    const earliestValid = prior.find(
      (a) =>
        a.outcome === "valid" &&
        Date.parse(a.attempted_at) >= targetMs &&
        Date.parse(a.attempted_at) <= maxWindowMs,
    );

    let labelObs = earliestValid ?? null;
    let totalAttempts = prior.length;

    if (!labelObs) {
      const nextIndex = prior.length;
      if (nextIndex >= ATTEMPT_OFFSETS_HOURS.length) continue;
      const scheduledForMs = targetMs + ATTEMPT_OFFSETS_HOURS[nextIndex] * HOUR_MS;
      if (tNow < scheduledForMs) continue;

      if (fetchedAny && paceMs > 0) await sleepImpl(paceMs);
      fetchedAny = true;

      const obs = await fetchDexObservation(rec.mint, fetchImpl);
      const attemptedAtIso = new Date(tNow).toISOString();
      const attemptRecord = {
        mint: rec.mint,
        attempt_index: nextIndex,
        scheduled_for: new Date(scheduledForMs).toISOString(),
        attempted_at: attemptedAtIso,
        outcome: obs.outcome,
        aggregate: obs.outcome === "valid" ? obs.aggregate : null,
        raw_response_sha256: obs.rawSha,
        ...(obs.error ? { error: obs.error } : {}),
      };
      appendJsonl(attemptsPath, attemptRecord);
      attemptsWritten.push(attemptRecord);
      prior.push(attemptRecord);
      attemptsByMint.set(rec.mint, prior);
      totalAttempts = prior.length;

      if (obs.outcome === "valid") {
        labelObs = attemptRecord;
      }
    }

    if (!labelObs) continue;

    const agg = labelObs.aggregate;
    const basePrice = rec.baseline?.price_usd ?? null;
    const baseLiq = rec.baseline?.liquidity_usd ?? null;
    const followPrice = agg?.readable ? agg.priceUsd : null;
    const followLiq = agg?.readable ? agg.liquidityUsd : null;
    const followHasLivePool = Boolean(agg?.readable && followLiq !== null && followLiq > 0);

    let venueCheck = { performed: false, livePoolFound: null };
    if (!agg?.readable || !followHasLivePool) {
      try {
        const facts = await fetchFactsImpl(rec.mint, "mainnet-beta");
        venueCheck = deriveVenueCheckFromFacts(facts);
      } catch {
        venueCheck = { performed: false, livePoolFound: null };
      }
    }

    const vanished = vanishedStatus({
      baselineLiquidityUsd: baseLiq,
      followReadable: Boolean(agg?.readable),
      followHasLivePool,
      venueCheck,
    });
    const price = priceCollapse(basePrice, followPrice);
    const liquidity = liquidityCollapse(baseLiq, followLiq, vanished);
    const wentBad = compositeWentBad({ price, liquidity, vanished });

    const labelLine = {
      mint: rec.mint,
      window: rec.window,
      label_target_at: new Date(targetMs).toISOString(),
      observed_at: labelObs.attempted_at,
      attempt_count: totalAttempts,
      price_collapse: price,
      liquidity_collapse: liquidity,
      vanished_from_covered_venues: vanished,
      went_bad: wentBad,
      baseline_price_usd: basePrice,
      baseline_liquidity_usd: baseLiq,
      follow_price_usd: followPrice,
      follow_liquidity_usd: followLiq,
      venue_check: venueCheck,
    };
    appendJsonl(labelsPath, labelLine);
    labelsWritten.push(labelLine);
    labelledMints.add(rec.mint);
  }

  return { attemptsWritten, labelsWritten };
}

export function getLabelStatus({ dataDir = DEFAULT_DATA_DIR, nowMs = () => Date.now() } = {}) {
  const { calendarPath, scoresPath, attemptsPath, labelsPath } = pathsFor(dataDir);
  const windows = existsSync(calendarPath)
    ? validateCalendar(JSON.parse(readFileSync(calendarPath, "utf8")))
    : [];
  const primaries = readJsonl(scoresPath);
  const attempts = readJsonl(attemptsPath);
  const labels = readJsonl(labelsPath);
  const tNow = nowMs();

  const labelByMint = new Map(labels.map((l) => [l.mint, l]));
  const attemptsByMint = new Map();
  for (const a of attempts) {
    if (!attemptsByMint.has(a.mint)) attemptsByMint.set(a.mint, []);
    attemptsByMint.get(a.mint).push(a);
  }

  const perWindow = {};
  for (const w of windows) {
    const wp = primaries.filter((p) => p.window === w);
    const counts = { true: 0, false: 0, unknown: 0 };
    let unresolved = 0;
    let attemptsRemaining = 0;

    for (const p of wp) {
      const lbl = labelByMint.get(p.mint);
      if (lbl) {
        counts[lbl.went_bad] = (counts[lbl.went_bad] ?? 0) + 1;
        if (lbl.went_bad === "unknown") unresolved++;
      } else {
        unresolved++;
        const targetMs = labelTargetMs(p);
        const maxWindowMs = targetMs + ATTEMPT_OFFSETS_HOURS[ATTEMPT_OFFSETS_HOURS.length - 1] * HOUR_MS;
        const used = (attemptsByMint.get(p.mint) ?? []).length;
        if (tNow <= maxWindowMs) {
          attemptsRemaining += Math.max(0, ATTEMPT_OFFSETS_HOURS.length - used);
        }
      }
    }

    perWindow[w] = {
      primary_total: wp.length,
      labels_written: wp.filter((p) => labelByMint.has(p.mint)).length,
      by_composite: counts,
      unresolved,
      attempts_remaining: attemptsRemaining,
    };
  }

  return {
    windows,
    per_window: perWindow,
    total_labels: labels.length,
    total_attempts: attempts.length,
  };
}

export async function runLabelV2Cli(argv = process.argv.slice(2), deps = {}) {
  const mode = argv[0] ?? "status";
  if (mode === "status") {
    const st = getLabelStatus(deps);
    console.log(JSON.stringify(st, null, 2));
    return st;
  }
  if (mode === "run") {
    const res = await runLabelV2(deps);
    console.log(
      JSON.stringify({
        mode: "run",
        attempts_written: res.attemptsWritten.length,
        labels_written: res.labelsWritten.length,
      }),
    );
    return res;
  }
  throw new Error(`unknown mode: ${mode}`);
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  runLabelV2Cli().catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
}
