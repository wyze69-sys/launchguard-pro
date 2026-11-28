// Custody classification, creator holdings resolution, LP withdrawal control,
// and verified exit probe helpers for fetchMintFacts (Prompt 11).

import {
  VENUES,
  decodePool,
  poolMentionsMint,
  PUMP_PROGRAM_ID,
  deriveBondingCurveAddress,
  decodePumpBondingCurve,
} from './layouts.js';
import {
  base58Decode,
  findProgramAddress,
  isOnCurve,
  pubkeyAt,
  u64At,
} from './pda.js';
import { fetchSolPriceUsd, computeDepth } from '../venues/depth.js';
import { fetchLpEvidence, lpApplicability, INCINERATOR_ADDRESS } from '../venues/lp.js';

export const SUPPORTED_VENUES = Object.keys(VENUES);
export const PUMP_MIGRATION_RESERVE_RAW = 206_900_000_000_000n;
const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const ASSUMED_CURVE_FEE_BPS = 100;
const SEVEN_DAYS_SECONDS = 7 * 86400;
const LP_LARGEST_CALL_CAP = 2;

const VENUE_BY_PROGRAM = new Map(
  SUPPORTED_VENUES.map((id) => [VENUES[id].programId, id]),
);

const LIQUIDITY_KEY_TO_VENUE = {
  raydiumAmmV4: 'raydium-amm-v4',
  meteoraDlmm: 'meteora-dlmm',
  meteoraDammV2: 'meteora-damm-v2',
  meteoraDammV1: 'meteora-damm-v1',
  orcaWhirlpool: 'orca-whirlpool',
};

// Shared PDA vault authorities across fixed-authority venues (observed in step1/step4 fixtures);
// pool-owned venues use owner === poolAddress.
const SHARED_VENUE_AUTHORITIES = {
  'raydium-amm-v4': '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1',
  'raydium-cpmm': 'GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL',
  'meteora-damm-v2': 'HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC',
  'meteora-dbc': 'FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM',
};
const SHARED_AUTHORITY_SET = new Set(Object.values(SHARED_VENUE_AUTHORITIES));

const VENUE_FIELD_MAP = {
  'raydium-amm-v4': (d) => ({ mintA: d.coinMint, mintB: d.pcMint, vaultA: d.poolCoinTokenAccount, vaultB: d.poolPcTokenAccount, lpMint: d.lpMint, creator: null }),
  'raydium-cpmm': (d) => ({ mintA: d.token0Mint, mintB: d.token1Mint, vaultA: d.token0Vault, vaultB: d.token1Vault, lpMint: d.lpMint, creator: null }),
  'raydium-clmm': (d) => ({ mintA: d.tokenMint0, mintB: d.tokenMint1, vaultA: d.tokenVault0, vaultB: d.tokenVault1, lpMint: null, creator: null }),
  'orca-whirlpool': (d) => ({ mintA: d.tokenMintA, mintB: d.tokenMintB, vaultA: d.tokenVaultA, vaultB: d.tokenVaultB, lpMint: null, creator: null }),
  pumpswap: (d) => ({ mintA: d.baseMint, mintB: d.quoteMint, vaultA: d.poolBaseTokenAccount, vaultB: d.poolQuoteTokenAccount, lpMint: d.lpMint, creator: null }),
  'meteora-dbc': (d) => ({
    mintA: d.baseMint, mintB: d.quoteMint, vaultA: d.baseVault, vaultB: d.quoteVault, lpMint: null, creator: d.creator ?? null,
    reservesOk: d.baseReserve !== null && d.quoteReserve !== null,
  }),
  'meteora-damm-v2': (d) => ({ mintA: d.tokenAMint, mintB: d.tokenBMint, vaultA: d.tokenAVault, vaultB: d.tokenBVault, lpMint: null, creator: null }),
  'meteora-dlmm': (d) => ({ mintA: d.tokenXMint, mintB: d.tokenYMint, vaultA: d.reserveX, vaultB: d.reserveY, lpMint: null, creator: null }),
};

function deriveAtaAddress(owner, mint, tokenProgramId) {
  try {
    return findProgramAddress(
      [base58Decode(owner), base58Decode(tokenProgramId), base58Decode(mint)],
      ATA_PROGRAM_ID,
    ).address;
  } catch {
    return null;
  }
}

