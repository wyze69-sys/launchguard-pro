// LaunchGuard Pro — gate tier: policy + verdict logic, typed errors,
// and `doctor` (LAUNCHGUARD_PRO_PREP.md §10.3 / §10.4 / §10.5 step 3).
//
// This module is the POLICY layer only. It consumes the FROZEN scoring
// core (risk.js scoreMint) and the step-2 batched fetch layer
// (batchfetch.js fetchGateFacts); it never re-scores, never re-fetches
// outside that layer, and never modifies a frozen file.
//
// Contract: docs/JSON_CONTRACT_V1.md (schema_version "1").

import { readFile } from "node:fs/promises";
import { scoreMint } from "../risk.js";
import { assessConfidence } from "../report.js";
import { fetchGateFacts, createFetchTransport, RpcError, MintNotFoundError, InvalidMintAddressError } from "../chain/batchfetch.js";
import { getRpcEndpoint, PUBLIC_RPC_ENDPOINTS } from "../config.js";

export const SCHEMA_VERSION = "1";
export const GATE_BUDGET_MS = 2000; // §10.1 hard budget for the gate tier

export const GATE_KEYS = [
  "mintAuthorityActive",
  "freezeAuthorityActive",
  "hasPermanentDelegate",
  "defaultFrozen",
  "nonTransferable",
  "transfersPaused",
];

export const GATE_LABELS = {
  mintAuthorityActive: "Mint authority is still active: new supply can be created at any time",
  freezeAuthorityActive: "Freeze authority is active: holder accounts can be frozen",
  hasPermanentDelegate: "A permanent delegate can move tokens out of any holder's account",
  defaultFrozen: "New token accounts are frozen by default",
  nonTransferable: "Tokens are non-transferable: holders cannot sell or move them",
  transfersPaused: "Transfers are currently paused: this token cannot be sold at all right now",
};

const ACTIONS = new Set(["block", "warn", "allow"]);

// ---------------------------------------------------------------------------
// Presets (§10.3 semantics, frozen in the contract)
// ---------------------------------------------------------------------------
// Policy shape:
//   {
//     "name": "balanced",
//     "gates":   { "<gateKey>": "block" | "warn" | "allow", ... },
//     "signals": { "block_at_score": <0-100|null>, "warn_at_score": <0-100|null> },
//     "unknown": "warn" | "allow"
//   }
// "High signal" is defined precisely from the frozen core's outputs:
// band "HIGH RISK" (score >= 60). "Caution signal" is band "CAUTION"
// (score >= 30). The presets below express their signal behaviour
// through those two thresholds, so a buyer file can move them.

function preset(name, signals, unknown) {
  return {
    name,
    gates: Object.fromEntries(GATE_KEYS.map((k) => [k, "block"])),
    signals,
    unknown,
  };
}

export const PRESETS = {
  // strict: any hard gate OR a high signal (score >= 60) blocks;
  // a caution signal (>= 30) warns; unknown authority/extension state warns.
  strict: preset("strict", { block_at_score: 60, warn_at_score: 30 }, "warn"),
  // balanced (the zero-config default): hard gates block, signals warn
  // (any score >= 30 warns, nothing blocks on score alone).
  balanced: preset("balanced", { block_at_score: null, warn_at_score: 30 }, "warn"),
  // degen: hard gates block, almost everything else passes — no score
  // blocks or warns; the verdict line is still printed on every run.
  degen: preset("degen", { block_at_score: null, warn_at_score: null }, "allow"),
};

export const DEFAULT_PRESET = "balanced";

const hasPreset = (name) => typeof name === "string" && Object.hasOwn(PRESETS, name);
const KNOWN_POLICY_KEYS = new Set(["preset", "name", "gates", "signals", "unknown"]);
const SIGNAL_KEYS = ["block_at_score", "warn_at_score"];

/**
 * Validate + normalise a parsed policy object. Throws TypeError on bad shape.
 * Emits non-fatal warnings (such as preset-name collisions) via options.onWarn.
 */
