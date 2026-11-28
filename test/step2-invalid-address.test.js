// Deep-verify round 3, lane 4 repair — local mint-address validation.
//
// Regression for the error-honesty defect: a malformed mint address
// (base58 string decoding to != 32 bytes, non-base58 characters, or a
// non-string input) used to be sent to the RPC, which rejected it with
// `-32602 Invalid param: WrongSize`, and the gate surfaced that as
// `rpc_unreachable` with endpoint-blaming fix text. The batchfetch
// entry points now validate locally BEFORE any round is built: the
// failure is a typed InvalidMintAddressError naming the address, the
// stub transport observes ZERO calls, and the gate tier still maps it
// to the contract-v1 `rpc_unreachable` kind + exit 2 (no new kind).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  fetchGateFacts,
  fetchDeepFacts,
  fetchImmutableFacts,
  assertValidMintAddress,
  InvalidMintAddressError,
} from "../src/lib/chain/batchfetch.js";
import { runGate } from "../src/lib/scoring/gate.js";
import { makeResponder, createStubTransport, MINT_CLASSIC } from "./step2-stub.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, "..", "src", "cli.js");
const run = promisify(execFile);

// The exact garbled BONK string from the Steps 4-6 record (42 chars,
// decodes to 31 bytes) that produced the phantom WrongSize finding.
const O1_STRING = "DezXAZ8z7PnrnRJjz3wXBoRgixCaCjN7YaB1pPB263";
const ADDR_31 = "7DUeBUtEcb7nujVZRJmeBju3X1mo6PpnWNtJ9EBhdY"; // base58 of 31 bytes
const ADDR_33 = "365efUdXGhRExyDEUeKXWPg1zTZyfvuJQJDLsS7JZqzyt"; // base58 of 33 bytes

const ENTRY_POINTS = [
  ["fetchGateFacts", fetchGateFacts],
  ["fetchDeepFacts", fetchDeepFacts],
  ["fetchImmutableFacts", fetchImmutableFacts],
];

const MALFORMED_STRINGS = [
  ["O1 garbled BONK string (31 bytes)", O1_STRING, "31 bytes"],
  ["synthetic 31-byte address", ADDR_31, "31 bytes"],
  ["synthetic 33-byte address", ADDR_33, "33 bytes"],
  ["empty string", "", "0 bytes"],
  ["non-base58 character 0", "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB260", "not a valid 32-byte address"],
  ["non-base58 character O", "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB26O", "not a valid 32-byte address"],
  ["non-base58 character I", "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB26I", "not a valid 32-byte address"],
  ["non-base58 character l", "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB26l", "not a valid 32-byte address"],
];

for (const [entryName, entryFn] of ENTRY_POINTS) {
  for (const [label, bad, messagePart] of MALFORMED_STRINGS) {
    test(`${entryName}: ${label} -> local InvalidMintAddressError, zero transport calls`, async () => {
      const transport = createStubTransport(makeResponder());
      await assert.rejects(
        () => entryFn(bad, { transport }),
        (err) => {
          assert.ok(err instanceof InvalidMintAddressError, `expected InvalidMintAddressError, got ${err}`);
          assert.ok(!(err instanceof TypeError), "must never surface as a raw TypeError");
          assert.ok(err.message.includes(`"${bad}"`), `message must name the address: ${err.message}`);
          assert.ok(err.message.includes(messagePart), `message must state the cause: ${err.message}`);
          assert.ok(!/WrongSize|getMultipleAccounts/.test(err.message), `message must not blame the RPC: ${err.message}`);
          return true;
        },
      );
      assert.equal(transport.calls.length, 0, "malformed address must fail before any RPC call");
    });
  }
  for (const [label, bad] of [["undefined", undefined], ["null", null], ["number", 42]]) {
    test(`${entryName}: non-string input (${label}) -> local InvalidMintAddressError, zero transport calls`, async () => {
      const transport = createStubTransport(makeResponder());
      await assert.rejects(
        () => entryFn(bad, { transport }),
        (err) => {
          assert.ok(err instanceof InvalidMintAddressError, `expected InvalidMintAddressError, got ${err}`);
          assert.ok(!(err instanceof TypeError), "must never surface as a raw TypeError");
          assert.ok(err.message.includes("32-byte"), `message must state the requirement: ${err.message}`);
          return true;
        },
      );
      assert.equal(transport.calls.length, 0, "malformed address must fail before any RPC call");
    });
  }
}