function isOnCurveSafe(pubkey) {
  if (typeof pubkey !== 'string' || !pubkey) return null;
  try {
    return isOnCurve(base58Decode(pubkey));
  } catch {
    return null;
  }
}

function extractBase64Data(accountInfo) {
  if (!accountInfo || typeof accountInfo !== 'object') return null;
  const d = accountInfo.data;
  if (Array.isArray(d) && typeof d[0] === 'string') return d[0];
  if (typeof d === 'string') return d;
  return null;
}

function parseTokenAccount(accountInfo) {
  if (!accountInfo || typeof accountInfo !== 'object') return null;
  const info = accountInfo.data?.parsed?.info;
  if (info && typeof info === 'object') {
    const owner = typeof info.owner === 'string' && info.owner.length > 0 ? info.owner : null;
    const mint = typeof info.mint === 'string' && info.mint.length > 0 ? info.mint : null;
    const rawAmt = info.tokenAmount?.amount ?? info.amount ?? null;
    const amount = typeof rawAmt === 'string' && /^\d+$/.test(rawAmt) ? BigInt(rawAmt) : null;
    const rawDec = info.tokenAmount?.decimals;
    const decimals = typeof rawDec === 'number' && Number.isInteger(rawDec) && rawDec >= 0 && rawDec <= 255 ? rawDec : null;
    return { mint, owner, amount, decimals };
  }
  const b64 = extractBase64Data(accountInfo);
  if (!b64) return null;
  try {
    const buf = Buffer.from(b64, 'base64');
    if (buf.length < 72) return null;
    return {
      mint: pubkeyAt(buf, 0),
      owner: pubkeyAt(buf, 32),
      amount: u64At(buf, 64),
      decimals: null,
    };
  } catch {
    return null;
  }
}

function classifySingleAccount({
  address, rawBalance, parsed, mintAddress, expectedCurveVaultAta, curvePda,
  curveDecoded, batchFailed, mintSupply, verifiedByTargetVault,
  poolVerificationFailed, candidateVaultSet,
}) {
  const base = { address, authority: parsed?.owner ?? null, rawBalance: rawBalance.toString() };
  if (batchFailed || !parsed || !parsed.owner) {
    return { ...base, holderClass: 'unresolved', evidence: 'unresolved' };
  }

  // Pump.fun bonding curve canonical vault + same-batch reserve reconciliation.
  if (
    expectedCurveVaultAta &&
    address === expectedCurveVaultAta &&
    parsed.mint === mintAddress &&
    parsed.owner === curvePda
  ) {
    if (!curveDecoded) {
      return { ...base, holderClass: 'program', evidence: 'partial', reason: 'curve-state-unavailable' };
    }
    if (curveDecoded.complete === true) {
      return { ...base, holderClass: 'program', evidence: 'partial', reason: 'curve-complete' };
    }
    if (
      curveDecoded.complete === false &&
      mintSupply !== null &&
      rawBalance === curveDecoded.realTokenReserves + PUMP_MIGRATION_RESERVE_RAW &&
      rawBalance <= mintSupply
    ) {
      return { ...base, holderClass: 'bonding-curve', evidence: 'verified' };
    }
    return { ...base, holderClass: 'program', evidence: 'partial', reason: 'curve-reconciliation-mismatch' };
  }

  if (verifiedByTargetVault.has(address)) {
    return { ...base, holderClass: 'pool-vault', evidence: 'verified' };
  }

  const onCurve = isOnCurveSafe(parsed.owner);
  if (onCurve === true) {
    return { ...base, holderClass: 'wallet', evidence: 'verified' };
  }
  if (onCurve === false) {
    if (poolVerificationFailed && candidateVaultSet.has(address)) {
      return { ...base, holderClass: 'program', evidence: 'unresolved', reason: 'pool-verification-failed' };
    }
    return { ...base, holderClass: 'program', evidence: 'verified' };
  }
  return { ...base, holderClass: 'unresolved', evidence: 'unresolved' };
}