export function validatePolicy(raw, sourceOrOptions = "policy", maybeOptions = {}) {
  const source = typeof sourceOrOptions === "string" ? sourceOrOptions : "policy";
  const options = typeof sourceOrOptions === "object" && sourceOrOptions !== null ? sourceOrOptions : maybeOptions;
  const onWarn = typeof options?.onWarn === "function" ? options.onWarn : () => {};
  const lenient = Boolean(options?.lenient);

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError(`${source}: policy must be a JSON object`);
  }
  const unknownTopKeys = Object.keys(raw).filter((k) => !KNOWN_POLICY_KEYS.has(k));
  if (unknownTopKeys.length) {
    if (lenient) {
      for (const k of unknownTopKeys) {
        onWarn(`WARNING: ${source}: unknown top-level key "${k}" — that rule will not apply; the rest of the policy/preset governs`);
      }
    } else if (unknownTopKeys.length === 1) {
      throw new TypeError(`${source}: unknown top-level key "${unknownTopKeys[0]}"`);
    } else {
      throw new TypeError(`${source}: unknown top-level keys ${unknownTopKeys.map((k) => `"${k}"`).join(", ")}`);
    }
  }
  // A file that ASKS for a preset via "preset" must name one that
  // exists: silently falling back to balanced would discard the
  // buyer's named policy (the --preset CLI path already fails this
  // way). "name" is different: per contract §6's own example
  // ("my-policy") it is a free-form label for a custom policy, and it
  // only selects a preset when it happens to equal a preset name —
  // any other name is a legitimate custom label inheriting the
  // default preset's fields, exactly as before.
  if (raw.preset !== undefined && !hasPreset(raw.preset)) {
    throw new TypeError(`${source}: unknown preset "${raw.preset}" (expected strict|balanced|degen)`);
  }
  const presetKey = raw.preset ?? raw.name;
  const base = hasPreset(presetKey) ? PRESETS[presetKey] : PRESETS[DEFAULT_PRESET];
  const policy = {
    name: typeof raw.name === "string" && raw.name ? raw.name : base.name,
    gates: { ...base.gates },
    signals: { ...base.signals },
    unknown: base.unknown,
  };
  if (raw.gates !== undefined) {
    if (!raw.gates || typeof raw.gates !== "object" || Array.isArray(raw.gates)) {
      throw new TypeError(`${source}: "gates" must be an object`);
    }
    for (const [k, v] of Object.entries(raw.gates)) {
      if (!GATE_KEYS.includes(k)) {
        if (lenient) {
          onWarn(`WARNING: ${source}: unknown gate key "${k}" — that gate rule will not apply; the rest of the policy/preset governs`);
          continue;
        }
        throw new TypeError(`${source}: unknown gate key "${k}"`);
      }
      if (!ACTIONS.has(v)) throw new TypeError(`${source}: gate "${k}" action must be block|warn|allow`);
      policy.gates[k] = v;
    }
  }
  if (raw.signals !== undefined) {
    if (!raw.signals || typeof raw.signals !== "object" || Array.isArray(raw.signals)) {
      throw new TypeError(`${source}: "signals" must be an object`);
    }
    const unknownSignalKeys = Object.keys(raw.signals).filter((k) => !SIGNAL_KEYS.includes(k));
    if (unknownSignalKeys.length) {
      if (lenient) {
        for (const k of unknownSignalKeys) {
          onWarn(`WARNING: ${source}: unknown signals key "${k}" — that signal setting will not apply; the rest of the policy/preset governs`);
        }
      } else if (unknownSignalKeys.length === 1) {
        throw new TypeError(`${source}: unknown signals key "${unknownSignalKeys[0]}"`);
      } else {
        throw new TypeError(`${source}: unknown signals keys ${unknownSignalKeys.map((k) => `"${k}"`).join(", ")}`);
      }
    }
    for (const k of SIGNAL_KEYS) {
      if (raw.signals[k] !== undefined) {
        const v = raw.signals[k];
        if (v !== null && !(typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100)) {
          throw new TypeError(`${source}: signals.${k} must be null or a number 0-100`);
        }
        policy.signals[k] = v;
      }
    }
  }
  if (raw.unknown !== undefined) {
    if (raw.unknown !== "warn" && raw.unknown !== "allow") {
      throw new TypeError(`${source}: "unknown" must be warn|allow`);
    }
    policy.unknown = raw.unknown;
  }
  if (hasPreset(raw.name) && raw.name !== base.name) {
    onWarn(`WARNING: policy name "${raw.name}" matches a preset name but the effective preset is "${base.name}"; the name is a label only`);
  }
  return policy;
}

