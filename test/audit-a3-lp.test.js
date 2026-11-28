// Part A3 regression tests (#3, #4, #10, #16, #23).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyLpEvidence,
  decodeStreamflowContract,
  INCINERATOR_ADDRESS,
  STREAMFLOW_PROGRAM_ID,
  STREAMFLOW_CONTRACT_ACCOUNT_SIZE,
} from '../src/lib/venues/lp.js';
import {
  deriveJupiterEscrowAddress,
  JUPITER_LOCK_PROGRAM_ID,
  JUPITER_ESCROW_DISCRIMINATOR,
} from '../src/lib/chain/layouts.js';
import { base58Decode, base58Encode } from '../src/lib/chain/pda.js';

const WALLET_A = 'Dv4dmtFuUeJSuVVZmbQo9Jr2hgDCAKg21JqF1n3uJ2ji';
const WALLET_B = '8EoJZuhoFBwGii6fFXtCTpS7eTKErnQLyTk94WfngKXG';
const LP_MINT = '517nQ2mkVbZRrjngGfKUDkFrfsyQHY4XkDv2ukkf3EDg';
const NOW = 1_750_000_000;
const DAY = 86400n;

function makeJupiterEscrow({
  tokenMint = LP_MINT, recipient = WALLET_A, creator = WALLET_A, base = WALLET_B,
  cancelMode = 0, cliffTime = BigInt(NOW), frequency = 200n * DAY,
  cliffUnlockAmount = 0n, amountPerPeriod = 1000n, numberOfPeriod = 1n,
  totalClaimedAmount = 0n, cancelledAt = 0n,
}) {
  const buf = Buffer.alloc(296, 0);
  Buffer.from(JUPITER_ESCROW_DISCRIMINATOR, 'hex').copy(buf, 0);
  base58Decode(recipient).copy(buf, 8);
  base58Decode(tokenMint).copy(buf, 40);
  base58Decode(creator).copy(buf, 72);
  base58Decode(base).copy(buf, 104);
  buf[138] = cancelMode;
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

function makeStreamflow({
  tokenMint = LP_MINT, sender = WALLET_A, recipient = WALLET_A, escrowTokens = WALLET_B,
  netAmountDeposited = 1000n, amountWithdrawn = 0n, canceledAt = 0n,
  endTime = BigInt(NOW) + 200n * DAY, startTime = BigInt(NOW), cliff = BigInt(NOW),
  cliffAmount = 0n, period = 200n * DAY, amountPerPeriod = 1000n,
  cancelableBySender = 0, cancelableByRecipient = 0, closed = 0,
}) {
  const buf = Buffer.alloc(STREAMFLOW_CONTRACT_ACCOUNT_SIZE, 0);
  buf.writeBigUInt64LE(4n, 0);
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
  buf[457] = cancelableBySender;
  buf[458] = cancelableByRecipient;
  buf[671] = closed;
  return buf.toString('base64');
}

test('#3: cancelable Jupiter Lock (cancelMode !== 0) is excluded from locked bucket, riskReduction, and majority-not-withdrawable', () => {
  const escrowAddr = deriveJupiterEscrowAddress(WALLET_B).address;
  for (const cancelMode of [1, 2, 3]) {
    const ev = classifyLpEvidence({
      venue: 'raydium-amm-v4',
      pool: 'synthetic',
      lpMint: LP_MINT,
      supplyRaw: 1000n,
      accounts: [{ address: 'VaultAcct', owner: escrowAddr, amountRaw: 1000n }],
      escrows: [{ address: escrowAddr, owner: JUPITER_LOCK_PROGRAM_ID, dataBase64: makeJupiterEscrow({ cancelMode }) }],
      nowSeconds: NOW,
    });
    assert.equal(ev.buckets.locked.raw, '0', `cancelMode=${cancelMode} must not count as locked`);
    assert.equal(ev.riskReduction, null, `cancelMode=${cancelMode} must not qualify for riskReduction`);
    assert.notEqual(ev.withdrawalControl.assessment, 'majority-not-withdrawable-by-any-single-party');
    assert.equal(ev.locksAll[0].isCancelable, true);
    assert.equal(ev.sumCheck.equalsSupply, true);
  }
});

test('#3: Streamflow cancelableBySender / cancelableByRecipient are surfaced and excluded from locked/riskReduction', () => {
  const sfB64 = makeStreamflow({ cancelableBySender: 1, cancelableByRecipient: 0 });
  const decoded = decodeStreamflowContract(sfB64);
  assert.equal(decoded.cancelableBySender, true);
  assert.equal(decoded.cancelableByRecipient, false);
  assert.equal(decoded.isCancelable, true);

  for (const [cs, cr] of [[1, 0], [0, 1], [1, 1]]) {
    const ev = classifyLpEvidence({
      venue: 'raydium-cpmm',
      pool: 'synthetic',
      lpMint: LP_MINT,
      supplyRaw: 1000n,
      accounts: [{ address: WALLET_B, owner: WALLET_B, amountRaw: 1000n }],
      escrows: [],
      streamflowEscrows: [{
        address: base58Encode(Buffer.alloc(32, 0x55)),
        owner: STREAMFLOW_PROGRAM_ID,
        dataBase64: makeStreamflow({ cancelableBySender: cs, cancelableByRecipient: cr }),
      }],
      nowSeconds: NOW,
    });
    assert.equal(ev.buckets.locked.raw, '0', `sender=${cs},recip=${cr} must not count as locked`);
    assert.equal(ev.riskReduction, null);
    assert.notEqual(ev.withdrawalControl.assessment, 'majority-not-withdrawable-by-any-single-party');
    assert.equal(ev.sumCheck.equalsSupply, true);
  }
});

test('#4: already-vested unclaimed cliff and periods are excluded from locked and >6m riskReduction (Jupiter & Streamflow)', () => {
  // Jupiter: 990 LP unlocked at past cliffTime (NOW - 10s), only 10 LP locked at NOW + 200d, claimed=0.
  const escrowAddr = deriveJupiterEscrowAddress(WALLET_B).address;
  const jupEv = classifyLpEvidence({
    venue: 'raydium-amm-v4',
    pool: 'synthetic',
    lpMint: LP_MINT,
    supplyRaw: 1000n,
    accounts: [{ address: 'VaultAcct', owner: escrowAddr, amountRaw: 1000n }],
    escrows: [{
      address: escrowAddr,
      owner: JUPITER_LOCK_PROGRAM_ID,
      dataBase64: makeJupiterEscrow({
        cliffTime: BigInt(NOW - 10),
        cliffUnlockAmount: 990n,
        frequency: 200n * DAY + 10n,
        amountPerPeriod: 10n,
        numberOfPeriod: 1n,
        totalClaimedAmount: 0n,
      }),
    }],
    nowSeconds: NOW,
  });
  assert.equal(jupEv.buckets.locked.raw, '10');
  assert.equal(jupEv.buckets.unclassified.raw, '990');
  assert.equal(jupEv.riskReduction, null);
  assert.equal(jupEv.sumCheck.equalsSupply, true);

  // Jupiter: 900 unlocks at NOW + 10 days (<= 6m), 100 unlocks at NOW + 200 days (> 6m).
  // Currently 1000 is locked, but only 100 is locked > 6 months -> riskReduction must NOT apply.
  const jupMixed = classifyLpEvidence({
    venue: 'raydium-amm-v4',
    pool: 'synthetic',
    lpMint: LP_MINT,
    supplyRaw: 1000n,
    accounts: [{ address: 'VaultAcct', owner: escrowAddr, amountRaw: 1000n }],
    escrows: [{
      address: escrowAddr,
      owner: JUPITER_LOCK_PROGRAM_ID,
      dataBase64: makeJupiterEscrow({
        cliffTime: BigInt(NOW) + 10n * DAY,
        cliffUnlockAmount: 900n,
        frequency: 190n * DAY,
        amountPerPeriod: 100n,
        numberOfPeriod: 1n,
      }),
    }],
    nowSeconds: NOW,
  });
  assert.equal(jupMixed.buckets.locked.raw, '1000');
  assert.equal(jupMixed.riskReduction, null);

  // Streamflow: 800 already vested across 8 elapsed daily periods, 200 remaining across 200 days (>6m wait: final at day 200, only tail past day 180).
  const sfEv = classifyLpEvidence({
    venue: 'raydium-cpmm',
    pool: 'synthetic',
    lpMint: LP_MINT,
    supplyRaw: 1000n,
    accounts: [{ address: WALLET_B, owner: WALLET_B, amountRaw: 1000n }],
    escrows: [],
    streamflowEscrows: [{
      address: base58Encode(Buffer.alloc(32, 0x61)),
      owner: STREAMFLOW_PROGRAM_ID,
      dataBase64: makeStreamflow({
        startTime: BigInt(NOW) - 8n * DAY,
        cliff: BigInt(NOW) - 8n * DAY,
        cliffAmount: 0n,
        period: 1n * DAY,
        amountPerPeriod: 100n,
        netAmountDeposited: 1000n,
        amountWithdrawn: 0n,
        endTime: BigInt(NOW) + 200n * DAY,
      }),
    }],
    nowSeconds: NOW,
  });
  assert.equal(sfEv.buckets.locked.raw, '200');
  assert.equal(sfEv.riskReduction, null);
  assert.equal(sfEv.sumCheck.equalsSupply, true);
});

test('#10: majority plain-wallet check aggregates across multiple token accounts owned by the same wallet', () => {
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4',
    pool: 'synthetic',
    lpMint: LP_MINT,
    supplyRaw: 1000n,
    accounts: [
      { address: 'PlainAcct1', owner: WALLET_A, amountRaw: 300n },
      { address: 'PlainAcct2', owner: WALLET_A, amountRaw: 300n },
      { address: 'PlainAcct3', owner: WALLET_B, amountRaw: 400n },
    ],
    escrows: [],
    nowSeconds: NOW,
  });
  const cand = ev.signalCandidates.find((s) => s.key === 'lp-majority-single-plain-wallet');
  assert.ok(cand, 'split plain-wallet majority must fire lp-majority-single-plain-wallet');
  assert.equal(cand.evidence.owner, WALLET_A);
  assert.equal(cand.evidence.percent, '60.00');
  assert.equal(ev.withdrawalControl.assessment, 'single-plain-wallet-controls-majority');
  assert.equal(ev.withdrawalControl.controller, WALLET_A);
});

