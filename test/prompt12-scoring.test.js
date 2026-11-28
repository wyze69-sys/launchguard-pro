// Failing-first tests for Prompt 12: Part A (supplyRaw + withdrawalControl.depth)
// and Part B (scoreMint float mode, creator component, exit depth, determinate accounting).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { scoreMint } from '../src/lib/risk.js';
import { fetchMintFacts } from '../src/lib/solana.js';
import { VENUES } from '../src/lib/chain/layouts.js';
import { base58Decode, base58Encode, isOnCurve } from '../src/lib/chain/pda.js';

const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const RAYDIUM_AMM_AUTHORITY = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1';
const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function randomOnCurvePubkey() {
  for (;;) {
    const { publicKey } = generateKeyPairSync('ed25519');
    const der = publicKey.export({ format: 'der', type: 'spki' });
    const raw = der.subarray(der.length - 32);
    if (isOnCurve(raw)) return base58Encode(raw);
  }
}

const cleanExtensions = {
  hasPermanentDelegate: false,
  hasTransferFee: false,
  effectiveFeeBasisPoints: null,
  scheduledFeeBasisPoints: null,
  scheduledFeeEpoch: null,
  nonTransferable: false,
  defaultFrozen: false,
  hasTransferHook: false,
  hasConfidentialTransfer: false,
  hasMintCloseAuthority: false,
  transferFeeConfigAuthority: null,
  withdrawWithheldAuthority: null,
  transferFeeMaximumFee: null,
  effectiveFeeRateBps: null,
  transferHookAuthority: null,
  transferHookProgramId: null,
  hasPausableConfig: false,
  pausableAuthorityActive: false,
  transfersPaused: false,
  hasScaledUiAmount: false,
  scaledUiAuthorityActive: false,
  unknownExtensions: [],
  unparseableExtensionCount: 0,
};

const baseFactsClean = {
  mintAuthorityActive: false,
  freezeAuthorityActive: false,
  topHolderPct: 1,
  top10HolderPct: 10,
  holderCount: 20,
  supplyUi: 1_000_000_000,
  supplyRaw: '1000000000000000',
  programId: TOKEN_PROGRAM_ID,
  extensions: cleanExtensions,
  liquidity: { status: 'detected' },
  creatorHoldings: { creator: 'Creator111111111111111111111111111111111111', creatorHeldRaw: '0', creatorHeldPctOfSupply: 0, evidence: 'observed' },
  exitProbe: { inputUsd: 1000, netOutUsd: 850, routesChecked: [{ route: 'pump-curve', disposition: 'probed', netOutUsd: 850 }], complete: true },
  withdrawalControl: [],
};

test('Prompt 12 Test 1: Headline float fixture (Astra example — 96.5% curve, 3% creator = 85.7% float)', () => {
  const creator = 'Creator111111111111111111111111111111111111';
  const result = scoreMint({
    ...baseFactsClean,
    supplyRaw: '1000000000000000',
    holderClasses: [
      { address: 'CurveVault1', authority: 'CurvePda1', rawBalance: '965000000000000', holderClass: 'bonding-curve', evidence: 'verified' },
      { address: 'CreatorAcct1', authority: creator, rawBalance: '20000000000000', holderClass: 'wallet', evidence: 'verified' },
      { address: 'CreatorAcct2', authority: creator, rawBalance: '10000000000000', holderClass: 'wallet', evidence: 'verified' },
      { address: 'RetailAcct1', authority: 'RetailWallet1', rawBalance: '5000000000000', holderClass: 'wallet', evidence: 'verified' },
    ],
    creatorHoldings: { creator, creatorHeldRaw: '30000000000000', creatorHeldPctOfSupply: 3, evidence: 'observed' },
  });

  const conc = result.flags.find((f) => f.key === 'concentration');
  assert.ok(conc, 'concentration flag expected');
  assert.equal(conc.points, 25);
  assert.equal(conc.severity, 'high');
  assert.match(conc.detail.toLowerCase(), /creator/);
  assert.match(conc.detail, /85\.7/);
  assert.equal(result.score, 25);
  assert.equal(result.determinate, true);
  assert.deepEqual(result.indeterminateReasons, []);
});

