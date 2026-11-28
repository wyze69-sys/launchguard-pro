// Step 5 — LP burn/lock evidence (prep §1(a), §10.2, §A.1, §A.3).
// Offline tests replaying recorded live fixtures
// (test/fixtures/step5/*.json, recorded 2026-11-28 via the localhost
// Helius proxy; see validation/step5-lp-evidence.md) plus synthetic
// escrow fixtures for the §1(a) failure modes:
//   - expired lock counted as locked
//   - escrow balance only partly restricted
//   - double-counting across buckets
//   - LP moved to an unknown venue (lands in unclassified)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  classifyLpEvidence,
  fetchLpEvidence,
  decodeSplTokenAccount,
  basisPointsOf,
  percentString,
  incineratorWording,
  lpApplicability,
  INCINERATOR_ADDRESS,
} from '../src/lib/venues/lp.js';
import {
  decodeJupiterVestingEscrow,
  deriveJupiterEscrowAddress,
  JUPITER_LOCK_PROGRAM_ID,
  JUPITER_ESCROW_DISCRIMINATOR,
} from '../src/lib/chain/layouts.js';
import { base58Decode } from '../src/lib/chain/pda.js';

const fx5 = (name) => JSON.parse(fs.readFileSync(new URL('./fixtures/step5/' + name, import.meta.url), 'utf8'));
const fx1 = (name) => JSON.parse(fs.readFileSync(new URL('./fixtures/step1/' + name, import.meta.url), 'utf8'));

const WALLET = 'Dv4dmtFuUeJSuVVZmbQo9Jr2hgDCAKg21JqF1n3uJ2ji'; // plain wallet (step-1 escrow recipient/creator)
const WALLET2 = '8EoJZuhoFBwGii6fFXtCTpS7eTKErnQLyTk94WfngKXG'; // step-1 escrow base (plain address)
const LP_MINT_SYNTH = '517nQ2mkVbZRrjngGfKUDkFrfsyQHY4XkDv2ukkf3EDg';

// Stub transport replaying a recorded fixture's raw RPC results.
function stubTransport(fx) {
  return {
    async call(method, params) {
      switch (method) {
        case 'getTokenSupply': return fx.calls.getTokenSupply;
        case 'getTokenLargestAccounts': return fx.calls.getTokenLargestAccounts;
        case 'getMultipleAccounts': return fx.calls.getMultipleAccounts;
        case 'getProgramAccounts': return fx.calls.jupiterEscrows;
        case 'getTokenAccountsByOwner': {
          const owner = params[0];
          if (owner === INCINERATOR_ADDRESS) return fx.calls.incineratorAccounts;
          return fx.calls.escrowVaults[owner] ?? { context: { slot: 0 }, value: [] };
        }
        default: throw new Error('unexpected method ' + method);
      }
    },
  };
}

// Build a synthetic 296-byte Jupiter Lock VestingEscrow account.
function makeEscrowBase64({
  tokenMint, recipient = WALLET, creator = WALLET, base = WALLET2,
  cliffTime = 1_700_000_000n, frequency = 31_536_000n, cliffUnlockAmount = 0n,
  amountPerPeriod = 0n, numberOfPeriod = 0n, totalClaimedAmount = 0n, cancelledAt = 0n,
}) {
  const buf = Buffer.alloc(296, 0);
  Buffer.from(JUPITER_ESCROW_DISCRIMINATOR, 'hex').copy(buf, 0);
  base58Decode(recipient).copy(buf, 8);
  base58Decode(tokenMint).copy(buf, 40);
  base58Decode(creator).copy(buf, 72);
  base58Decode(base).copy(buf, 104);
  buf.writeBigUInt64LE(BigInt(cliffTime), 144);
  buf.writeBigUInt64LE(BigInt(frequency), 152);
  buf.writeBigUInt64LE(BigInt(cliffUnlockAmount), 160);
  buf.writeBigUInt64LE(BigInt(amountPerPeriod), 168);
  buf.writeBigUInt64LE(BigInt(numberOfPeriod), 176);
  buf.writeBigUInt64LE(BigInt(totalClaimedAmount), 184);
  buf.writeBigUInt64LE(BigInt(cliffTime), 192);
  buf.writeBigUInt64LE(BigInt(cancelledAt), 200);
  return buf.toString('base64');
}

const NOW = 1_750_000_000; // 2025-06-15, fixed "now" for synthetic cases

// ===========================================================================
// Live fixture replay — AMM v4 SOL/USDC pool (full fetch path)
// ===========================================================================