test("assertValidMintAddress accepts a real 32-byte mint and rejects the O1 string", () => {
  assert.doesNotThrow(() => assertValidMintAddress("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263")); // real BONK
  assert.doesNotThrow(() => assertValidMintAddress(MINT_CLASSIC));
  assert.throws(() => assertValidMintAddress(O1_STRING), InvalidMintAddressError);
});

test("valid mint: gate facts unchanged — 2 rounds, 16 calls", async () => {
  const transport = createStubTransport(makeResponder());
  const rounds = [];
  const facts = await fetchGateFacts(MINT_CLASSIC, {
    transport,
    onRound: (idx, methods) => rounds.push({ idx, methods }),
  });
  assert.equal(rounds.length, 2);
  assert.equal(transport.calls.length, 16);
  assert.equal(facts.supplyUi, 1);
  assert.equal(facts.holderCount, 3);
});

test("valid mint: deep facts unchanged — at most 2 rounds", async () => {
  const transport = createStubTransport(makeResponder());
  const rounds = [];
  const facts = await fetchDeepFacts(MINT_CLASSIC, {
    transport,
    onRound: (idx, methods) => rounds.push({ idx, methods }),
  });
  assert.ok(rounds.length >= 1 && rounds.length <= 2, `expected <= 2 rounds, got ${rounds.length}`);
  assert.equal(transport.calls.length, 16); // 15 round-1 calls + 1 merged Batch A/holder round
  assert.equal(facts.holderAccounts.length, 3);
});

test("gate tier: O1 string -> exit 2, rpc_unreachable kind, message names the address, fix does not blame the endpoint", async () => {
  const transport = createStubTransport(makeResponder());
  const { output, exitCode, headline } = await runGate(O1_STRING, { transport });
  assert.equal(exitCode, 2);
  assert.equal(output.error.kind, "rpc_unreachable");
  assert.ok(output.error.message.includes(O1_STRING), `message must name the address: ${output.error.message}`);
  assert.ok(output.error.message.includes("31 bytes"), output.error.message);
  assert.ok(!/WrongSize/.test(output.error.message));
  assert.ok(output.error.fix.includes("mint address"), `fix must point at the address: ${output.error.fix}`);
  assert.ok(!/endpoint is reachable/.test(output.error.fix), "fix must not blame the endpoint");
  assert.ok(headline.startsWith("ERROR — rpc_unreachable:"));
  assert.equal(transport.calls.length, 0);
});

test("CLI gate with the O1 string: exit 2, local invalid-address error, no RPC attempted", async () => {
  // The endpoint points at a dead localhost port: if any RPC were
  // attempted the error would be a network failure, not the local
  // invalid-address message asserted below. Validation is local and
  // fires before the first RPC call.
  let err;
  try {
    await run(process.execPath, [CLI, "gate", O1_STRING], { env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: "http://127.0.0.1:1" } });
  } catch (e) {
    err = e;
  }
  assert.ok(err, "CLI must exit non-zero");
  assert.equal(err.code, 2);
  const out = JSON.parse(err.stdout.trim());
  assert.equal(out.schema_version, "1");
  assert.equal(out.error.kind, "rpc_unreachable");
  assert.ok(out.error.message.includes(O1_STRING), out.error.message);
  assert.ok(out.error.message.includes("not a valid 32-byte address"), out.error.message);
  assert.ok(!/WrongSize/.test(out.error.message));
});
