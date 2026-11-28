// Repair L4-D1 — duplicate escrow candidates are deduped in
// classifyLpEvidence (validation/deep-verify-full/lane4-lp-lockers.md
// item 4; repair log validation/deep-verify-full/repair-l4d1-log.md).
//
// Before the repair, token ACCOUNTS were deduped by address but escrow
// candidates were not: feeding the same escrow twice left the buckets
// and the sum-to-supply correct, but duplicated the locksAll entry and
// the lp-lock-active fact row, duplicated the within-30-days signal
// candidate, and double-counted the long-lock sum so
// riskReduction.combinedPercent could read "120.00%".
//
// Honest behaviour for duplicates (documented in lp.js): FIRST
// occurrence wins, exactly as duplicate token accounts are treated in
// the same function — a repeated escrow address is the same on-chain
// account (the fetch layer's getProgramAccounts result is unique by
// account), so later copies, even with conflicting decoded amounts,
// contribute nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyLpEvidence,
  STREAMFLOW_PROGRAM_ID,
  STREAMFLOW_CONTRACT_ACCOUNT_SIZE,
} from '../src/lib/venues/lp.js';
import {
  deriveJupiterEscrowAddress,
  JUPITER_LOCK_PROGRAM_ID,
  JUPITER_ESCROW_DISCRIMINATOR,
} from '../src/lib/chain/layouts.js';
import { base58Decode } from '../src/lib/chain/pda.js';

const WALLET = 'Dv4dmtFuUeJSuVVZmbQo9Jr2hgDCAKg21JqF1n3uJ2ji';
const WALLET2 = '8EoJZuhoFBwGii6fFXtCTpS7eTKErnQLyTk94WfngKXG';
const LP_MINT_SYNTH = '517nQ2mkVbZRrjngGfKUDkFrfsyQHY4XkDv2ukkf3EDg';
const NOW = 1_750_000_000; // 2025-06-15, fixed "now" (same as step5 tests)
const DAY = 86400n;

// Synthetic 296-byte Jupiter Lock VestingEscrow account (same builder
// shape as test/step5-lp-evidence.test.js).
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

// Synthetic 1104-byte Streamflow Contract account (same builder shape
// as test/step5-lp-evidence.test.js).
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

// An active Jupiter escrow locking `total` with its final unlock
// `unlockInDays` after NOW (frequency x 1 period, nothing claimed).
function longLockEscrow(escrowAddr, total, unlockInDays) {
  return {
    address: escrowAddr,
    owner: JUPITER_LOCK_PROGRAM_ID,
    dataBase64: makeEscrowBase64({
      tokenMint: LP_MINT_SYNTH,
      cliffTime: BigInt(NOW),
      frequency: BigInt(unlockInDays) * DAY,
      amountPerPeriod: BigInt(total),
      numberOfPeriod: 1n,
    }),
  };
}

const ESCROW_ADDR = deriveJupiterEscrowAddress(WALLET2).address;
const ESCROW2_ADDR = deriveJupiterEscrowAddress(WALLET).address;

test('L4-D1: identical duplicate Jupiter escrow counts once — locksAll, fact rows and riskReduction (Lane 4 repro)', () => {
  // Lane 4's minimal repro shape: supply 1000, one vault of 600 owned
  // by escrow E, escrows [E, E], final unlock now + 200 days.
  const escrow = longLockEscrow(ESCROW_ADDR, 600, 200);
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [{ address: 'VaultAcct', owner: ESCROW_ADDR, amountRaw: 600n }],
    escrows: [escrow, escrow],
    nowSeconds: NOW,
  });
  assert.equal(ev.buckets.locked.raw, '600');
  assert.equal(ev.sumCheck.equalsSupply, true);
  assert.equal(ev.locksAll.length, 1);
  assert.equal(ev.facts.filter((f) => f.key === 'lp-lock-active').length, 1);
  // Before the repair: longLockedRaw "1200", combinedPercent "120.00".
  assert.equal(ev.riskReduction.longLockedRaw, '600');
  assert.equal(ev.riskReduction.combinedPercent, '60.00');
  const positive = ev.facts.find((f) => f.key === 'lp-majority-burned-or-long-locked');
  assert.ok(positive.text.includes('60.00%'));
  assert.ok(!JSON.stringify(ev).includes('120.00'));
});

test('L4-D1: same escrow address with conflicting amounts — first occurrence wins (as duplicate accounts are treated)', () => {
  const first400 = longLockEscrow(ESCROW_ADDR, 400, 200);
  const second1000 = longLockEscrow(ESCROW_ADDR, 1000, 200);
  const base = {
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [{ address: 'VaultAcct', owner: ESCROW_ADDR, amountRaw: 1000n }],
    nowSeconds: NOW,
  };
  const ev = classifyLpEvidence({ ...base, escrows: [first400, second1000] });
  assert.equal(ev.locksAll.length, 1);
  assert.equal(ev.locksAll[0].stateTotalLockedRaw, '400');
  assert.equal(ev.buckets.locked.raw, '400');
  assert.equal(ev.buckets.unclassified.raw, '600'); // vault excess above the first escrow's state
  assert.equal(ev.sumCheck.equalsSupply, true);
  // Reversed order flips the winner: the rule is order (first-wins),
  // not min/max of the conflicting copies.
  const reversed = classifyLpEvidence({ ...base, escrows: [second1000, first400] });
  assert.equal(reversed.locksAll.length, 1);
  assert.equal(reversed.locksAll[0].stateTotalLockedRaw, '1000');
  assert.equal(reversed.buckets.locked.raw, '1000');
  assert.equal(reversed.sumCheck.equalsSupply, true);
});

