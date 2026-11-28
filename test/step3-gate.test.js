// Step 3 (gate tier) — offline unit tests: preset matrix, blacklist,
// FREEZE A6 verdict line, zero-config default, error taxonomy, doctor.
// Transport is stubbed; fixture facts are scored by the FROZEN core.

import { test } from "node:test";
import assert from "node:assert/strict";

import { scoreMint } from "../src/lib/risk.js";
import { RpcError } from "../src/lib/chain/batchfetch.js";
import { createStubTransport, makeResponder, MINT_CLASSIC } from "./step2-stub.js";
import {
  PRESETS,
  resolvePolicy,
  validatePolicy,
  parseBlacklist,
  evaluateVerdict,
  formatVerdictLine,
  runGate,
  runDoctor,
  EXIT_CODES,
} from "../src/lib/scoring/gate.js";

const CLASSIC = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const baseFacts = {
  mintAuthorityActive: false,
  freezeAuthorityActive: false,
  topHolderPct: 5,
  top10HolderPct: 20,
  holderCount: 500,
  supplyUi: 1_000_000,
  programId: CLASSIC,
  extensions: null,
  liquidity: { status: "detected" },
};
const gatedFacts = { ...baseFacts, mintAuthorityActive: true }; // A6: gate fires, score stays 0
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const highFacts = {
  ...baseFacts,
  topHolderPct: 50,
  top10HolderPct: 90,
  programId: TOKEN_2022,
  extensions: {
    hasPermanentDelegate: false,
    defaultFrozen: false,
    nonTransferable: false,
    transfersPaused: false,
    hasTransferFee: true,
    effectiveFeeBasisPoints: 5000,
    effectiveFeeRateBps: 5000,
    scheduledFeeBasisPoints: null,
    scheduledFeeEpoch: null,
    transferFeeConfigAuthority: null,
    hasTransferHook: false,
  },
}; // 25 (concentration) + 35 (50% transfer fee) = 60, HIGH RISK, no gate

const decide = (facts, presetName, blacklisted = false) =>
  evaluateVerdict({ result: scoreMint(facts), policy: resolvePolicy({ presetName }), blacklisted }).decision;

test("preset matrix: gated mint BLOCKs under all three presets", () => {
  for (const p of ["strict", "balanced", "degen"]) assert.equal(decide(gatedFacts, p), "block", p);
});

test("preset matrix: non-gated HIGH mint — strict BLOCK / balanced WARN / degen ALLOW", () => {
  const r = scoreMint(highFacts);
  assert.equal(r.band, "HIGH RISK");
  assert.equal(r.gate, null);
  assert.equal(decide(highFacts, "strict"), "block");
  assert.equal(decide(highFacts, "balanced"), "warn");
  assert.equal(decide(highFacts, "degen"), "allow");
  assert.equal(EXIT_CODES.warn, 0); // warn exits 0 (§10.3)
  assert.equal(EXIT_CODES.block, 1);
});

test("preset matrix: clean mint ALLOWs under all three presets", () => {
  for (const p of ["strict", "balanced", "degen"]) assert.equal(decide(baseFacts, p), "allow", p);
});

test("blacklist hit BLOCKs under all presets incl. degen", () => {
  for (const p of ["strict", "balanced", "degen"]) assert.equal(decide(baseFacts, p, true), "block", p);
  const { reasons } = evaluateVerdict({ result: scoreMint(baseFacts), policy: PRESETS.degen, blacklisted: true });
  assert.equal(reasons[0].type, "blacklist");
});

test("A6: gate BLOCK + low score — verdict is block, line leads with BLOCK + gate reason, never the low band", () => {
  const result = scoreMint(gatedFacts);
  assert.equal(result.gate, "BLOCK");
  assert.equal(result.band, "LOWER OBSERVED RISK");
  assert.equal(result.score, 0);
  const { decision, reasons } = evaluateVerdict({ result, policy: PRESETS.balanced });
  assert.equal(decision, "block");
  assert.ok(reasons.some((r) => r.type === "gate" && r.key === "mintAuthorityActive"));
  const line = formatVerdictLine({ decision, result, reasons });
  assert.ok(line.startsWith("BLOCK"), line);
  assert.ok(line.includes("mintAuthorityActive"), line);
  assert.ok(line.indexOf("BLOCK") < line.indexOf("LOWER OBSERVED RISK"), line);
});

test("strict: non-gated HIGH band BLOCKs and the line names the score/band reason", () => {
  const result = scoreMint(highFacts);
  const { decision, reasons } = evaluateVerdict({ result, policy: PRESETS.strict });
  const line = formatVerdictLine({ decision, result, reasons });
  assert.ok(line.startsWith("BLOCK"), line);
  assert.ok(line.includes("HIGH RISK") && line.includes("60"), line);
});

