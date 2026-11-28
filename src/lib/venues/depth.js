// depth.js — LaunchGuard Pro Step 4 (§10.5 step 4): liquidity depth math.
// Prep: LAUNCHGUARD_PRO_PREP.md §1(d), §10.2 Class 3, §10.4, §A.1, §A.3.
//
// Rules this module enforces:
//  - Constant-product venues: read BOTH vault balances. Quote USDC/USDT ->
//    USD depth = 2 x quote balance, labelled an estimate. Quote WSOL ->
//    2 x SOL balance x SOL/USD. Any other quote -> raw units, USD unknown.
//  - Price is a degradable input: Jupiter Price API v2 (lite host, keyless)
//    then Binance public SOLUSDT. If all fail, depth ships in SOL units
//    with USD `unknown` — NEVER an invented number.
//  - Concentrated venues (CLMM / Orca Whirlpool / Meteora DLMM): vault
//    balances are reported labelled exactly as NOT in-range depth; no USD
//    depth figure is produced from them.
//  - Meteora DBC (bonding curve): depth is the ACTUAL quote vault balance
//    (what a seller exits into), reported only for a non-migrated pool
//    whose pool-account curve reserves cross-check against the vault
//    balances (vault >= reserve on both sides; the excess is unclaimed
//    fees / surplus). The reserve fields are curve-internal accounting:
//    on migrated pools they stay frozen at migration-time values while
//    the vaults are drained, so a migrated or divergent pool reports NO
//    figure. Evidence: validation/solve-enhance/item5-dbc-depth.md.
//  - Effectively-zero usable depth is a Class 3 hard FLAG (facts + flag
//    only): no score points, no frozen-core input. This module never
//    touches risk.js.

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

export const STABLE_QUOTE_MINTS = new Set([USDC_MINT, USDT_MINT]);

// Venue kinds for depth purposes. Meteora DAMM v2 is a constant-product
// AMM (cp_amm). Meteora DBC is handled as a bonding curve by venues.js
// (its depth comes from curve reserves, not this module's pool math).
export const CONSTANT_PRODUCT_VENUES = new Set([
  'raydium-amm-v4',
  'raydium-cpmm',
  'pumpswap',
  'meteora-damm-v2',
]);
export const CONCENTRATED_VENUES = new Set([
  'raydium-clmm',
  'orca-whirlpool',
  'meteora-dlmm',
]);

export const CONCENTRATED_LABEL =
  'vault balances are NOT in-range depth for concentrated liquidity';

export function venueKind(venue) {
  if (CONSTANT_PRODUCT_VENUES.has(venue)) return 'constant-product';
  if (CONCENTRATED_VENUES.has(venue)) return 'concentrated';
  if (venue === 'meteora-dbc') return 'bonding-curve';
  return 'unknown';
}

/** UI amount from a raw BigInt amount and decimals (exact string math via Number on the quotient is avoided; ui is a JS number for display/math, raw stays authoritative). */
export function uiFromRaw(raw, decimals) {
  if (raw === null || raw === undefined || decimals === null || decimals === undefined) return null;
  const r = BigInt(raw);
  const d = Number(decimals);
  if (!Number.isInteger(d) || d < 0 || d > 255) return null;
  // Number conversion is for display-grade depth math only; the raw
  // BigInt is always carried alongside in the output structures.
  return Number(r) / 10 ** d;
}

// ---------------------------------------------------------------------------
// SOL/USD price fallback chain (§1(d))
// ---------------------------------------------------------------------------

export function parseJupiterSolPrice(body) {
  try {
    // Price API v2 shape: { data: { <id>: { price } } }
    const p2 = body?.data?.[WSOL_MINT]?.price;
    const n2 = typeof p2 === 'string' ? Number(p2) : p2;
    if (typeof n2 === 'number' && Number.isFinite(n2) && n2 > 0) return n2;
    // Price API v3 shape: { <id>: { usdPrice } } — v2 was retired by
    // Jupiter (lite host returns HTTP 404 for /price/v2 as of
    // 2026-11-28; verified live in Step 4, see the step record).
    const p3 = body?.[WSOL_MINT]?.usdPrice;
    const n3 = typeof p3 === 'string' ? Number(p3) : p3;
    return typeof n3 === 'number' && Number.isFinite(n3) && n3 > 0 ? n3 : null;
  } catch {
    return null;
  }
}

