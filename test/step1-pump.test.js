// Step 1: pump.fun bonding-curve PDA derivation + curve decoding, and the
// Jupiter Lock escrow PDA seed check that shares the same PDA machinery.
// Known answers: for the live and Mayhem fixtures, the pump.fun API itself
// published the bonding_curve address for the mint; the derived address must
// equal it. For the graduated fixture, the derived address is the account
// that existed on-chain under the pump program at capture time.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { deriveBondingCurveAddress, decodePumpBondingCurve, PUMP_CURVE_ACCOUNT_SIZE } from '../src/lib/chain/layouts.js';
import { findProgramAddress, isOnCurve, base58Decode } from '../src/lib/chain/pda.js';

const fx = (name) => JSON.parse(fs.readFileSync(new URL('./fixtures/step1/' + name, import.meta.url), 'utf8'));

test('PDA derivation reproduces pump.fun API bonding-curve addresses', () => {
  for (const name of ['pump-curve-live.json', 'pump-curve-mayhem.json']) {
    const f = fx(name);
    const { address, bump } = deriveBondingCurveAddress(f.mint);
    assert.equal(address, f.apiBondingCurve, name);
    assert.equal(address, f.address, name);
    assert.ok(bump >= 0 && bump <= 255);
    // The derived address must be off-curve by construction.
    assert.equal(isOnCurve(base58Decode(address)), false);
  }
});

test('PDA derivation reproduces the graduated curve account address', () => {
  const f = fx('pump-curve-graduated.json');
  assert.equal(f.mint, '2VhD6xfGpTr6KJUXAtdaZeKZpwuATdfTXDyFQZDcpump');
  const { address } = deriveBondingCurveAddress(f.mint);
  assert.equal(address, 'FWA7NJDqGEn35kKHhjz2gEQ7pwPN2d5DcY5n64FMw7rQ');
  assert.equal(address, f.address);
});

test('live curve decodes: reserves populated, not complete, not mayhem', () => {
  const f = fx('pump-curve-live.json');
  const d = decodePumpBondingCurve(f.base64);
  assert.ok(d);
  assert.equal(Buffer.from(f.base64, 'base64').length, PUMP_CURVE_ACCOUNT_SIZE);
  assert.ok(d.virtualTokenReserves > 0n && d.virtualSolReserves > 0n);
  assert.ok(d.realTokenReserves > 0n && d.realSolReserves > 0n);
  assert.equal(d.tokenTotalSupply, 1000000000000000n);
  assert.equal(d.complete, false);
  assert.equal(d.isMayhemMode, false);
  assert.equal(d.creator, '4Cbw76PzPFPMDW9VgrDxwJ1YngVX3bZyThvoKhfWNxWg');
});

test('mayhem curve: byte @81 is set, matching pump.fun API mayhem state', () => {
  const f = fx('pump-curve-mayhem.json');
  assert.equal(f.symbol, 'DUDE');
  assert.equal(f.apiMayhemState, 'active'); // independent source: pump.fun API
  const raw = Buffer.from(f.base64, 'base64');
  assert.equal(raw[81], 1);
  const d = decodePumpBondingCurve(f.base64);
  assert.ok(d);
  assert.equal(d.isMayhemMode, true);
  assert.equal(d.complete, false);
  assert.equal(d.creator, '2BVJ9ySSETMELvRau5iTEd1HAEGc6FLZn3KtuSVA8Gx7');
});

test('graduated curve decodes with complete = true', () => {
  const f = fx('pump-curve-graduated.json');
  const d = decodePumpBondingCurve(f.base64);
  assert.ok(d);
  assert.equal(d.complete, true);
  assert.equal(d.isMayhemMode, false);
  assert.equal(d.creator, 'GonSR4F7VTJgByzGspPC8eNyhoQrAg91V6nXe69cvt3G');
});

test('curve decoder fails closed on bad discriminator / short data', () => {
  assert.equal(decodePumpBondingCurve(Buffer.alloc(166, 9).toString('base64')), null);
  assert.equal(decodePumpBondingCurve(Buffer.alloc(40, 0).toString('base64')), null);
  assert.equal(decodePumpBondingCurve(null), null);
});

test('findProgramAddress is deterministic and rejects bad seeds', () => {
  const seeds = [Buffer.from('bonding-curve'), base58Decode('ZwmDxLu5RLm8ae9JjABfvUombuK9UDmZfaJFW8ypump')];
  const a = findProgramAddress(seeds, '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
  const b = findProgramAddress(seeds, '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
  assert.deepEqual(a, b);
  assert.throws(() => findProgramAddress([Buffer.alloc(33)], '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'));
});
