// Repair regression (repair-cli-holdersource): the CLI sellsim command
// must forward a DEGRADED holder resolution's holderSource into
// runSellSimulation so the emitted result carries the item-6 `coverage`
// marking; a NORMAL resolution must leave the output shape exactly as
// before the fix (no coverage key, no evidence.holder_source).
//
// New file rather than an append to test/step3-cli.test.js: that file's
// shared server is built on the step-2 gate-fixture responder (no DAS /
// largest-accounts-rejection methods), so covering the sellsim
// degradation path there would mean replacing its server setup instead
// of appending. This file runs the real src/cli.js as a subprocess
// against its own stub JSON-RPC server, mirroring
// validation/solve-enhance/repair-cli-holdersource.md's repro.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const run = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

const DEGRADED_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; // USDC-shaped: largest-accounts rejects
const NORMAL_MINT = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const HOLDER = { address: "1Gk61tCtchHRiQctf4nm31U9TvkYBwDQoLXPUpwJwj5", owner: "CGM4BpGGQL6WiJgHDM3NvxtnAVkqw6jUZKgfu4avJE8T", amount: "1719965507378" };
const SECOND = { address: "172pNukDpbXxWWzemKCTwx3nTwcismdJNtAPhroGFqh", owner: "3YtPhcyp6QJkbDen3ymkSh2NZGhuDidyrfsh3sz7wWMt", amount: "855336774879" };
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const parsedAcct = (a) => ({ data: { parsed: { info: { owner: a.owner, tokenAmount: { amount: a.amount }, state: "initialized" } } } });
const ONCHAIN = { [HOLDER.address]: parsedAcct(HOLDER), [SECOND.address]: parsedAcct(SECOND) };

function stubResult(method, params) {
  if (method === "getTokenLargestAccounts") {
    if (params[0] === DEGRADED_MINT) {
      throw new Error("Too many accounts requested (10000000 pubkeys), try adding filters to narrow down results");
    }
    return { context: { slot: 999 }, value: [
      { address: HOLDER.address, amount: HOLDER.amount, decimals: 6 },
      { address: SECOND.address, amount: SECOND.amount, decimals: 6 },
    ] };
  }
  if (method === "getTokenAccounts") {
    return { total: 2, page: params.page, limit: params.limit, last_indexed_slot: 474726794, token_accounts: [
      { address: HOLDER.address, mint: params.mint, owner: HOLDER.owner, amount: Number(HOLDER.amount), frozen: false },
      { address: SECOND.address, mint: params.mint, owner: SECOND.owner, amount: Number(SECOND.amount), frozen: false },
    ] };
  }
  if (method === "getMultipleAccounts") return { context: { slot: 999 }, value: params[0].map((a) => ONCHAIN[a] ?? null) };
  if (method === "getAccountInfo") return { context: { slot: 999 }, value: { owner: TOKEN_PROGRAM, data: { parsed: { info: { decimals: 6 } } } } };
  if (method === "simulateTransaction") {
    const post = (BigInt(HOLDER.amount) - 1000000n).toString(); // CLI default probe = 10^decimals
    return { context: { slot: 999 }, value: { err: null, logs: [], unitsConsumed: 5000, accounts: [
      { data: { parsed: { info: { tokenAmount: { amount: post } } } }, executable: false, lamports: 0, owner: TOKEN_PROGRAM, rentEpoch: 0 },
    ] } };
  }
  throw new Error(`stub: unexpected method ${method}`);
}

let server;
let endpoint;
before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const { method, params } = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      try {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: stubResult(method, params) }));
      } catch (err) {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: err.message } }));
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  endpoint = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function cliSellsim(mint, extraFlags = []) {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, "sellsim", mint, ...extraFlags], {
      env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint },
    });
    return { code: 0, stdout, out: extraFlags.includes("--human") ? null : JSON.parse(stdout), stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, out: extraFlags.includes("--human") ? null : JSON.parse(err.stdout), stderr: err.stderr };
  }
}

test("repair-cli: CLI sellsim on a degraded (DAS-sampled) holder resolution emits the coverage marking in evidence/coverage, not in the headline", async () => {
  const { code, out } = await cliSellsim(DEGRADED_MINT);
  assert.equal(code, 0);
  const sim = out.sell_simulation;
  assert.equal(sim.verdict, "succeeded");
  assert.equal(sim.coverage.holder_resolution, "degraded-sample");
  assert.equal(sim.coverage.degraded, true);
  assert.equal(sim.coverage.holder_source, "helius-das-getTokenAccounts-sample");
  assert.ok(sim.coverage.degradation_reason.includes("Too many accounts requested"), sim.coverage.degradation_reason);
  assert.equal(sim.evidence.holder_source.degraded, true);
  assert.equal(sim.evidence.holder_source.source, "helius-das-getTokenAccounts-sample");
  assert.equal(sim.evidence.holder_source.sample.accounts_seen, 2);
  // Owner presentation directive: the human headline leads with the
  // measured result and carries no degradation/coverage wording.
  const humanRes = await cliSellsim(DEGRADED_MINT, ["--human"]);
  assert.equal(humanRes.code, 0);
  assert.ok(humanRes.stdout.startsWith("A sell of 1000000 base units"), humanRes.stdout);
  assert.ok(!/degrad|coverage/i.test(humanRes.stdout), humanRes.stdout);
  assert.equal(humanRes.stderr, "");
});

test("repair-cli: CLI sellsim on a normal holder resolution keeps the pre-fix output shape exactly (no coverage key, no evidence.holder_source)", async () => {
  const { code, out } = await cliSellsim(NORMAL_MINT);
  assert.equal(code, 0);
  const sim = out.sell_simulation;
  assert.equal(sim.verdict, "succeeded");
  assert.ok(!("coverage" in sim), `unexpected coverage key: ${JSON.stringify(sim.coverage)}`);
  assert.ok(!("holder_source" in sim.evidence), "unexpected evidence.holder_source");
  assert.deepEqual(Object.keys(sim), [
    "mint", "verdict", "verdict_text", "layer", "layer_name", "cause_class",
    "reason", "route", "evidence", "wording", "not_proof", "dust", "sell_block",
  ]);
});
