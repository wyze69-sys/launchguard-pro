// Step 6 (sell simulation) — offline tests against recorded fixtures
// (test/fixtures/step6/**, captured live 2026-11-28 — see
// validation/step6-sellsim.md) plus synthetic stubs for the failure
// classes. Covers all three layers, all three verdict states, the
// §A.2 cause classes, the §A.2 wording bans, and the §10.2 gate
// wiring (blocked probe -> hard gate input; absent input -> gate
// output identical to baseline; success -> fact only).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import {
  createJupiterClient,
  runSellSimulation,
  toGateInput,
  buildTransferProbeTransaction,
  classifySimFailure,
  WHAT_SUCCESS_DOES_NOT_PROVE,
  SOL_MINT,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "../src/lib/checks/sellsim.js";
import { runGate, validatePolicy } from "../src/lib/scoring/gate.js";
import { createStubTransport, makeResponder, MINT_CLASSIC } from "./step2-stub.js";

const fixture = async (name) =>
  JSON.parse(await readFile(new URL(`./fixtures/step6/${name}`, import.meta.url), "utf8"));

const liveHolder = await fixture("live-holder.json");
const HOLDER = liveHolder.holder;
const SECOND = liveHolder.second;
const MINT = liveHolder.mint;
const AMOUNT = "1000000";
const PRE = BigInt(HOLDER.amountRaw);

function simResult({ err = null, logs = [], postAmount = null, slot = 424242 }) {
  return {
    context: { slot },
    value: {
      err,
      logs,
      unitsConsumed: 12345,
      accounts:
        postAmount === null
          ? []
          : [{ data: { parsed: { info: { tokenAmount: { amount: String(postAmount) } } } }, executable: false, lamports: 0, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rentEpoch: 0 }],
    },
  };
}

