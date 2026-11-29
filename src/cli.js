#!/usr/bin/env node
// LaunchGuard Pro CLI — gate tier (LAUNCHGUARD_PRO_PREP.md §10.1/§10.3,
// §10.5 step 3). Commands in this step: `gate`, `doctor`.
// Contract: docs/JSON_CONTRACT_V1.md — stdout is JSON only, always;
// human text goes to stderr (with --human the verdict line leads there).

import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { getRpcEndpoint } from "./lib/config.js";
import { createFetchTransport, fetchDeepFacts } from "./lib/chain/batchfetch.js";
import { scoreMint } from "./lib/risk.js";
import { buildReport, digestReport } from "./lib/report.js";
import {
  buildSharedFundingReport,
  fetchCreatorFacts,
  fetchFirstSlotConcentration,
} from "./lib/checks/deep.js";
import { fetchMetadataFacts } from "./lib/checks/metadata.js";
import { scanVenues } from "./lib/venues/venues.js";
import { buildProAssessment } from "./lib/scoring/proscore.js";
import {
  captureScan,
  serializeBundle,
  bundleFileDigest,
  verifyBundle,
} from "./lib/evidence/bundle.js";
import { runBatch } from "./lib/ops/batch.js";
import { runWatch, sendTestAlert, DEFAULT_STATE_PATH } from "./lib/ops/watch.js";
import { buildTimeline, renderTimelineHtml, TimelineError } from "./lib/evidence/timeline.js";
import { deriveBondingCurveAddress } from "./lib/chain/layouts.js";
import {
  createJupiterClient,
  resolveLargestHolder,
  runSellSimulation,
  toGateInput,
} from "./lib/checks/sellsim.js";
import {
  resolveOutputMode,
  isColorEnabled,
  GLOBAL_HELP,
  formatCommandHelp,
  renderHumanResult,
  formatBatchRowHuman,
  formatBatchSummaryHuman,
  renderHumanError,
  createSpinner,
} from "./lib/ops/cli-ui.js";
import {
  runGate,
  runDoctor,
  resolvePolicy,
  loadPolicyFile,
  loadBlacklistFile,
  GateError,
  buildErrorObject,
  classifyEndpoint,
  toGateError,
  SCHEMA_VERSION,
} from "./lib/scoring/gate.js";

const VALUE_FLAG_KEYS = {
  "--cluster": "cluster",
  "--policy": "policy",
  "--preset": "preset",
  "--blacklist": "blacklist",
  "--sell-gate": "sellGate",
  "--amount": "amount",
  "--deep-budget": "deepBudget",
  "--bundle": "bundle",
  "--concurrency": "concurrency",
  "--cache-ttl": "cacheTtl",
  "--state": "state",
  "--webhook": "webhook",
  "--discord": "discord",
  "--out": "out",
};

const BOOL_FLAG_KEYS = {
  "--human": "human",
  "--json": "json",
  "--lenient": "lenient",
  "--help": "help",
  "-h": "help",
  "--version": "version",
  "--full": "full",
  "--dust": "dust",
  "--deep": "deep",
  "--test-alert": "testAlert",
};

const GLOBAL_VALUE_FLAGS = new Set(["--cluster"]);
const GLOBAL_BOOL_FLAGS = new Set(["--human", "--json", "--lenient", "--help", "-h", "--version"]);

const COMMAND_SPECS = {
  gate: { maxPos: 1, flags: new Set(["--policy", "--preset", "--blacklist", "--sell-gate", "--full"]) },
  sellsim: { maxPos: 1, flags: new Set(["--amount", "--dust"]) },
  scan: { maxPos: 1, flags: new Set(["--deep", "--deep-budget", "--bundle"]) },
  "verify-bundle": { maxPos: 1, flags: new Set() },
  batch: { maxPos: 1, flags: new Set(["--concurrency", "--cache-ttl", "--policy", "--preset", "--blacklist"]) },
  watch: { maxPos: 1, flags: new Set(["--state", "--webhook", "--discord", "--test-alert", "--policy", "--preset", "--blacklist"]) },
  timeline: { maxPos: 1, flags: new Set(["--state", "--out"]) },
  doctor: { maxPos: 0, flags: new Set() },
};

