// Step 9 repair L9 (Lane 9 deep-verify defects L9-D1/D2/D3) —
// append-only regression file; no pre-existing test file edited.
//
// L9-D1: the CLI wired batch stdout to the completion-order `onRow`
// callback, so NDJSON arrived in completion order, violating the
// documented "rows to stdout in input order" promise. The CLI now
// streams through the library's ordered-prefix callback: stdout is
// input-ordered AND streamed (a completed in-order prefix is out
// before later mints finish; a slow early mint delays later rows —
// inherent to ordered streaming).
// L9-D2: watch had no public-RPC refusal; it now refuses up front
// (exit 2, public_rpc_refused, zero scan calls), like batch.
// L9-D3: per-mint watch-state corruption escaped loadState and died
// as an uncaught TypeError mis-rendered as command:"gate" /
// rpc_unreachable / exit 2; per-mint entries are now validated at
// load and classify as run_error, exit 1, state file byte-preserved.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { makeResponder, createStubTransport, MINT_CLASSIC, MINT_2022 } from "./step2-stub.js";
import { runWatch, loadState, emptyState } from "../src/lib/ops/watch.js";

const run = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const INVALID = "abc"; // local address error: completes instantly, 0 RPC calls
const PUBLIC = "https://api.mainnet-beta.solana.com";
const LOCAL = "http://127.0.0.1:18777";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// L9-D1 — CLI batch: ordered stdout under out-of-order completion
// ---------------------------------------------------------------------------

// Stub RPC server with a per-mint delay: requests naming MINT_CLASSIC
// (the SLOW mint) are held 700 ms; everything else 40 ms. With
// concurrency 3 the completion order is therefore the REVERSE of the
// input order used below — the schedule that broke the old CLI.
const respond = makeResponder();
let server;
let endpoint;
let scratch;

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      await sleep(body.includes(MINT_CLASSIC) ? 700 : 40);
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
  scratch = await mkdtemp(join(tmpdir(), "lg-repair-l9-"));
});
after(() => server.close());

function spawnBatch(mints, { concurrency = 3 } = {}) {
  const lines = [];
  let buffer = "";
  let stdoutAll = "";
  const child = spawn(
    process.execPath,
    [CLI, "batch", "-", "--concurrency", String(concurrency), "--cache-ttl", "0"],
    { env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint }, stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stdout.on("data", (d) => {
    const text = d.toString("utf8");
    stdoutAll += text;
    buffer += text;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.trim()) lines.push(line);
    }
  });
  let stderrAll = "";
  child.stderr.on("data", (d) => { stderrAll += d; });
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  child.stdin.end(mints.join("\n") + "\n");
  return { child, lines, done, stdout: () => stdoutAll, stderr: () => stderrAll };
}

