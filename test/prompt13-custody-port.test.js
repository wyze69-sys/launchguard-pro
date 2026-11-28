// Failing-first tests for Prompt 13: custody port to batchfetch (gate + deep) and watch steady-state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { fetchGateFacts, fetchDeepFacts } from '../src/lib/chain/batchfetch.js';
import { buildCustodyFacts } from '../src/lib/chain/custody.js';
import { fetchMintFacts } from '../src/lib/solana.js';
import { scoreMint } from '../src/lib/risk.js';
import { runWatch, emptyState, WATCH_EXIT } from '../src/lib/ops/watch.js';
import { createStubTransport, makeResponder, MINT_CLASSIC, MINT_2022 } from './step2-stub.js';
import {
  deriveBondingCurveAddress,
  PUMP_CURVE_ACCOUNT_SIZE,
  PUMP_PROGRAM_ID,
  VENUES,
} from '../src/lib/chain/layouts.js';
import { base58Decode, base58Encode, findProgramAddress, isOnCurve } from '../src/lib/chain/pda.js';

const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const WSOL = 'So11111111111111111111111111111111111111112';
const INCINERATOR = '1nc1nerator11111111111111111111111111111111';

function randomOnCurvePubkey() {
  for (;;) {
    const { publicKey } = generateKeyPairSync('ed25519');
    const der = publicKey.export({ format: 'der', type: 'spki' });
    const raw = der.subarray(der.length - 32);
    if (isOnCurve(raw)) return base58Encode(raw);
  }
}

function deriveAta(owner, mint, tp = TOKEN_PROGRAM_ID) {
  return findProgramAddress([base58Decode(owner), base58Decode(tp), base58Decode(mint)], ATA_PROGRAM_ID).address;
}

const PUMP_CURVE_DISC = Buffer.from('17b7f83760d8ac60', 'hex');

function buildPumpCurveBase64({
  virtualTokenReserves,
  virtualSolReserves,
  realTokenReserves,
  tokenTotalSupply = 1_000_000_000_000_000n,
  complete = false,
  creator,
}) {
  const buf = Buffer.alloc(PUMP_CURVE_ACCOUNT_SIZE);
  PUMP_CURVE_DISC.copy(buf, 0);
  buf.writeBigUInt64LE(virtualTokenReserves, 8);
  buf.writeBigUInt64LE(virtualSolReserves, 16);
  buf.writeBigUInt64LE(realTokenReserves, 24);
  buf.writeBigUInt64LE(tokenTotalSupply, 40);
  buf[48] = complete ? 1 : 0;
  Buffer.from(base58Decode(creator)).copy(buf, 49);
  buf[81] = 0;
  return buf.toString('base64');
}

function buildPumpSwapPoolBase64({ baseMint, quoteMint, lpMint, baseVault, quoteVault, lpSupply = 1_000_000n }) {
  const buf = Buffer.alloc(301);
  Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]).copy(buf, 0);
  Buffer.from(base58Decode(baseMint)).copy(buf, 43);
  Buffer.from(base58Decode(quoteMint)).copy(buf, 75);
  Buffer.from(base58Decode(lpMint)).copy(buf, 107);
  Buffer.from(base58Decode(baseVault)).copy(buf, 139);
  Buffer.from(base58Decode(quoteVault)).copy(buf, 171);
  buf.writeBigUInt64LE(lpSupply, 203);
  return buf.toString('base64');
}

function parsedMint({ supply, decimals = 6 }) {
  return {
    lamports: 1461600,
    owner: TOKEN_PROGRAM_ID,
    data: {
      program: 'spl-token',
      parsed: { type: 'mint', info: { decimals, freezeAuthority: null, mintAuthority: null, isInitialized: true, supply: String(supply) } },
    },
  };
}

function rawMintBase64(supply, decimals = 6) {
  const buf = Buffer.alloc(82);
  buf.writeBigUInt64LE(BigInt(supply), 36);
  buf[44] = decimals;
  buf[45] = 1;
  return buf.toString('base64');
}

function parsedToken({ mint, owner, amount, decimals = 6 }) {
  return {
    lamports: 2039280,
    owner: TOKEN_PROGRAM_ID,
    data: {
      program: 'spl-token',
      parsed: { type: 'account', info: { mint, owner, state: 'initialized', tokenAmount: { amount: String(amount), decimals } } },
    },
  };
}