function parseArgs(argv) {
  const args = {
    _: [],
    human: false,
    json: false,
    help: false,
    version: false,
    lenient: false,
    full: false,
    deep: false,
    issues: [],
    unknownFlags: [],
  };
  let i = 0;
  let endOfOptions = false;
  let command = null;

  // Phase 1: allow documented global flags (--cluster, --human, --json, --lenient, --help, -h, --version) before the command.
  while (i < argv.length) {
    const tok = argv[i];
    if (tok === "--") {
      endOfOptions = true;
      i += 1;
      break;
    }
    if (tok === "-h") {
      args.help = true;
      i += 1;
      continue;
    }
    if (!tok.startsWith("--")) {
      command = tok;
      i += 1;
      break;
    }
    if (GLOBAL_BOOL_FLAGS.has(tok)) {
      args[BOOL_FLAG_KEYS[tok]] = true;
      i += 1;
      continue;
    }
    if (tok === "--cluster") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        if (next !== undefined) i += 1; // consume following flag so it cannot self-downgrade
        args.issues.push({ message: 'flag "--cluster" requires a value', flag: tok, kind: "missing-value" });
      } else {
        i += 1;
        args.cluster = next;
      }
      i += 1;
      continue;
    }
    if (Object.hasOwn(VALUE_FLAG_KEYS, tok) || Object.hasOwn(BOOL_FLAG_KEYS, tok)) {
      args.issues.push({
        message: `flag "${tok}" is only allowed after a command`,
        flag: tok,
        kind: "disallowed-flag",
      });
      if (Object.hasOwn(VALUE_FLAG_KEYS, tok)) {
        const next = argv[i + 1];
        if (next !== undefined) i += 1;
      }
    } else {
      args.issues.push({ message: `unknown flag "${tok}"`, flag: tok, kind: "unknown-flag" });
      args.unknownFlags.push(tok);
    }
    i += 1;
  }

  if (endOfOptions && !command && i < argv.length) {
    command = argv[i];
    i += 1;
  }

  if (!command) return args;
  args._.push(command);
  if (command === "help") {
    while (i < argv.length) {
      const tok = argv[i];
      if (tok === "--") {
        endOfOptions = true;
        i += 1;
        continue;
      }
      if (!endOfOptions && (tok === "--help" || tok === "-h")) {
        args.help = true;
      } else if (!endOfOptions && tok === "--version") {
        args.version = true;
      } else if (!endOfOptions && tok === "--human") {
        args.human = true;
      } else if (!endOfOptions && tok === "--json") {
        args.json = true;
      } else {
        args._.push(tok);
      }
      i += 1;
    }
    return args;
  }
  if (!Object.hasOwn(COMMAND_SPECS, command)) {
    if (!endOfOptions) {
      for (let j = i; j < argv.length && argv[j] !== "--"; j++) {
        if (argv[j] === "--human") args.human = true;
        else if (argv[j] === "--json") args.json = true;
        else if (argv[j] === "--help" || argv[j] === "-h") args.help = true;
        else if (argv[j] === "--version") args.version = true;
      }
    }
    return args;
  }

  const spec = COMMAND_SPECS[command];
  let posCount = 0;
  for (; i < argv.length; i++) {
    const tok = argv[i];
    if (!endOfOptions && tok === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && tok === "-h") {
      args.help = true;
      continue;
    }
    if (endOfOptions || !tok.startsWith("--")) {
      if (posCount < spec.maxPos) {
        args._.push(tok);
        posCount += 1;
      } else {
        args.issues.push({
          message: `unexpected positional argument "${tok}" for command "${command}"`,
          kind: "extra-positional",
          token: tok,
        });
      }
      continue;
    }
    if (Object.hasOwn(VALUE_FLAG_KEYS, tok)) {
      const allowed = GLOBAL_VALUE_FLAGS.has(tok) || spec.flags.has(tok);
      const next = argv[i + 1];
      if (!allowed) {
        args.issues.push({ message: `flag "${tok}" is not allowed for command "${command}"`, flag: tok, kind: "disallowed-flag" });
        if (next !== undefined) i += 1;
        continue;
      }
      if (next === undefined || next.startsWith("--")) {
        if (next !== undefined) i += 1; // consume following flag so it cannot self-downgrade
        args.issues.push({ message: `flag "${tok}" requires a value`, flag: tok, kind: "missing-value" });
        continue;
      }
      i += 1;
      args[VALUE_FLAG_KEYS[tok]] = next;
      continue;
    }
    if (Object.hasOwn(BOOL_FLAG_KEYS, tok)) {
      const allowed = GLOBAL_BOOL_FLAGS.has(tok) || spec.flags.has(tok);
      if (!allowed) {
        args.issues.push({ message: `flag "${tok}" is not allowed for command "${command}"`, flag: tok, kind: "disallowed-flag" });
        continue;
      }
      args[BOOL_FLAG_KEYS[tok]] = true;
      continue;
    }
    args.issues.push({ message: `unknown flag "${tok}"`, flag: tok, kind: "unknown-flag" });
    args.unknownFlags.push(tok);
  }
  return args;
}

function formatLenientCliWarning(issue) {
  if (issue.kind === "missing-value") {
    if (issue.flag === "--policy") {
      return 'WARNING: flag "--policy" requires a value — no policy file will be used; the balanced preset applies';
    }
    return `WARNING: flag "${issue.flag}" requires a value — the default setting for "${issue.flag}" will apply`;
  }
  if (issue.kind === "extra-positional") {
    return `WARNING: ${issue.message} — "${issue.token}" will not be scanned or used`;
  }
  if (issue.kind === "disallowed-flag") {
    return `WARNING: ${issue.message} — "${issue.flag}" will not take effect for this command`;
  }
  if (issue.kind === "unknown-flag") {
    return `WARNING: ${issue.message} — "${issue.flag}" will not take effect`;
  }
  return `WARNING: ${issue.message} — this argument will not take effect`;
}

function emit(output, { human = false, headline = null } = {}) {
  if (human && headline) process.stderr.write(headline + "\n");
  process.stdout.write(JSON.stringify(output) + "\n");
}