export function resolvePolicy({ policyObject = null, presetName = null, onWarn = null, lenient = false } = {}) {
  if (policyObject) return validatePolicy(policyObject, "policy file", { onWarn, lenient });
  const name = presetName ?? DEFAULT_PRESET;
  if (!hasPreset(name)) throw new TypeError(`unknown preset "${name}" (expected strict|balanced|degen)`);
  return structuredClone(PRESETS[name]);
}

export async function loadPolicyFile(path, options = {}) {
  const text = await readFile(path, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TypeError(`policy file ${path}: not valid JSON`);
  }
  return validatePolicy(parsed, `policy file ${path}`, options);
}

// ---------------------------------------------------------------------------
// Blacklist: one mint per line; blank lines and #-comments ignored.
// A blacklisted mint BLOCKs under every preset and every policy file.
// ---------------------------------------------------------------------------

export function parseBlacklist(text) {
  const set = new Set();
  for (const line of String(text).split(/\r?\n/)) {
    const mint = line.trim();
    if (mint && !mint.startsWith("#")) set.add(mint);
  }
  return set;
}

export async function loadBlacklistFile(path) {
  return parseBlacklist(await readFile(path, "utf8"));
}

// ---------------------------------------------------------------------------
// Verdict logic
// ---------------------------------------------------------------------------

/**
 * Apply a policy to a frozen-core result.
 * @returns {{decision:"allow"|"warn"|"block", reasons:Array<{type:string,key:string|null,detail:string}>}}
 * Reason order is decision order: blacklist, gates (in gatesFired
 * order), signal (score/band), unknown. The first reason is the "top
 * reason" the one-glance verdict line leads with.
 */
export function evaluateVerdict({ result, policy, blacklisted = false, extraGates = [] }) {
  const reasons = [];
  let decision = "allow";
  const raise = (level) => {
    if (level === "block") decision = "block";
    else if (level === "warn" && decision === "allow") decision = "warn";
  };

  if (blacklisted) {
    reasons.push({ type: "blacklist", key: "blacklist", detail: "Mint is on the buyer's blacklist" });
    raise("block");
  }
  // Additive, OPT-IN extra gates (step 6, §10.2): inputs supplied by
  // the caller OUTSIDE the policy file — currently only the sell
  // probe's blocked result (sellsim.js toGateInput, key
  // "sellProbeBlocked"). POLICY TREATMENT (documented, deliberate):
  // the action is a FIXED documented default ("block" for the sell
  // probe), NOT policy-configurable in contract v1, because contract
  // §6 rejects unknown gate keys in policy files and
  // "sellProbeBlocked" is not one of the six A5 keys. Making it
  // policy-configurable is recorded as a contract-v1.1 proposal in
  // validation/step6-sellsim.md. When `extraGates` is absent or empty
  // this loop never runs and behaviour is exactly the pre-step-6
  // behaviour.
  for (const extra of extraGates ?? []) {
    const action = extra?.action ?? "block";
    if (action === "allow") continue;
    reasons.push({ type: "gate", key: extra.key, detail: extra.detail ?? extra.key });
    raise(action);
  }
  for (const key of result.gatesFired ?? []) {
    const action = policy.gates[key] ?? "block";
    if (action === "allow") continue;
    reasons.push({ type: "gate", key, detail: GATE_LABELS[key] ?? key });
    raise(action);
  }
  const { block_at_score, warn_at_score } = policy.signals;
  if (block_at_score !== null && result.score >= block_at_score) {
    reasons.push({
      type: "signal",
      key: "score",
      detail: `Score ${result.score}/100 (${result.band}) meets the policy block threshold of ${block_at_score}`,
    });
    raise("block");
  } else if (warn_at_score !== null && result.score >= warn_at_score) {
    reasons.push({
      type: "signal",
      key: "score",
      detail: `Score ${result.score}/100 (${result.band}) meets the policy warn threshold of ${warn_at_score}`,
    });
    raise("warn");
  }
  if (policy.unknown === "warn") {
    const unknownFlags = (result.flags ?? []).filter((f) => f.key.includes("unknown"));
    if (unknownFlags.length) {
      reasons.push({
        type: "unknown",
        key: unknownFlags[0].key,
        detail: `Some facts could not be read (${unknownFlags.map((f) => f.key).join(", ")}); unknown is not a pass`,
      });
      raise("warn");
    }
  }
  if (!reasons.length) {
    reasons.push({
      type: "none",
      key: null,
      detail: `No gate fired and score ${result.score}/100 (${result.band}) is below every policy threshold`,
    });
  }
  return { decision, reasons };
}

