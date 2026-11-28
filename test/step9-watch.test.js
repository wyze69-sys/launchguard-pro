// Step 9 (watch) — offline tests: state history + digests, steady-state
// call budget, trigger engine (all §1(e) triggers), hysteresis + dedup
// incl. the flap case, error observations, exit codes, and alert
// delivery against a LOCAL stub HTTP server only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStubTransport, makeResponder, MINT_CLASSIC, MINT_2022 } from "./step2-stub.js";
import { fetchGateFacts } from "../src/lib/chain/batchfetch.js";
import { createFactCache } from "../src/lib/chain/factcache.js";
import { scoreMint } from "../src/lib/risk.js";
import {
  runWatch,
  computeCandidates,
  applyHysteresis,
  sendTestAlert,
  deliverAlerts,
  emptyState,
  WATCH_EXIT,
} from "../src/lib/ops/watch.js";

const POOL = "Pool111111111111111111111111111111111111111";
const statusB64 = (s) => Buffer.from([s, 0, 0, 0, 0, 0, 0, 0]).toString("base64");

// Responder that also serves the learned pool's account (base64), so
// the steady-state presence check sees the pool live.
function watchResponder() {
  const base = makeResponder();
  return async (method, params) => {
    if (method === "getMultipleAccounts" && params[0].includes(POOL) && params[1]?.encoding === "base64") {
      return {
        context: { slot: 777 },
        value: params[0].map((a) =>
          a === POOL
            ? { lamports: 1, owner: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", executable: false, rentEpoch: 0, space: 8, data: [statusB64(6), "base64"] }
            : null,
        ),
      };
    }
    return base(method, params);
  };
}

const watchOpts = (transport, extra = {}) => ({
  transport,
  endpoint: "http://127.0.0.1:18777",
  saveState: false,
  sleep: async () => {},
  random: () => 0,
  ...extra,
});

test("watch: first run establishes a baseline with a digested full report in history", async () => {
  const state = emptyState();
  const transport = createStubTransport(watchResponder());
  const res = await runWatch([MINT_CLASSIC], watchOpts(transport, { state }));
  assert.equal(res.exitCode, WATCH_EXIT.noChanges);
  assert.equal(res.results[0].status, "baseline");
  const entry = state.mints[MINT_CLASSIC];
  assert.equal(entry.history.length, 1);
  const obs = entry.history[0];
  assert.equal(obs.kind, "report");
  assert.match(obs.digest, /^[0-9a-f]{64}$/);
  assert.equal(typeof obs.score, "number");
  assert.equal(typeof obs.band, "string");
  assert.ok(Array.isArray(obs.flagKeys));
  assert.ok(obs.lpSummary && obs.lpSummary.status === "detected");
  assert.deepEqual(obs.sellVerdict, { status: "not-checked", verdict: null });
  assert.equal(typeof obs.timestamp, "string");
  assert.equal(obs.slot, 777);
  assert.ok(obs.report, "the full report is stored (§9 U2: the timeline consumes this file)");
  assert.ok(entry.pools.some((p) => p.pubkey === POOL), "pool accounts are learned during the full scan");
  assert.ok(state.fact_cache, "fact-class cache snapshot is persisted in the state file");
});

test("watch: second consecutive run is steady-state (<=5 calls) with zero false alerts", async () => {
  const state = emptyState();
  const transport = createStubTransport(watchResponder());
  await runWatch([MINT_CLASSIC], watchOpts(transport, { state }));
  const res2 = await runWatch([MINT_CLASSIC], watchOpts(transport, { state }));
  assert.equal(res2.results[0].status, "unchanged");
  assert.equal(res2.alerts.length, 0);
  assert.equal(res2.exitCode, WATCH_EXIT.noChanges);
  assert.ok(
    res2.results[0].callsUsed <= 5,
    `steady-state run must stay within ~5 calls/mint, used ${res2.results[0].callsUsed}`,
  );
  assert.equal(state.mints[MINT_CLASSIC].history.length, 2);
  assert.equal(state.mints[MINT_CLASSIC].history[1].scanPath, "steady-state");
});

test("watch: steady-state facts agree with the full gate path (differential parity)", async () => {
  const transport = createStubTransport(watchResponder());
  const facts = await fetchGateFacts(MINT_CLASSIC, { transport, cache: createFactCache() });
  const full = scoreMint(facts);
  const state = emptyState();
  const t2 = createStubTransport(watchResponder());
  await runWatch([MINT_CLASSIC], watchOpts(t2, { state }));
  const res2 = await runWatch([MINT_CLASSIC], watchOpts(t2, { state }));
  const obs = res2.results[0].observation;
  assert.equal(obs.score, full.score);
  assert.equal(obs.band, full.band);
  assert.deepEqual(obs.flagKeys, full.flags.map((f) => f.key).sort());
});

test("watch: state file persists across runs (fresh load, same file)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lg-watch-"));
  const statePath = join(dir, "state.json");
  const transport = createStubTransport(watchResponder());
  await runWatch([MINT_CLASSIC], watchOpts(transport, { statePath, state: undefined, saveState: true }));
  const onDisk = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(onDisk.mints[MINT_CLASSIC].history.length, 1);
  const res2 = await runWatch([MINT_CLASSIC], watchOpts(transport, { statePath, state: undefined, saveState: true }));
  assert.equal(res2.results[0].callsUsed <= 5, true);
  const onDisk2 = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(onDisk2.mints[MINT_CLASSIC].history.length, 2);
});