test('live AMM v4 SOL/USDC: buckets sum exactly to current supply, unclassified always shown', async () => {
  const fx = fx5('live-ammv4-sol-usdc.json');
  const ev = await fetchLpEvidence(stubTransport(fx), {
    venue: 'raydium-amm-v4',
    pool: fx.pool,
    lpMint: fx.decodedPool.lpMint,
    vaults: [fx.decodedPool.poolCoinTokenAccount, fx.decodedPool.poolPcTokenAccount],
    poolOrigin: 'direct-pool-creation',
    nowSeconds: NOW,
  });
  assert.equal(ev.applicable, true);
  assert.equal(ev.supply.raw, fx.calls.getTokenSupply.value.amount);
  assert.equal(ev.sumCheck.equalsSupply, true);
  assert.equal(ev.sumCheck.bucketsRawSum, ev.supply.raw);
  // Unclassified is always shown and here is honestly large (holders
  // beyond the top-20 largest list are unobserved by design).
  assert.ok('unclassified' in ev.buckets);
  assert.equal(ev.buckets.unclassified.alwaysShown, true);
  assert.ok(BigInt(ev.buckets.unclassified.raw) > 0n);
  // Incinerator wording rule, verbatim shape, even at 0%.
  assert.equal(
    ev.buckets.incineratorHeld.wording,
    `${ev.buckets.incineratorHeld.percent}% of outstanding LP supply is held by the incinerator address (the ecosystem's burn convention)`,
  );
  assert.ok(!JSON.stringify(ev).includes('original issuance was burned'));
  // Plain holders listed individually, sorted descending.
  const holders = ev.buckets.plainWallets.holders;
  assert.ok(holders.length > 0);
  for (let i = 1; i < holders.length; i++) {
    assert.ok(BigInt(holders[i - 1].raw) >= BigInt(holders[i].raw));
  }
  // §A.3: per-call slots recorded with a span.
  assert.ok(ev.slots.span);
  assert.equal(ev.slots.slotSpan, ev.slots.span[1] - ev.slots.span[0]);
  const methods = ev.slots.calls.map((c) => c.method);
  assert.ok(methods.includes('getTokenSupply') && methods.includes('getTokenLargestAccounts'));
  // Coverage complete on the recorded path.
  assert.equal(ev.coverage.tokenSupply, true);
  assert.equal(ev.coverage.largestAccounts, true);
  assert.equal(ev.coverage.incineratorAccounts, true);
  assert.equal(ev.coverage.jupiterLockEscrows, true);
  assert.deepEqual(ev.coverage.errors, []);
  // §A.1: withdrawal control is its own finding line.
  assert.equal(ev.withdrawalControl.finding, 'lp-withdrawal-control');
  assert.equal(ev.withdrawalControl.separateFindingLine, true);
  assert.equal(ev.withdrawalControl.mergedWithPoolHeldSupplyOrDepth, false);
});

test('live AMM v4 SOL/USDC: token-account decode of largest accounts matches the largest list', () => {
  const fx = fx5('live-ammv4-sol-usdc.json');
  const largest = fx.calls.getTokenLargestAccounts.value;
  const infos = fx.calls.getMultipleAccounts.value;
  let checked = 0;
  largest.forEach((entry, i) => {
    const decoded = decodeSplTokenAccount(infos[i].data[0]);
    assert.ok(decoded);
    assert.equal(decoded.mint, fx.decodedPool.lpMint);
    assert.equal(decoded.amount.toString(), entry.amount);
    checked++;
  });
  assert.equal(checked, 20);
});

// ===========================================================================
// Live fixture replay — the Step-1 Jupiter Lock pool, lock now EXPIRED
// ===========================================================================

test('live Jupiter-lock pool: expired escrow is NOT locked; its LP lands in unclassified', async () => {
  const fx = fx5('live-ammv4-jupiter-lock-pool.json');
  const ev = await fetchLpEvidence(stubTransport(fx), {
    venue: 'raydium-amm-v4',
    pool: fx.pool,
    lpMint: fx.decodedPool.lpMint,
    poolOrigin: 'direct-pool-creation',
    // real "now" at recording time (2026-11-28) — after the escrow's
    // 2026-03-05 final unlock
    nowSeconds: Math.floor(Date.parse(fx.recordedAt) / 1000),
  });
  assert.equal(ev.buckets.locked.raw, '0');
  assert.equal(ev.expiredLocks.length, 1);
  assert.equal(ev.expiredLocks[0].escrow, '9kZXWCLA1keSCfQKjxXEdcdWgvgvqNz2Zwodq2CtBjGE');
  assert.equal(ev.expiredLocks[0].status, 'expired');
  // The whole supply sits in that escrow's vault account; none of it is
  // locked, none of it is a plain wallet (owner is the escrow PDA).
  assert.equal(ev.buckets.unclassified.percent, '100.00');
  assert.equal(ev.buckets.plainWallets.raw, '0');
  assert.equal(ev.sumCheck.equalsSupply, true);
  assert.ok(ev.facts.some((f) => f.key === 'lp-lock-expired'));
  assert.ok(!ev.signalCandidates.some((s) => s.key === 'lp-lock-expiring-within-30-days'));
});

// ===========================================================================
// Step-1 escrow fixture: the locked path, evaluated as-of its window
// ===========================================================================

