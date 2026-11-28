// Prompt 9c regression tests — two decided thresholds:
//   Item 1: §A.1 concentration exclusion minimum depth USD = $10,000 (venues.js)
//   Item 2: sellsim dust probe threshold USD = $100 (sellsim.js)

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import * as venuesMod from "../src/lib/venues/venues.js";
import * as sellsimMod from "../src/lib/checks/sellsim.js";
const { assessPool, CONCENTRATION_EXCLUSION_MIN_DEPTH_USD, WSOL_MINT, USDC_MINT } = venuesMod;
const { runSellSimulation, runRoundTripSimulation, DUST_PROBE_THRESHOLD_USD, USDT_MINT, SOL_MINT, TOKEN_PROGRAM_ID } = sellsimMod;
import { base58Encode } from "../src/lib/memo.js";

const fx = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/step4/${name}`, import.meta.url), "utf8"));
const pk = (b) => base58Encode(Buffer.alloc(32, b));

const MINT = "So11111111111111111111111111111111111111112".replace("So1", "Tkn");
const HOLDER = { address: pk(0x01), owner: pk(0x02), amountRaw: "10000000000" };
const SECOND = { address: pk(0x03), owner: pk(0x04), amountRaw: "5000000" };

function replayWithUsdcDepthUsd(targetUsd) {
  const f = fx("pool-raydium-amm-v4-usdc.json");
  const calls = structuredClone(f.calls);
  const rawPerSide = BigInt(Math.round((targetUsd / 2) * 1_000_000));
  for (const c of calls) {
    const info = c.result?.value?.data?.parsed?.info;
    if (info && info.mint === USDC_MINT) {
      info.tokenAmount.amount = rawPerSide.toString();
      info.tokenAmount.uiAmount = targetUsd / 2;
      info.tokenAmount.uiAmountString = String(targetUsd / 2);
    }
  }
  return {
    f,
    transport: {
      async call(method, params) {
        const hit = calls.find((c) => c.method === method && JSON.stringify(c.params) === JSON.stringify(params));
        if (!hit) throw new Error(`replay: missing ${method}`);
        return structuredClone(hit.result);
      },
    },
  };
}

function tokenAcctJson(amount) {
  return {
    data: { parsed: { info: { tokenAmount: { amount: String(amount) } } } },
    executable: false,
    lamports: 2039280,
    owner: TOKEN_PROGRAM_ID,
    rentEpoch: 0,
  };
}

test("Item 1: CONCENTRATION_EXCLUSION_MIN_DEPTH_USD === 10000", () => {
  assert.equal(CONCENTRATION_EXCLUSION_MIN_DEPTH_USD, 10000);
});

test("Item 1 repro (withheld): ~$1.51 verified depth keeps pool in concentration numerator and names depth + withheld", async () => {
  const { f, transport } = replayWithUsdcDepthUsd(1.51);
  const out = await assessPool({
    transport,
    venue: "raydium-amm-v4",
    poolAddress: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2",
    mint: USDC_MINT,
    solPriceUsd: f.solPrice.priceUsd,
    solPriceSource: f.solPrice.source,
    supplyRaw: BigInt(f.supplyRaw),
  });
  const phs = out.findings.poolHeldSupply;
  assert.equal(phs.vaultVerified, true);
  assert.equal(out.findings.usableLiquidity.twoSidedQuoteDepth, true);
  assert.equal(phs.quoteDepthUsd, 1.51);
  assert.equal(phs.excludedFromConcentrationNumerator, false);
  assert.match(phs.line, /\$1\.51/);
  assert.match(phs.line, /withheld|insufficient/i);
  assert.match(phs.exclusionBasis, /^not excluded:/);
  assert.match(phs.exclusionBasis, /\$1\.51/);
  assert.match(phs.exclusionBasis, /\$10,000/);
});

test("Item 1 repro (fires at boundary + Pool A): >= $10,000 excludes pool and basis names both measured depth and $10,000 threshold", async () => {
  const { f, transport } = replayWithUsdcDepthUsd(10000);
  const atBoundary = await assessPool({
    transport,
    venue: "raydium-amm-v4",
    poolAddress: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2",
    mint: USDC_MINT,
    solPriceUsd: f.solPrice.priceUsd,
    solPriceSource: f.solPrice.source,
    supplyRaw: BigInt(f.supplyRaw),
  });
  assert.equal(atBoundary.findings.poolHeldSupply.excludedFromConcentrationNumerator, true);
  assert.equal(atBoundary.findings.poolHeldSupply.line, "pool-held supply");
  assert.match(atBoundary.findings.poolHeldSupply.exclusionBasis, /\$10,000\.00/);
  assert.match(atBoundary.findings.poolHeldSupply.exclusionBasis, /\$10,000/);

  // Live Pool A (multi-million USD depth) still fires cleanly
  const fullTransport = {
    async call(method, params) {
      const hit = f.calls.find((c) => c.method === method && JSON.stringify(c.params) === JSON.stringify(params));
      if (!hit) throw new Error(`replay: missing ${method}`);
      return structuredClone(hit.result);
    },
  };
  const poolA = await assessPool({
    transport: fullTransport,
    venue: "raydium-amm-v4",
    poolAddress: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2",
    mint: WSOL_MINT,
    solPriceUsd: f.solPrice.priceUsd,
    solPriceSource: f.solPrice.source,
    supplyRaw: 100_000_000n * 10n ** 9n,
  });
  assert.equal(poolA.findings.poolHeldSupply.excludedFromConcentrationNumerator, true);
  assert.equal(poolA.findings.poolHeldSupply.line, "pool-held supply");
  assert.match(poolA.findings.poolHeldSupply.exclusionBasis, /\$10,000/);
});

test("Item 2: DUST_PROBE_THRESHOLD_USD === 100", () => {
  assert.equal(DUST_PROBE_THRESHOLD_USD, 100);
});

test("Item 2 repro (sub-$100 dust, >= $100 non-dust, unpriceable value-unknown, and --dust override)", async () => {
  const mkTransport = (postAmt) => ({
    async call() {
      return { context: { slot: 888 }, value: { err: null, logs: [], unitsConsumed: 1000, accounts: [tokenAcctJson(postAmt)] } };
    },
  });

  // (a) Sub-$100 via quote.swapUsdValue -> automatically labelled dust-size probe
  const dustOut = await runSellSimulation(MINT, {
    transport: mkTransport("9999999000"),
    jupiter: {
      async getQuote() {
        return { inAmount: "1000", outAmount: "2000", swapUsdValue: "12.50", routePlan: [{ swapInfo: { label: "Whirlpool" } }] };
      },
      async buildSwap() { return { swapTransaction: "dGVzdA==" }; },
    },
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: "1000",
    decimals: 6,
  });
  assert.equal(dustOut.dust, true);
  assert.match(dustOut.wording, /dust-size probe/);
  assert.match(dustOut.verdict_text, /dust-size probe/);

  // (b) >= $100 via quote.swapUsdValue -> NOT labelled dust and NOT unknown
  const bigOut = await runSellSimulation(MINT, {
    transport: mkTransport("9999000000"),
    jupiter: {
      async getQuote() {
        return { inAmount: "1000000", outAmount: "2000000", swapUsdValue: "100.00", routePlan: [{ swapInfo: { label: "Whirlpool" } }] };
      },
      async buildSwap() { return { swapTransaction: "dGVzdA==" }; },
    },
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: "1000000",
    decimals: 6,
  });
  assert.equal(bigOut.dust, false);
  assert.ok(!bigOut.wording.includes("dust-size probe"), bigOut.wording);
  assert.ok(!bigOut.wording.includes("probe value unknown"), bigOut.wording);
  assert.ok(!bigOut.verdict_text.includes("dust-size probe"), bigOut.verdict_text);

  // (b2) >= $100 with explicit --dust caller flag STILL forces dust label
  const forcedDust = await runSellSimulation(MINT, {
    transport: mkTransport("9999000000"),
    jupiter: {
      async getQuote() {
        return { inAmount: "1000000", outAmount: "5000000", swapUsdValue: "250.00", routePlan: [{ swapInfo: { label: "Whirlpool" } }] };
      },
      async buildSwap() { return { swapTransaction: "dGVzdA==" }; },
    },
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: "1000000",
    decimals: 6,
    dust: true,
  });
  assert.equal(forcedDust.dust, true);
  assert.match(forcedDust.wording, /dust-size probe/);

  // (b3) Round-trip gross USDC input value ($50 < $100 -> dust; $150 >= $100 -> not dust)
  const usdcDustRt = await runRoundTripSimulation(MINT, {
    transport: { async call() { throw new Error("not used"); } },
    jupiter: null,
    holder: HOLDER,
    inputMint: USDC_MINT,
    buyAmountRaw: "50000000", // $50 gross
    decimals: 6,
  });
  assert.equal(usdcDustRt.dust, true);
  assert.match(usdcDustRt.wording, /dust-size probe/);

  const usdcBigRt = await runRoundTripSimulation(MINT, {
    transport: { async call() { throw new Error("not used"); } },
    jupiter: null,
    holder: HOLDER,
    inputMint: USDT_MINT,
    buyAmountRaw: "150000000", // $150 gross
    decimals: 6,
  });
  assert.equal(usdcBigRt.dust, false);
  assert.ok(!usdcBigRt.wording.includes("dust-size probe"), usdcBigRt.wording);
  assert.ok(!usdcBigRt.wording.includes("probe value unknown"), usdcBigRt.wording);

  // (c) Unpriceable probe (no swapUsdValue, non-stablecoin) -> states token amount & probe value unknown
  const unknownVal = await runSellSimulation(MINT, {
    transport: mkTransport("9999000000"),
    jupiter: {
      async getQuote() {
        return { inAmount: "1000000", outAmount: "2000000", routePlan: [{ swapInfo: { label: "Whirlpool" } }] };
      },
      async buildSwap() { return { swapTransaction: "dGVzdA==" }; },
    },
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: "1000000",
    decimals: 6,
  });
  assert.equal(unknownVal.dust, false);
  assert.ok(unknownVal.wording.includes("1000000 base units"), unknownVal.wording);
  assert.match(unknownVal.wording, /probe value unknown/);
  assert.ok(!unknownVal.wording.includes("dust-size probe"), unknownVal.wording);
  assert.match(unknownVal.verdict_text, /probe value unknown/);

  // And SOL input without solPriceUsd or swapUsdValue is unpriceable (probe value unknown)
  const solUnknownRt = await runRoundTripSimulation(MINT, {
    transport: { async call() { throw new Error("not used"); } },
    jupiter: null,
    holder: HOLDER,
    inputMint: SOL_MINT,
    buyAmountRaw: "1000000",
    decimals: 6,
  });
  assert.equal(solUnknownRt.dust, false);
  assert.match(solUnknownRt.wording, /probe value unknown/);
});