// --- Trigger engine (pure, structured fields only) --------------------

const obs = (over = {}) => ({
  kind: "report",
  band: "LOWER OBSERVED RISK",
  score: 10,
  flagKeys: [],
  flags: [],
  facts: { mint_authority_active: false, freeze_authority_active: false },
  lpSummary: { status: "detected", poolCount: 1, bucket: "pool-present", lockExpiresAt: null },
  sellVerdict: { status: "succeeded", verdict: "succeeded" },
  confidence: { level: "high", reasons: [] },
  ...over,
});

test("triggers: every §1(e) trigger fires from structured fields", () => {
  const now = Date.parse("2026-11-28T00:00:00Z");
  const cases = [
    ["band-change", obs(), obs({ band: "HIGH RISK", score: 15 })],
    ["score-movement", obs(), obs({ score: 25 })],
    ["new-high-severity-flag", obs(), obs({ flagKeys: ["transfer-fee"], flags: [{ key: "transfer-fee", severity: "high", points: 35 }] })],
    ["authority-flip", obs(), obs({ facts: { mint_authority_active: true, freeze_authority_active: false } })],
    ["authority-flip", obs({ facts: { mint_authority_active: false, freeze_authority_active: true } }), obs()],
    ["lp-bucket-change", obs(), obs({ lpSummary: { status: "not-detected", poolCount: 0, bucket: "no-pool", lockExpiresAt: null } })],
    ["lp-lock-expiring", obs(), obs({ lpSummary: { status: "detected", poolCount: 1, bucket: "pool-present", lockExpiresAt: "2026-12-10T00:00:00Z" } })],
    ["sell-verdict-change", obs(), obs({ sellVerdict: { status: "failed", verdict: "failed" } })],
    ["confidence-dropped-to-low", obs(), obs({ confidence: { level: "low", reasons: ["x"] } })],
  ];
  for (const [trigger, prev, curr] of cases) {
    const cands = computeCandidates(prev, curr, MINT_CLASSIC, now);
    assert.ok(cands.some((c) => c.trigger === trigger), `${trigger} should fire; got ${cands.map((c) => c.trigger)}`);
  }
});

test("triggers: sub-threshold score move and non-high new flag stay silent", () => {
  const cands = computeCandidates(obs(), obs({
    score: 19, // +9 < 10
    flagKeys: ["transfer-fee"],
    flags: [{ key: "transfer-fee", severity: "medium", points: 10 }],
  }), MINT_CLASSIC, Date.now());
  assert.equal(cands.length, 0);
});

test("hysteresis: a transition alerts only on the second consecutive observation, and never twice", () => {
  const entry = { history: [], pending: {}, alerted_signatures: [], pools: [] };
  const a = obs();
  const b = obs({ band: "HIGH RISK", score: 15 });
  const run = (prev, curr) => applyHysteresis(entry, computeCandidates(prev, curr, MINT_CLASSIC, Date.now()), { mint: MINT_CLASSIC, timestamp: "t", curr });
  assert.equal(run(a, b).length, 0, "first crossing: pending only");
  const fired = run(b, b);
  assert.equal(fired.length, 1, "second consecutive run still crossed: exactly one alert");
  assert.equal(fired[0].trigger, "band-change");
  assert.equal(run(b, b).length, 0, "same transition never alerts twice");
});

test("hysteresis: band flapping produces one alert, not five", () => {
  const entry = { history: [], pending: {}, alerted_signatures: [], pools: [] };
  const a = obs();
  const b = obs({ band: "CAUTION", score: 15 });
  const seq = [b, a, b, a, b, b, a, b, b];
  let total = 0;
  let prev = a;
  for (const curr of seq) {
    total += applyHysteresis(entry, computeCandidates(prev, curr, MINT_CLASSIC, Date.now()), { mint: MINT_CLASSIC, timestamp: "t", curr }).length;
    prev = curr;
  }
  assert.equal(total, 1, `flapping must yield exactly one alert, got ${total}`);
});

