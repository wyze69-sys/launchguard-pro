// Part A2 regression tests (#5, #17(1), #17(2), #17(3), #18).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  runWatch,
  computeCandidates,
  candidatePersists,
  applyHysteresis,
  LOCK_EXPIRY_WINDOW_MS,
} from "../src/lib/ops/watch.js";
import { buildTimeline } from "../src/lib/evidence/timeline.js";
import {
  MINT_CLASSIC,
  TOKEN_2022_PROGRAM_ID,
  RAYDIUM_AMM_V4_PROGRAM_ID,
  makeResponder,
  createStubTransport,
} from "./step2-stub.js";
import { base58Encode } from "../src/lib/memo.js";

const execFileAsync = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

const PAUSE_AUTH_BYTES = Buffer.alloc(32, 0x3b);
const PAUSE_AUTH = base58Encode(PAUSE_AUTH_BYTES);
const PAUSABLE_2022_MINT = base58Encode(Buffer.alloc(32, 0x41));
const POOL_PUBKEY = base58Encode(Buffer.alloc(32, 0x42));
const HOLDER_ACCT = base58Encode(Buffer.alloc(32, 0x43));
const HOLDER_OWNER = base58Encode(Buffer.alloc(32, 0x44));

function rawPausable2022Base64(paused) {
  // TLV type 21 (PausableConfig): 32-byte authority + 1-byte paused bool.
  const cfg = Buffer.alloc(33);
  PAUSE_AUTH_BYTES.copy(cfg, 0);
  cfg[32] = paused ? 1 : 0;
  const head = Buffer.alloc(4);
  head.writeUInt16LE(21, 0);
  head.writeUInt16LE(cfg.length, 2);
  const buf = Buffer.alloc(166 + 4 + cfg.length);
  buf.writeBigUInt64LE(1000000n, 36);
  buf[44] = 6;
  buf[45] = 1;
  buf[165] = 1; // AccountType::Mint
  head.copy(buf, 166);
  cfg.copy(buf, 170);
  return buf.toString("base64");
}

function makePausable2022Transport(getState) {
  const poolStatusB64 = Buffer.from([6, 0, 0, 0, 0, 0, 0, 0]).toString("base64");
  const mintAccountJsonParsed = () => {
    const s = getState();
    const extensions = [
      {
        extension: "pausableConfig",
        state: {
          authority: PAUSE_AUTH,
          paused: s.paused,
        },
      },
    ];
    if (s.feeBps !== undefined) {
      extensions.push({
        extension: "transferFeeConfig",
        state: {
          transferFeeConfigAuthority: PAUSE_AUTH,
          withdrawWithheldAuthority: null,
          withheldAmount: "0",
          olderTransferFee: { epoch: "400", maximumFee: "1000000000000", transferFeeBasisPoints: s.feeBps },
          newerTransferFee: { epoch: "600", maximumFee: "1000000000000", transferFeeBasisPoints: s.feeBps },
        },
      });
    }
    return {
      lamports: 1461600,
      owner: TOKEN_2022_PROGRAM_ID,
      executable: false,
      rentEpoch: 0,
      space: 210,
      data: {
        program: "spl-token-2022",
        parsed: {
          type: "mint",
          info: {
            decimals: 6,
            freezeAuthority: null,
            isInitialized: true,
            mintAuthority: null,
            supply: "1000000",
            extensions,
          },
        },
      },
    };
  };

  return createStubTransport(async (method, params) => {
    switch (method) {
      case "getMultipleAccounts": {
        const [addresses, cfg] = params;
        if (cfg?.encoding === "base64") {
          return {
            context: { slot: 900 },
            value: addresses.map((a) => {
              if (a === PAUSABLE_2022_MINT) {
                return {
                  lamports: 1461600,
                  owner: TOKEN_2022_PROGRAM_ID,
                  executable: false,
                  rentEpoch: 0,
                  space: 210,
                  data: [rawPausable2022Base64(getState().paused), "base64"],
                };
              }
              if (a === POOL_PUBKEY) {
                return {
                  lamports: 2039280,
                  owner: RAYDIUM_AMM_V4_PROGRAM_ID,
                  executable: false,
                  rentEpoch: 0,
                  space: 752,
                  data: [poolStatusB64, "base64"],
                };
              }
              return null;
            }),
          };
        }
        return {
          context: { slot: 900 },
          value: addresses.map((a) => {
            if (a === PAUSABLE_2022_MINT) return mintAccountJsonParsed();
            if (a === HOLDER_ACCT) {
              return {
                lamports: 2039280,
                owner: TOKEN_2022_PROGRAM_ID,
                executable: false,
                rentEpoch: 0,
                space: 165,
                data: { program: "spl-token-2022", parsed: { type: "account", info: { owner: HOLDER_OWNER, amount: "100000" } } },
              };
            }
            return null;
          }),
        };
      }
      case "getTokenLargestAccounts":
        return {
          context: { slot: 900 },
          value: [{ address: HOLDER_ACCT, amount: "100000", decimals: 6, uiAmount: 0.1 }],
        };
      case "getEpochInfo":
        return { epoch: 500, slotIndex: 1, slotsInEpoch: 1000, absoluteSlot: 900 };
      case "getProgramAccounts": {
        const [programId] = params;
        if (programId === RAYDIUM_AMM_V4_PROGRAM_ID) {
          return [{ pubkey: POOL_PUBKEY, account: { owner: RAYDIUM_AMM_V4_PROGRAM_ID, lamports: 2039280, data: [poolStatusB64, "base64"] } }];
        }
        return [];
      }
      default:
        throw new Error(`unexpected RPC method: ${method}`);
    }
  });
}