test('Prompt 13 §2: buildCustodyFacts poolVerification:false skips pool batches and emits discovered not-evaluated entries', async () => {
  const calls = [];
  const mint = randomOnCurvePubkey();
  const poolAuth = findProgramAddress([Buffer.from('p')], VENUES.pumpswap.programId).address;
  const vault = deriveAta(poolAuth, mint);
  const { address: curvePda } = deriveBondingCurveAddress(mint);

  const res = await buildCustodyFacts({
    rpcCall: async (method, params) => {
      calls.push({ method, params });
      if (method === 'getMultipleAccounts') {
        return {
          context: { slot: 900 },
          value: params[0].map((a) => (a === vault ? parsedToken({ mint, owner: poolAuth, amount: '500000' }) : null)),
        };
      }
      if (method === 'getSignaturesForAddress') return [];
      throw new Error(`unexpected ${method}`);
    },
    mintAddress: mint,
    mintProgramId: TOKEN_PROGRAM_ID,
    mintSupply: 1_000_000n,
    totalRaw: 1_000_000n,
    decimals: 6,
    extensions: { hasTransferFee: false },
    accounts: [{ address: vault, amount: 500_000n }],
    largestAccountsFailed: false,
    discoveredPoolsByVenue: new Map([['raydiumAmmV4', new Set(['PoolDiscovered11111111111111111111111111111'])]]),
    liquidityPromise: Promise.resolve({ status: 'detected', poolCount: 1, lpStatus: 'not-checked', venues: { raydiumAmmV4: 1 } }),
    options: { poolVerification: false, solPriceUsd: 150 },
  });

  // Strictly 1 getMultipleAccounts (Batch A only) + 1 getSignaturesForAddress, ZERO LP/pool calls:
  assert.equal(calls.filter((c) => c.method === 'getMultipleAccounts').length, 1);
  assert.ok(calls[0].params[0].includes(curvePda) || calls[1].params[0].includes(curvePda));
  assert.equal(calls.some((c) => c.method === 'getTokenLargestAccounts'), false);
  assert.equal(res.custody.holderClasses[0].holderClass, 'program');
  assert.equal(res.custody.withdrawalControl.length, 1);
  assert.equal(res.custody.withdrawalControl[0].status, 'unresolved');
  assert.equal(res.custody.withdrawalControl[0].evidence.reason, 'not-evaluated');
});

test('Prompt 13 §3: fetchGateFacts runs 2 rounds, returns bonding-curve classification and float-mode scoreMint', async () => {
  const mint = randomOnCurvePubkey();
  const creator = randomOnCurvePubkey();
  const { address: curvePda } = deriveBondingCurveAddress(mint);
  const curveVault = deriveAta(curvePda, mint);
  const wallet1 = randomOnCurvePubkey();
  const wallet1Acct = deriveAta(wallet1, mint);

  const mintSupply = 1_000_000_000_000_000n;
  const realTokenReserves = 700_000_000_000_000n;
  const curveVaultBal = realTokenReserves + 206_900_000_000_000n; // 906.9T (90.69%)
  const floatWalletBal = mintSupply - curveVaultBal; // 93.1T (9.31% supply, 100% of float -> 25 pts!)
  const curveB64 = buildPumpCurveBase64({
    virtualTokenReserves: 1_000_000_000_000_000n,
    virtualSolReserves: 50_000_000_000n,
    realTokenReserves,
    complete: false,
    creator,
  });

  const sigs = [{ signature: 'GateSig1111111111111111111111111111111111111', slot: 321 }];
  const transport = createStubTransport(async (method, params) => {
    if (method === 'getMultipleAccounts') {
      const [addrs, cfg] = params;
      if (addrs.length === 1 && addrs[0] === mint) {
        if (cfg?.encoding === 'base64') {
          return { context: { slot: 321 }, value: [{ owner: TOKEN_PROGRAM_ID, data: [rawMintBase64(mintSupply), 'base64'] }] };
        }
        return { context: { slot: 321 }, value: [parsedMint({ supply: mintSupply })] };
      }
      return {
        context: { slot: 322 },
        value: addrs.map((a) => {
          if (a === curveVault) return parsedToken({ mint, owner: curvePda, amount: curveVaultBal });
          if (a === wallet1Acct) return parsedToken({ mint, owner: wallet1, amount: floatWalletBal });
          if (a === curvePda) return { owner: PUMP_PROGRAM_ID, data: [curveB64, 'base64'] };
          return null;
        }),
      };
    }
    if (method === 'getTokenLargestAccounts') {
      return { context: { slot: 321 }, value: [{ address: curveVault, amount: curveVaultBal.toString() }, { address: wallet1Acct, amount: floatWalletBal.toString() }] };
    }
    if (method === 'getEpochInfo') return { epoch: 500 };
    if (method === 'getProgramAccounts') return [];
    if (method === 'getSignaturesForAddress') return sigs;
    throw new Error(`unexpected ${method}`);
  });

  const rounds = [];
  const facts = await fetchGateFacts(mint, { transport, onRound: (idx, methods) => rounds.push({ idx, methods }), solPriceUsd: 150 });
  assert.equal(rounds.length, 2);
  assert.ok(rounds[0].methods.includes('getSignaturesForAddress'));
  assert.deepEqual(rounds[1].methods, ['getMultipleAccounts']);
  assert.equal(facts.observationSlot, 322);
  assert.equal(facts.supplyRaw, mintSupply.toString());
  assert.deepEqual(facts.shadowSignatures, sigs);
  assert.equal(facts.holderClasses[0].holderClass, 'bonding-curve');
  assert.equal(facts.holderClasses[0].evidence, 'verified');
  assert.equal(facts.holderClasses[1].holderClass, 'wallet');
  assert.deepEqual(facts.withdrawalControl, []);

  // Float-mode score: curve excluded from float (float = 93.1T), wallet1 holds 100% of float -> 25 pts!
  const scored = scoreMint(facts);
  assert.equal(scored.score, 25);
  assert.equal(scored.flags.find((f) => f.key === 'concentration')?.points, 25);
});