function aggregateByAuthority(holderClasses) {
  const map = new Map();
  for (const h of holderClasses) {
    if (!h.authority) continue;
    const prev = map.get(h.authority) ?? { authority: h.authority, raw: 0n, accountCount: 0 };
    prev.raw += BigInt(h.rawBalance);
    prev.accountCount += 1;
    map.set(h.authority, prev);
  }
  return [...map.values()]
    .sort((a, b) => (b.raw > a.raw ? 1 : b.raw < a.raw ? -1 : a.authority.localeCompare(b.authority)))
    .map(({ authority, raw, accountCount }) => ({ authority, rawBalance: raw.toString(), accountCount }));
}

function resolveCreatorHoldings({ options, curveDecoded, decodedPools, holderClasses, totalRaw, readableBatch }) {
  const override = typeof options?.creator === 'string' && options.creator.length > 0 ? options.creator : null;
  const dbcCreators = decodedPools.filter((p) => p.venue === 'meteora-dbc' && p.creator).map((p) => p.creator);
  const onChain = new Set([curveDecoded?.creator ?? null, ...dbcCreators].filter(Boolean));

  let resolved = null;
  if (override) {
    resolved = override;
  } else if (onChain.size > 1) {
    return { creator: null, creatorHeldRaw: null, creatorHeldPctOfSupply: null, evidence: 'conflict' };
  } else if (onChain.size === 0) {
    return { creator: null, creatorHeldRaw: null, creatorHeldPctOfSupply: null, evidence: 'not-observed' };
  } else {
    resolved = [...onChain][0];
  }

  if (!readableBatch) {
    return { creator: resolved, creatorHeldRaw: null, creatorHeldPctOfSupply: null, evidence: 'not-observed' };
  }

  const heldRaw = holderClasses
    .filter((h) => h.authority === resolved)
    .reduce((sum, h) => sum + BigInt(h.rawBalance), 0n);
  const pct = totalRaw === null ? null : totalRaw === 0n ? 0 : Number((heldRaw * 10000n) / totalRaw) / 100;
  return {
    creator: resolved,
    creatorHeldRaw: heldRaw.toString(),
    creatorHeldPctOfSupply: pct,
    evidence: 'observed',
  };
}

function mapLpToWithdrawalStatus(lpEvidence) {
  if (!lpEvidence || lpEvidence.applicable !== true || !lpEvidence.supply?.raw) {
    return { status: 'unresolved', evidence: { reason: 'lp-evidence-unavailable' } };
  }
  const lpSupply = BigInt(lpEvidence.supply.raw);
  const burnedRaw = BigInt(lpEvidence.buckets.incineratorHeld.raw);
  let lockedBeyond7dRaw = 0n;
  let lockedWithin7dRaw = 0n;
  for (const lock of lpEvidence.locksAll ?? []) {
    if (lock.status !== 'active') continue;
    const amt = BigInt(lock.lockedRaw ?? '0');
    if (lock.unlocksInSeconds > SEVEN_DAYS_SECONDS) lockedBeyond7dRaw += amt;
    else lockedWithin7dRaw += amt;
  }
  const plainRaw = BigInt(lpEvidence.buckets.plainWallets.raw);
  const unclassifiedRaw = BigInt(lpEvidence.buckets.unclassified.raw);

  const evidence = {
    lpMint: lpEvidence.lpMint,
    burnedRaw: burnedRaw.toString(),
    lockedBeyond7dRaw: lockedBeyond7dRaw.toString(),
    plainWalletsRaw: plainRaw.toString(),
    lpSupplyRaw: lpSupply.toString(),
  };

  if (lpSupply > 0n && (burnedRaw + lockedBeyond7dRaw) * 2n > lpSupply) {
    return { status: 'verified-locked-beyond-7d', evidence };
  }
  if (lpSupply > 0n && ((plainRaw + lockedWithin7dRaw) * 2n >= lpSupply || (plainRaw > 0n && unclassifiedRaw * 2n <= lpSupply))) {
    return { status: 'verified-removable', evidence };
  }
  return { status: 'unresolved', evidence };
}