function makeObs(overrides = {}) {
  return {
    kind: "report",
    timestamp: "2026-10-01T00:00:00.000Z",
    slot: 100,
    score: 10,
    band: "LOWER OBSERVED RISK",
    gate: null,
    gatesFired: [],
    flagKeys: [],
    flags: [],
    facts: { mint_authority_active: false, freeze_authority_active: false },
    lpSummary: { status: "detected", combinedPercent: 80, lockExpiresAt: null },
    sellVerdict: { status: "not-checked", verdict: null },
    confidence: { level: "high", reasons: [] },
    digest: "d".repeat(64),
    callsUsed: 5,
    scanPath: "full",
    ...overrides,
  };
}

test("#5 + #17(1): steadyStateScan detects mid-watch transfersPaused false->true as BLOCK and alerts after hysteresis", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lg-a2-paused-"));
  const statePath = join(dir, "state.json");
  let mutableState = { paused: false };
  const transport = makePausable2022Transport(() => mutableState);

  const run1 = await runWatch([PAUSABLE_2022_MINT], { transport, statePath });
  assert.equal(run1.exitCode, 0);
  const obs1 = run1.state.mints[PAUSABLE_2022_MINT].history[0];
  assert.equal(obs1.scanPath, "full");
  assert.equal(obs1.gate, null);
  assert.deepEqual(obs1.gatesFired, []);
  assert.equal(obs1.lpSummary.status, "detected");

  // Flip pausableConfig.state.paused false -> true before run 2 (steady-state).
  mutableState = { paused: true };
  const run2 = await runWatch([PAUSABLE_2022_MINT], { transport, statePath });
  const obs2 = run2.state.mints[PAUSABLE_2022_MINT].history[1];
  assert.equal(obs2.scanPath, "steady-state");
  assert.ok(run2.results[0].callsUsed <= 5, `expected <=5 calls, got ${run2.results[0].callsUsed}`);
  assert.equal(obs2.gate, "BLOCK");
  assert.deepEqual(obs2.gatesFired, ["transfersPaused"]);
  assert.equal(obs2.report.verdict.decision, "block");
  assert.ok(
    (run2.results[0].pendingCandidates ?? []).includes("new-high-flag:transfers-paused"),
    `expected pending candidate for transfers-paused, got ${JSON.stringify(run2.results[0].pendingCandidates)}`,
  );

  // Run 3: paused stays true -> hysteresis confirms and fires alert.
  const run3 = await runWatch([PAUSABLE_2022_MINT], { transport, statePath });
  assert.equal(run3.exitCode, 3);
  assert.ok(run3.alerts.some((a) => a.to === "transfers-paused"), `expected alert for transfers-paused, got ${JSON.stringify(run3.alerts)}`);
});

