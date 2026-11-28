// LaunchGuard Pro — reproducible evidence bundle (LAUNCHGUARD_PRO_PREP.md
// §9 U1, §10.5 step 8).
//
// A bundle is ONE self-describing JSON file that carries everything a
// third party needs to check a LaunchGuard report without trusting
// LaunchGuard and without any network access:
//
//   - the canonical report (report.js shape, digest included),
//   - the rule-set version (the frozen scoring core, identified by the
//     FREEZE.md sha256 of src/lib/risk.js + the freeze date),
//   - every raw RPC request/response pair the scan consumed, grouped
//     per fact, recorded at the transport seam batchfetch already
//     exposes (an injected transport — see createRecordingTransport),
//   - the report digest, and
//   - when the scan's digest was anchored on-chain, the memo anchor
//     fields (transaction signature + exact memo text).
//
// verifyBundle() runs FULLY OFFLINE: it replays the stored responses
// through the SAME derivation code the live path uses (batchfetch's
// exported fetchGateFacts / fetchDeepFacts, fed by a replay transport
// that serves only the recorded pairs and throws on anything else),
// recomputes the score with the frozen scoreMint, rebuilds the report,
// and compares digests three ways: stored report self-digest vs the
// bundle's stored digest vs the digest of the report rebuilt from the
// re-derived facts — plus the memo anchor fields when present.
//
// HONEST LIMIT (§9 U1, accepted): this proves INTEGRITY and
// RECOMPUTATION — that this report follows from this evidence under
// these rules, and (via the anchor) that the digest existed by that
// time. It does NOT prove the RPC responses were authentic: a bundle
// is reproducible evidence, not trustless proof. That limit lives
// here and in the bundle's `about` field — the success headline is
// the result itself: the report recomputes exactly from its evidence.
//
// INTENDED CLI SURFACE (wired by a later integration step; this module
// is the library only and cli.js/gate.js are untouched):
//   scan <mint> --bundle <file>   -> captureScan() + write bundle JSON
//   verify-bundle <file>          -> verifyBundle() verdict JSON;
//                                    exit 0 when verdict.ok, else 1.

import { createHash } from "node:crypto";

import { fetchGateFacts, fetchDeepFacts } from "../chain/batchfetch.js";
import { scoreMint } from "../risk.js";
import {
  buildReport,
  digestReport,
  verifyReport,
  parseMemoFields,
  compareMemoFieldsToReport,
} from "../report.js";

/** Bundle format version. Bump when the bundle shape changes. */
export const BUNDLE_VERSION = 1;

/**
 * The frozen rule set this build verifies against (FREEZE.md,
 * freeze date 2026-11-27). A bundle naming any other rule set fails
 * verification loudly: scores are only comparable under the exact
 * frozen core they were produced with.
 */
export const RULE_SET = Object.freeze({
  name: "launchguard-frozen-core",
  freezeFile: "FREEZE.md",
  freezeDate: "2026-11-27",
  riskJsSha256: "c0bcc52e91b5e6553b9da6af77c27ed179dc86c04c295c39e9f48e202552b647",
});

/** The §9 honest limit, carried on every bundle and verdict. */
export const BUNDLE_ABOUT = Object.freeze({
  proves:
    "Integrity and recomputation: the report in this bundle follows exactly from the recorded RPC evidence under the named frozen rule set, and — when a memo anchor is present — its digest existed on-chain by the anchor time.",
  doesNotProve:
    "The authenticity of the recorded RPC responses. A bundle is reproducible evidence, not trustless proof: verification shows the report follows from this evidence, not that the evidence itself came from the chain.",
});

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function cloneJson(value) {
  if (value === undefined) return undefined;
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(value);
    } catch {
      // fall through to the JSON round-trip
    }
  }
  return JSON.parse(JSON.stringify(value));
}

