// venues.js — LaunchGuard Pro Step 4 (§10.5 step 4): per-venue pool
// discovery + decode for the Pro scan path, pump.fun bonding curves with
// Mayhem handling, and the §A.1 three-finding structure.
//
// Prep: LAUNCHGUARD_PRO_PREP.md §1(c), §1(d), §10.4, §10.2 Class 3,
// §A.1, §A.3. Venue layouts/decoders are Step 1's, VERIFIED live and
// imported from layouts.js — not re-derived here.
//
// §A.1 BINDS: pool-held supply, usable liquidity, and withdrawal control
// are THREE SEPARATE findings, each its own line in the output — never
// merged into one exclusion decision. A verified pool vault is excluded
// from the concentration numerator ONLY with verified two-sided quote
// depth; otherwise the pool-held share is reported as its own fact line
// ("pool-held supply, single-sided possible") and stays in the
// numerator. Program ownership alone is never sufficient. This layer is
// additive: it does NOT alter the facts feeding scoreMint in the
// existing gate path, and it never touches the frozen core.
//
// §A.3: every evidence-bearing call's context slot is recorded; the
// scan result carries the [minSlot, maxSlot] span.

import { VENUES, decodePool, poolMentionsMint, deriveBondingCurveAddress, decodePumpBondingCurve } from '../chain/layouts.js';
import { pubkeyAt } from '../chain/pda.js';
import { createFetchTransport } from '../chain/batchfetch.js';
import { getRpcEndpoint } from '../config.js';
import { computeDepth, zeroDepthFlag, fetchSolPriceUsd, WSOL_MINT, USDC_MINT, venueKind } from './depth.js';

export { WSOL_MINT, USDC_MINT };

// PumpSwap `is_mayhem_mode`: bool at byte offset 243 of the Pool account.
// Verified in Step 4 (see validation/step4-venues-depth.md):
//  - Official IDL (pump-fun/pump-public-docs, idl/pump_amm.json, account
//    Pool): field order pool_bump@8, index@9, creator@11, base_mint@43,
//    quote_mint@75, lp_mint@107, pool_base_token_account@139,
//    pool_quote_token_account@171, lp_supply@203, coin_creator@211,
//    is_mayhem_mode@243 (bool), is_cashback_coin@244.
//  - Live: a getProgramAccountsV2 memcmp at offset 243 for byte 0x01
//    returned 301-byte PumpSwap pools that decode validly under the
//    Step-1 layout; the Step-1 recorded PumpSwap pool (a normal
//    graduated pool) has byte 243 = 0 (negative control).
export const PUMPSWAP_IS_MAYHEM_MODE_OFFSET = 243;
export const CONCENTRATION_EXCLUSION_MIN_DEPTH_USD = 10_000;

export function decodePumpSwapIsMayhemMode(accountDataBase64) {
  if (typeof accountDataBase64 !== 'string') return null;
  const buf = Buffer.from(accountDataBase64, 'base64');
  const layout = VENUES['pumpswap'];
  if (buf.length !== layout.accountSize) return null;
  if (buf.subarray(0, 8).toString('hex') !== layout.discriminator) return null;
  return buf[PUMPSWAP_IS_MAYHEM_MODE_OFFSET] !== 0;
}

// ---------------------------------------------------------------------------
// RPC helpers (transport = batchfetch's { call(method, params) })
// ---------------------------------------------------------------------------

function slotOf(result) {
  const s = result?.context?.slot;
  return typeof s === 'number' && Number.isInteger(s) && s >= 0 ? s : null;
}

async function getAccountBase64(transport, address) {
  const result = await transport.call('getAccountInfo', [address, { encoding: 'base64' }]);
  return { result, slot: slotOf(result), data: result?.value?.data?.[0] ?? null, owner: result?.value?.owner ?? null };
}

async function getVaultParsed(transport, address) {
  const result = await transport.call('getAccountInfo', [address, { encoding: 'jsonParsed' }]);
  const info = result?.value?.data?.parsed?.info ?? null;
  let raw = null;
  let decimals = null;
  let ui = null;
  if (info && typeof info.tokenAmount?.amount === 'string' && /^\d+$/.test(info.tokenAmount.amount)) {
    raw = BigInt(info.tokenAmount.amount);
    decimals = info.tokenAmount.decimals ?? null;
    ui = typeof info.tokenAmount.uiAmount === 'number' ? info.tokenAmount.uiAmount : null;
  }
  return {
    result,
    slot: slotOf(result),
    vault: {
      address,
      mint: info?.mint ?? null,
      owner: info?.owner ?? null,
      raw,
      decimals,
      ui,
    },
  };
}

