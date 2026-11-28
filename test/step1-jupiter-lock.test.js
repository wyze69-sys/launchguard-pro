// Step 1 locker-set validation: Jupiter Lock.
// The fixture escrow was found by scanning Jupiter Lock escrows for mints
// that are LP mints of known pools. Its decoded tokenMint must equal the
// lpMint read from the AMM v4 pool account itself (cross-validation in both
// directions), its schedule fields must be sane, and the escrow PDA
// derivation from the IDL seeds ["escrow", base] must reproduce its address.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  decodeJupiterVestingEscrow,
  deriveJupiterEscrowAddress,
  decodePool,
  JUPITER_LOCK_PROGRAM_ID,
} from '../src/lib/chain/layouts.js';

const fx = (name) => JSON.parse(fs.readFileSync(new URL('./fixtures/step1/' + name, import.meta.url), 'utf8'));

const ESCROW = '9kZXWCLA1keSCfQKjxXEdcdWgvgvqNz2Zwodq2CtBjGE';
const LP_MINT = '517nQ2mkVbZRrjngGfKUDkFrfsyQHY4XkDv2ukkf3EDg';

test('escrow decodes and names the AMM v4 pool LP mint', () => {
  const f = fx('jupiter-lock-escrow.json');
  assert.equal(f.address, ESCROW);
  assert.equal(f.owner, JUPITER_LOCK_PROGRAM_ID);
  const d = decodeJupiterVestingEscrow(f.base64);
  assert.ok(d);
  assert.equal(d.tokenMint, LP_MINT);
  assert.equal(d.tokenMint, f.lpMint);
  assert.equal(d.recipient, 'Dv4dmtFuUeJSuVVZmbQo9Jr2hgDCAKg21JqF1n3uJ2ji');
  assert.equal(d.creator, 'Dv4dmtFuUeJSuVVZmbQo9Jr2hgDCAKg21JqF1n3uJ2ji');
  assert.equal(d.base, '8EoJZuhoFBwGii6fFXtCTpS7eTKErnQLyTk94WfngKXG');
});

test('escrow schedule: one yearly period, ~82.85B LP units, unlock 2026-03-05', () => {
  const d = decodeJupiterVestingEscrow(fx('jupiter-lock-escrow.json').base64);
  assert.equal(d.cliffTime, 1741185046n); // 2025-03-05T14:30:46Z
  assert.equal(d.frequency, 31536000n); // 1 year
  assert.equal(d.cliffUnlockAmount, 0n);
  assert.equal(d.amountPerPeriod, 82852994507n);
  assert.equal(d.numberOfPeriod, 1n);
  assert.equal(d.totalClaimedAmount, 0n);
  assert.equal(d.totalLockedAmount, 82852994507n);
  assert.equal(d.finalUnlockTime, 1741185046n + 31536000n); // 2026-03-05
  assert.equal(d.isCancelled, false);
});

test('pool side cross-check: the escrow\'s own pool names the same LP mint', () => {
  // The actual pool whose LP is locked (fixture jupiter-lock-lp-pool.json):
  // its lpMint@464 must equal the escrow's decoded tokenMint.
  const poolFx = fx('jupiter-lock-lp-pool.json');
  assert.equal(poolFx.address, '6SEsUo9J1AuAJMWRhuXWuxS77saZLPcLPUeHwk1PeyQv');
  const pool = decodePool('raydium-amm-v4', poolFx.base64);
  assert.ok(pool);
  assert.equal(pool.lpMint, LP_MINT);
  assert.equal(pool.coinMint, 'So11111111111111111111111111111111111111112');
  assert.equal(pool.pcMint, '5h4nmFcKAWGYKRzB6zaoLXdc31ivq51sjPQdRidcpump');
  const esc = decodeJupiterVestingEscrow(fx('jupiter-lock-escrow.json').base64);
  assert.equal(esc.tokenMint, pool.lpMint);
});

test('escrow PDA derivation from IDL seeds ["escrow", base] reproduces the address', () => {
  const d = decodeJupiterVestingEscrow(fx('jupiter-lock-escrow.json').base64);
  const { address, bump } = deriveJupiterEscrowAddress(d.base);
  assert.equal(address, ESCROW);
  assert.ok(bump >= 0 && bump <= 255);
});

test('escrow decoder fails closed on wrong size / discriminator', () => {
  assert.equal(decodeJupiterVestingEscrow(Buffer.alloc(296, 5).toString('base64')), null);
  assert.equal(decodeJupiterVestingEscrow(Buffer.alloc(100, 0).toString('base64')), null);
  assert.equal(decodeJupiterVestingEscrow(null), null);
});
