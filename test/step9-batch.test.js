// Step 9 (batch) — offline tests: input order, failure isolation,
// public-RPC refusal, short-TTL cache honesty, streaming, concurrency
// limiter, 429 backoff. Transport is the step-2 stub; no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createStubTransport, makeResponder, MINT_CLASSIC, MINT_2022 } from "./step2-stub.js";
import { RpcError } from "../src/lib/chain/batchfetch.js";
import { DEFAULT_CONCURRENCY, runBatch } from "../src/lib/ops/batch.js";
import { base58Encode } from "../src/lib/memo.js";

const NONEXISTENT = "11111111111111111111111111111111"; // valid 32-byte address, no account in the stub
const INVALID = "abc"; // base58-decodes to fewer than 32 bytes

const batchOpts = (transport, extra = {}) => ({
  transport,
  endpoint: "http://127.0.0.1:18777", // the local proxy classifies as local, not public
  sleep: async () => {},
  random: () => 0,
  ...extra,
});

test("batch: rows in input order, per-mint failures isolated as typed error rows", async () => {
  const transport = createStubTransport(makeResponder());
  const res = await runBatch([MINT_2022, INVALID, MINT_CLASSIC, NONEXISTENT], batchOpts(transport));
  assert.equal(res.exitCode, 0);
  assert.equal(res.error, null);
  assert.equal(res.rows.length, 4);
  assert.deepEqual(res.rows.map((r) => r.mint), [MINT_2022, INVALID, MINT_CLASSIC, NONEXISTENT]);
  assert.equal(res.rows[0].error, undefined);
  assert.equal(res.rows[0].schema_version, "1");
  assert.equal(res.rows[0].command, "gate");
  assert.ok(res.rows[1].error, "invalid address must be an error row");
  assert.ok(res.rows[3].error, "nonexistent mint must be an error row");
  assert.equal(res.rows[3].error.kind, "mint_not_found");
  assert.equal(res.rows[2].error, undefined);
  assert.equal(res.summary.total, 4);
  assert.equal(res.summary.ok, 2);
  assert.equal(res.summary.errors, 2);
  assert.ok(res.callsUsed > 0, "calls-used must be reported");
  assert.ok(res.rows[0].calls_used > 0, "per-row calls_used reported");
});

test("batch: public RPC refused up front, before any fetch", async () => {
  const transport = createStubTransport(makeResponder());
  const res = await runBatch([MINT_CLASSIC], batchOpts(transport, { endpoint: "https://api.mainnet-beta.solana.com" }));
  assert.equal(res.exitCode, 2);
  assert.equal(res.error.error.kind, "public_rpc_refused");
  assert.match(res.error.error.fix, /keyed/i);
  assert.deepEqual(res.rows, []);
  assert.equal(res.callsUsed, 0);
  assert.equal(transport.calls.length, 0, "refusal must happen before any transport call");
});

test("batch: short-TTL cache replays the original report, data_as_of never freshened", async () => {
  const transport = createStubTransport(makeResponder());
  let t = 1_000_000;
  const now = () => t;
  const res = await runBatch([MINT_CLASSIC, MINT_CLASSIC], batchOpts(transport, { now, cacheTtlMs: 60_000 }));
  assert.equal(res.rows[0].cache, undefined);
  assert.equal(res.rows[1].cache?.hit, true);
  assert.equal(res.rows[1].data_as_of, res.rows[0].data_as_of, "cached row keeps the ORIGINAL observation time");
  assert.equal(res.summary.cache_hits, 1);
  const oneScanCalls = res.rows[0].calls_used;
  assert.equal(res.callsUsed, oneScanCalls, "the repeat mint inside the TTL window costs zero calls");
  // After the window, the same mint is re-scanned.
  t += 61_000;
  const res2 = await runBatch([MINT_CLASSIC], batchOpts(transport, { now, cacheTtlMs: 60_000, cache: new Map() }));
  assert.equal(res2.rows[0].cache, undefined);
});

test("batch: cacheTtlMs 0 disables the cache", async () => {
  const transport = createStubTransport(makeResponder());
  const res = await runBatch([MINT_CLASSIC, MINT_CLASSIC], batchOpts(transport, { cacheTtlMs: 0 }));
  assert.equal(res.summary.cache_hits, 0);
  assert.equal(res.callsUsed, res.rows[0].calls_used + res.rows[1].calls_used);
});

test("batch: onRow streams rows as they complete", async () => {
  const transport = createStubTransport(makeResponder());
  const streamed = [];
  const res = await runBatch([MINT_CLASSIC, MINT_2022, NONEXISTENT], batchOpts(transport, {
    onRow: (row) => streamed.push(row),
  }));
  assert.equal(streamed.length, 3);
  assert.deepEqual(new Set(streamed.map((r) => r.mint)), new Set([MINT_CLASSIC, MINT_2022, NONEXISTENT]));
  assert.equal(res.rows.length, 3);
});