async function resolveSolPrice(options) {
  if (typeof options?.solPriceUsd === 'number' && Number.isFinite(options.solPriceUsd) && options.solPriceUsd > 0) {
    return { priceUsd: options.solPriceUsd, source: 'options' };
  }
  if (options?.solPriceUsd === undefined) {
    try {
      const res = await fetchSolPriceUsd(options?.fetchImpl);
      if (res && typeof res.priceUsd === 'number' && Number.isFinite(res.priceUsd) && res.priceUsd > 0) {
        return { priceUsd: res.priceUsd, source: res.source ?? 'fetchSolPriceUsd' };
      }
    } catch {
      return { priceUsd: null, source: null };
    }
  }
  return { priceUsd: null, source: null };
}

function computePoolDepthSummary(pool, { mintAddress, decimals, resolvedSolPrice }) {
  const decA = pool.mintA === mintAddress ? (decimals ?? pool.infoA?.decimals ?? null) : (pool.infoA?.decimals ?? null);
  const decB = pool.mintB === mintAddress ? (decimals ?? pool.infoB?.decimals ?? null) : (pool.infoB?.decimals ?? null);
  const amtA = pool.infoA?.amount ?? null;
  const amtB = pool.infoB?.amount ?? null;
  if (amtA === null || amtB === null || decA === null || decB === null) return null;

  const d = computeDepth({
    venue: pool.venue,
    mintA: pool.mintA,
    mintB: pool.mintB,
    balanceA: { raw: amtA, decimals: decA },
    balanceB: { raw: amtB, decimals: decB },
    solPriceUsd: resolvedSolPrice.priceUsd,
    solPriceSource: resolvedSolPrice.source,
    dbcReserves: pool.venue === 'meteora-dbc'
      ? {
          isMigrated: pool.decoded.isMigrated,
          baseReserve: pool.decoded.baseReserve,
          quoteReserve: pool.decoded.quoteReserve,
        }
      : undefined,
  });

  if ((d.kind === 'constant-product' || d.kind === 'bonding-curve') && d.depthUsd === null && resolvedSolPrice.priceUsd === null) {
    return null;
  }
  return { kind: d.kind, twoSided: d.twoSided, depthUsd: d.depthUsd };
}

async function computeWithdrawalControl({
  rpcCall, verifiedPools, decodedPools, discoveredPoolsByVenue, top20ByAddr,
  mintAddress, decimals, resolvedSolPrice, options,
}) {
  const transport = { call: (method, params) => rpcCall(method, params) };
  // Sort verified exclusion-candidate pools descending by top-20 vault balance.
  const candidates = verifiedPools
    .filter((p) => top20ByAddr.has(p.targetVault))
    .sort((a, b) => {
      const ba = top20ByAddr.get(a.targetVault).amount;
      const bb = top20ByAddr.get(b.targetVault).amount;
      return bb > ba ? 1 : bb < ba ? -1 : 0;
    });

  const out = [];
  const handledPools = new Set();
  let lpLargestCalls = 0;

  for (const pool of candidates) {
    if (handledPools.has(pool.poolAddress)) continue;
    handledPools.add(pool.poolAddress);

    const depth = computePoolDepthSummary(pool, { mintAddress, decimals, resolvedSolPrice });

    if (!lpApplicability(pool.venue).applicable || !pool.lpMint) {
      out.push({ venue: pool.venue, vault: pool.targetVault, status: 'unresolved', evidence: { reason: 'position-or-non-fungible-lp' }, depth });
      continue;
    }
    if (lpLargestCalls >= LP_LARGEST_CALL_CAP) {
      out.push({ venue: pool.venue, vault: pool.targetVault, status: 'unresolved', evidence: { reason: 'lp-call-budget-cap' }, depth });
      continue;
    }
    lpLargestCalls += 1;
    try {
      const lpEvidence = await fetchLpEvidence(transport, {
        venue: pool.venue,
        pool: pool.poolAddress,
        lpMint: pool.lpMint,
        vaults: [pool.vaultA, pool.vaultB],
        nowSeconds: options?.nowSeconds,
      });
      const mapped = mapLpToWithdrawalStatus(lpEvidence);
      out.push({ venue: pool.venue, vault: pool.targetVault, status: mapped.status, evidence: mapped.evidence, depth });
    } catch (err) {
      out.push({ venue: pool.venue, vault: pool.targetVault, status: 'unresolved', evidence: { error: err?.message ?? String(err) }, depth });
    }
  }

  for (const pool of decodedPools) {
    if (handledPools.has(pool.poolAddress)) continue;
    handledPools.add(pool.poolAddress);
    out.push({ venue: pool.venue, vault: pool.targetVault ?? pool.poolAddress, status: 'unresolved', evidence: { reason: 'not-evaluated' } });
  }
  for (const [liqKey, poolSet] of discoveredPoolsByVenue.entries()) {
    const venueId = LIQUIDITY_KEY_TO_VENUE[liqKey] ?? liqKey;
    for (const poolAddr of poolSet) {
      if (handledPools.has(poolAddr)) continue;
      handledPools.add(poolAddr);
      out.push({ venue: venueId, vault: poolAddr, status: 'unresolved', evidence: { reason: 'not-evaluated' } });
    }
  }
  return out;
}