function transportReturning(sim) {
  return {
    calls: [],
    async call(method, params) {
      this.calls.push(method);
      if (method === "simulateTransaction") return sim;
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
}

// Added by the L5-D1 pass-2 repair: a transportReturning variant that
// also answers the classifier's corroboration reads — the holder
// token account's on-chain state and the mint's extension list.
function transportWithAccountState(sim, { holderState = "initialized", mintExtensions = [] } = {}) {
  const base = transportReturning(sim);
  return {
    calls: base.calls,
    async call(method, params) {
      if (method === "getAccountInfo") {
        base.calls.push(method);
        if (params?.[0] === HOLDER.address) {
          return { value: { data: { parsed: { info: { state: holderState } } } } };
        }
        return { value: { data: { parsed: { info: { extensions: mintExtensions } } } } };
      }
      return base.call(method, params);
    },
  };
}

const jupiterWith = ({ quote, swapTx = "dGVzdA==" }) => ({
  async getQuote() { return quote; },
  async buildSwap() { return { swapTransaction: swapTx }; },
});

const recordedQuote = await fixture("live-quote-wif-sol.json");
const recordedSimL2 = await fixture("live-sim-layer2.json");
const recordedSimL3 = await fixture("live-sim-layer3.json");

// --- Layer 2 success, from the recorded live fixtures ----------------------

test("layer 2: recorded live quote + recorded simulation -> succeeded, balance change verified, §A.2 wording", async () => {
  const transport = transportReturning(recordedSimL2);
  const result = await runSellSimulation(MINT, {
    transport,
    jupiter: jupiterWith({ quote: recordedQuote }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: liveHolder.decimals,
    tokenProgramId: liveHolder.programId,
  });
  assert.equal(result.verdict, "succeeded");
  assert.equal(result.verdict_text, "sell simulation succeeded");
  assert.equal(result.layer, 2);
  assert.equal(result.evidence.balance_change.decrease_raw, AMOUNT);
  assert.equal(result.evidence.holder_account, HOLDER.address);
  assert.equal(typeof result.evidence.slot, "number");
  assert.ok(result.wording.startsWith(`A sell of ${AMOUNT} base units of ${MINT} via Jupiter route`), result.wording);
  assert.ok(result.wording.includes(`at slot ${result.evidence.slot}`), result.wording);
  assert.ok(result.wording.includes("This proves only that this sell, of this size, by this account, at this moment, passed"), result.wording);
  assert.equal(result.not_proof, WHAT_SUCCESS_DOES_NOT_PROVE);
  assert.equal(result.sell_block, null);
  assert.equal(toGateInput(result), null); // success is a fact only
});

// --- Layer 1 no route -> layer 3, from the recorded live fixture -----------

test("layer 1 no route -> recorded as 'no route found' (never a failure) and layer 3 transfer probe succeeds", async () => {
  const transport = transportReturning(recordedSimL3);
  const result = await runSellSimulation(MINT, {
    transport,
    jupiter: jupiterWith({ quote: null }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: liveHolder.decimals,
    tokenProgramId: liveHolder.programId,
  });
  assert.equal(result.evidence.no_route_found, true);
  assert.equal(result.evidence.jupiter_status, "no-route");
  assert.equal(result.verdict, "succeeded");
  assert.equal(result.layer, 3);
  assert.ok(result.wording.includes("transfer probe (layer 3)"), result.wording);
  assert.ok(result.wording.includes("not DEX sellability"), result.wording);
  assert.equal(result.sell_block, null);
});

// --- Failure cause classes ---------------------------------------------------

test("layer 3 frozen account -> failed, confirmed-restriction, sell_block gate input with §A.2 wording", async () => {
  const sim = simResult({
    err: { InstructionError: [0, { Custom: 17 }] },
    logs: ["Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: account is frozen"],
  });
  const result = await runSellSimulation(MINT, {
    transport: transportReturning(sim),
    jupiter: null,
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.verdict, "failed");
  assert.ok(result.verdict_text.startsWith("sell attempt failed: "), result.verdict_text);
  assert.equal(result.cause_class, "confirmed-restriction");
  assert.ok(result.reason.includes("frozen"), result.reason);
  assert.ok(result.sell_block, "blocked probe must produce a gate input");
  assert.equal(result.sell_block.gate_key, "sellProbeBlocked");
  const gateInput = toGateInput(result);
  assert.equal(gateInput.length, 1);
  assert.equal(gateInput[0].action, "block"); // fixed documented default
  assert.ok(gateInput[0].detail.includes("cause class: confirmed restriction"), gateInput[0].detail);
});

test("layer 2 transfer-hook rejection -> failed, confirmed-restriction", async () => {
  const sim = simResult({
    // CORRECTED under CHARTER §4 (deep-verify FULL, L5-D1): the hook
    // rejection was previously carried ONLY by a log line, with an
    // undecodable Custom:1 error — that pinned exactly the log-text
    // classification L5-D1 confirms as a defect. The rejection is now
    // carried by the structured error itself (the form the unified
    // classifier decodes); the log lines are unchanged and are no
    // longer consulted. Assertions below are unchanged.
    err: "transfer hook rejected the transfer",
    logs: ["Program log: TransferHook execute", "Program HookProg111111111111111111111111111111111 failed: transfer hook rejected the transfer"],
  });
  const result = await runSellSimulation(MINT, {
    transport: transportReturning(sim),
    jupiter: jupiterWith({ quote: recordedQuote }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.layer, 2);
  assert.equal(result.verdict, "failed");
  assert.equal(result.cause_class, "confirmed-restriction");
  assert.ok(result.reason.includes("transfer-hook"), result.reason);
  assert.ok(result.sell_block);
});

test("layer 2 slippage -> failed, ordinary class, NO sell_block", async () => {
  const sim = simResult({
    err: { InstructionError: [1, { Custom: 6001 }] },
    logs: ["Program log: slippage tolerance exceeded"],
  });
  const result = await runSellSimulation(MINT, {
    transport: transportReturning(sim),
    jupiter: jupiterWith({ quote: recordedQuote }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.verdict, "failed");
  assert.equal(result.cause_class, "ordinary");
  assert.equal(result.sell_block, null);
  assert.equal(toGateInput(result), null);
});

test("layer 2 lamports/fee failure for the holder-payer -> unknown, NOT failed, no sell_block", async () => {
  const sim = simResult({
    err: { InstructionError: [0, "InsufficientFundsForFee"] },
    logs: ["Transfer: insufficient lamports 100, need 5000"],
  });
  const result = await runSellSimulation(MINT, {
    transport: transportReturning(sim),
    jupiter: jupiterWith({ quote: recordedQuote }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.verdict, "unknown");
  assert.equal(result.verdict_text, "unknown");
  assert.equal(result.cause_class, "inconclusive");
  assert.equal(result.sell_block, null);
});

test("layer 2 clean simulation WITHOUT the expected balance change -> unknown, success is not claimed", async () => {
  const sim = simResult({ err: null, postAmount: PRE.toString() }); // no decrease
  const result = await runSellSimulation(MINT, {
    transport: transportReturning(sim),
    jupiter: jupiterWith({ quote: recordedQuote }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.verdict, "unknown");
  assert.ok(result.reason.includes("not claimed") || result.reason.includes("instead of the expected"), result.reason);
  assert.equal(result.sell_block, null);
});

// --- Dependency honesty -------------------------------------------------------

test("Jupiter unavailable -> degrades to layer 3 and the result says which happened", async () => {
  const jupiter = {
    async getQuote() { throw Object.assign(new Error("Jupiter quote request failed: network unreachable"), { name: "JupiterError", kind: "unavailable" }); },
    async buildSwap() { throw new Error("must not be called"); },
  };
  const result = await runSellSimulation(MINT, {
    transport: transportReturning(recordedSimL3),
    jupiter,
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.evidence.jupiter_status, "unavailable");
  assert.equal(result.layer, 3);
  assert.equal(result.verdict, "succeeded");
});

test("Jupiter rate-limited with no second holder -> unknown, reason names the rate limit and the missing layer-3 input", async () => {
  const jupiter = {
    async getQuote() { throw Object.assign(new Error("Jupiter quote failed: HTTP 429 (rate limited)"), { name: "JupiterError", kind: "rate-limited" }); },
    async buildSwap() { throw new Error("must not be called"); },
  };
  const result = await runSellSimulation(MINT, {
    transport: transportReturning(recordedSimL3),
    jupiter,
    holder: HOLDER,
    secondHolder: null,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.verdict, "unknown");
  assert.equal(result.evidence.jupiter_status, "rate-limited");
  assert.ok(result.reason.includes("rate-limited"), result.reason);
});

// --- Jupiter client: caching + spacing (§1(b) discipline) ---------------------

test("jupiter client: quotes cached per mint+pair+amount per run; starts spaced", async () => {
  let fetches = 0;
  const sleeps = [];
  const client = createJupiterClient({
    fetchImpl: async () => {
      fetches += 1;
      return { ok: true, status: 200, json: async () => ({ outAmount: "5", inAmount: AMOUNT, routePlan: [] }) };
    },
    minIntervalMs: 1000,
    sleep: async (ms) => { sleeps.push(ms); },
    now: () => 5000,
  });
  const a = await client.getQuote({ inputMint: MINT, outputMint: SOL_MINT, amount: AMOUNT });
  const b = await client.getQuote({ inputMint: MINT, outputMint: SOL_MINT, amount: AMOUNT });
  assert.deepEqual(a, b);
  assert.equal(fetches, 1); // second call served from the per-run cache
  await client.getQuote({ inputMint: MINT, outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", amount: AMOUNT });
  assert.equal(fetches, 2);
  assert.ok(sleeps.length >= 1 && sleeps[0] > 0, "second distinct quote start must be spaced");
});

test("jupiter client: 400 quote response is 'no route' (null), 429 throws rate-limited", async () => {
  const noRoute = createJupiterClient({
    fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: "no route" }) }),
    minIntervalMs: 0,
  });
  assert.equal(await noRoute.getQuote({ inputMint: MINT, outputMint: SOL_MINT, amount: AMOUNT }), null);
  const limited = createJupiterClient({
    fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) }),
    minIntervalMs: 0,
  });
  await assert.rejects(() => limited.getQuote({ inputMint: MINT, outputMint: SOL_MINT, amount: AMOUNT }), /429/);
});

// --- Wording discipline ---------------------------------------------------------

test("§A.2 wording bans: no emitted wording ever says 'cannot sell', a honeypot guarantee, or 'safe'", async () => {
  const scenarios = [];
  scenarios.push(await runSellSimulation(MINT, {
    transport: transportReturning(recordedSimL2),
    jupiter: jupiterWith({ quote: recordedQuote }),
    holder: HOLDER, secondHolder: SECOND, amountRaw: AMOUNT, decimals: 6,
  }));
  scenarios.push(await runSellSimulation(MINT, {
    transport: transportReturning(simResult({ err: { InstructionError: [0, { Custom: 17 }] }, logs: ["account is frozen"] })),
    jupiter: null, holder: HOLDER, secondHolder: SECOND, amountRaw: AMOUNT, decimals: 6,
  }));
  scenarios.push(await runSellSimulation(MINT, {
    transport: transportReturning(recordedSimL3),
    jupiter: jupiterWith({ quote: null }),
    holder: HOLDER, secondHolder: SECOND, amountRaw: AMOUNT, decimals: 6, dust: true,
  }));
  for (const r of scenarios) {
    const all = `${r.wording} ${r.verdict_text} ${r.not_proof}`;
    assert.ok(!/cannot sell/i.test(all), all);
    assert.ok(!/not a honeypot/i.test(all), all);
    assert.ok(!/\bsafe\b/i.test(all), all);
    assert.ok(r.not_proof.includes("What a success does NOT prove"), r.not_proof);
  }
  // The dust probe is labelled as a dust-size probe (§A.2).
  assert.ok(scenarios[2].wording.includes("dust-size probe"), scenarios[2].wording);
});

// --- Transfer-probe transaction builder -----------------------------------------

test("transfer probe tx: one TransferChecked instruction, amount + decimals encoded, owner is the only signer", () => {
  const tx = buildTransferProbeTransaction({
    source: HOLDER.address,
    destination: SECOND.address,
    owner: HOLDER.owner,
    mint: MINT,
    tokenProgramId: liveHolder.programId,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  // signatures: shortvec(1) + 64 zero bytes, then message header.
  assert.equal(tx[0], 1);
  assert.ok(tx.slice(1, 65).every((b) => b === 0));
  const header = tx.slice(65, 68);
  assert.deepEqual([...header], [1, 0, 2]); // 1 signer, 0 readonly signed, mint+program readonly unsigned
  // Find the instruction data: discriminator 12, u64 LE amount, decimals 6.
  const needle = [12, 0x40, 0x42, 0x0f, 0x00, 0x00, 0x00, 0x00, 0x00, 6]; // 1000000 = 0xF4240 LE
  const idx = tx.findIndex((_, i) => needle.every((b, j) => tx[i + j] === b));
  assert.ok(idx > 0, "TransferChecked data (disc 12, amount 1000000 LE, decimals 6) must be present");
});

// --- classifySimFailure unit checks ----------------------------------------------

test("classifySimFailure: cause classes are distinct and lamports is flagged separately", () => {
  // CORRECTED under CHARTER §4 (deep-verify FULL, L5-D1): the three
  // assertions below previously passed their evidence as LOG lines
  // with an undecodable error ("x") — pinning the log-substring
  // classification L5-D1 confirms as a defect (log text must never
  // mint a class). Each phrase now travels in the structured ERROR
  // itself, which is the evidence the unified classifier decodes;
  // the asserted classes are unchanged (equivalent-or-stronger: same
  // classes, asserted against structured proof instead of log text).
  assert.equal(classifySimFailure("AccountFrozen", []).causeClass, "confirmed-restriction");
  assert.equal(classifySimFailure("transfer hook rejected the transfer", []).causeClass, "confirmed-restriction");
  assert.equal(classifySimFailure("insufficient lamports for fee", []).lamports, true);
  // CORRECTED under CHARTER §4 (deep-verify R3, F5): this assertion
  // previously pinned "ordinary" for an UNDECODED program error.
  // Spec evidence: PREP §1(b)/§A.2 classify failures as confirmed
  // restriction only on real program evidence and ordinary only for
  // decoded ordinary causes (slippage, pool state); an error the
  // classifier cannot decode asserts no cause, so it is
  // "inconclusive". The replacement is equivalent-or-stronger: it
  // asserts the exact spec class explicitly instead of the asserted-
  // without-evidence default.
  assert.equal(classifySimFailure({ Custom: 1 }, ["some other program error"]).causeClass, "inconclusive");
});

// --- Gate wiring (§10.2) -----------------------------------------------------------

const blockedResult = await runSellSimulation(MINT, {
  transport: transportReturning(simResult({
    err: { InstructionError: [0, { Custom: 17 }] },
    logs: ["Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: account is frozen"],
  })),
  jupiter: null,
  holder: HOLDER,
  secondHolder: SECOND,
  amountRaw: AMOUNT,
  decimals: 6,
});

test("wiring: blocked probe fires BLOCK in runGate, verdict leads with BLOCK and the §A.2 amount-scoped reason (A6)", async () => {
  const transport = createStubTransport(makeResponder());
  const { output, exitCode, headline } = await runGate(MINT_CLASSIC, {
    transport,
    endpoint: "https://api.mainnet-beta.solana.com",
    extraGates: toGateInput(blockedResult),
  });
  assert.equal(output.verdict.decision, "block");
  assert.equal(exitCode, 1);
  assert.ok(headline.startsWith("BLOCK"), headline);
  assert.ok(headline.includes("sellProbeBlocked"), headline);
  assert.ok(headline.includes("A sell of 1000000 base units"), headline); // amount-scoped §A.2 wording is the reason
  assert.ok(headline.indexOf("BLOCK") < headline.indexOf("band"), headline);
  assert.equal(output.verdict.reasons[0].key, "sellProbeBlocked");
  assert.deepEqual(output.extra_gates.fired, ["sellProbeBlocked"]);
});

test("wiring: absent extra-gates input -> gate output identical to the pre-step-6 baseline shape", async () => {
  const run = () => runGate(MINT_CLASSIC, {
    transport: createStubTransport(makeResponder()),
    endpoint: "https://api.mainnet-beta.solana.com",
    now: () => 1700000000000,
  });
  const a = await run();
  const b = await run();
  assert.deepEqual(a.output, b.output);
  assert.ok(!("extra_gates" in a.output), "no additive field may appear when the input is absent");
  assert.equal(a.output.verdict.decision, "allow");
});

test("wiring: a SUCCESSFUL probe earns no gate input and changes no verdict", async () => {
  const ok = await runSellSimulation(MINT, {
    transport: transportReturning(recordedSimL2),
    jupiter: jupiterWith({ quote: recordedQuote }),
    holder: HOLDER, secondHolder: SECOND, amountRaw: AMOUNT, decimals: 6,
  });
  assert.equal(toGateInput(ok), null);
  const { output } = await runGate(MINT_CLASSIC, {
    transport: createStubTransport(makeResponder()),
    endpoint: "https://api.mainnet-beta.solana.com",
    extraGates: toGateInput(ok) ?? [],
  });
  assert.equal(output.verdict.decision, "allow");
  assert.deepEqual(output.extra_gates.fired, []);
});

test("wiring: contract v1 policy format unchanged — 'sellProbeBlocked' as a policy gate key is still rejected", () => {
  assert.throws(() => validatePolicy({ gates: { sellProbeBlocked: "warn" } }), /unknown gate key/);
});

// --- Solve-enhance item 4: atomic round-trip simulation (§10.9 item 1) -----
// Appended by the solve-enhance round; see
// validation/solve-enhance/item4-roundtrip.md. Classification here is
// structured-only (error objects + balance deltas) — never log scans.

import {
  runRoundTripSimulation,
  classifyStructuredFailure,
  resolveLargestHolder,
  deriveAta as deriveAtaSE,
  USDC_MINT as USDC_MINT_SE,
} from "../src/lib/checks/sellsim.js";

const rtLive = await fixture("roundtrip-live-wif.json");
const rtHunts = await fixture("roundtrip-live-hunts.json");

function rtJupiter({ buyQuote, sellQuote }) {
  return {
    async getQuote({ inputMint, outputMint }) {
      if (inputMint === SOL_MINT && outputMint === MINT) return buyQuote;
      if (inputMint === MINT && outputMint === SOL_MINT) return sellQuote;
      return null;
    },
    async buildSwap() { return { swapTransaction: "dGVzdA==" }; },
  };
}

function rtTransport(sims) {
  let i = 0;
  return {
    calls: [],
    async call(method) {
      this.calls.push(method);
      if (method === "simulateTransaction") return sims[Math.min(i++, sims.length - 1)];
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
}

// Added by the L5-D1 pass-2 repair: an rtTransport variant that also
// answers the classifier's corroboration reads (holder account state
// + mint extensions), for the genuine-freeze round-trip pins whose
// Jupiter-shaped stub transaction cannot attribute the bare code.
function rtTransportWithAccountState(sims, { holderState = "initialized", mintExtensions = [] } = {}) {
  const base = rtTransport(sims);
  return {
    calls: base.calls,
    async call(method, params) {
      if (method === "getAccountInfo") {
        base.calls.push(method);
        if (params?.[0] === HOLDER.address) {
          return { value: { data: { parsed: { info: { state: holderState } } } } };
        }
        return { value: { data: { parsed: { info: { extensions: mintExtensions } } } } };
      }
      return base.call(method, params);
    },
  };
}

const RT_BUY_IN = "1000000";
const RT_RECEIPT = rtLive.evidence.buy.receipt_amount; // measured live receipt
const rtBuyQuote = { inAmount: RT_BUY_IN, outAmount: RT_RECEIPT, routePlan: [{ swapInfo: { label: "Whirlpool" } }] };
const rtSellQuote = { inAmount: RT_RECEIPT, outAmount: rtLive.route.sell.out_amount, routePlan: [{ swapInfo: { label: "Whirlpool" } }] };
const rtBuySim = simResult({ err: null, postAmount: (PRE + BigInt(RT_RECEIPT)).toString(), slot: 474726764 });
const rtSellSim = simResult({ err: null, postAmount: (PRE - BigInt(RT_RECEIPT)).toString(), slot: 474726770 });

test("item4: round trip succeeds — both legs simulated, sell amount = measured buy receipt, loss % recorded as a fact, §A.2 wording", async () => {
  const result = await runRoundTripSimulation(MINT, {
    transport: rtTransport([rtBuySim, rtSellSim]),
    jupiter: rtJupiter({ buyQuote: rtBuyQuote, sellQuote: rtSellQuote }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "succeeded");
  assert.equal(result.round_trip_loss_pct, rtLive.round_trip_loss_pct);
  assert.equal(result.evidence.buy.receipt_amount, RT_RECEIPT);
  assert.equal(result.evidence.sell.balance_change.decrease_raw, RT_RECEIPT);
  assert.equal(result.evidence.chaining.mode, "independent-simulations-at-matched-amounts");
  assert.equal(result.evidence.chaining.chained_state, false);
  assert.equal(result.evidence.sell_precondition.covered_by_current_balance, true);
  assert.ok(result.wording.includes("simulated successfully at slot 474726770"), result.wording);
  assert.ok(result.wording.includes("This proves only that this round trip, of this size, by this account, at this moment, passed"), result.wording);
  assert.ok(result.wording.includes(`round-trip loss of ${rtLive.round_trip_loss_pct}%`), result.wording);
  assert.equal(result.sell_block, null);
});

test("item4: quoted outAmount differing from the simulated receipt — the MEASURED receipt drives the sell leg (live-observed drift)", async () => {
  const buyQuote = { ...rtBuyQuote, outAmount: String(BigInt(RT_RECEIPT) + 7n) }; // quote says 7 more than the sim delivers
  const result = await runRoundTripSimulation(MINT, {
    transport: rtTransport([rtBuySim, rtSellSim]),
    jupiter: rtJupiter({ buyQuote, sellQuote: rtSellQuote }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "succeeded");
  assert.equal(result.evidence.buy.quoted_out_amount, String(BigInt(RT_RECEIPT) + 7n));
  assert.equal(result.evidence.buy.receipt_amount, RT_RECEIPT);
  assert.equal(result.route.sell.in_amount, RT_RECEIPT);
});

test("item4: buy leg fails with a frozen structured error -> failed, leg=buy, confirmed-restriction, NO sell_block (sell gate is sell evidence only)", async () => {
  const buySim = simResult({ err: { InstructionError: [0, { Custom: 17 }] } });
  const result = await runRoundTripSimulation(MINT, {
    // CORRECTED under CHARTER §4 (deep-verify FULL, L5-D1 pass 2): a
    // bare Custom 17 on a multi-program path mints confirmed-
    // restriction only with attribution or corroboration (pass-2
    // rules); the stub swap transaction cannot attribute it, so the
    // transport now also answers the corroboration read with the
    // holder account's genuine on-chain state — frozen. Assertions
    // below are unchanged (equal-or-stronger: the same class, now
    // backed by structured error + read state, not the bare code).
    transport: rtTransportWithAccountState([buySim], { holderState: "frozen" }),
    jupiter: rtJupiter({ buyQuote: rtBuyQuote, sellQuote: rtSellQuote }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "failed");
  assert.equal(result.leg, "buy");
  assert.equal(result.cause_class, "confirmed-restriction");
  assert.equal(result.sell_block, null);
  assert.ok(result.wording.includes("the buy leg failed"), result.wording);
  assert.ok(result.wording.includes("cause class: confirmed restriction"), result.wording);
});

test("item4: sell leg fails with a frozen structured error -> failed, leg=sell, confirmed-restriction, sell_block produced", async () => {
  const sellSim = simResult({ err: { InstructionError: [1, { Custom: 17 }] } });
  const result = await runRoundTripSimulation(MINT, {
    // CORRECTED under CHARTER §4 (deep-verify FULL, L5-D1 pass 2):
    // same correction as the buy-leg pin above — the genuine freeze
    // is corroborated by the holder account's read on-chain state
    // (frozen); assertions below are unchanged.
    transport: rtTransportWithAccountState([rtBuySim, sellSim], { holderState: "frozen" }),
    jupiter: rtJupiter({ buyQuote: rtBuyQuote, sellQuote: rtSellQuote }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "failed");
  assert.equal(result.leg, "sell");
  assert.equal(result.cause_class, "confirmed-restriction");
  assert.ok(result.sell_block);
  assert.equal(result.sell_block.gate_key, "sellProbeBlocked");
});

test("item4: sell leg fails with a structured slippage error -> failed, ordinary, NO sell_block", async () => {
  const sellSim = simResult({ err: "SlippageToleranceExceeded" });
  const result = await runRoundTripSimulation(MINT, {
    transport: rtTransport([rtBuySim, sellSim]),
    jupiter: rtJupiter({ buyQuote: rtBuyQuote, sellQuote: rtSellQuote }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "failed");
  assert.equal(result.leg, "sell");
  assert.equal(result.cause_class, "ordinary");
  assert.equal(result.sell_block, null);
});

test("item4: sell leg fails with an opaque structured error -> failed, inconclusive (no cause asserted without evidence)", async () => {
  const sellSim = simResult({ err: { InstructionError: [2, { Custom: 6024 }] } }); // the live small-holder sell failure shape
  const result = await runRoundTripSimulation(MINT, {
    transport: rtTransport([rtBuySim, sellSim]),
    jupiter: rtJupiter({ buyQuote: rtBuyQuote, sellQuote: rtSellQuote }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "failed");
  assert.equal(result.leg, "sell");
  assert.equal(result.cause_class, "inconclusive");
  assert.equal(result.sell_block, null);
});

test("item4: buy leg fee-payer preflight (InvalidAccountForFee) -> unknown, never failed (live PDA-holder shape)", async () => {
  const buySim = simResult({ err: "InvalidAccountForFee" });
  const result = await runRoundTripSimulation(MINT, {
    transport: rtTransport([buySim]),
    jupiter: rtJupiter({ buyQuote: rtBuyQuote, sellQuote: rtSellQuote }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "unknown");
  assert.equal(result.leg, "buy");
  assert.equal(result.cause_class, "inconclusive");
});

test("item4: no route on the buy leg -> unknown, recorded as no-route (never a failure); no route on the sell leg likewise", async () => {
  const noBuy = await runRoundTripSimulation(MINT, {
    transport: rtTransport([rtBuySim]),
    jupiter: rtJupiter({ buyQuote: null, sellQuote: rtSellQuote }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(noBuy.verdict, "unknown");
  assert.equal(noBuy.evidence.no_route_found, true);
  assert.equal(noBuy.evidence.no_route_leg, "buy");
  const noSell = await runRoundTripSimulation(MINT, {
    transport: rtTransport([rtBuySim]),
    jupiter: rtJupiter({ buyQuote: rtBuyQuote, sellQuote: null }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(noSell.verdict, "unknown");
  assert.equal(noSell.evidence.no_route_found, true);
  assert.equal(noSell.evidence.no_route_leg, "sell");
});

test("item4: buy simulation clean but balance change unverifiable -> unknown, success is not claimed", async () => {
  const buySim = simResult({ err: null }); // no accounts in the result
  const result = await runRoundTripSimulation(MINT, {
    transport: rtTransport([buySim]),
    jupiter: rtJupiter({ buyQuote: rtBuyQuote, sellQuote: rtSellQuote }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "unknown");
  assert.ok(result.reason.includes("could not be verified"), result.reason);
});

test("item4: classifyStructuredFailure NEVER scans logs — restriction words in logs with an ordinary structured error stay ordinary/inconclusive", () => {
  // The function takes no logs parameter at all; pin the discipline:
  // a hook-execution log line cannot mint a confirmed restriction here.
  // CORRECTED under CHARTER §4 (deep-verify FULL, L5-D1): Custom 6001
  // is the decoded AMM slippage class (the Step-6 fixtures and Lane 5
  // pin it as ordinary in layers 2–3); with ONE unified classifier the
  // round-trip path must read the same structured evidence the same
  // way, so this now asserts "ordinary" — the class the evidence
  // decodes to — instead of "inconclusive".
  assert.equal(classifyStructuredFailure({ InstructionError: [3, { Custom: 6001 }] }).causeClass, "ordinary");
  assert.equal(classifyStructuredFailure("SlippageToleranceExceeded").causeClass, "ordinary");
  // CORRECTED under CHARTER §4 (deep-verify FULL, L5-D1 pass 2): the
  // bare Custom 17 assertion now carries its attribution — the
  // failing instruction is the Token program's (the attributable
  // shape this pin always represented). A bare 17 WITHOUT
  // attribution is inconclusive under the pass-2 rules (pinned by
  // the L5-D1-P2 tests appended below). Asserted class unchanged.
  assert.equal(classifyStructuredFailure({ InstructionError: [0, { Custom: 17 }] }, { attributedProgramId: TOKEN_PROGRAM_ID }).causeClass, "confirmed-restriction");
  assert.equal(classifyStructuredFailure("InvalidAccountForFee").lamports, true);
});

test("item4: deriveAta regression — the Step-6 WIF largest holder account IS the owner's ATA (live-verified shape)", () => {
  assert.equal(deriveAtaSE(HOLDER.owner, MINT, liveHolder.programId), HOLDER.address);
});

test("item4: live hunt fixtures — AISLOP no-route and PDA-holder fee-payer results keep their recorded classes", () => {
  assert.equal(rtHunts.aislop.verdict, "unknown");
  assert.equal(rtHunts.aislop.evidence.no_route_leg, "buy");
  assert.equal(rtHunts.pdaHolder.verdict, "unknown");
  assert.equal(rtHunts.pdaHolder.leg, "buy");
  assert.equal(rtHunts.pdaHolder.cause_class, "inconclusive");
  assert.equal(rtHunts.sellFail.verdict, "failed");
  assert.equal(rtHunts.sellFail.leg, "sell");
  assert.equal(rtHunts.sellFail.evidence.sell_precondition.covered_by_current_balance, false);
});

// --- Solve-enhance item 6: mega-mint holder-resolution degradation ---------
// Appended by the solve-enhance round; see
// validation/solve-enhance/item6-megamint.md.

const degradedLive = await fixture("degraded-usdc-live.json");
const USDC_HOLDER = degradedLive.resolution.holder;
const USDC_SECOND = degradedLive.resolution.second;

function megaMintTransport({ dasPages, onchain }) {
  // getTokenLargestAccounts rejects (the live USDC shape); DAS pages
  // nominate; getMultipleAccounts verifies on-chain; mint info reads.
  return {
    async call(method, params) {
      if (method === "getTokenLargestAccounts") {
        throw new Error("RPC getTokenLargestAccounts failed: Too many accounts requested (10000000 pubkeys), try adding filters to narrow down results");
      }
      if (method === "getTokenAccounts") {
        const page = dasPages[params.page];
        if (!page) throw new Error("DAS unavailable");
        return page;
      }
      if (method === "getMultipleAccounts") {
        return { value: params[0].map((addr) => onchain[addr] ?? null) };
      }
      if (method === "getAccountInfo") {
        return { value: { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: { parsed: { info: { decimals: 6 } } } } };
      }
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
}

const parsedAcct = (owner, amount) => ({
  data: { parsed: { info: { owner, tokenAmount: { amount: String(amount) }, state: "initialized" } } },
});
const dasPage = (accounts, slot = 474726794) => ({ token_accounts: accounts, last_indexed_slot: slot, total: accounts.length, page: 1, limit: 1000 });
const noSleep = async () => {};

test("item6: mega-mint — largest-accounts rejection degrades to a DAS-sampled, on-chain-verified holder, marked degraded", async () => {
  const transport = megaMintTransport({
    dasPages: { 1: dasPage([
      { address: USDC_HOLDER.address, mint: USDC_MINT_SE, owner: USDC_HOLDER.owner, amount: 1719965507378, frozen: false },
      { address: USDC_SECOND.address, mint: USDC_MINT_SE, owner: USDC_SECOND.owner, amount: 855336774879, frozen: false },
      { address: "Sma11Acct1111111111111111111111111111111111", mint: USDC_MINT_SE, owner: "OwnerX111111111111111111111111111111111111", amount: 5, frozen: false },
    ]) },
    onchain: {
      [USDC_HOLDER.address]: parsedAcct(USDC_HOLDER.owner, USDC_HOLDER.amountRaw),
      [USDC_SECOND.address]: parsedAcct(USDC_SECOND.owner, USDC_SECOND.amountRaw),
      Sma11Acct1111111111111111111111111111111111: parsedAcct("OwnerX111111111111111111111111111111111111", "5"),
    },
  });
  const res = await resolveLargestHolder(USDC_MINT_SE, { transport, sleep: noSleep, minIntervalMs: 0 });
  assert.equal(res.holder.address, USDC_HOLDER.address);
  assert.equal(res.holder.amountRaw, USDC_HOLDER.amountRaw); // on-chain amount, not the indexer's
  assert.equal(res.second.address, USDC_SECOND.address);
  assert.equal(res.holderSource.degraded, true);
  assert.equal(res.holderSource.source, "helius-das-getTokenAccounts-sample");
  assert.ok(res.holderSource.reason.includes("Too many accounts requested"), res.holderSource.reason);
  assert.equal(res.holderSource.sample.candidates_verified_onchain, 3);
});

test("item6: an indexer nomination that fails on-chain verification (frozen on-chain) is NOT used", async () => {
  const transport = megaMintTransport({
    dasPages: { 1: dasPage([
      { address: "FrozenAcct111111111111111111111111111111111", mint: USDC_MINT_SE, owner: "OwnerF111111111111111111111111111111111111", amount: 9999999999999, frozen: false },
      { address: USDC_HOLDER.address, mint: USDC_MINT_SE, owner: USDC_HOLDER.owner, amount: 1719965507378, frozen: false },
    ]) },
    onchain: {
      FrozenAcct111111111111111111111111111111111: { data: { parsed: { info: { owner: "OwnerF111111111111111111111111111111111111", tokenAmount: { amount: "999999999999" }, state: "frozen" } } } },
      [USDC_HOLDER.address]: parsedAcct(USDC_HOLDER.owner, USDC_HOLDER.amountRaw),
    },
  });
  const res = await resolveLargestHolder(USDC_MINT_SE, { transport, sleep: noSleep, minIntervalMs: 0 });
  assert.equal(res.holder.address, USDC_HOLDER.address);
  assert.equal(res.holderSource.sample.candidates_verified_onchain, 1);
});

test("item6: DAS also unavailable -> the ORIGINAL largest-accounts error is rethrown (pre-item-6 failure surface preserved)", async () => {
  const transport = megaMintTransport({ dasPages: {}, onchain: {} });
  await assert.rejects(
    () => resolveLargestHolder(USDC_MINT_SE, { transport, sleep: noSleep, minIntervalMs: 0 }),
    /Too many accounts requested/,
  );
});

test("item6: degrade:false keeps the pre-item-6 behaviour exactly (immediate rethrow, no DAS call)", async () => {
  let dasCalls = 0;
  const transport = {
    async call(method) {
      if (method === "getTokenAccounts") { dasCalls += 1; return dasPage([]); }
      throw new Error("RPC getTokenLargestAccounts failed: Too many accounts requested");
    },
  };
  await assert.rejects(
    () => resolveLargestHolder(USDC_MINT_SE, { transport, degrade: false, sleep: noSleep, minIntervalMs: 0 }),
    /Too many accounts requested/,
  );
  assert.equal(dasCalls, 0);
});

test("item6: a degraded probe result marks coverage unambiguously in evidence/coverage; the headline wording stays the §A.2 success shape", async () => {
  const transport = transportReturning(recordedSimL2);
  const result = await runSellSimulation(MINT, {
    transport,
    jupiter: jupiterWith({ quote: recordedQuote }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
    holderSource: degradedLive.resolution.holderSource,
  });
  assert.equal(result.verdict, "succeeded");
  assert.equal(result.coverage.degraded, true);
  assert.equal(result.coverage.holder_resolution, "degraded-sample");
  assert.equal(result.coverage.holder_source, "helius-das-getTokenAccounts-sample");
  assert.ok(result.coverage.degradation_reason.includes("Too many accounts requested"), result.coverage.degradation_reason);
  assert.equal(result.evidence.holder_source.sample.accounts_seen, 2999);
  assert.ok(result.wording.startsWith(`A sell of ${AMOUNT} base units of ${MINT} via Jupiter route`), result.wording);
});

test("item6: live USDC fixture — the degraded resolution and probe recorded live keep their shape", () => {
  assert.equal(degradedLive.resolution.holderSource.degraded, true);
  assert.equal(degradedLive.resolution.decimals, 6);
  assert.equal(degradedLive.probe.verdict, "succeeded");
  assert.equal(degradedLive.probe.layer, 2);
  assert.equal(degradedLive.probe.coverage.degraded, true);
  assert.equal(degradedLive.probe.evidence.balance_change.decrease_raw, "1000000");
});

// --- Deep-verify R3 repair regressions (Lane 3, F1-F4) ----------------------
// Appended by the R3 repair pass; see
// validation/deep-verify-r3/repair-lane3-log.md. F5's regression is the
// corrected classifySimFailure assertion above (CHARTER §4).

test("R3-F1: InvalidAccountForFee (transaction preflight) classifies as lamports/fee -> inconclusive, never failed", () => {
  const a = classifySimFailure("InvalidAccountForFee", []);
  assert.equal(a.lamports, true);
  assert.equal(a.causeClass, "inconclusive");
  const b = classifySimFailure({ InstructionError: [0, "InsufficientFundsForFee"] }, []);
  assert.equal(b.lamports, true);
  assert.equal(b.causeClass, "inconclusive");
});

test("R3-F1: a layer-2 lamports/fee failure is inconclusive, so layer 3 still runs and can succeed", async () => {
  let calls = 0;
  const transport = {
    async call(method) {
      if (method !== "simulateTransaction") throw new Error(`unexpected RPC method ${method}`);
      calls += 1;
      if (calls === 1) return { context: { slot: 111 }, value: { err: "InvalidAccountForFee", logs: [], accounts: [] } };
      return simResult({ err: null, postAmount: (PRE - BigInt(AMOUNT)).toString(), slot: 222 });
    },
  };
  const result = await runSellSimulation(MINT, {
    transport,
    jupiter: jupiterWith({ quote: recordedQuote }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(calls, 2, "layer 3 must be attempted after an inconclusive layer 2");
  assert.equal(result.layer, 3);
  assert.equal(result.verdict, "succeeded");
  assert.equal(result.evidence.balance_change.decrease_raw, AMOUNT);
});

test("R3-F1: lamports/fee failure at BOTH layers -> unknown (not failed), no sell_block", async () => {
  const sim = simResult({ err: "InvalidAccountForFee", logs: [] });
  const result = await runSellSimulation(MINT, {
    transport: transportReturning(sim),
    jupiter: jupiterWith({ quote: recordedQuote }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.verdict, "unknown");
  assert.equal(result.cause_class, "inconclusive");
  assert.equal(result.sell_block, null);
  assert.ok(result.reason.includes("lamports/fees"), result.reason);
});

test("R3-F2: a slippage failure whose logs contain a successful 'TransferHook execute' line is ordinary, NOT confirmed-restriction", async () => {
  const cls = classifySimFailure(
    { InstructionError: [3, { Custom: 6001 }] },
    ["Program log: TransferHook execute: amount 1000000", "Program HookProg111111111111111111111111111111111 success", "Program log: slippage tolerance exceeded", "Program AmmProg failed: custom program error: 0x1771"],
  );
  assert.equal(cls.causeClass, "ordinary");
  const sim = simResult({
    err: { InstructionError: [3, { Custom: 6001 }] },
    logs: ["Program log: TransferHook execute: amount 1000000", "Program log: slippage tolerance exceeded"],
  });
  const result = await runSellSimulation(MINT, {
    transport: transportReturning(sim),
    jupiter: jupiterWith({ quote: recordedQuote }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.verdict, "failed");
  assert.equal(result.cause_class, "ordinary");
  assert.equal(result.sell_block, null);
  assert.equal(toGateInput(result), null);
});

test("R3-F2: a slippage failure whose logs merely mention 'pausable' is ordinary, NOT confirmed-restriction", () => {
  const cls = classifySimFailure(
    { InstructionError: [1, { Custom: 6001 }] },
    ["Program log: mint extensions: pausable, transfer fee", "Program log: slippage tolerance exceeded"],
  );
  assert.equal(cls.causeClass, "ordinary");
});

test("R3-F2: a genuine transfer-hook REJECTION still classifies confirmed-restriction (fix does not defang real restrictions)", () => {
  // CORRECTED under CHARTER §4 (deep-verify FULL, L5-D1): the
  // rejection evidence previously lived only in a log line beside an
  // undecodable Custom:1 error — the L5-D1 defect shape. The
  // rejection now travels in the structured error itself; the log
  // lines are kept (and ignored). Assertion unchanged.
  const cls = classifySimFailure(
    "transfer hook rejected the transfer",
    ["Program log: TransferHook execute", "Program HookProg111111111111111111111111111111111 failed: transfer hook rejected the transfer"],
  );
  assert.equal(cls.causeClass, "confirmed-restriction");
});

test("R3-F3: layer 3 with err:null but NO accounts in the simulation result -> unknown, success is not claimed", async () => {
  const sim = simResult({ err: null }); // simResult default: postAmount null -> accounts []
  const result = await runSellSimulation(MINT, {
    transport: transportReturning(sim),
    jupiter: null,
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.layer, 3);
  assert.equal(result.verdict, "unknown");
  assert.equal(result.evidence.balance_change, null);
  assert.ok(result.reason.includes("could not be verified"), result.reason);
  assert.equal(result.sell_block, null);
});

test("R3-F4: CLI gate --sell-gate with a SUCCESSFUL sellsim result leaves output identical to the no-input baseline (no extra_gates key)", async () => {
  const { createServer } = await import("node:http");
  const { execFile } = await import("node:child_process");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const respond = makeResponder();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      const { method, params } = JSON.parse(body);
      const result = await respond(method, params ?? []);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = await mkdtemp(join(tmpdir(), "lg-r3-f4-"));
  try {
    const ok = await runSellSimulation(MINT, {
      transport: transportReturning(recordedSimL2),
      jupiter: jupiterWith({ quote: recordedQuote }),
      holder: HOLDER, secondHolder: SECOND, amountRaw: AMOUNT, decimals: 6,
    });
    assert.equal(ok.verdict, "succeeded");
    const sellFile = join(dir, "success.json");
    await writeFile(sellFile, JSON.stringify({ schema_version: "1", command: "sellsim", sell_simulation: ok }));
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const runCli = (extra) => new Promise((resolve, reject) => {
      execFile(process.execPath, [cli, "gate", MINT_CLASSIC, ...extra], {
        env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: `http://127.0.0.1:${server.address().port}` },
      }, (err, stdout) => (err && !stdout ? reject(err) : resolve({ code: err?.code ?? 0, out: JSON.parse(stdout) })));
    });
    const baseline = await runCli([]);
    const withSuccess = await runCli(["--sell-gate", sellFile]);
    assert.equal(baseline.code, 0);
    assert.equal(withSuccess.code, 0);
    assert.ok(!("extra_gates" in baseline.out), "baseline must have no extra_gates key");
    assert.ok(!("extra_gates" in withSuccess.out), "fact-only input must not add the extra_gates key (R3 F4)");
    for (const o of [baseline.out, withSuccess.out]) { delete o.elapsed_ms; delete o.data_as_of; }
    assert.deepEqual(withSuccess.out, baseline.out);
    // And the blocked path still BLOCKs through the same CLI surface.
    const blockedFile = join(dir, "blocked.json");
    await writeFile(blockedFile, JSON.stringify({ schema_version: "1", command: "sellsim", sell_simulation: blockedResult }));
    const withBlocked = await runCli(["--sell-gate", blockedFile]);
    assert.equal(withBlocked.code, 1);
    assert.equal(withBlocked.out.verdict.decision, "block");
    assert.deepEqual(withBlocked.out.extra_gates.fired, ["sellProbeBlocked"]);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// --- F-V1 repair: round-trip loss measured on BOTH sides ---------------
// Appended by the F-V1 repair pass; see
// validation/solve-enhance/repair-fv1-loss-measurement.md. The sell
// simulation's output side (owner lamports / output-token account) is
// measured from simulation state wherever obtainable; otherwise the
// quote figure is used and labelled quote-derived in the evidence.

import {
  runRoundTripSimulation as rtFV1,
  deriveTxFeeInfo as deriveTxFeeInfoFV1,
  deriveSimFee as deriveSimFeeFV1,
  TOKEN_PROGRAM_ID as TOKEN_PROGRAM_ID_FV1,
  USDC_MINT as USDC_MINT_FV1,
} from "../src/lib/checks/sellsim.js";
import { base58Decode as base58DecodeFV1 } from "../src/lib/memo.js";

const FV1_RECEIPT = 500296n;
const FV1_PRE_LAMPORTS = 10000000n;

// Build a minimal legacy transaction: 1 signature, keys [payer,
// ComputeBudget?], one SetComputeUnitPrice instruction when a price
// is given (else a lone memo-less instruction set is empty).
function fvTxBase64({ priceMicroLamports = null } = {}) {
  const cb = base58DecodeFV1("ComputeBudget111111111111111111111111111111");
  const payer = new Uint8Array(32).fill(7);
  const keys = priceMicroLamports === null ? [payer] : [payer, cb];
  const parts = [];
  const sv = (n) => { const o = []; let r = n; for (;;) { let b = r & 0x7f; r >>= 7; if (r === 0) { o.push(b); break; } o.push(b | 0x80); } return o; };
  parts.push(Uint8Array.from(sv(1)), new Uint8Array(64));
  parts.push(Uint8Array.from([1, 0, priceMicroLamports === null ? 0 : 1]));
  parts.push(Uint8Array.from(sv(keys.length)), ...keys, new Uint8Array(32));
  if (priceMicroLamports === null) {
    parts.push(Uint8Array.from(sv(0)));
  } else {
    const data = new Uint8Array(9);
    data[0] = 3;
    new DataView(data.buffer).setBigUint64(1, BigInt(priceMicroLamports), true);
    parts.push(Uint8Array.from(sv(1)), Uint8Array.from([1]), Uint8Array.from(sv(0)), Uint8Array.from(sv(data.length)), data);
  }
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return Buffer.from(out).toString("base64");
}

function fvTokenAcct(amount) {
  return { data: { parsed: { info: { tokenAmount: { amount: String(amount) } } } }, executable: false, lamports: 2039280, owner: TOKEN_PROGRAM_ID_FV1, rentEpoch: 0 };
}

function fvSellSim({ postToken, ownerLamports = null, wsolAmount = null, unitsConsumed = 200000, fee = undefined, slot = 474726770 }) {
  const accounts = [fvTokenAcct(postToken)];
  if (ownerLamports !== null) accounts.push({ data: ["", "base64"], executable: false, lamports: ownerLamports, owner: "11111111111111111111111111111111", rentEpoch: 0 });
  if (wsolAmount !== null) accounts.push(wsolAmount === "closed"
    ? { data: ["", "base64"], executable: false, lamports: 0, owner: "11111111111111111111111111111111", rentEpoch: 0 }
    : fvTokenAcct(wsolAmount));
  return { context: { slot }, value: { err: null, logs: [], unitsConsumed, ...(fee !== undefined ? { fee } : {}), accounts } };
}

function fvTransport({ sims, balance = null, tokenBalance = null }) {
  let i = 0;
  return {
    calls: [],
    async call(method) {
      this.calls.push(method);
      if (method === "simulateTransaction") return sims[Math.min(i++, sims.length - 1)];
      if (method === "getBalance") {
        if (balance === null) throw new Error("getBalance unavailable in stub");
        return { context: { slot: 1 }, value: Number(balance) };
      }
      if (method === "getTokenAccountBalance") {
        if (tokenBalance === null) throw new Error("getTokenAccountBalance unavailable in stub");
        return { context: { slot: 1 }, value: { amount: String(tokenBalance) } };
      }
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
}

function fvJupiter({ sellOut, swapTx }) {
  return {
    async getQuote({ inputMint, outputMint }) {
      if (inputMint === SOL_MINT && outputMint === MINT) return { inAmount: RT_BUY_IN, outAmount: String(FV1_RECEIPT), routePlan: [{ swapInfo: { label: "Whirlpool" } }] };
      if (inputMint === MINT && outputMint === SOL_MINT) return { inAmount: String(FV1_RECEIPT), outAmount: sellOut, routePlan: [{ swapInfo: { label: "Whirlpool" } }] };
      return null;
    },
    async buildSwap() { return { swapTransaction: swapTx }; },
  };
}

test("F-V1: deriveTxFeeInfo / deriveSimFee decode base + priority fee from the transaction; undecodable or missing-units cases return null", () => {
  const priced = fvTxBase64({ priceMicroLamports: 10000 });
  const info = deriveTxFeeInfoFV1(priced);
  assert.equal(info.signatures, 1);
  assert.equal(info.base_fee_lamports, "5000");
  assert.equal(info.compute_unit_price_micro_lamports, "10000");
  const fee = deriveSimFeeFV1(priced, 200000);
  assert.equal(fee.priority_fee_lamports, "2000"); // ceil(10000 * 200000 / 1e6)
  assert.equal(fee.total_lamports, "7000");
  assert.equal(deriveSimFeeFV1(priced, undefined), null); // price present, units missing -> not derivable
  assert.equal(deriveSimFeeFV1("dGVzdA==", 100), null); // "test" bytes are not a transaction
  const unpriced = deriveSimFeeFV1(fvTxBase64({}), 123456);
  assert.equal(unpriced.total_lamports, "5000"); // base fee only
});

test("F-V1: measured basis — loss computed from the simulated owner-lamport delta plus the full fee (base + priority), raw deltas recorded", async () => {
  // True gross out 990,000; fee 7,000 (5000 base + 2000 priority) is
  // charged to the payer inside the same simulation, so the owner's
  // post lamports rise by 990,000 - 7,000 = 983,000. Quote says
  // 995,000 — deliberately different; the measured figure must win.
  const postOwner = Number(FV1_PRE_LAMPORTS + 983000n);
  const result = await rtFV1(MINT, {
    transport: fvTransport({ sims: [rtBuySim, fvSellSim({ postToken: (PRE - FV1_RECEIPT).toString(), ownerLamports: postOwner, wsolAmount: "closed" })], balance: FV1_PRE_LAMPORTS }),
    jupiter: fvJupiter({ sellOut: "995000", swapTx: fvTxBase64({ priceMicroLamports: 10000 }) }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "succeeded");
  assert.equal(result.evidence.loss_basis, "measured-output-delta");
  assert.equal(result.evidence.loss_basis_reason, null);
  assert.equal(result.evidence.sell.output_delta.gross_out_raw, "990000");
  assert.equal(result.evidence.sell.output_delta.lamport_delta_raw, "983000");
  assert.equal(result.evidence.sell.output_delta.fee_lamports, "7000");
  assert.equal(result.evidence.sell.output_delta.fee_detail.source, "transaction-derived");
  assert.equal(result.evidence.sell.output_delta.pre_lamports, FV1_PRE_LAMPORTS.toString());
  assert.equal(result.evidence.sell.output_delta.post_lamports, String(postOwner));
  assert.equal(result.round_trip_loss_pct, "1.0000"); // (1000000-990000)/1000000
  assert.equal(result.round_trip_loss_raw, "10000");
});

test("F-V1: the simulation response's own fee field is preferred when present", async () => {
  // Response fee 5000 with an UNDECODABLE swap transaction: the
  // measured basis must still fire, sourced from the response.
  const postOwner = Number(FV1_PRE_LAMPORTS + (990000n - 5000n));
  const result = await rtFV1(MINT, {
    transport: fvTransport({ sims: [rtBuySim, fvSellSim({ postToken: (PRE - FV1_RECEIPT).toString(), ownerLamports: postOwner, wsolAmount: "closed", fee: 5000 })], balance: FV1_PRE_LAMPORTS }),
    jupiter: fvJupiter({ sellOut: "995000", swapTx: "dGVzdA==" }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "succeeded");
  assert.equal(result.evidence.loss_basis, "measured-output-delta");
  assert.equal(result.evidence.sell.output_delta.fee_detail.source, "simulation-response");
  assert.equal(result.evidence.sell.output_delta.gross_out_raw, "990000");
  assert.equal(result.round_trip_loss_pct, "1.0000");
});

test("F-V1: a residual WSOL balance left in the owner's ATA is added to the measured gross output", async () => {
  // Lamport delta implies 977,655 gross after the 5,000 base fee; a
  // further 12,345 sits as residual WSOL -> gross 990,000.
  const postOwner = Number(FV1_PRE_LAMPORTS + (977655n - 5000n));
  const result = await rtFV1(MINT, {
    transport: fvTransport({ sims: [rtBuySim, fvSellSim({ postToken: (PRE - FV1_RECEIPT).toString(), ownerLamports: postOwner, wsolAmount: "12345" })], balance: FV1_PRE_LAMPORTS, tokenBalance: "0" }),
    jupiter: fvJupiter({ sellOut: "995000", swapTx: fvTxBase64({}) }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.evidence.loss_basis, "measured-output-delta");
  assert.equal(result.evidence.sell.output_delta.wsol_residual_raw, "12345");
  assert.equal(result.evidence.sell.output_delta.gross_out_raw, "990000");
  assert.equal(result.round_trip_loss_pct, "1.0000");
});

test("F-V1: fallback — output side not measurable (no owner account in the simulation result) -> quote figure, labelled quote-output with the reason", async () => {
  const result = await rtFV1(MINT, {
    transport: fvTransport({ sims: [rtBuySim, fvSellSim({ postToken: (PRE - FV1_RECEIPT).toString(), ownerLamports: null })], balance: FV1_PRE_LAMPORTS }),
    jupiter: fvJupiter({ sellOut: "995000", swapTx: fvTxBase64({}) }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "succeeded"); // verdict rule unchanged: token-side decrease verified
  assert.equal(result.evidence.loss_basis, "quote-output");
  assert.ok(result.evidence.loss_basis_reason.includes("no post-simulation lamports"), result.evidence.loss_basis_reason);
  assert.equal(result.evidence.sell.output_delta, null);
  assert.equal(result.evidence.sell.quoted_out_amount, "995000");
  assert.equal(result.round_trip_loss_pct, "0.5000"); // quote-derived: (1000000-995000)/1000000
});

test("F-V1: fallback — pre-simulation owner balance unreadable -> quote-output basis with reason, never labelled measured", async () => {
  const postOwner = Number(FV1_PRE_LAMPORTS + 983000n);
  const result = await rtFV1(MINT, {
    transport: fvTransport({ sims: [rtBuySim, fvSellSim({ postToken: (PRE - FV1_RECEIPT).toString(), ownerLamports: postOwner, wsolAmount: "closed" })], balance: null }),
    jupiter: fvJupiter({ sellOut: "995000", swapTx: fvTxBase64({ priceMicroLamports: 10000 }) }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.evidence.loss_basis, "quote-output");
  assert.ok(result.evidence.loss_basis_reason.includes("pre-simulation SOL balance could not be read"), result.evidence.loss_basis_reason);
  assert.equal(result.round_trip_loss_pct, "0.5000");
});

test("F-V1: measured output CONTRADICTS the quote (quote shows a gain, simulation shows a real loss) -> the measured value is used", async () => {
  // Quote claims 1,000,013 out (a gain, -0.0013%); the simulation's
  // owner-lamport delta + 5,000 base fee measures only 900,000 out.
  const postOwner = Number(FV1_PRE_LAMPORTS + (900000n - 5000n));
  const result = await rtFV1(MINT, {
    transport: fvTransport({ sims: [rtBuySim, fvSellSim({ postToken: (PRE - FV1_RECEIPT).toString(), ownerLamports: postOwner, wsolAmount: "closed" })], balance: FV1_PRE_LAMPORTS }),
    jupiter: fvJupiter({ sellOut: "1000013", swapTx: fvTxBase64({}) }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "succeeded");
  assert.equal(result.evidence.loss_basis, "measured-output-delta");
  assert.equal(result.evidence.sell.output_delta.gross_out_raw, "900000");
  assert.equal(result.evidence.sell.quoted_out_amount, "1000013");
  assert.equal(result.round_trip_loss_pct, "10.0000"); // measured loss, NOT the quote's -0.0013 gain
  assert.ok(result.wording.includes("measured round-trip loss of 10.0000%"), result.wording);
});

test("F-V1: non-SOL output — the output-token account's simulated delta is the measured gross output (no fee addback: the fee is paid in SOL)", async () => {
  const usdcJupiter = {
    async getQuote({ inputMint, outputMint }) {
      if (inputMint === USDC_MINT_FV1 && outputMint === MINT) return { inAmount: RT_BUY_IN, outAmount: String(FV1_RECEIPT), routePlan: [] };
      if (inputMint === MINT && outputMint === USDC_MINT_FV1) return { inAmount: String(FV1_RECEIPT), outAmount: "995000", routePlan: [] };
      return null;
    },
    async buildSwap() { return { swapTransaction: "dGVzdA==" }; },
  };
  const sellSim = {
    context: { slot: 474726770 },
    value: {
      err: null, logs: [], unitsConsumed: 1,
      accounts: [fvTokenAcct((PRE - FV1_RECEIPT).toString()), fvTokenAcct("985000")], // output ATA: 5,000 pre -> 985,000 post
    },
  };
  const result = await rtFV1(MINT, {
    transport: fvTransport({ sims: [rtBuySim, sellSim], tokenBalance: "5000" }),
    jupiter: usdcJupiter,
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    inputMint: USDC_MINT_FV1,
    decimals: 6,
  });
  assert.equal(result.verdict, "succeeded");
  assert.equal(result.evidence.loss_basis, "measured-output-delta");
  assert.equal(result.evidence.sell.output_delta.method, "output-token-account-delta");
  assert.equal(result.evidence.sell.output_delta.gross_out_raw, "980000");
  assert.equal(result.round_trip_loss_pct, "2.0000"); // measured, not the quote's 0.5000
});

// --- F-V1-R1 repair: quote-derived loss is never labelled "measured" ---
// Appended by the F-V1-R1 repair pass; see
// validation/solve-enhance/repair-fv1r1-wording.md. The F-V1 fix made
// evidence.loss_basis basis-aware, but roundTripSuccessWording and the
// success verdict_text inserted "measured" unconditionally. Both
// strings are now basis-aware; these tests pin BOTH directions so the
// fix cannot overcorrect (measured path keeps "measured") or regress
// (quote path never says it).

import {
  runRoundTripSimulation as rtR1,
  roundTripSuccessWording as rtSuccessWordingR1,
  roundTripFailureWording as rtFailureWordingR1,
} from "../src/lib/checks/sellsim.js";

test("F-V1-R1: fallback (quote-output basis) — wording and verdict_text state the loss plainly and never say 'measured'", async () => {
  // Verifier repro shape: owner account omitted from the sell sim, so
  // the output-side measurement cannot fire; buy 1,000,000 in, sell
  // quote outAmount 990,000 -> quote-derived loss 1.0000%.
  const result = await rtR1(MINT, {
    transport: fvTransport({ sims: [rtBuySim, fvSellSim({ postToken: (PRE - FV1_RECEIPT).toString(), ownerLamports: null })], balance: FV1_PRE_LAMPORTS }),
    jupiter: fvJupiter({ sellOut: "990000", swapTx: fvTxBase64({}) }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "succeeded");
  assert.equal(result.evidence.loss_basis, "quote-output");
  assert.equal(result.round_trip_loss_pct, "1.0000");
  assert.ok(!result.wording.includes("measured"), result.wording);
  assert.ok(!result.verdict_text.includes("measured"), result.verdict_text);
  assert.ok(result.wording.includes("for a round-trip loss of 1.0000%"), result.wording);
  assert.ok(result.verdict_text.includes("round-trip simulation succeeded: round-trip loss 1.0000%"), result.verdict_text);
  // §A.2 shape otherwise intact: amount, venue, slot, scoped block.
  assert.ok(result.wording.includes("simulated successfully at slot 474726770"), result.wording);
  assert.ok(result.wording.includes("This proves only that this round trip, of this size, by this account, at this moment, passed"), result.wording);
});

test("F-V1-R1: measured basis — wording and verdict_text still say 'measured' (the fix must not overcorrect)", async () => {
  // Same measured setup as the F-V1 measured-basis test: owner-lamport
  // delta 983,000 + fee 7,000 = gross 990,000 -> measured loss 1.0000%.
  const postOwner = Number(FV1_PRE_LAMPORTS + 983000n);
  const result = await rtR1(MINT, {
    transport: fvTransport({ sims: [rtBuySim, fvSellSim({ postToken: (PRE - FV1_RECEIPT).toString(), ownerLamports: postOwner, wsolAmount: "closed" })], balance: FV1_PRE_LAMPORTS }),
    jupiter: fvJupiter({ sellOut: "995000", swapTx: fvTxBase64({ priceMicroLamports: 10000 }) }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(result.verdict, "succeeded");
  assert.equal(result.evidence.loss_basis, "measured-output-delta");
  assert.equal(result.round_trip_loss_pct, "1.0000");
  assert.ok(result.wording.includes("for a measured round-trip loss of 1.0000%"), result.wording);
  assert.ok(result.verdict_text.includes("round-trip simulation succeeded: measured round-trip loss 1.0000%"), result.verdict_text);
});

test("F-V1-R1: wording builders are basis-aware directly, and the round-trip failure wording claims no measured loss", () => {
  const base = { buyAmountLabel: "1000000 SOL lamports", tokenAmountLabel: "500296 base units", venue: "Jupiter route (Whirlpool)", slot: 123, lossPct: "1.0000" };
  const measured = rtSuccessWordingR1({ ...base, measured: true });
  assert.ok(measured.includes("for a measured round-trip loss of 1.0000%"), measured);
  const quoted = rtSuccessWordingR1({ ...base, measured: false });
  assert.ok(!quoted.includes("measured"), quoted);
  assert.ok(quoted.includes("for a round-trip loss of 1.0000%"), quoted);
  const failure = rtFailureWordingR1({ buyAmountLabel: base.buyAmountLabel, venue: base.venue, slot: 123, leg: "sell", reason: "frozen account", causeClass: "confirmed-restriction" });
  assert.ok(!failure.includes("measured"), failure);
});

// --- Deep-verify FULL repair L5-D1: structured-only classification ----------
// Appended by the L5-D1 repair pass; see
// validation/deep-verify-full/repair-l5d1-log.md. Defect: the legacy
// classifySimFailure scanned err + ALL logs with restriction classes
// checked before slippage, so a slippage failure (AMM Custom: 6001)
// beside a benign success/status log line minted confirmed-restriction
// -> sell_block -> gate BLOCK with no structured proof, while a
// genuine Token Custom: 17 (AccountFrozen) with keyword-free logs was
// only inconclusive in layers 2-3. Fix: ONE classifier
// (classifyStructuredFailure) for every path; logs are never consulted.

const L5_SLIP_ERR = { InstructionError: [3, { Custom: 6001 }] };
const L5_SLIP_LOG = "Program log: slippage tolerance exceeded";
const L5_FP_SHAPES = [
  ["A1 hook success summary '0 failed checks, transfer allowed'", "Program log: TransferHook execute: 0 failed checks, transfer allowed"],
  ["A15 hook success summary 'blocked accounts: 0'", "Program log: TransferHook execute: blocked accounts: 0, transfer allowed"],
  ["A3 frozen status line 'is frozen: false'", "Program log: source account is frozen: false"],
  ["A4 non-transferable status line 'disabled'", "Program log: mint extension non-transferable: disabled"],
  ["A5 paused status line 'not paused'", "Program log: transfer paused status: not paused"],
];

for (const [label, line] of L5_FP_SHAPES) {
  test(`L5-D1: slippage failure beside benign status log (${label}) -> ordinary, never confirmed-restriction`, () => {
    const cls = classifySimFailure(L5_SLIP_ERR, [L5_SLIP_LOG, line]);
    assert.equal(cls.causeClass, "ordinary");
    assert.equal(classifyStructuredFailure(L5_SLIP_ERR).causeClass, cls.causeClass);
  });
  test(`L5-D1 flow: slippage failure beside benign status log (${label}) -> failed/ordinary, NO sell_block`, async () => {
    const sim = simResult({ err: L5_SLIP_ERR, logs: [L5_SLIP_LOG, line] });
    const result = await runSellSimulation(MINT, {
      transport: transportReturning(sim),
      jupiter: jupiterWith({ quote: recordedQuote }),
      holder: HOLDER,
      secondHolder: SECOND,
      amountRaw: AMOUNT,
      decimals: 6,
    });
    assert.equal(result.verdict, "failed");
    assert.equal(result.cause_class, "ordinary");
    assert.equal(result.sell_block, null);
    assert.equal(toGateInput(result), null);
  });
}

test("L5-D1 A13: genuine frozen error (Token Custom: 17) with keyword-free runtime logs -> confirmed-restriction in BOTH classifiers", () => {
  const err = { InstructionError: [0, { Custom: 17 }] };
  const logs = [
    "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [1]",
    "Program log: Instruction: TransferChecked",
    "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x11",
  ];
  // CORRECTED under CHARTER §4 (deep-verify FULL, L5-D1 pass 2):
  // A13's logs show the failing instruction IS the Token program's —
  // that attribution is now supplied explicitly as the classifier
  // context (pass 2: a bare code mints a restriction only with
  // attribution or corroboration). Asserted classes unchanged.
  assert.equal(classifySimFailure(err, logs, { attributedProgramId: TOKEN_PROGRAM_ID }).causeClass, "confirmed-restriction");
  assert.equal(classifyStructuredFailure(err, { attributedProgramId: TOKEN_PROGRAM_ID }).causeClass, "confirmed-restriction");
});

test("L5-D1 A13 flow: genuine frozen error with keyword-free logs at layer 2 -> failed, confirmed-restriction, sell_block fires", async () => {
  const sim = simResult({
    err: { InstructionError: [0, { Custom: 17 }] },
    logs: ["Program log: Instruction: TransferChecked", "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x11"],
  });
  const result = await runSellSimulation(MINT, {
    // CORRECTED under CHARTER §4 (deep-verify FULL, L5-D1 pass 2):
    // the stub swap transaction cannot attribute the bare code, so
    // the genuine freeze is corroborated by the holder account's
    // read on-chain state (frozen) — the pass-2 corroboration rule.
    // Assertions below are unchanged.
    transport: transportWithAccountState(sim, { holderState: "frozen" }),
    jupiter: jupiterWith({ quote: recordedQuote }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.verdict, "failed");
  assert.equal(result.cause_class, "confirmed-restriction");
  assert.ok(result.sell_block);
  assert.equal(toGateInput(result).length, 1);
});

test("L5-D1 A14: an unrelated lamports log mention must NOT mask a genuine frozen structured error", () => {
  const err = { InstructionError: [0, { Custom: 17 }] };
  // CORRECTED under CHARTER §4 (deep-verify FULL, L5-D1 pass 2): the
  // Token-program attribution A14 always represented is supplied
  // explicitly; the masking assertion is unchanged.
  const cls = classifySimFailure(err, ["Program log: insufficient funds for rent check on auxiliary account"], { attributedProgramId: TOKEN_PROGRAM_ID });
  assert.equal(cls.causeClass, "confirmed-restriction");
  assert.equal(cls.lamports, false);
});

test("L5-D1: the two original Round-3 F2 repro shapes stay fixed (successful 'TransferHook execute' line; 'pausable' mention)", () => {
  assert.equal(
    classifySimFailure(L5_SLIP_ERR, ["Program log: TransferHook execute", L5_SLIP_LOG]).causeClass,
    "ordinary",
  );
  assert.equal(
    classifySimFailure(L5_SLIP_ERR, ["Program log: mint is pausable", L5_SLIP_LOG]).causeClass,
    "ordinary",
  );
});

test("L5-D1: genuine restriction evidence in the STRUCTURED error still classifies confirmed-restriction (detection not weakened)", () => {
  // Token-program AccountFrozen, both custom-code and named forms.
  // (Pass-2 §4 note: the custom-code form carries its Token-program
  // attribution explicitly — see the A13 correction above.)
  assert.equal(classifySimFailure({ InstructionError: [0, { Custom: 17 }] }, [], { attributedProgramId: TOKEN_PROGRAM_ID }).causeClass, "confirmed-restriction");
  assert.equal(classifySimFailure("AccountFrozen", []).causeClass, "confirmed-restriction");
  // Transfer-hook rejection carried by the error itself.
  assert.equal(classifySimFailure("transfer hook rejected the transfer", []).causeClass, "confirmed-restriction");
  assert.equal(classifyStructuredFailure("transfer hook rejected the transfer").causeClass, "confirmed-restriction");
  // Non-transferable / paused named errors carried by the error itself.
  assert.equal(classifySimFailure("NonTransferable", []).causeClass, "confirmed-restriction");
  assert.equal(classifySimFailure("TransferPaused", []).causeClass, "confirmed-restriction");
});

test("L5-D1: undecodable errors stay inconclusive even beside restriction-shaped log lines (F5 rule, both directions)", () => {
  const err = { InstructionError: [2, { Custom: 6025 }] };
  assert.equal(classifySimFailure(err, ["Program log: account is frozen"]).causeClass, "inconclusive");
  assert.equal(classifySimFailure(err, ["Program log: transfer hook rejected the transfer"]).causeClass, "inconclusive");
  assert.equal(classifySimFailure("ComputationalBudgetExceeded", ["Program log: account is frozen"]).causeClass, "inconclusive");
});

test("L5-D1: round-trip sell leg and layers 2-3 classify the SAME structured evidence the SAME way", async () => {
  // Frozen Custom: 17 on the round-trip sell leg -> confirmed + sell_block.
  // (Pass-2 §4 note: corroborated by the holder's read frozen state —
  // see the item4 sell-leg correction above; assertions unchanged.)
  const rtFrozen = await runRoundTripSimulation(MINT, {
    transport: rtTransportWithAccountState([rtBuySim, simResult({ err: { InstructionError: [1, { Custom: 17 }] }, logs: ["Program log: blocked accounts: 0"] })], { holderState: "frozen" }),
    jupiter: rtJupiter({ buyQuote: rtBuyQuote, sellQuote: rtSellQuote }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(rtFrozen.cause_class, "confirmed-restriction");
  assert.ok(rtFrozen.sell_block);
  // Slippage Custom: 6001 on the round-trip sell leg -> ordinary, no sell_block.
  const rtSlip = await runRoundTripSimulation(MINT, {
    transport: rtTransport([rtBuySim, simResult({ err: L5_SLIP_ERR, logs: ["Program log: account is frozen: false"] })]),
    jupiter: rtJupiter({ buyQuote: rtBuyQuote, sellQuote: rtSellQuote }),
    holder: HOLDER,
    buyAmountRaw: RT_BUY_IN,
    decimals: 6,
  });
  assert.equal(rtSlip.cause_class, "ordinary");
  assert.equal(rtSlip.sell_block, null);
});

test("L5-D1 fuzz: benign status log lines x failure errors — ZERO confirmed-restriction without structured restriction proof", () => {
  // Stated BEFORE running (repair log, L5-D1): N = 12 benign status
  // lines x 6 non-restriction failure errors = 72 combinations, plus
  // each line alone beside an undecodable error; the tolerated number
  // of confirmed-restriction outcomes is ZERO. Restriction classes may
  // arise only from the structured error itself (proven separately by
  // the genuine-evidence pins above).
  const benignLines = [
    "Program log: TransferHook execute: 0 failed checks, transfer allowed",
    "Program log: TransferHook execute: blocked accounts: 0, transfer allowed",
    "Program log: source account is frozen: false",
    "Program log: account frozen: no",
    "Program log: mint extension non-transferable: disabled",
    "Program log: transferable: true, non-transferable extension absent",
    "Program log: transfer paused status: not paused",
    "Program log: transfers paused: false",
    "Program log: TransferHook execute",
    "Program log: mint extensions: pausable, transfer fee, transfer hook",
    "Program log: insufficient funds for rent check on auxiliary account passed",
    "Program log: hook check summary: rejected transfers: 0, denied: 0",
  ];
  const errors = [
    { InstructionError: [3, { Custom: 6001 }] }, // AMM slippage
    { InstructionError: [2, { Custom: 6025 }] }, // undecodable
    { InstructionError: [1, { Custom: 1 }] }, // undecodable generic
    "ComputationalBudgetExceeded",
    "BlockhashNotFound",
    { InstructionError: [0, "InsufficientFundsForFee"] }, // lamports class
  ];
  let combos = 0;
  let confirmed = 0;
  for (const err of errors) {
    for (const line of benignLines) {
      combos += 1;
      const cls = classifySimFailure(err, [line, L5_SLIP_LOG]);
      if (cls.causeClass === "confirmed-restriction") confirmed += 1;
      assert.equal(cls.causeClass, classifyStructuredFailure(err).causeClass, `layers must equal round-trip for err=${JSON.stringify(err)} line=${line}`);
    }
  }
  assert.equal(combos, 72);
  assert.equal(confirmed, 0);
});

// --- Deep-verify FULL repair L5-D1 PASS 2: program attribution ---------
// Appended by the L5-D1 pass-2 repair; see
// validation/deep-verify-full/repair-l5d1-pass2-log.md. The pass-1
// unified classifier decoded a bare Custom 17 as Token AccountFrozen
// with NO program attribution: a simulation error carries only the
// instruction index + code, and CPI propagates codes unchanged, so on
// the multi-program paths (layer 2, round-trip) error 17 from
// Whirlpool / Raydium CPMM / Jupiter itself / an arbitrary transfer
// hook's own error #17 / Meteora DLMM minted confirmed-restriction ->
// sell_block on non-evidence (re-verification P1-P5). Pass-2 rules: a
// program-specific code mints confirmed-restriction ONLY with
// attribution (failing instruction's program resolved from the
// simulated transaction, or by construction on layer 3) or with
// independent on-chain corroboration; the 6001 slippage REASON is
// stated only for a program whose 6001 IS slippage.

import {
  classifyStructuredFailure as classifyP2,
  classifyFlowFailure,
  failingInstructionProgramId,
  JUPITER_PROGRAM_ID,
} from "../src/lib/checks/sellsim.js";
import { base58Decode, base58Encode } from "../src/lib/memo.js";

const P2_WHIRLPOOL = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const P2_CPMM = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
const P2_METEORA = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const P2_COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const P2_HOOK = base58Encode(new Uint8Array(32).fill(7)); // an arbitrary third-party program (a transfer hook)

// Build a minimal legacy transaction whose instruction i invokes
// programs[i] (no accounts, empty data) — enough for attribution.
function buildTxWithPrograms(programs) {
  const shortvec = (n) => {
    const out = [];
    let r = n;
    for (;;) { const b = r & 0x7f; r >>= 7; if (r === 0) { out.push(b); break; } out.push(b | 0x80); }
    return Uint8Array.from(out);
  };
  const keys = [base58Decode(HOLDER.owner), ...programs.map((p) => base58Decode(p))];
  const parts = [
    shortvec(1), new Uint8Array(64),
    Uint8Array.from([1, 0, programs.length]),
    shortvec(keys.length), ...keys, new Uint8Array(32),
    shortvec(programs.length),
  ];
  programs.forEach((_, i) => parts.push(Uint8Array.from([i + 1]), shortvec(0), shortvec(0)));
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return Buffer.from(out).toString("base64");
}
const txWithProgramAt = (program, idx) =>
  buildTxWithPrograms([...Array(idx).fill(P2_COMPUTE_BUDGET), program]);

test("L5-D1-P2: failingInstructionProgramId resolves the program at the error's instruction index, and nothing else", () => {
  const tx = buildTxWithPrograms([P2_COMPUTE_BUDGET, P2_WHIRLPOOL, TOKEN_PROGRAM_ID]);
  assert.equal(failingInstructionProgramId(tx, 0), P2_COMPUTE_BUDGET);
  assert.equal(failingInstructionProgramId(tx, 1), P2_WHIRLPOOL);
  assert.equal(failingInstructionProgramId(tx, 2), TOKEN_PROGRAM_ID);
  assert.equal(failingInstructionProgramId(tx, 3), null); // out of range
  assert.equal(failingInstructionProgramId("dGVzdA==", 0), null); // undecodable stub bytes
  assert.equal(failingInstructionProgramId("", 0), null);
  assert.equal(failingInstructionProgramId(null, 0), null);
  assert.equal(failingInstructionProgramId(tx, -1), null);
});

const P2_SHAPES = [
  ["P1 Whirlpool (Orca AMM) CPI returns Custom 17", P2_WHIRLPOOL, 2],
  ["P2 Raydium CPMM top-level instruction returns Custom 17", P2_CPMM, 1],
  ["P3 Jupiter aggregator instruction itself returns Custom 17", JUPITER_PROGRAM_ID, 3],
  ["P4 arbitrary TransferHook program returns its own Custom 17", P2_HOOK, 0],
  ["P5 Meteora DLMM CPI returns Custom 17", P2_METEORA, 2],
];

for (const [label, program, idx] of P2_SHAPES) {
  test(`L5-D1-P2 ${label} -> inconclusive, honest reason, NO token attribution claimed`, () => {
    const cls = classifyP2(
      { InstructionError: [idx, { Custom: 17 }] },
      { transactionBase64: txWithProgramAt(program, idx) },
    );
    assert.equal(cls.causeClass, "inconclusive");
    assert.equal(cls.lamports, false);
    assert.ok(cls.reason.includes("error 17, which is not attributable to the token program in this transaction"), cls.reason);
    assert.ok(!/token program returned/i.test(cls.reason), cls.reason);
  });
  test(`L5-D1-P2 flow: ${label} at layer 2 -> failed/inconclusive, NO sell_block`, async () => {
    const sim = simResult({ err: { InstructionError: [idx, { Custom: 17 }] } });
    const result = await runSellSimulation(MINT, {
      transport: transportReturning(sim),
      jupiter: jupiterWith({ quote: recordedQuote, swapTx: txWithProgramAt(program, idx) }),
      holder: HOLDER,
      secondHolder: SECOND,
      amountRaw: AMOUNT,
      decimals: 6,
    });
    assert.equal(result.verdict, "failed");
    assert.equal(result.cause_class, "inconclusive");
    assert.equal(result.sell_block, null);
    assert.equal(toGateInput(result), null);
  });
}

test("L5-D1-P2 control: A13/A14 stay fixed — Token-attributed Custom 17 stays confirmed-restriction (direct + layer-3 flow)", async () => {
  const err = { InstructionError: [0, { Custom: 17 }] };
  // A14 shape: lamports log mention cannot mask the attributed freeze.
  const cls = classifySimFailure(err, ["Program log: insufficient funds for rent check on auxiliary account"], { attributedProgramId: TOKEN_PROGRAM_ID });
  assert.equal(cls.causeClass, "confirmed-restriction");
  assert.equal(cls.lamports, false);
  // A13 shape on the attributable single-program path (layer 3).
  const result = await runSellSimulation(MINT, {
    transport: transportReturning(simResult({ err, logs: ["Program log: Instruction: TransferChecked"] })),
    jupiter: null,
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.verdict, "failed");
  assert.equal(result.cause_class, "confirmed-restriction");
  assert.ok(result.sell_block);
});

test("L5-D1-P2: layer-3 attributable Token-2022 decodings — 17 frozen, 67 MintPaused, 37 transfer-disabled all confirmed-restriction", () => {
  const ctx = { attributedProgramId: TOKEN_2022_PROGRAM_ID };
  const frozen = classifyP2({ InstructionError: [0, { Custom: 17 }] }, ctx);
  assert.equal(frozen.causeClass, "confirmed-restriction");
  assert.ok(frozen.reason.includes("AccountFrozen"), frozen.reason);
  const paused = classifyP2({ InstructionError: [0, { Custom: 67 }] }, ctx);
  assert.equal(paused.causeClass, "confirmed-restriction");
  assert.ok(paused.reason.includes("MintPaused"), paused.reason);
  const disabled = classifyP2({ InstructionError: [0, { Custom: 37 }] }, ctx);
  assert.equal(disabled.causeClass, "confirmed-restriction");
  assert.ok(disabled.reason.includes("transfer-disabled"), disabled.reason);
  // Same decodings via a transaction whose failing instruction IS Token-2022.
  const tx = buildTxWithPrograms([TOKEN_2022_PROGRAM_ID]);
  assert.equal(classifyP2({ InstructionError: [0, { Custom: 67 }] }, { transactionBase64: tx }).causeClass, "confirmed-restriction");
  assert.equal(classifyP2({ InstructionError: [0, { Custom: 37 }] }, { transactionBase64: tx }).causeClass, "confirmed-restriction");
});

test("L5-D1-P2: Token-2022-only codes (67, 37) attributed to the CLASSIC Token program are NOT decoded as restrictions", () => {
  const ctx = { attributedProgramId: TOKEN_PROGRAM_ID };
  assert.equal(classifyP2({ InstructionError: [0, { Custom: 67 }] }, ctx).causeClass, "inconclusive");
  assert.equal(classifyP2({ InstructionError: [0, { Custom: 37 }] }, ctx).causeClass, "inconclusive");
  // ...while classic Token 17 remains its AccountFrozen.
  assert.equal(classifyP2({ InstructionError: [0, { Custom: 17 }] }, ctx).causeClass, "confirmed-restriction");
});

test("L5-D1-P2 flow: multi-program genuine freeze WITH corroboration (holder account reads frozen) -> confirmed-restriction + sell_block", async () => {
  const sim = simResult({ err: { InstructionError: [0, { Custom: 17 }] } });
  const result = await runSellSimulation(MINT, {
    transport: transportWithAccountState(sim, { holderState: "frozen" }),
    jupiter: jupiterWith({ quote: recordedQuote, swapTx: txWithProgramAt(JUPITER_PROGRAM_ID, 0) }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.verdict, "failed");
  assert.equal(result.cause_class, "confirmed-restriction");
  assert.ok(result.reason.includes("reads frozen"), result.reason);
  assert.ok(result.sell_block);
  assert.equal(toGateInput(result).length, 1);
});

test("L5-D1-P2 flow: the SAME multi-program Custom 17 with the holder account reading NOT frozen -> inconclusive, NO sell_block", async () => {
  const sim = simResult({ err: { InstructionError: [0, { Custom: 17 }] } });
  const result = await runSellSimulation(MINT, {
    transport: transportWithAccountState(sim, { holderState: "initialized" }),
    jupiter: jupiterWith({ quote: recordedQuote, swapTx: txWithProgramAt(JUPITER_PROGRAM_ID, 0) }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.verdict, "failed");
  assert.equal(result.cause_class, "inconclusive");
  assert.equal(result.sell_block, null);
});

test("L5-D1-P2: corroboration is code-specific — mintPaused corroborates 67, transferDisabled corroborates 37, mismatches do not", async () => {
  const err67 = { InstructionError: [1, { Custom: 67 }] };
  const err37 = { InstructionError: [1, { Custom: 37 }] };
  const jupTx = { transactionBase64: txWithProgramAt(JUPITER_PROGRAM_ID, 1) };
  assert.equal(classifyP2(err67, { ...jupTx, corroboration: { mintPaused: true } }).causeClass, "confirmed-restriction");
  assert.equal(classifyP2(err37, { ...jupTx, corroboration: { transferDisabled: true } }).causeClass, "confirmed-restriction");
  assert.equal(classifyP2(err67, { ...jupTx, corroboration: { frozenAccount: true } }).causeClass, "inconclusive");
  assert.equal(classifyP2(err37, { ...jupTx, corroboration: { mintPaused: true } }).causeClass, "inconclusive");
  assert.equal(classifyP2(err67, { ...jupTx, corroboration: { mintPaused: false } }).causeClass, "inconclusive");
  // The flow-level reader: a mint whose pausable extension reads
  // paused on-chain corroborates an unattributed 67 end to end.
  const transport = {
    async call(method, params) {
      if (method === "getAccountInfo" && params?.[0] === MINT) {
        return { value: { data: { parsed: { info: { extensions: [{ extension: "pausableConfig", state: { authority: "Auth111111111111111111111111111111111111111", paused: true } }] } } } } };
      }
      if (method === "getAccountInfo") return { value: { data: { parsed: { info: { state: "initialized" } } } } };
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
  const cls = await classifyFlowFailure(transport, err67, { transactionBase64: jupTx.transactionBase64, holderAddress: HOLDER.address, mint: MINT });
  assert.equal(cls.causeClass, "confirmed-restriction");
  assert.ok(cls.reason.includes("reads paused"), cls.reason);
});

test("L5-D1-P2: Custom 6001 reason — slippage asserted ONLY for the Jupiter program; Raydium CPMM 6001 gets a neutral ordinary reason", () => {
  const err = { InstructionError: [1, { Custom: 6001 }] };
  const cpmm = classifyP2(err, { transactionBase64: txWithProgramAt(P2_CPMM, 1) });
  assert.equal(cpmm.causeClass, "ordinary"); // class stays ordinary either way
  assert.ok(!/slippage/i.test(cpmm.reason), cpmm.reason);
  assert.ok(cpmm.reason.includes("ordinary program failure"), cpmm.reason);
  const jup = classifyP2(err, { transactionBase64: txWithProgramAt(JUPITER_PROGRAM_ID, 1) });
  assert.equal(jup.causeClass, "ordinary");
  assert.ok(jup.reason.includes("slippage"), jup.reason);
  const bare = classifyP2(err); // no attribution available at all
  assert.equal(bare.causeClass, "ordinary");
  assert.ok(!/slippage/i.test(bare.reason), bare.reason);
  const whirl = classifyP2(err, { transactionBase64: txWithProgramAt(P2_WHIRLPOOL, 1) });
  assert.equal(whirl.causeClass, "ordinary");
  assert.ok(!/slippage/i.test(whirl.reason), whirl.reason);
});

test("L5-D1-P2 flow: Raydium CPMM 6001 at layer 2 -> failed/ordinary, NO sell_block, reason does NOT assert slippage", async () => {
  const sim = simResult({ err: { InstructionError: [1, { Custom: 6001 }] } });
  const result = await runSellSimulation(MINT, {
    transport: transportReturning(sim),
    jupiter: jupiterWith({ quote: recordedQuote, swapTx: txWithProgramAt(P2_CPMM, 1) }),
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: AMOUNT,
    decimals: 6,
  });
  assert.equal(result.verdict, "failed");
  assert.equal(result.cause_class, "ordinary");
  assert.equal(result.sell_block, null);
  assert.ok(!/slippage/i.test(result.reason), result.reason);
});

test("L5-D1-P2 fuzz: code x program combinations — confirmed-restriction arises ONLY under the attribution rules", () => {
  // Stated BEFORE running (repair log, L5-D1 pass 2): codes
  // {17, 37, 67, 6001, 1, 6025} x programs {Token, Token-2022,
  // Jupiter, Whirlpool, Raydium CPMM, Meteora DLMM, arbitrary hook,
  // ComputeBudget} x instruction indices {0, 2} = N = 96
  // combinations, classified with transaction attribution and NO
  // corroboration. Expected, per the pass-2 rules: confirmed-
  // restriction ONLY for (17 on Token/Token-2022) or (37/67 on
  // Token-2022); 6001 always ordinary; 1/6025 always inconclusive;
  // every other token-code combination inconclusive. ZERO tolerated
  // deviations.
  const codes = [17, 37, 67, 6001, 1, 6025];
  const programs = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, JUPITER_PROGRAM_ID, P2_WHIRLPOOL, P2_CPMM, P2_METEORA, P2_HOOK, P2_COMPUTE_BUDGET];
  const expectedConfirmed = (code, program) =>
    (code === 17 && (program === TOKEN_PROGRAM_ID || program === TOKEN_2022_PROGRAM_ID)) ||
    ((code === 37 || code === 67) && program === TOKEN_2022_PROGRAM_ID);
  let combos = 0;
  let deviations = 0;
  for (const code of codes) {
    for (const program of programs) {
      for (const idx of [0, 2]) {
        combos += 1;
        const cls = classifyP2(
          { InstructionError: [idx, { Custom: code }] },
          { transactionBase64: txWithProgramAt(program, idx) },
        );
        const expected = expectedConfirmed(code, program)
          ? "confirmed-restriction"
          : code === 6001
            ? "ordinary"
            : "inconclusive";
        if (cls.causeClass !== expected) deviations += 1;
        assert.equal(cls.causeClass, expected, `code=${code} program=${program} idx=${idx}`);
      }
    }
  }
  assert.equal(combos, 96);
  assert.equal(deviations, 0);
});