function emitCommandOutput({ command, output, headline, isHuman, color }) {
  if (!isHuman) {
    process.stdout.write(JSON.stringify(output) + "\n");
    return;
  }
  if (command === "gate" || command === "scan" || command === "sellsim") {
    process.stdout.write(renderHumanResult({ command, output, headline, color }));
    return;
  }
  emit(output, { human: true, headline });
}

const USAGE =
  "launchguard-pro gate <mint> [--policy <file>] [--preset <name>] [--blacklist <file>] [--sell-gate <sellsim-result.json>] [--full] | " +
  "launchguard-pro sellsim <mint> [--amount <raw>] [--dust] | " +
  "launchguard-pro scan <mint> [--deep] [--deep-budget N] [--bundle <file>] | " +
  "launchguard-pro verify-bundle <file> | " +
  "launchguard-pro batch [<file>|--] [--concurrency N] [--cache-ttl <seconds>] [--policy <file>] [--preset <name>] [--blacklist <file>] | " +
  "launchguard-pro watch [<file>|--] [--state <file>] [--webhook <url>] [--discord <url>] [--test-alert] [--policy <file>] [--preset <name>] [--blacklist <file>] | " +
  "launchguard-pro timeline <mint> [--state <file>] [--out <html-file>] | " +
  "launchguard-pro doctor | " +
  "Global flags (all commands): [--cluster <name>] [--human] [--lenient]";

