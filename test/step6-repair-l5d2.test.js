// Deep-verify FULL, Lane 5 defect L5-D2 — regression pins.
// Appended by the repair-l5d2 pass; see
// validation/deep-verify-full/repair-l5d2-log.md.
//
// Defect: on the USDT mega-mint degraded path, the DAS-sampled top
// holder's OWNER had no on-chain account (getAccountInfo -> null).
// The Jupiter swap died at transaction load with AccountNotFound —
// the probe never ran — yet the verdict was `failed` instead of
// `unknown`. Two rules are pinned here:
//   (a) degradation candidate verification includes owner-account
//       existence: a candidate whose owner has no on-chain account
//       is NOT verified — the next candidate in the bounded sample
//       is used; if none verifies, the ORIGINAL error is rethrown.
//   (b) a payer-side AccountNotFound load failure classifies as
//       unknown (probe never ran) with the cause named — never
//       `failed`, never a sell_block. A NON-payer AccountNotFound
//       (payer account exists) keeps the pre-fix classification.
//
// Addresses/amounts in the USDT-shaped tests are copied byte-exact
// from Lane 5's filed live evidence
// (validation/deep-verify-full/evidence/lane5/cli-usdt.json,
// live-usdt-second-holder.json, live-usdt2.log).

import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveLargestHolder,
  runSellSimulation,
} from "../src/lib/checks/sellsim.js";
// classifyPayerAccountNotFound / isAccountNotFoundError are imported
// dynamically inside their pin so that, against the pre-fix module
// (which lacks them), every pin in this file fails individually
// rather than the file failing at link time (swap-proof hygiene).

const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
// Lane 5's first (defective) candidate: token account verifies
// on-chain, but its owner EXPBBJ... has NO on-chain account.
const BAD = { address: "1fjPFywSDsWMSP5t4EMTYS2BdRRtzSnwJVC6S9ij1JP", owner: "EXPBBJVyEB5hvhxo3TTv6n7S5NzGfxLjiBTA9Sux5oq1", amount: "61920884081" };
// Lane 5's second candidate: owner exists; probes succeeded live at
// layer 2 (slot 474826249) through the same code.
const GOOD = { address: "1SuiHwpMW2zUerQoLMNaYPUYC1chht146Ln45ZRmi3M", owner: "JCVi5KkQPpo4B65kRFzyuxsiT2wLyVFegwonbqmjAPtS", amount: "25240315333" };
const noSleep = async () => {};
const parsedAcct = (owner, amount) => ({ data: { parsed: { info: { owner, tokenAmount: { amount: String(amount) }, state: "initialized" } } } });
const SOME_ACCOUNT = { lamports: 1000000, owner: "11111111111111111111111111111111", data: ["", "base64"] };

