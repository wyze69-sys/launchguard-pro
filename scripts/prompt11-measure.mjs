#!/usr/bin/env node
// Measurement script for Prompt 11 facts layer: compares pre-Prompt-11
// baseline RPC calls vs new fetchMintFacts on >=20 fresh mints.
// Usage:
//   LAUNCHGUARD_RPC_MAINNET="https://..." node scripts/prompt11-measure.mjs [--count 24] [--mints-file path] [--out path]

import fs from 'node:fs';
import { fetchMintFacts, fetchLiquidity, RpcError } from '../src/lib/solana.js';
import { getRpcEndpoint } from '../src/lib/config.js';
import { PUMP_PROGRAM_ID, VENUES, deriveBondingCurveAddress, decodePumpBondingCurve } from '../src/lib/chain/layouts.js';
import { base58Decode, findProgramAddress } from '../src/lib/chain/pda.js';
import { fetchSolPriceUsd } from '../src/lib/venues/depth.js';

const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const PUMP_MIGRATION_RESERVE_RAW = 206_900_000_000_000n;
const WSOL = 'So11111111111111111111111111111111111111112';

function parseArgs(argv) {
  const args = { count: 24, mints: [], mintsFile: null, out: null, allowPublic: false, solPriceUsd: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--count' && argv[i + 1]) args.count = Number(argv[++i]);
    else if (a === '--mints-file' && argv[i + 1]) args.mintsFile = argv[++i];
    else if (a === '--out' && argv[i + 1]) args.out = argv[++i];
    else if (a === '--sol-price-usd' && argv[i + 1]) args.solPriceUsd = Number(argv[++i]);
    else if (a === '--allow-public') args.allowPublic = true;
    else if (!a.startsWith('-')) args.mints.push(a);
  }
  return args;
}

async function rawRpc(endpoint, method, params) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new RpcError(json.error.message ?? JSON.stringify(json.error), 'rpc');
  return json.result;
}