test('#16: i64::MAX permanent lock timestamps do not throw RangeError', () => {
  const escrowAddr = deriveJupiterEscrowAddress(WALLET_B).address;
  const ev = classifyLpEvidence({
    venue: 'raydium-amm-v4',
    pool: 'synthetic',
    lpMint: LP_MINT,
    supplyRaw: 1000n,
    accounts: [{ address: 'VaultAcct', owner: escrowAddr, amountRaw: 1000n }],
    escrows: [{
      address: escrowAddr,
      owner: JUPITER_LOCK_PROGRAM_ID,
      dataBase64: makeJupiterEscrow({
        cliffTime: 9223372036854775807n, // i64::MAX
        frequency: 0n,
        cliffUnlockAmount: 1000n,
        amountPerPeriod: 0n,
        numberOfPeriod: 0n,
      }),
    }],
    nowSeconds: NOW,
  });
  assert.equal(ev.buckets.locked.raw, '1000');
  assert.ok(ev.facts.some((f) => f.key === 'lp-lock-active'));
});

test('#23(a): two Streamflow contracts sharing one vault accumulate lockedRaw without exceeding vault amount', () => {
  const ev = classifyLpEvidence({
    venue: 'raydium-cpmm',
    pool: 'synthetic',
    lpMint: LP_MINT,
    supplyRaw: 1000n,
    accounts: [{ address: WALLET_B, owner: WALLET_B, amountRaw: 1000n }],
    escrows: [],
    streamflowEscrows: [
      {
        address: base58Encode(Buffer.alloc(32, 0x71)),
        owner: STREAMFLOW_PROGRAM_ID,
        dataBase64: makeStreamflow({ netAmountDeposited: 300n, amountPerPeriod: 300n }),
      },
      {
        address: base58Encode(Buffer.alloc(32, 0x72)),
        owner: STREAMFLOW_PROGRAM_ID,
        dataBase64: makeStreamflow({ netAmountDeposited: 400n, amountPerPeriod: 400n }),
      },
    ],
    nowSeconds: NOW,
  });
  assert.equal(ev.buckets.locked.raw, '700');
  assert.equal(ev.buckets.unclassified.raw, '300');
  assert.equal(ev.sumCheck.equalsSupply, true);
});

test('#23(b): incinerator-owned Streamflow vault is never double-counted in longLockedRaw or riskReduction', () => {
  const incVault = base58Encode(Buffer.alloc(32, 0x81));
  const ev = classifyLpEvidence({
    venue: 'raydium-cpmm',
    pool: 'synthetic',
    lpMint: LP_MINT,
    supplyRaw: 1000n,
    accounts: [
      { address: incVault, owner: INCINERATOR_ADDRESS, amountRaw: 400n },
      { address: 'OtherPlain', owner: WALLET_A, amountRaw: 600n },
    ],
    escrows: [],
    streamflowEscrows: [{
      address: base58Encode(Buffer.alloc(32, 0x82)),
      owner: STREAMFLOW_PROGRAM_ID,
      dataBase64: makeStreamflow({ escrowTokens: incVault, netAmountDeposited: 400n, amountPerPeriod: 400n }),
    }],
    nowSeconds: NOW,
  });
  assert.equal(ev.buckets.incineratorHeld.raw, '400');
  assert.equal(ev.buckets.locked.raw, '0');
  assert.equal(ev.riskReduction, null, '40% burned must not double-count to 80%');
  assert.equal(ev.sumCheck.equalsSupply, true);
});
