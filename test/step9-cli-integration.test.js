// Steps 7–9 integration — CLI wiring tests (offline, stub RPC server).
//
// The real CLI runs as a subprocess against the step-2 stub JSON-RPC
// server (scan/batch/watch) or with NO endpoint at all
// (verify-bundle/timeline are fully offline). Pins: the new commands
// exist, stdout stays JSON-only, exits match each library's mapping,
// and pre-existing commands are untouched.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { makeResponder, createStubTransport, MINT_CLASSIC } from "./step2-stub.js";
import { captureScan, serializeBundle } from "../src/lib/evidence/bundle.js";

const run = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const respond = makeResponder();
let server;
let endpoint;
let scratch;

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
  scratch = await mkdtemp(join(tmpdir(), "lg-cli-int-"));
});
after(() => server.close());

async function cli(args, { withEndpoint = true, input } = {}) {
  const env = { ...process.env };
  if (withEndpoint) env.LAUNCHGUARD_RPC_MAINNET = endpoint;
  else delete env.LAUNCHGUARD_RPC_MAINNET;
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { env, input });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

test("CLI unknown command: exit 2 and the usage text lists the new commands", async () => {
  const { code, stdout } = await cli(["frobnicate"]);
  assert.equal(code, 2);
  const out = JSON.parse(stdout);
  assert.equal(out.error.kind, "rpc_unreachable");
  for (const name of ["scan", "verify-bundle", "batch", "watch", "timeline", "gate", "doctor", "sellsim"]) {
    assert.ok(out.error.message.includes(name), `usage should list ${name}`);
  }
});

test("CLI scan --deep: exit 0, header + proAssessment section with section-level kind/version", async () => {
  const { code, stdout } = await cli(["scan", MINT_CLASSIC, "--deep"]);
  assert.equal(code, 0, stdout);
  const out = JSON.parse(stdout);
  assert.equal(out.schema_version, "1");
  assert.equal(out.command, "scan");
  assert.equal(out.mint, MINT_CLASSIC);
  assert.equal(typeof out.score, "number");
  assert.ok(out.digest, "report digest present");
  assert.equal(out.report.digest, out.digest);
  assert.equal(out.proAssessment.kind, "pro-assessment");
  assert.equal(out.proAssessment.version, 1);
  const signals = out.proAssessment.contributions.map((c) => c.signal);
  for (const s of ["funding-linked-cluster-share", "deployer-history", "first-slot-buyer-concentration"]) {
    assert.ok(signals.includes(s), `proAssessment should carry ${s}`);
  }
  assert.ok(out.deep && typeof out.deep === "object", "deep sections present (possibly degraded on the stub)");
});

test("CLI scan --bundle + verify-bundle: bundle written, verified offline with no RPC env", async () => {
  const bundlePath = join(scratch, "scan-bundle.json");
  const scanned = await cli(["scan", MINT_CLASSIC, "--bundle", bundlePath]);
  assert.equal(scanned.code, 0, scanned.stdout);
  const out = JSON.parse(scanned.stdout);
  assert.equal(out.bundle.path, bundlePath);
  assert.ok(out.bundle.pair_count > 0);
  await access(bundlePath);

  const verified = await cli(["verify-bundle", bundlePath], { withEndpoint: false });
  assert.equal(verified.code, 0, verified.stdout);
  const verdict = JSON.parse(verified.stdout);
  assert.equal(verdict.command, "verify-bundle");
  assert.equal(verdict.ok, true);
  assert.equal(verdict.digestMatch, true);
});

test("CLI verify-bundle: tampered bundle -> exit 1; missing file -> exit 2; invalid JSON -> exit 2", async () => {
  const { bundle } = await captureScan({ mint: MINT_CLASSIC, transport: createStubTransport(makeResponder()), tier: "deep" });
  const goodPath = join(scratch, "good.json");
  await writeFile(goodPath, serializeBundle(bundle));
  const tampered = JSON.parse(serializeBundle(bundle));
  tampered.digest = "0".repeat(64);
  const badPath = join(scratch, "tampered.json");
  await writeFile(badPath, JSON.stringify(tampered));

  const t = await cli(["verify-bundle", badPath], { withEndpoint: false });
  assert.equal(t.code, 1, t.stdout);
  assert.equal(JSON.parse(t.stdout).ok, false);

  const missing = await cli(["verify-bundle", join(scratch, "nope.json")], { withEndpoint: false });
  assert.equal(missing.code, 2);
  assert.ok(JSON.parse(missing.stdout).error);

  const invalidPath = join(scratch, "invalid.json");
  await writeFile(invalidPath, "{not json");
  const invalid = await cli(["verify-bundle", invalidPath], { withEndpoint: false });
  assert.equal(invalid.code, 2);
});

