// Step 4 tests: venues + depth (§10.5 step 4).
// Offline: live mainnet responses recorded 2026-11-28 through the Helius
// localhost proxy are replayed from test/fixtures/step4/*.json through a
// stub transport. Depth expectations are recomputed from the recorded
// raw vault balances inside the tests, and cross-checked against the
// values the live run itself produced (fixture.assessed).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  computeDepth,
  zeroDepthFlag,
  fetchSolPriceUsd,
  parseJupiterSolPrice,
  parseBinanceSolPrice,
  uiFromRaw,
  WSOL_MINT,
  USDC_MINT,
  USDT_MINT,
  CONCENTRATED_LABEL,
} from '../src/lib/venues/depth.js';
import {
  assessPool,
  fetchPumpCurve,
  scanVenues,
  decodePumpSwapIsMayhemMode,
  mayhemHolderAnnotation,
  PUMPSWAP_IS_MAYHEM_MODE_OFFSET,
} from '../src/lib/venues/venues.js';
import { decodePumpBondingCurve } from '../src/lib/chain/layouts.js';

const fx = (name) => JSON.parse(fs.readFileSync(new URL('./fixtures/step4/' + name, import.meta.url), 'utf8'));
const fx1 = (name) => JSON.parse(fs.readFileSync(new URL('./fixtures/step1/' + name, import.meta.url), 'utf8'));

// Replay transport: answers exactly the calls recorded in a fixture.
function replayTransport(fixture, mutate = null) {
  const calls = mutate ? mutate(structuredClone(fixture.calls)) : fixture.calls;
  return {
    async call(method, params) {
      const hit = calls.find((c) => c.method === method && JSON.stringify(c.params) === JSON.stringify(params));
      if (!hit) throw new Error(`replay: no recorded call for ${method} ${JSON.stringify(params).slice(0, 80)}`);
      return structuredClone(hit.result);
    },
  };
}

const approx = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(b));

// ---------------------------------------------------------------------------
// Pure depth math (§1(d))
// ---------------------------------------------------------------------------

test('depth: stable-quoted CP pool -> USD depth = 2 x quote balance, labelled estimate', () => {
  const d = computeDepth({
    venue: 'raydium-amm-v4', mintA: WSOL_MINT, mintB: USDC_MINT,
    balanceA: { raw: 1000n * 10n ** 9n, decimals: 9 },
    balanceB: { raw: 5000n * 10n ** 6n, decimals: 6 },
    solPriceUsd: 70,
  });
  assert.equal(d.depthUsd, 10000);
  assert.equal(d.usdStatus, 'estimated');
  assert.equal(d.estimate, true);
  assert.match(d.label, /estimate/);
  assert.equal(d.twoSided, true);
  assert.equal(d.zeroDepth, false);
});

test('depth: USDT quote is also a stable quote', () => {
  const d = computeDepth({
    venue: 'pumpswap', mintA: 'SomeMint1111111111111111111111111111111111', mintB: USDT_MINT,
    balanceA: { raw: 10n, decimals: 0 }, balanceB: { raw: 250n * 10n ** 6n, decimals: 6 },
    solPriceUsd: null,
  });
  assert.equal(d.depthUsd, 500);
});

test('depth: WSOL-quoted CP pool -> 2 x SOL balance x SOL/USD', () => {
  const d = computeDepth({
    venue: 'pumpswap', mintA: USDC_MINT, mintB: WSOL_MINT,
    balanceA: { raw: 5000n * 10n ** 6n, decimals: 6 },
    balanceB: { raw: 100n * 10n ** 9n, decimals: 9 },
    solPriceUsd: 70, solPriceSource: 'test',
  });
  assert.equal(d.depthSol, 200);
  assert.equal(d.depthUsd, 14000);
  assert.equal(d.usdStatus, 'estimated');
});

test('depth: WSOL-quoted with NO price source -> SOL units, USD unknown, never invented', () => {
  const d = computeDepth({
    venue: 'raydium-cpmm', mintA: WSOL_MINT, mintB: 'SomeMint1111111111111111111111111111111111',
    balanceA: { raw: 100n * 10n ** 9n, decimals: 9 },
    balanceB: { raw: 10n, decimals: 0 },
    solPriceUsd: null,
  });
  assert.equal(d.depthUsd, null);
  assert.equal(d.depthSol, 200);
  assert.equal(d.usdStatus, 'unknown');
});

