// LaunchGuard Pro prospective study v2 — pure helpers (no network, unit-tested).
import {
  FROZEN_RISK_SHA256,
  WINDOW_MIN_MINUTES,
  WINDOW_MAX_MINUTES,
  TARGET_AGE_MINUTES,
  ageMinutes,
  inWindow,
  parseRugCheck,
} from "./lib.mjs";

export {
  FROZEN_RISK_SHA256,
  WINDOW_MIN_MINUTES,
  WINDOW_MAX_MINUTES,
  TARGET_AGE_MINUTES,
  ageMinutes,
  inWindow,
  parseRugCheck,
};

export const ENROLLMENT_QUOTA_PER_WINDOW = 25;
export const REQUIRED_WINDOW_COUNT = 4;

const HOUR_MS = 3600_000;

function finitePositiveNumber(v) {
  const n = typeof v === "string" && v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function finiteLiquidityNumber(v) {
  if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Study design v2 §5 mint-level DexScreener aggregation over a tokens/v1
 * response (accepting either a top-level array or `{ pairs }`).
 * - Considers pairs with finite priceUsd > 0.
 * - Deduplicates by non-empty pairAddress keeping the entry with the higher
 *   finite liquidity.usd (first seen on tie/absent liquidity).
 * - liquidityUsd sums finite liquidity.usd over distinct deduplicated pools,
 *   or returns null when no pool reports finite liquidity (curve pairs carry
 *   no liquidity object — unknown, never 0).
 * - priceUsd selects the highest-liquidity pool (ties by pairAddress asc).
 */
export function parseDexScreenerAggregate(raw) {
  const rawPairs = Array.isArray(raw) ? raw : Array.isArray(raw?.pairs) ? raw.pairs : [];
  const entries = [];
  const byAddrIdx = new Map();

  for (const p of rawPairs) {
    const priceUsd = finitePositiveNumber(p?.priceUsd);
    if (priceUsd === null) continue;
    const pairAddress = typeof p?.pairAddress === "string" && p.pairAddress.length > 0 ? p.pairAddress : null;
    const dexId = typeof p?.dexId === "string" ? p.dexId : null;
    const liquidityUsd = finiteLiquidityNumber(p?.liquidity?.usd);
    const entry = { pairAddress, dexId, liquidityUsd, priceUsd };

    if (pairAddress !== null && byAddrIdx.has(pairAddress)) {
      const idx = byAddrIdx.get(pairAddress);
      const prev = entries[idx];
      const strictlyHigher =
        liquidityUsd !== null && (prev.liquidityUsd === null || liquidityUsd > prev.liquidityUsd);
      if (strictlyHigher) entries[idx] = entry;
    } else {
      if (pairAddress !== null) byAddrIdx.set(pairAddress, entries.length);
      entries.push(entry);
    }
  }

  if (entries.length === 0) {
    return { priceUsd: null, liquidityUsd: null, pools: [], readable: false };
  }

  let liqSum = 0;
  let hasLiq = false;
  let best = entries[0];

  for (const e of entries) {
    if (e.liquidityUsd !== null) {
      liqSum += e.liquidityUsd;
      hasLiq = true;
    }
    const eRank = e.liquidityUsd ?? -1;
    const bRank = best.liquidityUsd ?? -1;
    if (eRank > bRank) {
      best = e;
    } else if (eRank === bRank) {
      const eAddr = e.pairAddress ?? "";
      const bAddr = best.pairAddress ?? "";
      if (eAddr.localeCompare(bAddr) < 0) best = e;
    }
  }

  return {
    priceUsd: best.priceUsd,
    liquidityUsd: hasLiq ? liqSum : null,
    pools: entries.map(({ pairAddress, dexId, liquidityUsd }) => ({ pairAddress, dexId, liquidityUsd })),
    readable: true,
  };
}

/**
 * Study design v2 §3 / A.2 binary buyer action:
 * 1 iff scanCompleted === true AND (band is "HIGH RISK" or "CAUTION" OR gate === "BLOCK"); else 0.
 */
export function buyerAction({ scanCompleted, band, gate } = {}) {
  if (scanCompleted !== true) return 0;
  if (band === "HIGH RISK" || band === "CAUTION" || gate === "BLOCK") return 1;
  return 0;
}

/**
 * Study design v2 A.1 mutually exclusive verdict class.
 */
export function verdictClass({ result, failureClass } = {}) {
  if (typeof failureClass === "string" && failureClass.length > 0) {
    return { class: "scan-failed", failureClass };
  }
  if (result?.determinate === true) {
    return { class: "determinate" };
  }
  return {
    class: "indeterminate",
    reasons: Array.isArray(result?.indeterminateReasons) ? [...result.indeterminateReasons] : [],
  };
}

/**
 * Sort qualifying launches in canonical enrollment order:
 * (created_timestamp ascending, mint ascending). Pure; does not mutate input.
 */
export function enrollmentOrder(coins) {
  return [...(coins ?? [])].sort((a, b) => {
    const ta = Number(a?.created_timestamp ?? 0);
    const tb = Number(b?.created_timestamp ?? 0);
    if (ta !== tb) return ta - tb;
    const ma = String(a?.mint ?? "");
    const mb = String(b?.mint ?? "");
    return ma < mb ? -1 : ma > mb ? 1 : 0;
  });
}

/**
 * Horizon due/deadline status per study design v2 §6A / A.8:
 * - "12h": due at +12 h, deadline passed strictly after +14 h from creation.
 * - "24h": due at +24 h, deadline passed strictly after +26 h from creation.
 */
export function horizonPlan(createdTimestampMs, nowMs) {
  return {
    "12h": {
      due: nowMs >= createdTimestampMs + 12 * HOUR_MS,
      deadlinePassed: nowMs > createdTimestampMs + 14 * HOUR_MS,
    },
    "24h": {
      due: nowMs >= createdTimestampMs + 24 * HOUR_MS,
      deadlinePassed: nowMs > createdTimestampMs + 26 * HOUR_MS,
    },
  };
}

/**
 * Extract categorical RugCheck verdict from `/v1/tokens/<mint>/report/summary`.
 * Field path: `raw.risks[].level` rollup.
 * The `/report/summary` endpoint carries no top-level verdict field (verified
 * live 2026-11-28 on BONK `DezXAZ8z...B263` + two fresh pump.fun mints and
 * across all 80 archived pilot records in `cohort/scores.jsonl`; top-level keys
 * are `[tokenProgram, tokenType, risks, score, score_normalised, lpLockedPct]`,
 * and HTTP 400 returns `{"error":"unable to generate report"}`).
 * Returns "DANGER" | "WARNING" | "GOOD" | null.
 */
export function rugcheckVerdict(raw) {
  if (!Array.isArray(raw?.risks)) return null;
  if (raw.risks.some((r) => r?.level === "danger")) return "DANGER";
  if (raw.risks.some((r) => r?.level === "warn")) return "WARNING";
  return "GOOD";
}

/**
 * RugCheck A.2 action: 1 iff verdict is "DANGER", 0 for "WARNING"/"GOOD", null if missing.
 */
export function rugcheckAction(verdict) {
  if (verdict === null || verdict === undefined) return null;
  return verdict === "DANGER" ? 1 : 0;
}

/**
 * Map a thrown scan error to A.1 failureClass per Prompt 15 §3 & Prompt 15b Ruling 2.
 */
export function classifyScanError(err) {
  if (err?.name === "MintNotFoundError" || err?.kind === "mint-not-found") return "mint-not-found";
  if (err?.kind === "timeout") return "rpc-timeout";
  if (err?.kind === "insufficient-evidence") return "insufficient-evidence";
  return "rpc-error";
}

/**
 * Score a facts snapshot with the vendored v1 shadow core (`cohort-tools/shadow-risk-v1.js`).
 */
export function runShadowScore(facts, shadowScorer) {
  if (!facts || typeof facts !== "object") {
    return { unavailable: "facts-unavailable" };
  }
  try {
    const res = shadowScorer(facts);
    if (!res || typeof res.score !== "number" || typeof res.band !== "string") {
      return { unavailable: "invalid-shadow-output" };
    }
    return {
      score: res.score,
      band: res.band,
      gate: res.gate ?? null,
      gatesFired: Array.isArray(res.gatesFired) ? [...res.gatesFired] : [],
      flags: Array.isArray(res.flags) ? res.flags : [],
    };
  } catch (err) {
    return { unavailable: String(err?.message ?? err) };
  }
}

export function utcDayString(timestampMs) {
  return new Date(timestampMs).toISOString().slice(0, 10);
}

export function validateCalendar(cal) {
  if (!cal || typeof cal !== "object" || !Array.isArray(cal.windows)) {
    throw new Error("calendar.json must be { windows: [4 UTC YYYY-MM-DD dates] }");
  }
  if (cal.windows.length !== REQUIRED_WINDOW_COUNT) {
    throw new Error(`calendar.json must list exactly ${REQUIRED_WINDOW_COUNT} UTC windows (got ${cal.windows.length})`);
  }
  for (const w of cal.windows) {
    if (typeof w !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(w)) {
      throw new Error(`calendar.json contains invalid UTC date: ${JSON.stringify(w)}`);
    }
  }
  if (new Set(cal.windows).size !== cal.windows.length) {
    throw new Error("calendar.json contains duplicate window dates");
  }
  return cal.windows;
}