test('step-1 escrow fixture: active lock counts in full from escrow state; majority long-locked is a positive fact, not a flag', () => {
  const escrowFx = fx1('jupiter-lock-escrow.json');
  const decoded = decodeJupiterVestingEscrow(escrowFx.base64);
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4',
    pool: '6SEsUo9J1AuAJMWRhuXWuxS77saZLPcLPUeHwk1PeyQv',
    lpMint: LP_MINT_SYNTH,
    supplyRaw: decoded.totalLockedAmount, // whole supply sat in the vault (live-verified in step 5)
    decimals: 9,
    accounts: [
      { address: 'BrqokiN1gbEKNQ3PvsrXzet1vFrixx7nyACRwXQagKAM', owner: escrowFx.address, amountRaw: decoded.totalLockedAmount },
    ],
    escrows: [{ address: escrowFx.address, owner: JUPITER_LOCK_PROGRAM_ID, dataBase64: escrowFx.base64 }],
    nowSeconds: NOW, // 2025-06-15: after cliff (2025-03-05), >6 months before final unlock (2026-03-05)
  });
  assert.equal(ev.buckets.locked.raw, decoded.totalLockedAmount.toString());
  assert.equal(ev.buckets.locked.percent, '100.00');
  assert.equal(ev.buckets.unclassified.raw, '0');
  assert.equal(ev.locksAll[0].status, 'active');
  assert.equal(ev.locksAll[0].locker, 'jupiter-lock');
  // Majority locked beyond 6 months → risk reduction as ABSENCE of LP
  // flags plus a positive fact row; no LP signal candidate is raised.
  assert.equal(ev.riskReduction.applies, true);
  assert.equal(ev.riskReduction.expression, 'absence-of-lp-flags-plus-positive-fact');
  assert.ok(ev.facts.some((f) => f.key === 'lp-majority-burned-or-long-locked' && f.positive === true));
  assert.ok(!ev.signalCandidates.some((s) => s.key.startsWith('lp-')));
  assert.equal(ev.withdrawalControl.assessment, 'majority-not-withdrawable-by-any-single-party');
});

test('step-1 escrow fixture at a post-unlock "now": expired, not locked (failure mode 1)', () => {
  const escrowFx = fx1('jupiter-lock-escrow.json');
  const decoded = decodeJupiterVestingEscrow(escrowFx.base64);
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4',
    pool: '6SEsUo9J1AuAJMWRhuXWuxS77saZLPcLPUeHwk1PeyQv',
    lpMint: LP_MINT_SYNTH,
    supplyRaw: decoded.totalLockedAmount,
    accounts: [
      { address: 'BrqokiN1gbEKNQ3PvsrXzet1vFrixx7nyACRwXQagKAM', owner: escrowFx.address, amountRaw: decoded.totalLockedAmount },
    ],
    escrows: [{ address: escrowFx.address, owner: JUPITER_LOCK_PROGRAM_ID, dataBase64: escrowFx.base64 }],
    nowSeconds: Number(decoded.finalUnlockTime) + 1,
  });
  assert.equal(ev.buckets.locked.raw, '0');
  assert.equal(ev.expiredLocks.length, 1);
  assert.equal(ev.buckets.unclassified.percent, '100.00');
});

// ===========================================================================
// §1(a) failure modes — synthetic fixtures
// ===========================================================================

test('failure mode: escrow balance only partly restricted — locked amount comes from escrow state, excess is unclassified', () => {
  // Escrow state restricts 400 of the 1,000 units in its vault account.
  const escrowAddr = deriveJupiterEscrowAddress(WALLET2).address;
  const data = makeEscrowBase64({ tokenMint: LP_MINT_SYNTH, cliffUnlockAmount: 100n, amountPerPeriod: 300n, numberOfPeriod: 1n, cliffTime: BigInt(NOW + 1000), frequency: 31_536_000n });
  const ev = classifyLpEvidence({
    venue: 'raydium-cpmm',
    pool: 'synthetic',
    lpMint: LP_MINT_SYNTH,
    supplyRaw: 1000n,
    accounts: [{ address: 'VaultAcct1', owner: escrowAddr, amountRaw: 1000n }],
    escrows: [{ address: escrowAddr, owner: JUPITER_LOCK_PROGRAM_ID, dataBase64: data }],
    nowSeconds: NOW,
  });
  assert.equal(ev.buckets.locked.raw, '400');
  assert.equal(ev.buckets.unclassified.raw, '600');
  assert.ok(ev.buckets.unclassified.accounts.some((a) => a.reason === 'escrow-vault-balance-above-escrow-state-locked-amount'));
  assert.equal(ev.sumCheck.equalsSupply, true);
});

test('failure mode: double-counting — an account in the largest list AND the incinerator list AND as escrow vault is counted once', () => {
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4',
    pool: 'synthetic',
    lpMint: LP_MINT_SYNTH,
    supplyRaw: 1000n,
    accounts: [
      { address: 'IncAcct', owner: INCINERATOR_ADDRESS, amountRaw: 700n },
      { address: 'IncAcct', owner: INCINERATOR_ADDRESS, amountRaw: 700n }, // duplicate source entry
      { address: 'WalletAcct', owner: WALLET, amountRaw: 300n },
      { address: 'WalletAcct', owner: WALLET, amountRaw: 300n }, // duplicate source entry
    ],
    escrows: [],
    nowSeconds: NOW,
  });
  assert.equal(ev.buckets.incineratorHeld.raw, '700');
  assert.equal(ev.buckets.plainWallets.raw, '300');
  assert.equal(ev.buckets.unclassified.raw, '0');
  assert.equal(ev.sumCheck.equalsSupply, true);
  assert.deepEqual(ev.duplicateAccountsIgnored.sort(), ['IncAcct', 'WalletAcct']);
});

