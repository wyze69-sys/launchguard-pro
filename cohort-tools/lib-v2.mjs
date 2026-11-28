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

// ---------------------------------------------------------------------------
// §9, §10, A.5 Three-valued label math (pure)
// ---------------------------------------------------------------------------

function numOrNull(v) {
  if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function priceCollapse(baselinePriceUsd, followPriceUsd) {
  const base = numOrNull(baselinePriceUsd);
  const follow = numOrNull(followPriceUsd);
  if (base === null || follow === null || base <= 0 || follow < 0) return "unknown";
  return follow <= 0.10 * base ? "true" : "false";
}

export function liquidityCollapse(baselineLiquidityUsd, followLiquidityUsd, vanished) {
  const base = numOrNull(baselineLiquidityUsd);
  if (base === null || base < 0) return "unknown";
  const follow = numOrNull(followLiquidityUsd);
  if (follow !== null && follow < 0) return "unknown";

  if (base > 0) {
    if (follow === null) return vanished === "true" ? "true" : "unknown";
    return follow <= 0.10 * base || follow === 0 ? "true" : "false";
  }
  // base === 0
  if (follow === null) return "unknown";
  if (follow === 0) return vanished !== "true" ? "true" : "false";
  return "false";
}

export function vanishedStatus({ baselineLiquidityUsd, followReadable, followHasLivePool, venueCheck } = {}) {
  const base = numOrNull(baselineLiquidityUsd);
  // Condition (a): baseline liquidity > 0
  if (base === null || base <= 0) return "false";
  // Condition (b): follow-up shows no pair with price > 0 and liquidity > 0
  if (followReadable === true && followHasLivePool === true) return "false";
  // Condition (c): venue check
  if (venueCheck?.performed === true && venueCheck?.livePoolFound === true) return "false";
  if (venueCheck?.performed === true && venueCheck?.livePoolFound === false) return "true";
  return "unknown";
}

export function compositeWentBad({ price, liquidity, vanished } = {}) {
  if (price === "true" || liquidity === "true" || vanished === "true") return "true";
  if (price === "false" && liquidity === "false" && vanished === "false") return "false";
  return "unknown";
}

/**
 * Derive venueCheck from fetchMintFacts output (Prompt 16b Ruling 2).
 * Uses BOTH facts.liquidity and facts.holderClasses together because
 * facts.liquidity's GPA queries only 5 of 8 venues (omitting pumpswap,
 * raydium-cpmm, raydium-clmm, meteora-dbc, and the pump.fun bonding curve),
 * whereas facts.holderClasses classifies verified vaults across all 8 venues.
 * Deliberately conservative against false "vanished": any positive live-pool
 * signal yields livePoolFound: true; "false" only when GPA reports not-detected
 * AND no verified pool-vault / bonding-curve holder exists.
 */
export function deriveVenueCheckFromFacts(facts) {
  if (!facts || typeof facts !== "object") {
    return { performed: false, livePoolFound: null };
  }
  const hasVerifiedCustodyPool =
    Array.isArray(facts.holderClasses) &&
    facts.holderClasses.some(
      (h) =>
        h?.evidence === "verified" &&
        (h?.holderClass === "pool-vault" || h?.holderClass === "bonding-curve"),
    );
  const liqStatus = facts.liquidity?.status ?? "unknown";
  if (liqStatus === "detected" || hasVerifiedCustodyPool) {
    return { performed: true, livePoolFound: true };
  }
  if (liqStatus === "not-detected") {
    return { performed: true, livePoolFound: false };
  }
  return { performed: true, livePoolFound: null };
}

// ---------------------------------------------------------------------------
// §13 Executable study analysis (pure)
// ---------------------------------------------------------------------------

function metricsFromCounts(tp, fp, fn, tn) {
  const bad = tp + fn;
  const flagged = tp + fp;
  const good = fp + tn;
  const n = tp + fp + fn + tn;
  const hitRate = bad > 0 ? tp / bad : null;
  const fdp = flagged > 0 ? fp / flagged : null;
  const fpr = good > 0 ? fp / good : null;
  const lossProd = n > 0 ? (100 * (3 * fn + fp)) / (3 * n) : null;
  const lossAll = n > 0 ? (100 * good) / (3 * n) : null;
  const lossNone = n > 0 ? (100 * 3 * bad) / (3 * n) : null;
  const baselineBestLoss =
    lossAll !== null && lossNone !== null ? Math.min(lossAll, lossNone) : null;
  const costMargin =
    baselineBestLoss !== null && lossProd !== null ? baselineBestLoss - lossProd : null;
  return {
    n,
    tp,
    fp,
    fn,
    tn,
    bad,
    good,
    flagged,
    hitRate,
    fdp,
    fpr,
    lossProd,
    lossFlagAll: lossAll,
    lossFlagNone: lossNone,
    baselineBestLoss,
    costMargin,
  };
}

function summarizePopulation(rows, actionGetter, outcomeGetter) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const r of rows) {
    const a = actionGetter(r);
    const out = outcomeGetter(r);
    if (out === "true") {
      if (a === 1) tp++;
      else fn++;
    } else if (out === "false") {
      if (a === 1) fp++;
      else tn++;
    }
  }
  return metricsFromCounts(tp, fp, fn, tn);
}