test("zero-config default policy is the balanced preset", () => {
  assert.equal(resolvePolicy().name, "balanced");
  assert.deepEqual(resolvePolicy(), PRESETS.balanced);
});

test("shipped preset files on disk match the built-in presets", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const name of ["strict", "balanced", "degen"]) {
    const filePolicy = validatePolicy(JSON.parse(await readFile(new URL(`../policies/${name}.json`, import.meta.url), "utf8")));
    assert.deepEqual(filePolicy, PRESETS[name], name);
  }
});

test("policy validation: per-gate override applies; unknown gate key rejected", () => {
  const p = validatePolicy({ name: "custom", gates: { transfersPaused: "warn" }, signals: { block_at_score: 80 } });
  assert.equal(p.gates.transfersPaused, "warn");
  assert.equal(p.gates.mintAuthorityActive, "block"); // inherited from balanced base
  assert.equal(p.signals.block_at_score, 80);
  assert.throws(() => validatePolicy({ gates: { notAGate: "block" } }), /unknown gate key/);
});

test("blacklist parser: one mint per line, comments and blanks ignored", () => {
  const set = parseBlacklist("# mine\nMintA\n\n  MintB  \n");
  assert.deepEqual([...set].sort(), ["MintA", "MintB"]);
});

// --- runGate over the stubbed step-2 transport -----------------------------

test("runGate: stubbed classic mint ALLOWs, header carries schema_version/slot/data_as_of", async () => {
  const transport = createStubTransport(makeResponder());
  const { output, exitCode } = await runGate(MINT_CLASSIC, { transport, endpoint: "https://api.mainnet-beta.solana.com" });
  assert.equal(exitCode, 0);
  assert.equal(output.schema_version, "1");
  assert.equal(output.slot, 777);
  assert.ok(typeof output.data_as_of === "string" && output.data_as_of.length > 0);
  assert.ok(typeof output.elapsed_ms === "number");
  assert.equal(output.verdict.decision, "allow");
  // public endpoint is named honestly in the header + confidence reasons
  assert.equal(output.endpoint.kind, "public");
  assert.ok(output.confidence.reasons.some((r) => r.includes("public RPC endpoint")));
});

test("error taxonomy: transport throw -> rpc_unreachable error object + exit 2", async () => {
  const transport = { call: async () => { throw new RpcError("RPC getMultipleAccounts failed: network unreachable", "unreachable"); } };
  const { output, exitCode } = await runGate(MINT_CLASSIC, { transport });
  assert.equal(exitCode, 2);
  assert.equal(output.error.kind, "rpc_unreachable");
  assert.equal(output.schema_version, "1");
  assert.ok("elapsed_ms" in output && "slot" in output && "data_as_of" in output);
});

test("error taxonomy: rate-limited transport -> rate_limited", async () => {
  const transport = { call: async () => { throw new RpcError("RPC failed: HTTP 429 (rate limited)", "rate-limited", 429); } };
  const { output, exitCode } = await runGate(MINT_CLASSIC, { transport });
  assert.equal(exitCode, 2);
  assert.equal(output.error.kind, "rate_limited");
});

test("error taxonomy: unknown mint -> mint_not_found", async () => {
  const transport = createStubTransport(makeResponder());
  const { output, exitCode } = await runGate("BmL7LeFa9hmvW8i54e2QCKNdfHPPBZAKm6RTQY68Coo3", { transport });
  assert.equal(exitCode, 2);
  assert.equal(output.error.kind, "mint_not_found");
});

test("public_rpc_refused: --full mode on a public endpoint refuses up front, no fetch attempted", async () => {
  let calls = 0;
  const transport = { call: async () => { calls += 1; throw new Error("must not be called"); } };
  const { output, exitCode } = await runGate(MINT_CLASSIC, {
    transport,
    endpoint: "https://api.mainnet-beta.solana.com",
    mode: "full",
  });
  assert.equal(exitCode, 2);
  assert.equal(output.error.kind, "public_rpc_refused");
  assert.equal(calls, 0);
});

test("budget_exhausted: --full mode on a keyed endpoint is refused by the gate tier's budget", async () => {
  const transport = { call: async () => { throw new Error("must not be called"); } };
  const { output, exitCode } = await runGate(MINT_CLASSIC, {
    transport,
    endpoint: "https://mainnet.helius-rpc.com/?api-key=test",
    mode: "full",
  });
  assert.equal(exitCode, 2);
  assert.equal(output.error.kind, "budget_exhausted");
});

// --- doctor ----------------------------------------------------------------