test("CLI batch: NDJSON rows in input order, exit 0; stdin form works", async () => {
  const listPath = join(scratch, "mints.txt");
  await writeFile(listPath, `${MINT_CLASSIC}\n${MINT_CLASSIC}\n`);
  const { code, stdout } = await cli(["batch", listPath]);
  assert.equal(code, 0, stdout);
  const lines = stdout.trim().split("\n");
  assert.equal(lines.length, 2);
  for (const line of lines) {
    const row = JSON.parse(line);
    assert.equal(row.command, "gate");
    assert.equal(row.mint, MINT_CLASSIC);
  }
  // stdin form, driven by an explicit spawn that writes + ends stdin
  // (execFile's `input` option does not end the child's stdin in this
  // environment, which would hang any stdin-reading command).
  const viaStdin = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, "batch", "-"], {
      env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout }));
    child.stdin.end(`${MINT_CLASSIC}\n`);
  });
  assert.equal(viaStdin.code, 0, viaStdin.stdout);
  assert.equal(viaStdin.stdout.trim().split("\n").length, 1);
});

test("CLI watch twice + timeline: state accumulates, timeline renders both observations", async () => {
  const listPath = join(scratch, "watch-mints.txt");
  await writeFile(listPath, `${MINT_CLASSIC}\n`);
  const statePath = join(scratch, "watch-state.json");
  const first = await cli(["watch", listPath, "--state", statePath]);
  assert.equal(first.code, 0, first.stdout);
  const second = await cli(["watch", listPath, "--state", statePath]);
  assert.equal(second.code, 0, second.stdout);
  const w = JSON.parse(second.stdout);
  assert.equal(w.command, "watch");
  // Second run over the stub: no confirmed alerts (hysteresis) — the
  // per-mint status is "unchanged" or "pending" depending on whether
  // the stub's volatile fields produced a first-sight candidate.
  assert.ok(["unchanged", "pending"].includes(w.results[0].status), w.results[0].status);
  assert.deepEqual(w.alerts, []);

  const htmlPath = join(scratch, "timeline.html");
  const tl = await cli(["timeline", MINT_CLASSIC, "--state", statePath, "--out", htmlPath], { withEndpoint: false });
  assert.equal(tl.code, 0, tl.stdout);
  const out = JSON.parse(tl.stdout);
  assert.equal(out.command, "timeline");
  assert.equal(out.timeline.observation_count, 2);
  assert.equal(out.html_file, htmlPath);
  const html = await readFile(htmlPath, "utf8");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  const digests = state.mints[MINT_CLASSIC].history.map((h) => h.digest);
  assert.equal(digests.length, 2);
  for (const d of digests) assert.ok(html.includes(d), `html should contain digest ${d}`);
});

test("CLI timeline: mint absent from state -> exit 2 typed error", async () => {
  const statePath = join(scratch, "empty-state.json");
  await writeFile(statePath, JSON.stringify({ schema_version: "1", version: 1, updated_at: null, fact_cache: null, mints: {} }));
  const { code, stdout } = await cli(["timeline", MINT_CLASSIC, "--state", statePath], { withEndpoint: false });
  assert.equal(code, 2);
  assert.equal(JSON.parse(stdout).error.kind, "mint_not_found");
});

test("CLI watch --test-alert: posts the synthetic alert to a local stub webhook", async () => {
  const received = [];
  const stub = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => { received.push(JSON.parse(body)); res.end("ok"); });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${stub.address().port}/hook`;
    const { code, stdout } = await cli(["watch", "--test-alert", "--webhook", url]);
    assert.equal(code, 0, stdout);
    const out = JSON.parse(stdout);
    assert.equal(out.deliveries.webhook.ok, true);
    assert.equal(received.length, 1);
    assert.equal(received[0].alerts[0].trigger, "test");
  } finally {
    stub.close();
  }
});