test('Prompt 13 §4 & §6: fetchDeepFacts exercises pool verification within caps, retains holderAccounts, and matches fetchMintFacts scoring parity', async () => {
  // Part A: pool-candidate deep scan within caps
  const mint = randomOnCurvePubkey();
  const lpMint = randomOnCurvePubkey();
  const pool = findProgramAddress([Buffer.from('deep_pool')], VENUES.pumpswap.programId).address;
  const vaultBase = deriveAta(pool, mint);
  const vaultQuote = deriveAta(pool, WSOL);
  const lpBurnAcct = randomOnCurvePubkey();
  const poolB64 = buildPumpSwapPoolBase64({ baseMint: mint, quoteMint: WSOL, lpMint, baseVault: vaultBase, quoteVault: vaultQuote });

  const transportPool = createStubTransport(async (method, params) => {
    if (method === 'getMultipleAccounts') {
      const [addrs, cfg] = params;
      if (addrs.length === 1 && addrs[0] === mint) {
        return cfg?.encoding === 'base64'
          ? { context: { slot: 400 }, value: [{ owner: TOKEN_PROGRAM_ID, data: [rawMintBase64(1_000_000_000n), 'base64'] }] }
          : { context: { slot: 400 }, value: [parsedMint({ supply: 1_000_000_000n })] };
      }
      return {
        context: { slot: 401 },
        value: addrs.map((a) => {
          if (a === vaultBase) return parsedToken({ mint, owner: pool, amount: '600000000' });
          if (a === vaultQuote) return parsedToken({ mint: WSOL, owner: pool, amount: '100000000000', decimals: 9 });
          if (a === pool) return { owner: VENUES.pumpswap.programId, data: [poolB64, 'base64'] };
          if (a === lpBurnAcct) {
            const b = Buffer.alloc(165);
            Buffer.from(base58Decode(lpMint)).copy(b, 0);
            Buffer.from(base58Decode(INCINERATOR)).copy(b, 32);
            b.writeBigUInt64LE(1_000_000n, 64);
            return { owner: TOKEN_PROGRAM_ID, data: [b.toString('base64'), 'base64'] };
          }
          return null;
        }),
      };
    }
    if (method === 'getTokenLargestAccounts') {
      if (params[0] === mint) return { context: { slot: 400 }, value: [{ address: vaultBase, amount: '600000000' }] };
      if (params[0] === lpMint) return { context: { slot: 402 }, value: [{ address: lpBurnAcct, amount: '1000000' }] };
    }
    if (method === 'getTokenSupply') return { context: { slot: 402 }, value: { amount: '1000000', decimals: 6 } };
    if (method === 'getTokenAccountsByOwner') {
      return params[0] === INCINERATOR
        ? { context: { slot: 403 }, value: [{ pubkey: lpBurnAcct, account: { data: { parsed: { info: { owner: INCINERATOR, tokenAmount: { amount: '1000000' } } } } } }] }
        : { context: { slot: 403 }, value: [] };
    }
    if (method === 'getEpochInfo') return { epoch: 500 };
    if (method === 'getProgramAccounts') return [];
    if (method === 'getSignaturesForAddress') return [];
    throw new Error(`unexpected ${method}`);
  });

  const deepRounds = [];
  const deepFacts = await fetchDeepFacts(mint, { transport: transportPool, onRound: (idx, methods) => deepRounds.push({ idx, methods }), solPriceUsd: 150 });
  assert.ok(deepRounds.length > 2, 'pool verification + LP control run in subsequent rounds');
  assert.deepEqual(deepFacts.holderAccounts, [{ address: vaultBase, owner: pool, amount: '600000000' }]);
  assert.equal(deepFacts.holderClasses[0].holderClass, 'pool-vault');
  assert.equal(deepFacts.holderClasses[0].evidence, 'verified');
  assert.equal(deepFacts.withdrawalControl[0].status, 'verified-locked-beyond-7d');
  assert.equal(deepFacts.withdrawalControl[0].depth.kind, 'constant-product');
  assert.equal(deepFacts.withdrawalControl[0].depth.twoSided, true);
  assert.equal(deepFacts.withdrawalControl[0].depth.depthUsd, 30000);
  // Caps: 1 target largest + <= 2 LP largest; Batch A + <= 2 pool batches (+ LP multi read):
  const largestTarget = transportPool.calls.filter((c) => c.method === 'getTokenLargestAccounts' && c.params[0] === mint);
  const largestLp = transportPool.calls.filter((c) => c.method === 'getTokenLargestAccounts' && c.params[0] !== mint);
  assert.equal(largestTarget.length, 1);
  assert.ok(largestLp.length <= 2);

  // Excluded 30k locked verified pool -> concentration drops to 0!
  const deepScore = scoreMint(deepFacts);
  assert.equal(deepScore.flags.find((f) => f.key === 'concentration')?.points, 0);
  assert.equal(deepScore.score, 0);

  // Part B: fetchDeepFacts vs fetchMintFacts parity on step2 stub fixtures (offline stubbed global fetch)
  const prevCfg = globalThis.LAUNCHGUARD_CONFIG;
  const prevFetch = globalThis.fetch;
  const baseRespond = makeResponder();
  let mode = 'frozen';
  globalThis.LAUNCHGUARD_CONFIG = { rpcEndpoints: { 'mainnet-beta': 'http://127.0.0.1:18777' } };
  globalThis.fetch = async (_url, init) => {
    if (mode !== 'frozen') throw new Error('deep/batched leaked onto global fetch');
    const body = JSON.parse(init.body);
    const result = await baseRespond(body.method, body.params);
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, result }) };
  };
  try {
    for (const m of [MINT_CLASSIC, MINT_2022]) {
      mode = 'frozen';
      const frozen = await fetchMintFacts(m, 'mainnet-beta');
      mode = 'deep';
      const batchedDeep = await fetchDeepFacts(m, { transport: createStubTransport(makeResponder()) });
      assert.deepEqual(scoreMint(batchedDeep), scoreMint(frozen), `deep vs frozen scoreMint parity failed for ${m}`);
    }
  } finally {
    globalThis.LAUNCHGUARD_CONFIG = prevCfg;
    globalThis.fetch = prevFetch;
  }
});