test('failure mode: LP in an unknown venue / unknown locker — off-curve owner with no decoded escrow lands in unclassified', () => {
  const unknownPda = deriveJupiterEscrowAddress(WALLET).address; // off-curve, but NO escrow state is provided for it
  const ev = classifyLpEvidence({
    venue: 'pumpswap',
    pool: 'synthetic',
    lpMint: LP_MINT_SYNTH,
    supplyRaw: 1000n,
    accounts: [
      { address: 'MysteryAcct', owner: unknownPda, amountRaw: 700n },
      { address: 'WalletAcct', owner: WALLET, amountRaw: 300n },
    ],
    escrows: [],
    nowSeconds: NOW,
  });
  assert.equal(ev.buckets.unclassified.raw, '700');
  assert.equal(ev.buckets.locked.raw, '0');
  assert.equal(ev.buckets.plainWallets.raw, '300');
  assert.ok(ev.buckets.unclassified.accounts.some((a) => a.reason.includes('off-curve')));
});

test('failure mode: escrow candidates that fail validation never count as locked', () => {
  const escrowAddr = deriveJupiterEscrowAddress(WALLET2).address;
  const good = makeEscrowBase64({ tokenMint: LP_MINT_SYNTH, cliffUnlockAmount: 500n, cliffTime: BigInt(NOW - 10), frequency: 31_536_000n });
  const wrongMint = makeEscrowBase64({ tokenMint: '8HoQnePLqPj4M7PUDzfw8e3Ymdwgc7NLGnaTUapubyvu', cliffUnlockAmount: 500n });
  const corrupt = Buffer.from(good, 'base64'); corrupt[0] ^= 0xff;
  const cases = [
    { escrows: [{ address: escrowAddr, owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', dataBase64: good }], reason: 'account-not-owned-by-jupiter-lock-program' },
    { escrows: [{ address: escrowAddr, owner: JUPITER_LOCK_PROGRAM_ID, dataBase64: corrupt.toString('base64') }], reason: 'escrow-decode-failed (size or discriminator mismatch)' },
    { escrows: [{ address: escrowAddr, owner: JUPITER_LOCK_PROGRAM_ID, dataBase64: wrongMint }], reason: 'escrow-names-a-different-mint' },
  ];
  for (const c of cases) {
    const ev = classifyLpEvidence({
      venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
      accounts: [{ address: 'VaultAcct', owner: escrowAddr, amountRaw: 500n }],
      escrows: c.escrows, nowSeconds: NOW,
    });
    assert.equal(ev.buckets.locked.raw, '0', c.reason);
    assert.ok(ev.rejectedEscrows.some((r) => r.reason === c.reason), c.reason);
  }
});

test('cancelled and fully-claimed escrows are not locked', () => {
  const escrowAddr = deriveJupiterEscrowAddress(WALLET2).address;
  const cancelled = makeEscrowBase64({ tokenMint: LP_MINT_SYNTH, cliffUnlockAmount: 500n, cancelledAt: 123n });
  const claimed = makeEscrowBase64({ tokenMint: LP_MINT_SYNTH, cliffUnlockAmount: 500n, totalClaimedAmount: 500n, cliffTime: BigInt(NOW - 10), frequency: 31_536_000n });
  for (const [data, status] of [[cancelled, 'cancelled'], [claimed, 'fully-claimed']]) {
    const ev = classifyLpEvidence({
      venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
      accounts: [{ address: 'VaultAcct', owner: escrowAddr, amountRaw: 500n }],
      escrows: [{ address: escrowAddr, owner: JUPITER_LOCK_PROGRAM_ID, dataBase64: data }],
      nowSeconds: NOW,
    });
    assert.equal(ev.buckets.locked.raw, '0', status);
    assert.equal(ev.locksAll[0].status, status);
    assert.equal(ev.buckets.unclassified.raw, '1000', status); // 500 vault + 500 unobserved
  }
});

test('escrow state above the vault balance is capped at the balance and flagged as a shortfall', () => {
  const escrowAddr = deriveJupiterEscrowAddress(WALLET2).address;
  const data = makeEscrowBase64({ tokenMint: LP_MINT_SYNTH, cliffUnlockAmount: 100n, amountPerPeriod: 800n, numberOfPeriod: 1n, cliffTime: BigInt(NOW - 10), frequency: 31_536_000n });
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [{ address: 'VaultAcct', owner: escrowAddr, amountRaw: 300n }],
    escrows: [{ address: escrowAddr, owner: JUPITER_LOCK_PROGRAM_ID, dataBase64: data }],
    nowSeconds: NOW,
  });
  assert.equal(ev.buckets.locked.raw, '300');
  assert.equal(ev.locksAll[0].balanceShortfall, true);
  assert.equal(ev.sumCheck.equalsSupply, true);
});

// ===========================================================================
// §1(a) indicative weighting, recorded as data
// ===========================================================================

test('majority of LP in a single plain wallet → high Class-2 signal candidate + withdrawal-control line naming the wallet', () => {
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [
      { address: 'WhaleAcct', owner: WALLET, amountRaw: 600n },
      { address: 'SmallAcct', owner: WALLET2, amountRaw: 400n },
    ],
    escrows: [], nowSeconds: NOW,
  });
  const cand = ev.signalCandidates.find((s) => s.key === 'lp-majority-single-plain-wallet');
  assert.ok(cand);
  assert.equal(cand.class, 2);
  assert.equal(cand.indicativeWeight, 'high');
  assert.equal(cand.evidence.owner, WALLET);
  assert.equal(ev.withdrawalControl.assessment, 'single-plain-wallet-controls-majority');
  assert.equal(ev.withdrawalControl.controller, WALLET);
});