test("doctor: reachable keyed endpoint — checks pass, tier costs printed, batch allowed", async () => {
  const transport = {
    call: async (method) => (method === "getSlot" ? 4242 : []),
  };
  const { output, exitCode, headline } = await runDoctor({ transport, endpoint: "https://mainnet.helius-rpc.com/?api-key=test" });
  assert.equal(exitCode, 0);
  assert.equal(output.schema_version, "1");
  assert.equal(output.slot, 4242);
  assert.equal(output.endpoint.kind, "keyed");
  assert.equal(output.checks.reachable, true);
  assert.equal(output.checks.get_program_accounts_permitted, true);
  assert.equal(output.checks.rate_limit.status, "ok");
  assert.equal(output.tiers.gate.rounds, 1);
  assert.equal(output.tiers.batch_and_full.runs_on_this_endpoint, true);
  assert.ok(headline.startsWith("DOCTOR"));
  // the full endpoint URL (with key) never appears in the output
  assert.ok(!JSON.stringify(output).includes("api-key=test"));
});

test("doctor: public endpoint — batch/--full marked REFUSED; unreachable endpoint exits 2", async () => {
  const transport = { call: async (method) => (method === "getSlot" ? 1 : []) };
  const pub = await runDoctor({ transport, endpoint: "https://api.devnet.solana.com" });
  assert.equal(pub.output.endpoint.kind, "public");
  assert.equal(pub.output.tiers.batch_and_full.runs_on_this_endpoint, false);
  assert.ok(pub.output.tiers.batch_and_full.note.includes("REFUSED"));

  const down = await runDoctor({
    transport: { call: async () => { throw new RpcError("network unreachable", "unreachable"); } },
    endpoint: "https://mainnet.helius-rpc.com/?api-key=test",
  });
  assert.equal(down.exitCode, 2);
  assert.equal(down.output.checks.reachable, false);
});

// --- Repair regression: F-A1 (§5 verdict-line format) -----------------------

test("F-A1 regression: signal-top verdict line matches the §5 fixed format exactly", () => {
  const result = scoreMint(highFacts); // score 60, HIGH RISK, no gate
  const { decision, reasons } = evaluateVerdict({ result, policy: PRESETS.strict });
  assert.equal(reasons[0].type, "signal");
  const line = formatVerdictLine({ decision, result, reasons });
  assert.equal(
    line,
    "BLOCK — Score 60/100 (HIGH RISK) meets the policy block threshold of 60 · score 60/100 · band HIGH RISK",
  );
});

test("F-A1 regression: none-top verdict line matches the §5 fixed format with the reason's own detail", () => {
  const result = scoreMint(baseFacts); // score 0, clean allow
  const { decision, reasons } = evaluateVerdict({ result, policy: PRESETS.balanced });
  assert.equal(reasons[0].type, "none");
  const line = formatVerdictLine({ decision, result, reasons });
  assert.equal(
    line,
    `ALLOW — ${reasons[0].detail} · score ${result.score}/100 · band ${result.band}`,
  );
  assert.ok(line.indexOf("· score") < line.indexOf("· band"), line);
});

// --- Repair regression: F-A2 (policy file naming a nonexistent preset) ------

test("F-A2 regression: a policy naming a nonexistent preset via \"preset\" is rejected, like --preset", () => {
  assert.throws(() => validatePolicy({ preset: "bogus" }), /unknown preset "bogus"/);
  assert.throws(() => validatePolicy({ preset: "strict2" }), /unknown preset/);
  // A valid preset named via "preset" still resolves to that preset.
  const p = validatePolicy({ preset: "degen" });
  assert.equal(p.name, "degen");
  assert.equal(p.unknown, "allow");
});

test("F-A2 regression: loadPolicyFile rejects a bogus preset before any run; \"name\" stays a custom label", async () => {
  const { writeFile, mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadPolicyFile } = await import("../src/lib/scoring/gate.js");
  const dir = await mkdtemp(join(tmpdir(), "lg-policy-"));
  try {
    const bad = join(dir, "bad.json");
    await writeFile(bad, JSON.stringify({ preset: "bogus" }));
    await assert.rejects(() => loadPolicyFile(bad), /unknown preset "bogus"/);
    // Contract §6's own example uses "name": "my-policy" — a custom
    // label, not a preset claim — so it must keep working, inheriting
    // the balanced defaults and reporting its own name.
    const custom = join(dir, "custom.json");
    await writeFile(custom, JSON.stringify({ name: "my-policy" }));
    const loaded = await loadPolicyFile(custom);
    assert.equal(loaded.name, "my-policy");
    assert.deepEqual(loaded.signals, PRESETS.balanced.signals);
    assert.deepEqual(loaded.gates, PRESETS.balanced.gates);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