test('L4-D1: triplicate escrow counts once, including the within-30-days signal candidate', () => {
  const escrow = longLockEscrow(ESCROW_ADDR, 500, 10); // unlocks in 10 days
  const ev = classifyLpEvidence({
    venue: 'raydium-cpmm', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [{ address: 'VaultAcct', owner: ESCROW_ADDR, amountRaw: 500n }],
    escrows: [escrow, escrow, escrow],
    nowSeconds: NOW,
  });
  assert.equal(ev.locksAll.length, 1);
  assert.equal(ev.buckets.locked.raw, '500');
  assert.equal(ev.facts.filter((f) => f.key === 'lp-lock-active').length, 1);
  assert.equal(ev.signalCandidates.filter((s) => s.key === 'lp-lock-expiring-within-30-days').length, 1);
  assert.equal(ev.sumCheck.equalsSupply, true);
});

test('L4-D1: duplicate escrow mixed with a distinct escrow — distinct escrows still count, combinedPercent caps at the true 100.00', () => {
  const e1 = longLockEscrow(ESCROW_ADDR, 600, 200);
  const e2 = longLockEscrow(ESCROW2_ADDR, 400, 200);
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [
      { address: 'VaultAcct1', owner: ESCROW_ADDR, amountRaw: 600n },
      { address: 'VaultAcct2', owner: ESCROW2_ADDR, amountRaw: 400n },
    ],
    escrows: [e1, e1, e2],
    nowSeconds: NOW,
  });
  assert.equal(ev.locksAll.length, 2);
  assert.equal(ev.buckets.locked.raw, '1000');
  assert.equal(ev.facts.filter((f) => f.key === 'lp-lock-active').length, 2);
  assert.equal(ev.riskReduction.longLockedRaw, '1000');
  assert.equal(ev.riskReduction.combinedPercent, '100.00');
  assert.equal(ev.sumCheck.equalsSupply, true);
});

test('L4-D1: duplicate Streamflow contract counts once', () => {
  const vault = WALLET2; // the escrow token account address (state names it)
  const contract = {
    address: 'SFESCROW',
    owner: STREAMFLOW_PROGRAM_ID,
    dataBase64: makeStreamflowBase64({
      tokenMint: LP_MINT_SYNTH, escrowTokens: vault,
      netAmountDeposited: 600n, startTime: BigInt(NOW), cliff: BigInt(NOW), period: 200n * DAY, amountPerPeriod: 600n, endTime: BigInt(NOW) + 200n * DAY,
    }),
  };
  const ev = classifyLpEvidence({
    venue: 'raydium-cpmm', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [{ address: vault, owner: WALLET2, amountRaw: 600n }],
    escrows: [],
    streamflowEscrows: [contract, contract],
    nowSeconds: NOW,
  });
  assert.equal(ev.locksAll.length, 1);
  assert.equal(ev.locksAll[0].locker, 'streamflow');
  assert.equal(ev.buckets.locked.raw, '600');
  assert.equal(ev.facts.filter((f) => f.key === 'lp-lock-active').length, 1);
  assert.equal(ev.riskReduction.longLockedRaw, '600');
  assert.equal(ev.riskReduction.combinedPercent, '60.00');
  assert.equal(ev.sumCheck.equalsSupply, true);
});

test('L4-D1: duplicate rejected and duplicate expired escrows are recorded once', () => {
  const wrongMint = {
    address: ESCROW_ADDR,
    owner: JUPITER_LOCK_PROGRAM_ID,
    dataBase64: makeEscrowBase64({ tokenMint: WALLET, cliffUnlockAmount: 500n }),
  };
  const rejected = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [{ address: 'VaultAcct', owner: ESCROW_ADDR, amountRaw: 500n }],
    escrows: [wrongMint, wrongMint],
    nowSeconds: NOW,
  });
  assert.equal(rejected.buckets.locked.raw, '0');
  assert.equal(rejected.rejectedEscrows.length, 1);
  assert.equal(rejected.rejectedEscrows[0].reason, 'escrow-names-a-different-mint');

  const expired = longLockEscrow(ESCROW_ADDR, 600, 200);
  const expiredEv = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [{ address: 'VaultAcct', owner: ESCROW_ADDR, amountRaw: 600n }],
    escrows: [expired, expired],
    nowSeconds: NOW + 201 * 86400, // after the final unlock
  });
  assert.equal(expiredEv.expiredLocks.length, 1);
  assert.equal(expiredEv.facts.filter((f) => f.key === 'lp-lock-expired').length, 1);
  assert.equal(expiredEv.buckets.locked.raw, '0');
});
