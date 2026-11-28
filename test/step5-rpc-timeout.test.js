// Step 5 regression — L6-2 (deep-verify round 2, lane 6): the gate
// path's fetch transport had NO timeout, so an endpoint that accepts
// the connection and never responds hung `gate` forever and the
// contract §8 rpc_unreachable "timed out" path could never fire.
// Fix: createFetchTransport (src/lib/batchfetch.js) bounds every call
// with the frozen layer's per-attempt precedent — RPC_TIMEOUT_MS
// (10 s, config.js, the value solana.js's rpc() uses) — enforced via
// AbortController + a raced guard promise, throwing RpcError kind
// "timeout", which gate.js maps to rpc_unreachable (exit 2).
// These tests are append-only additions; no existing assertion changed.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { createFetchTransport, RpcError } from "../src/lib/chain/batchfetch.js";
import { runGate } from "../src/lib/scoring/gate.js";
import { makeResponder, createStubTransport, MINT_CLASSIC } from "./step2-stub.js";

const run = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

// --- transport level -------------------------------------------------------

test("timeout: a fetch that never settles is rejected with RpcError kind 'timeout' within a bounded time", async () => {
  // A fetchImpl that ignores the abort signal entirely and never
  // resolves: only the raced guard can save the caller (this is the
  // stall case in its purest form).
  const transport = createFetchTransport("http://127.0.0.1:9", () => new Promise(() => {}), { timeoutMs: 300 });
  const t0 = Date.now();
  await assert.rejects(
    () => transport.call("getSlot", []),
    (err) => {
      assert.ok(err instanceof RpcError, `expected RpcError, got ${err}`);
      assert.equal(err.kind, "timeout");
      assert.match(err.message, /timed out after 300 ms/);
      return true;
    },
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 250, `timeout fired suspiciously early (${elapsed} ms)`);
  assert.ok(elapsed < 5000, `timeout must be bounded; took ${elapsed} ms`);
});

test("timeout: non-timeout failure kinds are unchanged (429 -> rate-limited, network error -> unreachable)", async () => {
  const t429 = createFetchTransport(
    "http://127.0.0.1:9",
    async () => ({ status: 429, ok: false, json: async () => ({}) }),
    { timeoutMs: 5000 },
  );
  await assert.rejects(
    () => t429.call("getSlot", []),
    (err) => err instanceof RpcError && err.kind === "rate-limited" && err.status === 429,
  );
  const tNet = createFetchTransport(
    "http://127.0.0.1:9",
    async () => { throw new TypeError("fetch failed"); },
    { timeoutMs: 5000 },
  );
  await assert.rejects(
    () => tNet.call("getSlot", []),
    (err) => err instanceof RpcError && err.kind === "unreachable" && /network unreachable/.test(err.message),
  );
});

// --- real HTTP servers: stall + slow ---------------------------------------

let stallServer;
let stallEndpoint;
let slowServer;
let slowEndpoint;

before(async () => {
  // Stall: accepts the request, consumes it, never responds.
  stallServer = createServer((req, res) => { req.resume(); });
  await new Promise((r) => stallServer.listen(0, "127.0.0.1", r));
  stallEndpoint = `http://127.0.0.1:${stallServer.address().port}`;
  // Slow but healthy: answers a valid getSlot after 400 ms.
  slowServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 4242 }));
      }, 400);
    });
  });
  await new Promise((r) => slowServer.listen(0, "127.0.0.1", r));
  slowEndpoint = `http://127.0.0.1:${slowServer.address().port}`;
});

after(() => {
  stallServer.closeAllConnections?.();
  stallServer.close();
  slowServer.closeAllConnections?.();
  slowServer.close();
});

test("timeout: real fetch against a stalling HTTP endpoint yields the typed timeout, not a hang", async () => {
  const transport = createFetchTransport(stallEndpoint, globalThis.fetch, { timeoutMs: 400 });
  const t0 = Date.now();
  await assert.rejects(
    () => transport.call("getMultipleAccounts", [[MINT_CLASSIC], { encoding: "jsonParsed" }]),
    (err) => err instanceof RpcError && err.kind === "timeout",
  );
  assert.ok(Date.now() - t0 < 5000, "stall must be bounded by the timeout, not the harness");
});

test("slow-but-under-timeout: a 400 ms endpoint with a 5 s bound resolves normally", async () => {
  const transport = createFetchTransport(slowEndpoint, globalThis.fetch, { timeoutMs: 5000 });
  const t0 = Date.now();
  const result = await transport.call("getSlot", []);
  assert.equal(result, 4242);
  assert.ok(Date.now() - t0 >= 350, "the slow response really was awaited, not short-circuited");
});

// --- gate-level control: fast path unaffected -------------------------------

test("control: gate run on the stub transport still exits 0 / allow with exactly 14 transport calls", async () => {
  const transport = createStubTransport(makeResponder());
  const { output, exitCode } = await runGate(MINT_CLASSIC, {
    transport,
    endpoint: "http://127.0.0.1:18777",
  });
  assert.equal(exitCode, 0);
  assert.equal(output.verdict.decision, "allow");
  assert.equal(transport.calls.length, 14, `gate facts must stay 14 calls, got ${transport.calls.length}`);
});

// --- CLI end to end ----------------------------------------------------------

async function cli(args, endpoint) {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], {
      env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

test("CLI gate vs stalling endpoint: exit 2, exactly one JSON object, typed rpc_unreachable, no hang", { timeout: 30000 }, async () => {
  const t0 = Date.now();
  const { code, stdout } = await cli(["gate", MINT_CLASSIC], stallEndpoint);
  const elapsed = Date.now() - t0;
  assert.equal(code, 2);
  const lines = stdout.trim().split("\n");
  assert.equal(lines.length, 1, "stdout must be exactly one JSON object on one line");
  const out = JSON.parse(lines[0]);
  assert.equal(out.error.kind, "rpc_unreachable");
  assert.match(out.error.message, /timed out/);
  // The default bound is the frozen layer's 10 s per-attempt timeout:
  // the run must actually wait for it (not fail instantly) and must
  // finish shortly after it (not hang).
  assert.ok(elapsed >= 9000, `expected the ~10 s bound to govern, finished in ${elapsed} ms`);
  assert.ok(elapsed < 20000, `must not hang; took ${elapsed} ms`);
});

test("CLI control: gate against the normal stub still exits 0 with an allow verdict", async () => {
  const respond = makeResponder();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      const { method, params } = JSON.parse(body);
      try {
        const result = await respond(method, params);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
      } catch (err) {
        res.statusCode = 500;
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: err.message } }));
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const t0 = Date.now();
    const { code, stdout } = await cli(["gate", MINT_CLASSIC], endpoint);
    assert.equal(code, 0);
    const out = JSON.parse(stdout);
    assert.equal(out.verdict.decision, "allow");
    assert.ok(Date.now() - t0 < 5000, "fast path must stay fast (timeout machinery adds no delay)");
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