test('lock expiring within 30 days → medium Class-2 signal candidate', () => {
  const escrowAddr = deriveJupiterEscrowAddress(WALLET2).address;
  const data = makeEscrowBase64({
    tokenMint: LP_MINT_SYNTH, amountPerPeriod: 500n, numberOfPeriod: 1n,
    cliffTime: BigInt(NOW - 1000), frequency: 10n * 86400n + 1000n, // final unlock ≈ now + 10 days
  });
  const ev = classifyLpEvidence({
    venue: 'raydium-cpmm', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [{ address: 'VaultAcct', owner: escrowAddr, amountRaw: 500n }],
    escrows: [{ address: escrowAddr, owner: JUPITER_LOCK_PROGRAM_ID, dataBase64: data }],
    nowSeconds: NOW,
  });
  assert.equal(ev.buckets.locked.raw, '500');
  const cand = ev.signalCandidates.find((s) => s.key === 'lp-lock-expiring-within-30-days');
  assert.ok(cand);
  assert.equal(cand.indicativeWeight, 'medium');
});

test('majority incinerator-held → positive fact + risk reduction, wording rule holds verbatim', () => {
  const ev = classifyLpEvidence({
    venue: 'pumpswap', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    poolOrigin: 'bonding-curve-graduation',
    accounts: [
      { address: 'IncAcct', owner: INCINERATOR_ADDRESS, amountRaw: 800n },
      { address: 'WalletAcct', owner: WALLET, amountRaw: 200n },
    ],
    escrows: [], nowSeconds: NOW,
  });
  assert.equal(ev.buckets.incineratorHeld.percent, '80.00');
  assert.equal(
    ev.buckets.incineratorHeld.wording,
    "80.00% of outstanding LP supply is held by the incinerator address (the ecosystem's burn convention)",
  );
  assert.equal(incineratorWording('80.00'), ev.buckets.incineratorHeld.wording);
  assert.ok(!JSON.stringify(ev).includes('original issuance'));
  assert.equal(ev.riskReduction.applies, true);
  assert.ok(ev.facts.some((f) => f.key === 'lp-majority-burned-or-long-locked' && f.positive === true));
  assert.ok(!ev.signalCandidates.some((s) => s.key === 'lp-majority-single-plain-wallet'));
  // PumpSwap graduation venue fact is reported once detected.
  assert.ok(ev.facts.some((f) => f.key === 'pumpswap-graduation-lp-burn'));
});

test('pool origin is a first-class fact; direct creation is a signal candidate with the weight left unset, never invented', () => {
  const base = {
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 100n,
    accounts: [{ address: 'A', owner: WALLET, amountRaw: 100n }], escrows: [], nowSeconds: NOW,
  };
  const direct = classifyLpEvidence({ ...base, poolOrigin: 'direct-pool-creation' });
  assert.equal(direct.poolOrigin.value, 'direct-pool-creation');
  assert.equal(direct.poolOrigin.class, 2);
  const cand = direct.signalCandidates.find((s) => s.key === 'pool-origin-direct-creation');
  assert.ok(cand);
  assert.equal(cand.indicativeWeight, null);
  assert.ok(direct.facts.some((f) => f.key === 'pool-origin'));
  const grad = classifyLpEvidence({ ...base, poolOrigin: 'bonding-curve-graduation' });
  assert.ok(!grad.signalCandidates.some((s) => s.key === 'pool-origin-direct-creation'));
});

test('Raydium CPMM Burn & Earn fact appears only when incinerator-held LP is actually detected', () => {
  const base = { venue: 'raydium-cpmm', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 100n, escrows: [], nowSeconds: NOW };
  const withBurn = classifyLpEvidence({ ...base, accounts: [{ address: 'I', owner: INCINERATOR_ADDRESS, amountRaw: 10n }] });
  assert.ok(withBurn.facts.some((f) => f.key === 'raydium-cpmm-burn-and-earn'));
  const noBurn = classifyLpEvidence({ ...base, accounts: [{ address: 'W', owner: WALLET, amountRaw: 10n }] });
  assert.ok(!noBurn.facts.some((f) => f.key === 'raydium-cpmm-burn-and-earn'));
});

// ===========================================================================
// Concentrated venues: not applicable, never a number
// ===========================================================================

