// Failing-first unit tests for Prompt 11 (facts layer only: solana.js + chain/custody.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { fetchMintFacts } from '../src/lib/solana.js';
import { scoreMint } from '../src/lib/risk.js';
import {
  deriveBondingCurveAddress,
  PUMP_CURVE_ACCOUNT_SIZE,
  PUMP_PROGRAM_ID,
  JUPITER_LOCK_PROGRAM_ID,
  JUPITER_ESCROW_ACCOUNT_SIZE,
  VENUES,
} from '../src/lib/chain/layouts.js';
import { base58Decode, base58Encode, findProgramAddress, isOnCurve } from '../src/lib/chain/pda.js';

const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const INCINERATOR = '1nc1nerator11111111111111111111111111111111';
const RAYDIUM_AMM_AUTHORITY = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1';
const WSOL = 'So11111111111111111111111111111111111111112';

const fxStep1 = (name) => JSON.parse(fs.readFileSync(new URL('./fixtures/step1/' + name, import.meta.url), 'utf8'));
const fxStep5 = (name) => JSON.parse(fs.readFileSync(new URL('./fixtures/step5/' + name, import.meta.url), 'utf8'));

function randomOnCurvePubkey() {
  for (;;) {
    const { publicKey } = generateKeyPairSync('ed25519');
    const der = publicKey.export({ format: 'der', type: 'spki' });
    const raw = der.subarray(der.length - 32);
    if (isOnCurve(raw)) return base58Encode(raw);
  }
}

function deriveAta(owner, mint, tokenProgram = TOKEN_PROGRAM_ID) {
  return findProgramAddress(
    [base58Decode(owner), base58Decode(tokenProgram), base58Decode(mint)],
    ATA_PROGRAM_ID,
  ).address;
}

const PUMP_CURVE_DISC = Buffer.from('17b7f83760d8ac60', 'hex');

function buildPumpCurveBase64({
  virtualTokenReserves,
  virtualSolReserves,
  realTokenReserves,
  realSolReserves = 0n,
  tokenTotalSupply = 1_000_000_000_000_000n,
  complete = false,
  creator,
  isMayhemMode = false,
}) {
  const buf = Buffer.alloc(PUMP_CURVE_ACCOUNT_SIZE);
  PUMP_CURVE_DISC.copy(buf, 0);
  buf.writeBigUInt64LE(virtualTokenReserves, 8);
  buf.writeBigUInt64LE(virtualSolReserves, 16);
  buf.writeBigUInt64LE(realTokenReserves, 24);
  buf.writeBigUInt64LE(realSolReserves, 32);
  buf.writeBigUInt64LE(tokenTotalSupply, 40);
  buf[48] = complete ? 1 : 0;
  Buffer.from(base58Decode(creator)).copy(buf, 49);
  buf[81] = isMayhemMode ? 1 : 0;
  return buf.toString('base64');
}

function buildPumpSwapPoolBase64({ baseMint, quoteMint, lpMint, baseVault, quoteVault, lpSupply = 1_000_000_000n }) {
  const buf = Buffer.alloc(301);
  // poolBaseTokenAccount@139, poolQuoteTokenAccount@171, lpSupply@203, baseMint@43, quoteMint@75, lpMint@107
  // Matches PUMP_SWAP offsets in src/lib/chain/layouts.js.
  Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]).copy(buf, 0);
  Buffer.from(base58Decode(baseMint)).copy(buf, 43);
  Buffer.from(base58Decode(quoteMint)).copy(buf, 75);
  Buffer.from(base58Decode(lpMint)).copy(buf, 107);
  Buffer.from(base58Decode(baseVault)).copy(buf, 139);
  Buffer.from(base58Decode(quoteVault)).copy(buf, 171);
  buf.writeBigUInt64LE(lpSupply, 203);
  return buf.toString('base64');
}

function buildDbcPoolBase64({ config, creator, baseMint, baseVault, quoteVault, baseReserve = 500n, quoteReserve = 500n, isMigrated = 0 }) {
  const buf = Buffer.alloc(424);
  Buffer.from([213, 224, 5, 209, 98, 69, 119, 92]).copy(buf, 0);
  Buffer.from(base58Decode(config)).copy(buf, 72);
  Buffer.from(base58Decode(creator)).copy(buf, 104);
  Buffer.from(base58Decode(baseMint)).copy(buf, 136);
  Buffer.from(base58Decode(baseVault)).copy(buf, 168);
  Buffer.from(base58Decode(quoteVault)).copy(buf, 200);
  buf.writeBigUInt64LE(baseReserve, 232);
  buf.writeBigUInt64LE(quoteReserve, 240);
  buf[305] = isMigrated;
  return buf.toString('base64');
}

function buildDbcConfigBase64(quoteMint = WSOL) {
  const buf = Buffer.alloc(1048);
  Buffer.from(base58Decode(quoteMint)).copy(buf, 8);
  return buf.toString('base64');
}

function parsedMintAccount({
  supply,
  decimals = 6,
  owner = TOKEN_PROGRAM_ID,
  mintAuthority = null,
  freezeAuthority = null,
  transferFee = null,
}) {
  const extensions = [];
  if (transferFee) {
    extensions.push({ extension: 'transferFeeConfig', state: transferFee });
  }
  return {
    lamports: 1461600,
    owner,
    executable: false,
    rentEpoch: 0,
    space: 82,
    data: {
      program: owner === TOKEN_2022_PROGRAM_ID ? 'spl-token-2022' : 'spl-token',
      parsed: {
        info: {
          decimals,
          freezeAuthority,
          isInitialized: true,
          mintAuthority,
          supply: String(supply),
          ...(owner === TOKEN_2022_PROGRAM_ID ? { extensions } : {}),
        },
        type: 'mint',
      },
      space: 82,
    },
  };
}