async function waitForLines(lines, n, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (lines.length < n) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${n} lines (got ${lines.length})`);
    await sleep(25);
  }
}

test("L9-D1: CLI batch stdout is in INPUT order even when completion order is reversed", { timeout: 120000 }, async () => {
  const mints = [MINT_CLASSIC, MINT_2022, INVALID]; // slow, fast, instant-error
  const runBatchCli = spawnBatch(mints, { concurrency: 3 });
  const { code } = await runBatchCli.done;
  assert.equal(code, 0, runBatchCli.stderr());
  assert.equal(runBatchCli.lines.length, 3, runBatchCli.stdout());
  const rows = runBatchCli.lines.map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => r.mint), mints, "stdout rows must follow input order, not completion order");
  assert.ok(rows[2].error, "the instant local-error row is still a typed error row, in its input position");
});

test("L9-D1: ordered prefix streams before a slow mint finishes, and a mid-run kill keeps exactly that prefix", { timeout: 120000 }, async () => {
  // Input: fast mint first, then the slow mint, then the instant-error
  // mint. The error mint completes first of all, the fast mint second,
  // the slow mint last — but the only row that may be on stdout while
  // the slow mint is still scanning is the fast mint (the completed
  // in-order prefix); the error row is held behind the slow mint.
  const mints = [MINT_2022, MINT_CLASSIC, INVALID];
  const runBatchCli = spawnBatch(mints, { concurrency: 3 });
  await waitForLines(runBatchCli.lines, 1);
  const first = JSON.parse(runBatchCli.lines[0]);
  assert.equal(first.mint, MINT_2022, "first streamed row must be the first INPUT mint (ordered prefix), not the first to complete");
  runBatchCli.child.kill("SIGTERM");
  const { signal } = await runBatchCli.done;
  assert.equal(signal, "SIGTERM");
  const complete = runBatchCli.stdout().split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  assert.deepEqual(complete.map((r) => r.mint), [MINT_2022], "a killed run keeps exactly the completed in-order prefix, in order, no partial lines");
});

// ---------------------------------------------------------------------------
// L9-D2 — watch public-RPC refusal
// ---------------------------------------------------------------------------

const watchOpts = (transport, extra = {}) => ({
  transport,
  endpoint: LOCAL,
  saveState: false,
  sleep: async () => {},
  random: () => 0,
  ...extra,
});

test("L9-D2: watch refuses a public RPC endpoint up front — exit 2, public_rpc_refused, ZERO scan calls", async () => {
  const transport = createStubTransport(makeResponder());
  const res = await runWatch([MINT_CLASSIC], watchOpts(transport, { endpoint: PUBLIC, state: emptyState() }));
  assert.equal(res.exitCode, 2);
  assert.equal(res.error.kind, "public_rpc_refused");
  assert.match(res.error.fix, /keyed/i);
  assert.equal(res.callsUsed, 0);
  assert.equal(transport.calls.length, 0, "refusal must happen before any scan call");
});

test("L9-D2: CLI watch on a public endpoint exits 2 with public_rpc_refused and does not touch the state file", { timeout: 90000 }, async () => {
  const listPath = join(scratch, "watch-mints.txt");
  await writeFile(listPath, `${MINT_CLASSIC}\n`);
  const statePath = join(scratch, "watch-public-state.json");
  const stateText = JSON.stringify(emptyState(), null, 2) + "\n";
  await writeFile(statePath, stateText);
  let code;
  let stdout;
  try {
    ({ stdout } = await run(process.execPath, [CLI, "watch", listPath, "--state", statePath], {
      env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: PUBLIC },
      timeout: 60000,
    }));
    code = 0;
  } catch (err) {
    code = err.code;
    stdout = err.stdout;
  }
  assert.equal(code, 2, stdout);
  const out = JSON.parse(stdout);
  assert.equal(out.command, "watch");
  assert.equal(out.error.kind, "public_rpc_refused");
  assert.equal(out.calls_used, 0);
  assert.equal(await readFile(statePath, "utf8"), stateText, "a refused run must not create or modify state");
});

test("L9-D2: watch on a custom/local endpoint still works (refusal is classification-specific)", async () => {
  const transport = createStubTransport(makeResponder());
  const state = emptyState();
  const res = await runWatch([MINT_CLASSIC], watchOpts(transport, { state }));
  assert.equal(res.exitCode, 0, res.headline);
  assert.equal(res.results[0].status, "baseline");
  assert.ok(transport.calls.length > 0, "a local endpoint run must actually scan");
});

// ---------------------------------------------------------------------------
// L9-D3 — per-mint state corruption battery
// ---------------------------------------------------------------------------

function stateWithEntry(entry) {
  return { schema_version: "1", version: 1, updated_at: null, fact_cache: null, mints: { [MINT_CLASSIC]: entry } };
}
const GOOD_ENTRY = { history: [], pending: {}, alerted_signatures: [], pools: [] };
const REPORT_MIN = {
  kind: "report", timestamp: "2026-11-28T00:00:00.000Z", slot: 1, score: 6, band: "LOWER OBSERVED RISK",
  gate: null, gatesFired: [], flagKeys: [], flags: [], facts: {}, lpSummary: { status: "not-detected" },
  sellVerdict: { status: "not-checked", verdict: null }, confidence: { level: "high", reasons: [] },
  verdict: null, digest: "d", callsUsed: 3, scanPath: "full", report: {},
};

const CORRUPTIONS = {
  "history is a string": stateWithEntry({ ...GOOD_ENTRY, history: "corrupted-not-an-array" }),
  "entry is a bare number": stateWithEntry(42),
  "entry is null": stateWithEntry(null),
  "history entry is a number": stateWithEntry({ ...GOOD_ENTRY, history: [42] }),
  "history entry is null": stateWithEntry({ ...GOOD_ENTRY, history: [null] }),
  "history entry kind is bogus": stateWithEntry({ ...GOOD_ENTRY, history: [{ ...REPORT_MIN, kind: "bogus" }] }),
  "report entry missing consumed fields": stateWithEntry({ ...GOOD_ENTRY, history: [{ kind: "report" }] }),
  "report entry flagKeys is a string": stateWithEntry({ ...GOOD_ENTRY, history: [{ ...REPORT_MIN, flagKeys: "band" }] }),
  "report entry flags entry malformed": stateWithEntry({ ...GOOD_ENTRY, history: [{ ...REPORT_MIN, flags: [{ key: 7 }] }] }),
  "error entry error is a string": stateWithEntry({ ...GOOD_ENTRY, history: [{ kind: "error", timestamp: "2026-11-28T00:00:00.000Z", callsUsed: 1, error: "boom" }] }),
  "pending is an array": stateWithEntry({ ...GOOD_ENTRY, pending: [] }),
  "alerted_signatures is a string": stateWithEntry({ ...GOOD_ENTRY, alerted_signatures: "sig" }),
  "pools entry is a number": stateWithEntry({ ...GOOD_ENTRY, pools: [42] }),
};

for (const [name, corrupt] of Object.entries(CORRUPTIONS)) {
  test(`L9-D3: per-mint corruption (${name}) -> run_error exit 1, zero scans, state file byte-preserved`, async () => {
    const statePath = join(scratch, `corrupt-${Object.keys(CORRUPTIONS).indexOf(name)}.json`);
    const text = JSON.stringify(corrupt, null, 2) + "\n";
    await writeFile(statePath, text);
    const transport = createStubTransport(makeResponder());
    const res = await runWatch([MINT_CLASSIC], watchOpts(transport, { statePath, state: undefined, saveState: true }));
    assert.equal(res.exitCode, 1, `expected run_error exit 1, got ${res.exitCode}: ${res.headline}`);
    assert.equal(res.error.kind, "run_error");
    assert.equal(transport.calls.length, 0, "a malformed state must fail at load, before any scan");
    assert.equal(await readFile(statePath, "utf8"), text, "no history may be silently discarded or overwritten");
    await assert.rejects(() => loadState(statePath), /not a version-1 LaunchGuard Pro state file/);
  });
}

test("L9-D3: CLI watch on a per-mint-corrupt state exits 1 as command watch (not gate/rpc_unreachable/2)", { timeout: 90000 }, async () => {
  const listPath = join(scratch, "watch-mints.txt");
  await writeFile(listPath, `${MINT_CLASSIC}\n`);
  const statePath = join(scratch, "watch-corrupt-cli.json");
  const text = JSON.stringify(stateWithEntry({ ...GOOD_ENTRY, history: "corrupted-not-an-array" }), null, 2) + "\n";
  await writeFile(statePath, text);
  let code;
  let stdout;
  try {
    ({ stdout } = await run(process.execPath, [CLI, "watch", listPath, "--state", statePath], {
      env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint },
      timeout: 60000,
    }));
    code = 0;
  } catch (err) {
    code = err.code;
    stdout = err.stdout;
  }
  assert.equal(code, 1, stdout);
  const out = JSON.parse(stdout);
  assert.equal(out.command, "watch");
  assert.equal(out.error.kind, "run_error");
  assert.equal(await readFile(statePath, "utf8"), text, "state file byte-preserved");
});

test("L9-D3 controls: truncated and wrong-version states keep their existing classified handling", async () => {
  for (const [name, text] of [
    ["truncated", JSON.stringify(stateWithEntry(GOOD_ENTRY)).slice(0, 40)],
    ["wrong-version", JSON.stringify({ ...stateWithEntry(GOOD_ENTRY), version: 99 })],
  ]) {
    const statePath = join(scratch, `control-${name}.json`);
    await writeFile(statePath, text);
    const transport = createStubTransport(makeResponder());
    const res = await runWatch([MINT_CLASSIC], watchOpts(transport, { statePath, state: undefined, saveState: true }));
    assert.equal(res.exitCode, 1, name);
    assert.equal(res.error.kind, "run_error", name);
    assert.equal(await readFile(statePath, "utf8"), text, `${name}: file byte-preserved`);
  }
});

test("L9-D3 control: a valid state file with a real history still loads and runs (validation does not over-reach)", async () => {
  const statePath = join(scratch, "valid-state.json");
  const transport = createStubTransport(makeResponder());
  const res1 = await runWatch([MINT_CLASSIC], watchOpts(transport, { statePath, state: undefined, saveState: true }));
  assert.equal(res1.exitCode, 0, res1.headline);
  const loaded = await loadState(statePath);
  assert.equal(loaded.mints[MINT_CLASSIC].history.length, 1);
  assert.equal(loaded.mints[MINT_CLASSIC].history[0].kind, "report");
  const res2 = await runWatch([MINT_CLASSIC], watchOpts(transport, { statePath, state: undefined, saveState: true }));
  assert.equal(res2.exitCode, 0, res2.headline);
  const onDisk = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(onDisk.mints[MINT_CLASSIC].history.length, 2);
});
