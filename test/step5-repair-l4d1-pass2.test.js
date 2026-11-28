// Repair L4-D1 pass 2 — CROSS-LIST duplicate escrow addresses in
// classifyLpEvidence (validation/deep-verify-full/reverify-l4d1.md
// item 3, cases C1/C2; repair log
// validation/deep-verify-full/repair-l4d1-pass2-log.md).
//
// Pass 1 deduped escrow candidates by address WITHIN each locker list.
// The independent re-verifier showed the same escrow address fed in
// BOTH input.escrows (Jupiter) and input.streamflowEscrows, with both
// entries attributing the same vault account (case C2), still produced
// 2 active locks, duplicated lp-lock-active facts, longLockedRaw "1200"
// and riskReduction.combinedPercent "120.00%" — longLockedRaw sums lock
// rows while the bucket attribution map dedupes.
//
// Semantics (documented in lp.js): an escrow account address is a
// unique on-chain identity — a Solana account has exactly one owner
// program, so one address can never be both a Jupiter Lock escrow and
// a Streamflow contract. The first occurrence in processing order
// (Jupiter list first, then Streamflow list — the order the classifier
// already runs) claims the address; any later candidate with that
// address contributes NOTHING, whatever its decoded amounts, vault, or
// validation outcome. This is the same first-wins rule pass 1 applied
// within a list and that duplicate token accounts already follow.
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
// shape as test/step5-repair-l4d1.test.js).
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
// as test/step5-repair-l4d1.test.js).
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
// `unlockInDays` after NOW (same helper shape as the pass-1 tests).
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

// A Streamflow contract candidate at a given address, naming
// `escrowTokens` as its vault, depositing `total`, ending
// `endInDays` after NOW.
function streamflowContract(escrowAddr, total, escrowTokens, endInDays = 200) {
  return {
    address: escrowAddr,
    owner: STREAMFLOW_PROGRAM_ID,
    dataBase64: makeStreamflowBase64({
      tokenMint: LP_MINT_SYNTH, escrowTokens,
      netAmountDeposited: BigInt(total),
      endTime: BigInt(NOW) + BigInt(endInDays) * DAY,
    }),
  };
}

const ESCROW_ADDR = deriveJupiterEscrowAddress(WALLET2).address;

test('L4-D1 pass2 C2: same escrow address in both lists, SAME vault account — counts once, never 120.00%', () => {
  // The re-verifier's exact C2 shape: supply 1000, one vault of 600,
  // the same escrow address as a Jupiter escrow AND as a Streamflow
  // contract, both attributing the same token account as vault.
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [{ address: WALLET2, owner: ESCROW_ADDR, amountRaw: 600n }],
    escrows: [longLockEscrow(ESCROW_ADDR, 600, 200)],
    streamflowEscrows: [streamflowContract(ESCROW_ADDR, 600, WALLET2)],
    nowSeconds: NOW,
  });
  assert.equal(ev.locksAll.length, 1);
  assert.equal(ev.locksAll[0].locker, 'jupiter-lock');
  assert.equal(ev.buckets.locked.raw, '600');
  assert.equal(ev.facts.filter((f) => f.key === 'lp-lock-active').length, 1);
  // On the pass-1 tree: longLockedRaw "1200", combinedPercent "120.00".
  assert.equal(ev.riskReduction.longLockedRaw, '600');
  assert.equal(ev.riskReduction.combinedPercent, '60.00');
  assert.ok(!JSON.stringify(ev).includes('120.00'));
  assert.equal(ev.sumCheck.equalsSupply, true);
});

test('L4-D1 pass2 C1: same escrow address in both lists, DISTINCT vaults — only the first-processed (Jupiter) lock counts', () => {
  // One account has exactly one owner program, so the Streamflow entry
  // for an address already claimed by the Jupiter list cannot be a
  // second genuine lock. Its vault balance is NOT locked; every sum
  // stays consistent with the single counted lock.
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [
      { address: 'VaultAcct', owner: ESCROW_ADDR, amountRaw: 600n },
      { address: WALLET2, owner: WALLET, amountRaw: 400n },
    ],
    escrows: [longLockEscrow(ESCROW_ADDR, 600, 200)],
    streamflowEscrows: [streamflowContract(ESCROW_ADDR, 400, WALLET2)],
    nowSeconds: NOW,
  });
  assert.equal(ev.locksAll.length, 1);
  assert.equal(ev.locksAll[0].locker, 'jupiter-lock');
  assert.equal(ev.locksAll[0].lockedRaw, '600');
  assert.equal(ev.buckets.locked.raw, '600');
  assert.equal(ev.facts.filter((f) => f.key === 'lp-lock-active').length, 1);
  assert.equal(ev.riskReduction.longLockedRaw, '600');
  assert.equal(ev.riskReduction.combinedPercent, '60.00');
  assert.equal(ev.sumCheck.equalsSupply, true);
});