test('Prompt 13 §5: watch steadyStateScan produces float-mode custody facts within <=5 calls', async () => {
  const POOL = 'Pool111111111111111111111111111111111111111';
  const statusB64 = Buffer.from([6, 0, 0, 0, 0, 0, 0, 0]).toString('base64');
  const base = makeResponder();
  const responder = async (method, params) => {
    if (method === 'getMultipleAccounts' && params[0].includes(POOL) && params[1]?.encoding === 'base64') {
      return { context: { slot: 777 }, value: [{ lamports: 1, owner: '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', data: [statusB64, 'base64'] }] };
    }
    return base(method, params);
  };
  const state = emptyState();
  const t = createStubTransport(responder);
  await runWatch([MINT_CLASSIC], { transport: t, endpoint: 'http://127.0.0.1:18777', saveState: false, sleep: async () => {}, random: () => 0, state });
  const res2 = await runWatch([MINT_CLASSIC], { transport: t, endpoint: 'http://127.0.0.1:18777', saveState: false, sleep: async () => {}, random: () => 0, state });
  assert.equal(res2.exitCode, WATCH_EXIT.noChanges);
  assert.ok(res2.results[0].callsUsed <= 5, `used ${res2.results[0].callsUsed}`);
  assert.equal(res2.results[0].observation.score, 25); // float-mode Owner111 = 50% -> 25
  assert.ok(res2.results[0].observation.flagKeys.includes('concentration'));
});