test("batch: concurrency limiter caps scans in flight", async () => {
  const base = createStubTransport(makeResponder());
  let inFlight = 0;
  let maxInFlight = 0;
  const slow = {
    async call(method, params) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 5));
        return await base.call(method, params);
      } finally {
        inFlight -= 1;
      }
    },
  };
  const mints = [MINT_CLASSIC, MINT_2022, MINT_CLASSIC, MINT_2022, MINT_CLASSIC];
  const res = await runBatch(mints, batchOpts(slow, { concurrency: 2, cacheTtlMs: 0 }));
  assert.equal(res.rows.length, 5);
  assert.ok(maxInFlight <= 2 * 15, "limiter bounds concurrent scans (each scan issues round-1 wave of <=15 calls)");
  // Direct proof: run with concurrency 1 — never more than one scan's round in flight.
  inFlight = 0;
  maxInFlight = 0;
  await runBatch(mints.slice(0, 2), batchOpts(slow, { concurrency: 1, cacheTtlMs: 0 }));
  assert.ok(maxInFlight <= 15, `concurrency 1: at most one round in flight, saw ${maxInFlight}`);
});

test("batch: 429 triggers exponential backoff and the mint still scans", async () => {
  let failures = 0;
  const base = makeResponder();
  const responder = makeResponder({
    getMultipleAccounts: async (params) => {
      failures += 1;
      if (failures <= 1) throw new RpcError("RPC getMultipleAccounts failed: HTTP 429 (rate limited)", "rate-limited", 429);
      return base("getMultipleAccounts", params);
    },
  });
  const transport = createStubTransport(responder);
  const delays = [];
  const res = await runBatch([MINT_CLASSIC], batchOpts(transport, {
    sleep: async (ms) => { delays.push(ms); },
    backoffBaseMs: 100,
  }));
  assert.equal(res.rows[0].error, undefined);
  assert.equal(res.rows[0].attempts, 2);
  assert.deepEqual(delays, [100], "first backoff = base * 2^0 + jitter(0)");
});

test("batch: bad input shape throws TypeError (CLI maps to exit 2)", async () => {
  const transport = createStubTransport(makeResponder());
  await assert.rejects(() => runBatch("not-an-array", batchOpts(transport)), TypeError);
  await assert.rejects(() => runBatch([42], batchOpts(transport)), TypeError);
});

test("E4: batch default concurrency is 2 when omitted and explicit --concurrency 4 overrides to 4", async () => {
  const mints = Array.from({ length: 6 }, (_, i) => base58Encode(Buffer.alloc(32, 0x80 + i)));
  const mintSet = new Set(mints);
  const execFileAsync = promisify(execFile);
  const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
  const baseRespond = makeResponder();

  const measureTransportConcurrency = async (extraOpts = {}) => {
    let activeScans = 0;
    let maxScans = 0;
    const delayed = {
      async call(method, params) {
        const track =
          method === "getMultipleAccounts" &&
          params?.[1]?.encoding === "jsonParsed" &&
          Array.isArray(params?.[0]) &&
          mintSet.has(params[0][0]);
        if (track) {
          activeScans += 1;
          maxScans = Math.max(maxScans, activeScans);
        }
        try {
          await new Promise((r) => setTimeout(r, 100));
          return await baseRespond(method, params);
        } finally {
          if (track) activeScans -= 1;
        }
      },
    };
    const res = await runBatch(mints, batchOpts(delayed, { cacheTtlMs: 0, ...extraOpts }));
    assert.equal(res.rows.length, mints.length);
    return maxScans;
  };

  assert.equal(await measureTransportConcurrency(), 2, "runBatch default concurrency must be 2");
  assert.equal(await measureTransportConcurrency({ concurrency: 4 }), 4, "runBatch explicit concurrency 4 must remain 4");

  let activeCliScans = 0;
  let maxCliScans = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      const { method, params } = JSON.parse(body);
      const track =
        method === "getMultipleAccounts" &&
        params?.[1]?.encoding === "jsonParsed" &&
        Array.isArray(params?.[0]) &&
        mintSet.has(params[0][0]);
      if (track) {
        activeCliScans += 1;
        maxCliScans = Math.max(maxCliScans, activeCliScans);
      }
      try {
        await new Promise((r) => setTimeout(r, 100));
        const result = await baseRespond(method, params);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
      } finally {
        if (track) activeCliScans -= 1;
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = await mkdtemp(join(tmpdir(), "lg-e4-conc-"));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const mintsFile = join(dir, "mints.txt");
    await writeFile(mintsFile, mints.join("\n") + "\n");
    const env = { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint };

    maxCliScans = 0;
    await execFileAsync(process.execPath, [CLI, "batch", mintsFile, "--cache-ttl", "0"], { env });
    assert.equal(maxCliScans, 2, "CLI batch without --concurrency must run 2 scans in flight");

    maxCliScans = 0;
    await execFileAsync(process.execPath, [CLI, "batch", mintsFile, "--concurrency", "4", "--cache-ttl", "0"], { env });
    assert.equal(maxCliScans, 4, "CLI batch with explicit --concurrency 4 must run 4 scans in flight");
    assert.equal(DEFAULT_CONCURRENCY, 2);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