// Deterministic key for a (method, params) pair: recursively
// key-sorted JSON, so a replay request matches its recorded pair
// regardless of object key insertion order.
function canonicalKey(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalKey).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalKey(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function slotOfResult(result) {
  if (!result || typeof result !== "object") return null;
  if (typeof result.context?.slot === "number") return result.context.slot;
  if (typeof result.absoluteSlot === "number") return result.absoluteSlot;
  return null;
}

/**
 * Which fact group a recorded pair fed. Grouping is by method/params
 * shape only — the same shapes batchfetch issues:
 *   mint-account      getMultipleAccounts([mint], jsonParsed)
 *   mint-account-raw  getMultipleAccounts([mint], base64) — TLV seam
 *   holders           getTokenLargestAccounts
 *   holder-accounts   getMultipleAccounts(holderAddresses, jsonParsed) (deep round 2)
 *   epoch             getEpochInfo
 *   liquidity         getProgramAccounts (venue GPA queries)
 */
export function groupForCall(method, params) {
  if (method === "getMultipleAccounts") {
    const addresses = Array.isArray(params?.[0]) ? params[0] : [];
    const encoding = params?.[1]?.encoding;
    if (addresses.length > 1) return "holder-accounts";
    return encoding === "base64" ? "mint-account-raw" : "mint-account";
  }
  if (method === "getTokenLargestAccounts") return "holders";
  if (method === "getEpochInfo") return "epoch";
  if (method === "getProgramAccounts") return "liquidity";
  return "other";
}

// ---------------------------------------------------------------------------
// Capture — a recording transport at batchfetch's own seam
// ---------------------------------------------------------------------------

/**
 * Wrap any batchfetch transport (the object with call(method, params)
 * that createFetchTransport returns, or any test stub) so every RPC
 * request/response pair the scan consumes is recorded verbatim.
 * batchfetch's public entry points accept an injected transport, so
 * capture needs no change to any existing file: pass
 * `recorder.transport` wherever the scan's transport goes.
 *
 * Failed calls are recorded too ({ error: message }) and rethrown —
 * the live layer's degradation contract depends on seeing the same
 * failures, and replay must reproduce them.
 *
 * @param {object} baseTransport transport with call(method, params)
 * @param {{now?: () => (string|Date)}} [options] injectable clock for tests
 * @returns {{transport: object, pairs: Array}} `pairs` is the live
 *   recorded list (grows as the scan runs; read it after the scan).
 */
export function createRecordingTransport(baseTransport, { now = () => new Date() } = {}) {
  if (!baseTransport || typeof baseTransport.call !== "function") {
    throw new TypeError("bundle: baseTransport with a call(method, params) function is required");
  }
  const pairs = [];
  let seq = 0;
  const stamp = () => {
    const t = now();
    return t instanceof Date ? t.toISOString() : String(t);
  };
  const transport = {
    async call(method, params) {
      const fetchedAt = stamp();
      const recordedParams = cloneJson(params);
      try {
        const result = await baseTransport.call(method, params);
        pairs.push({
          seq: seq++,
          group: groupForCall(method, recordedParams),
          method,
          params: recordedParams,
          result: cloneJson(result),
          error: null,
          slot: slotOfResult(result),
          fetchedAt,
        });
        return result;
      } catch (err) {
        pairs.push({
          seq: seq++,
          group: groupForCall(method, recordedParams),
          method,
          params: recordedParams,
          result: null,
          error: err instanceof Error ? err.message : String(err),
          slot: null,
          fetchedAt,
        });
        throw err;
      }
    },
  };
  return { transport, pairs };
}

// ---------------------------------------------------------------------------
// Bundle assembly
// ---------------------------------------------------------------------------

/**
 * Assemble the bundle object from a finished scan.
 * @param {{report: object, digest: string, pairs: Array,
 *          anchor?: {signature: string, memoText: string}|null,
 *          capturedAt?: string|Date}} args
 *   `report` is the buildReport() object; `digest` its digestReport()
 *   value. The report stored in the bundle carries the digest field.
 */
export function buildBundle({ report, digest, pairs, anchor = null, capturedAt, tier = null }) {
  if (!report || typeof report !== "object" || typeof report.mint !== "string") {
    throw new TypeError("bundle: a report object with a mint is required");
  }
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new TypeError("bundle: digest must be a 64-char lowercase hex sha256");
  }
  if (!Array.isArray(pairs)) throw new TypeError("bundle: pairs must be an array");
  const at =
    capturedAt instanceof Date
      ? capturedAt.toISOString()
      : typeof capturedAt === "string"
        ? capturedAt
        : new Date().toISOString();
  return {
    bundleVersion: BUNDLE_VERSION,
    kind: "launchguard-evidence-bundle",
    about: { ...BUNDLE_ABOUT },
    mint: report.mint,
    cluster: report.cluster ?? null,
    // The scan tier that produced the report ("gate" | "deep"). This
    // cannot be inferred from the pairs alone: a degraded deep scan
    // whose largest-accounts call failed has no round-2 pair, yet its
    // facts carry `holderAccounts: null`, which a gate replay would
    // not reproduce.
    tier,
    capturedAt: at,
    ruleSet: { ...RULE_SET },
    report: { ...cloneJson(report), digest },
    digest,
    anchor: anchor ? { signature: anchor.signature ?? null, memoText: anchor.memoText ?? null } : null,
    evidence: {
      pairCount: pairs.length,
      pairs: cloneJson(pairs),
    },
  };
}