test('L4-D1 pass2: cross-list conflicting amounts — the Jupiter (first-processed) amount wins in both amount orders', () => {
  const base = {
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    nowSeconds: NOW,
  };
  const jupiter600 = classifyLpEvidence({
    ...base,
    accounts: [
      { address: 'VaultAcct', owner: ESCROW_ADDR, amountRaw: 600n },
      { address: WALLET2, owner: WALLET, amountRaw: 400n },
    ],
    escrows: [longLockEscrow(ESCROW_ADDR, 600, 200)],
    streamflowEscrows: [streamflowContract(ESCROW_ADDR, 400, WALLET2)],
  });
  assert.equal(jupiter600.locksAll.length, 1);
  assert.equal(jupiter600.locksAll[0].stateTotalLockedRaw, '600');
  assert.equal(jupiter600.buckets.locked.raw, '600');
  assert.equal(jupiter600.sumCheck.equalsSupply, true);

  // Amounts swapped: the winner is still the Jupiter entry — the rule
  // is processing order, not min/max of the conflicting copies.
  const jupiter400 = classifyLpEvidence({
    ...base,
    accounts: [
      { address: 'VaultAcct', owner: ESCROW_ADDR, amountRaw: 400n },
      { address: WALLET2, owner: WALLET, amountRaw: 600n },
    ],
    escrows: [longLockEscrow(ESCROW_ADDR, 400, 200)],
    streamflowEscrows: [streamflowContract(ESCROW_ADDR, 600, WALLET2)],
  });
  assert.equal(jupiter400.locksAll.length, 1);
  assert.equal(jupiter400.locksAll[0].locker, 'jupiter-lock');
  assert.equal(jupiter400.locksAll[0].stateTotalLockedRaw, '400');
  assert.equal(jupiter400.buckets.locked.raw, '400');
  assert.equal(jupiter400.sumCheck.equalsSupply, true);
});

test('L4-D1 pass2: cross-list duplicate of an expired escrow — recorded once, the later list cannot resurrect it as active', () => {
  const later = NOW + 201 * 86400; // after the Jupiter escrow's final unlock
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [
      { address: 'VaultAcct', owner: ESCROW_ADDR, amountRaw: 600n },
      { address: WALLET2, owner: WALLET, amountRaw: 400n },
    ],
    escrows: [longLockEscrow(ESCROW_ADDR, 600, 200)], // expired by `later`
    // Same address in the Streamflow list, still "active" at `later`
    // (ends 400 days after NOW): must contribute nothing.
    streamflowEscrows: [streamflowContract(ESCROW_ADDR, 400, WALLET2, 400)],
    nowSeconds: later,
  });
  assert.equal(ev.expiredLocks.length, 1);
  assert.equal(ev.expiredLocks[0].locker, 'jupiter-lock');
  assert.equal(ev.facts.filter((f) => f.key === 'lp-lock-expired').length, 1);
  assert.equal(ev.locksAll.length, 0);
  assert.equal(ev.buckets.locked.raw, '0');

  // Both-expired variant: still exactly one expired record.
  const bothExpired = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [
      { address: 'VaultAcct', owner: ESCROW_ADDR, amountRaw: 600n },
      { address: WALLET2, owner: WALLET, amountRaw: 400n },
    ],
    escrows: [longLockEscrow(ESCROW_ADDR, 600, 200)],
    streamflowEscrows: [streamflowContract(ESCROW_ADDR, 400, WALLET2, 100)],
    nowSeconds: later,
  });
  assert.equal(bothExpired.expiredLocks.length, 1);
  assert.equal(bothExpired.facts.filter((f) => f.key === 'lp-lock-expired').length, 1);
  assert.equal(bothExpired.locksAll.length, 0);
});

test('L4-D1 pass2: same address in both lists where the second entry is a REJECTED (bad-magic) Streamflow contract — no rejection row, no second contribution', () => {
  const badContract = {
    address: ESCROW_ADDR,
    owner: STREAMFLOW_PROGRAM_ID,
    dataBase64: makeStreamflowBase64({
      tokenMint: LP_MINT_SYNTH, escrowTokens: WALLET2,
      netAmountDeposited: 600n, endTime: BigInt(NOW) + 200n * DAY,
      magic: 999n, // decode fails: streamflow-decode-failed
    }),
  };
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [{ address: WALLET2, owner: ESCROW_ADDR, amountRaw: 600n }],
    escrows: [longLockEscrow(ESCROW_ADDR, 600, 200)],
    streamflowEscrows: [badContract],
    nowSeconds: NOW,
  });
  assert.equal(ev.locksAll.length, 1);
  assert.equal(ev.locksAll[0].locker, 'jupiter-lock');
  // On the pass-1 tree the second entry added a rejectedEscrows row.
  assert.equal(ev.rejectedEscrows.length, 0);
  assert.equal(ev.buckets.locked.raw, '600');
  assert.equal(ev.riskReduction.combinedPercent, '60.00');
  assert.equal(ev.sumCheck.equalsSupply, true);
});

test('L4-D1 pass2: a REJECTED (bad-discriminator) Jupiter entry claims the address — a later valid Streamflow entry for it contributes nothing', () => {
  // First-wins regardless of the first copy's validation outcome, the
  // same rule the re-verifier confirmed within-list (case A2).
  const badEscrow = {
    address: ESCROW_ADDR,
    owner: JUPITER_LOCK_PROGRAM_ID,
    dataBase64: Buffer.alloc(296, 0).toString('base64'), // discriminator mismatch
  };
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'synthetic', lpMint: LP_MINT_SYNTH, supplyRaw: 1000n,
    accounts: [{ address: WALLET2, owner: WALLET, amountRaw: 600n }],
    escrows: [badEscrow],
    streamflowEscrows: [streamflowContract(ESCROW_ADDR, 600, WALLET2)],
    nowSeconds: NOW,
  });
  assert.equal(ev.rejectedEscrows.length, 1);
  assert.equal(ev.rejectedEscrows[0].escrow, ESCROW_ADDR);
  // On the pass-1 tree the Streamflow entry locked 600.
  assert.equal(ev.locksAll.length, 0);
  assert.equal(ev.buckets.locked.raw, '0');
  assert.equal(ev.sumCheck.equalsSupply, true);
});