function slotSpan(calls) {
  const slots = calls.map((c) => c.slot).filter((s) => s !== null);
  if (!slots.length) return { minSlot: null, maxSlot: null, slotSpan: null };
  const minSlot = Math.min(...slots);
  const maxSlot = Math.max(...slots);
  return { minSlot, maxSlot, slotSpan: maxSlot - minSlot };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Pool assessment: decode one known pool account + read both vaults +
// depth + the §A.1 three findings.
// ---------------------------------------------------------------------------

export async function assessPool({ transport, venue, poolAddress, mint, solPriceUsd = null, solPriceSource = null, supplyRaw = null }) {
  const calls = [];
  const poolAcc = await getAccountBase64(transport, poolAddress);
  calls.push({ method: 'getAccountInfo', address: poolAddress, slot: poolAcc.slot });
  if (!poolAcc.data) return { venue, poolAddress, status: 'pool-account-not-found', calls, ...slotSpan(calls) };

  let configData = null;
  let decoded = decodePool(venue, poolAcc.data, null);
  if (venue === 'meteora-dbc' && !decoded) {
    // DBC needs its PoolConfig account for the quote mint (Step 1).
    // Decode preliminarily by fetching the config address from the raw
    // account bytes (config @72) via a lenient first pass: decodePool
    // fails closed without config, so read the config pubkey directly.
    const cfgAddr = pubkeyAt(Buffer.from(poolAcc.data, 'base64'), VENUES['meteora-dbc'].fields.config);
    if (cfgAddr) {
      const cfgAcc = await getAccountBase64(transport, cfgAddr);
      calls.push({ method: 'getAccountInfo', address: cfgAddr, slot: cfgAcc.slot });
      configData = cfgAcc.data;
      decoded = decodePool(venue, poolAcc.data, configData);
    }
  }
  if (!decoded) return { venue, poolAddress, status: 'decode-failed', calls, ...slotSpan(calls) };
  if (!poolMentionsMint(decoded, mint)) {
    return { venue, poolAddress, status: 'mint-not-in-pool', decoded, calls, ...slotSpan(calls) };
  }

  if (venue === 'pumpswap') {
    decoded.isMayhemMode = decodePumpSwapIsMayhemMode(poolAcc.data);
  }

  const layout = VENUES[venue];
  const [fieldA, fieldB] = layout.mintFields;
  const [vaultFieldA, vaultFieldB] = layout.vaultFields;
  const mintA = decoded[fieldA];
  const mintB = venue === 'meteora-dbc' ? decoded.quoteMint : decoded[fieldB];

  const vaultARes = await getVaultParsed(transport, decoded[vaultFieldA]);
  calls.push({ method: 'getAccountInfo', address: decoded[vaultFieldA], slot: vaultARes.slot });
  const vaultBRes = await getVaultParsed(transport, decoded[vaultFieldB]);
  calls.push({ method: 'getAccountInfo', address: decoded[vaultFieldB], slot: vaultBRes.slot });
  const vaultA = vaultARes.vault;
  const vaultB = vaultBRes.vault;

  // Vault verification (exact-vault rule): the account at the address the
  // decoded pool names must be a token account FOR the mint the pool
  // names on that side. Anything else is not a verified pool vault.
  const vaultAVerified = vaultA.mint === mintA && vaultA.raw !== null;
  const vaultBVerified = vaultB.mint === mintB && vaultB.raw !== null;

  const depth = computeDepth({
    venue,
    mintA,
    mintB,
    balanceA: vaultAVerified ? { raw: vaultA.raw, decimals: vaultA.decimals } : null,
    balanceB: vaultBVerified ? { raw: vaultB.raw, decimals: vaultB.decimals } : null,
    solPriceUsd,
    solPriceSource,
    // Meteora DBC only: the pool account's curve reserves + migration
    // flag, for the reserve-vs-vault cross-check in depth.js (Item 5).
    dbcReserves:
      venue === 'meteora-dbc'
        ? { baseReserve: decoded.baseReserve, quoteReserve: decoded.quoteReserve, isMigrated: decoded.isMigrated }
        : null,
  });

  // ---- §A.1 finding 1: pool-held supply (its own line) ----
  const scannedSide = mintA === mint ? 'A' : 'B';
  const scannedVault = scannedSide === 'A' ? vaultA : vaultB;
  const scannedVaultVerified = scannedSide === 'A' ? vaultAVerified : vaultBVerified;
  let sharePct = null;
  if (supplyRaw !== null && supplyRaw > 0n && scannedVault.raw !== null) {
    sharePct = Number((scannedVault.raw * 10000n) / supplyRaw) / 100;
  }
  // §A.1 exclusion requires a VERIFIED two-sided quote depth figure.
  // Constant-product depth (§1(d)) produces one; concentrated venues
  // report vault balances labelled NOT in-range depth with depthUsd null,
  // so no two-sided quote-depth verification exists for them and
  // exclusion must not fire. (Item 5: verified non-migrated DBC depth
  // also qualifies — see the twoSidedQuoteDepth expression below.)
  // For constant-product pools, two-sidedness is a property of the two
  // verified vault balances, not of price convertibility: a WSOL-quoted
  // pool whose depth is verified in SOL units (§1(d) price-failure mode,
  // depthUsd null) is still two-sided quote depth.
  // Item 5 change (stated plainly): a NON-MIGRATED Meteora DBC pool whose
  // curve reserves cross-check against its verified vault balances now
  // DOES have a verified two-sided quote depth (depth.js kind
  // 'bonding-curve', depthVerified true), so the §A.1 exclusion may fire
  // for it. Migrated or reserve-divergent DBC pools still have no depth
  // verification and never exclude. Concentrated venues are unchanged.
  const twoSidedQuoteDepth =
    (depth.kind === 'constant-product' || (depth.kind === 'bonding-curve' && depth.depthVerified === true)) &&
    depth.twoSided &&
    depth.quoteSide !== null &&
    ((depth.depthUsd !== null && depth.depthUsd > 0) || (depth.depthSol !== null && depth.depthSol > 0));
  const hasUsdDepth = typeof depth.depthUsd === 'number' && Number.isFinite(depth.depthUsd);
  const meetsDepthThreshold = hasUsdDepth && depth.depthUsd >= CONCENTRATION_EXCLUSION_MIN_DEPTH_USD;
  const excludedFromConcentrationNumerator = Boolean(scannedVaultVerified && twoSidedQuoteDepth && meetsDepthThreshold);
  const minDepthLabel = `$${CONCENTRATION_EXCLUSION_MIN_DEPTH_USD.toLocaleString('en-US')}`;
  const formatUsd = (n) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const poolHeldSupply = {
    line: excludedFromConcentrationNumerator
      ? 'pool-held supply'
      : scannedVaultVerified && twoSidedQuoteDepth && hasUsdDepth
        ? `pool-held supply, exclusion withheld (verified quote depth ${formatUsd(depth.depthUsd)} is below ${minDepthLabel} minimum)`
        : scannedVaultVerified && twoSidedQuoteDepth && !hasUsdDepth
          ? `pool-held supply, exclusion withheld (USD quote depth unknown; cannot verify ${minDepthLabel} minimum)`
          : 'pool-held supply, single-sided possible',
    vaultAddress: scannedVault.address,
    vaultVerified: scannedVaultVerified,
    rawAmount: scannedVault.raw !== null ? scannedVault.raw.toString() : null,
    sharePct,
    quoteDepthUsd: depth.depthUsd,
    excludedFromConcentrationNumerator,
    exclusionBasis: excludedFromConcentrationNumerator
      ? `verified pool vault AND verified two-sided quote depth of ${formatUsd(depth.depthUsd)} (>= ${minDepthLabel} minimum threshold, §A.1)`
      : scannedVaultVerified && twoSidedQuoteDepth && hasUsdDepth
        ? `not excluded: verified two-sided quote depth is ${formatUsd(depth.depthUsd)}, below the ${minDepthLabel} minimum threshold (§A.1)`
        : scannedVaultVerified && twoSidedQuoteDepth && !hasUsdDepth
          ? `not excluded: verified two-sided quote depth in SOL only (USD depth unknown; cannot verify ${minDepthLabel} minimum threshold, §A.1)`
          : `not excluded: exclusion requires a verified pool vault AND verified two-sided quote depth >= ${minDepthLabel}; program ownership alone is never sufficient (§A.1)`,
  };

  // ---- §A.1 finding 2: usable liquidity (its own line) ----
  const usableLiquidity = {
    line: 'usable liquidity',
    depth,
    twoSidedQuoteDepth,
  };

  // ---- §A.1 finding 3: withdrawal control (its own line) ----
  // LP burn/lock attribution is Step 5's lp.js. This layer reports the
  // finding as unknown rather than inferring control from depth, pool
  // origin, or program ownership — the three findings never substitute
  // for each other (§A.1 refinement).
  const withdrawalControl = {
    line: 'withdrawal control',
    status: 'unknown',
    reason:
      'not assessed by the venues/depth layer: LP burn/lock attribution is a separate finding (Step 5); never inferred from depth or program ownership',
    lpMint: layout.lpMintField ? decoded[layout.lpMintField] ?? null : null,
  };

  const flag = zeroDepthFlag(depth, { poolAddress, slot: poolAcc.slot });

  return {
    venue,
    poolAddress,
    status: 'ok',
    slot: poolAcc.slot,
    decoded,
    vaults: [vaultA, vaultB].map((v) => ({ ...v, raw: v.raw !== null ? v.raw.toString() : null })),
    findings: { poolHeldSupply, usableLiquidity, withdrawalControl },
    flags: flag ? [flag] : [],
    calls,
    ...slotSpan(calls),
  };
}

// ---------------------------------------------------------------------------
// Discovery: getProgramAccounts per venue, memcmp on the mint at each
// mint-field offset. Paced sequentially (Helius free-tier GPA is
// credit-heavy and capped ~10 RPS). A failed query degrades that venue
// to "unknown", never to "no pools".
// ---------------------------------------------------------------------------

export async function discoverPools({ transport, mint, paceMs = 120 }) {
  const found = {}; // venue -> { status, poolAddresses }
  for (const [venue, layout] of Object.entries(VENUES)) {
    const addresses = new Set();
    let anyError = false;
    for (const field of layout.mintFields) {
      const offset = layout.fields[field];
      try {
        const result = await transport.call('getProgramAccounts', [
          layout.programId,
          {
            encoding: 'base64',
            dataSlice: { offset: 0, length: 0 },
            filters: [{ dataSize: layout.accountSize }, { memcmp: { offset, bytes: mint } }],
          },
        ]);
        for (const entry of Array.isArray(result) ? result : []) {
          if (entry && typeof entry.pubkey === 'string') addresses.add(entry.pubkey);
        }
      } catch {
        anyError = true;
      }
      if (paceMs) await sleep(paceMs);
    }
    if (venue === 'meteora-dbc') {
      // DBC's quote mint lives in the PoolConfig, not the pool account,
      // so a mint that is only ever a DBC quote is not discoverable by
      // memcmp on the pool. Base-side discovery above is what v1 does;
      // recorded as a coverage note in the step record.
    }
    found[venue] = {
      status: addresses.size > 0 ? 'found' : anyError ? 'unknown' : 'none',
      poolAddresses: [...addresses],
    };
  }
  return found;
}

// ---------------------------------------------------------------------------
// pump.fun bonding curve + Mayhem (§10.4)
// ---------------------------------------------------------------------------

/**
 * Annotation for a large holder share on a Mayhem mint: the Mayhem
 * protocol agent's position is annotated as the protocol agent's, never
 * presented as a whale. This is an annotation structure only — the
 * venues layer does not rescore holders (the frozen core owns scoring).
 */
export function mayhemHolderAnnotation(sharePct) {
  return {
    annotatedAs: 'mayhem-protocol-agent-position',
    presentedAsWhale: false,
    sharePct: sharePct ?? null,
    note:
      'on a Mayhem-mode mint, a ~50% holding attributable to the pump.fun Mayhem protocol agent is the protocol agent\u2019s position, not an independent whale',
  };
}

export async function fetchPumpCurve({ transport, mint, quoteMint = WSOL_MINT, tokenDecimals = 6, solPriceUsd = null, solPriceSource = null }) {
  const { address } = deriveBondingCurveAddress(mint);
  const acc = await getAccountBase64(transport, address);
  const calls = [{ method: 'getAccountInfo', address, slot: acc.slot }];
  if (!acc.data) return { status: 'no-bonding-curve-account', curveAddress: address, calls, ...slotSpan(calls) };
  const curve = decodePumpBondingCurve(acc.data);
  if (!curve) return { status: 'decode-failed', curveAddress: address, calls, ...slotSpan(calls) };

  const quoteDecimals = quoteMint === USDC_MINT ? 6 : 9;
  const vQuote = Number(curve.virtualSolReserves) / 10 ** quoteDecimals;
  const vToken = Number(curve.virtualTokenReserves) / 10 ** tokenDecimals;
  const spotPriceQuote = vToken > 0 ? vQuote / vToken : null; // quote units per 1 token (UI)
  const realQuoteUi = Number(curve.realSolReserves) / 10 ** quoteDecimals;

  // Depth/price math honours the quote mint (§10.4: USDC-quoted Mayhem
  // curves must not be misread as SOL curves). The reserves fields are
  // denominated in the curve's quote mint, whatever it is.
  let depthUsd = null;
  let depthUsdStatus = 'unknown';
  if (quoteMint === USDC_MINT) {
    depthUsd = realQuoteUi;
    depthUsdStatus = 'estimated';
  } else if (quoteMint === WSOL_MINT && solPriceUsd !== null) {
    depthUsd = realQuoteUi * solPriceUsd;
    depthUsdStatus = 'estimated';
  }

  const out = {
    status: 'ok',
    curveAddress: address,
    slot: acc.slot,
    complete: curve.complete,
    creator: curve.creator,
    isMayhemMode: curve.isMayhemMode,
    quoteMint,
    virtualTokenReserves: curve.virtualTokenReserves.toString(),
    virtualQuoteReserves: curve.virtualSolReserves.toString(),
    realTokenReserves: curve.realTokenReserves.toString(),
    realQuoteReserves: curve.realSolReserves.toString(),
    tokenTotalSupply: curve.tokenTotalSupply.toString(),
    spotPriceQuote,
    depth: {
      kind: 'bonding-curve',
      realQuoteUi,
      depthUsd,
      usdStatus: depthUsdStatus,
      solPriceUsd,
      solPriceSource,
      label:
        quoteMint === USDC_MINT
          ? 'USDC-quoted curve: real reserves are USDC units, not SOL'
          : 'SOL-quoted curve: real reserves are SOL units',
    },
    calls,
    ...slotSpan(calls),
  };

  if (curve.isMayhemMode) {
    out.mayhem = {
      isMayhemMode: true,
      agentPosition: mayhemHolderAnnotation(null),
      scheduledBurn: {
        annotated: true,
        note: 'Mayhem mode: the protocol agent position is subject to a scheduled 24h burn — annotated as a known future supply event',
      },
      quoteHandling:
        quoteMint === USDC_MINT
          ? 'USDC-quoted Mayhem curve: depth/price math performed in USDC units'
          : 'SOL-quoted Mayhem curve: depth/price math performed in SOL units',
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Full Pro venue scan for one mint.
// ---------------------------------------------------------------------------

export async function scanVenues(mint, options = {}) {
  const transport =
    options.transport ??
    createFetchTransport(options.endpoint ?? getRpcEndpoint(options.cluster ?? 'mainnet-beta'));
  let solPriceUsd = options.solPriceUsd ?? null;
  let solPriceSource = options.solPriceSource ?? null;
  if (solPriceUsd === null && options.priceLookup !== false) {
    const p = await fetchSolPriceUsd(options.fetchImpl ?? globalThis.fetch);
    if (p) {
      solPriceUsd = p.priceUsd;
      solPriceSource = p.source;
    }
  }
  const supplyRaw =
    options.supplyRaw === null || options.supplyRaw === undefined ? null : BigInt(options.supplyRaw);

  const discovery = await discoverPools({ transport, mint, paceMs: options.paceMs ?? 120 });
  const pools = [];
  const flags = [];
  const allCalls = [];
  for (const [venue, d] of Object.entries(discovery)) {
    const max = options.maxPoolsPerVenue ?? 3;
    for (const poolAddress of d.poolAddresses.slice(0, max)) {
      const assessed = await assessPool({
        transport,
        venue,
        poolAddress,
        mint,
        solPriceUsd,
        solPriceSource,
        supplyRaw,
      });
      pools.push(assessed);
      flags.push(...(assessed.flags ?? []));
      allCalls.push(...(assessed.calls ?? []));
    }
  }

  let pumpCurve = null;
  if (options.includePumpCurve !== false) {
    pumpCurve = await fetchPumpCurve({
      transport,
      mint,
      quoteMint: options.pumpQuoteMint ?? WSOL_MINT,
      tokenDecimals: options.tokenDecimals ?? 6,
      solPriceUsd,
      solPriceSource,
    });
    allCalls.push(...(pumpCurve.calls ?? []));
    if (pumpCurve.status === 'ok' && pumpCurve.depth && pumpCurve.depth.realQuoteUi === 0 && !pumpCurve.complete) {
      // A live curve with zero real quote collected has no exit depth
      // yet; that is a fact on the curve object, not a pool flag.
      pumpCurve.depth.zeroDepth = true;
    }
  }

  return {
    schema: 'launchguard-pro/venues-depth/v1',
    mint,
    // Scaled-UI fact (§10.4 / step 4 item 3): surfaced verbatim from the
    // fact layer (step 2's facts.scaledUiAmountConfig) when the caller
    // has it; this layer never re-derives or alters it.
    scaledUiAmountConfig: options.scaledUiAmountConfig ?? null,
    solPrice: { priceUsd: solPriceUsd, source: solPriceSource },
    discovery,
    pools,
    pumpCurve,
    flags,
    evidence: { calls: allCalls, ...slotSpan(allCalls) },
  };
}

export { venueKind };