function evaluatePairedFromCounts(prod, rc) {
  const prodHitOk = prod.hitRate !== null && rc.hitRate !== null && prod.hitRate >= rc.hitRate;
  const prodFdpOk = prod.fdp !== null && rc.fdp !== null && prod.fdp < rc.fdp;
  return {
    pass: prodHitOk && prodFdpOk,
    prodHitOk,
    prodFdpOk,
    product: prod,
    rugcheck: rc,
  };
}

function worstCaseForBars(resolvedRows, unresolvedRows) {
  const baseProd = summarizePopulation(
    resolvedRows,
    (r) => r.buyer_action,
    (r) => r.outcome,
  );
  let u0 = 0;
  let u1 = 0;
  for (const r of unresolvedRows) {
    if (r.buyer_action === 1) u1++;
    else u0++;
  }

  // Hit: worst assigns all u0 -> bad, u1 -> good
  const worstHitDen = baseProd.tp + baseProd.fn + u0;
  const worstHit = worstHitDen > 0 ? baseProd.tp / worstHitDen : null;
  const worstHitPass = worstHit !== null && worstHit >= 0.50;
  let hitMinFlips = null;
  if (!worstHitPass && baseProd.hitRate !== null && baseProd.hitRate >= 0.50) {
    hitMinFlips = baseProd.tp - baseProd.fn + 1;
  }

  // FDP: worst assigns all u1 -> good
  const worstFdpDen = baseProd.tp + baseProd.fp + u1;
  const worstFdp = worstFdpDen > 0 ? (baseProd.fp + u1) / worstFdpDen : null;
  const worstFdpPass = worstFdp !== null && worstFdp <= 0.40;
  let fdpMinFlips = null;
  if (!worstFdpPass && baseProd.fdp !== null && baseProd.fdp <= 0.40) {
    fdpMinFlips = Math.floor((2 * baseProd.tp - 3 * baseProd.fp) / 3) + 1;
  }

  // Cost bar: enumerate (k0 in 0..u0 bad, k1 in 0..u1 good) keeping N = resolved + u0 + u1
  let worstCostMargin = Infinity;
  let costMinFlips = null;
  for (let k0 = 0; k0 <= u0; k0++) {
    for (let k1 = 0; k1 <= u1; k1++) {
      const m = metricsFromCounts(
        baseProd.tp + (u1 - k1),
        baseProd.fp + k1,
        baseProd.fn + k0,
        baseProd.tn + (u0 - k0),
      );
      if (m.costMargin < worstCostMargin) worstCostMargin = m.costMargin;
      if (m.costMargin < 5) {
        const flips = k0 + k1;
        if (costMinFlips === null || flips < costMinFlips) costMinFlips = flips;
      }
    }
  }
  const worstCostPass = worstCostMargin >= 5;

  // Paired bar: vary pairedUnresolved outcomes simultaneously for product & RugCheck
  const pairedResolved = resolvedRows.filter((r) => r.rugcheck_action !== null);
  const pairedUnresolved = unresolvedRows.filter((r) => r.rugcheck_action !== null);
  const basePairedProd = summarizePopulation(
    pairedResolved,
    (r) => r.buyer_action,
    (r) => r.outcome,
  );
  const basePairedRc = summarizePopulation(
    pairedResolved,
    (r) => r.rugcheck_action,
    (r) => r.outcome,
  );

  let b00 = 0;
  let b01 = 0;
  let b10 = 0;
  let b11 = 0;
  for (const r of pairedUnresolved) {
    if (r.buyer_action === 1 && r.rugcheck_action === 1) b11++;
    else if (r.buyer_action === 1 && r.rugcheck_action === 0) b10++;
    else if (r.buyer_action === 0 && r.rugcheck_action === 1) b01++;
    else b00++;
  }

  let worstPairedPass = true;
  let worstPairedDetail = evaluatePairedFromCounts(basePairedProd, basePairedRc);
  let pairedMinFlips = null;
  // Most adversarial assignment sets (0,1)->bad (b01) and (1,0)->good (b10),
  // and scans symmetric buckets (0,0) bad count k00 & (1,1) bad count k11;
  // also checks boundary extremes of b01/b10 for small unresolved counts.
  const k01Opts = b01 === 0 ? [0] : [0, b01];
  const k10Opts = b10 === 0 ? [0] : [0, b10];
  for (const k01 of k01Opts) {
    for (const k10 of k10Opts) {
      for (let k00 = 0; k00 <= b00; k00++) {
        for (let k11 = 0; k11 <= b11; k11++) {
          const pMetrics = metricsFromCounts(
            basePairedProd.tp + k11 + (b10 - k10),
            basePairedProd.fp + (b11 - k11) + k10,
            basePairedProd.fn + k00 + k01,
            basePairedProd.tn + (b00 - k00) + (b01 - k01),
          );
          const rcMetrics = metricsFromCounts(
            basePairedRc.tp + k11 + k01,
            basePairedRc.fp + (b11 - k11) + (b01 - k01),
            basePairedRc.fn + k00 + (b10 - k10),
            basePairedRc.tn + (b00 - k00) + k10,
          );
          const ev = evaluatePairedFromCounts(pMetrics, rcMetrics);
          if (!ev.pass) {
            worstPairedPass = false;
            worstPairedDetail = ev;
          }
        }
      }
    }
  }
  if (!worstPairedPass) {
    // Smallest count of unresolved paired mints whose assignment causes paired comparison to fail
    outer: for (let target = 1; target <= pairedUnresolved.length; target++) {
      for (let f01 = 0; f01 <= Math.min(target, b01); f01++) {
        for (let f10 = 0; f10 <= Math.min(target - f01, b10); f10++) {
          for (let f00 = 0; f00 <= Math.min(target - f01 - f10, b00); f00++) {
            const f11 = target - f01 - f10 - f00;
            if (f11 > b11) continue;
            const pM = metricsFromCounts(
              basePairedProd.tp + f11,
              basePairedProd.fp + f10,
              basePairedProd.fn + f00 + f01,
              basePairedProd.tn,
            );
            const rM = metricsFromCounts(
              basePairedRc.tp + f11 + f01,
              basePairedRc.fp,
              basePairedRc.fn + f00,
              basePairedRc.tn + f10,
            );
            if (!evaluatePairedFromCounts(pM, rM).pass) {
              pairedMinFlips = target;
              break outer;
            }
          }
        }
      }
    }
    if (pairedMinFlips === null) pairedMinFlips = b01 + b10 + b00 + b11;
  }

  return {
    hit: { pass: worstHitPass, worstHitRate: worstHit, minLabelsToOverturn: hitMinFlips },
    fdp: { pass: worstFdpPass, worstFdp, minLabelsToOverturn: fdpMinFlips },
    cost: { pass: worstCostPass, worstMargin: worstCostMargin, minLabelsToOverturn: costMinFlips },
    paired: {
      pass: worstPairedPass,
      ...worstPairedDetail,
      minLabelsToOverturn: pairedMinFlips,
    },
    allPass: worstHitPass && worstFdpPass && worstCostPass && worstPairedPass,
  };
}