test("#5: steadyStateScan picks up mid-watch transferFeeConfig bps change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lg-a2-fee-"));
  const statePath = join(dir, "state.json");
  let mutableState = { paused: false, feeBps: 50 };
  const transport = makePausable2022Transport(() => mutableState);

  const run1 = await runWatch([PAUSABLE_2022_MINT], { transport, statePath });
  assert.equal(run1.exitCode, 0);
  const obs1 = run1.state.mints[PAUSABLE_2022_MINT].history[0];

  mutableState = { paused: false, feeBps: 6000 }; // 60% fee -> high severity +35 points
  const run2 = await runWatch([PAUSABLE_2022_MINT], { transport, statePath });
  const obs2 = run2.state.mints[PAUSABLE_2022_MINT].history[1];
  assert.equal(obs2.scanPath, "steady-state");
  assert.ok(obs2.score > obs1.score, `expected score jump from ${obs1.score}, got ${obs2.score}`);
});

test("#17(1): computeCandidates and hysteresis alert on new severity 'gate' flags, while low/medium stay silent", () => {
  const prev = makeObs();
  const curr = makeObs({
    gate: "BLOCK",
    gatesFired: ["transfersPaused"],
    flagKeys: ["transfers-paused"],
    flags: [{ key: "transfers-paused", severity: "gate", points: 0 }],
  });
  const cands = computeCandidates(prev, curr, PAUSABLE_2022_MINT, Date.now());
  assert.ok(cands.some((c) => c.to === "transfers-paused"), `expected candidate for gate flag, got ${JSON.stringify(cands)}`);

  const entry = { history: [], pending: {}, alerted_signatures: [], pools: [] };
  const alerts1 = applyHysteresis(entry, cands, { mint: PAUSABLE_2022_MINT, timestamp: "t1", curr });
  assert.equal(alerts1.length, 0);
  const alerts2 = applyHysteresis(entry, [], { mint: PAUSABLE_2022_MINT, timestamp: "t2", curr });
  assert.equal(alerts2.length, 1);
  assert.equal(alerts2[0].to, "transfers-paused");

  const nonGate = makeObs({
    flagKeys: ["no-liquidity-detected", "transfer-hook"],
    flags: [
      { key: "no-liquidity-detected", severity: "low", points: 0 },
      { key: "transfer-hook", severity: "medium", points: 10 },
    ],
  });
  assert.deepEqual(computeCandidates(prev, nonGate, PAUSABLE_2022_MINT, Date.now()), []);
});

test("#17(2): lp-lock-expiring rejects already-expired timestamps in both computeCandidates and candidatePersists", () => {
  const nowMs = Date.parse("2026-10-15T00:00:00.000Z");
  const expiredTs = new Date(nowMs - 5 * 24 * 3600 * 1000).toISOString();
  const upcomingTs = new Date(nowMs + 5 * 24 * 3600 * 1000).toISOString();

  const prev = makeObs({ timestamp: "2026-10-01T00:00:00.000Z" });
  const currExpired = makeObs({
    timestamp: new Date(nowMs).toISOString(),
    lpSummary: { status: "detected", combinedPercent: 80, lockExpiresAt: expiredTs },
  });
  assert.equal(
    computeCandidates(prev, currExpired, MINT_CLASSIC, nowMs).some((c) => c.trigger === "lp-lock-expiring"),
    false,
    "expired lock timestamp must not emit lp-lock-expiring",
  );
  assert.equal(
    candidatePersists({ trigger: "lp-lock-expiring", from: null, to: expiredTs }, currExpired, nowMs),
    false,
    "expired lock timestamp must not persist lp-lock-expiring",
  );

  const currUpcoming = makeObs({
    timestamp: new Date(nowMs).toISOString(),
    lpSummary: { status: "detected", combinedPercent: 80, lockExpiresAt: upcomingTs },
  });
  assert.ok(
    computeCandidates(prev, currUpcoming, MINT_CLASSIC, nowMs).some((c) => c.trigger === "lp-lock-expiring"),
    "future lock within 30d window must still emit lp-lock-expiring",
  );
  assert.equal(
    candidatePersists({ trigger: "lp-lock-expiring", from: null, to: upcomingTs }, currUpcoming, nowMs),
    true,
  );
  assert.ok(LOCK_EXPIRY_WINDOW_MS > 0);
});

