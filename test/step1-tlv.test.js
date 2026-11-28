// Step 1: Token-2022 TLV extension decoder known-answer tests.
// For each recorded mint account, the decoder's extension name list must
// exactly equal the extension list the RPC's jsonParsed encoding returned
// for the same account at capture time (stored in the fixture).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decodeMintExtensions, extensionNames, decodeScaledUiAmountConfig } from '../src/lib/chain/tlv.js';

const fx = (name) => JSON.parse(fs.readFileSync(new URL('./fixtures/step1/' + name, import.meta.url), 'utf8'));

for (const name of ['tlv-pyusd.json', 'tlv-usdg.json', 'tlv-pump-mayhem-mint.json', 'tlv-pumpswap-lp.json']) {
  test('TLV decoder matches jsonParsed for ' + name, () => {
    const f = fx(name);
    const decoded = decodeMintExtensions(f.base64);
    assert.ok(decoded, name);
    assert.deepEqual(extensionNames(decoded), f.jsonParsedExtensions, name);
  });
}

test('PYUSD carries the confidential-transfer extensions named in prep §A.4', () => {
  const f = fx('tlv-pyusd.json');
  assert.equal(f.address, '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo');
  const names = extensionNames(decodeMintExtensions(f.base64));
  assert.ok(names.includes('confidentialTransferMint'));
  assert.ok(names.includes('confidentialTransferFeeConfig'));
  assert.equal(decodeMintExtensions(f.base64).accountType, 1); // Mint
});

test('USDG mint address is the full 44-character Paxos mint', () => {
  const f = fx('tlv-usdg.json');
  assert.equal(f.address, '2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH');
  const names = extensionNames(decodeMintExtensions(f.base64));
  assert.ok(names.includes('confidentialTransferMint'));
});

test('extension-free Token-2022 mint (82 bytes) decodes to an empty list', () => {
  const f = fx('tlv-pumpswap-lp.json');
  assert.equal(Buffer.from(f.base64, 'base64').length, 82);
  assert.deepEqual(decodeMintExtensions(f.base64), { accountType: null, extensions: [] });
});

test('unpadded synthetic account (type byte at 82) also decodes', () => {
  const buf = Buffer.alloc(82 + 1 + 4 + 32);
  buf[82] = 1; // account type: Mint, directly after base state
  buf.writeUInt16LE(3, 83); // mintCloseAuthority
  buf.writeUInt16LE(32, 85);
  const d = decodeMintExtensions(buf);
  assert.deepEqual(extensionNames(d), ['mintCloseAuthority']);
});

test('scaled UI amount config: synthetic value round-trips', () => {
  // CORRECTED 2026-11-27 (repair-scaledui): the previous version of this
  // test encoded a factually wrong layout (type 24, 60 bytes, COption-tagged
  // authority). Live AAPLx bytes prove type 25, 56 bytes, bare Pod pubkey
  // @0, f64 @32, i64 @40, f64 @48. Assertions below are equivalent in
  // strength (same fields, same expected values); see
  // validation/deep-verify/repair-scaledui-log.md.
  const buf = Buffer.alloc(166 + 4 + 56);
  buf[165] = 1;
  buf.writeUInt16LE(25, 166); // scaledUiAmountConfig
  buf.writeUInt16LE(56, 168);
  // authority @0: all-zero Pod pubkey = None
  buf.writeDoubleLE(2.5, 170 + 32);
  buf.writeBigInt64LE(1893456000n, 170 + 40);
  buf.writeDoubleLE(3.25, 170 + 48);
  const names = extensionNames(decodeMintExtensions(buf));
  assert.deepEqual(names, ['scaledUiAmountConfig']);
  const cfg = decodeScaledUiAmountConfig(buf);
  assert.equal(cfg.authority, null);
  assert.equal(cfg.multiplier, 2.5);
  assert.equal(cfg.newMultiplier, 3.25);
  assert.equal(cfg.newMultiplierEffectiveTimestamp, 1893456000);
});

test('scaled UI amount config: LIVE AAPLx account decodes to its jsonParsed values', () => {
  const f = fx('tlv-aaplx-scaledui.json');
  assert.equal(f.address, 'XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp');
  assert.equal(f.slot, 474625205);
  const decoded = decodeMintExtensions(f.base64);
  assert.deepEqual(extensionNames(decoded), f.jsonParsedExtensions);
  assert.deepEqual(decodeScaledUiAmountConfig(f.base64), {
    authority: 'S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS',
    multiplier: 1.0032690125398187,
    newMultiplierEffectiveTimestamp: 1794447000,
    newMultiplier: 1.0038023030588032,
  });
});

test('scaled UI amount config: LIVE TSLAx account (neutral config) decodes', () => {
  const f = fx('tlv-tslax-scaledui.json');
  assert.equal(f.address, 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB');
  const names = extensionNames(decodeMintExtensions(f.base64));
  assert.ok(names.includes('scaledUiAmountConfig'));
  assert.ok(names.includes('pausableConfig'));
  assert.deepEqual(decodeScaledUiAmountConfig(f.base64), {
    authority: 'S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS',
    multiplier: 1,
    newMultiplierEffectiveTimestamp: 0,
    newMultiplier: 1,
  });
});

test('truncated TLV fails closed (null), never a partial list', () => {
  const f = fx('tlv-pyusd.json');
  const raw = Buffer.from(f.base64, 'base64');
  assert.equal(decodeMintExtensions(raw.subarray(0, 400)), null);
});