/** Serialize a bundle to the exact bytes of the bundle file. */
export function serializeBundle(bundle) {
  return JSON.stringify(bundle, null, 2) + "\n";
}

/** SHA-256 of a bundle file's bytes (for evidence records). */
export function bundleFileDigest(bundleText) {
  return createHash("sha256").update(String(bundleText), "utf8").digest("hex");
}

/**
 * Run a scan with capture on and return { bundle, report, digest,
 * facts, result } — the whole U1 capture path in one call, over any
 * transport (live fetch transport or a test stub).
 * @param {{mint: string, cluster?: string, transport: object,
 *          tier?: "gate"|"deep",
 *          anchor?: {signature: string, memoText: string}|null,
 *          now?: () => (string|Date)}} args
 */
export async function captureScan({ mint, cluster = "mainnet-beta", transport, tier = "deep", anchor = null, now }) {
  const recorder = createRecordingTransport(transport, now ? { now } : {});
  const fetchFacts = tier === "gate" ? fetchGateFacts : fetchDeepFacts;
  const facts = await fetchFacts(mint, { transport: recorder.transport });
  const result = scoreMint(facts);
  const observedAt = now ? now() : undefined;
  const report = buildReport({ mint, cluster, facts, result, observedAt });
  const digest = await digestReport(report);
  const bundle = buildBundle({
    report,
    digest,
    pairs: recorder.pairs,
    anchor,
    capturedAt: observedAt,
    tier,
  });
  return { bundle, report: bundle.report, digest, facts, result };
}

// ---------------------------------------------------------------------------
// Verification — fully offline replay through the live derivation code
// ---------------------------------------------------------------------------

class MissingEvidenceError extends Error {
  constructor(method) {
    super(`verify-bundle: no recorded pair for replayed call ${method}`);
    this.name = "MissingEvidenceError";
  }
}

/**
 * Build the replay transport for a bundle's recorded pairs. It serves
 * ONLY the recorded results (deep-cloned per call), rethrows recorded
 * errors so the live layer's degradation paths reproduce, and throws
 * MissingEvidenceError for any call the bundle does not contain.
 * It has no network access of any kind — there is no fetch here.
 */
export function createReplayTransport(pairs) {
  const queues = new Map();
  for (const pair of pairs) {
    const key = canonicalKey([pair.method, pair.params]);
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push(pair);
  }
  const missing = [];
  let consumed = 0;
  const transport = {
    async call(method, params) {
      const queue = queues.get(canonicalKey([method, params]));
      if (!queue || queue.length === 0) {
        missing.push({ method, params: cloneJson(params) });
        throw new MissingEvidenceError(method);
      }
      const pair = queue.shift();
      consumed += 1;
      if (pair.error) throw new Error(pair.error);
      return cloneJson(pair.result);
    },
  };
  return {
    transport,
    missing,
    get consumed() {
      return consumed;
    },
    get leftover() {
      let n = 0;
      for (const q of queues.values()) n += q.length;
      return n;
    },
  };
}

