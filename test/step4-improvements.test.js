// Phase-3 improvement regressions (deep-verify, 2026-11-27):
//  1. batchfetch transport reads a JSON-RPC error envelope's message
//     instead of misreporting it as a malformed envelope (parity with
//     the frozen layer's rpc() ordering in solana.js).
//  2. doctor's GPA probe: a guard-class rejection of the cheap
//     dataSize-0 probe ("too many accounts" — Helius-class endpoints
//     refuse to scan huge programs regardless of filter selectivity)
//     triggers ONE venue-shaped fallback probe whose outcome decides
//     get_program_accounts_permitted; every other failure stands.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createFetchTransport, RpcError } from "../src/lib/chain/batchfetch.js";
import { runDoctor } from "../src/lib/scoring/gate.js";

const GUARD_MESSAGE =
  "Too many accounts requested (Large number of pubkeys), Please use getProgramAccountsV2 with pagination to handle large datasets.";

// --- 1. transport error-envelope handling ---------------------------------

function fetchReturning(body, status = 200) {
  return async () => ({
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  });
}

test("transport: JSON-RPC error envelope surfaces the endpoint's message, not 'malformed envelope'", async () => {
  const transport = createFetchTransport(
    "http://127.0.0.1:18777",
    fetchReturning({ jsonrpc: "2.0", id: 1, error: { code: -32600, message: GUARD_MESSAGE } }),
  );
  await assert.rejects(
    () => transport.call("getProgramAccounts", []),
    (err) => {
      assert.ok(err instanceof RpcError);
      assert.ok(err.message.includes("Too many accounts requested"), err.message);
      assert.ok(!err.message.includes("malformed"), err.message);
      return true;
    },
  );
});

test("transport: error envelope without a message falls back to its code (frozen-layer parity)", async () => {
  const transport = createFetchTransport(
    "http://127.0.0.1:18777",
    fetchReturning({ jsonrpc: "2.0", id: 1, error: { code: -32602 } }),
  );
  await assert.rejects(() => transport.call("getSlot", []), /error code -32602/);
});

test("transport: envelope with neither result nor error is still a malformed-envelope RpcError", async () => {
  const transport = createFetchTransport(
    "http://127.0.0.1:18777",
    fetchReturning({ jsonrpc: "2.0", id: 1 }),
  );
  await assert.rejects(() => transport.call("getSlot", []), /malformed response envelope/);
});

test("transport: a normal result envelope still resolves to the result", async () => {
  const transport = createFetchTransport(
    "http://127.0.0.1:18777",
    fetchReturning({ jsonrpc: "2.0", id: 1, result: 4242 }),
  );
  assert.equal(await transport.call("getSlot", []), 4242);
});

// --- 2. doctor GPA probe fallback ------------------------------------------

const KEYED = "https://mainnet.helius-rpc.com/?api-key=<redacted>";

function doctorTransport({ cheapGpa, venueGpa }) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      if (method === "getSlot") return 4242;
      if (method === "getProgramAccounts") {
        const isVenueShape = params?.[1]?.filters?.some((f) => f.dataSize === 752);
        const outcome = isVenueShape ? venueGpa : cheapGpa;
        if (outcome instanceof Error) throw outcome;
        return outcome;
      }
      throw new Error(`unexpected method ${method}`);
    },
  };
}

test("doctor GPA: guard-rejected cheap probe falls back to a venue-shaped probe; its success reports permitted", async () => {
  const transport = doctorTransport({
    cheapGpa: new RpcError(`RPC getProgramAccounts failed: ${GUARD_MESSAGE}`, "rpc"),
    venueGpa: [{ pubkey: "Pool111111111111111111111111111111111111111", account: {} }],
  });
  const { output, exitCode } = await runDoctor({ transport, endpoint: KEYED });
  assert.equal(exitCode, 0);
  assert.equal(output.checks.get_program_accounts_permitted, true);
  assert.equal(output.tiers.deep_scan.runs_on_this_endpoint, true);
  const gpaCalls = transport.calls.filter((c) => c.method === "getProgramAccounts");
  assert.equal(gpaCalls.length, 2);
  // The fallback is the gate tier's own Raydium shape.
  const fallback = gpaCalls[1];
  assert.equal(fallback.params[0], "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8");
  assert.deepEqual(fallback.params[1].filters, [
    { memcmp: { offset: 400, bytes: "So11111111111111111111111111111111111111112" } },
    { dataSize: 752 },
  ]);
  assert.deepEqual(fallback.params[1].dataSlice, { offset: 0, length: 8 });
});

test("doctor GPA: guard-rejected cheap probe + failing venue probe reports NOT permitted", async () => {
  const transport = doctorTransport({
    cheapGpa: new RpcError(`RPC getProgramAccounts failed: ${GUARD_MESSAGE}`, "rpc"),
    venueGpa: new RpcError("RPC getProgramAccounts failed: Method not found", "rpc"),
  });
  const { output } = await runDoctor({ transport, endpoint: KEYED });
  assert.equal(output.checks.get_program_accounts_permitted, false);
  assert.equal(output.tiers.deep_scan.runs_on_this_endpoint, false);
});

test("doctor GPA: cheap probe success means no fallback call is issued", async () => {
  const transport = doctorTransport({ cheapGpa: [], venueGpa: new Error("must not be called") });
  const { output } = await runDoctor({ transport, endpoint: KEYED });
  assert.equal(output.checks.get_program_accounts_permitted, true);
  assert.equal(transport.calls.filter((c) => c.method === "getProgramAccounts").length, 1);
});

test("doctor GPA: a non-guard cheap-probe failure stands — no fallback, NOT permitted", async () => {
  const transport = doctorTransport({
    cheapGpa: new RpcError("RPC getProgramAccounts failed: getProgramAccounts is disabled on this endpoint", "rpc"),
    venueGpa: [],
  });
  const { output } = await runDoctor({ transport, endpoint: KEYED });
  assert.equal(output.checks.get_program_accounts_permitted, false);
  assert.equal(transport.calls.filter((c) => c.method === "getProgramAccounts").length, 1);
});
