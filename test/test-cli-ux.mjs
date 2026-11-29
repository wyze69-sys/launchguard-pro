import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveOutputMode,
  isColorEnabled,
  GLOBAL_HELP,
  COMMAND_HELP,
  formatCommandHelp,
  renderHumanResult,
  formatBatchRowHuman,
  formatBatchSummaryHuman,
  renderHumanError,
  createSpinner,
} from "../src/lib/ops/cli-ui.js";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, "..", "src", "cli.js");

async function runCli(args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

test("help: --help, -h, and help exit 0 and list all 8 commands", async () => {
  for (const args of [["--help"], ["-h"], ["help"]]) {
    const res = await runCli(args);
    assert.equal(res.code, 0, `${args.join(" ")} should exit 0`);
    assert.equal(res.stderr, "");
    assert.equal(res.stdout, GLOBAL_HELP + "\n");
    for (const cmd of ["gate", "scan", "sellsim", "batch", "watch", "timeline", "verify-bundle", "doctor"]) {
      assert.ok(res.stdout.includes(cmd), `global help must list ${cmd}`);
    }
  }
});

test("help: per-command help for gate exits 0 without network", async () => {
  for (const args of [["gate", "--help"], ["gate", "-h"], ["help", "gate"]]) {
    const res = await runCli(args, { LAUNCHGUARD_RPC_MAINNET: "" });
    assert.equal(res.code, 0, `${args.join(" ")} should exit 0`);
    assert.equal(res.stderr, "");
    assert.equal(res.stdout, formatCommandHelp("gate") + "\n");
    assert.ok(res.stdout.includes("--policy"), "gate help must document --policy");
    assert.ok(res.stdout.includes("--preset"), "gate help must document --preset");
  }
  assert.equal(Object.keys(COMMAND_HELP).length, 8);
});

test("help bogus exits 2 with Unknown command on stderr", async () => {
  const res = await runCli(["help", "bogus"]);
  assert.equal(res.code, 2);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, /^Unknown command: bogus\r?\n/);
  assert.ok(res.stderr.includes("Usage: launchguard-pro <command>"));
});

test("--version prints launchguard-pro 0.1.0 and exits 0 in both modes", async () => {
  for (const args of [["--version"], ["--version", "--human"], ["--version", "--json"]]) {
    const res = await runCli(args);
    assert.equal(res.code, 0);
    assert.equal(res.stderr, "");
    assert.equal(res.stdout.trim(), "launchguard-pro 0.1.0");
  }
});

test("bare invocation: HUMAN mode prints global help (exit 0); JSON mode emits contract error (exit 2)", async () => {
  const humanRes = await runCli(["--human"]);
  assert.equal(humanRes.code, 0);
  assert.equal(humanRes.stderr, "");
  assert.equal(humanRes.stdout, GLOBAL_HELP + "\n");

  const jsonRes = await runCli([]);
  assert.equal(jsonRes.code, 2);
  assert.equal(jsonRes.stderr, "");
  const errObj = JSON.parse(jsonRes.stdout);
  assert.equal(errObj.error.kind, "rpc_unreachable");
});

test("resolveOutputMode: flag beats env beats TTY-default, last flag wins", () => {
  assert.equal(resolveOutputMode(["gate", "m", "--human"], { env: { LAUNCHGUARD_JSON: "1" }, isStdoutTTY: false }), "human");
  assert.equal(resolveOutputMode(["gate", "m", "--human", "--json"], { env: { LAUNCHGUARD_HUMAN: "1" }, isStdoutTTY: true }), "json");
  assert.equal(resolveOutputMode(["gate", "m", "--json", "--human"], { env: {}, isStdoutTTY: false }), "human");
  assert.equal(resolveOutputMode(["gate", "m"], { env: { LAUNCHGUARD_JSON: "1", LAUNCHGUARD_HUMAN: "1" }, isStdoutTTY: true }), "json");
  assert.equal(resolveOutputMode(["gate", "m"], { env: { LAUNCHGUARD_HUMAN: "1" }, isStdoutTTY: false }), "human");
  assert.equal(resolveOutputMode(["gate", "m"], { env: {}, isStdoutTTY: true }), "human");
  assert.equal(resolveOutputMode(["gate", "m"], { env: {}, isStdoutTTY: false }), "json");
  // Flags after `--` are positionals, not mode flags
  assert.equal(resolveOutputMode(["batch", "--", "--human"], { env: {}, isStdoutTTY: false }), "json");
});

test("unknown command in JSON mode emits contract JSON error with exit 2", async () => {
  const res = await runCli(["frobnicate"]);
  assert.equal(res.code, 2);
  assert.equal(res.stderr, "");
  const out = JSON.parse(res.stdout);
  assert.equal(out.schema_version, "1");
  assert.equal(out.error.kind, "rpc_unreachable");
  assert.match(out.error.message, /frobnicate/);
});