/**
 * The one-glance verdict line (§10.3): verdict FIRST, then band, then
 * the top reason. FREEZE A6 rule: when the core returns gate "BLOCK"
 * beside a low numeric band, the line leads with BLOCK and names the
 * fired gate reason(s) — it never headlines the low band.
 */
export function formatVerdictLine({ decision, result, reasons }) {
  const verdict = decision.toUpperCase();
  const top = reasons[0];
  if (top && (top.type === "gate" || top.type === "blacklist")) {
    const gateReasons = reasons
      .filter((r) => r.type === "gate" || r.type === "blacklist")
      .map((r) => (r.type === "blacklist" ? "blacklist" : `${r.key}: ${r.detail}`))
      .join("; ");
    return `${verdict} — ${gateReasons} · score ${result.score}/100 · band ${result.band}`;
  }
  if (top && top.type === "signal") {
    // Contract §5 fixed format: DECISION — <top reason> · score <n>/100 · band <band>
    return `${verdict} — ${top.detail} · score ${result.score}/100 · band ${result.band}`;
  }
  if (top && top.type === "unknown") {
    return `${verdict} — ${top.detail} · score ${result.score}/100 · band ${result.band}`;
  }
  // "none" top reason: same §5 format, with the reason's own detail
  // text (not a paraphrase) in the reason position.
  return `${verdict} — ${top ? top.detail : "No gate fired and no policy threshold met"} · score ${result.score}/100 · band ${result.band}`;
}

export const EXIT_CODES = { allow: 0, warn: 0, block: 1, error: 2 };

// ---------------------------------------------------------------------------
// Endpoint classification (honesty fields, §10.4)
// ---------------------------------------------------------------------------

export function classifyEndpoint(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return { host: "(invalid RPC URL)", kind: "invalid" };
  }
  const host = url.host;
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1" || url.hostname === "[::1]") {
    return { host, kind: "local" };
  }
  if (Object.values(PUBLIC_RPC_ENDPOINTS).some((p) => {
    try { return new URL(p).host === host; } catch { return false; }
  })) {
    return { host, kind: "public" };
  }
  const keyed = [...url.searchParams.keys()].some((k) => /api[-_]?key|apikey|key|token/i.test(k));
  return { host, kind: keyed ? "keyed" : "custom" };
}

export const isPublicEndpoint = (endpoint) => classifyEndpoint(endpoint).kind === "public";

// ---------------------------------------------------------------------------
// Typed errors (§10.3 taxonomy)
// ---------------------------------------------------------------------------

export const ERROR_KINDS = ["rate_limited", "rpc_unreachable", "mint_not_found", "public_rpc_refused", "budget_exhausted"];

export class GateError extends Error {
  constructor(kind, message, fix = null) {
    super(message);
    this.name = "GateError";
    this.kind = kind;
    this.fix = fix;
  }
}

/** Map any thrown fetch/score error onto the frozen taxonomy. */
export function toGateError(err) {
  if (err instanceof GateError) return err;
  if (err instanceof InvalidMintAddressError || err?.kind === "invalid-mint-address") {
    // Local input error, detected before any RPC call (contract §8:
    // rpc_unreachable also covers local failures, with the message
    // naming the local cause). The fix must NOT blame the endpoint.
    return new GateError("rpc_unreachable", err.message, "Check the mint address: it must be a base58 string that decodes to exactly 32 bytes. No RPC call was made.");
  }
  if (err instanceof MintNotFoundError || err?.kind === "mint-not-found") {
    return new GateError("mint_not_found", err.message ?? "Mint account not found", "Check the mint address; the account does not exist or is not a mint on this cluster.");
  }
  if (err instanceof RpcError || err?.name === "RpcError") {
    if (err.kind === "rate-limited" || err.status === 429) {
      return new GateError("rate_limited", err.message, "Slow down, or use a keyed RPC endpoint (set LAUNCHGUARD_RPC_MAINNET).");
    }
    return new GateError("rpc_unreachable", err.message, "Check the RPC endpoint is reachable, or set LAUNCHGUARD_RPC_MAINNET to a working endpoint.");
  }
  return new GateError("rpc_unreachable", err?.message ?? String(err), "Check the RPC endpoint is reachable, or set LAUNCHGUARD_RPC_MAINNET to a working endpoint.");
}

