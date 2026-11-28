// Prompt 4 regression tests (#19): concurrent duplicate of a failing mint
// in runBatch's inFlight branch must not be counted or marked as a cache hit,
// while a concurrent duplicate of a succeeding mint still counts as a hit.

import { test } from "node:test";
import assert from "node:assert/strict";

import { runBatch } from "../src/lib/ops/batch.js";
import { makeResponder, MINT_CLASSIC } from "./step2-stub.js";
import { RpcError } from "../src/lib/chain/batchfetch.js";

const NONEXISTENT = "11111111111111111111111111111111";

test("#19: concurrent duplicate of a failing mint yields cache_hits 0 and no cache marker on duplicate error row", async () => {
  const failingTransport = {
    async call() {
      await new Promise((r) => setTimeout(r, 20));
      throw new RpcError("simulated upstream 500", "rpc", 500);
    },
  };

  const res = await runBatch([MINT_CLASSIC, MINT_CLASSIC], {
    transport: failingTransport,
    endpoint: "http://127.0.0.1:18777",
    concurrency: 2,
    cacheTtlMs: 60_000,
    maxRetries: 0,
    sleep: async () => {},
  });

  assert.equal(res.summary.total, 2);
  assert.equal(res.summary.errors, 2);
  assert.equal(res.summary.cache_hits, 0, "error rows must not increment cache_hits");
  assert.ok(res.rows[0].error);
  assert.ok(res.rows[1].error);
  assert.equal(res.rows[0].cache, undefined);
  assert.equal(res.rows[1].cache, undefined, "duplicate error row must not carry cache hit marker");

  // Also cover mint_not_found concurrent duplicates.
  const baseRespond = makeResponder();
  const slowStubTransport = {
    async call(method, params) {
      await new Promise((r) => setTimeout(r, 20));
      return baseRespond(method, params);
    },
  };
  const missing = await runBatch([NONEXISTENT, NONEXISTENT], {
    transport: slowStubTransport,
    endpoint: "http://127.0.0.1:18777",
    concurrency: 2,
    cacheTtlMs: 60_000,
    sleep: async () => {},
  });
  assert.equal(missing.summary.errors, 2);
  assert.equal(missing.summary.cache_hits, 0);
  assert.equal(missing.rows[0].error.kind, "mint_not_found");
  assert.equal(missing.rows[1].error.kind, "mint_not_found");
  assert.equal(missing.rows[1].cache, undefined);
});

test("#19 positive control: concurrent duplicate of a succeeding mint still counts as a cache hit", async () => {
  const baseRespond = makeResponder();
  let calls = 0;
  const slowOkTransport = {
    async call(method, params) {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return baseRespond(method, params);
    },
  };

  const res = await runBatch([MINT_CLASSIC, MINT_CLASSIC], {
    transport: slowOkTransport,
    endpoint: "http://127.0.0.1:18777",
    concurrency: 2,
    cacheTtlMs: 60_000,
    sleep: async () => {},
  });

  assert.equal(res.summary.total, 2);
  assert.equal(res.summary.ok, 2);
  assert.equal(res.summary.errors, 0);
  assert.equal(res.summary.cache_hits, 1);
  assert.equal(res.rows[0].cache, undefined);
  assert.deepEqual(res.rows[1].cache, { hit: true, ttl_ms: 60_000 });
  assert.equal(calls, 16, "duplicate in-flight scan shares the single upstream round + Batch A");
});
