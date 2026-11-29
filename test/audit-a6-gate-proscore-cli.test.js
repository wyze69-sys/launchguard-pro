// Part A6 regression tests (#13, #14, #15, #21, #24, #25(2)).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  resolvePolicy,
  validatePolicy,
  classifyEndpoint,
  runGate,
} from "../src/lib/scoring/gate.js";
import { buildProAssessment } from "../src/lib/scoring/proscore.js";
import { computeDepth, zeroDepthFlag, WSOL_MINT } from "../src/lib/venues/depth.js";
import { scanVenues } from "../src/lib/venues/venues.js";
import { getRpcEndpoint } from "../src/lib/config.js";
import { base58Encode } from "../src/lib/memo.js";
import { makeResponder, MINT_CLASSIC, TOKEN_2022_PROGRAM_ID } from "./step2-stub.js";

const execFileAsync = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const pk = (b) => base58Encode(Buffer.alloc(32, b));

test("#15: validatePolicy and resolvePolicy reject prototype-inherited keys on PRESETS", () => {
  for (const bad of ["toString", "valueOf", "constructor", "__proto__"]) {
    assert.throws(() => resolvePolicy({ presetName: bad }), /unknown preset/i);
    assert.throws(() => validatePolicy({ preset: bad }), /unknown preset/i);
  }
  // Custom label { name: "toString" } (no preset field) still safely inherits balanced defaults, not Function.prototype!
  const custom = validatePolicy({ name: "toString" });
  assert.equal(custom.name, "toString");
  assert.equal(custom.gates.mintAuthorityActive, "block");
  assert.equal(custom.signals.block_at_score, null);
  assert.equal(custom.signals.warn_at_score, 30);
});

test("#13: proscore isolates LP-control risk and headline from deep-signal high weights", () => {
  const { proAssessment } = buildProAssessment({
    core: { score: 10, band: "LOWER OBSERVED RISK", gate: null, gatesFired: [], flags: [] },
    lpEvidence: null,
    deepSignals: {
      fundingCluster: {
        groups: [{ funder: pk(0x41), ownersFunded: 3, sharePct: 45 }],
        signalCandidate: {
          key: "funding-linked-cluster-share",
          class: 2,
          status: "observed",
          weight: "high",
          weightNote: "funding cluster warning",
          evidence: { sharedFunders: 1 },
        },
        coverage: { truncated: false },
      },
      creatorFacts: null,
      firstSlot: null,
    },
  });

  assert.equal(proAssessment.assessment.highestAppliedWeight, "high");
  assert.equal(proAssessment.assessment.lpControlRisk, "unknown");
  assert.doesNotMatch(proAssessment.headline, /one plain wallet holds the majority of this pool/i);
  assert.match(proAssessment.headline, /funding-linked-cluster-share|deep-signal/i);
});

test("#21(a): classifyEndpoint treats IPv6 loopback http://[::1]:8899 as local", () => {
  const res = classifyEndpoint("http://[::1]:8899");
  assert.equal(res.kind, "local");
  assert.equal(res.host, "[::1]:8899");
});

test("#21(b): runGate constructs a fetch transport when endpoint is passed without transport", async () => {
  const baseRespond = makeResponder();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      const { method, params } = JSON.parse(body);
      const result = await baseRespond(method, params);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const res = await runGate(MINT_CLASSIC, { endpoint });
    assert.notEqual(res.exitCode, 2, JSON.stringify(res.output));
    assert.equal(res.output.mint, MINT_CLASSIC);
    assert.equal(typeof res.output.score, "number");
  } finally {
    server.close();
  }
});

test("#24(a): zeroDepthFlag fires for verified bonding-curve (Meteora DBC) pools when zeroDepth is true", () => {
  const depth = computeDepth({
    venue: "meteora-dbc",
    mintA: pk(0x61),
    mintB: WSOL_MINT,
    balanceA: { raw: 1_000_000n, decimals: 6 },
    balanceB: { raw: 0n, decimals: 9 },
    solPriceUsd: 150,
    solPriceSource: "test",
    dbcReserves: { isMigrated: false, baseReserve: 1_000_000n, quoteReserve: 0n },
  });
  assert.equal(depth.kind, "bonding-curve");
  assert.equal(depth.depthVerified, true);
  assert.equal(depth.zeroDepth, true);

  const flag = zeroDepthFlag(depth, { pool: pk(0x62) });
  assert.ok(flag, "verified bonding-curve with zeroDepth=true must produce zero-depth flag");
  assert.equal(flag.key, "zero-depth");
  assert.equal(flag.points, 0);

  // Unverified curve (e.g. migrated or divergent) must stay null
  const unverified = computeDepth({
    venue: "meteora-dbc",
    mintA: pk(0x61),
    mintB: WSOL_MINT,
    balanceA: { raw: 1_000_000n, decimals: 6 },
    balanceB: { raw: 0n, decimals: 9 },
    solPriceUsd: 150,
    solPriceSource: "test",
    dbcReserves: { isMigrated: true, baseReserve: 1_000_000n, quoteReserve: 0n },
  });
  assert.equal(zeroDepthFlag({ ...unverified, zeroDepth: true }), null);
});