async function computeExitProbe({
  curveDecoded, batchFailed, decodedPools, discoveredPoolsByVenue, liquidity,
  poolVerificationFailed, decimals, extensions, resolvedSolPrice,
}) {
  const solPriceUsd = resolvedSolPrice?.priceUsd ?? null;
  if (solPriceUsd === null) {
    return { inputUsd: 1000, netOutUsd: null, routesChecked: [], complete: false, reason: 'price-unavailable' };
  }

  const routesChecked = [];
  let probedNetOutUsd = null;
  let hasFailedRoute = false;

  if (batchFailed) {
    hasFailedRoute = true;
    routesChecked.push({ route: 'pump-curve', disposition: 'failed', reason: 'curve-batch-failed' });
  } else if (curveDecoded && curveDecoded.complete === false) {
    const vToken = curveDecoded.virtualTokenReserves;
    const vQuote = curveDecoded.virtualSolReserves;
    const unknownTransferFee = extensions?.hasTransferFee === true && extensions?.effectiveFeeBasisPoints === null;
    if (decimals === null || vToken <= 0n || vQuote <= 0n) {
      hasFailedRoute = true;
      routesChecked.push({ route: 'pump-curve', disposition: 'failed', reason: 'invalid-curve-reserves' });
    } else if (unknownTransferFee) {
      routesChecked.push({ route: 'pump-curve', disposition: 'unsupported', reason: 'unknown-transfer-fee' });
    } else {
      const scale = 10 ** decimals;
      const spotPriceUsdPerToken = ((Number(vQuote) / 1e9) / (Number(vToken) / scale)) * solPriceUsd;
      const dxRawFloat = Math.floor((1000 / spotPriceUsdPerToken) * scale);
      const dxRaw = BigInt(dxRawFloat);

      let feeRaw = 0n;
      if (extensions?.hasTransferFee && extensions?.effectiveFeeBasisPoints !== null) {
        const bps = BigInt(extensions.effectiveFeeBasisPoints);
        feeRaw = (dxRaw * bps + 9999n) / 10000n;
        if (extensions.transferFeeMaximumFee !== null && extensions.transferFeeMaximumFee !== undefined) {
          const maxFee = BigInt(extensions.transferFeeMaximumFee);
          if (feeRaw > maxFee) feeRaw = maxFee;
        }
      }
      const dxEff = dxRaw > feeRaw ? dxRaw - feeRaw : 0n;
      const dyGross = (vQuote * dxEff) / (vToken + dxEff);
      probedNetOutUsd = (Number(dyGross) * (1 - ASSUMED_CURVE_FEE_BPS / 10000) / 1e9) * solPriceUsd;
      routesChecked.push({
        route: 'pump-curve',
        disposition: 'probed',
        netOutUsd: probedNetOutUsd,
        feeBasisPoints: ASSUMED_CURVE_FEE_BPS,
        feeSource: 'assumed-fee',
      });
    }
  }

  // Every pool route is unsupported ("fee-rate-unavailable") per Prompt 11 FINAL scope.
  const seenVenues = new Set();
  for (const p of decodedPools) seenVenues.add(p.venue);
  for (const [liqKey, poolSet] of discoveredPoolsByVenue.entries()) {
    if (poolSet.size > 0) seenVenues.add(LIQUIDITY_KEY_TO_VENUE[liqKey] ?? liqKey);
  }
  if (liquidity?.venues) {
    for (const [liqKey, count] of Object.entries(liquidity.venues)) {
      if (typeof count === 'number' && count > 0) seenVenues.add(LIQUIDITY_KEY_TO_VENUE[liqKey] ?? liqKey);
    }
  }
  for (const venue of seenVenues) {
    routesChecked.push({ route: venue, disposition: 'unsupported', reason: 'fee-rate-unavailable' });
  }
  if (poolVerificationFailed && seenVenues.size === 0) {
    hasFailedRoute = true;
    routesChecked.push({ route: 'pool-verification', disposition: 'failed', reason: 'pool-batch-failed' });
  }

  const hasProbed = probedNetOutUsd !== null;
  const complete = hasProbed && !hasFailedRoute;
  if (complete) {
    return { inputUsd: 1000, netOutUsd: probedNetOutUsd, routesChecked, complete: true };
  }
  let reason = 'no-probed-routes';
  if (hasFailedRoute) reason = 'route-read-failed';
  else if (curveDecoded?.complete === true) reason = seenVenues.size > 0 ? 'fee-rate-unavailable' : 'curve-complete';
  else if (seenVenues.size > 0) reason = 'fee-rate-unavailable';
  return { inputUsd: 1000, netOutUsd: probedNetOutUsd, routesChecked, complete: false, reason };
}

