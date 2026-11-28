// Step 1 live-verification tests: venue pool decoders against recorded
// mainnet fixtures (test/fixtures/step1/). Each fixture is a raw base64
// getAccountInfo response captured 2026-11-27 through the Helius proxy.
// The expected values below were read off the live accounts at capture time
// and cross-checked against the pools' known token pairs (DexScreener pair
// records + the venue programs' own ownership of the accounts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decodePool, poolMentionsMint, VENUES } from '../src/lib/chain/layouts.js';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const fx = (name) => JSON.parse(fs.readFileSync(new URL('./fixtures/step1/' + name, import.meta.url), 'utf8'));

test('raydium AMM v4: SOL/USDC pool decodes with specced offsets', () => {
  const f = fx('venue-raydium-amm-v4.json');
  assert.equal(f.address, '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2');
  const d = decodePool('raydium-amm-v4', f.base64);
  assert.ok(d);
  assert.equal(d.coinMint, SOL);
  assert.equal(d.pcMint, USDC);
  assert.equal(d.lpMint, '8HoQnePLqPj4M7PUDzfw8e3Ymdwgc7NLGnaTUapubyvu');
  assert.equal(d.poolCoinTokenAccount, 'DQyrAcCrDXQ7NeoqGgDCZwBvWDcYmFCjSb9JtteuvPpz');
  assert.equal(d.poolPcTokenAccount, 'HLmqeL62xR1QoZ1HKKbXRrdN1p3phKpxRMb2VVopvBBz');
  assert.ok(poolMentionsMint(d, SOL) && poolMentionsMint(d, USDC));
  assert.ok(!poolMentionsMint(d, 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'));
});

test('raydium CPMM: SOL/USDC pool decodes with specced offsets', () => {
  const f = fx('venue-raydium-cpmm.json');
  assert.equal(f.address, 'fAjTnZ9QqJkUmrr8cXutkYhpVge2qqtSZNt9qKn7YC2');
  // The live owner is the CPMM program; note it ends "...KP1C" — the prep
  // pack's "...KP1P" is a one-character typo (see layouts.js comment).
  assert.equal(f.owner, 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C');
  assert.equal(VENUES['raydium-cpmm'].programId, f.owner);
  const d = decodePool('raydium-cpmm', f.base64);
  assert.ok(d);
  assert.equal(d.token0Mint, SOL);
  assert.equal(d.token1Mint, USDC);
  assert.equal(d.lpMint, '6TLtYTBaLaLMhkkHz8kCdDc9ej54G4yd7kQKuptd9ipn');
  assert.equal(d.token0Vault, 'v3YN4d7JRhKFcwtex7qNtyg2r5hKYW96Cayb6GivSvY');
  assert.equal(d.token1Vault, 'HG2WgeYsjqQhnjhwHj7QdTVvjyWpFRk6VREAQ8MURv2u');
});

test('raydium CLMM: SOL/USDC pool decodes with specced offsets', () => {
  const f = fx('venue-raydium-clmm.json');
  assert.equal(f.address, '3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv');
  const d = decodePool('raydium-clmm', f.base64);
  assert.ok(d);
  assert.equal(d.tokenMint0, SOL);
  assert.equal(d.tokenMint1, USDC);
  assert.equal(d.tokenVault0, '4ct7br2vTPzfdmY3S5HLtTxcGSBfn6pnw98hsS6v359A');
  assert.equal(d.tokenVault1, '5it83u57VRrVgc51oNV19TTmAJuffPx5GtGwQr7gQNUo');
  assert.equal(VENUES['raydium-clmm'].lpMintField, null);
});

test('orca whirlpool: SOL/USDC pool decodes with specced offsets', () => {
  const f = fx('venue-orca-whirlpool.json');
  assert.equal(f.address, 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE');
  const d = decodePool('orca-whirlpool', f.base64);
  assert.ok(d);
  assert.equal(d.tokenMintA, SOL);
  assert.equal(d.tokenMintB, USDC);
  assert.equal(d.tokenVaultA, 'EUuUbDcafPrmVTD5M6qoJAoyyNbihBhugADAxRMn5he9');
  assert.equal(d.tokenVaultB, '2WLWEuKDgkDUccTpbwYp1GToYktiSB1cXvreHUwiSUVP');
});

test('pumpswap: USDC/SOL pool decodes with specced offsets', () => {
  const f = fx('venue-pumpswap.json');
  assert.equal(f.address, 'Gf7sXMoP8iRw4iiXmJ1nq4vxcRycbGXy5RL8a8LnTd3v');
  const d = decodePool('pumpswap', f.base64);
  assert.ok(d);
  assert.equal(d.baseMint, USDC);
  assert.equal(d.quoteMint, SOL);
  assert.equal(d.lpMint, '97w26BXNbjXmigPaaRPcRbuPRnnPV49PFyD3oLiwryg4');
  assert.equal(d.poolBaseTokenAccount, 'nML7msD1MiJHxFvhv4po1u6C4KpWr64ugKqc75DMuD2');
  assert.equal(d.poolQuoteTokenAccount, 'EjHirXt2bQd2DDNveagHHCWYzUwtY1iwNbBrV5j84e6j');
  assert.equal(d.lpSupply, 8547586591413n);
});

test('meteora DAMM v2: SOL/USDC pool decodes with IDL-derived offsets', () => {
  const f = fx('venue-meteora-damm-v2.json');
  assert.equal(f.address, '8Pm2kZpnxD3hoMmt4bjStX2Pw2Z9abpbHzZxMPqxPmie');
  const d = decodePool('meteora-damm-v2', f.base64);
  assert.ok(d);
  assert.equal(d.tokenAMint, SOL);
  assert.equal(d.tokenBMint, USDC);
  assert.equal(d.tokenAVault, 'sx8hCMCauCdbZ7sVBGSJmH7b7JmtuN8d8YwYmBpuPLH');
  assert.equal(d.tokenBVault, '8S8HjmPZr8tNNEmMj5pcqS5RN73uF6DmcUDEDaoUQ1Ei');
});

test('meteora DLMM: SOL/USDC pair decodes with IDL-derived offsets', () => {
  const f = fx('venue-meteora-dlmm.json');
  assert.equal(f.address, 'BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y');
  const d = decodePool('meteora-dlmm', f.base64);
  assert.ok(d);
  assert.equal(d.tokenXMint, SOL);
  assert.equal(d.tokenYMint, USDC);
  assert.equal(d.reserveX, 'DwZz4S1Z1LBXomzmncQRVKCYhjCqSAMQ6RPKbUAadr7H');
  assert.equal(d.reserveY, '4N22J4vW2juHocTntJNmXywSonYjkndCwahjZ2cYLDgb');
});

test('meteora DBC: virtual pool + config decode to the known pair', () => {
  const f = fx('venue-meteora-dbc.json');
  assert.equal(f.address, 'CuybUnXjtEiTRH7ku9TkFE7TWSQGjLgVxCWTmzRkjpGM');
  const d = decodePool('meteora-dbc', f.base64, f.config.base64);
  assert.ok(d);
  assert.equal(d.baseMint, 'AqmdZvNtiDbMq5SifeZGNc8ydDidp1sLr6AtbqqCs5S2');
  assert.equal(d.quoteMint, SOL); // from PoolConfig.quoteMint @8
  assert.equal(d.config, '2NBhqMfxB7Dgqwq2E1caDR8jT443EwZ34buz1wZxnATp');
  assert.equal(d.baseVault, '2u1dxZ6vp1XkUbfCTJ2e9LxHXPiLJSECm9QmSrSjWAUd');
  assert.equal(d.quoteVault, 'DFmcD5roMj9bm8L6wZrzjLHq2C349owU8aC8pjgYQoNx');
  assert.ok(poolMentionsMint(d, d.baseMint) && poolMentionsMint(d, SOL));
  // Without the config account the decode must fail closed, not guess.
  assert.equal(decodePool('meteora-dbc', f.base64), null);
});

test('decoders fail closed on wrong size, wrong venue, garbage', () => {
  const f = fx('venue-raydium-amm-v4.json');
  const raw = Buffer.from(f.base64, 'base64');
  assert.equal(decodePool('raydium-amm-v4', raw.subarray(0, 400).toString('base64')), null);
  assert.equal(decodePool('pumpswap', f.base64), null); // size + discriminator mismatch
  assert.equal(decodePool('raydium-amm-v4', Buffer.alloc(752, 7).toString('base64')).coinMint === SOL, false);
  assert.equal(decodePool('no-such-venue', f.base64), null);
  assert.equal(decodePool('raydium-amm-v4', 'not base64!!!'), null);
  assert.equal(decodePool('raydium-amm-v4', null), null);
});
