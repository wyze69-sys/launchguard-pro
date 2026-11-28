// LaunchGuard Pro prospective cohort — pure helpers (Step 0c).
// No network, no frozen-core imports: everything here is unit-testable.

export const WINDOW_MIN_MINUTES = 45;
export const WINDOW_MAX_MINUTES = 75;
export const TARGET_AGE_MINUTES = 60;
export const FROZEN_RISK_SHA256 =
  "c0bcc52e91b5e6553b9da6af77c27ed179dc86c04c295c39e9f48e202552b647";

export function ageMinutes(createdTimestampMs, nowMs) {
  return (nowMs - createdTimestampMs) / 60000;
}

export function inWindow(ageMin) {
  return ageMin >= WINDOW_MIN_MINUTES && ageMin <= WINDOW_MAX_MINUTES;
}

/**
 * Pick the DexScreener reference values for a mint from the raw
 * GET https://api.dexscreener.com/tokens/v1/solana/<mint> response.
 * Returns { priceUsd, liquidityUsd, pairAddress, dexId } from the
 * highest-liquidity pair, or nulls when nothing readable exists.
 * "Readable" = a finite price > 0 on some pair. Liquidity is recorded
 * when present but is NOT required: verified live 2026-11-27, pump.fun
 * bonding-curve pairs on DexScreener carry priceUsd but no `liquidity`
 * object at all until graduation — requiring liquidity would exclude
 * the entire ungraduated population, which is exactly the population
 * being sampled. A pair with no priceUsd at all (dead, zero trades)
 * is not readable. liquidityUsd is null when the pair quotes none.
 */
export function parseDexScreenerRef(raw) {
  // API shape (verified live 2026-11-27): tokens/v1 returns a top-level
  // ARRAY of pairs; the older token-pairs endpoint returns { pairs: [...] }.
  // Accept both.
  const pairs = Array.isArray(raw) ? raw : Array.isArray(raw?.pairs) ? raw.pairs : [];
  let best = null;
  for (const p of pairs) {
    const price = Number(p?.priceUsd);
    if (!Number.isFinite(price) || price <= 0) continue;
    const liqRaw = Number(p?.liquidity?.usd);
    const liq = Number.isFinite(liqRaw) ? liqRaw : null;
    if (!best || (liq ?? -1) > (best.liquidityUsd ?? -1)) {
      best = {
        priceUsd: price,
        liquidityUsd: liq,
        pairAddress: typeof p?.pairAddress === "string" ? p.pairAddress : null,
        dexId: typeof p?.dexId === "string" ? p.dexId : null,
      };
    }
  }
  if (best) return { ...best, readable: true };
  return { priceUsd: null, liquidityUsd: null, pairAddress: null, dexId: null, readable: false };
}

/**
 * Scoring-time market cap (USD) from the SAME DexScreener response the
 * runner already fetched — no new external call. Uses the identical
 * pair selection as parseDexScreenerRef (highest-liquidity pair with a
 * finite price > 0), then reads that pair's own `marketCap`, falling
 * back to its `fdv`. Returns null when no readable pair exists or the
 * chosen pair carries neither field as a finite number > 0 (a zero or
 * malformed value is degenerate and treated as unavailable, never
 * fabricated). parseDexScreenerRef's return shape is deliberately NOT
 * extended: it is consumed by run-cohort.mjs, label.mjs and
 * amend-dexrefs.mjs and asserted in test.mjs.
 */