test('concentrated venues report "not applicable (position-based liquidity)" and make no RPC calls', async () => {
  for (const venue of ['orca-whirlpool', 'raydium-clmm', 'meteora-dlmm', 'meteora-damm-v2']) {
    assert.deepEqual(lpApplicability(venue), { applicable: false, reason: 'not applicable (position-based liquidity)' });
    const transport = { async call() { throw new Error('must not be called'); } };
    const ev = await fetchLpEvidence(transport, { venue, pool: 'synthetic', lpMint: LP_MINT_SYNTH });
    assert.equal(ev.applicable, false);
    assert.equal(ev.reason, 'not applicable (position-based liquidity)');
    assert.equal(ev.buckets, null);
  }
});

// ===========================================================================
// BigInt percentage math
// ===========================================================================

test('percentages are raw BigInt math against CURRENT supply', () => {
  assert.equal(basisPointsOf(1n, 3n), 3333n);
  assert.equal(percentString(3333n), '33.33');
  assert.equal(basisPointsOf(0n, 0n), null);
  assert.equal(percentString(null), null);
  assert.equal(basisPointsOf(69659659429843n, 69659659429843n), 10000n);
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 3n,
    accounts: [{ address: 'A', owner: WALLET, amountRaw: 1n }], escrows: [], nowSeconds: NOW,
  });
  assert.equal(ev.buckets.plainWallets.percent, '33.33');
  assert.equal(ev.buckets.unclassified.percent, '66.66'); // 2 unobserved of 3
  assert.equal(ev.sumCheck.equalsSupply, true);
});

test('incinerator address constant is the canonical 43-character address', () => {
  assert.equal(INCINERATOR_ADDRESS, '1nc1nerator11111111111111111111111111111111');
  assert.equal(INCINERATOR_ADDRESS.length, 43);
  assert.equal(base58Decode(INCINERATOR_ADDRESS).length, 32);
});

// ===========================================================================
// Solve-and-enhance round — locker set { Jupiter Lock, Streamflow }
// (validation/solve-enhance/item1-streamflow.md, item2-jupiter-lock.md)
// ===========================================================================

import {
  decodeStreamflowContract,
  STREAMFLOW_PROGRAM_ID,
  STREAMFLOW_CONTRACT_ACCOUNT_SIZE,
} from '../src/lib/venues/lp.js';

// Stub transport for the solve-and-enhance fixtures: dispatches
// getProgramAccounts by program id and getMultipleAccounts by whether
// the address list is the largest-accounts list or a single Streamflow
// escrow token account.
function solveStub(fx) {
  return {
    async call(method, params) {
      switch (method) {
        case 'getTokenSupply': return fx.calls.getTokenSupply;
        case 'getTokenLargestAccounts': return fx.calls.getTokenLargestAccounts;
        case 'getMultipleAccounts':
          return Array.isArray(params[0]) && params[0].length === 1 ? fx.calls.sfVaultAccounts : fx.calls.getMultipleAccounts;
        case 'getProgramAccounts':
          return params[0] === STREAMFLOW_PROGRAM_ID ? (fx.calls.streamflowEscrows ?? []) : fx.calls.jupiterEscrows;
        case 'getTokenAccountsByOwner': {
          const owner = params[0];
          if (owner === INCINERATOR_ADDRESS) return fx.calls.incineratorAccounts;
          return fx.calls.escrowVaults[owner] ?? { context: { slot: 0 }, value: [] };
        }
        default: throw new Error('unexpected method ' + method);
      }
    },
  };
}

// Build a synthetic 1104-byte Streamflow Contract account (layout from
// the official JS SDK layout.ts + Rust SDK state.rs; see lp.js).
function makeStreamflowBase64({
  tokenMint, sender = WALLET, recipient = WALLET, escrowTokens = WALLET2,
  netAmountDeposited = 1000n, amountWithdrawn = 0n, canceledAt = 0n,
  endTime = 1_800_000_000n, startTime = 1_700_000_000n, cliff = 1_700_000_000n,
  cliffAmount = 0n, period = 86400n, amountPerPeriod = 10n, closed = 0, magic = 4n,
}) {
  const buf = Buffer.alloc(STREAMFLOW_CONTRACT_ACCOUNT_SIZE, 0);
  buf.writeBigUInt64LE(BigInt(magic), 0);
  buf[8] = 4;
  buf.writeBigUInt64LE(BigInt(amountWithdrawn), 17);
  buf.writeBigUInt64LE(BigInt(canceledAt), 25);
  buf.writeBigUInt64LE(BigInt(endTime), 33);
  base58Decode(sender).copy(buf, 49);
  base58Decode(recipient).copy(buf, 113);
  base58Decode(tokenMint).copy(buf, 177);
  base58Decode(escrowTokens).copy(buf, 209);
  buf.writeBigUInt64LE(BigInt(startTime), 409);
  buf.writeBigUInt64LE(BigInt(netAmountDeposited), 417);
  buf.writeBigUInt64LE(BigInt(period), 425);
  buf.writeBigUInt64LE(BigInt(amountPerPeriod), 433);
  buf.writeBigUInt64LE(BigInt(cliff), 441);
  buf.writeBigUInt64LE(BigInt(cliffAmount), 449);
  buf[671] = closed;
  return buf.toString('base64');
}