/**
 * Verify a bundle fully offline.
 * @param {object|string} bundleOrText the parsed bundle, or its JSON text
 * @returns {Promise<{ok: boolean,
 *   checks: Array<{name: string, ok: boolean, detail: string}>,
 *   recomputedScore: number|null, recomputedBand: string|null,
 *   digestMatch: boolean, anchorMatch: boolean|null}>}
 */
export async function verifyBundle(bundleOrText) {
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
  let bundle = bundleOrText;
  if (typeof bundleOrText === "string") {
    try {
      bundle = JSON.parse(bundleOrText);
    } catch (err) {
      check("bundle-format", false, `bundle is not valid JSON: ${err.message}`);
      return { ok: false, checks, recomputedScore: null, recomputedBand: null, digestMatch: false, anchorMatch: null };
    }
  }

  // -- format -------------------------------------------------------------
  const formatOk =
    bundle &&
    typeof bundle === "object" &&
    bundle.bundleVersion === BUNDLE_VERSION &&
    bundle.kind === "launchguard-evidence-bundle" &&
    bundle.report &&
    typeof bundle.report === "object" &&
    typeof bundle.digest === "string" &&
    Array.isArray(bundle.evidence?.pairs);
  check(
    "bundle-format",
    formatOk,
    formatOk
      ? `bundle format v${BUNDLE_VERSION}, ${bundle.evidence.pairs.length} recorded pair(s)`
      : "bundle is missing required fields (bundleVersion/kind/report/digest/evidence.pairs) or has an unsupported format version",
  );
  if (!formatOk) {
    return { ok: false, checks, recomputedScore: null, recomputedBand: null, digestMatch: false, anchorMatch: null };
  }

  // -- rule-set version -----------------------------------------------------
  const ruleOk =
    bundle.ruleSet?.riskJsSha256 === RULE_SET.riskJsSha256 && bundle.ruleSet?.freezeDate === RULE_SET.freezeDate;
  check(
    "rule-version",
    ruleOk,
    ruleOk
      ? `rule set matches the frozen core (risk.js sha256 ${RULE_SET.riskJsSha256.slice(0, 12)}…, freeze ${RULE_SET.freezeDate})`
      : `rule-version mismatch: bundle names risk.js sha256 ${bundle.ruleSet?.riskJsSha256 ?? "(absent)"} / freeze ${bundle.ruleSet?.freezeDate ?? "(absent)"}, this verifier's frozen core is ${RULE_SET.riskJsSha256} / ${RULE_SET.freezeDate}`,
  );

  // -- stored report self-digest --------------------------------------------
  let selfDigestOk = false;
  try {
    const v = await verifyReport(bundle.report);
    selfDigestOk = v.ok && v.computedDigest === bundle.digest && bundle.report.digest === bundle.digest;
    check(
      "report-digest",
      selfDigestOk,
      selfDigestOk
        ? "the stored report's canonical digest equals the bundle's stored digest"
        : `stored report digest mismatch: recomputed ${v.computedDigest}, report field ${bundle.report.digest ?? "(absent)"}, bundle field ${bundle.digest}`,
    );
  } catch (err) {
    check("report-digest", false, `stored report could not be digested: ${err.message}`);
  }

  // -- replay: re-derive every fact from the stored responses ---------------
  const pairs = bundle.evidence.pairs;
  // Prefer the tier recorded at capture; fall back to the pair-shape
  // heuristic only for bundles that predate the tier field.
  const isDeep =
    bundle.tier === "deep" || (bundle.tier !== "gate" && pairs.some((p) => p.group === "holder-accounts"));
  const replay = createReplayTransport(pairs);
  let rederived = null;
  let replayError = null;
  try {
    rederived = await (isDeep ? fetchDeepFacts : fetchGateFacts)(bundle.report.mint, {
      transport: replay.transport,
    });
  } catch (err) {
    replayError = err;
  }
  const completenessOk = !replayError && replay.missing.length === 0 && replay.leftover === 0;
  check(
    "evidence-completeness",
    completenessOk,
    replayError
      ? `replay failed: ${replayError.message} (${replay.missing.length} call(s) had no recorded pair)`
      : replay.missing.length > 0
        ? `replay requested ${replay.missing.length} call(s) with no recorded pair: ${[...new Set(replay.missing.map((m) => m.method))].join(", ")}`
        : replay.leftover > 0
          ? `${replay.leftover} recorded pair(s) were never consumed by the re-derivation — the evidence does not match the scan that produced this report`
          : `all ${replay.consumed} recorded pair(s) consumed exactly once by the re-derivation`,
  );

  // -- recompute score + rebuilt-report digest --------------------------------
  let recomputedScore = null;
  let recomputedBand = null;
  let rebuiltDigest = null;
  if (rederived) {
    const result = scoreMint(rederived);
    recomputedScore = result.score;
    recomputedBand = result.band;
    const flagKeys = result.flags.map((f) => f.key).sort();
    const scoreOk =
      result.score === bundle.report.score &&
      result.band === bundle.report.band &&
      JSON.stringify(flagKeys) === JSON.stringify([...(bundle.report.flagKeys ?? [])].sort());
    check(
      "score-recompute",
      scoreOk,
      scoreOk
        ? `frozen scoreMint over the re-derived facts reproduces score ${result.score}/100, band ${result.band}, and the stored flag keys exactly`
        : `recomputed score/band/flags (${result.score}/100, ${result.band}, [${flagKeys.join(",")}]) differ from the stored report (${bundle.report.score}/100, ${bundle.report.band}, [${(bundle.report.flagKeys ?? []).join(",")}])`,
    );
    try {
      const rebuilt = buildReport({
        mint: bundle.report.mint,
        cluster: bundle.report.cluster,
        facts: rederived,
        result,
        observedAt: bundle.report.observedAt,
      });
      rebuiltDigest = await digestReport(rebuilt);
    } catch (err) {
      rebuiltDigest = null;
      check("facts-recompute", false, `report could not be rebuilt from the re-derived facts: ${err.message}`);
    }
    if (rebuiltDigest !== null) {
      check(
        "facts-recompute",
        rebuiltDigest === bundle.digest,
        rebuiltDigest === bundle.digest
          ? "the report rebuilt from the re-derived facts digests to the bundle's stored digest — every scored fact reproduces exactly"
          : `rebuilt report digest ${rebuiltDigest} differs from the stored digest ${bundle.digest} — at least one scored fact does not reproduce from the recorded evidence`,
      );
    }
  } else {
    check("score-recompute", false, "no re-derived facts — replay failed (see evidence-completeness)");
    check("facts-recompute", false, "no re-derived facts — replay failed (see evidence-completeness)");
  }

  const digestMatch = Boolean(selfDigestOk && rebuiltDigest !== null && rebuiltDigest === bundle.digest);

  // -- memo anchor --------------------------------------------------------------
  let anchorMatch = null;
  if (bundle.anchor && typeof bundle.anchor.memoText === "string" && bundle.anchor.memoText) {
    const fields = parseMemoFields(bundle.anchor.memoText);
    const mismatches = compareMemoFieldsToReport(fields, bundle.report);
    anchorMatch = Boolean(fields && fields.digest === bundle.digest && mismatches.length === 0);
    check(
      "anchor",
      anchorMatch,
      anchorMatch
        ? `memo anchor fields agree with the report and its digest (signature ${bundle.anchor.signature ?? "(none recorded)"})`
        : `memo anchor mismatch: ${[
            ...(fields?.digest !== bundle.digest
              ? [`memo digest ${fields?.digest ?? "(absent)"} != report digest ${bundle.digest}`]
              : []),
            ...mismatches,
          ].join("; ")}`,
    );
  } else {
    check("anchor", true, "no memo anchor in this bundle — anchor comparison skipped");
  }

  const ok = checks.every((c) => c.ok);
  return { ok, checks, recomputedScore, recomputedBand, digestMatch, anchorMatch };
}