/**
 * Assemble Prompt 11 custody, creator holdings, withdrawal control, exit probe,
 * and shadow signatures within the exact call budget. Never throws: failures
 * degrade into explicit unresolved / error fields.
 */
export async function buildCustodyFacts({
  rpcCall,
  mintAddress,
  mintProgramId,
  mintSupply,
  totalRaw,
  decimals,
  extensions,
  accounts,
  largestAccountsFailed,
  discoveredPoolsByVenue,
  liquidityPromise,
  preFetchedSignatures = undefined,
  preFetchedBatchRes = undefined,
  preFetchedBatchAddrs = undefined,
  options = {},
}) {
  const { address: curvePda } = deriveBondingCurveAddress(mintAddress);
  const expectedCurveVaultAta = mintProgramId ? deriveAtaAddress(curvePda, mintAddress, mintProgramId) : null;
  const poolVerificationEnabled = options?.poolVerification !== false;

  const top20 = Array.isArray(accounts) ? accounts.slice(0, 20) : [];
  const top20ByAddr = new Map(top20.filter((a) => typeof a.address === 'string').map((a) => [a.address, a]));

  // Call A addresses: up to 20 holder token accounts + derived curve PDA (deduped).
  const batchAddrs = Array.isArray(preFetchedBatchAddrs) ? [...preFetchedBatchAddrs] : [...top20ByAddr.keys()];
  if (!Array.isArray(preFetchedBatchAddrs) && !top20ByAddr.has(curvePda)) batchAddrs.push(curvePda);

  // Issue Batch A + shadowSignatures concurrently with liquidity completion (reusing prefetched results when supplied).
  const batchPromise = preFetchedBatchRes !== undefined
    ? Promise.resolve({ ok: Boolean(preFetchedBatchRes && Array.isArray(preFetchedBatchRes.value)), res: preFetchedBatchRes })
    : batchAddrs.length > 0
      ? rpcCall('getMultipleAccounts', [batchAddrs, { encoding: 'jsonParsed' }])
        .then((res) => ({ ok: true, res }))
        .catch(() => ({ ok: false, res: null }))
      : Promise.resolve({ ok: true, res: { context: { slot: null }, value: [] } });

  const sigsPromise = preFetchedSignatures !== undefined
    ? Promise.resolve(preFetchedSignatures.value)
    : rpcCall('getSignaturesForAddress', [mintAddress, { limit: 20 }])
      .then((res) => res)
      .catch((err) => ({ error: err?.message ?? String(err) }));

  const [batchOutcome, shadowSignatures, liquidity] = await Promise.all([
    batchPromise,
    sigsPromise,
    liquidityPromise,
  ]);

  const batchFailed = !batchOutcome.ok || !Array.isArray(batchOutcome.res?.value);
  const observationSlot = batchOutcome.ok ? (batchOutcome.res?.context?.slot ?? null) : null;

  const batchMap = new Map();
  if (!batchFailed) {
    batchAddrs.forEach((addr, idx) => {
      batchMap.set(addr, batchOutcome.res.value[idx] ?? null);
    });
  }

  const curveAcc = batchMap.get(curvePda) ?? null;
  const curveDecoded = curveAcc?.owner === PUMP_PROGRAM_ID
    ? decodePumpBondingCurve(extractBase64Data(curveAcc))
    : null;

  const parsedTop20 = new Map();
  const candidatePoolAddrs = new Set();
  const candidateVaultSet = new Set();
  let hasCandidatePoolVault = false;

  for (const [addr] of top20ByAddr) {
    const parsed = parseTokenAccount(batchMap.get(addr));
    parsedTop20.set(addr, parsed);
    if (!parsed?.owner) continue;
    const isCanonCurve = addr === expectedCurveVaultAta && parsed.mint === mintAddress && parsed.owner === curvePda;
    if (isCanonCurve) continue;
    if (parsed.owner === INCINERATOR_ADDRESS || parsed.owner === SYSTEM_PROGRAM_ID || parsed.owner === curvePda) continue;
    if (isOnCurveSafe(parsed.owner) === false) {
      hasCandidatePoolVault = true;
      candidateVaultSet.add(addr);
      if (!SHARED_AUTHORITY_SET.has(parsed.owner)) candidatePoolAddrs.add(parsed.owner);
    }
  }

  if (hasCandidatePoolVault || (Array.isArray(options?.candidatePools) && options.candidatePools.length > 0)) {
    for (const poolSet of discoveredPoolsByVenue.values()) {
      for (const p of poolSet) candidatePoolAddrs.add(p);
    }
    for (const p of options?.candidatePools ?? []) {
      if (typeof p === 'string' && p.length > 0) candidatePoolAddrs.add(p);
    }
  }

  // Pool verification Batch 1 (pools) & Batch 2 (counterparty/both vaults).
  const decodedPools = [];
  const verifiedPools = [];
  const verifiedByTargetVault = new Map();
  let poolVerificationFailed = false;

  if (poolVerificationEnabled && candidatePoolAddrs.size > 0 && (hasCandidatePoolVault || (options?.candidatePools?.length ?? 0) > 0)) {
    const poolAddrList = [...candidatePoolAddrs];
    try {
      const poolBatch = await rpcCall('getMultipleAccounts', [poolAddrList, { encoding: 'base64' }]);
      if (!Array.isArray(poolBatch?.value)) {
        poolVerificationFailed = true;
      } else {
        const vaultSet = new Set();
        const pendingDbc = [];
        const addDecodedPool = (poolAddress, venue, b64, decoded) => {
          if (!decoded || !poolMentionsMint(decoded, mintAddress)) return;
          const fields = VENUE_FIELD_MAP[venue](decoded);
          if (!fields.mintA || !fields.mintB || !fields.vaultA || !fields.vaultB) return;
          const targetVault = fields.mintA === mintAddress ? fields.vaultA : fields.vaultB;
          decodedPools.push({ poolAddress, venue, b64, decoded, ...fields, targetVault });
          vaultSet.add(fields.vaultA);
          vaultSet.add(fields.vaultB);
        };

        for (let i = 0; i < poolAddrList.length; i += 1) {
          const poolAddress = poolAddrList[i];
          const acc = poolBatch.value[i];
          const venue = acc?.owner ? VENUE_BY_PROGRAM.get(acc.owner) : null;
          if (!venue) continue;
          const b64 = extractBase64Data(acc);
          if (!b64) continue;

          if (venue === 'meteora-dbc') {
            try {
              const buf = Buffer.from(b64, 'base64');
              const spec = VENUES['meteora-dbc'];
              const disc = buf.subarray(0, 8).toString('hex');
              if (buf.length >= spec.accountSize && disc === spec.discriminator) {
                const configAddr = pubkeyAt(buf, spec.fields.config);
                const baseVault = pubkeyAt(buf, spec.fields.baseVault);
                const quoteVault = pubkeyAt(buf, spec.fields.quoteVault);
                if (configAddr && baseVault && quoteVault) {
                  pendingDbc.push({ poolAddress, b64, configAddr });
                  vaultSet.add(configAddr);
                  vaultSet.add(baseVault);
                  vaultSet.add(quoteVault);
                }
              }
            } catch {
              // Malformed DBC candidate ignored cleanly.
            }
            continue;
          }

          const decoded = decodePool(venue, b64);
          addDecodedPool(poolAddress, venue, b64, decoded);
        }

        if (vaultSet.size > 0) {
          const batch2List = [...vaultSet];
          const batch2Res = await rpcCall('getMultipleAccounts', [batch2List, { encoding: 'jsonParsed' }]);
          if (!Array.isArray(batch2Res?.value)) {
            poolVerificationFailed = true;
          } else {
            const rawBatch2Map = new Map();
            const vaultMap = new Map();
            batch2List.forEach((vAddr, idx) => {
              rawBatch2Map.set(vAddr, batch2Res.value[idx] ?? null);
              vaultMap.set(vAddr, parseTokenAccount(batch2Res.value[idx]));
            });

            for (const dbc of pendingDbc) {
              const cfgB64 = extractBase64Data(rawBatch2Map.get(dbc.configAddr));
              if (!cfgB64) continue;
              const decoded = decodePool('meteora-dbc', dbc.b64, cfgB64);
              addDecodedPool(dbc.poolAddress, 'meteora-dbc', dbc.b64, decoded);
            }

            for (const pool of decodedPools) {
              if (pool.reservesOk === false) continue;
              const infoA = vaultMap.get(pool.vaultA);
              const infoB = vaultMap.get(pool.vaultB);
              if (!infoA || !infoB) continue;
              if (infoA.mint !== pool.mintA || infoB.mint !== pool.mintB) continue;
              if (infoA.amount === null || infoB.amount === null) continue;
              const expectedAuth = SHARED_VENUE_AUTHORITIES[pool.venue] ?? pool.poolAddress;
              if (infoA.owner !== expectedAuth || infoB.owner !== expectedAuth) continue;
              const verifiedPool = { ...pool, infoA, infoB };
              verifiedPools.push(verifiedPool);
              if (pool.mintA === mintAddress) verifiedByTargetVault.set(pool.vaultA, verifiedPool);
              if (pool.mintB === mintAddress) verifiedByTargetVault.set(pool.vaultB, verifiedPool);
            }
          }
        }
      }
    } catch {
      poolVerificationFailed = true;
    }
  }

  const holderClasses = top20.map((entry) => classifySingleAccount({
    address: entry.address,
    rawBalance: entry.amount,
    parsed: parsedTop20.get(entry.address) ?? null,
    mintAddress,
    expectedCurveVaultAta,
    curvePda,
    curveDecoded,
    batchFailed,
    mintSupply,
    verifiedByTargetVault,
    poolVerificationFailed,
    candidateVaultSet,
  }));

  const authorityBalances = aggregateByAuthority(holderClasses);
  const readableBatch = accounts !== null && !largestAccountsFailed && !batchFailed;
  const creatorHoldings = resolveCreatorHoldings({
    options,
    curveDecoded,
    decodedPools,
    holderClasses,
    totalRaw,
    readableBatch,
  });

  const resolvedSolPrice = await resolveSolPrice(options);

  const [withdrawalControl, exitProbe] = await Promise.all([
    computeWithdrawalControl({
      rpcCall,
      verifiedPools,
      decodedPools,
      discoveredPoolsByVenue,
      top20ByAddr,
      mintAddress,
      decimals,
      resolvedSolPrice,
      options,
    }),
    computeExitProbe({
      curveDecoded,
      batchFailed,
      decodedPools,
      discoveredPoolsByVenue,
      liquidity,
      poolVerificationFailed,
      decimals,
      extensions,
      resolvedSolPrice,
    }),
  ]);

  return {
    liquidity,
    custody: {
      holderClasses,
      authorityBalances,
      creatorHoldings,
      exitProbe,
      withdrawalControl,
      shadowSignatures,
      observationSlot,
    },
  };
}