test('Prompt 12 Test 2: HENG91 recorded facts (100% curve, float=0 -> concentration indeterminate, exit 810 >= 800)', () => {
  const result = scoreMint({
    ...baseFactsClean,
    supplyRaw: '1000000000000000',
    holderClasses: [
      { address: 'CurveVaultHeng', authority: 'CurvePdaHeng', rawBalance: '1000000000000000', holderClass: 'bonding-curve', evidence: 'verified' },
    ],
    creatorHoldings: { creator: '2tQbQGZZSX9CTGhozRTY6KLMCbdA8gCUTgvT3m7Ry4CD', creatorHeldRaw: '0', creatorHeldPctOfSupply: 0, evidence: 'observed' },
    exitProbe: { inputUsd: 1000, netOutUsd: 810.0, routesChecked: [{ route: 'pump-curve', disposition: 'probed', netOutUsd: 810.0 }], complete: true },
  });

  assert.equal(result.score, 0);
  assert.equal(result.determinate, false);
  assert.deepEqual(result.indeterminateReasons, ['concentration']);
  const flag = result.flags.find((f) => f.key === 'concentration-indeterminate');
  assert.ok(flag);
  assert.equal(flag.points, 0);
  assert.equal(flag.severity, 'low');
  assert.equal(result.flags.some((f) => f.key.startsWith('exit-depth')), false);
});

test('Prompt 12 Test 3: Kimchi-like recorded facts (75.3% whale, unresolved pool-vault not excluded, incomplete exit)', () => {
  const supply = 995_680_960_487_462n;
  const topWallet = 750_062_914_518_128n;
  const poolVault = 42_496_864_562_209n;
  const remaining = supply - topWallet - poolVault - 1_000_000_000_000n; // >=99% covered across 20 accounts
  const perHolder = remaining / 18n;
  const holders = [
    { address: 'TopWalletAcct', authority: 'TopWalletAuth', rawBalance: topWallet.toString(), holderClass: 'wallet', evidence: 'verified' },
    { address: 'PoolVaultAddr', authority: 'PoolAuthAddr', rawBalance: poolVault.toString(), holderClass: 'pool-vault', evidence: 'verified' },
    ...Array.from({ length: 18 }, (_, i) => ({
      address: `HolderAddr${i}`,
      authority: `HolderAuth${i}`,
      rawBalance: (i === 0 ? perHolder + (remaining % 18n) : perHolder).toString(),
      holderClass: 'wallet',
      evidence: 'verified',
    })),
  ];

  const result = scoreMint({
    ...baseFactsClean,
    supplyRaw: supply.toString(),
    holderClasses: holders,
    withdrawalControl: [{ venue: 'pumpswap', vault: 'PoolVaultAddr', status: 'unresolved', evidence: { reason: 'lp-evidence-unavailable' }, depth: null }],
    creatorHoldings: { creator: 'CreatorKimchi', creatorHeldRaw: '0', creatorHeldPctOfSupply: 0, evidence: 'observed' },
    exitProbe: { inputUsd: 1000, netOutUsd: null, routesChecked: [{ route: 'pumpswap', disposition: 'unsupported', reason: 'fee-rate-unavailable' }], complete: false, reason: 'fee-rate-unavailable' },
  });

  const conc = result.flags.find((f) => f.key === 'concentration');
  assert.ok(conc);
  assert.equal(conc.points, 25);
  assert.match(conc.detail.toLowerCase(), /largest authority/);
  assert.ok(result.flags.some((f) => f.key === 'exit-depth-indeterminate' && f.points === 0));
  assert.equal(result.score, 25);
  assert.equal(result.determinate, false);
  assert.deepEqual(result.indeterminateReasons, ['exit-depth']);
});