test("#18: buildTimeline matches historical lp-lock-expiring alerts using observation timestamp >60d later", () => {
  const obs1Ts = "2026-06-01T00:00:00.000Z";
  const obs2Ts = "2026-06-10T00:00:00.000Z";
  const lockExpTs = "2026-06-15T00:00:00.000Z"; // 5 days after obs2, >90 days before wall clock now

  const state = {
    schema_version: "1",
    version: 1,
    updated_at: obs2Ts,
    fact_cache: null,
    mints: {
      [MINT_CLASSIC]: {
        history: [
          makeObs({ timestamp: obs1Ts, digest: "a".repeat(64) }),
          makeObs({
            timestamp: obs2Ts,
            digest: "b".repeat(64),
            lpSummary: { status: "detected", combinedPercent: 80, lockExpiresAt: lockExpTs },
          }),
        ],
        pending: {},
        alerted_signatures: [`lp-lock-expiring:${lockExpTs}`],
        pools: [],
      },
    },
  };

  const timeline = buildTimeline(state, MINT_CLASSIC);
  assert.deepEqual(timeline.unmatched_alerted_signatures, []);
  assert.equal(timeline.alerts.length, 1);
  assert.equal(timeline.alerts[0].status, "fired");
  assert.equal(timeline.alerts[0].trigger, "lp-lock-expiring");
});

test("#17(3): blacklist blocks on both full and steady-state runWatch paths and via CLI watch --blacklist", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lg-a2-bl-"));
  const baseRespond = makeResponder();
  const respond = makeResponder({
    getProgramAccounts: async ([programId]) => {
      if (programId === RAYDIUM_AMM_V4_PROGRAM_ID) {
        return [{
          pubkey: POOL_PUBKEY,
          account: { owner: RAYDIUM_AMM_V4_PROGRAM_ID, lamports: 1, data: [Buffer.from([6, 0, 0, 0, 0, 0, 0, 0]).toString("base64"), "base64"] },
        }];
      }
      return [];
    },
    getMultipleAccounts: async ([addresses, cfg]) => {
      if (cfg?.encoding === "base64" && addresses.includes(POOL_PUBKEY)) {
        return {
          context: { slot: 777 },
          value: addresses.map((a) =>
            a === POOL_PUBKEY
              ? { owner: RAYDIUM_AMM_V4_PROGRAM_ID, lamports: 1, data: [Buffer.from([6, 0, 0, 0, 0, 0, 0, 0]).toString("base64"), "base64"] }
              : null,
          ),
        };
      }
      return baseRespond("getMultipleAccounts", [addresses, cfg]);
    },
  });
  const transport = createStubTransport(respond);

  // Full path with blacklist directly.
  const fullState = join(dir, "full-state.json");
  const fullRun = await runWatch([MINT_CLASSIC], { transport, statePath: fullState, blacklist: new Set([MINT_CLASSIC]) });
  const fullObs = fullRun.state.mints[MINT_CLASSIC].history[0];
  assert.equal(fullObs.scanPath, "full");
  assert.equal(fullObs.report.blacklist.listed, true);
  assert.equal(fullObs.verdict.decision, "block");

  // Run 1 clean -> Run 2 steady-state with blacklist enabled.
  const ssState = join(dir, "ss-state.json");
  await runWatch([MINT_CLASSIC], { transport, statePath: ssState });
  const ssRun = await runWatch([MINT_CLASSIC], { transport, statePath: ssState, blacklist: new Set([MINT_CLASSIC]) });
  const ssObs = ssRun.state.mints[MINT_CLASSIC].history[1];
  assert.equal(ssObs.scanPath, "steady-state");
  assert.equal(ssObs.report.blacklist.listed, true);
  assert.equal(ssObs.verdict.decision, "block");

  // CLI subprocess check: watch --blacklist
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
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const mintsFile = join(dir, "mints.txt");
    const blFile = join(dir, "blacklist.txt");
    const cliState = join(dir, "cli-state.json");
    await writeFile(mintsFile, `${MINT_CLASSIC}\n`);
    await writeFile(blFile, `${MINT_CLASSIC}\n`);

    const env = { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint };
    await execFileAsync(process.execPath, [CLI, "watch", mintsFile, "--state", cliState, "--blacklist", blFile], { env });
    const parsed = JSON.parse(await readFile(cliState, "utf8"));
    assert.equal(parsed.mints[MINT_CLASSIC].history[0].report.blacklist.listed, true);
    assert.equal(parsed.mints[MINT_CLASSIC].history[0].verdict.decision, "block");
  } finally {
    server.close();
  }
});