function parsedTokenAccount({ mint, owner, amount, programId = TOKEN_PROGRAM_ID }) {
  return {
    lamports: 2039280,
    owner: programId,
    executable: false,
    rentEpoch: 0,
    space: 165,
    data: {
      program: programId === TOKEN_2022_PROGRAM_ID ? 'spl-token-2022' : 'spl-token',
      parsed: {
        info: {
          mint,
          owner,
          state: 'initialized',
          tokenAmount: { amount: String(amount), decimals: 6, uiAmount: Number(amount) / 1e6 },
        },
        type: 'account',
      },
      space: 165,
    },
  };
}

function installRpcStub(handler) {
  const calls = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    if (body && body.jsonrpc === '2.0') {
      calls.push({ url, method: body.method, params: body.params });
      const result = await handler(body.method, body.params, url);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected non-RPC fetch in test: ${url}`);
  };
  return { calls, restore: () => { globalThis.fetch = prevFetch; } };
}

test('Prompt 11: genuine live curve fixture (HENG91) + split authority aggregation + call budget + shadow signatures', async () => {
  const mint = 'HENG91gT9yNRoa3J3z8jmi6AExKKQ7eNgt6w2VGT3rxN';
  const creator = '2tQbQGZZSX9CTGhozRTY6KLMCbdA8gCUTgvT3m7Ry4CD';
  const { address: curvePda } = deriveBondingCurveAddress(mint);
  const curveVaultAta = deriveAta(curvePda, mint, TOKEN_2022_PROGRAM_ID);
  const walletA = randomOnCurvePubkey();
  const walletB = randomOnCurvePubkey();
  const acctA1 = deriveAta(walletA, mint, TOKEN_2022_PROGRAM_ID);
  const acctA2 = randomOnCurvePubkey(); // second token account held by walletA
  const acctCreator = deriveAta(creator, mint, TOKEN_2022_PROGRAM_ID);
  const lookalikePda = findProgramAddress([Buffer.from('fake'), base58Decode(mint)], PUMP_PROGRAM_ID).address;
  const acctUnknownProg = deriveAta(lookalikePda, mint, TOKEN_2022_PROGRAM_ID);

  const mintSupply = 1_000_000_000_000_000n;
  const realTokenReserves = 793_100_000_000_000n;
  const vaultBalance = 1_000_000_000_000_000n; // exact live observed diff = +206_900_000_000_000n
  const curveBase64 = buildPumpCurveBase64({
    virtualTokenReserves: 1_073_000_000_000_000n,
    virtualSolReserves: 30_000_000_070n,
    realTokenReserves,
    tokenTotalSupply: 1_000_000_000_000_000n,
    complete: false,
    creator,
    isMayhemMode: false,
  });

  const largestList = [
    { address: curveVaultAta, amount: vaultBalance.toString() },
    { address: acctA1, amount: '30000000000000' },
    { address: acctCreator, amount: '20000000000000' },
    { address: acctA2, amount: '15000000000000' },
    { address: acctUnknownProg, amount: '5000000000000' },
    { address: randomOnCurvePubkey(), amount: '0' }, // unreadable -> unresolved
  ];
  const tokenInfos = {
    [curveVaultAta]: parsedTokenAccount({ mint, owner: curvePda, amount: vaultBalance, programId: TOKEN_2022_PROGRAM_ID }),
    [acctA1]: parsedTokenAccount({ mint, owner: walletA, amount: '30000000000000', programId: TOKEN_2022_PROGRAM_ID }),
    [acctCreator]: parsedTokenAccount({ mint, owner: creator, amount: '20000000000000', programId: TOKEN_2022_PROGRAM_ID }),
    [acctA2]: parsedTokenAccount({ mint, owner: walletA, amount: '15000000000000', programId: TOKEN_2022_PROGRAM_ID }),
    [acctUnknownProg]: parsedTokenAccount({ mint, owner: lookalikePda, amount: '5000000000000', programId: TOKEN_2022_PROGRAM_ID }),
  };
  const sigs = [{ signature: '5SigFake111111111111111111111111111111111111', slot: 500000100 }];

  const { calls, restore } = installRpcStub(async (method, params) => {
    if (method === 'getAccountInfo') {
      return { context: { slot: 500000100 }, value: parsedMintAccount({ supply: mintSupply, decimals: 6, owner: TOKEN_2022_PROGRAM_ID }) };
    }
    if (method === 'getTokenSupply') {
      return { context: { slot: 500000100 }, value: { amount: mintSupply.toString(), decimals: 6, uiAmount: 1e9 } };
    }
    if (method === 'getTokenLargestAccounts') {
      return { context: { slot: 500000100 }, value: largestList };
    }
    if (method === 'getMultipleAccounts') {
      const [addrs] = params;
      return {
        context: { slot: 500000123 },
        value: addrs.map((a) => {
          if (a === curvePda) {
            return { lamports: 123, owner: PUMP_PROGRAM_ID, executable: false, space: PUMP_CURVE_ACCOUNT_SIZE, data: [curveBase64, 'base64'] };
          }
          return tokenInfos[a] ?? null;
        }),
      };
    }
    if (method === 'getSignaturesForAddress') return sigs;
    if (method === 'getProgramAccounts') return [];
    throw new Error(`unexpected rpc method ${method}`);
  });

  try {
    const facts = await fetchMintFacts(mint, 'mainnet-beta', { solPriceUsd: 150 });

    // Call budget checks:
    const largestCalls = calls.filter((c) => c.method === 'getTokenLargestAccounts');
    assert.equal(largestCalls.length, 1);
    assert.equal(largestCalls[0].params[0], mint);
    const multiCalls = calls.filter((c) => c.method === 'getMultipleAccounts');
    // Batch A (holder accounts + curvePda) + Pool Batch 1 (checking lookalikePda off-curve candidate) -> 2 calls (<= 3 cap)
    assert.equal(multiCalls.length, 2, 'should issue Batch A + at most 1 pool batch for non-curve candidate PDA');
    assert.ok(multiCalls[0].params[0].includes(curvePda));

    // Observation slot + shadow signatures:
    assert.equal(facts.observationSlot, 500000123);
    assert.deepEqual(facts.shadowSignatures, sigs);

    // Classification:
    const byAddr = Object.fromEntries(facts.holderClasses.map((h) => [h.address, h]));
    assert.equal(byAddr[curveVaultAta].holderClass, 'bonding-curve');
    assert.equal(byAddr[curveVaultAta].evidence, 'verified');
    assert.equal(byAddr[curveVaultAta].authority, curvePda);
    assert.equal(byAddr[curveVaultAta].rawBalance, vaultBalance.toString());
    assert.equal(byAddr[acctA1].holderClass, 'wallet');
    assert.equal(byAddr[acctA1].evidence, 'verified');
    assert.equal(byAddr[acctUnknownProg].holderClass, 'program');
    assert.equal(byAddr[largestList[5].address].holderClass, 'unresolved');
    assert.equal(byAddr[largestList[5].address].evidence, 'unresolved');

    // Authority aggregation: walletA holds acctA1 + acctA2 = 45_000_000_000_000
    const aggWalletA = facts.authorityBalances.find((a) => a.authority === walletA);
    assert.deepEqual(aggWalletA, { authority: walletA, rawBalance: '45000000000000', accountCount: 2 });
    // Sorted descending:
    assert.equal(facts.authorityBalances[0].authority, curvePda);

    // Creator holdings:
    assert.equal(facts.creatorHoldings.creator, creator);
    assert.equal(facts.creatorHoldings.creatorHeldRaw, '20000000000000');
    assert.equal(facts.creatorHoldings.creatorHeldPctOfSupply, 2);
    assert.equal(facts.creatorHoldings.evidence, 'observed');

    // Exit probe (30 SOL virtual reserve = $4500 @ $150/SOL; $1000 sale gives ~$810 after slippage + 1% fee):
    assert.equal(facts.exitProbe.inputUsd, 1000);
    assert.equal(facts.exitProbe.complete, true);
    assert.ok(facts.exitProbe.netOutUsd > 750 && facts.exitProbe.netOutUsd < 850);
    const curveRoute = facts.exitProbe.routesChecked.find((r) => r.route === 'pump-curve');
    assert.equal(curveRoute.disposition, 'probed');
  } finally {
    restore();
  }
});

test('Prompt 11: Mayhem curve fixture (CL4D72) classifies bonding-curve/verified above nominal 1B curve.tokenTotalSupply, and fails if > mintSupply', async () => {
  const mint = 'CL4D72rojUYxytPxjNb5fa4cJB9KaKWgHxJtsf3ypump';
  const creator = 'AqdspKTG4RuHye3bLMsFNNtaHmmR23yQBM4PsLM6cgtJ';
  const { address: curvePda } = deriveBondingCurveAddress(mint);
  const curveVaultAta = deriveAta(curvePda, mint, TOKEN_2022_PROGRAM_ID);

  const buildHarness = ({ mintSupply, realTokenReserves, vaultBalance }) => {
    const curveBase64 = buildPumpCurveBase64({
      virtualTokenReserves: 1_270_558_436_805_555n,
      virtualSolReserves: 252_476_309n,
      realTokenReserves,
      tokenTotalSupply: 1_000_000_000_000_000n,
      complete: false,
      creator,
      isMayhemMode: true,
    });
    return installRpcStub(async (method, params) => {
      if (method === 'getAccountInfo') {
        return { context: { slot: 500000200 }, value: parsedMintAccount({ supply: mintSupply, decimals: 6, owner: TOKEN_2022_PROGRAM_ID }) };
      }
      if (method === 'getTokenSupply') {
        return { context: { slot: 500000200 }, value: { amount: mintSupply.toString(), decimals: 6 } };
      }
      if (method === 'getTokenLargestAccounts') {
        return { context: { slot: 500000200 }, value: [{ address: curveVaultAta, amount: vaultBalance.toString() }] };
      }
      if (method === 'getMultipleAccounts') {
        return {
          context: { slot: 500000201 },
          value: params[0].map((a) => (
            a === curvePda
              ? { lamports: 1, owner: PUMP_PROGRAM_ID, executable: false, space: PUMP_CURVE_ACCOUNT_SIZE, data: [curveBase64, 'base64'] }
              : parsedTokenAccount({ mint, owner: curvePda, amount: vaultBalance, programId: TOKEN_2022_PROGRAM_ID })
          )),
        };
      }
      if (method === 'getSignaturesForAddress') return [];
      if (method === 'getProgramAccounts') return [];
      throw new Error(`unexpected ${method}`);
    });
  };

  // Case 1: Live Mayhem values — vaultBalance (1.197B) > curve.tokenTotalSupply (1B), <= mintSupply (2B) -> verified
  let stub = buildHarness({
    mintSupply: 2_000_000_000_000_000n,
    realTokenReserves: 990_658_436_805_555n,
    vaultBalance: 1_197_558_436_805_555n,
  });
  try {
    const facts = await fetchMintFacts(mint, 'mainnet-beta', { solPriceUsd: 150 });
    assert.equal(facts.holderClasses[0].holderClass, 'bonding-curve');
    assert.equal(facts.holderClasses[0].evidence, 'verified');
    // Zero pool candidates -> strictly 1 getMultipleAccounts call (holder + curvePda batch)
    assert.equal(stub.calls.filter((c) => c.method === 'getMultipleAccounts').length, 1);
  } finally {
    stub.restore();
  }

  // Case 2: Balance above mintSupply -> NOT verified
  stub = buildHarness({
    mintSupply: 1_000_000_000_000_000n,
    realTokenReserves: 900_000_000_000_000n,
    vaultBalance: 1_106_900_000_000_000n,
  });
  try {
    const facts = await fetchMintFacts(mint, 'mainnet-beta', { solPriceUsd: 150 });
    assert.notEqual(facts.holderClasses[0].holderClass, 'bonding-curve');
    assert.equal(facts.holderClasses[0].holderClass, 'program');
    assert.equal(facts.holderClasses[0].evidence, 'partial');
  } finally {
    stub.restore();
  }
});

test('Prompt 11: completed curve, balance mismatch, and lookalike PDA are NEVER classified bonding-curve', async () => {
  const mint = randomOnCurvePubkey();
  const creator = randomOnCurvePubkey();
  const { address: curvePda } = deriveBondingCurveAddress(mint);
  const curveVaultAta = deriveAta(curvePda, mint);
  const lookalikePda = findProgramAddress([Buffer.from('lookalike'), base58Decode(mint)], PUMP_PROGRAM_ID).address;
  const lookalikeVault = deriveAta(lookalikePda, mint);

  const runCase = async ({ curveParams, accountAddr, accountOwner, accountBalance }) => {
    const curveBase64 = buildPumpCurveBase64(curveParams);
    const { restore } = installRpcStub(async (method, params) => {
      if (method === 'getAccountInfo') return { context: { slot: 10 }, value: parsedMintAccount({ supply: 1_000_000_000_000_000n }) };
      if (method === 'getTokenSupply') return { context: { slot: 10 }, value: { amount: '1000000000000000', decimals: 6 } };
      if (method === 'getTokenLargestAccounts') return { context: { slot: 10 }, value: [{ address: accountAddr, amount: String(accountBalance) }] };
      if (method === 'getMultipleAccounts') {
        return {
          context: { slot: 11 },
          value: params[0].map((a) => (
            a === curvePda || a === lookalikePda
              ? { lamports: 1, owner: PUMP_PROGRAM_ID, executable: false, space: PUMP_CURVE_ACCOUNT_SIZE, data: [curveBase64, 'base64'] }
              : parsedTokenAccount({ mint, owner: accountOwner, amount: accountBalance })
          )),
        };
      }
      if (method === 'getSignaturesForAddress') return [];
      if (method === 'getProgramAccounts') return [];
      throw new Error(`unexpected ${method}`);
    });
    try {
      return await fetchMintFacts(mint, 'mainnet-beta', { solPriceUsd: 150 });
    } finally {
      restore();
    }
  };

  // Completed curve -> program / partial / curve-complete
  const graduated = await runCase({
    curveParams: { virtualTokenReserves: 0n, virtualSolReserves: 0n, realTokenReserves: 0n, complete: true, creator },
    accountAddr: curveVaultAta,
    accountOwner: curvePda,
    accountBalance: 206_900_000_000_000n,
  });
  assert.equal(graduated.holderClasses[0].holderClass, 'program');
  assert.equal(graduated.holderClasses[0].evidence, 'partial');
  assert.equal(graduated.holderClasses[0].reason, 'curve-complete');
  assert.equal(graduated.exitProbe.complete, false);

  // Balance mismatch (off by 1 from realTokenReserves + 206.9M)
  const mismatch = await runCase({
    curveParams: { virtualTokenReserves: 1_073_000_000_000_000n, virtualSolReserves: 30_000_000_000n, realTokenReserves: 700_000_000_000_000n, complete: false, creator },
    accountAddr: curveVaultAta,
    accountOwner: curvePda,
    accountBalance: 906_900_000_000_001n,
  });
  assert.equal(mismatch.holderClasses[0].holderClass, 'program');
  assert.equal(mismatch.holderClasses[0].evidence, 'partial');

  // Lookalike PDA vault (valid curve layout & balance formula, wrong address / authority)
  const lookalike = await runCase({
    curveParams: { virtualTokenReserves: 1_073_000_000_000_000n, virtualSolReserves: 30_000_000_000n, realTokenReserves: 700_000_000_000_000n, complete: false, creator },
    accountAddr: lookalikeVault,
    accountOwner: lookalikePda,
    accountBalance: 906_900_000_000_000n,
  });
  assert.notEqual(lookalike.holderClasses[0].holderClass, 'bonding-curve');
  assert.equal(lookalike.holderClasses[0].holderClass, 'program');
});

test('Prompt 11: creator resolution — missing not-observed, known zero measured, options.creator override, conflict, two-account sum', async () => {
  const mint = randomOnCurvePubkey();
  const creatorOnChain = randomOnCurvePubkey();
  const creatorOverride = randomOnCurvePubkey();
  const dbcCreatorDiff = randomOnCurvePubkey();
  const dbcPool = findProgramAddress([Buffer.from('dbc'), base58Decode(mint)], VENUES['meteora-dbc'].programId).address;
  const dbcVaultBase = deriveAta('FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM', mint);
  const dbcVaultQuote = deriveAta('FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM', WSOL);
  const dbcConfig = findProgramAddress([Buffer.from('cfg')], VENUES['meteora-dbc'].programId).address;
  const { address: curvePda } = deriveBondingCurveAddress(mint);

  const runCreatorScenario = async ({ hasCurve, curveCreator, hasDbc, dbcCreator, holders, options = {} }) => {
    const curveBase64 = hasCurve
      ? buildPumpCurveBase64({ virtualTokenReserves: 1_000_000n, virtualSolReserves: 1_000_000n, realTokenReserves: 100n, complete: true, creator: curveCreator })
      : null;
    const dbcBase64 = hasDbc
      ? buildDbcPoolBase64({ config: dbcConfig, creator: dbcCreator, baseMint: mint, baseVault: dbcVaultBase, quoteVault: dbcVaultQuote })
      : null;
    const dbcConfigB64 = buildDbcConfigBase64(WSOL);

    const { restore } = installRpcStub(async (method, params) => {
      if (method === 'getAccountInfo') return { context: { slot: 1 }, value: parsedMintAccount({ supply: 1_000_000n }) };
      if (method === 'getTokenSupply') return { context: { slot: 1 }, value: { amount: '1000000', decimals: 6 } };
      if (method === 'getTokenLargestAccounts') return { context: { slot: 1 }, value: holders.map((h) => ({ address: h.address, amount: h.amount })) };
      if (method === 'getMultipleAccounts') {
        const [addrs] = params;
        return {
          context: { slot: 2 },
          value: addrs.map((a) => {
            if (a === curvePda && curveBase64) return { lamports: 1, owner: PUMP_PROGRAM_ID, data: [curveBase64, 'base64'] };
            if (a === dbcPool && dbcBase64) return { lamports: 1, owner: VENUES['meteora-dbc'].programId, data: [dbcBase64, 'base64'] };
            if (a === dbcConfig && hasDbc) return { lamports: 1, owner: VENUES['meteora-dbc'].programId, data: [dbcConfigB64, 'base64'] };
            if (a === dbcVaultBase) return parsedTokenAccount({ mint, owner: 'FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM', amount: '500000' });
            if (a === dbcVaultQuote) return parsedTokenAccount({ mint: WSOL, owner: 'FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM', amount: '500000' });
            const h = holders.find((x) => x.address === a);
            return h ? parsedTokenAccount({ mint, owner: h.owner, amount: h.amount }) : null;
          }),
        };
      }
      if (method === 'getSignaturesForAddress') return [];
      if (method === 'getProgramAccounts') return [];
      throw new Error(`unexpected ${method}`);
    });
    try {
      return await fetchMintFacts(mint, 'mainnet-beta', { solPriceUsd: 150, ...options });
    } finally {
      restore();
    }
  };

  // 1. No creator source -> not-observed, all fields null
  const noSource = await runCreatorScenario({
    hasCurve: false,
    hasDbc: false,
    holders: [{ address: randomOnCurvePubkey(), owner: randomOnCurvePubkey(), amount: '250000' }],
  });
  assert.deepEqual(noSource.creatorHoldings, { creator: null, creatorHeldRaw: null, creatorHeldPctOfSupply: null, evidence: 'not-observed' });

  // 2. Creator known via curve, 0 matches -> measured zero
  const zeroHeld = await runCreatorScenario({
    hasCurve: true,
    curveCreator: creatorOnChain,
    hasDbc: false,
    holders: [{ address: randomOnCurvePubkey(), owner: randomOnCurvePubkey(), amount: '250000' }],
  });
  assert.deepEqual(zeroHeld.creatorHoldings, { creator: creatorOnChain, creatorHeldRaw: '0', creatorHeldPctOfSupply: 0, evidence: 'observed' });

  // 3. Creator holding via TWO token accounts -> exact sum
  const twoAccts = await runCreatorScenario({
    hasCurve: true,
    curveCreator: creatorOnChain,
    hasDbc: false,
    holders: [
      { address: randomOnCurvePubkey(), owner: creatorOnChain, amount: '120000' },
      { address: randomOnCurvePubkey(), owner: creatorOnChain, amount: '80000' },
    ],
  });
  assert.deepEqual(twoAccts.creatorHoldings, { creator: creatorOnChain, creatorHeldRaw: '200000', creatorHeldPctOfSupply: 20, evidence: 'observed' });

  // 4. Conflicting on-chain sources (curve creator != dbc creator) -> conflict
  const conflict = await runCreatorScenario({
    hasCurve: true,
    curveCreator: creatorOnChain,
    hasDbc: true,
    dbcCreator: dbcCreatorDiff,
    holders: [{ address: dbcVaultBase, owner: 'FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM', amount: '500000' }],
    options: { candidatePools: [dbcPool] },
  });
  assert.deepEqual(conflict.creatorHoldings, { creator: null, creatorHeldRaw: null, creatorHeldPctOfSupply: null, evidence: 'conflict' });

  // 5. options.creator overrides on-chain
  const overridden = await runCreatorScenario({
    hasCurve: true,
    curveCreator: creatorOnChain,
    hasDbc: false,
    holders: [{ address: randomOnCurvePubkey(), owner: creatorOverride, amount: '50000' }],
    options: { creator: creatorOverride },
  });
  assert.deepEqual(overridden.creatorHoldings, { creator: creatorOverride, creatorHeldRaw: '50000', creatorHeldPctOfSupply: 5, evidence: 'observed' });
});

test('Prompt 11: pool-vault verification, LP withdrawal control cap (<= 2 LP calls), and unsupported exit routes', async () => {
  const jupActive = fxStep5('live-ammv4-jupiter-lock-active-pool.json');
  const poolAmm = fxStep1('venue-raydium-amm-v4.json');
  const poolPump = fxStep1('venue-pumpswap.json');

  // Build a token mint that participates in 3 verified pool-vaults (two pumpswap + one raydium-amm-v4)
  // to test BOTH pool-vault classification AND the max-2 getTokenLargestAccounts(lpMint) cap!
  const targetMint = randomOnCurvePubkey();
  const mkLpMint = () => randomOnCurvePubkey();
  const lpBurned = mkLpMint();
  const lpRemovable = mkLpMint();
  const lpThirdCapped = mkLpMint();

  const pool1 = findProgramAddress([Buffer.from('p1')], VENUES.pumpswap.programId).address;
  const vault1Base = deriveAta(pool1, targetMint);
  const vault1Quote = deriveAta(pool1, WSOL);
  const pool1B64 = buildPumpSwapPoolBase64({ baseMint: targetMint, quoteMint: WSOL, lpMint: lpBurned, baseVault: vault1Base, quoteVault: vault1Quote });

  const pool2 = findProgramAddress([Buffer.from('p2')], VENUES.pumpswap.programId).address;
  const vault2Base = deriveAta(pool2, targetMint);
  const vault2Quote = deriveAta(pool2, WSOL);
  const pool2B64 = buildPumpSwapPoolBase64({ baseMint: targetMint, quoteMint: WSOL, lpMint: lpRemovable, baseVault: vault2Base, quoteVault: vault2Quote });

  const pool3 = findProgramAddress([Buffer.from('p3')], VENUES.pumpswap.programId).address;
  const vault3Base = deriveAta(pool3, targetMint);
  const vault3Quote = deriveAta(pool3, WSOL);
  const pool3B64 = buildPumpSwapPoolBase64({ baseMint: targetMint, quoteMint: WSOL, lpMint: lpThirdCapped, baseVault: vault3Base, quoteVault: vault3Quote });

  const plainLpHolder = randomOnCurvePubkey();
  const lpBurnAcct = randomOnCurvePubkey();
  const lpPlainAcct = randomOnCurvePubkey();

  const { calls, restore } = installRpcStub(async (method, params) => {
    if (method === 'getAccountInfo') return { context: { slot: 100 }, value: parsedMintAccount({ supply: 1_000_000_000n }) };
    if (method === 'getTokenSupply') {
      const m = params[0];
      if (m === targetMint) return { context: { slot: 100 }, value: { amount: '1000000000', decimals: 6 } };
      return { context: { slot: 100 }, value: { amount: '1000000', decimals: 6 } };
    }
    if (method === 'getTokenLargestAccounts') {
      const m = params[0];
      if (m === targetMint) {
        return {
          context: { slot: 100 },
          value: [
            { address: vault1Base, amount: '300000000' },
            { address: vault2Base, amount: '200000000' },
            { address: vault3Base, amount: '100000000' },
          ],
        };
      }
      if (m === lpBurned) return { context: { slot: 100 }, value: [{ address: lpBurnAcct, amount: '1000000' }] };
      if (m === lpRemovable) return { context: { slot: 100 }, value: [{ address: lpPlainAcct, amount: '1000000' }] };
      throw new Error(`should never call getTokenLargestAccounts for ${m}`);
    }
    if (method === 'getMultipleAccounts') {
      const [addrs] = params;
      return {
        context: { slot: 101 },
        value: addrs.map((a) => {
          if (a === vault1Base) return parsedTokenAccount({ mint: targetMint, owner: pool1, amount: '300000000' });
          if (a === vault1Quote) return parsedTokenAccount({ mint: WSOL, owner: pool1, amount: '5000000000' });
          if (a === vault2Base) return parsedTokenAccount({ mint: targetMint, owner: pool2, amount: '200000000' });
          if (a === vault2Quote) return parsedTokenAccount({ mint: WSOL, owner: pool2, amount: '4000000000' });
          if (a === vault3Base) return parsedTokenAccount({ mint: targetMint, owner: pool3, amount: '100000000' });
          if (a === vault3Quote) return parsedTokenAccount({ mint: WSOL, owner: pool3, amount: '3000000000' });
          if (a === pool1) return { lamports: 1, owner: VENUES.pumpswap.programId, data: [pool1B64, 'base64'] };
          if (a === pool2) return { lamports: 1, owner: VENUES.pumpswap.programId, data: [pool2B64, 'base64'] };
          if (a === pool3) return { lamports: 1, owner: VENUES.pumpswap.programId, data: [pool3B64, 'base64'] };
          if (a === lpBurnAcct) {
            const b = Buffer.alloc(165);
            Buffer.from(base58Decode(lpBurned)).copy(b, 0);
            Buffer.from(base58Decode(INCINERATOR)).copy(b, 32);
            b.writeBigUInt64LE(1_000_000n, 64);
            return { lamports: 1, owner: TOKEN_PROGRAM_ID, data: [b.toString('base64'), 'base64'] };
          }
          if (a === lpPlainAcct) {
            const b = Buffer.alloc(165);
            Buffer.from(base58Decode(lpRemovable)).copy(b, 0);
            Buffer.from(base58Decode(plainLpHolder)).copy(b, 32);
            b.writeBigUInt64LE(1_000_000n, 64);
            return { lamports: 1, owner: TOKEN_PROGRAM_ID, data: [b.toString('base64'), 'base64'] };
          }
          return null;
        }),
      };
    }
    if (method === 'getTokenAccountsByOwner') {
      const [owner, filter] = params;
      if (owner === INCINERATOR && filter?.mint === lpBurned) {
        return {
          context: { slot: 102 },
          value: [{
            pubkey: lpBurnAcct,
            account: { data: { parsed: { info: { owner: INCINERATOR, tokenAmount: { amount: '1000000' } } } } },
          }],
        };
      }
      return { context: { slot: 102 }, value: [] };
    }
    if (method === 'getProgramAccounts') return [];
    if (method === 'getSignaturesForAddress') return [];
    throw new Error(`unexpected ${method}`);
  });

  try {
    const facts = await fetchMintFacts(targetMint, 'mainnet-beta', { solPriceUsd: 150 });
    assert.ok(facts.holderClasses.every((h) => h.holderClass === 'pool-vault' && h.evidence === 'verified'));

    // Budget check: 1 target largest + <= 2 LP largest = <= 3 total, and at most 2 for LP!
    const largestCalls = calls.filter((c) => c.method === 'getTokenLargestAccounts');
    assert.equal(largestCalls.filter((c) => c.params[0] === targetMint).length, 1);
    const lpLargestCalls = largestCalls.filter((c) => c.params[0] !== targetMint);
    assert.equal(lpLargestCalls.length, 2);
    assert.deepEqual(lpLargestCalls.map((c) => c.params[0]), [lpBurned, lpRemovable]);

    // Withdrawal control statuses: pool1 burned (>7d equivalent), pool2 removable, pool3 capped -> unresolved
    const wc1 = facts.withdrawalControl.find((w) => w.vault === vault1Base);
    const wc2 = facts.withdrawalControl.find((w) => w.vault === vault2Base);
    const wc3 = facts.withdrawalControl.find((w) => w.vault === vault3Base);
    assert.equal(wc1.venue, 'pumpswap');
    assert.equal(wc1.status, 'verified-locked-beyond-7d');
    assert.equal(wc2.status, 'verified-removable');
    assert.equal(wc3.status, 'unresolved');

    // Pool routes in exitProbe -> unsupported / fee-rate-unavailable; no probed curve -> complete: false
    assert.equal(facts.exitProbe.complete, false);
    assert.equal(facts.exitProbe.netOutUsd, null);
    assert.ok(facts.exitProbe.routesChecked.some((r) => r.route === 'pumpswap' && r.disposition === 'unsupported' && r.reason === 'fee-rate-unavailable'));
    assert.ok(jupActive && poolAmm && poolPump);
  } finally {
    restore();
  }

  // Also verify shared-authority raydium-amm-v4 pool-vault classification from recorded fixture + GPA discovery.
  const lpPlainAcctAmm = randomOnCurvePubkey();
  const lpPlainOwnerAmm = randomOnCurvePubkey();
  const ammLpMint = '8HoQnePLqPj4M7PUDzfw8e3Ymdwgc7NLGnaTUapubyvu';
  const ammStub = installRpcStub(async (method, params) => {
    const coinMint = 'So11111111111111111111111111111111111111112';
    const pcMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const coinVault = 'DQyrAcCrDXQ7NeoqGgDCZwBvWDcYmFCjSb9JtteuvPpz';
    const pcVault = 'HLmqeL62xR1QoZ1HKKbXRrdN1p3phKpxRMb2VVopvBBz';
    if (method === 'getAccountInfo') return { context: { slot: 200 }, value: parsedMintAccount({ supply: 1_000_000_000n }) };
    if (method === 'getTokenSupply') return { context: { slot: 200 }, value: { amount: '1000000000', decimals: 6 } };
    if (method === 'getTokenLargestAccounts') {
      if (params[0] === ammLpMint) return { context: { slot: 200 }, value: [{ address: lpPlainAcctAmm, amount: '1000000000' }] };
      return { context: { slot: 200 }, value: [{ address: pcVault, amount: '400000000' }] };
    }
    if (method === 'getMultipleAccounts') {
      return {
        context: { slot: 201 },
        value: params[0].map((a) => {
          if (a === poolAmm.address) return { lamports: 1, owner: VENUES['raydium-amm-v4'].programId, data: [poolAmm.base64, 'base64'] };
          if (a === coinVault) return parsedTokenAccount({ mint: coinMint, owner: RAYDIUM_AMM_AUTHORITY, amount: '100000000000' });
          if (a === pcVault) return parsedTokenAccount({ mint: pcMint, owner: RAYDIUM_AMM_AUTHORITY, amount: '400000000' });
          if (a === lpPlainAcctAmm) {
            const b = Buffer.alloc(165);
            Buffer.from(base58Decode(ammLpMint)).copy(b, 0);
            Buffer.from(base58Decode(lpPlainOwnerAmm)).copy(b, 32);
            b.writeBigUInt64LE(1_000_000_000n, 64);
            return { lamports: 1, owner: TOKEN_PROGRAM_ID, data: [b.toString('base64'), 'base64'] };
          }
          return null;
        }),
      };
    }
    if (method === 'getTokenAccountsByOwner') return { context: { slot: 202 }, value: [] };
    if (method === 'getProgramAccounts') {
      const [prog, cfg] = params;
      if (prog === VENUES['raydium-amm-v4'].programId && cfg?.filters?.[0]?.memcmp?.offset === 432) {
        return [{ pubkey: poolAmm.address, account: { owner: prog, data: [Buffer.from([6, 0, 0, 0, 0, 0, 0, 0]).toString('base64'), 'base64'] } }];
      }
      return [];
    }
    if (method === 'getSignaturesForAddress') return [];
    throw new Error(`unexpected ${method}`);
  });
  try {
    const ammFacts = await fetchMintFacts('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'mainnet-beta', { solPriceUsd: 150 });
    assert.equal(ammFacts.holderClasses[0].holderClass, 'pool-vault');
    assert.equal(ammFacts.holderClasses[0].evidence, 'verified');
    assert.equal(ammFacts.holderClasses[0].authority, RAYDIUM_AMM_AUTHORITY);
    assert.equal(ammFacts.withdrawalControl[0].venue, 'raydium-amm-v4');
    assert.equal(ammFacts.withdrawalControl[0].status, 'verified-removable');
  } finally {
    ammStub.restore();
  }
});

test('Prompt 11: exitProbe hand-computed Token-2022 transfer-fee curve sale + price-unavailable + unsupported pool coexistence + failed read', async () => {
  // Hand workings:
  // solPriceUsd = 100
  // vToken = 1_000_000_000_000_000n (1e9 UI tokens @ decimals=6)
  // vSol   = 100_000_000_000n (100 SOL)
  // Spot price per UI token: (100 SOL * $100) / 1e9 tokens = $10,000 / 1e9 = $0.00001 / UI token
  // dxRaw = floor(1000 / 0.00001) UI = 100_000_000 UI = 100_000_000_000_000n raw units
  // Token-2022 transferFee: feeBps = 200 (2%), maximumFee = 5_000_000_000_000n
  //   ceil(100_000_000_000_000 * 200 / 10000) = 2_000_000_000_000n <= 5_000_000_000_000n -> fee = 2_000_000_000_000n
  //   dxEff = 98_000_000_000_000n
  // dyGross = (100_000_000_000n * 98_000_000_000_000n) / (1_000_000_000_000_000n + 98_000_000_000_000n)
  //         = 9_800_000_000_000_000_000_000_000n / 1_098_000_000_000_000n
  //         = 8_925_318_761n lamports
  // Quote fee = 100 bps (1%) assumed-fee -> netLamports = 8_925_318_761 * 0.99 = 8_836_065_573.39
  // netOutUsd = 8_836_065_573.39 / 1e9 * 100 = 883.606557339 USD
  const EXPECTED_NET_OUT_USD = 883.606557339;

  const mint = randomOnCurvePubkey();
  const creator = randomOnCurvePubkey();
  const { address: curvePda } = deriveBondingCurveAddress(mint);
  const curveVaultAta = deriveAta(curvePda, mint, TOKEN_2022_PROGRAM_ID);
  const curveBase64 = buildPumpCurveBase64({
    virtualTokenReserves: 1_000_000_000_000_000n,
    virtualSolReserves: 100_000_000_000n,
    realTokenReserves: 793_100_000_000_000n,
    tokenTotalSupply: 1_000_000_000_000_000n,
    complete: false,
    creator,
  });

  const makeHandler = ({ failBatch = false, includeRaydiumPool = false } = {}) => async (method, params) => {
    if (method === 'getAccountInfo') {
      return {
        context: { slot: 50 },
        value: parsedMintAccount({
          supply: 1_000_000_000_000_000n,
          decimals: 6,
          owner: TOKEN_2022_PROGRAM_ID,
          transferFee: {
            olderTransferFee: { epoch: '1', maximumFee: '5000000000000', transferFeeBasisPoints: 200 },
            newerTransferFee: { epoch: '9999', maximumFee: '5000000000000', transferFeeBasisPoints: 200 },
          },
        }),
      };
    }
    if (method === 'getTokenSupply') return { context: { slot: 50 }, value: { amount: '1000000000000000', decimals: 6 } };
    if (method === 'getEpochInfo') return { epoch: 10 };
    if (method === 'getTokenLargestAccounts') return { context: { slot: 50 }, value: [{ address: curveVaultAta, amount: '1000000000000000' }] };
    if (method === 'getMultipleAccounts') {
      if (failBatch) throw new Error('RPC batch down');
      return {
        context: { slot: 51 },
        value: params[0].map((a) => (
          a === curvePda
            ? { lamports: 1, owner: PUMP_PROGRAM_ID, data: [curveBase64, 'base64'] }
            : parsedTokenAccount({ mint, owner: curvePda, amount: '1000000000000000', programId: TOKEN_2022_PROGRAM_ID })
        )),
      };
    }
    if (method === 'getProgramAccounts') {
      const [prog, cfg] = params;
      if (includeRaydiumPool && prog === VENUES['raydium-amm-v4'].programId && cfg?.filters?.[0]?.memcmp?.offset === 400) {
        return [{
          pubkey: 'PoolRay111111111111111111111111111111111111',
          account: { owner: prog, data: [Buffer.from([6, 0, 0, 0, 0, 0, 0, 0]).toString('base64'), 'base64'] },
        }];
      }
      return [];
    }
    if (method === 'getSignaturesForAddress') return [];
    throw new Error(`unexpected ${method}`);
  };

  // 1. Hand-computed curve + coexisting unsupported pool -> complete: true within max(0.5%, $1)
  let stub = installRpcStub(makeHandler({ includeRaydiumPool: true }));
  try {
    const facts = await fetchMintFacts(mint, 'mainnet-beta', { solPriceUsd: 100 });
    assert.equal(facts.exitProbe.complete, true);
    const tol = Math.max(EXPECTED_NET_OUT_USD * 0.005, 1);
    assert.ok(Math.abs(facts.exitProbe.netOutUsd - EXPECTED_NET_OUT_USD) <= tol, `got ${facts.exitProbe.netOutUsd} vs ${EXPECTED_NET_OUT_USD}`);
    const pumpRoute = facts.exitProbe.routesChecked.find((r) => r.route === 'pump-curve');
    assert.equal(pumpRoute.disposition, 'probed');
    const rayRoute = facts.exitProbe.routesChecked.find((r) => r.route === 'raydium-amm-v4');
    assert.equal(rayRoute.disposition, 'unsupported');
    assert.equal(rayRoute.reason, 'fee-rate-unavailable');
  } finally {
    stub.restore();
  }

  // 2. Price unavailable -> incomplete with reason price-unavailable
  stub = installRpcStub(makeHandler());
  try {
    const facts = await fetchMintFacts(mint, 'mainnet-beta', {});
    assert.equal(facts.exitProbe.complete, false);
    assert.equal(facts.exitProbe.netOutUsd, null);
    assert.equal(facts.exitProbe.reason, 'price-unavailable');
  } finally {
    stub.restore();
  }

  // 3. Batch read failure -> fail closed cleanly (never crashes scan), unresolved custody, exitProbe complete: false
  stub = installRpcStub(makeHandler({ failBatch: true }));
  try {
    const facts = await fetchMintFacts(mint, 'mainnet-beta', { solPriceUsd: 100 });
    assert.equal(facts.holderClasses[0].holderClass, 'unresolved');
    assert.equal(facts.holderClasses[0].evidence, 'unresolved');
    assert.equal(facts.observationSlot, null);
    assert.equal(facts.exitProbe.complete, false);
  } finally {
    stub.restore();
  }
});

test('Prompt 12 Ruling 2: scoreMint separates legacy mode (oldFacts) from float mode (extendedFacts)', () => {
  const oldFacts = {
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    topHolderPct: 12.5,
    top10HolderPct: 35.0,
    top20HolderPct: 45.0,
    slot: 123456,
    holderCount: 20,
    holderCountIsFloor: true,
    supplyUi: 1000000000,
    programId: TOKEN_PROGRAM_ID,
    extensions: {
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
    },
    liquidity: { status: 'detected', poolCount: 1, lpStatus: 'not-checked', venues: { raydiumAmmV4: 1 } },
  };
  const legacyRes = scoreMint(oldFacts);
  assert.equal(legacyRes.score, 6);
  assert.equal(legacyRes.band, 'LOWER OBSERVED RISK');
  assert.equal(legacyRes.gate, null);
  assert.deepEqual(legacyRes.gatesFired, []);
  assert.equal(legacyRes.flags.length, 1);
  assert.equal(legacyRes.flags[0].key, 'concentration');
  assert.equal(legacyRes.flags[0].severity, 'low');
  assert.equal(legacyRes.flags[0].points, 6);
  assert.equal(legacyRes.determinate, false);
  assert.deepEqual(legacyRes.indeterminateReasons, ['exit-depth']);

  const extendedFacts = {
    ...oldFacts,
    holderClasses: [{ address: 'A', authority: 'B', rawBalance: '100', holderClass: 'wallet', evidence: 'verified' }],
    authorityBalances: [{ authority: 'B', rawBalance: '100', accountCount: 1 }],
    creatorHoldings: { creator: 'C', creatorHeldRaw: '0', creatorHeldPctOfSupply: 0, evidence: 'observed' },
    exitProbe: { inputUsd: 1000, netOutUsd: null, routesChecked: [], complete: false, reason: 'no-probed-routes' },
    withdrawalControl: [],
    shadowSignatures: [],
    observationSlot: 123457,
  };
  const floatRes = scoreMint(extendedFacts);
  assert.equal(floatRes.score, 0);
  assert.equal(floatRes.band, 'LOWER OBSERVED RISK');
  assert.equal(floatRes.gate, null);
  assert.deepEqual(floatRes.gatesFired, []);
  assert.equal(floatRes.determinate, false);
  assert.deepEqual(floatRes.indeterminateReasons, ['concentration', 'exit-depth']);
  assert.ok(floatRes.flags.some((f) => f.key === 'concentration-indeterminate' && f.points === 0));
  assert.ok(floatRes.flags.some((f) => f.key === 'exit-depth-indeterminate' && f.points === 0));
});