test('Prompt 12 Test 4: Pool-exclusion boundary (a: depth=10000 excluded; b: depth=9999; c: removable; d: concentrated)', () => {
  const mkVariant = (wcEntry) => scoreMint({
    ...baseFactsClean,
    supplyRaw: '1000',
    holderClasses: [
      { address: 'PoolV', authority: 'PoolAuth', rawBalance: '600', holderClass: 'pool-vault', evidence: 'verified' },
      { address: 'W1', authority: 'Wallet1', rawBalance: '200', holderClass: 'wallet', evidence: 'verified' },
      { address: 'W2', authority: 'Wallet2', rawBalance: '200', holderClass: 'wallet', evidence: 'verified' },
    ],
    withdrawalControl: [wcEntry],
  });

  // (a) Eligible with depthUsd === 10000 -> pool excluded; max wallet is 200/1000 = 20% -> whaleTier 6, top10 = 40% -> 0 -> score 6
  const a = mkVariant({ venue: 'raydium-amm-v4', vault: 'PoolV', status: 'verified-locked-beyond-7d', depth: { kind: 'constant-product', twoSided: true, depthUsd: 10000 } });
  assert.equal(a.flags.find((f) => f.key === 'concentration').points, 6);
  assert.equal(a.score, 6);
  assert.match(a.flags.find((f) => f.key === 'concentration').detail.toLowerCase(), /exclud/);

  // (b) depthUsd = 9999 (< 10000) -> NOT excluded; pool 600/1000 = 60% -> score 25
  const b = mkVariant({ venue: 'raydium-amm-v4', vault: 'PoolV', status: 'verified-locked-beyond-7d', depth: { kind: 'constant-product', twoSided: true, depthUsd: 9999 } });
  assert.equal(b.score, 25);

  // (c) status verified-removable -> NOT excluded -> score 25
  const c = mkVariant({ venue: 'raydium-amm-v4', vault: 'PoolV', status: 'verified-removable', depth: { kind: 'constant-product', twoSided: true, depthUsd: 50000 } });
  assert.equal(c.score, 25);

  // (d) depth kind concentrated -> NOT excluded -> score 25
  const d = mkVariant({ venue: 'orca-whirlpool', vault: 'PoolV', status: 'verified-locked-beyond-7d', depth: { kind: 'concentrated', twoSided: true, depthUsd: 50000 } });
  assert.equal(d.score, 25);
});

test('Prompt 12 Test 5: Tail bound (observed 8% -> 0 pts, unobserved pushes upper >= 10% -> concentration-tail indeterminate)', () => {
  const result = scoreMint({
    ...baseFactsClean,
    supplyRaw: '1000',
    holderClasses: [
      { address: 'A1', authority: 'W1', rawBalance: '80', holderClass: 'wallet', evidence: 'verified' },
      { address: 'A2', authority: 'W2', rawBalance: '80', holderClass: 'wallet', evidence: 'verified' },
      // Remaining 840 raw is unobserved
    ],
  });
  assert.equal(result.score, 0);
  assert.equal(result.determinate, false);
  assert.ok(result.indeterminateReasons.includes('concentration-tail'));
});

test('Prompt 12 Test 6: Legacy mode drops compound +20 (50% + 90% -> 25) and handles both-null percentages', () => {
  const compoundLegacy = scoreMint({
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    topHolderPct: 50,
    top10HolderPct: 90,
    holderCount: 100,
    supplyUi: 1000,
    programId: TOKEN_PROGRAM_ID,
    extensions: cleanExtensions,
    liquidity: { status: 'detected' },
  });
  assert.equal(compoundLegacy.score, 25);
  assert.equal(compoundLegacy.band, 'LOWER OBSERVED RISK');
  assert.equal(compoundLegacy.flags.some((f) => f.key === 'compound-concentration'), false);
  assert.equal(compoundLegacy.flags.find((f) => f.key === 'concentration')?.points, 25);
  assert.equal(compoundLegacy.determinate, false);
  assert.deepEqual(compoundLegacy.indeterminateReasons, ['exit-depth']);
  assert.equal(compoundLegacy.flags.some((f) => f.key === 'exit-depth-indeterminate'), false);

  const nullLegacy = scoreMint({
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    topHolderPct: null,
    top10HolderPct: null,
    holderCount: null,
    supplyUi: 1000,
    programId: TOKEN_PROGRAM_ID,
    extensions: cleanExtensions,
    liquidity: { status: 'detected' },
  });
  assert.equal(nullLegacy.score, 0);
  assert.deepEqual(nullLegacy.indeterminateReasons, ['concentration', 'exit-depth']);
});

