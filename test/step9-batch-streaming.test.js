// Step 9 repair D1 — CLI batch streaming regression (append-only file,
// added by the D1 repair pass; no pre-existing test file edited).
//
// Defect D1 (validation/verification-step9.md): src/cli.js awaited
// runBatch(...) WITHOUT passing onRow, then wrote every row only after
// the run completed — CLI batch output was fully buffered, so a killed
// CLI batch over 12 mints emitted 0 NDJSON rows even though the library
// (with onRow) streamed rows before the same kill. §10.3 requires batch
// NDJSON to be streamable; §1(e) requires a killed run to keep finished
// rows.
//
// These tests run the real CLI as a subprocess against the step-2 stub
// JSON-RPC server with an artificial per-call delay, so a multi-mint
// batch takes seconds and row arrival times are observable:
//   1. rows arrive incrementally — the first NDJSON row is readable
//      well before the process exits on a multi-mint run;
//   2. a SIGTERM mid-run leaves >= 1 complete NDJSON line on stdout.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { makeResponder, MINT_CLASSIC, MINT_2022 } from "./step2-stub.js";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const respond = makeResponder();
const CALL_DELAY_MS = 350;
let server;
let endpoint;
let scratch;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      const { method, params } = JSON.parse(body);
      await sleep(CALL_DELAY_MS); // slow endpoint: scans take seconds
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
  scratch = await mkdtemp(join(tmpdir(), "lg-batch-stream-"));
});
after(() => server.close());

// Spawn the CLI batch and record each complete stdout line with its
// arrival time (ms since spawn). Resolves on process exit.
function spawnBatch(mints, { concurrency = 1 } = {}) {
  const startedAt = Date.now();
  const lines = []; // { at, text }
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
      if (line.trim()) lines.push({ at: Date.now() - startedAt, text: line });
    }
  });
  let stderrAll = "";
  child.stderr.on("data", (d) => { stderrAll += d; });
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal, exitAt: Date.now() - startedAt }));
  });
  child.stdin.end(mints.join("\n") + "\n");
  return { child, lines, done, stdout: () => stdoutAll, stderr: () => stderrAll };
}

async function waitForLines(lines, n, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (lines.length < n) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${n} streamed lines (got ${lines.length})`);
    await sleep(25);
  }
}

test("CLI batch streams: first NDJSON row is readable before process exit on a multi-mint run", { timeout: 90000 }, async () => {
  const mints = [MINT_CLASSIC, MINT_2022, MINT_CLASSIC, MINT_2022];
  const run = spawnBatch(mints, { concurrency: 1 });
  const { code, exitAt } = await run.done;
  assert.equal(code, 0, run.stderr());
  assert.equal(run.lines.length, mints.length, `expected ${mints.length} streamed rows, got ${run.lines.length}: ${run.stdout()}`);
  for (const [i, { text }] of run.lines.entries()) {
    const row = JSON.parse(text); // every emitted line is one complete report object
    assert.equal(row.command, "gate");
    assert.equal(row.mint, mints[i]); // concurrency 1: completion order == input order
  }
  // Streaming, not buffering: the first row must arrive while later
  // mints are still scanning — at least one slow scan (several delayed
  // RPC waves) before the process exits. A buffered CLI would deliver
  // every row at exitAt.
  const firstAt = run.lines[0].at;
  assert.ok(firstAt < exitAt, `first row at ${firstAt}ms must precede exit at ${exitAt}ms`);
  assert.ok(
    exitAt - firstAt >= 1000,
    `first row should arrive >=1000ms before exit on a slow endpoint (first ${firstAt}ms, exit ${exitAt}ms) — output looks buffered`,
  );
});

test("CLI batch streaming: SIGTERM mid-run leaves >= 1 complete NDJSON line on stdout", { timeout: 90000 }, async () => {
  const mints = [MINT_CLASSIC, MINT_2022, MINT_CLASSIC, MINT_2022, MINT_CLASSIC, MINT_2022];
  const run = spawnBatch(mints, { concurrency: 1 });
  // Wait until at least one row has actually streamed out, then kill
  // the run while later mints are still scanning.
  await waitForLines(run.lines, 1);
  run.child.kill("SIGTERM");
  const { signal } = await run.done;
  assert.equal(signal, "SIGTERM");
  const complete = run.stdout().split("\n").filter((l) => l.trim());
  assert.ok(complete.length >= 1, `a killed run must keep finished rows, got ${complete.length}`);
  for (const line of complete) {
    const row = JSON.parse(line); // complete lines only — no partial JSON
    assert.equal(row.command, "gate");
    assert.ok(mints.includes(row.mint), `row mint ${row.mint} should be one of the inputs`);
  }
});