export function parseBinanceSolPrice(body) {
  try {
    const n = typeof body?.price === 'string' ? Number(body.price) : body?.price;
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * Resolve SOL/USD. Tries Jupiter Price API v2 on the lite host (keyless),
 * then Binance public SOLUSDT. Returns { priceUsd, source } or null when
 * every source fails — callers must then ship SOL-unit depth with USD
 * unknown, never an invented number.
 */
export async function fetchSolPriceUsd(fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') return null;
  const attempts = [
    {
      source: 'jupiter-price-v2-lite',
      url: `https://lite-api.jup.ag/price/v2?ids=${WSOL_MINT}`,
      parse: parseJupiterSolPrice,
    },
    {
      // Same Jupiter lite host, current API version. v2 is attempted
      // first per §1(d); it 404s today (retired), so v3 is what
      // actually serves the Jupiter step of the chain. Recorded as a
      // spec-drift finding in validation/step4-venues-depth.md.
      source: 'jupiter-price-v3-lite',
      url: `https://lite-api.jup.ag/price/v3?ids=${WSOL_MINT}`,
      parse: parseJupiterSolPrice,
    },
    {
      source: 'binance-public-solusdt',
      url: 'https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT',
      parse: parseBinanceSolPrice,
    },
  ];
  for (const a of attempts) {
    try {
      const res = await fetchImpl(a.url);
      if (!res || !res.ok) continue;
      const price = a.parse(await res.json());
      if (price !== null) return { priceUsd: price, source: a.source };
    } catch {
      // degradable input: try the next source
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Depth computation (pure)
// ---------------------------------------------------------------------------

/**
 * @param {object} input
 * @param {string} input.venue
 * @param {string} input.mintA / input.mintB — the pool's two mints (A/B in decoded order)
 * @param {{raw: bigint, decimals: number} } input.balanceA / input.balanceB — vault balances
 * @param {number|null} input.solPriceUsd
 * @param {string|null} input.solPriceSource
 */
export function computeDepth(input) {
  const { venue, mintA, mintB, balanceA, balanceB } = input;
  const kind = venueKind(venue);
  const solPriceUsd = input.solPriceUsd ?? null;
  const solPriceSource = input.solPriceSource ?? null;

  const uiA = balanceA ? uiFromRaw(balanceA.raw, balanceA.decimals) : null;
  const uiB = balanceB ? uiFromRaw(balanceB.raw, balanceB.decimals) : null;
  const twoSided =
    balanceA !== null && balanceB !== null && balanceA.raw > 0n && balanceB.raw > 0n;

  const base = {
    venue,
    kind,
    mintA,
    mintB,
    balanceA: balanceA ? { raw: balanceA.raw.toString(), decimals: balanceA.decimals, ui: uiA } : null,
    balanceB: balanceB ? { raw: balanceB.raw.toString(), decimals: balanceB.decimals, ui: uiB } : null,
    twoSided,
    solPriceUsd,
    solPriceSource,
  };

  if (kind === 'concentrated') {
    return {
      ...base,
      quoteMint: null,
      quoteSide: null,
      depthUsd: null,
      depthSol: null,
      usdStatus: 'unknown',
      estimate: false,
      label: CONCENTRATED_LABEL,
      zeroDepth: false, // in-range depth is unknown for concentrated venues; never flag from vault balances
    };
  }

  if (kind === 'bonding-curve') {
    // Meteora DBC. The pool account's baseReserve/quoteReserve are the
    // curve's internal accounting (PoolState in the official IDL,
    // MeteoraAg/dynamic-bonding-curve): swaps move them by the actual
    // in/out amounts, fee claims and surplus withdrawals move VAULT
    // tokens without moving them, and at migration they freeze while
    // the vaults drain into the migrated pool. Live cross-checks
    // (validation/solve-enhance/item5-dbc-depth.md): on non-migrated
    // pools the base vault balance equals baseReserve exactly and the
    // quote vault holds quoteReserve plus unclaimed fees; on migrated
    // pools the reserves overstate the vaults by ~the whole reserve.
    // So the only honest figure is the ACTUAL quote vault balance of a
    // non-migrated pool whose reserves cross-check (vault >= reserve
    // on both sides). No 2x convention: a bonding curve's exit depth
    // is its quote side alone (same treatment as pump curves).
    const dbc = input.dbcReserves ?? null;
    const dbcBase = {
      isMigrated: dbc?.isMigrated ?? null,
      baseReserve: dbc?.baseReserve != null ? dbc.baseReserve.toString() : null,
      quoteReserve: dbc?.quoteReserve != null ? dbc.quoteReserve.toString() : null,
    };
    const noFigure = (depthStatus, label) => ({
      ...base,
      quoteMint: null,
      quoteSide: null,
      depthUsd: null,
      depthSol: null,
      usdStatus: 'unknown',
      estimate: false,
      label,
      zeroDepth: false,
      depthVerified: false,
      depthStatus,
      dbc: dbcBase,
    });
    if (!dbc || dbc.isMigrated === null || dbc.isMigrated === undefined) {
      // Caller supplied no reserve/migration evidence (older callers):
      // exactly the pre-Item-5 behaviour — no figure is claimed.
      return noFigure('no-reserve-evidence', 'depth not computed for this venue kind');
    }
    if (dbc.isMigrated) {
      // Reserves are frozen migration-time accounting; the liquidity
      // lives in the migrated pool now. Label kept identical to the
      // historical no-figure label; the reason rides in depthStatus.
      return noFigure('migrated', 'depth not computed for this venue kind');
    }
    if (
      balanceA === null || balanceB === null ||
      dbc.baseReserve == null || dbc.quoteReserve == null ||
      balanceA.raw < dbc.baseReserve || balanceB.raw < dbc.quoteReserve
    ) {
      return noFigure(
        'reserve-vault-divergence',
        'bonding-curve reserves diverge from the actual vault balances: no depth figure reported',
      );
    }
    // Verified: identify the quote side (the side that is not the
    // curve's base token is named by the caller via mintA/mintB order:
    // DBC decodes A = base mint, B = quote mint from the PoolConfig).
    let quoteSide = null;
    if (STABLE_QUOTE_MINTS.has(mintB) || mintB === WSOL_MINT) quoteSide = 'B';
    else if (STABLE_QUOTE_MINTS.has(mintA) || mintA === WSOL_MINT) quoteSide = 'A';
    const quoteMint = quoteSide === 'A' ? mintA : quoteSide === 'B' ? mintB : null;
    const quoteUi = quoteSide === 'A' ? uiA : quoteSide === 'B' ? uiB : null;
    const label =
      'bonding-curve exit depth: actual quote vault balance (what a seller exits into); curve reserves cross-checked against the vault balances';
    if (!quoteSide) {
      return {
        ...base, quoteMint: null, quoteSide: null, depthUsd: null, depthSol: null,
        usdStatus: 'unknown', estimate: false,
        label: 'quote side is neither a USD stablecoin nor wrapped SOL: depth reported in raw units, USD unknown',
        zeroDepth: !twoSided, depthVerified: true, depthStatus: 'verified', dbc: dbcBase,
      };
    }
    if (STABLE_QUOTE_MINTS.has(quoteMint)) {
      return {
        ...base, quoteMint, quoteSide,
        depthUsd: quoteUi, depthSol: null,
        usdStatus: 'actual', estimate: false, label,
        zeroDepth: !twoSided, depthVerified: true, depthStatus: 'verified', dbc: dbcBase,
      };
    }
    // WSOL-quoted.
    return {
      ...base, quoteMint, quoteSide,
      depthUsd: solPriceUsd === null || quoteUi === null ? null : quoteUi * solPriceUsd,
      depthSol: quoteUi,
      usdStatus: solPriceUsd === null ? 'unknown' : 'actual',
      estimate: false,
      label: solPriceUsd === null
        ? 'SOL price unavailable from every source: depth reported in SOL units, USD unknown'
        : label,
      zeroDepth: !twoSided, depthVerified: true, depthStatus: 'verified', dbc: dbcBase,
    };
  }

  if (kind !== 'constant-product') {
    return {
      ...base,
      quoteMint: null,
      quoteSide: null,
      depthUsd: null,
      depthSol: null,
      usdStatus: 'unknown',
      estimate: false,
      label: 'depth not computed for this venue kind',
      zeroDepth: false,
    };
  }

  // Constant product: identify the quote side.
  let quoteSide = null;
  if (STABLE_QUOTE_MINTS.has(mintB) || mintB === WSOL_MINT) quoteSide = 'B';
  else if (STABLE_QUOTE_MINTS.has(mintA) || mintA === WSOL_MINT) quoteSide = 'A';
  const quoteMint = quoteSide === 'A' ? mintA : quoteSide === 'B' ? mintB : null;
  const quoteBalance = quoteSide === 'A' ? balanceA : quoteSide === 'B' ? balanceB : null;
  const quoteUi = quoteSide === 'A' ? uiA : quoteSide === 'B' ? uiB : null;

  const zeroDepth = !twoSided; // no two-sided balance => no usable exit depth

  if (!quoteSide) {
    return {
      ...base,
      quoteMint: null,
      quoteSide: null,
      depthUsd: null,
      depthSol: null,
      usdStatus: 'unknown',
      estimate: false,
      label: 'quote side is neither a USD stablecoin nor wrapped SOL: depth reported in raw units, USD unknown',
      zeroDepth,
    };
  }

  if (STABLE_QUOTE_MINTS.has(quoteMint)) {
    return {
      ...base,
      quoteMint,
      quoteSide,
      depthUsd: quoteUi === null ? null : 2 * quoteUi,
      depthSol: null,
      usdStatus: 'estimated',
      estimate: true,
      label: 'estimate: 2 x quote balance (balanced-pool estimate)',
      zeroDepth,
    };
  }

  // WSOL-quoted.
  if (solPriceUsd === null) {
    return {
      ...base,
      quoteMint,
      quoteSide,
      depthUsd: null,
      depthSol: quoteUi === null ? null : 2 * quoteUi,
      usdStatus: 'unknown',
      estimate: false,
      label: 'SOL price unavailable from every source: depth reported in SOL units, USD unknown',
      zeroDepth,
    };
  }
  return {
    ...base,
    quoteMint,
    quoteSide,
    depthUsd: quoteUi === null ? null : 2 * quoteUi * solPriceUsd,
    depthSol: quoteUi === null ? null : 2 * quoteUi,
    usdStatus: 'estimated',
    estimate: true,
    label: 'estimate: 2 x SOL balance x SOL/USD',
    zeroDepth,
  };
}

/**
 * §10.2 Class 3 extreme: effectively-zero usable depth is a hard FLAG.
 * Facts + flag only — points is always 0 and this flag is a Pro-layer
 * structure; it is never fed into the frozen scoring core.
 */
export function zeroDepthFlag(depth, evidence = {}) {
  const eligible = depth && (depth.kind === 'constant-product' || (depth.kind === 'bonding-curve' && depth.depthVerified === true));
  if (!eligible || !depth.zeroDepth) return null;
  return {
    key: 'zero-depth',
    severity: 'hard',
    class: 'class-3',
    points: 0,
    venue: depth.venue,
    reason:
      'usable depth is effectively zero: the pool does not hold two-sided balances, so there is no quote-side depth to exit into',
    evidence: {
      balanceA: depth.balanceA,
      balanceB: depth.balanceB,
      twoSided: depth.twoSided,
      ...evidence,
    },
  };
}