test("#24(b): scanVenues uses getRpcEndpoint() default instead of localhost:18777", async () => {
  const savedEnv = process.env.LAUNCHGUARD_RPC_MAINNET;
  const seenHosts = [];
  const origFetch = globalThis.fetch;
  // Stub endpoint to prove which host URL fetch receives when options.endpoint is omitted.
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: null } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const testEp = `http://127.0.0.1:${server.address().port}`;
  process.env.LAUNCHGUARD_RPC_MAINNET = testEp;
  globalThis.fetch = async (url, init) => {
    seenHosts.push(String(url));
    return origFetch(url, init);
  };
  try {
    assert.equal(getRpcEndpoint("mainnet-beta"), testEp);
    // Custom stub transport won't trigger default fetch unless omitted; omit options.transport & options.endpoint!
    try {
      await scanVenues(MINT_CLASSIC, { priceLookup: false, includePumpCurve: false, paceMs: 0 });
    } catch { /* GPA mock returns { context, value: null } -> may stop gracefully or fail; we check URL attempted */ }
    assert.ok(seenHosts.length > 0, "expected fetch call via getRpcEndpoint()");
    assert.ok(seenHosts.every((u) => u === testEp), `expected ${testEp}, got ${seenHosts}`);
  } finally {
    globalThis.fetch = origFetch;
    if (savedEnv === undefined) delete process.env.LAUNCHGUARD_RPC_MAINNET;
    else process.env.LAUNCHGUARD_RPC_MAINNET = savedEnv;
    server.close();
  }
});

test("#14: CLI scan --deep --bundle runs both and --human leads with BLOCK on Class-1 gate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lg-a6-scan-"));
  const BLOCK_MINT = pk(0x71);
  const PAUSE_AUTH = pk(0x72);
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const { method, params } = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      let result = null;
      if (method === "getMultipleAccounts") {
        const [addrs, cfg] = params;
        if (cfg?.encoding === "base64") {
          result = { context: { slot: 10 }, value: addrs.map(() => null) };
        } else {
          result = {
            context: { slot: 10 },
            value: addrs.map((a) => (a === BLOCK_MINT ? {
              lamports: 1,
              owner: TOKEN_2022_PROGRAM_ID,
              data: {
                program: "spl-token-2022",
                parsed: {
                  type: "mint",
                  info: {
                    decimals: 6,
                    supply: "1000000",
                    isInitialized: true,
                    mintAuthority: null,
                    freezeAuthority: null,
                    extensions: [
                      { extension: "pausableConfig", state: { authority: PAUSE_AUTH, paused: true } },
                    ],
                  },
                },
              },
            } : null)),
          };
        }
      } else if (method === "getAccountInfo") {
        result = {
          context: { slot: 10 },
          value: params[0] === BLOCK_MINT
            ? { lamports: 1, owner: TOKEN_2022_PROGRAM_ID, data: { parsed: { type: "mint", info: { supply: "1000000", decimals: 6 } } } }
            : null,
        };
      } else if (method === "getTokenLargestAccounts") {
        result = { context: { slot: 10 }, value: [] };
      } else if (method === "getProgramAccounts" || method === "getSignaturesForAddress") {
        result = [];
      } else if (method === "getEpochInfo") {
        result = { epoch: 1, slotIndex: 0, slotsInEpoch: 1000, absoluteSlot: 10 };
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const bundlePath = join(dir, "combo-bundle.json");
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI, "scan", BLOCK_MINT, "--deep", "--bundle", bundlePath, "--deep-budget", "5"],
      { env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint } },
    );
    const out = JSON.parse(stdout);
    await access(bundlePath);
    assert.equal(out.gate, "BLOCK");
    assert.ok(out.deep && typeof out.deep === "object", "deep section must be present on --deep --bundle");
    assert.equal(out.proAssessment?.kind, "pro-assessment", "proAssessment must be present on --deep --bundle");
    assert.equal(out.bundle?.path, bundlePath, "bundle section must be present on --deep --bundle");
    assert.equal(stderr, "");

    const humanRes = await execFileAsync(
      process.execPath,
      [CLI, "scan", BLOCK_MINT, "--deep", "--bundle", bundlePath, "--deep-budget", "5", "--human"],
      { env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint } },
    );
    assert.match(humanRes.stdout, /^BLOCK\b/, `--human headline on BLOCK mint must lead with BLOCK, got: ${humanRes.stdout}`);
    assert.match(humanRes.stdout, /transfersPaused/, `--human headline on BLOCK mint must name gatesFired, got: ${humanRes.stdout}`);
    assert.equal(humanRes.stderr, "");
  } finally {
    server.close();
  }
});

test("#25(2): CLI batch strictly validates --concurrency and --cache-ttl (exits 2 on invalid values)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lg-a6-batch-"));
  const mintsFile = join(dir, "mints.txt");
  await writeFile(mintsFile, `${MINT_CLASSIC}\n`);

  const runInvalid = async (flag, val) => {
    try {
      await execFileAsync(process.execPath, [CLI, "batch", mintsFile, flag, val], {
        env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: "http://127.0.0.1:18899" },
      });
      return { code: 0, stdout: "" };
    } catch (err) {
      return { code: err.code, stdout: err.stdout };
    }
  };

  for (const bad of ["abc", "0", "-2", "2abc", "1.5"]) {
    const res = await runInvalid("--concurrency", bad);
    assert.equal(res.code, 2, `--concurrency ${bad} must exit 2, got ${res.code}`);
  }
  for (const bad of ["abc", "-5", "10s"]) {
    const res = await runInvalid("--cache-ttl", bad);
    assert.equal(res.code, 2, `--cache-ttl ${bad} must exit 2, got ${res.code}`);
  }
});