/**
 * Pure §13 study analysis implementation (Prompt 16 §3 & Prompt 16b Rulings 3–4).
 */
export function analyzeStudy({ enrollees = [], labels = [], controls = null, horizons = [] } = {}) {
  const labelByMint = new Map();
  for (const l of labels) {
    if (l?.mint) labelByMint.set(l.mint, l);
  }

  const joined = enrollees.map((e) => {
    const lbl = labelByMint.get(e.mint) ?? null;
    const outcome = lbl?.went_bad === "true" || lbl?.went_bad === "false" ? lbl.went_bad : "unknown";
    const vClass = e.verdict_class?.class ?? "scan-failed";
    const failureClass = e.verdict_class?.failureClass ?? null;
    const indeterminateReasons = Array.isArray(e.verdict_class?.reasons)
      ? e.verdict_class.reasons
      : Array.isArray(e.indeterminateReasons)
        ? e.indeterminateReasons
        : [];
    const rcAction =
      e.rugcheck?.action === 0 || e.rugcheck?.action === 1 ? e.rugcheck.action : null;
    return {
      mint: e.mint,
      window: e.window ?? null,
      buyer_action: e.buyer_action === 1 ? 1 : 0,
      verdict_class: vClass,
      failureClass,
      indeterminateReasons,
      outcome,
      label: lbl,
      rugcheck_action: rcAction,
      shadow: e.shadow ?? null,
    };
  });

  const resolved = joined.filter((r) => r.outcome === "true" || r.outcome === "false");
  const unresolved = joined.filter((r) => r.outcome === "unknown");
  const resolvedBad = resolved.filter((r) => r.outcome === "true").length;
  const populatedWindows = new Set(joined.map((r) => r.window).filter(Boolean)).size;

  // §12 Accounting: cross-counts verdict_class x action x outcome
  const crossCounts = {};
  const indeterminateByReason = {};
  const failuresByClass = {};
  let determinateCount = 0;
  let indeterminateCount = 0;
  let failedCount = 0;
  let flagsIssued = 0;
  let rugcheckAvailableCount = 0;

  for (const r of joined) {
    if (r.buyer_action === 1) flagsIssued++;
    if (r.rugcheck_action !== null) rugcheckAvailableCount++;
    if (r.verdict_class === "determinate") determinateCount++;
    else if (r.verdict_class === "indeterminate") {
      indeterminateCount++;
      for (const reason of r.indeterminateReasons) {
        indeterminateByReason[reason] = (indeterminateByReason[reason] ?? 0) + 1;
      }
    } else {
      failedCount++;
      const fc = r.failureClass ?? "unknown";
      failuresByClass[fc] = (failuresByClass[fc] ?? 0) + 1;
    }

    if (!crossCounts[r.verdict_class]) {
      crossCounts[r.verdict_class] = {
        action_1: { true: 0, false: 0, unknown: 0 },
        action_0: { true: 0, false: 0, unknown: 0 },
      };
    }
    const aKey = r.buyer_action === 1 ? "action_1" : "action_0";
    crossCounts[r.verdict_class][aKey][r.outcome]++;
  }

  const coverageShare = joined.length > 0 ? determinateCount / joined.length : 0;
  const labelResolutionRate = joined.length > 0 ? resolved.length / joined.length : 0;
  const rugcheckAvailabilityRate = joined.length > 0 ? rugcheckAvailableCount / joined.length : 0;

  const pairedResolved = resolved.filter((r) => r.rugcheck_action !== null);
  const pairedResolvedBad = pairedResolved.filter((r) => r.outcome === "true").length;

  const prodMetrics = summarizePopulation(resolved, (r) => r.buyer_action, (r) => r.outcome);
  const pairedProdMetrics = summarizePopulation(pairedResolved, (r) => r.buyer_action, (r) => r.outcome);
  const pairedRcMetrics = summarizePopulation(pairedResolved, (r) => r.rugcheck_action, (r) => r.outcome);
  const pairedComparison = evaluatePairedFromCounts(pairedProdMetrics, pairedRcMetrics);

  const sampleBar = {
    pass: joined.length >= 100 && populatedWindows >= 4 && resolvedBad >= 25,
    enrolled: joined.length,
    populatedWindows,
    resolvedBad,
  };
  const coverageBar = {
    pass: joined.length > 0 && coverageShare >= 0.80,
    determinateCount,
    enrolled: joined.length,
    coverageShare,
  };
  const comparatorSampleBar = {
    pass: pairedResolved.length >= 60 && pairedResolvedBad >= 15,
    pairedEnrolled: pairedResolved.length,
    pairedResolvedBad,
  };
  const resolvedBars = {
    hit: { pass: prodMetrics.hitRate !== null && prodMetrics.hitRate >= 0.50, hitRate: prodMetrics.hitRate },
    fdp: { pass: prodMetrics.fdp !== null && prodMetrics.fdp <= 0.40, fdp: prodMetrics.fdp, fpr: prodMetrics.fpr },
    cost: {
      pass: prodMetrics.costMargin !== null && prodMetrics.costMargin >= 5,
      margin: prodMetrics.costMargin,
      lossProd: prodMetrics.lossProd,
      baselineBestLoss: prodMetrics.baselineBestLoss,
    },
    paired: pairedComparison,
    allPass:
      prodMetrics.hitRate !== null &&
      prodMetrics.hitRate >= 0.50 &&
      prodMetrics.fdp !== null &&
      prodMetrics.fdp <= 0.40 &&
      prodMetrics.costMargin !== null &&
      prodMetrics.costMargin >= 5 &&
      pairedComparison.pass,
  };

  const worstCase = worstCaseForBars(resolved, unresolved);

  // Ruling 3 bar order:
  // Controls -> Sample -> Coverage -> Comparator sample -> Resolved bars -> Worst-case check
  let disposition;
  let dispositionReason;
  if (controls?.overall !== "pass") {
    disposition = "controls failed — no disposition";
    dispositionReason = "controls.overall is not 'pass'";
  } else if (!sampleBar.pass) {
    disposition = "inconclusive — insufficient sample";
    dispositionReason = `enrolled=${sampleBar.enrolled}, windows=${sampleBar.populatedWindows}, resolvedBad=${sampleBar.resolvedBad}`;
  } else if (!coverageBar.pass) {
    disposition = "inconclusive — scoring coverage";
    dispositionReason = `determinate=${determinateCount}/${joined.length} (${(coverageShare * 100).toFixed(1)}%)`;
  } else if (!comparatorSampleBar.pass) {
    disposition = "inconclusive — comparator sample";
    dispositionReason = `paired=${pairedResolved.length}, pairedBad=${pairedResolvedBad}`;
  } else if (!resolvedBars.allPass) {
    disposition = "did not meet the pre-registered acceptance bars";
    dispositionReason = "one or more resolved acceptance bars failed";
  } else if (!worstCase.allPass) {
    disposition = "inconclusive — unresolved outcomes";
    dispositionReason = "adverse assignment of unresolved outcomes reverses one or more bars";
  } else {
    disposition = "met the pre-registered acceptance bars";
    dispositionReason = "all sample, coverage, comparator, resolved, and worst-case bars passed";
  }

  // Secondary §6 Shadow comparator table (disposition-neutral)
  const shadowRows = resolved
    .filter((r) => r.shadow && typeof r.shadow.score === "number")
    .map((r) => ({
      ...r,
      shadow_action: buyerAction({ scanCompleted: true, band: r.shadow.band, gate: r.shadow.gate }),
    }));
  const shadowMetrics = summarizePopulation(shadowRows, (r) => r.shadow_action, (r) => r.outcome);

  // Secondary §6A / A.8 Horizon paired comparisons (1h vs 12h, 1h vs 24h)
  const joinedByMint = new Map(joined.map((r) => [r.mint, r]));
  const horizonTables = {};
  for (const hName of ["12h", "24h"]) {
    const hRows = horizons.filter((h) => h.horizon === hName);
    const pairs = [];
    for (const hRec of hRows) {
      const pRec = joinedByMint.get(hRec.mint);
      if (!pRec || (pRec.outcome !== "true" && pRec.outcome !== "false")) continue;
      pairs.push({
        mint: hRec.mint,
        outcome: pRec.outcome,
        primary_action: pRec.buyer_action,
        horizon_action: hRec.buyer_action === 1 ? 1 : 0,
      });
    }
    const actionChanged = pairs.filter((x) => x.primary_action !== x.horizon_action).length;
    horizonTables[hName] = {
      pairedResolvedCount: pairs.length,
      actionChangedCount: actionChanged,
      primaryAt1h: summarizePopulation(pairs, (x) => x.primary_action, (x) => x.outcome),
      atHorizon: summarizePopulation(pairs, (x) => x.horizon_action, (x) => x.outcome),
    };
  }

  return {
    study: "launchguard-pro-study-v2",
    disposition,
    dispositionReason,
    controlsStatus: controls?.overall ?? "missing",
    accounting: {
      enrolled: joined.length,
      resolved: resolved.length,
      unresolvedCount: unresolved.length,
      unresolvedMints: unresolved.map((r) => ({
        mint: r.mint,
        window: r.window,
        buyer_action: r.buyer_action,
        verdict_class: r.verdict_class,
        rugcheck_action: r.rugcheck_action,
      })),
      determinate: determinateCount,
      indeterminate: indeterminateCount,
      indeterminateByReason,
      failed: failedCount,
      failuresByClass,
      flagsIssued,
      crossCounts,
    },
    coverage: {
      determinateShare: coverageShare,
      indeterminateShare: joined.length > 0 ? indeterminateCount / joined.length : 0,
      failedShare: joined.length > 0 ? failedCount / joined.length : 0,
      labelResolutionRate,
      rugcheckAvailabilityRate,
    },
    bars: {
      sample: sampleBar,
      coverage: coverageBar,
      comparatorSample: comparatorSampleBar,
      resolved: resolvedBars,
      worstCase,
    },
    primaryMetrics: prodMetrics,
    shadow: {
      coveredResolved: shadowRows.length,
      metrics: shadowMetrics,
    },
    horizons: horizonTables,
  };
}