test('Prompt 12 Test 7: Class 1 gates (BLOCK @ 0) and transfer-fee tiers unchanged in float and legacy modes', () => {
  const floatFee = {
    ...baseFactsClean,
    supplyRaw: '1000',
    holderClasses: [{ address: 'W1', authority: 'Auth1', rawBalance: '50', holderClass: 'wallet', evidence: 'verified' }],
    programId: TOKEN_2022_PROGRAM_ID,
    extensions: { ...cleanExtensions, hasTransferFee: true, effectiveFeeBasisPoints: 500, effectiveFeeRateBps: 500, transferFeeConfigAuthority: 'FeeAuth1' },
  };
  const legacyFee = {
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    topHolderPct: 5,
    top10HolderPct: 5,
    holderCount: 1,
    supplyUi: 1,
    programId: TOKEN_2022_PROGRAM_ID,
    extensions: floatFee.extensions,
    liquidity: { status: 'detected' },
  };
  assert.equal(scoreMint(floatFee).score, 15); // 10 (5% fee) + 5 (fee auth)
  assert.equal(scoreMint(legacyFee).score, 15);

  for (const [field, expectedKey] of [
    ['mintAuthorityActive', 'mint-authority'],
    ['freezeAuthorityActive', 'freeze-authority'],
  ]) {
    for (const sample of [floatFee, legacyFee]) {
      const res = scoreMint({ ...sample, [field]: true });
      assert.equal(res.gate, 'BLOCK');
      assert.ok(res.gatesFired.includes(field));
      assert.equal(res.flags.find((f) => f.key === expectedKey).points, 0);
    }
  }
});

test('Prompt 12 Test 8: Determinate clean case + exit-depth-weak (<800 -> +10)', () => {
  const clean = scoreMint({
    ...baseFactsClean,
    supplyRaw: '1000',
    holderClasses: Array.from({ length: 20 }, (_, i) => ({
      address: `A${i}`,
      authority: `W${i}`,
      rawBalance: '50', // 5% each -> 0 points, 100% observed
      holderClass: 'wallet',
      evidence: 'verified',
    })),
  });
  assert.equal(clean.score, 0);
  assert.equal(clean.determinate, true);
  assert.deepEqual(clean.indeterminateReasons, []);
  assert.equal(clean.flags.length, 0);

  const weakExit = scoreMint({
    ...baseFactsClean,
    supplyRaw: '1000',
    holderClasses: Array.from({ length: 20 }, (_, i) => ({
      address: `A${i}`,
      authority: `W${i}`,
      rawBalance: '50',
      holderClass: 'wallet',
      evidence: 'verified',
    })),
    exitProbe: { inputUsd: 1000, netOutUsd: 799.5, routesChecked: [{ route: 'pump-curve', disposition: 'probed', netOutUsd: 799.5 }], complete: true },
  });
  assert.equal(weakExit.score, 10);
  assert.equal(weakExit.determinate, true);
  assert.equal(weakExit.flags.find((f) => f.key === 'exit-depth-weak')?.severity, 'medium');
  assert.equal(weakExit.flags.find((f) => f.key === 'exit-depth-weak')?.points, 10);
});

