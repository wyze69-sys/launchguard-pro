// Step 3 (gate tier) — CLI contract tests, offline: the real CLI runs
// as a subprocess against a local stub JSON-RPC HTTP server fed by the
// step-2 fixture responder. Asserts the §10.3 contract end to end:
// stdout is JSON only, header fields present, exit codes 0/1/2.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { makeResponder, MINT_CLASSIC, MINT_2022 } from "./step2-stub.js";

const run = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const respond = makeResponder();
let server;
let endpoint;

before(async () => {
  server = createServer((req, res) => {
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
  endpoint = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function cli(args) {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], {
      env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

test("CLI gate: clean stub mint -> exit 0, stdout parses as one JSON report with the v1 header", async () => {
  const { code, stdout } = await cli(["gate", MINT_CLASSIC]);
  assert.equal(code, 0);
  const out = JSON.parse(stdout); // throws if any human prose leaked onto stdout
  assert.equal(out.schema_version, "1");
  assert.equal(out.command, "gate");
  assert.equal(out.mint, MINT_CLASSIC);
  assert.equal(out.slot, 777);
  assert.ok(out.data_as_of && typeof out.elapsed_ms === "number");
  assert.equal(out.verdict.decision, "allow");
  assert.equal(out.policy.name, "balanced"); // zero-config default preset
  assert.equal(out.endpoint.kind, "local");
});

test("CLI gate: gated stub mint (mint authority active) -> exit 1, verdict block with gate reason", async () => {
  const { code, stdout } = await cli(["gate", MINT_2022]);
  assert.equal(code, 1);
  const out = JSON.parse(stdout);
  assert.equal(out.verdict.decision, "block");
  assert.equal(out.gate, "BLOCK");
  assert.ok(out.gates_fired.includes("mintAuthorityActive"));
  assert.ok(out.verdict.reasons.some((r) => r.type === "gate" && r.key === "mintAuthorityActive"));
  assert.ok(out.verdict.headline.startsWith("BLOCK"));
});

test("CLI gate --human: human report on stdout, stderr empty", async () => {
  const { code, stdout, stderr } = await cli(["gate", MINT_2022, "--human"]);
  assert.equal(code, 1);
  assert.throws(() => JSON.parse(stdout));
  assert.ok(stdout.startsWith("BLOCK"), stdout);
  assert.ok(stdout.includes("mintAuthorityActive"), stdout);
  assert.equal(stderr, "");
});

test("CLI gate: unknown mint -> exit 2 with mint_not_found error object", async () => {
  const { code, stdout } = await cli(["gate", "BmL7LeFa9hmvW8i54e2QCKNdfHPPBZAKm6RTQY68Coo3"]);
  assert.equal(code, 2);
  const out = JSON.parse(stdout);
  assert.equal(out.error.kind, "mint_not_found");
  assert.equal(out.schema_version, "1");
});

test("CLI gate --full on a local endpoint -> exit 2 budget_exhausted (gate tier never runs deep modes)", async () => {
  const { code, stdout } = await cli(["gate", MINT_CLASSIC, "--full"]);
  assert.equal(code, 2);
  assert.equal(JSON.parse(stdout).error.kind, "budget_exhausted");
});

test("CLI gate: blacklist file blocks a clean mint under the degen preset", async () => {
  const { writeFile, mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "lg-step3-"));
  const bl = join(dir, "blacklist.txt");
  await writeFile(bl, `# mine\n${MINT_CLASSIC}\n`);
  const { code, stdout } = await cli(["gate", MINT_CLASSIC, "--preset", "degen", "--blacklist", bl]);
  assert.equal(code, 1);
  const out = JSON.parse(stdout);
  assert.equal(out.verdict.decision, "block");
  assert.equal(out.verdict.reasons[0].type, "blacklist");
  assert.equal(out.blacklist.listed, true);
});

test("CLI doctor: stub endpoint reachable -> exit 0, JSON doctor object", async () => {
  // The step-2 responder does not implement getSlot; doctor must still
  // emit a typed JSON object (reachable=false path) rather than crash.
  const { code, stdout } = await cli(["doctor"]);
  const out = JSON.parse(stdout);
  assert.equal(out.command, "doctor");
  assert.equal(out.schema_version, "1");
  assert.ok(out.tiers.gate.calls_per_run >= 1);
  assert.ok(code === 0 || code === 2);
});