test('streamflow decoder: cross-validated against the Streamflow public API for 4 real contracts', () => {
  const fx = fx5('streamflow-api-crosscheck.json');
  assert.equal(fx.contracts.length, 4);
  for (const c of fx.contracts) {
    const d = decodeStreamflowContract(c.accountBase64);
    assert.ok(d, `decode failed for ${c.address}`);
    assert.equal(d.tokenMint, c.api.mint);
    assert.equal(d.sender, c.api.sender);
    assert.equal(d.recipient, c.api.recipient);
    assert.equal(d.escrowTokens, c.api.escrow);
    assert.equal(d.totalLockedAmount.toString(), c.api.amount);
    assert.equal(d.totalClaimedAmount.toString(), c.api.claimedAmount);
    assert.equal(Number(d.period), c.api.period);
    assert.equal(Number(d.endTime), Math.floor(Date.parse(c.api.endDt) / 1000));
    assert.equal(d.isCancelled, c.api.canceledDt !== null);
    assert.equal(d.isClosed, c.api.isClosed);
  }
});

test('streamflow decoder: rejects wrong size and wrong magic', () => {
  const good = makeStreamflowBase64({ tokenMint: LP_MINT_SYNTH });
  assert.ok(decodeStreamflowContract(good));
  assert.equal(decodeStreamflowContract(Buffer.alloc(296).toString('base64')), null);
  assert.equal(decodeStreamflowContract(makeStreamflowBase64({ tokenMint: LP_MINT_SYNTH, magic: 5n })), null);
  assert.equal(decodeStreamflowContract('not-base64!!'), null);
  assert.equal(decodeStreamflowContract(null), null);
});

test('live CPMM pool with an active Streamflow token lock: locked bucket verified end-to-end', async () => {
  const fx = fx5('live-cpmm-streamflow-lock-pool.json');
  const ev = await fetchLpEvidence(solveStub(fx), {
    venue: 'raydium-cpmm',
    pool: fx.pool,
    lpMint: fx.decodedPool.lpMint,
    vaults: [fx.decodedPool.token0Vault, fx.decodedPool.token1Vault],
    poolOrigin: 'direct-pool-creation',
    nowSeconds: 1795824000, // 2026-11-27, before the lock's 2027-09-08 end
  });
  assert.equal(ev.sumCheck.equalsSupply, true);
  assert.equal(ev.buckets.locked.locker, 'streamflow');
  assert.equal(ev.buckets.locked.raw, '9384408621');
  assert.equal(ev.buckets.locked.percent, '99.50');
  const lock = ev.buckets.locked.locks[0];
  assert.equal(lock.escrow, '75dpmgvZZ6JZ2KpBa6yFYYx4MNouHz3ucWbv7TDVNhdq');
  assert.equal(lock.finalUnlockTime, 1820422801);
  assert.equal(lock.balanceShortfall, false);
  assert.equal(ev.coverage.streamflowEscrows, true);
});

test('live AMM v4 pool with ACTIVE Jupiter Lock escrows: locked bucket verified end-to-end (item 2)', async () => {
  const fx = fx5('live-ammv4-jupiter-lock-active-pool.json');
  const ev = await fetchLpEvidence(solveStub(fx), {
    venue: 'raydium-amm-v4',
    pool: fx.pool,
    lpMint: fx.decodedPool.lpMint,
    vaults: [fx.decodedPool.poolCoinTokenAccount, fx.decodedPool.poolPcTokenAccount],
    poolOrigin: 'direct-pool-creation',
    nowSeconds: 1795824000, // 2026-11-27; both escrows unlock in 2027
  });
  assert.equal(ev.sumCheck.equalsSupply, true);
  assert.equal(ev.buckets.locked.locker, 'jupiter-lock');
  // Schedule-aware (#4): 7/12 and 6/12 monthly tranches already vested by 2026-11-27 with 0 claimed.
  assert.equal(ev.buckets.locked.percent, '11.16');
  const byEscrow = Object.fromEntries(ev.buckets.locked.locks.map((l) => [l.escrow, l]));
  assert.equal(byEscrow['C9z1zjt1SHyzfRVDAk4ZxZoKycNWLyU22mesYqUoWt4A'].lockedRaw, '5695660371765');
  assert.equal(byEscrow['C9z1zjt1SHyzfRVDAk4ZxZoKycNWLyU22mesYqUoWt4A'].finalUnlockTime, 1807723200);
  assert.equal(byEscrow['Et5Lvemcvnyi9D5Ypvd3oWEDgd7a2AsnVkaVhBR4VAzt'].lockedRaw, '21230673406434');
  assert.equal(byEscrow['Et5Lvemcvnyi9D5Ypvd3oWEDgd7a2AsnVkaVhBR4VAzt'].finalUnlockTime, 1809330162);
  // The pool's third escrow was cancelled by its creator: recorded, not locked.
  const cancelled = ev.locksAll.find((l) => l.escrow === 'CEGk83BMjp13tayMsuApt2mmm5M2qUF99TpJA7DbZTpC');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.lockedRaw, '0');
});