export function parseDexScreenerMarketCap(raw) {
  const pairs = Array.isArray(raw) ? raw : Array.isArray(raw?.pairs) ? raw.pairs : [];
  let best = null;
  for (const p of pairs) {
    const price = Number(p?.priceUsd);
    if (!Number.isFinite(price) || price <= 0) continue;
    const liqRaw = Number(p?.liquidity?.usd);
    const liq = Number.isFinite(liqRaw) ? liqRaw : null;
    if (!best || (liq ?? -1) > (best._liq ?? -1)) best = { _liq: liq, pair: p };
  }
  if (!best) return null;
  for (const field of ["marketCap", "fdv"]) {
    const v = Number(best.pair?.[field]);
    if (Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

export const AGED_OUT_WHILE_QUEUED_REASON = "aged-out-of-window-while-queued (not scored)";
export const DISCOVER_AGE_HORIZON_MINUTES = WINDOW_MAX_MINUTES + 15;

/**
 * Age-out sweep (L5-2): every queued entry past the scoring window is
 * reclassified excluded with its reason, so run accounting is complete
 * ("nothing is silently dropped"). Pure over the entries map: mutates
 * the entries it reclassifies and returns how many were swept. It has
 * no dependency on the scoring TARGET, so callers can — and must — run
 * it on every pass, including the pass where TARGET is already met.
 */
export function sweepAgedOutQueued(entries, nowMs) {
  let swept = 0;
  for (const e of Object.values(entries ?? {})) {
    if (e?.status === "queued" && ageMinutes(e.created_timestamp, nowMs) > WINDOW_MAX_MINUTES) {
      e.status = "excluded";
      e.skip_reason = AGED_OUT_WHILE_QUEUED_REASON;
      swept++;
    }
  }
  return swept;
}

/**
 * Register one discovered coin in state (L5-3): coins first seen already
 * past the window become excluded/aged-out-before-first-observation —
 * this is the exclusion path that must stay exercisable — and younger
 * coins queue. `seenThisPass` deduplicates within one discover pass.
 * Returns "queued" | "excluded" | "existing" | "duplicate" | "invalid".
 */
export function registerDiscoveredCoin(state, coin, nowMs, seenThisPass) {
  if (!coin?.mint || typeof coin.created_timestamp !== "number") return "invalid";
  if (seenThisPass) {
    if (seenThisPass.has(coin.mint)) return "duplicate";
    seenThisPass.add(coin.mint);
  }
  if (state.entries[coin.mint]) return "existing";
  const age = ageMinutes(coin.created_timestamp, nowMs);
  const base = {
    mint: coin.mint,
    created_timestamp: coin.created_timestamp,
    sampled_at: new Date(nowMs).toISOString(),
    pump_first_observation: {
      market_cap_usd: coin.market_cap_usd ?? null,
      market_cap: coin.market_cap ?? null,
      ath_market_cap: coin.ath_market_cap ?? null,
      pool_address: coin.pool_address ?? null,
      complete: coin.complete ?? null,
    },
  };
  if (age > WINDOW_MAX_MINUTES) {
    state.entries[coin.mint] = { ...base, status: "excluded", skip_reason: `aged-out-before-first-observation (age ${age.toFixed(1)} min at sampling)` };
    return "excluded";
  }
  state.entries[coin.mint] = { ...base, status: "queued", skip_reason: null };
  return "queued";
}

/**
 * Name WHY discovery stopped (L5-3). Returns a stop-reason string, or
 * null when discovery should continue to the next page. An empty page
 * is distinguished by whether the age horizon (window max + 15 min
 * grace) had been reached from the pages seen so far, so an API that
 * stops serving history early is visible instead of silent.
 */
export function discoverStopReason({ fetchError = null, pageLength = null, pageOldestAgeMin = 0, oldestAgeSeenMin = 0, offset = 0, maxOffset = 0 } = {}) {
  if (fetchError) return "page-fetch-failed";
  if (pageLength === 0) {
    return oldestAgeSeenMin > DISCOVER_AGE_HORIZON_MINUTES
      ? "empty-page-after-age-horizon"
      : "empty-page-before-age-horizon";
  }
  if (pageOldestAgeMin > DISCOVER_AGE_HORIZON_MINUTES) return "age-horizon-reached";
  if (offset > maxOffset) return "max-offset-reached";
  return null;
}

/** Extract RugCheck score_normalised from a raw summary response, or null. */
export function parseRugCheck(raw) {
  const v = raw?.score_normalised;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * §V.2 already-collapsed audit inputs, captured at scoring time.
 * firstObservation is the pump.fun snapshot taken when the mint was
 * first sampled (market_cap_usd). A token whose scoring-time DexScreener
 * liquidity is unreadable, or whose market cap has fallen >=90% versus
 * first observation, is flagged as an audit candidate; the day-7 report
 * makes the final call — this helper only records the inputs honestly.
 *
 * Window-2 extension (L5-4 fix): `extra` carries the RAW INPUTS the
 * §V.2 measure needs, captured from data the runner already fetched —
 * inputs only: NO computed drop %, NO verdict, NO threshold logic.
 *   extra.scoringMarketCapUsd — parseDexScreenerMarketCap(dex raw):
 *     the scoring-time pair's own marketCap (fallback fdv), USD.
 *   extra.supplyUi — facts.supplyUi from the frozen-core facts fetch.
 *     May be a number OR an exact decimal string (supplyUiFromRaw
 *     returns a string when a double cannot represent the supply
 *     exactly); a numeric string is preserved verbatim, never rounded.
 * Every pre-existing field keeps identical semantics (in particular
 * scoring_liquidity_readable is the pair/price readability flag from
 * parseDexScreenerRef, NOT a liquidity-value check). New fields are
 * null when a value is genuinely unavailable. Window-1 records were
 * frozen with the old 3-field shape and keep it forever (append-only).
 */
export function collapsedAudit(firstObservation, dexRef, extra = {}) {
  const firstMc = Number(firstObservation?.market_cap_usd);
  const scoringMc = Number(extra?.scoringMarketCapUsd);
  // NB: dexRef price/liquidity are null (not absent) when unreadable,
  // and Number(null) === 0 — guard null/undefined BEFORE converting.
  const price = dexRef?.priceUsd === null || dexRef?.priceUsd === undefined ? NaN : Number(dexRef.priceUsd);
  const liq = dexRef?.liquidityUsd === null || dexRef?.liquidityUsd === undefined ? NaN : Number(dexRef.liquidityUsd);
  const supplyRaw = extra?.supplyUi;
  const supply =
    typeof supplyRaw === "number" && Number.isFinite(supplyRaw) ? supplyRaw
    : typeof supplyRaw === "string" && supplyRaw.trim() !== "" && Number.isFinite(Number(supplyRaw)) ? supplyRaw
    : null;
  const out = {
    first_observation_market_cap_usd: Number.isFinite(firstMc) ? firstMc : null,
    scoring_liquidity_readable: Boolean(dexRef?.readable),
    market_cap_drop_pct_vs_first_observation: null,
    scoring_market_cap_usd: Number.isFinite(scoringMc) && scoringMc > 0 ? scoringMc : null,
    scoring_price_usd: Number.isFinite(price) ? price : null,
    scoring_liquidity_usd: Number.isFinite(liq) ? liq : null,
    scoring_liquidity_value_readable: Number.isFinite(liq),
    supply_ui_at_scoring: supply,
  };
  return out;
}

/** Default CUMULATIVE cohort target (total lines frozen in scores.jsonl). */
export const DEFAULT_TARGET = 40;

/**
 * Parse the optional cumulative-target override for run-cohort.mjs.
 * Absent (undefined / null / empty string) -> DEFAULT_TARGET, exactly
 * the historical behaviour. A provided value must be a positive
 * integer; anything else is REJECTED (throws) rather than silently
 * defaulted — a mistyped freeze target must fail loud, never quietly
 * freeze the wrong number of records.
 */
export function parseTargetTotal(raw) {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_TARGET;
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`invalid target total: ${JSON.stringify(raw)} (must be a positive integer, e.g. 80)`);
  }
  return n;
}
