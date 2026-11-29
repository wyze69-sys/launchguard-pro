// Step 10 Part A regression tests (A1, A2, A3):
//   A1: swallowed flags never self-downgrade to --lenient
//   A2: global flags (--human, --cluster, --lenient) may precede command
//   A3: `--` end-of-options separator & missing batch file hard-error even in --lenient

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeResponder, createStubTransport, MINT_CLASSIC, MINT_2022 } from "./step2-stub.js";
import { captureScan, serializeBundle } from "../src/lib/evidence/bundle.js";

const run = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

let server;
let endpoint;
let scratch;
let rpcCalls = 0;

before(async () => {
  const respond = makeResponder();
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      rpcCalls += 1;
      const { method, params } = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      try {
        const result = await respond(method, params);
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
      } catch (err) {
        res.statusCode = 500;
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: err.message } }));
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  endpoint = `http://127.0.0.1:${server.address().port}`;
  scratch = await mkdtemp(join(tmpdir(), "lg-s10-a-"));
});

after(async () => {
  server.close();
  await rm(scratch, { recursive: true, force: true });
});

async function cli(args, { cwd = process.cwd(), stdin = null } = {}) {
  const env = { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint, LAUNCHGUARD_RPC_DEVNET: endpoint };
  if (stdin !== null) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(stdin);
    });
  }
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { env, cwd });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

test("A1: value flag followed by --lenient stays strict error (no self-downgrade, ZERO RPC)", async () => {
  const mintsFile = join(scratch, "a1-mints.txt");
  await writeFile(mintsFile, `${MINT_CLASSIC}\n`);

  const cases = [
    { argv: ["gate", MINT_CLASSIC, "--policy", "--lenient"], flag: "--policy" },
    { argv: ["batch", mintsFile, "--concurrency", "--lenient"], flag: "--concurrency" },
    { argv: ["batch", "--concurrency", "--lenient"], stdin: `${MINT_CLASSIC}\n`, flag: "--concurrency" },
    { argv: ["scan", MINT_CLASSIC, "--deep", "--deep-budget", "--lenient"], flag: "--deep-budget" },
    { argv: ["gate", MINT_CLASSIC, "--cluster", "--lenient"], flag: "--cluster" },
    { argv: ["gate", MINT_CLASSIC, "--preset", "--lenient"], flag: "--preset" },
    { argv: ["gate", MINT_CLASSIC, "--blacklist", "--lenient"], flag: "--blacklist" },
    { argv: ["gate", MINT_CLASSIC, "--sell-gate", "--lenient"], flag: "--sell-gate" },
    { argv: ["sellsim", MINT_CLASSIC, "--amount", "--lenient"], flag: "--amount" },
    { argv: ["--cluster", "--lenient", "gate", MINT_CLASSIC], flag: "--cluster" },
  ];
  for (const c of cases) {
    rpcCalls = 0;
    const res = await cli(c.argv, { stdin: c.stdin ?? null });
    assert.equal(rpcCalls, 0, `${c.argv.join(" ")}: must make 0 RPC calls`);
    assert.equal(res.code, 2, `${c.argv.join(" ")}: expected exit 2, got ${res.code} (${res.stdout})`);
    assert.equal(res.stderr.trim(), "", `${c.argv.join(" ")}: strict failure must not emit lenient warning`);
    const err = JSON.parse(res.stdout).error;
    assert.ok(err && err.message.includes(c.flag), `${c.argv.join(" ")}: error should name ${c.flag}`);
  }
});

test("A1: --lenient BEFORE missing value flag genuinely downgrades to warning stating consequence", async () => {
  const rPolicy = await cli(["gate", MINT_CLASSIC, "--lenient", "--policy"]);
  assert.equal(rPolicy.code, 0, rPolicy.stdout);
  assert.match(rPolicy.stderr, /WARNING:.*--policy/);
  assert.match(rPolicy.stderr, /no policy file.*balanced preset/i);
  assert.equal(JSON.parse(rPolicy.stdout).policy.name, "balanced");

  const rCluster = await cli(["gate", MINT_CLASSIC, "--lenient", "--cluster"]);
  assert.equal(rCluster.code, 0, rCluster.stdout);
  assert.match(rCluster.stderr, /WARNING:.*--cluster/);
});