test('depth: non-stable non-SOL quote -> raw units, USD unknown', () => {
  const d = computeDepth({
    venue: 'meteora-damm-v2', mintA: 'MintA111111111111111111111111111111111111', mintB: 'MintB111111111111111111111111111111111111',
    balanceA: { raw: 5n, decimals: 0 }, balanceB: { raw: 7n, decimals: 0 },
    solPriceUsd: 70,
  });
  assert.equal(d.depthUsd, null);
  assert.equal(d.usdStatus, 'unknown');
  assert.equal(d.quoteMint, null);
});

test('depth: concentrated venues report vault balances labelled NOT in-range depth, no USD figure', () => {
  for (const venue of ['raydium-clmm', 'orca-whirlpool', 'meteora-dlmm']) {
    const d = computeDepth({
      venue, mintA: WSOL_MINT, mintB: USDC_MINT,
      balanceA: { raw: 100n * 10n ** 9n, decimals: 9 },
      balanceB: { raw: 100n * 10n ** 6n, decimals: 6 },
      solPriceUsd: 70,
    });
    assert.equal(d.label, CONCENTRATED_LABEL);
    assert.equal(d.depthUsd, null);
    assert.equal(d.balanceA.ui, 100);
    assert.equal(d.balanceB.ui, 100);
    assert.equal(d.zeroDepth, false, 'concentrated vault balances never trigger the zero-depth flag');
  }
});

test('depth: zero / one-sided CP pool -> zeroDepth and a Class 3 hard flag with 0 points', () => {
  const d = computeDepth({
    venue: 'raydium-amm-v4', mintA: 'MintA111111111111111111111111111111111111', mintB: WSOL_MINT,
    balanceA: { raw: 1000n, decimals: 0 }, balanceB: { raw: 0n, decimals: 9 },
    solPriceUsd: 70,
  });
  assert.equal(d.zeroDepth, true);
  const flag = zeroDepthFlag(d, { poolAddress: 'Pool111' });
  assert.equal(flag.key, 'zero-depth');
  assert.equal(flag.severity, 'hard');
  assert.equal(flag.class, 'class-3');
  assert.equal(flag.points, 0);
  assert.equal(flag.evidence.poolAddress, 'Pool111');
  // A healthy two-sided pool produces no flag.
  const ok = computeDepth({
    venue: 'raydium-amm-v4', mintA: WSOL_MINT, mintB: USDC_MINT,
    balanceA: { raw: 10n ** 9n, decimals: 9 }, balanceB: { raw: 10n ** 6n, decimals: 6 },
    solPriceUsd: 70,
  });
  assert.equal(zeroDepthFlag(ok), null);
});

test('uiFromRaw: exact decimal handling and bad input -> null', () => {
  assert.equal(uiFromRaw(1500000n, 6), 1.5);
  assert.equal(uiFromRaw(0n, 9), 0);
  assert.equal(uiFromRaw(null, 6), null);
  assert.equal(uiFromRaw(10n, 999), null);
});

// ---------------------------------------------------------------------------
// Price fallback chain
// ---------------------------------------------------------------------------

test('price parsers: v2 shape, v3 shape, Binance shape, garbage -> null', () => {
  assert.equal(parseJupiterSolPrice({ data: { [WSOL_MINT]: { price: '71.5' } } }), 71.5);
  assert.equal(parseJupiterSolPrice({ [WSOL_MINT]: { usdPrice: 71.25 } }), 71.25);
  assert.equal(parseJupiterSolPrice({}), null);
  assert.equal(parseJupiterSolPrice(null), null);
  assert.equal(parseBinanceSolPrice({ price: '70.01' }), 70.01);
  assert.equal(parseBinanceSolPrice({ code: 0, msg: 'restricted' }), null);
});