async function discoverFreshMints(endpoint, targetCount) {
  const discovered = new Set();
  for (const programId of [PUMP_PROGRAM_ID, VENUES.pumpswap.programId]) {
    if (discovered.size >= targetCount) break;
    const sigs = await rawRpc(endpoint, 'getSignaturesForAddress', [programId, { limit: 60 }]);
    for (const s of sigs ?? []) {
      if (discovered.size >= targetCount) break;
      if (s.err) continue;
      const tx = await rawRpc(endpoint, 'getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
      for (const bal of tx?.meta?.postTokenBalances ?? []) {
        if (bal.mint && bal.mint !== WSOL && !bal.mint.startsWith('EPjFW') && !bal.mint.startsWith('Es9vM')) {
          discovered.add(bal.mint);
          if (discovered.size >= targetCount) break;
        }
      }
    }
  }
  return [...discovered].slice(0, targetCount);
}

// Reproduces pre-Prompt-11 fetchMintFacts RPC footprint (no custody/signature calls).
async function runBaselineFetch(endpoint, mintAddress) {
  const liquidityPromise = fetchLiquidity(endpoint, mintAddress);
  const parsed = await rawRpc(endpoint, 'getAccountInfo', [mintAddress, { encoding: 'jsonParsed' }]);
  const owner = parsed?.value?.owner;
  const info = parsed?.value?.data?.parsed?.info;
  const needsEpoch = Boolean(
    owner === 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' &&
    info?.extensions?.some((e) => e.extension === 'transferFeeConfig'),
  );
  await Promise.all([
    rawRpc(endpoint, 'getTokenSupply', [mintAddress]),
    rawRpc(endpoint, 'getTokenLargestAccounts', [mintAddress]),
    needsEpoch ? rawRpc(endpoint, 'getEpochInfo', []) : Promise.resolve(null),
  ]);
  await liquidityPromise;
}

function instrumentFetch() {
  const origFetch = globalThis.fetch;
  let tracker = null;
  globalThis.fetch = async (url, init) => {
    const body = typeof init?.body === 'string' ? (() => { try { return JSON.parse(init.body); } catch { return null; } })() : null;
    const t0 = performance.now();
    try {
      return await origFetch(url, init);
    } finally {
      if (tracker && body?.method) {
        const dt = performance.now() - t0;
        tracker.push({ method: body.method, ms: dt });
      }
    }
  };
  return {
    start() { tracker = []; },
    stop() { const out = tracker ?? []; tracker = null; return out; },
    restore() { globalThis.fetch = origFetch; },
  };
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
  return sorted[idx];
}

function creditsForCalls(calls) {
  // Standard Helius weighting: getProgramAccounts = 10 credits, most other JSON-RPC = 1 credit.
  let total = 0;
  for (const c of calls) {
    total += c.method === 'getProgramAccounts' ? 10 : 1;
  }
  return total;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const endpoint = getRpcEndpoint('mainnet-beta');
  if (!args.allowPublic && endpoint.includes('api.mainnet-beta.solana.com')) {
    console.error('Refusing to run measurement against rate-limited public mainnet RPC. Set LAUNCHGUARD_RPC_MAINNET or pass --allow-public.');
    process.exit(2);
  }

  let mints = [...args.mints];
  if (args.mintsFile) {
    const raw = fs.readFileSync(args.mintsFile, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    mints.push(...raw);
  }
  if (mints.length === 0) {
    mints = await discoverFreshMints(endpoint, Math.max(20, args.count));
  }
  if (mints.length < 20) {
    console.error(`Need at least 20 mints; only found ${mints.length}. Pass more via CLI or --mints-file.`);
    process.exit(2);
  }

  let solPriceUsd = args.solPriceUsd;
  if (!Number.isFinite(solPriceUsd) || solPriceUsd <= 0) {
    const p = await fetchSolPriceUsd().catch(() => null);
    solPriceUsd = p?.priceUsd ?? 150;
  }

  const instr = instrumentFetch();
  const rows = [];
  try {
    for (const mint of mints) {
      instr.start();
      const tOld0 = performance.now();
      await runBaselineFetch(endpoint, mint);
      const oldMs = performance.now() - tOld0;
      const oldCalls = instr.stop();

      instr.start();
      const tNew0 = performance.now();
      const facts = await fetchMintFacts(mint, 'mainnet-beta', { solPriceUsd });
      const newMs = performance.now() - tNew0;
      const newCalls = instr.stop();

      // Independent ground-truth check on pump.fun bonding-curve custody if mint has a live curve.
      const { address: curvePda } = deriveBondingCurveAddress(mint);
      const curveInfo = await rawRpc(endpoint, 'getAccountInfo', [curvePda, { encoding: 'base64' }]);
      let expectedCurveState = null;
      if (curveInfo?.value?.owner === PUMP_PROGRAM_ID && Array.isArray(curveInfo.value.data)) {
        const d = decodePumpBondingCurve(curveInfo.value.data[0]);
        if (d) {
          const ata = findProgramAddress(
            [base58Decode(curvePda), base58Decode(facts.programId), base58Decode(mint)],
            ATA_PROGRAM_ID,
          ).address;
          expectedCurveState = { complete: d.complete, realTokenReserves: d.realTokenReserves, ata };
        }
      }
      let custodyMatch = true;
      if (expectedCurveState) {
        const entry = facts.holderClasses.find((h) => h.address === expectedCurveState.ata);
        if (entry) {
          if (expectedCurveState.complete) {
            custodyMatch = entry.holderClass === 'program' && entry.evidence === 'partial';
          } else {
            const expectedBal = expectedCurveState.realTokenReserves + PUMP_MIGRATION_RESERVE_RAW;
            custodyMatch = BigInt(entry.rawBalance) === expectedBal
              ? entry.holderClass === 'bonding-curve' && entry.evidence === 'verified'
              : entry.holderClass === 'program';
          }
        }
      }

      rows.push({
        mint,
        oldMs: Number(oldMs.toFixed(1)),
        newMs: Number(newMs.toFixed(1)),
        deltaMs: Number((newMs - oldMs).toFixed(1)),
        oldCalls: oldCalls.length,
        newCalls: newCalls.length,
        oldCredits: creditsForCalls(oldCalls),
        newCredits: creditsForCalls(newCalls),
        newCallDetails: newCalls.map((c) => ({ method: c.method, ms: Number(c.ms.toFixed(1)) })),
        custodyMatch,
        holderClassCounts: facts.holderClasses.reduce((m, h) => { m[h.holderClass] = (m[h.holderClass] ?? 0) + 1; return m; }, {}),
      });
    }
  } finally {
    instr.restore();
  }

  const deltas = rows.map((r) => r.deltaMs).sort((a, b) => a - b);
  const oldTimes = rows.map((r) => r.oldMs).sort((a, b) => a - b);
  const newTimes = rows.map((r) => r.newMs).sort((a, b) => a - b);

  const methodStats = {};
  for (const r of rows) {
    for (const c of r.newCallDetails) {
      methodStats[c.method] ??= [];
      methodStats[c.method].push(c.ms);
    }
  }
  const perMethodMs = Object.fromEntries(
    Object.entries(methodStats).map(([m, arr]) => {
      const s = [...arr].sort((a, b) => a - b);
      return [m, { count: s.length, p50: quantile(s, 0.5), p95: quantile(s, 0.95) }];
    }),
  );

  const report = {
    count: rows.length,
    oldP50Ms: quantile(oldTimes, 0.5),
    oldP95Ms: quantile(oldTimes, 0.95),
    newP50Ms: quantile(newTimes, 0.5),
    newP95Ms: quantile(newTimes, 0.95),
    addedDeltaP50Ms: quantile(deltas, 0.5),
    addedDeltaP95Ms: quantile(deltas, 0.95),
    within1000msBudget: quantile(deltas, 0.95) <= 1000,
    avgCallsOld: Number((rows.reduce((s, r) => s + r.oldCalls, 0) / rows.length).toFixed(2)),
    avgCallsNew: Number((rows.reduce((s, r) => s + r.newCalls, 0) / rows.length).toFixed(2)),
    avgCreditsOld: Number((rows.reduce((s, r) => s + r.oldCredits, 0) / rows.length).toFixed(2)),
    avgCreditsNew: Number((rows.reduce((s, r) => s + r.newCredits, 0) / rows.length).toFixed(2)),
    custodyKnownMatches: `${rows.filter((r) => r.custodyMatch).length}/${rows.length}`,
    perMethodMs,
    rows,
  };

  const outJson = JSON.stringify(report, null, 2);
  if (args.out) fs.writeFileSync(args.out, outJson);
  console.log(outJson);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