test('streamflow failure modes: expired, cancelled, fully-claimed and closed contracts are not locked', () => {
  const vault = WALLET2; // the escrow token account address (state names it)
  const base = {
    venue: 'raydium-cpmm', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [{ address: vault, owner: WALLET2, amountRaw: 1000n }], escrows: [], nowSeconds: NOW,
  };
  const mk = (over) => [{ address: 'SFESCROW', owner: STREAMFLOW_PROGRAM_ID, dataBase64: makeStreamflowBase64({ tokenMint: LP_MINT_SYNTH, escrowTokens: vault, ...over }) }];
  // expired (end in the past relative to NOW=2025-06-15)
  let ev = classifyLpEvidence({ ...base, streamflowEscrows: mk({ endTime: 1_600_000_000n }) });
  assert.equal(ev.buckets.locked.raw, '0');
  assert.equal(ev.expiredLocks[0].locker, 'streamflow');
  // cancelled
  ev = classifyLpEvidence({ ...base, streamflowEscrows: mk({ canceledAt: 1_700_000_100n }) });
  assert.equal(ev.buckets.locked.raw, '0');
  assert.equal(ev.locksAll[0].status, 'cancelled');
  // fully claimed
  ev = classifyLpEvidence({ ...base, streamflowEscrows: mk({ amountWithdrawn: 1000n }) });
  assert.equal(ev.buckets.locked.raw, '0');
  assert.equal(ev.locksAll[0].status, 'fully-claimed');
  // closed with remainder still in the vault
  ev = classifyLpEvidence({ ...base, streamflowEscrows: mk({ closed: 1 }) });
  assert.equal(ev.buckets.locked.raw, '0');
  assert.equal(ev.locksAll[0].status, 'closed');
});

test('streamflow failure modes: partly-restricted vault excess is unclassified; state above balance is capped with a shortfall', () => {
  const vault = WALLET2; // the escrow token account address (state names it)
  const base = { venue: 'raydium-cpmm', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n, escrows: [], nowSeconds: NOW };
  // vault holds 1000, contract restricts only 400 (600 already withdrawn of 1000 deposited; lock starts at NOW)
  let ev = classifyLpEvidence({
    ...base,
    accounts: [{ address: vault, owner: WALLET2, amountRaw: 1000n }],
    streamflowEscrows: [{ address: 'SFESCROW', owner: STREAMFLOW_PROGRAM_ID, dataBase64: makeStreamflowBase64({ tokenMint: LP_MINT_SYNTH, escrowTokens: vault, netAmountDeposited: 1000n, amountWithdrawn: 600n, startTime: BigInt(NOW), cliff: BigInt(NOW) }) }],
  });
  assert.equal(ev.buckets.locked.raw, '400');
  assert.equal(ev.buckets.unclassified.raw, '600');
  assert.equal(ev.sumCheck.equalsSupply, true);
  // state claims 1000 remaining but the vault holds only 250
  ev = classifyLpEvidence({
    ...base,
    accounts: [{ address: vault, owner: WALLET2, amountRaw: 250n }],
    streamflowEscrows: [{ address: 'SFESCROW', owner: STREAMFLOW_PROGRAM_ID, dataBase64: makeStreamflowBase64({ tokenMint: LP_MINT_SYNTH, escrowTokens: vault, netAmountDeposited: 1000n, startTime: BigInt(NOW), cliff: BigInt(NOW) }) }],
  });
  assert.equal(ev.buckets.locked.raw, '250');
  assert.equal(ev.buckets.locked.locks[0].balanceShortfall, true);
  assert.equal(ev.sumCheck.equalsSupply, true);
});

test('streamflow failure modes: wrong program owner, wrong mint and corrupt magic are rejected, never locked', () => {
  const vault = WALLET2; // the escrow token account address (state names it)
  const base = {
    venue: 'raydium-cpmm', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [{ address: vault, owner: WALLET2, amountRaw: 1000n }], escrows: [], nowSeconds: NOW,
  };
  const cases = [
    { streamflowEscrows: [{ address: 'E1', owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', dataBase64: makeStreamflowBase64({ tokenMint: LP_MINT_SYNTH, escrowTokens: vault }) }], reason: 'account-not-owned-by-streamflow-program' },
    { streamflowEscrows: [{ address: 'E2', owner: STREAMFLOW_PROGRAM_ID, dataBase64: makeStreamflowBase64({ tokenMint: WALLET, escrowTokens: vault }) }], reason: 'streamflow-contract-names-a-different-mint' },
    { streamflowEscrows: [{ address: 'E3', owner: STREAMFLOW_PROGRAM_ID, dataBase64: makeStreamflowBase64({ tokenMint: LP_MINT_SYNTH, escrowTokens: vault, magic: 9n }) }], reason: 'streamflow-decode-failed (size or magic mismatch)' },
  ];
  for (const c of cases) {
    const ev = classifyLpEvidence({ ...base, streamflowEscrows: c.streamflowEscrows });
    assert.equal(ev.buckets.locked.raw, '0');
    assert.equal(ev.rejectedEscrows[0].reason, c.reason);
  }
});
