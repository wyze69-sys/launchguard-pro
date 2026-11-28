// Part E1 regression tests: strict unknown top-level & signals keys +
// preset-name collision warning via optional onWarn sink and CLI stderr.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  PRESETS,
  validatePolicy,
  resolvePolicy,
  loadPolicyFile,
} from "../src/lib/scoring/gate.js";
import { makeResponder, MINT_CLASSIC } from "./step2-stub.js";

const execFileAsync = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

test("E1: unknown top-level policy key is rejected and named in TypeError", async () => {
  assert.throws(
    () => validatePolicy({ typo_key: 1 }, "policy file"),
    (err) => err instanceof TypeError && /unknown top-level key/i.test(err.message) && err.message.includes("typo_key"),
  );
  assert.throws(
    () => resolvePolicy({ policyObject: { name: "custom", extraA: true, extraB: false } }),
    (err) => err instanceof TypeError && err.message.includes("extraA") && err.message.includes("extraB"),
  );

  const dir = await mkdtemp(join(tmpdir(), "lg-e1-top-"));
  try {
    const file = join(dir, "bad-top.json");
    await writeFile(file, JSON.stringify({ name: "custom", gatez: {} }));
    await assert.rejects(
      () => loadPolicyFile(file),
      (err) => err instanceof TypeError && err.message.includes("gatez") && err.message.includes("top-level"),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("E1: unknown signals key is rejected and named in TypeError", async () => {
  assert.throws(
    () => validatePolicy({ signals: { block_scor: 60 } }, "policy file"),
    (err) => err instanceof TypeError && /policy file: unknown signals key "block_scor"/.test(err.message),
  );
  assert.throws(
    () => validatePolicy({ signals: { block_at_score: 60, extra_sig: 10 } }, "policy file"),
    (err) => err instanceof TypeError && err.message.includes("signals") && err.message.includes("extra_sig"),
  );
});

test("E1: unknown gate key remains rejected (regression)", () => {
  assert.throws(
    () => validatePolicy({ gates: { madeUpGate: "block" } }, "policy file"),
    (err) => err instanceof TypeError && /unknown gate key "madeUpGate"/.test(err.message),
  );
});

test("E1: presets and valid custom policy load unchanged (deep-equal to pre-fix baseline)", async () => {
  const baselineCustom = {
    name: "my-custom",
    gates: {
      mintAuthorityActive: "block",
      freezeAuthorityActive: "block",
      hasPermanentDelegate: "block",
      defaultFrozen: "block",
      nonTransferable: "block",
      transfersPaused: "warn",
    },
    signals: { block_at_score: 75, warn_at_score: 30 },
    unknown: "warn",
  };
  const customWarnings = [];
  const loadedCustom = validatePolicy(
    {
      name: "my-custom",
      gates: { transfersPaused: "warn" },
      signals: { block_at_score: 75 },
    },
    "policy",
    { onWarn: (m) => customWarnings.push(m) },
  );
  assert.deepEqual(loadedCustom, baselineCustom);
  assert.equal(customWarnings.length, 0);

  for (const name of ["strict", "balanced", "degen"]) {
    const raw = JSON.parse(await readFile(new URL(`../policies/${name}.json`, import.meta.url), "utf8"));
    const warnings = [];
    const parsed = validatePolicy(raw, `policies/${name}.json`, { onWarn: (m) => warnings.push(m) });
    assert.deepEqual(parsed, PRESETS[name]);
    assert.deepEqual(resolvePolicy({ presetName: name }), PRESETS[name]);
    assert.equal(warnings.length, 0, `${name}.json must emit zero warnings`);
  }
});

test("E1 (P-2): preset-name collision fires exact WARNING once; matching effective preset and custom names stay silent", async () => {
  const warnings = [];
  const pol = validatePolicy(
    { preset: "balanced", name: "strict" },
    "policy file",
    { onWarn: (m) => warnings.push(m) },
  );
  assert.equal(pol.name, "strict");
  assert.deepEqual(pol.signals, PRESETS.balanced.signals);
  assert.equal(warnings.length, 1);
  assert.equal(
    warnings[0],
    'WARNING: policy name "strict" matches a preset name but the effective preset is "balanced"; the name is a label only',
  );

  // resolvePolicy({ policyObject, onWarn }) also forwards onWarn
  const rpWarnings = [];
  resolvePolicy({ policyObject: { preset: "degen", name: "balanced" }, onWarn: (m) => rpWarnings.push(m) });
  assert.equal(rpWarnings.length, 1);
  assert.equal(
    rpWarnings[0],
    'WARNING: policy name "balanced" matches a preset name but the effective preset is "degen"; the name is a label only',
  );

  // Name equal to effective preset -> no warning
  const equalWarnings = [];
  validatePolicy({ preset: "strict", name: "strict" }, "policy file", { onWarn: (m) => equalWarnings.push(m) });
  assert.equal(equalWarnings.length, 0);

  // Non-colliding name -> no warning
  const customWarnings = [];
  validatePolicy({ preset: "balanced", name: "my-policy" }, "policy file", { onWarn: (m) => customWarnings.push(m) });
  assert.equal(customWarnings.length, 0);

  // CLI writes collision warning to stderr while stdout JSON stays pure
  const respond = makeResponder();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      const { method, params } = JSON.parse(body);
      const result = await respond(method, params);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = await mkdtemp(join(tmpdir(), "lg-e1-cli-"));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const policyFile = join(dir, "colliding.json");
    await writeFile(policyFile, JSON.stringify({ preset: "balanced", name: "strict" }));
    const env = { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint };
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI, "gate", MINT_CLASSIC, "--policy", policyFile],
      { env },
    );
    const out = JSON.parse(stdout);
    assert.equal(out.schema_version, "1");
    assert.equal(out.verdict.decision, "allow");
    const lines = stderr.trim().split(/\r?\n/).filter(Boolean);
    assert.equal(lines.length, 1);
    assert.equal(
      lines[0],
      'WARNING: policy name "strict" matches a preset name but the effective preset is "balanced"; the name is a label only',
    );
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