function header({ command, mint = null, cluster, started, now, slot = null }) {
  return {
    schema_version: SCHEMA_VERSION,
    command,
    ...(mint ? { mint } : {}),
    cluster,
    elapsed_ms: Math.max(0, Math.round(now() - started)),
    slot,
    data_as_of: new Date(now()).toISOString(),
  };
}

export function buildErrorObject({ command, mint = null, cluster = "mainnet-beta", error, started, now }) {
  return {
    ...header({ command, mint, cluster, started, now }),
    error: { kind: error.kind, message: error.message, ...(error.fix ? { fix: error.fix } : {}) },
  };
}

// ---------------------------------------------------------------------------
// gate command core (transport injectable for offline tests)
// ---------------------------------------------------------------------------

/**
 * Run one gate decision. Returns { output, exitCode, headline } and
 * never throws for expected failures — they become typed error objects.
 * options: { transport, endpoint, cluster, policy, blacklist:Set,
 *            mode:"gate"|"full", budgetMs, now, fetchFacts }
 */
export async function runGate(mint, options = {}) {
  const {
    transport,
    endpoint = null,
    cluster = "mainnet-beta",
    policy = resolvePolicy(),
    policySource = `preset:${policy.name}`,
    blacklist = new Set(),
    mode = "gate",
    budgetMs = GATE_BUDGET_MS,
    now = Date.now,
    fetchFacts = fetchGateFacts,
    extraGates = undefined,
  } = options;
  const started = now();
  const ep = endpoint ?? (transport ? null : safeEndpoint(cluster));
  const epInfo = ep ? classifyEndpoint(ep) : { host: null, kind: "injected-transport" };
  const fail = (error) => ({
    output: buildErrorObject({ command: "gate", mint, cluster, error, started, now }),
    exitCode: EXIT_CODES.error,
    headline: `ERROR — ${error.kind}: ${error.message}`,
  });

  // §10.4 refusal, up front and loud: a --full/deep mode never runs on
  // a public endpoint, and the gate tier itself never runs deep modes
  // (they exceed its 1-round / budget contract — a later step's surface).
  if (mode !== "gate") {
    if (epInfo.kind === "public") {
      return fail(new GateError(
        "public_rpc_refused",
        `Refusing a --full/deep run on the public RPC endpoint (${epInfo.host}): batch and --full scans are refused on public RPC (§10.4), not degraded.`,
        "Set LAUNCHGUARD_RPC_MAINNET to a free keyed endpoint and retry.",
      ));
    }
    return fail(new GateError(
      "budget_exhausted",
      `The gate tier runs one batched round within a ${budgetMs} ms budget; mode "${mode}" is a deep-tier mode and exceeds that budget.`,
      "Run the gate tier for a buy decision; deep/full scans are the deep tier's surface.",
    ));
  }

  let facts;
  try {
    const activeTransport = transport ?? (ep ? createFetchTransport(ep) : undefined);
    facts = await fetchFacts(mint, { transport: activeTransport });
  } catch (err) {
    return fail(toGateError(err));
  }
  const result = scoreMint(facts);
  const blacklisted = blacklist.has(mint);
  const { decision, reasons } = evaluateVerdict({ result, policy, blacklisted, extraGates: extraGates ?? [] });
  const headline = formatVerdictLine({ decision, result, reasons });
  const confidence = assessConfidence(facts);
  const confidenceReasons = [...confidence.reasons];
  if (epInfo.kind === "public") {
    confidenceReasons.push("Facts were read from the public RPC endpoint: rate limits apply and coverage may be reduced; the gate tier is permitted on public RPC (§10.4) but a keyed endpoint is recommended.");
  }
  const elapsed = Math.round(now() - started);
  if (elapsed > budgetMs) {
    // §10.1: over budget, the gate answers with what it has and says so.
    confidenceReasons.push(`Gate run took ${elapsed} ms, over the ${budgetMs} ms budget (§10.1); the verdict is computed from the facts read, and the overrun is reported here rather than hidden.`);
  }
  const output = {
    ...header({ command: "gate", mint, cluster, started, now, slot: facts.slot ?? null }),
    endpoint: epInfo,
    policy: { name: policy.name, source: policySource },
    verdict: { decision, reasons, headline },
    score: result.score,
    band: result.band,
    gate: result.gate,
    gates_fired: result.gatesFired,
    flags: result.flags,
    blacklist: { listed: blacklisted },
    // Additive step-6 field: present ONLY when the caller opted in by
    // passing `extraGates`; absent input leaves the output object
    // byte-identical to the pre-step-6 shape.
    ...(extraGates !== undefined
      ? {
          extra_gates: {
            supplied: extraGates.map((g) => g.key),
            fired: reasons.filter((r) => r.type === "gate" && extraGates.some((g) => g.key === r.key)).map((r) => r.key),
          },
        }
      : {}),
    confidence: {
      level: confidenceReasons.length === confidence.reasons.length ? confidence.level : (confidenceReasons.length <= 1 ? "medium" : "low"),
      reasons: confidenceReasons,
    },
    facts: {
      mint_authority_active: facts.mintAuthorityActive ?? null,
      freeze_authority_active: facts.freezeAuthorityActive ?? null,
      top_holder_pct: facts.topHolderPct ?? null,
      top10_holder_pct: facts.top10HolderPct ?? null,
      holder_count: facts.holderCount ?? null,
      supply_ui: facts.supplyUi ?? null,
      program_id: facts.programId ?? null,
      liquidity_status: facts.liquidity?.status ?? null,
    },
  };
  return { output, exitCode: EXIT_CODES[decision], headline };
}

