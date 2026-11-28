// Step 10 Part B regression tests (B1, B2, B3, B4):
//   B1: proscore LP headline only claims full LP coverage when unclassified == 0
//   B2: lp.js withdrawalControl never presents unclassified share as distribution
//   B3: lenient warnings state their consequence in policy loading and CLI
//   B4: doctor gate-tier line & note are probe-derived, no hard-coded comfort claim

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { classifyLpEvidence } from "../src/lib/venues/lp.js";
import { buildProAssessment } from "../src/lib/scoring/proscore.js";
import { validatePolicy, runDoctor } from "../src/lib/scoring/gate.js";
import { scoreMint } from "../src/lib/risk.js";
import { makeResponder, MINT_CLASSIC } from "./step2-stub.js";
import { base58Encode } from "../src/lib/memo.js";

const run = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const pk = (b) => base58Encode(Buffer.alloc(32, b));

function cleanCore() {
  return scoreMint({
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    topHolderPct: 5,
    top10HolderPct: 20,
    holderCount: 100,
    supplyUi: 1000000,
    liquidity: { status: "detected" },
  });
}

test("B1: proscore headline claims full LP coverage ONLY when unclassified == 0; otherwise names unclassified %", () => {
  const walletA = "Dv4dmtFuUeJSuVVZmbQo9Jr2hgDCAKg21JqF1n3uJ2ji";
  const walletB = "8EoJZuhoFBwGii6fFXtCTpS7eTKErnQLyTk94WfngKXG";
  const partialLp = classifyLpEvidence({
    venue: "raydium-amm-v4",
    pool: pk(0x21),
    lpMint: pk(0x22),
    supplyRaw: 10000n,
    nowSeconds: 1_800_000_000,
    poolOrigin: "unknown",
    accounts: [
      { address: pk(0x31), owner: walletA, amountRaw: 2500n },
      { address: pk(0x32), owner: walletB, amountRaw: 2329n },
      // Remaining 5171n (51.71%) unobserved / unclassified
    ],
    escrows: [],
  });
  assert.equal(partialLp.buckets.unclassified.percent, "51.71");
  const { proAssessment: partialOut } = buildProAssessment({ core: cleanCore(), lpEvidence: partialLp });
  assert.ok(!/full LP coverage/i.test(partialOut.headline), `must not claim full coverage: ${partialOut.headline}`);
  assert.ok(partialOut.headline.includes("51.71%"), `must name unclassified %: ${partialOut.headline}`);
  assert.ok(partialOut.headline.includes("48.29%"), `must name classified %: ${partialOut.headline}`);
  assert.match(partialOut.headline, /no LP-control warning signals/i);

  const zeroClassifiedLp = classifyLpEvidence({
    venue: "raydium-amm-v4",
    pool: pk(0x21),
    lpMint: pk(0x22),
    supplyRaw: 1000n,
    nowSeconds: 1_800_000_000,
    poolOrigin: "unknown",
    accounts: [],
    escrows: [],
  });
  assert.equal(zeroClassifiedLp.buckets.unclassified.percent, "100.00");
  const { proAssessment: hundredOut } = buildProAssessment({ core: cleanCore(), lpEvidence: zeroClassifiedLp });
  assert.ok(!/full LP coverage/i.test(hundredOut.headline), hundredOut.headline);
  assert.ok(hundredOut.headline.includes("100.00%"), hundredOut.headline);

  // Full coverage (0% unclassified) still claims full LP coverage
  const fullLp = classifyLpEvidence({
    venue: "raydium-amm-v4",
    pool: pk(0x21),
    lpMint: pk(0x22),
    supplyRaw: 1000n,
    nowSeconds: 1_800_000_000,
    poolOrigin: "unknown",
    accounts: [
      { address: pk(0x33), owner: walletA, amountRaw: 500n },
      { address: pk(0x34), owner: walletB, amountRaw: 500n },
    ],
    escrows: [],
  });
  assert.equal(fullLp.buckets.unclassified.percent, "0.00");
  const { proAssessment: fullOut } = buildProAssessment({ core: cleanCore(), lpEvidence: fullLp });
  assert.match(fullOut.headline, /full LP coverage/i);
});