test("A2: global flags (--human, --cluster, --lenient) before the command word work; unknown first token fails", async () => {
  const h = await cli(["--human", "gate", MINT_CLASSIC]);
  assert.equal(h.code, 0, h.stderr);
  assert.match(h.stdout, /^ALLOW — /);
  assert.match(h.stdout, /Mint:\s+/);
  assert.equal(h.stderr, "");

  const c = await cli(["--cluster", "mainnet-beta", "gate", MINT_CLASSIC]);
  assert.equal(c.code, 0, c.stdout);
  assert.equal(JSON.parse(c.stdout).cluster, "mainnet-beta");

  const l = await cli(["--lenient", "gate", MINT_CLASSIC, "--bogus"]);
  assert.equal(l.code, 0, l.stdout);
  assert.match(l.stderr, /WARNING:.*--bogus/);
  assert.equal(JSON.parse(l.stdout).command, "gate");

  const u1 = await cli(["frobnicate"]);
  assert.equal(u1.code, 2);
  assert.match(JSON.parse(u1.stdout).error.message, /frobnicate/);

  const u2 = await cli(["--human", "frobnicate"]);
  assert.equal(u2.code, 2);
  assert.equal(u2.stdout, "");
  assert.match(u2.stderr, /ERROR — Usage error:.*frobnicate/);
});

test("A3: -- separator supports dash-prefixed positionals across commands; missing/dropped batch file is hard exit 2 even under --lenient", async () => {
  const dir = await mkdtemp(join(scratch, "dash-"));
  await writeFile(join(dir, "--mints.txt"), `${MINT_CLASSIC}\n`);

  const bDash = await cli(["batch", "--", "--mints.txt"], { cwd: dir, stdin: `${MINT_2022}\n` });
  assert.equal(bDash.code, 0, bDash.stdout);
  assert.equal(JSON.parse(bDash.stdout.trim()).mint, MINT_CLASSIC, "must read --mints.txt rather than stdin");

  const { bundle } = await captureScan({ mint: MINT_CLASSIC, transport: createStubTransport(makeResponder()), tier: "gate" });
  await writeFile(join(dir, "--bundle.json"), serializeBundle(bundle));
  const vDash = await cli(["verify-bundle", "--", "--bundle.json"], { cwd: dir });
  assert.equal(vDash.code, 0, vDash.stdout);
  assert.equal(JSON.parse(vDash.stdout).ok, true);

  for (const args of [
    ["batch", "does-not-exist.txt"],
    ["batch", "does-not-exist.txt", "--lenient"],
    ["batch", "--", "--missing-dash.txt"],
    ["batch", "--lenient", "--", "--missing-dash.txt"],
  ]) {
    rpcCalls = 0;
    const r = await cli(args, { cwd: dir, stdin: `${MINT_CLASSIC}\n` });
    assert.equal(rpcCalls, 0, `${args.join(" ")}: must not fall back to scanning stdin`);
    assert.equal(r.code, 2, `${args.join(" ")}: expected exit 2, got ${r.code}: ${r.stdout}`);
    const errMsg = JSON.parse(r.stdout).error.message;
    assert.ok(errMsg.includes("exist") || errMsg.includes("missing-dash"), `error must name missing file: ${errMsg}`);
  }

  rpcCalls = 0;
  const dropped = await cli(["batch", "--mints.txt", "--lenient"], { cwd: dir, stdin: `${MINT_2022}\n` });
  assert.equal(rpcCalls, 0, "dropped --mints.txt under --lenient must not silently scan stdin");
  assert.equal(dropped.code, 2, `expected exit 2, got ${dropped.code}: ${dropped.stdout}`);
  assert.ok(JSON.parse(dropped.stdout).error.message.includes("--mints.txt"));
});