function degradedTransport({ candidates, tokenAccounts, existingOwners }) {
  // getTokenLargestAccounts rejects (the mega-mint shape); DAS pages
  // nominate `candidates`; token accounts verify from
  // `tokenAccounts`; an address "exists" for getAccountInfo iff it is
  // the mint or in `existingOwners` (owner existence is read via
  // getAccountInfo -> value: null when absent, Lane 5's own check).
  return {
    async call(method, params) {
      if (method === "getTokenLargestAccounts") {
        throw new Error("RPC getTokenLargestAccounts failed: Too many accounts requested (10000000 pubkeys), try adding filters to narrow down results");
      }
      if (method === "getTokenAccounts") {
        return { token_accounts: candidates, last_indexed_slot: 474825970, total: candidates.length, page: 1, limit: 1000 };
      }
      if (method === "getMultipleAccounts") {
        return { value: params[0].map((a) => tokenAccounts[a] ?? null) };
      }
      if (method === "getAccountInfo") {
        const addr = params[0];
        if (addr === USDT) return { value: { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: { parsed: { info: { decimals: 6 } } } } };
        if (existingOwners.has(addr)) return { value: SOME_ACCOUNT };
        return { value: null };
      }
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
}

const dasCandidate = (c) => ({ address: c.address, mint: USDT, owner: c.owner, amount: Number(c.amount), frozen: false });

test("l5d2(a): null-owner first candidate is NOT verified — the second verified candidate becomes the probe holder", async () => {
  const transport = degradedTransport({
    candidates: [dasCandidate(BAD), dasCandidate(GOOD)],
    tokenAccounts: { [BAD.address]: parsedAcct(BAD.owner, BAD.amount), [GOOD.address]: parsedAcct(GOOD.owner, GOOD.amount) },
    existingOwners: new Set([GOOD.owner]),
  });
  const res = await resolveLargestHolder(USDT, { transport, sleep: noSleep, minIntervalMs: 0 });
  assert.equal(res.holder.address, GOOD.address);
  assert.equal(res.holder.owner, GOOD.owner);
  assert.equal(res.holder.amountRaw, GOOD.amount); // on-chain amount
  assert.equal(res.holderSource.degraded, true);
  assert.equal(res.holderSource.sample.candidates_verified_onchain, 1);
});

test("l5d2(a): ALL candidates null-owner -> the ORIGINAL getTokenLargestAccounts error is rethrown (item-6 rule unchanged)", async () => {
  const transport = degradedTransport({
    candidates: [dasCandidate(BAD), dasCandidate(GOOD)],
    tokenAccounts: { [BAD.address]: parsedAcct(BAD.owner, BAD.amount), [GOOD.address]: parsedAcct(GOOD.owner, GOOD.amount) },
    existingOwners: new Set(), // neither owner exists on-chain
  });
  await assert.rejects(
    () => resolveLargestHolder(USDT, { transport, sleep: noSleep, minIntervalMs: 0 }),
    /Too many accounts requested/,
  );
});

function probeTransport({ payerExists }) {
  return {
    async call(method, params) {
      if (method === "simulateTransaction") {
        return { context: { slot: 474825994 }, value: { err: "AccountNotFound", logs: [], accounts: null, unitsConsumed: 0 } };
      }
      if (method === "getAccountInfo") {
        if (params[0] === BAD.owner) return { value: payerExists ? SOME_ACCOUNT : null };
        return { value: SOME_ACCOUNT };
      }
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
}
const stubJupiter = {
  async getQuote() { return { outAmount: "13972520", inAmount: "1000000", routePlan: [{ swapInfo: { label: "Byreal" } }] }; },
  async buildSwap() { return { swapTransaction: "AAAA" }; },
};

test("l5d2(b): payer AccountNotFound (owner has no on-chain account) -> unknown, cause named, no sell_block, never failed", async () => {
  const result = await runSellSimulation(USDT, {
    transport: probeTransport({ payerExists: false }),
    jupiter: stubJupiter,
    holder: { address: BAD.address, owner: BAD.owner, amountRaw: BAD.amount },
    secondHolder: { address: GOOD.address, owner: GOOD.owner, amountRaw: GOOD.amount },
    amountRaw: "1000000",
    decimals: 6,
  });
  assert.equal(result.verdict, "unknown");
  assert.equal(result.verdict_text, result.wording);
  assert.equal(result.cause_class, "inconclusive");
  assert.equal(result.sell_block, null);
  assert.ok(result.reason.includes("AccountNotFound"), result.reason);
  assert.ok(result.reason.includes(BAD.owner), result.reason);
  assert.ok(result.reason.includes("no instruction ran"), result.reason);
  assert.ok(result.wording.includes("inconclusive"), result.wording);
});

test("l5d2(b) control: NON-payer AccountNotFound (payer account exists) keeps the existing classification — failed/inconclusive, no sell_block", async () => {
  const result = await runSellSimulation(USDT, {
    transport: probeTransport({ payerExists: true }),
    jupiter: stubJupiter,
    holder: { address: BAD.address, owner: BAD.owner, amountRaw: BAD.amount },
    secondHolder: { address: GOOD.address, owner: GOOD.owner, amountRaw: GOOD.amount },
    amountRaw: "1000000",
    decimals: 6,
  });
  // Pre-fix behaviour for this shape, preserved byte-for-byte in
  // classification terms: the missing account is not the payer, so
  // the structured classifier's undecodable-error rule applies.
  assert.equal(result.verdict, "failed");
  assert.equal(result.cause_class, "inconclusive");
  assert.equal(result.reason, "program error during simulation (AccountNotFound)");
  assert.equal(result.sell_block, null);
});

test("l5d2(b) boundary: only the bare transaction-load string is payer-classifiable — an InstructionError-shaped error is not", async () => {
  const { classifyPayerAccountNotFound, isAccountNotFoundError } = await import("../src/lib/checks/sellsim.js");
  assert.equal(typeof classifyPayerAccountNotFound, "function");
  assert.equal(typeof isAccountNotFoundError, "function");
  assert.equal(isAccountNotFoundError("AccountNotFound"), true);
  assert.equal(isAccountNotFoundError({ InstructionError: [0, "AccountNotFound"] }), false);
  const transport = { async call() { return { value: null }; } };
  assert.equal(await classifyPayerAccountNotFound(transport, { InstructionError: [0, "AccountNotFound"] }, BAD.owner), null);
  // Payer exists -> null (non-payer situation, existing rules apply).
  const transportPayerExists = { async call() { return { value: SOME_ACCOUNT }; } };
  assert.equal(await classifyPayerAccountNotFound(transportPayerExists, "AccountNotFound", BAD.owner), null);
  // Payer read fails -> null (existence unestablished, never guessed).
  const transportBroken = { async call() { throw new Error("RPC down"); } };
  assert.equal(await classifyPayerAccountNotFound(transportBroken, "AccountNotFound", BAD.owner), null);
});

test("l5d2 fixture: the live-shaped USDT scenario from Lane 5's evidence — resolver picks the second candidate, whose probe then succeeds at layer 2", async () => {
  const transport = degradedTransport({
    candidates: [dasCandidate(BAD), dasCandidate(GOOD)],
    tokenAccounts: { [BAD.address]: parsedAcct(BAD.owner, BAD.amount), [GOOD.address]: parsedAcct(GOOD.owner, GOOD.amount) },
    existingOwners: new Set([GOOD.owner]),
  });
  const res = await resolveLargestHolder(USDT, { transport, sleep: noSleep, minIntervalMs: 0 });
  assert.equal(res.holder.address, GOOD.address);

  // The second candidate's live probe (live-usdt-second-holder.json):
  // layer 2 succeeded, holder balance decreased by exactly 1000000
  // (25240315333 -> 25239315333).
  const probeTransportOk = {
    async call(method, params) {
      if (method === "simulateTransaction") {
        return {
          context: { slot: 474826249 },
          value: {
            err: null,
            logs: [],
            unitsConsumed: 0,
            accounts: [{ data: { parsed: { info: { tokenAmount: { amount: "25239315333" } } } } }],
          },
        };
      }
      if (method === "getAccountInfo") return { value: SOME_ACCOUNT };
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
  const probe = await runSellSimulation(USDT, {
    transport: probeTransportOk,
    jupiter: stubJupiter,
    holder: res.holder,
    secondHolder: res.second,
    amountRaw: "1000000",
    decimals: 6,
    holderSource: res.holderSource,
  });
  assert.equal(probe.verdict, "succeeded");
  assert.equal(probe.layer, 2);
  assert.equal(probe.evidence.balance_change.decrease_raw, "1000000");
  assert.equal(probe.coverage.holder_resolution, "degraded-sample");
});