test("B2: lp.js withdrawalControl never presents unclassified LP as distribution", () => {
  const walletA = "Dv4dmtFuUeJSuVVZmbQo9Jr2hgDCAKg21JqF1n3uJ2ji";
  const walletB = "8EoJZuhoFBwGii6fFXtCTpS7eTKErnQLyTk94WfngKXG";
  const lp = classifyLpEvidence({
    venue: "raydium-amm-v4",
    pool: pk(0x21),
    lpMint: pk(0x22),
    supplyRaw: 1000n,
    nowSeconds: 1_800_000_000,
    poolOrigin: "unknown",
    accounts: [{ address: pk(0x31), owner: walletA, amountRaw: 300n }],
    escrows: [],
  });
  const text = lp.withdrawalControl.text;
  assert.ok(!/distributed across.*unclassified/i.test(text), text);
  assert.match(text, /70\.00%.*unclassified.*unknown/i, text);
  assert.match(text, /30\.00%.*plain/i, text);

  const zeroUnclass = classifyLpEvidence({
    venue: "raydium-amm-v4",
    pool: pk(0x21),
    lpMint: pk(0x22),
    supplyRaw: 1000n,
    nowSeconds: 1_800_000_000,
    poolOrigin: "unknown",
    accounts: [
      { address: pk(0x31), owner: walletA, amountRaw: 500n },
      { address: pk(0x32), owner: walletB, amountRaw: 500n },
    ],
    escrows: [],
  });
  assert.ok(!/distributed across.*unclassified/i.test(zeroUnclass.withdrawalControl.text));
  assert.match(zeroUnclass.withdrawalControl.text, /0\.00% unclassified/i);
});

test("B3: lenient warnings state their consequence in gate.js policy loading and CLI arguments", async () => {
  const policyWarns = [];
  validatePolicy(
    {
      name: "custom",
      unknown_top: 1,
      gates: { madeUpGate: "block" },
      signals: { block_scor: 60 },
    },
    "policy file",
    { lenient: true, onWarn: (m) => policyWarns.push(m) },
  );
  assert.equal(policyWarns.length, 3);
  assert.ok(!policyWarns.some((w) => w.endsWith("(ignored)")), `warnings must state consequence, not bare (ignored): ${policyWarns.join(" | ")}`);
  assert.match(policyWarns[0], /rule will not apply|preset governs/i);
  assert.match(policyWarns[1], /gate rule will not apply|preset governs/i);
  assert.match(policyWarns[2], /signal setting will not apply/i);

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
  const dir = await mkdtemp(join(tmpdir(), "lg-b3-"));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const env = { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint };

    const extraPos = await run(process.execPath, [CLI, "gate", MINT_CLASSIC, "extra-mint", "--lenient"], { env });
    assert.match(extraPos.stderr, /WARNING:.*extra-mint.*will not be scanned/i);
    assert.ok(!extraPos.stderr.includes("(ignored)"));
    assert.equal(JSON.parse(extraPos.stdout).schema_version, "1");

    const badPolicy = await run(process.execPath, [CLI, "gate", MINT_CLASSIC, "--lenient", "--policy"], { env });
    assert.match(badPolicy.stderr, /WARNING:.*--policy.*no policy file will be used; the balanced preset applies/i);
    assert.ok(!badPolicy.stderr.includes("(ignored)"));
    assert.equal(JSON.parse(badPolicy.stdout).schema_version, "1");
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("B4: doctor headline and gate-tier note are probe-derived with no hard-coded comfort claims", async () => {
  const noGpa = await runDoctor({
    endpoint: "https://example.helius-rpc.com/?api-key=k",
    transport: {
      async call(method) {
        if (method === "getSlot") return 12345;
        if (method === "getProgramAccounts") throw new Error("Method disabled");
        throw new Error(`unexpected ${method}`);
      },
    },
  });
  assert.ok(!noGpa.headline.includes("gate tier OK"), noGpa.headline);
  assert.match(noGpa.headline, /liquidity.*unknown/i);
  assert.ok(!/fits free keyed tiers comfortably/i.test(noGpa.output.tiers.gate.note), noGpa.output.tiers.gate.note);
  assert.match(noGpa.output.tiers.gate.note, /liquidity.*unknown/i);

  const withGpa = await runDoctor({
    endpoint: "https://example.helius-rpc.com/?api-key=k",
    transport: {
      async call(method) {
        if (method === "getSlot") return 12345;
        if (method === "getProgramAccounts") return [];
        throw new Error(`unexpected ${method}`);
      },
    },
  });
  assert.ok(!/fits free keyed tiers comfortably/i.test(withGpa.output.tiers.gate.note), withGpa.output.tiers.gate.note);
  assert.match(withGpa.output.tiers.gate.note, /getSlot.*getProgramAccounts.*succeeded/i);
});