// Doctor GPA fallback probe (see runDoctor): the guard error class
// that proves the endpoint rejected the cheap probe's SHAPE, not GPA
// itself, and one venue-shaped GPA call identical in shape to the
// gate tier's Raydium query (batchfetch.js LIQUIDITY_VENUES:
// mintOffsets 400/432, dataSize 752; memcmp bytes = the wrapped-SOL
// mint, which real Raydium pools carry in the coin-mint slot, so a
// permitted call returns live pool entries — permission is the
// call's success, not its emptiness).
const GPA_GUARD_ERROR = /too many accounts|getProgramAccountsV2/i;
const GPA_VENUE_PROBE_PARAMS = [
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", // Raydium AMM v4 program
  {
    encoding: "base64",
    dataSlice: { offset: 0, length: 8 },
    filters: [
      { memcmp: { offset: 400, bytes: "So11111111111111111111111111111111111111112" } },
      { dataSize: 752 },
    ],
  },
];

function safeEndpoint(cluster) {
  try {
    return getRpcEndpoint(cluster);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// doctor command core
// ---------------------------------------------------------------------------

/**
 * Probe the configured endpoint and report what each tier costs on it.
 * transport: { call(method, params) }. Never throws for probe failures —
 * they are reported in `checks`.
 */
export async function runDoctor(options = {}) {
  const { transport, endpoint = null, cluster = "mainnet-beta", now = Date.now } = options;
  const started = now();
  const ep = endpoint ?? safeEndpoint(cluster);
  const epInfo = ep ? classifyEndpoint(ep) : { host: null, kind: "injected-transport" };
  const checks = {
    reachable: false,
    endpoint_kind: epInfo.kind,
    rate_limit: { status: "unknown", detail: "Not probed." },
    get_program_accounts_permitted: false,
  };
  let slot = null;
  const probe = async (method, params) => {
    const t0 = now();
    try {
      const value = await transport.call(method, params);
      return { ok: true, value, ms: Math.round(now() - t0) };
    } catch (err) {
      return { ok: false, error: toGateError(err), ms: Math.round(now() - t0) };
    }
  };

  const slotProbe = await probe("getSlot", []);
  if (slotProbe.ok) {
    checks.reachable = true;
    slot = typeof slotProbe.value === "number" ? slotProbe.value : null;
    checks.rate_limit = {
      status: "ok",
      detail: `Probe getSlot answered in ${slotProbe.ms} ms with no rate-limit response. Headroom is not directly measurable; this reports only that the endpoint answered without a 429.`,
    };
  } else {
    checks.rate_limit = {
      status: slotProbe.error.kind === "rate_limited" ? "rate_limited" : "unknown",
      detail: `Probe getSlot failed: ${slotProbe.error.message}`,
    };
  }

  // GPA permission probe: a dataSize-0 filter matches nothing on the
  // System program, so a permitted call returns an empty list cheaply;
  // endpoints that disable GPA answer with an RPC error instead.
  const gpaProbe = await probe("getProgramAccounts", [
    "11111111111111111111111111111111",
    { encoding: "base64", dataSlice: { offset: 0, length: 0 }, filters: [{ dataSize: 0 }] },
  ]);
  checks.get_program_accounts_permitted = gpaProbe.ok;
  if (!gpaProbe.ok && gpaProbe.error && GPA_GUARD_ERROR.test(gpaProbe.error.message ?? "")) {
    // Guarded endpoints (Helius-class) reject the cheap probe itself
    // with a "too many accounts" guard error (-32600): the guard
    // refuses to scan a huge program's account set no matter how
    // selective the filter is, so the rejection says nothing about
    // whether GPA is permitted — the gate's own venue GPA calls
    // succeed on the same endpoint (live evidence, deep-verify
    // improvements run 2026-11-27). Re-probe with one venue-shaped
    // call — the exact shape the gate tier issues (Raydium AMM v4,
    // memcmp on the coin-mint slot, the venue's real dataSize) — and
    // let ITS outcome decide. Any other cheap-probe failure (GPA
    // genuinely disabled, unreachable, rate-limited) stands as-is:
    // no fallback, no extra load.
    const venueProbe = await probe("getProgramAccounts", GPA_VENUE_PROBE_PARAMS);
    checks.get_program_accounts_permitted = venueProbe.ok;
  }

  const pub = epInfo.kind === "public";
  const output = {
    ...header({ command: "doctor", cluster, started, now, slot }),
    endpoint: epInfo,
    checks,
    tiers: {
      gate: {
        calls_per_run: 14,
        rounds: 1,
        runs_on_this_endpoint: true,
        note: !checks.reachable
          ? "Endpoint was not reachable in the probe; gate-tier checks could not be verified."
          : !checks.get_program_accounts_permitted
            ? `getSlot answered in the probe, so core checks ran, while getProgramAccounts was not permitted — liquidity venue discovery is unknown on this endpoint.${pub ? " Expect rate limits under load on public RPC (§10.4)." : ""}`
            : pub
              ? "getSlot and getProgramAccounts succeeded in the probe (public RPC §10.4; expect rate limits under load)."
              : "getSlot and getProgramAccounts succeeded in the probe.",
      },
      deep_scan: {
        calls_per_run: 15,
        rounds: 2,
        runs_on_this_endpoint: checks.get_program_accounts_permitted,
        note: checks.get_program_accounts_permitted
          ? "Standard deep scan is ~2 rounds; venue queries are the slow leg."
          : "Venue queries need getProgramAccounts, which this endpoint did not permit in the probe.",
      },
      batch_and_full: {
        runs_on_this_endpoint: !pub,
        note: pub
          ? "REFUSED on public RPC (§10.4): batch and --full return public_rpc_refused. Set LAUNCHGUARD_RPC_MAINNET to a free keyed endpoint."
          : "Permitted; cost scales with mints scanned (short-TTL fact cache applies in the batch hot loop).",
      },
      watch: {
        calls_per_mint_steady_state: 5,
        runs_on_this_endpoint: !pub,
        note: pub ? "Not recommended on public RPC; use a keyed endpoint." : "Fact-class caching keeps steady-state watch at ~5 calls/mint.",
      },
    },
  };
  const gateSummary = checks.get_program_accounts_permitted
    ? "getSlot + GPA OK"
    : "getSlot OK · liquidity unknown (GPA not permitted)";
  const headline = checks.reachable
    ? `DOCTOR — endpoint ${epInfo.host ?? "(injected)"} (${epInfo.kind}) reachable · slot ${slot ?? "unknown"} · getProgramAccounts ${checks.get_program_accounts_permitted ? "permitted" : "NOT permitted"} · ${gateSummary}${pub ? " · batch/--full REFUSED on public RPC" : ""}`
    : `DOCTOR — endpoint ${epInfo.host ?? "(injected)"} (${epInfo.kind}) NOT reachable: ${checks.rate_limit.detail}`;
  return { output, exitCode: checks.reachable ? 0 : 2, headline };
}