test('Prompt 12 Part A: fetchMintFacts outputs supplyRaw and attaches computed depth to verified pool-vault withdrawalControl entries', async () => {
  const poolAmm = JSON.parse(fs.readFileSync(new URL('./fixtures/step1/venue-raydium-amm-v4.json', import.meta.url), 'utf8'));
  const coinVault = 'DQyrAcCrDXQ7NeoqGgDCZwBvWDcYmFCjSb9JtteuvPpz';
  const pcVault = 'HLmqeL62xR1QoZ1HKKbXRrdN1p3phKpxRMb2VVopvBBz';
  const lpMint = '8HoQnePLqPj4M7PUDzfw8e3Ymdwgc7NLGnaTUapubyvu';
  const lpAcct = randomOnCurvePubkey();
  const lpOwner = randomOnCurvePubkey();

  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const { method, params } = body;
    let result;
    if (method === 'getAccountInfo') {
      result = { context: { slot: 200 }, value: { owner: TOKEN_PROGRAM_ID, data: { program: 'spl-token', parsed: { type: 'mint', info: { supply: '1000000000', decimals: 6, mintAuthority: null, freezeAuthority: null } } } } };
    } else if (method === 'getTokenSupply') {
      result = { context: { slot: 200 }, value: { amount: '1000000000', decimals: 6 } };
    } else if (method === 'getTokenLargestAccounts') {
      result = params[0] === lpMint
        ? { context: { slot: 200 }, value: [{ address: lpAcct, amount: '1000000000' }] }
        : { context: { slot: 200 }, value: [{ address: pcVault, amount: '400000000' }] };
    } else if (method === 'getMultipleAccounts') {
      result = {
        context: { slot: 201 },
        value: params[0].map((a) => {
          if (a === poolAmm.address) return { lamports: 1, owner: VENUES['raydium-amm-v4'].programId, data: [poolAmm.base64, 'base64'] };
          if (a === coinVault) return { owner: TOKEN_PROGRAM_ID, data: { program: 'spl-token', parsed: { info: { mint: WSOL, owner: RAYDIUM_AMM_AUTHORITY, tokenAmount: { amount: '100000000000', decimals: 9 } } } } };
          if (a === pcVault) return { owner: TOKEN_PROGRAM_ID, data: { program: 'spl-token', parsed: { info: { mint: USDC, owner: RAYDIUM_AMM_AUTHORITY, tokenAmount: { amount: '5000000000', decimals: 6 } } } } }; // $5,000 USDC -> 2x = $10,000 depth
          if (a === lpAcct) {
            const b = Buffer.alloc(165);
            Buffer.from(base58Decode(lpMint)).copy(b, 0);
            Buffer.from(base58Decode(lpOwner)).copy(b, 32);
            b.writeBigUInt64LE(1_000_000_000n, 64);
            return { lamports: 1, owner: TOKEN_PROGRAM_ID, data: [b.toString('base64'), 'base64'] };
          }
          return null;
        }),
      };
    } else if (method === 'getTokenAccountsByOwner') {
      result = { context: { slot: 202 }, value: [] };
    } else if (method === 'getProgramAccounts') {
      const [prog, cfg] = params;
      result = (prog === VENUES['raydium-amm-v4'].programId && cfg?.filters?.[0]?.memcmp?.offset === 432)
        ? [{ pubkey: poolAmm.address, account: { owner: prog, data: [Buffer.from([6, 0, 0, 0, 0, 0, 0, 0]).toString('base64'), 'base64'] } }]
        : [];
    } else if (method === 'getSignaturesForAddress') {
      result = [];
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    const facts = await fetchMintFacts(USDC, 'mainnet-beta', { solPriceUsd: 150 });
    assert.equal(facts.supplyRaw, '1000000000');
    assert.deepEqual(facts.withdrawalControl[0].depth, {
      kind: 'constant-product',
      twoSided: true,
      depthUsd: 10000,
    });
  } finally {
    globalThis.fetch = prevFetch;
  }
});