// Mint list for batch/watch: one mint per line from a file, or stdin
// when the argument is "-" or omitted. Blank lines and #-comments
// are ignored (same convention as the blacklist file).
async function readMintList(fileArg) {
  let text;
  if (fileArg === undefined || fileArg === "-") {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    text = Buffer.concat(chunks).toString("utf8");
  } else {
    text = await readFile(fileArg, "utf8");
  }
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

function writeCliWarning(msg) {
  process.stderr.write(`${msg}\n`);
}

function errorExit({ command, knownCommand = null, mint = null, cluster, error, started, human, color = false, isUsageError = false }) {
  const errorObj = buildErrorObject({ command, mint, cluster, error, started, now: Date.now });
  if (human) {
    process.stderr.write(renderHumanError({ command: knownCommand, errorObj, isUsageError, color }));
  } else {
    process.stdout.write(JSON.stringify(errorObj) + "\n");
  }
  return 2;
}

// Steps 7+8 integration: the deep-tier scan. Standard deep facts
// (fetchDeepFacts) scored by the frozen core, plus the Step-7 deep
// signals (deep.js + metadata.js) and the additive proscore
// proAssessment section. schema_version stays "1"; the section
// carries its own kind/version (pro-assessment v1) — the
// conservative option from the open contract proposal, recorded in
// validation/step8-timeline.md. The gate command gains nothing.
async function runDeepScan(mint, { transport, endpoint, cluster, deepBudget, started, preCaptured = null }) {
  const facts = preCaptured ? preCaptured.facts : await fetchDeepFacts(mint, { transport });
  const result = preCaptured ? preCaptured.result : scoreMint(facts);
  const report = preCaptured ? preCaptured.report : buildReport({ mint, cluster, facts, result });
  const digest = preCaptured ? preCaptured.digest : await digestReport(report);

  const deep = {};
  const degraded = (section, err) => ({ error: { kind: toGateError(err).kind, message: err?.message ?? String(err) } });

  let creatorFacts = null;
  try {
    creatorFacts = await fetchCreatorFacts({
      transport,
      mint,
      ...(deepBudget !== undefined ? { creatorTxBudget: deepBudget } : {}),
    });
    deep.creatorFacts = creatorFacts;
  } catch (err) {
    deep.creatorFacts = degraded("creatorFacts", err);
  }

  let fundingCluster = null;
  try {
    let supplyRaw = null;
    try {
      const mintAcc = await transport.call("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
      supplyRaw = mintAcc?.value?.data?.parsed?.info?.supply ?? null;
    } catch { /* supply share degrades to null inside the report */ }
    let curve = null;
    try { curve = deriveBondingCurveAddress(mint).address; } catch { /* not a pump mint */ }
    let venues = null;
    try {
      venues = await scanVenues(mint, {
        transport,
        supplyRaw,
        priceLookup: false,
        includePumpCurve: false,
        paceMs: 0,
      });
    } catch { /* fallback to PROGRAM_OWNERS + direct owner classification */ }
    fundingCluster = await buildSharedFundingReport({
      transport,
      mint,
      holderAccounts: facts.holderAccounts ?? [],
      supplyRaw,
      deployer: creatorFacts?.creator ?? null,
      excludeOwners: curve ? [curve] : [],
      ...(venues ? { venues } : {}),
      ...(deepBudget !== undefined ? { budgetPerOwner: deepBudget } : {}),
    });
    deep.fundingCluster = fundingCluster;
  } catch (err) {
    deep.fundingCluster = degraded("fundingCluster", err);
  }

  let firstSlot = null;
  try {
    firstSlot = await fetchFirstSlotConcentration({ transport, mint });
    deep.firstSlot = firstSlot;
  } catch (err) {
    deep.firstSlot = degraded("firstSlot", err);
  }

  try {
    deep.metadata = await fetchMetadataFacts({ transport, mint });
  } catch (err) {
    deep.metadata = degraded("metadata", err);
  }

  const { proAssessment } = buildProAssessment({
    core: result,
    deepSignals: {
      fundingCluster,
      creatorFacts,
      firstSlot,
    },
  });

  const epInfo = endpoint ? classifyEndpoint(endpoint) : { host: null, kind: "injected-transport" };
  const output = {
    schema_version: SCHEMA_VERSION,
    command: "scan",
    mint,
    cluster,
    elapsed_ms: Date.now() - started,
    slot: report.slot,
    data_as_of: report.observedAt,
    endpoint: epInfo,
    score: result.score,
    band: result.band,
    gate: result.gate,
    gates_fired: result.gatesFired,
    flags: result.flags,
    digest,
    report: { ...report, digest },
    deep,
    proAssessment,
  };
  const headline = formatScanHeadline(result, proAssessment.headline);
  return { output, headline };
}

function formatScanHeadline({ gate, gatesFired, gates_fired, score, band }, tail) {
  if (gate === "BLOCK") {
    const list = Array.isArray(gatesFired) ? gatesFired : Array.isArray(gates_fired) ? gates_fired : [];
    const fired = list.length ? list.join(", ") : "policy-block";
    return `BLOCK — ${fired} · score ${score}/100 · band ${band} · ${tail}`;
  }
  return `SCAN — score ${score}/100 · band ${band} · ${tail}`;
}

async function main(argv) {
  const args = parseArgs(argv);
  const [command, mint] = args._;
  const cluster = args.cluster ?? "mainnet-beta";
  const started = Date.now();
  const mode = resolveOutputMode(argv);
  const isHuman = mode === "human";
  const color = isColorEnabled({ mode });

  if (args.version) {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    process.stdout.write(`launchguard-pro ${pkg.version}\n`);
    return 0;
  }

  if (command === "help") {
    const topic = mint;
    if (!topic) {
      process.stdout.write(GLOBAL_HELP + "\n");
      return 0;
    }
    if (Object.hasOwn(COMMAND_SPECS, topic)) {
      process.stdout.write(formatCommandHelp(topic) + "\n");
      return 0;
    }
    process.stderr.write(`Unknown command: ${topic}\n${GLOBAL_HELP}\n`);
    return 2;
  }

  if (args.help) {
    if (!command) {
      process.stdout.write(GLOBAL_HELP + "\n");
      return 0;
    }
    if (Object.hasOwn(COMMAND_SPECS, command)) {
      process.stdout.write(formatCommandHelp(command) + "\n");
      return 0;
    }
    process.stderr.write(`Unknown command: ${command}\n${GLOBAL_HELP}\n`);
    return 2;
  }

  if (!command) {
    if (isHuman) {
      process.stdout.write(GLOBAL_HELP + "\n");
      return 0;
    }
    const error = new GateError("rpc_unreachable", `Unknown or missing command "". Usage: ${USAGE}`);
    return errorExit({ command: "gate", knownCommand: null, mint: null, cluster, error, started, human: false, color, isUsageError: true });
  }

  if (!Object.hasOwn(COMMAND_SPECS, command)) {
    const error = new GateError("rpc_unreachable", `Unknown or missing command "${command}". Usage: ${USAGE}`);
    return errorExit({ command, knownCommand: null, mint: mint ?? null, cluster, error, started, human: isHuman, color, isUsageError: true });
  }

  if (args.issues.length) {
    if (!args.lenient) {
      const error = new GateError(
        "rpc_unreachable",
        `${args.issues.map((issue) => issue.message).join("; ")}. Usage: ${USAGE}`,
        "Check the command syntax and allowed flags, or pass --lenient to warn and ignore unknown/disallowed items.",
      );
      return errorExit({ command, knownCommand: command, mint: mint ?? null, cluster, error, started, human: isHuman, color, isUsageError: true });
    }
    for (const issue of args.issues) {
      writeCliWarning(formatLenientCliWarning(issue));
    }
  }

  // Step 8 U1: verify-bundle — fully offline, no endpoint resolved.
  if (command === "verify-bundle") {
    const file = mint;
    if (!file) {
      const error = new GateError("rpc_unreachable", "No bundle file given. Usage: launchguard-pro verify-bundle <file>");
      return errorExit({ command, knownCommand: command, cluster, error, started, human: isHuman, color, isUsageError: true });
    }
    let text;
    try {
      text = await readFile(file, "utf8");
    } catch (err) {
      const error = new GateError("rpc_unreachable", `Bundle file could not be read: ${err.message}`, "Pass the path of a bundle file written by `scan --bundle`.");
      return errorExit({ command, knownCommand: command, cluster, error, started, human: isHuman, color });
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      const error = new GateError("rpc_unreachable", `Bundle file is not valid JSON: ${err.message}`, "Pass an unmodified bundle file written by `scan --bundle`.");
      return errorExit({ command, knownCommand: command, cluster, error, started, human: isHuman, color });
    }
    const verdict = await verifyBundle(text);
    const output = {
      schema_version: SCHEMA_VERSION,
      command,
      mint: parsed?.mint ?? null,
      cluster: parsed?.cluster ?? cluster,
      elapsed_ms: Date.now() - started,
      data_as_of: new Date().toISOString(),
      bundle_file: file,
      ...verdict,
    };
    emit(output, {
      human: isHuman,
      headline: verdict.ok
        ? `VERIFY-BUNDLE — OK: report recomputes exactly from the recorded evidence (score ${verdict.recomputedScore}, digest match ${verdict.digestMatch})`
        : `VERIFY-BUNDLE — FAILED: ${verdict.checks.filter((c) => !c.ok).map((c) => c.name).join(", ") || "unknown check"}`,
    });
    return verdict.ok ? 0 : 1;
  }

  // Step 8 U2: timeline — renders the stored watch state, offline.
  if (command === "timeline") {
    if (!mint) {
      const error = new GateError("mint_not_found", "No mint address given. Usage: launchguard-pro timeline <mint> --state <file> [--out <html-file>]");
      return errorExit({ command, knownCommand: command, mint: null, cluster, error, started, human: isHuman, color, isUsageError: true });
    }
    const statePath = args.state ?? DEFAULT_STATE_PATH;
    let state;
    try {
      state = JSON.parse(await readFile(statePath, "utf8"));
    } catch (err) {
      const error = new GateError("rpc_unreachable", `Watch state file could not be read: ${err.message}`, "Pass the state file written by `watch` via --state.");
      return errorExit({ command, knownCommand: command, mint, cluster, error, started, human: isHuman, color });
    }
    let timeline;
    try {
      timeline = buildTimeline(state, mint);
    } catch (err) {
      if (err instanceof TimelineError) {
        const error = new GateError(err.kind, err.message, "Run `watch` over this mint first so its history exists in the state file.");
        return errorExit({ command, knownCommand: command, mint, cluster, error, started, human: isHuman, color });
      }
      throw err;
    }
    const output = {
      schema_version: SCHEMA_VERSION,
      command,
      mint,
      cluster: timeline.cluster,
      elapsed_ms: Date.now() - started,
      data_as_of: timeline.generated_at,
      timeline,
    };
    if (args.out) {
      try {
        await writeFile(args.out, renderTimelineHtml(timeline), "utf8");
        output.html_file = args.out;
      } catch (err) {
        const error = new GateError("rpc_unreachable", `Timeline HTML could not be written: ${err.message}`);
        return errorExit({ command, knownCommand: command, mint, cluster, error, started, human: isHuman, color });
      }
    }
    emit(output, {
      human: isHuman,
      headline: `TIMELINE — ${timeline.report_count} report(s), ${timeline.alerts.filter((a) => a.status === "fired").length} alert(s), ${timeline.gaps.length} gap(s) for ${mint}`,
    });
    return 0;
  }

  let endpoint;
  try {
    endpoint = getRpcEndpoint(cluster);
  } catch (err) {
    const error = new GateError("rpc_unreachable", err.message, "Set LAUNCHGUARD_RPC_MAINNET to an https RPC endpoint (or http on localhost).");
    return errorExit({ command, knownCommand: command, mint: mint ?? null, cluster, error, started, human: isHuman, color });
  }
  const transport = createFetchTransport(endpoint);

  if (command === "doctor") {
    const { output, exitCode, headline } = await runDoctor({ transport, endpoint, cluster });
    emit(output, { human: isHuman, headline });
    return exitCode;
  }

  // Step 6 (§1(b)/§10.2): sell simulation. Read-only — simulation
  // only, nothing is signed or broadcast. Output is the sellsim
  // result object as JSON on stdout; the §A.2 wording leads on
  // stderr with --human.
  if (command === "sellsim") {
    if (!mint) {
      const error = new GateError("mint_not_found", "No mint address given. Usage: launchguard-pro sellsim <mint> [--amount <raw>] [--dust] [--human]");
      return errorExit({ command, knownCommand: command, mint: null, cluster, error, started, human: isHuman, color, isUsageError: true });
    }
    const spinner = isHuman ? createSpinner({ mint }) : { start() {}, stop() {} };
    spinner.start();
    try {
      const { holder, second, decimals, programId, holderSource } = await resolveLargestHolder(mint, { transport });
      if (!holder) {
        spinner.stop();
        const error = new GateError("mint_not_found", `No holder accounts could be read for mint ${mint}; the sell probe needs a largest holder to simulate as.`);
        return errorExit({ command, knownCommand: command, mint, cluster, error, started, human: isHuman, color });
      }
      const result = await runSellSimulation(mint, {
        transport,
        jupiter: createJupiterClient(),
        holder,
        secondHolder: second,
        // §1(b): the probe runs at a SMALL amount. Default = 1 whole
        // token (10^decimals base units) when decimals are known;
        // --amount overrides. Never the holder's full balance.
        amountRaw: args.amount ?? (decimals !== null && decimals !== undefined ? String(10n ** BigInt(decimals)) : undefined),
        decimals,
        tokenProgramId: programId ?? undefined,
        dust: Boolean(args.dust),
        // Item-6 follow-up (repair-cli-holdersource): forward the
        // resolution's holderSource ONLY when it marks a degradation,
        // so a degraded probe result carries the library's `coverage`
        // marking (evidence/coverage fields; the headline wording is
        // untouched). A normal resolution forwards nothing — exactly
        // as before this fix — so the non-degraded output shape stays
        // byte-identical (runSellSimulation emits no coverage key when
        // no holderSource is supplied).
        ...(holderSource?.degraded ? { holderSource } : {}),
      });
      spinner.stop();
      emitCommandOutput({
        command,
        output: { schema_version: SCHEMA_VERSION, command: "sellsim", mint, cluster, elapsed_ms: Date.now() - started, data_as_of: new Date().toISOString(), sell_simulation: result },
        headline: result.wording,
        isHuman,
        color,
      });
      return result.verdict === "failed" && result.sell_block ? 1 : 0;
    } catch (err) {
      spinner.stop();
      const error = toGateError(err);
      return errorExit({ command, knownCommand: command, mint, cluster, error, started, human: isHuman, color });
    }
  }

  // Steps 7+8 integration: deep-tier scan (`scan <mint> --deep`),
  // optionally capturing an evidence bundle (`--bundle <file>`).
  if (command === "scan") {
    if (!mint) {
      const error = new GateError("mint_not_found", "No mint address given. Usage: launchguard-pro scan <mint> --deep [--deep-budget N] [--bundle <file>] [--human]");
      return errorExit({ command, knownCommand: command, mint: null, cluster, error, started, human: isHuman, color, isUsageError: true });
    }
    // §10.4: deep scans refuse up front on a public endpoint.
    if (classifyEndpoint(endpoint).kind === "public") {
      const error = new GateError(
        "public_rpc_refused",
        `Refusing a deep scan on the public RPC endpoint (${classifyEndpoint(endpoint).host}): deep scans are refused on public RPC (§10.4), not degraded.`,
        "Set LAUNCHGUARD_RPC_MAINNET to a free keyed endpoint (e.g. a free Helius key) and retry.",
      );
      return errorExit({ command, knownCommand: command, mint, cluster, error, started, human: isHuman, color });
    }
    let deepBudget;
    if (args.deepBudget !== undefined) {
      deepBudget = Number.parseInt(args.deepBudget, 10);
      if (!Number.isFinite(deepBudget) || deepBudget <= 0) {
        const error = new GateError("rpc_unreachable", `--deep-budget must be a positive integer, got "${args.deepBudget}".`);
        return errorExit({ command, knownCommand: command, mint, cluster, error, started, human: isHuman, color, isUsageError: true });
      }
    }
    const spinner = isHuman ? createSpinner({ mint }) : { start() {}, stop() {} };
    spinner.start();
    try {
      let bundleInfo = null;
      let preCaptured = null;
      if (args.bundle) {
        const { bundle, report, digest, facts, result } = await captureScan({ mint, cluster, transport, tier: "deep" });
        const text = serializeBundle(bundle);
        try {
          await writeFile(args.bundle, text, "utf8");
        } catch (err) {
          spinner.stop();
          const error = new GateError("rpc_unreachable", `Bundle file could not be written: ${err.message}`);
          return errorExit({ command, knownCommand: command, mint, cluster, error, started, human: isHuman, color });
        }
        bundleInfo = { path: args.bundle, digest, file_digest: bundleFileDigest(text), pair_count: bundle.evidence.pairCount };
        if (!args.deep) {
          spinner.stop();
          const output = {
            schema_version: SCHEMA_VERSION,
            command,
            mint,
            cluster,
            elapsed_ms: Date.now() - started,
            slot: report.slot ?? null,
            data_as_of: report.observedAt,
            score: report.score,
            band: report.band,
            digest,
            report,
            bundle: bundleInfo,
          };
          const tail = `bundle written to ${args.bundle} (digest ${digest.slice(0, 12)}…)`;
          emitCommandOutput({ command, output, headline: formatScanHeadline(result, tail), isHuman, color });
          return 0;
        }
        preCaptured = { bundle, report, digest, facts, result };
      }
      const { output, headline } = await runDeepScan(mint, { transport, endpoint, cluster, deepBudget, started, preCaptured });
      if (bundleInfo) output.bundle = bundleInfo;
      spinner.stop();
      emitCommandOutput({ command, output, headline, isHuman, color });
      return 0;
    } catch (err) {
      spinner.stop();
      const error = toGateError(err);
      return errorExit({ command, knownCommand: command, mint, cluster, error, started, human: isHuman, color });
    }
  }

  // Step 9 integration: batch + watch over a mint list (file or stdin).
  if (command === "batch" || command === "watch") {
    let policy;
    let policySource;
    try {
      const policyOpts = { onWarn: writeCliWarning, lenient: args.lenient };
      if (args.policy) {
        policy = await loadPolicyFile(args.policy, policyOpts);
        policySource = `file:${args.policy}`;
      } else {
        policy = resolvePolicy({ presetName: args.preset ?? null, ...policyOpts });
        policySource = `preset:${policy.name}`;
      }
    } catch (err) {
      const error = new GateError("rpc_unreachable", `Policy could not be loaded: ${err.message}`, "Fix the policy file, or omit --policy to use the balanced preset.");
      return errorExit({ command, knownCommand: command, mint: null, cluster, error, started, human: isHuman, color });
    }
    let blacklist = new Set();
    if (args.blacklist) {
      try {
        blacklist = await loadBlacklistFile(args.blacklist);
      } catch (err) {
        const error = new GateError("rpc_unreachable", `Blacklist could not be loaded: ${err.message}`, "Fix the blacklist file (one mint per line), or omit --blacklist.");
        return errorExit({ command, knownCommand: command, mint: null, cluster, error, started, human: isHuman, color });
      }
    }

    if (command === "watch" && args.testAlert) {
      const { alerts, deliveries } = await sendTestAlert({
        ...(args.webhook ? { webhook: args.webhook } : {}),
        ...(args.discord ? { discordWebhook: args.discord } : {}),
      });
      const output = {
        schema_version: SCHEMA_VERSION,
        command,
        mint: null,
        cluster,
        elapsed_ms: Date.now() - started,
        data_as_of: new Date().toISOString(),
        alerts,
        deliveries,
      };
      const channels = Object.keys(deliveries);
      emit(output, {
        human: isHuman,
        headline: channels.length
          ? `TEST ALERT — sent via ${channels.join(", ")}: ${channels.map((c) => `${c} ${deliveries[c].ok ? "ok" : "FAILED"}`).join(", ")}`
          : "TEST ALERT — no delivery channels configured (set --webhook/--discord or the LAUNCHGUARD_TELEGRAM_*/LAUNCHGUARD_DISCORD_WEBHOOK env vars)",
      });
      return 0;
    }

    if (mint === undefined && !(command === "watch" && args.testAlert) && args.unknownFlags.length > 0) {
      const bad = args.unknownFlags[0];
      const error = new GateError(
        "rpc_unreachable",
        `Mint list source "${bad}" was not passed as a positional (use "-- ${bad}" if it is a file); refusing to substitute stdin.`,
        `Pass a readable file (use "-- ${bad}" for dash-prefixed names), or - for stdin.`,
      );
      return errorExit({ command, knownCommand: command, mint: null, cluster, error, started, human: isHuman, color, isUsageError: true });
    }

    let mints;
    try {
      mints = await readMintList(mint);
    } catch (err) {
      const error = new GateError("rpc_unreachable", `Mint list could not be read: ${err.message}`, "Pass a file with one mint per line, or - for stdin.");
      return errorExit({ command, knownCommand: command, mint: null, cluster, error, started, human: isHuman, color });
    }
    if (!mints.length) {
      const error = new GateError("rpc_unreachable", `No mints in the input list. Usage: launchguard-pro ${command} [<file>|-]`);
      return errorExit({ command, knownCommand: command, mint: null, cluster, error, started, human: isHuman, color, isUsageError: true });
    }

    if (command === "batch") {
      let concurrency;
      if (args.concurrency !== undefined) {
        const raw = String(args.concurrency).trim();
        if (!/^[1-9]\d*$/.test(raw)) {
          const error = new GateError("rpc_unreachable", `--concurrency must be a positive integer, got "${args.concurrency}".`);
          return errorExit({ command, knownCommand: command, mint: null, cluster, error, started, human: isHuman, color, isUsageError: true });
        }
        concurrency = Number.parseInt(raw, 10);
      }
      let cacheTtlMs;
      if (args.cacheTtl !== undefined) {
        const raw = String(args.cacheTtl).trim();
        const parsed = Number(raw);
        if (!/^\d+(?:\.\d+)?$/.test(raw) || !Number.isFinite(parsed) || parsed < 0) {
          const error = new GateError("rpc_unreachable", `--cache-ttl must be a non-negative number of seconds, got "${args.cacheTtl}".`);
          return errorExit({ command, knownCommand: command, mint: null, cluster, error, started, human: isHuman, color, isUsageError: true });
        }
        cacheTtlMs = parsed * 1000;
      }
      const result = await runBatch(mints, {
        transport,
        endpoint,
        cluster,
        policy,
        policySource,
        blacklist,
        ...(concurrency !== undefined ? { concurrency } : {}),
        ...(cacheTtlMs !== undefined ? { cacheTtlMs } : {}),
        onOrderedRow: (row) => {
          if (isHuman) {
            process.stdout.write(formatBatchRowHuman(row, { color }) + "\n");
          } else {
            process.stdout.write(JSON.stringify(row) + "\n");
          }
        },
      });
      if (result.error) {
        if (isHuman) {
          process.stderr.write(renderHumanError({ command, errorObj: result.error, isUsageError: false, color }));
        } else {
          process.stdout.write(JSON.stringify(result.error) + "\n");
        }
        return result.exitCode;
      }
      if (isHuman) {
        process.stdout.write(formatBatchSummaryHuman(result.summary) + "\n");
      }
      return result.exitCode;
    }

    // watch: single run; the buyer's cron drives repetition.
    const result = await runWatch(mints, {
      transport,
      endpoint,
      cluster,
      policy,
      blacklist,
      statePath: args.state ?? DEFAULT_STATE_PATH,
      ...(args.webhook ? { webhook: args.webhook } : {}),
      ...(args.discord ? { discordWebhook: args.discord } : {}),
    });
    const output = {
      schema_version: SCHEMA_VERSION,
      command,
      mint: null,
      cluster,
      elapsed_ms: Date.now() - started,
      data_as_of: new Date().toISOString(),
      alerts: result.alerts,
      deliveries: result.deliveries,
      calls_used: result.callsUsed,
      results: result.results.map((r) => ({
        mint: r.mint,
        status: r.status,
        calls_used: r.callsUsed,
        ...(r.pendingCandidates ? { pending_candidates: r.pendingCandidates } : {}),
        ...(r.error ? { error: r.error } : {}),
      })),
      ...(result.error ? { error: result.error } : {}),
    };
    emit(output, { human: isHuman, headline: result.headline });
    return result.exitCode;
  }

  if (!mint) {
    const error = new GateError("mint_not_found", "No mint address given. Usage: launchguard-pro gate <mint> [--policy <file>] [--blacklist <file>] [--human]");
    return errorExit({ command, knownCommand: command, mint: null, cluster, error, started, human: isHuman, color, isUsageError: true });
  }

  let policy;
  let policySource;
  try {
    const policyOpts = { onWarn: writeCliWarning, lenient: args.lenient };
    if (args.policy) {
      policy = await loadPolicyFile(args.policy, policyOpts);
      policySource = `file:${args.policy}`;
    } else {
      policy = resolvePolicy({ presetName: args.preset ?? null, ...policyOpts });
      policySource = `preset:${policy.name}`;
    }
  } catch (err) {
    const error = new GateError("rpc_unreachable", `Policy could not be loaded: ${err.message}`, "Fix the policy file, or omit --policy to use the balanced preset.");
    return errorExit({ command, knownCommand: command, mint, cluster, error, started, human: isHuman, color });
  }

  let blacklist = new Set();
  if (args.blacklist) {
    try {
      blacklist = await loadBlacklistFile(args.blacklist);
    } catch (err) {
      const error = new GateError("rpc_unreachable", `Blacklist could not be loaded: ${err.message}`, "Fix the blacklist file (one mint per line), or omit --blacklist.");
      return errorExit({ command, knownCommand: command, mint, cluster, error, started, human: isHuman, color });
    }
  }

  // Step 6 opt-in (§10.2): --sell-gate <file> carries a sellsim result
  // JSON; only a BLOCKED probe (confirmed-restriction class) becomes
  // a gate input, via sellsim's toGateInput. Absent the flag, runGate
  // is invoked exactly as before step 6.
  let extraGates;
  if (args.sellGate) {
    try {
      const parsed = JSON.parse(await readFile(args.sellGate, "utf8"));
      const sellResult = parsed.sell_simulation ?? parsed;
      // Only a BLOCKED probe supplies a gate input. A fact-only
      // result (success / unknown) must leave `extraGates` UNDEFINED
      // so runGate emits no `extra_gates` key at all — the gate
      // output stays identical to the no-input baseline (deep-verify
      // R3, F4; §10.2 "success -> fact only").
      const gateInput = toGateInput(sellResult);
      if (gateInput) extraGates = gateInput;
    } catch (err) {
      const error = new GateError("rpc_unreachable", `Sell-gate file could not be loaded: ${err.message}`, "Pass a sellsim result JSON (from `launchguard-pro sellsim <mint>`), or omit --sell-gate.");
      return errorExit({ command, knownCommand: command, mint, cluster, error, started, human: isHuman, color });
    }
  }

  const spinner = isHuman ? createSpinner({ mint }) : { start() {}, stop() {} };
  spinner.start();
  let gateRes;
  try {
    gateRes = await runGate(mint, {
      transport,
      endpoint,
      cluster,
      policy,
      policySource,
      blacklist,
      mode: args.full ? "full" : "gate",
      ...(extraGates !== undefined ? { extraGates } : {}),
    });
  } finally {
    spinner.stop();
  }
  const { output, exitCode, headline } = gateRes;
  if (output?.error) {
    if (isHuman) {
      process.stderr.write(renderHumanError({ command, errorObj: output, isUsageError: false, color }));
    } else {
      process.stdout.write(JSON.stringify(output) + "\n");
    }
    return exitCode;
  }
  const hasFloor = output.confidence?.reasons?.some((r) => /Holder count is a floor/i.test(r));
  const humanHeadline = hasFloor ? `${headline} · holder_count is a floor (>=20)` : headline;
  emitCommandOutput({ command, output, headline: humanHeadline, isHuman, color });
  return exitCode;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
})();

if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => {
      const error = new GateError("rpc_unreachable", err?.message ?? String(err));
      process.stdout.write(JSON.stringify(buildErrorObject({ command: "gate", error, started: Date.now(), now: Date.now })) + "\n");
      process.exitCode = 2;
    },
  );
}

export { main, SCHEMA_VERSION };