test('price chain: v2 fails (retired) -> v3 serves; all fail -> null (SOL-only depth)', async () => {
  const stub = async (url) => {
    if (url.includes('/price/v2')) return { ok: false, status: 404, json: async () => ({}) };
    if (url.includes('/price/v3')) return { ok: true, status: 200, json: async () => ({ [WSOL_MINT]: { usdPrice: 72 } }) };
    throw new Error('unexpected url ' + url);
  };
  const p = await fetchSolPriceUsd(stub);
  assert.equal(p.priceUsd, 72);
  assert.equal(p.source, 'jupiter-price-v3-lite');

  const dead = async () => ({ ok: false, status: 500, json: async () => ({}) });
  assert.equal(await fetchSolPriceUsd(dead), null);

  const binanceOnly = async (url) => {
    if (url.includes('binance')) return { ok: true, status: 200, json: async () => ({ price: '69.5' }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const p2 = await fetchSolPriceUsd(binanceOnly);
  assert.equal(p2.priceUsd, 69.5);
  assert.equal(p2.source, 'binance-public-solusdt');
});

// ---------------------------------------------------------------------------
// Live fixtures: depth proven on real pools
// ---------------------------------------------------------------------------

test('live fixture: Raydium AMM v4 SOL/USDC pool — stable-quoted depth = 2 x USDC vault', async () => {
  const f = fx('pool-raydium-amm-v4-usdc.json');
  const out = await assessPool({
    transport: replayTransport(f),
    venue: 'raydium-amm-v4',
    poolAddress: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
    mint: USDC_MINT,
    solPriceUsd: f.solPrice.priceUsd, solPriceSource: f.solPrice.source,
    supplyRaw: BigInt(f.supplyRaw),
  });
  assert.equal(out.status, 'ok');
  const usdcVault = out.vaults.find((v) => v.mint === USDC_MINT);
  const expected = 2 * usdcVault.ui;
  assert.ok(approx(out.findings.usableLiquidity.depth.depthUsd, expected, 1e-9));
  assert.ok(approx(out.findings.usableLiquidity.depth.depthUsd, f.assessed.findings.usableLiquidity.depth.depthUsd, 1e-9));
  assert.equal(out.findings.usableLiquidity.depth.usdStatus, 'estimated');
  assert.equal(out.flags.length, 0);
  // §A.3: per-call slots recorded, span present.
  assert.ok(out.calls.every((c) => typeof c.slot === 'number'));
  assert.equal(out.maxSlot - out.minSlot, out.slotSpan);
});

test('live fixture: PumpSwap USDC/WSOL pool — SOL-quoted depth = 2 x SOL x price', async () => {
  const f = fx('pool-pumpswap-usdc-solquote.json');
  const out = await assessPool({
    transport: replayTransport(f),
    venue: 'pumpswap',
    poolAddress: 'Gf7sXMoP8iRw4iiXmJ1nq4vxcRycbGXy5RL8a8LnTd3v',
    mint: USDC_MINT,
    solPriceUsd: f.solPrice.priceUsd, solPriceSource: f.solPrice.source,
    supplyRaw: BigInt(f.supplyRaw),
  });
  assert.equal(out.status, 'ok');
  assert.equal(out.decoded.isMayhemMode, false);
  const solVault = out.vaults.find((v) => v.mint === WSOL_MINT);
  const expected = 2 * solVault.ui * f.solPrice.priceUsd;
  assert.ok(approx(out.findings.usableLiquidity.depth.depthUsd, expected, 1e-9));
  assert.ok(approx(out.findings.usableLiquidity.depth.depthUsd, f.assessed.findings.usableLiquidity.depth.depthUsd, 1e-9));
});

// ---------------------------------------------------------------------------
// §A.1: three separate findings
// ---------------------------------------------------------------------------

test('§A.1: findings are three separate lines; exclusion only with verified two-sided depth', async () => {
  const f = fx('pool-raydium-amm-v4-usdc.json');
  const out = await assessPool({
    transport: replayTransport(f),
    venue: 'raydium-amm-v4',
    poolAddress: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
    mint: USDC_MINT,
    solPriceUsd: f.solPrice.priceUsd, solPriceSource: f.solPrice.source,
    supplyRaw: BigInt(f.supplyRaw),
  });
  const { poolHeldSupply, usableLiquidity, withdrawalControl } = out.findings;
  assert.equal(poolHeldSupply.line, 'pool-held supply');
  assert.equal(usableLiquidity.line, 'usable liquidity');
  assert.equal(withdrawalControl.line, 'withdrawal control');
  assert.equal(withdrawalControl.status, 'unknown', 'withdrawal control is never inferred from depth');
  assert.equal(poolHeldSupply.vaultVerified, true);
  assert.equal(poolHeldSupply.excludedFromConcentrationNumerator, true);
  assert.ok(poolHeldSupply.sharePct > 0 && poolHeldSupply.sharePct < 100);
});

test('§A.1: single-sided pool -> pool-held share stays in numerator, own fact line, zero-depth flag', async () => {
  const f = fx('pool-raydium-amm-v4-usdc.json');
  // Zero the WSOL (coin) vault in the replay: the pool becomes single-sided.
  const transport = replayTransport(f, (calls) => {
    for (const c of calls) {
      const info = c.result?.value?.data?.parsed?.info;
      if (info && info.mint === WSOL_MINT) {
        info.tokenAmount.amount = '0';
        info.tokenAmount.uiAmount = 0;
      }
    }
    return calls;
  });
  const out = await assessPool({
    transport,
    venue: 'raydium-amm-v4',
    poolAddress: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
    mint: USDC_MINT,
    solPriceUsd: f.solPrice.priceUsd, solPriceSource: f.solPrice.source,
    supplyRaw: BigInt(f.supplyRaw),
  });
  assert.equal(out.findings.poolHeldSupply.line, 'pool-held supply, single-sided possible');
  assert.equal(out.findings.poolHeldSupply.excludedFromConcentrationNumerator, false);
  assert.equal(out.flags.length, 1);
  assert.equal(out.flags[0].key, 'zero-depth');
  assert.equal(out.flags[0].points, 0);
});

// ---------------------------------------------------------------------------
// PumpSwap is_mayhem_mode (offset 243, IDL + live verified in Step 4)
// ---------------------------------------------------------------------------

test('pumpswap is_mayhem_mode: offset is 243; step-1 normal pool decodes false; garbage -> null', () => {
  assert.equal(PUMPSWAP_IS_MAYHEM_MODE_OFFSET, 243);
  const normal = fx1('venue-pumpswap.json');
  assert.equal(decodePumpSwapIsMayhemMode(normal.base64), false);
  assert.equal(decodePumpSwapIsMayhemMode('aGVsbG8='), null);
  assert.equal(decodePumpSwapIsMayhemMode(null), null);
});

test('live fixture: PumpSwap Mayhem pool decodes isMayhemMode = true at offset 243', async () => {
  const f = fx('pool-pumpswap-mayhem.json');
  const out = await assessPool({
    transport: replayTransport(f),
    venue: 'pumpswap',
    poolAddress: '118fFFyfMgwELF9JoUceNoRmnHxncPJwUT8ARNDqS7J',
    mint: 'FGBdiNjTnG9T4aLBvgZdMpgVx4DEpbnUz323Zth1pump',
    solPriceUsd: f.solPrice.priceUsd, solPriceSource: f.solPrice.source,
  });
  assert.equal(out.status, 'ok');
  assert.equal(out.decoded.isMayhemMode, true);
});

// ---------------------------------------------------------------------------
// pump.fun curve + Mayhem (§10.4)
// ---------------------------------------------------------------------------

test('live fixture: DUDE Mayhem curve — agent annotated (never a whale), 24h burn annotated', async () => {
  const f = fx('curve-dude-mayhem.json');
  const out = await fetchPumpCurve({
    transport: replayTransport(f),
    mint: 'B9CrpCNzNHMv15yTUmezbd2DZQppZcB6n36MWU6pump',
    solPriceUsd: f.solPrice.priceUsd, solPriceSource: f.solPrice.source,
  });
  assert.equal(out.status, 'ok');
  assert.equal(out.isMayhemMode, true);
  assert.equal(out.complete, false);
  assert.equal(out.mayhem.agentPosition.annotatedAs, 'mayhem-protocol-agent-position');
  assert.equal(out.mayhem.agentPosition.presentedAsWhale, false);
  assert.equal(out.mayhem.scheduledBurn.annotated, true);
  assert.match(out.mayhem.scheduledBurn.note, /24h burn/);
  assert.ok(out.spotPriceQuote > 0);
  assert.equal(out.depth.usdStatus, 'estimated');
  const ann = mayhemHolderAnnotation(49.8);
  assert.equal(ann.presentedAsWhale, false);
  assert.equal(ann.sharePct, 49.8);
});

test('mayhem curve: USDC-quoted variant does USDC math, not SOL math', async () => {
  const f1 = fx1('pump-curve-mayhem.json');
  const curve = decodePumpBondingCurve(f1.base64);
  const transport = {
    async call(method, params) {
      assert.equal(method, 'getAccountInfo');
      return { context: { slot: f1.slot }, value: { data: [f1.base64, 'base64'], owner: f1.owner } };
    },
  };
  const out = await fetchPumpCurve({
    transport,
    mint: f1.mint,
    quoteMint: USDC_MINT,
    solPriceUsd: 999, // a wrong SOL price must NOT leak into USDC math
  });
  assert.equal(out.status, 'ok');
  assert.equal(out.quoteMint, USDC_MINT);
  const expectedUsdc = Number(curve.realSolReserves) / 10 ** 6;
  assert.ok(approx(out.depth.depthUsd, expectedUsdc, 1e-9));
  assert.match(out.depth.label, /USDC-quoted/);
  assert.match(out.mayhem.quoteHandling, /USDC-quoted/);
});

// ---------------------------------------------------------------------------
// Scaled-UI passthrough + scan-level evidence span (§A.3)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Deep-verify Round 3, Lane 1 repair regressions (F1, F2)
// F1: concentrated venues and Meteora DBC produce NO §1(d) depth figure, so
// no verified two-sided quote depth can exist for them and the §A.1
// exclusion must not fire (basis must not claim a verification that did
// not happen). F2: two-sidedness is a property of the two verified vault
// balances, not of price convertibility — a WSOL-quoted constant-product
// pool with both vaults verified is two-sided even when no SOL/USD price
// is available (depth then ships in SOL units, quoteDepthUsd null).
// ---------------------------------------------------------------------------

// Transport serving a step-1 pool fixture (base64) plus synthetic
// jsonParsed vault accounts with both balances present and > 0.
function fixturePoolTransport(poolFixture, vaultsByAddress, configFixture = null) {
  return {
    async call(method, params) {
      assert.equal(method, 'getAccountInfo');
      const [address, opts] = params;
      if (address === poolFixture.address) {
        return { context: { slot: poolFixture.slot }, value: { data: [poolFixture.base64, 'base64'], owner: poolFixture.owner } };
      }
      if (configFixture && address === configFixture.address) {
        return { context: { slot: poolFixture.slot }, value: { data: [configFixture.base64, 'base64'], owner: configFixture.owner } };
      }
      const v = vaultsByAddress[address];
      if (v && opts?.encoding === 'jsonParsed') {
        return {
          context: { slot: poolFixture.slot },
          value: {
            data: {
              parsed: {
                info: {
                  mint: v.mint,
                  owner: 'VaultOwner111111111111111111111111111111111',
                  tokenAmount: { amount: v.amount, decimals: v.decimals, uiAmount: v.uiAmount },
                },
              },
            },
            owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
          },
        };
      }
      throw new Error('fixturePoolTransport: unexpected call ' + address);
    },
  };
}

test('R3-F1: Raydium CLMM (concentrated) -> NO §A.1 exclusion, basis honest, balances still labelled NOT in-range', async () => {
  const f = fx1('venue-raydium-clmm.json');
  const transport = fixturePoolTransport(f, {
    '4ct7br2vTPzfdmY3S5HLtTxcGSBfn6pnw98hsS6v359A': { mint: WSOL_MINT, amount: '100000000000', decimals: 9, uiAmount: 100 },
    '5it83u57VRrVgc51oNV19TTmAJuffPx5GtGwQr7gQNUo': { mint: USDC_MINT, amount: '100000000', decimals: 6, uiAmount: 100 },
  });
  const out = await assessPool({
    transport, venue: 'raydium-clmm', poolAddress: f.address, mint: USDC_MINT,
    solPriceUsd: 70, solPriceSource: 'test', supplyRaw: 1000000n * 10n ** 6n,
  });
  assert.equal(out.status, 'ok');
  const d = out.findings.usableLiquidity.depth;
  assert.equal(d.twoSided, true, 'both vault balances are present and > 0');
  assert.equal(d.depthUsd, null);
  assert.equal(d.label, CONCENTRATED_LABEL);
  assert.equal(d.balanceA.ui, 100);
  assert.equal(d.balanceB.ui, 100);
  assert.equal(out.findings.usableLiquidity.twoSidedQuoteDepth, false, 'no depth figure exists for concentrated venues, so no verified two-sided quote depth');
  const phs = out.findings.poolHeldSupply;
  assert.equal(phs.vaultVerified, true);
  assert.equal(phs.excludedFromConcentrationNumerator, false);
  assert.equal(phs.line, 'pool-held supply, single-sided possible');
  assert.match(phs.exclusionBasis, /^not excluded:/);
  assert.equal(out.flags.length, 0, 'concentrated venues never fire the zero-depth flag');
});

test('R3-F1: Meteora DBC -> NO §A.1 exclusion, basis honest, no depth figure claimed', async () => {
  const f = fx1('venue-meteora-dbc.json');
  const baseMint = 'AqmdZvNtiDbMq5SifeZGNc8ydDidp1sLr6AtbqqCs5S2';
  const transport = fixturePoolTransport(f, {
    '2u1dxZ6vp1XkUbfCTJ2e9LxHXPiLJSECm9QmSrSjWAUd': { mint: baseMint, amount: '500000000000000', decimals: 6, uiAmount: 500000000 },
    'DFmcD5roMj9bm8L6wZrzjLHq2C349owU8aC8pjgYQoNx': { mint: WSOL_MINT, amount: '10000000000', decimals: 9, uiAmount: 10 },
  }, f.config);
  const out = await assessPool({
    transport, venue: 'meteora-dbc', poolAddress: f.address, mint: baseMint,
    solPriceUsd: 70, solPriceSource: 'test', supplyRaw: 1000000000n * 10n ** 6n,
  });
  assert.equal(out.status, 'ok');
  const d = out.findings.usableLiquidity.depth;
  assert.equal(d.depthUsd, null);
  assert.equal(d.label, 'depth not computed for this venue kind');
  assert.equal(out.findings.usableLiquidity.twoSidedQuoteDepth, false);
  const phs = out.findings.poolHeldSupply;
  assert.equal(phs.vaultVerified, true);
  assert.equal(phs.excludedFromConcentrationNumerator, false);
  assert.equal(phs.line, 'pool-held supply, single-sided possible');
  assert.match(phs.exclusionBasis, /^not excluded:/);
});

test('R3-F2: two-sided WSOL PumpSwap pool with SOL/USD price UNAVAILABLE -> exclusion fires, quoteDepthUsd null surfaced', async () => {
  const f = fx('pool-pumpswap-usdc-solquote.json');
  const out = await assessPool({
    transport: replayTransport(f),
    venue: 'pumpswap',
    poolAddress: 'Gf7sXMoP8iRw4iiXmJ1nq4vxcRycbGXy5RL8a8LnTd3v',
    mint: USDC_MINT,
    solPriceUsd: null, solPriceSource: null,
    supplyRaw: BigInt(f.supplyRaw),
  });
  assert.equal(out.status, 'ok');
  const d = out.findings.usableLiquidity.depth;
  assert.equal(d.twoSided, true);
  assert.equal(d.depthUsd, null, 'USD unknown when every price source fails (§1(d))');
  assert.equal(d.usdStatus, 'unknown');
  assert.ok(d.depthSol > 0, 'depth verified in SOL units');
  assert.ok(approx(d.depthSol, f.assessed.findings.usableLiquidity.depth.depthSol, 1e-9), 'same SOL-units depth as the priced live recording');
  assert.equal(out.findings.usableLiquidity.twoSidedQuoteDepth, true, 'two-sidedness is a property of the verified vault balances, not of price convertibility');
  const phs = out.findings.poolHeldSupply;
  assert.equal(phs.excludedFromConcentrationNumerator, false);
  assert.equal(phs.line, 'pool-held supply, exclusion withheld (USD quote depth unknown; cannot verify $10,000 minimum)');
  assert.equal(phs.quoteDepthUsd, null, 'quoteDepthUsd honestly null/unknown, never invented');
  assert.equal(phs.exclusionBasis, 'not excluded: verified two-sided quote depth in SOL only (USD depth unknown; cannot verify $10,000 minimum threshold, §A.1)');
});

test('scanVenues: scaled-UI config surfaced verbatim; evidence carries slot span', async () => {
  const scaled = { authority: 'Auth1111111111111111111111111111111111111', multiplier: 2, newMultiplier: null, newMultiplierEffectiveTimestamp: null };
  const transport = {
    async call(method) {
      if (method === 'getProgramAccounts') return [];
      if (method === 'getAccountInfo') return { context: { slot: 4242 }, value: null };
      throw new Error('unexpected ' + method);
    },
  };
  const out = await scanVenues('SomeMint111111111111111111111111111111111', {
    transport, priceLookup: false, paceMs: 0, scaledUiAmountConfig: scaled,
  });
  assert.deepEqual(out.scaledUiAmountConfig, scaled);
  assert.equal(out.pumpCurve.status, 'no-bonding-curve-account');
  assert.equal(out.evidence.minSlot, 4242);
  assert.equal(out.evidence.maxSlot, 4242);
  assert.equal(out.evidence.slotSpan, 0);
  // No pools found is a discovery result, not a zero-depth flag.
  assert.equal(out.flags.length, 0);
});

// ---------------------------------------------------------------------------
// Solve-and-enhance Item 5: Meteora DBC depth.
// Live evidence (validation/solve-enhance/item5-dbc-depth.md): on
// NON-migrated DBC pools the pool account's baseReserve equals the base
// vault balance exactly and the quote vault holds quoteReserve plus
// unclaimed fees; on MIGRATED pools the reserves stay frozen at
// migration-time values while the vaults drain (one live sample:
// quoteReserve 85 SOL vs quote vault 0). Depth is therefore the actual
// quote vault balance, only for non-migrated pools whose reserves
// cross-check (vault >= reserve, both sides). This CHANGES the §A.1
// exclusion for that case only: a verified non-migrated DBC pool may
// now exclude; migrated/divergent DBC pools still never exclude (the
// R3-F1 DBC test above uses the migrated fixture and still passes).
// ---------------------------------------------------------------------------

test('Item5 DBC: non-migrated, reserves cross-check -> depth = actual quote vault balance, exclusion fires', async () => {
  const f = fx('venue-meteora-dbc-nonmigrated.json');
  const baseMint = 'AqmdZvNtiDbMq5SifeZGNc8ydDidp1sLr6AtbqqCs5S2';
  const transport = fixturePoolTransport(f, {
    '2u1dxZ6vp1XkUbfCTJ2e9LxHXPiLJSECm9QmSrSjWAUd': { mint: baseMint, amount: '500000000000000', decimals: 6, uiAmount: 500000000 },
    'DFmcD5roMj9bm8L6wZrzjLHq2C349owU8aC8pjgYQoNx': { mint: WSOL_MINT, amount: '10000000000', decimals: 9, uiAmount: 10 },
  }, f.config);
  const out = await assessPool({
    transport, venue: 'meteora-dbc', poolAddress: f.address, mint: baseMint,
    solPriceUsd: 70, solPriceSource: 'test', supplyRaw: 1000000000n * 10n ** 6n,
  });
  assert.equal(out.status, 'ok');
  const d = out.findings.usableLiquidity.depth;
  assert.equal(d.kind, 'bonding-curve');
  assert.equal(d.depthVerified, true);
  assert.equal(d.depthStatus, 'verified');
  assert.equal(d.depthSol, 10, 'quote vault balance in SOL, NOT doubled');
  assert.equal(d.depthUsd, 700);
  assert.equal(d.usdStatus, 'actual');
  assert.match(d.label, /actual quote vault balance/);
  assert.equal(d.dbc.isMigrated, false);
  assert.equal(out.findings.usableLiquidity.twoSidedQuoteDepth, true);
  const phs = out.findings.poolHeldSupply;
  assert.equal(phs.excludedFromConcentrationNumerator, false, 'depth is $700.00 (< $10,000 minimum), so §A.1 exclusion is withheld');
  assert.equal(phs.line, 'pool-held supply, exclusion withheld (verified quote depth $700.00 is below $10,000 minimum)');
  assert.equal(out.flags.length, 0);
});

test('Item5 DBC: reserves above vault balances (divergence) -> NO figure, NO exclusion', async () => {
  const f = fx('venue-meteora-dbc-nonmigrated.json');
  const baseMint = 'AqmdZvNtiDbMq5SifeZGNc8ydDidp1sLr6AtbqqCs5S2';
  // Quote vault (5 SOL) below the pool account's quoteReserve (9 SOL).
  const transport = fixturePoolTransport(f, {
    '2u1dxZ6vp1XkUbfCTJ2e9LxHXPiLJSECm9QmSrSjWAUd': { mint: baseMint, amount: '500000000000000', decimals: 6, uiAmount: 500000000 },
    'DFmcD5roMj9bm8L6wZrzjLHq2C349owU8aC8pjgYQoNx': { mint: WSOL_MINT, amount: '5000000000', decimals: 9, uiAmount: 5 },
  }, f.config);
  const out = await assessPool({
    transport, venue: 'meteora-dbc', poolAddress: f.address, mint: baseMint,
    solPriceUsd: 70, solPriceSource: 'test', supplyRaw: 1000000000n * 10n ** 6n,
  });
  const d = out.findings.usableLiquidity.depth;
  assert.equal(d.depthUsd, null);
  assert.equal(d.depthSol, null);
  assert.equal(d.depthVerified, false);
  assert.equal(d.depthStatus, 'reserve-vault-divergence');
  assert.equal(out.findings.usableLiquidity.twoSidedQuoteDepth, false);
  assert.equal(out.findings.poolHeldSupply.excludedFromConcentrationNumerator, false);
  assert.match(out.findings.poolHeldSupply.exclusionBasis, /^not excluded:/);
});

test('Item5 DBC: migrated pool keeps NO figure even with fat vaults (reserves are frozen accounting)', async () => {
  const f = fx1('venue-meteora-dbc.json'); // isMigrated = 1 in the recorded live account
  const baseMint = 'AqmdZvNtiDbMq5SifeZGNc8ydDidp1sLr6AtbqqCs5S2';
  const transport = fixturePoolTransport(f, {
    '2u1dxZ6vp1XkUbfCTJ2e9LxHXPiLJSECm9QmSrSjWAUd': { mint: baseMint, amount: '500000000000000', decimals: 6, uiAmount: 500000000 },
    'DFmcD5roMj9bm8L6wZrzjLHq2C349owU8aC8pjgYQoNx': { mint: WSOL_MINT, amount: '10000000000', decimals: 9, uiAmount: 10 },
  }, f.config);
  const out = await assessPool({
    transport, venue: 'meteora-dbc', poolAddress: f.address, mint: baseMint,
    solPriceUsd: 70, solPriceSource: 'test', supplyRaw: 1000000000n * 10n ** 6n,
  });
  const d = out.findings.usableLiquidity.depth;
  assert.equal(d.depthStatus, 'migrated');
  assert.equal(d.depthUsd, null);
  assert.equal(d.depthVerified, false);
  assert.equal(out.findings.poolHeldSupply.excludedFromConcentrationNumerator, false);
});

test('Item5 DBC: computeDepth without reserve evidence claims no figure (back-compat)', () => {
  const d = computeDepth({
    venue: 'meteora-dbc', mintA: 'BaseMint1111111111111111111111111111111111', mintB: WSOL_MINT,
    balanceA: { raw: 1000n, decimals: 6 }, balanceB: { raw: 1000n, decimals: 9 },
    solPriceUsd: 70,
  });
  assert.equal(d.depthUsd, null);
  assert.equal(d.label, 'depth not computed for this venue kind');
  assert.equal(d.depthVerified, false);
});

test('Item5 DBC: zero quote vault on a verified curve -> zeroDepth fact AND zero-depth FLAG (#24)', async () => {
  const f = fx('venue-meteora-dbc-nonmigrated.json');
  const baseMint = 'AqmdZvNtiDbMq5SifeZGNc8ydDidp1sLr6AtbqqCs5S2';
  // Patch reserves down to 0 so the cross-check passes with an empty quote vault.
  const patched = structuredClone(f);
  const buf = Buffer.from(patched.base64, 'base64');
  buf.writeBigUInt64LE(0n, 240);
  patched.base64 = buf.toString('base64');
  const transport = fixturePoolTransport(patched, {
    '2u1dxZ6vp1XkUbfCTJ2e9LxHXPiLJSECm9QmSrSjWAUd': { mint: baseMint, amount: '500000000000000', decimals: 6, uiAmount: 500000000 },
    'DFmcD5roMj9bm8L6wZrzjLHq2C349owU8aC8pjgYQoNx': { mint: WSOL_MINT, amount: '0', decimals: 9, uiAmount: 0 },
  }, patched.config);
  const out = await assessPool({
    transport, venue: 'meteora-dbc', poolAddress: patched.address, mint: baseMint,
    solPriceUsd: 70, solPriceSource: 'test', supplyRaw: 1000000000n * 10n ** 6n,
  });
  const d = out.findings.usableLiquidity.depth;
  assert.equal(d.depthVerified, true);
  assert.equal(d.zeroDepth, true);
  assert.equal(d.depthSol, 0);
  assert.equal(out.flags.length, 1, 'verified bonding-curve with zeroDepth emits zero-depth flag (#24)');
  assert.equal(out.flags[0].key, 'zero-depth');
  assert.equal(out.findings.poolHeldSupply.excludedFromConcentrationNumerator, false);
});