test("HUMAN rendering: gate, batch, and error rendering produce plain readable text, never JSON", () => {
  const gateOut = renderHumanResult({
    command: "gate",
    headline: "ALLOW — No gate fired and score 6/100 (LOWER OBSERVED RISK)",
    output: {
      mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
      cluster: "mainnet-beta",
      elapsed_ms: 142,
      score: 6,
      band: "LOWER OBSERVED RISK",
      verdict: { decision: "allow", reasons: [{ detail: "No gate fired" }] },
      flags: [{ key: "concentration", detail: "Top 10 holders hold 12%", points: 6 }],
      confidence: { level: "high", reasons: [] },
    },
    color: false,
  });
  assert.throws(() => JSON.parse(gateOut));
  assert.ok(gateOut.includes("ALLOW"));
  assert.ok(gateOut.includes("6/100"));
  assert.ok(gateOut.includes("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"));
  assert.ok(gateOut.includes("- No gate fired"));

  const rowOk = formatBatchRowHuman({ mint: "MintA", verdict: { decision: "block" }, score: 80 }, { color: false });
  const rowErr = formatBatchRowHuman({ mint: "MintB", error: { kind: "mint_not_found" } }, { color: false });
  const sum = formatBatchSummaryHuman({ total: 2, ok: 1, errors: 1, cache_hits: 0, elapsed_ms: 50 });
  assert.equal(rowOk, "MintA  BLOCK  score 80");
  assert.equal(rowErr, "MintB  ERROR  mint_not_found");
  assert.ok(sum.includes("total 2, ok 1, errors 1"));

  const errText = renderHumanError({
    command: "gate",
    isUsageError: true,
    errorObj: { error: { kind: "rpc_unreachable", message: "bad flag", fix: "Check syntax." } },
    color: false,
  });
  assert.ok(errText.includes("ERROR — Usage error: bad flag"));
  assert.ok(errText.includes("Fix: Check syntax."));
  assert.ok(errText.includes("Try: launchguard-pro help gate"));
});

test("color: NO_COLOR and TERM=dumb disable ANSI escapes; TTY HUMAN enables only verdict/ERROR", () => {
  assert.equal(isColorEnabled({ mode: "human", isStdoutTTY: true, env: {} }), true);
  assert.equal(isColorEnabled({ mode: "human", isStdoutTTY: true, env: { NO_COLOR: "1" } }), false);
  assert.equal(isColorEnabled({ mode: "human", isStdoutTTY: true, env: { TERM: "dumb" } }), false);
  assert.equal(isColorEnabled({ mode: "json", isStdoutTTY: true, env: {} }), false);
  assert.equal(isColorEnabled({ mode: "human", isStdoutTTY: false, env: {} }), false);

  const colored = renderHumanResult({
    command: "gate",
    headline: "BLOCK — mintAuthorityActive",
    output: { verdict: { decision: "block", reasons: [] }, score: 100, band: "HIGH RISK" },
    color: true,
  });
  assert.ok(colored.includes("\x1b[31mBLOCK\x1b[0m"));
  const plain = renderHumanResult({
    command: "gate",
    headline: "BLOCK — mintAuthorityActive",
    output: { verdict: { decision: "block", reasons: [] }, score: 100, band: "HIGH RISK" },
    color: false,
  });
  assert.ok(!/\x1b\[/.test(plain));
});

test("progress spinner writes braille frames to stderr only when TTY and not disabled, never stdout", async () => {
  const stderrChunks = [];
  const fakeStderr = { write: (s) => stderrChunks.push(s) };
  const spin = createSpinner({ mint: "MintXYZ", stream: fakeStderr, isTTY: true, env: {}, intervalMs: 10 });
  spin.start();
  await new Promise((r) => setTimeout(r, 35));
  spin.stop();
  const combined = stderrChunks.join("");
  assert.ok(combined.includes("Checking MintXYZ…"), `expected spinner text, got: ${combined}`);
  assert.ok(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(combined), "expected braille spinner frame");
  assert.ok(stderrChunks[stderrChunks.length - 1].endsWith("\r\x1b[2K"), "stop() must clear spinner line");

  const disabledChunks = [];
  const disabledSpin = createSpinner({
    mint: "MintXYZ",
    stream: { write: (s) => disabledChunks.push(s) },
    isTTY: true,
    env: { LAUNCHGUARD_NO_PROGRESS: "1" },
  });
  disabledSpin.start();
  disabledSpin.stop();
  assert.equal(disabledChunks.length, 0);
});