test("watch: synthetic state edit produces exactly the expected alert after hysteresis", async () => {
  const state = emptyState();
  const transport = createStubTransport(watchResponder());
  await runWatch([MINT_CLASSIC], watchOpts(transport, { state }));
  const entry = state.mints[MINT_CLASSIC];
  const baseline = entry.history[0];
  // Controlled edit (the live-verification technique): pretend the
  // previously stored observation was a clean mint.
  baseline.score = 0;
  baseline.band = "LOWER OBSERVED RISK";
  baseline.flagKeys = [];
  baseline.flags = [];
  const realScore = (await runWatch([MINT_CLASSIC], watchOpts(transport, { state }))).results[0].observation.score;
  assert.ok(realScore >= 10, `fixture score ${realScore} must differ from the edited 0 by >= 10`);
  // That run only pends the transition; the next confirms it.
  const res = await runWatch([MINT_CLASSIC], watchOpts(transport, { state }));
  const triggers = res.alerts.map((a) => a.trigger).sort();
  assert.deepEqual(triggers, ["band-change", "new-high-severity-flag", "score-movement"].filter((t) => t === "score-movement" || t === "new-high-severity-flag" || baseline.band !== res.results[0].observation.band).sort());
  assert.ok(res.alerts.every((a) => a.mint === MINT_CLASSIC));
  assert.equal(res.exitCode, WATCH_EXIT.alerts);
  // And it does not repeat.
  const res3 = await runWatch([MINT_CLASSIC], watchOpts(transport, { state }));
  assert.equal(res3.alerts.length, 0);
});

test("watch: failed rescan records an error observation and never fabricates a diff", async () => {
  const state = emptyState();
  const good = createStubTransport(watchResponder());
  await runWatch([MINT_CLASSIC], watchOpts(good, { state }));
  const failing = createStubTransport(async () => { throw new Error("endpoint down"); });
  const res = await runWatch([MINT_CLASSIC, MINT_2022], watchOpts(failing, { state }));
  const entry = state.mints[MINT_CLASSIC];
  assert.equal(entry.history.at(-1).kind, "error");
  assert.equal(entry.history.at(-1).digest, null);
  assert.equal(res.alerts.length, 0, "no alert may be derived from an error observation");
  assert.equal(res.results.find((r) => r.mint === MINT_CLASSIC).status, "error");
});

test("watch: exit codes — bad input 2, all-mints-error 1", async () => {
  const transport = createStubTransport(watchResponder());
  assert.equal((await runWatch([], watchOpts(transport))).exitCode, WATCH_EXIT.badInput);
  assert.equal((await runWatch("nope", watchOpts(transport))).exitCode, WATCH_EXIT.badInput);
  const failing = createStubTransport(async () => { throw new Error("down"); });
  const state = emptyState();
  const res = await runWatch([MINT_CLASSIC], watchOpts(failing, { state }));
  assert.equal(res.exitCode, WATCH_EXIT.runError);
});

test("watch: observation gaps are absences — history holds only real runs", async () => {
  const state = emptyState();
  const transport = createStubTransport(watchResponder());
  await runWatch([MINT_2022], watchOpts(transport, { state }));
  await runWatch([MINT_2022], watchOpts(transport, { state }));
  assert.equal(state.mints[MINT_2022].history.length, 2, "two runs = two entries, nothing interpolated");
});

// --- Delivery (local stub server only) ---------------------------------

async function stubServer() {
  const captured = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      captured.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, captured, url: `http://127.0.0.1:${server.address().port}` };
}

test("delivery: sendTestAlert posts one clearly-labelled synthetic alert to the stub webhook", async () => {
  const { server, captured, url } = await stubServer();
  try {
    const { deliveries } = await sendTestAlert({ webhook: `${url}/hook` });
    assert.equal(deliveries.webhook.ok, true);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].method, "POST");
    assert.equal(captured[0].body.alerts[0].trigger, "test");
    assert.match(captured[0].body.alerts[0].headline, /TEST ALERT/);
  } finally {
    server.close();
  }
});

test("delivery: telegram + discord shapes go to buyer-owned endpoints (stub)", async () => {
  const { server, captured, url } = await stubServer();
  try {
    const alerts = [{ mint: MINT_CLASSIC, trigger: "band-change", headline: "X band moved to HIGH RISK", detail: "d", signature: "s", from: "a", to: "b", timestamp: "t" }];
    const deliveries = await deliverAlerts(alerts, {
      telegramBotToken: "TESTTOKEN",
      telegramChatId: "123",
      telegramApiBase: url,
      discordWebhook: `${url}/discord`,
    });
    assert.equal(deliveries.telegram.ok, true);
    assert.equal(deliveries.discord.ok, true);
    const tg = captured.find((c) => c.url.includes("/botTESTTOKEN/sendMessage"));
    assert.equal(tg.body.chat_id, "123");
    assert.match(tg.body.text, /ALERT/);
    const dc = captured.find((c) => c.url === "/discord");
    assert.match(dc.body.content, /ALERT/);
  } finally {
    server.close();
  }
});

test("delivery: a dead channel is recorded, never thrown", async () => {
  const deliveries = await deliverAlerts(
    [{ mint: "m", trigger: "t", headline: "h", detail: "d", signature: "s", from: null, to: null, timestamp: "t" }],
    { webhook: "http://127.0.0.1:1/never" },
  );
  assert.equal(deliveries.webhook.ok, false);
  assert.ok(deliveries.webhook.error);
});
