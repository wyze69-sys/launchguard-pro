// LaunchGuard Pro — CLI UX helpers (output mode, help, human rendering,
// progress spinner, and ANSI color). Presentation only: never modifies
// scoring, facts, or JSON contract output.

const ANSI = {
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  reset: "\x1b[0m",
};

const BRAILLE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * Resolve output mode deterministically:
 * 1. Last of --human / --json before `--` in argv.
 * 2. LAUNCHGUARD_JSON=1 -> "json"; LAUNCHGUARD_HUMAN=1 -> "human".
 * 3. process.stdout.isTTY -> "human", else "json".
 */
export function resolveOutputMode(argv = [], { env = process.env, isStdoutTTY = Boolean(process.stdout.isTTY) } = {}) {
  let flagMode = null;
  for (const tok of argv) {
    if (tok === "--") break;
    if (tok === "--human") flagMode = "human";
    else if (tok === "--json") flagMode = "json";
  }
  if (flagMode) return flagMode;
  if (env?.LAUNCHGUARD_JSON === "1") return "json";
  if (env?.LAUNCHGUARD_HUMAN === "1") return "human";
  return isStdoutTTY ? "human" : "json";
}

/**
 * Color is enabled iff HUMAN mode AND stdout is a TTY AND NO_COLOR is unset
 * AND TERM is not "dumb".
 */
export function isColorEnabled({ mode, isStdoutTTY = Boolean(process.stdout.isTTY), env = process.env } = {}) {
  if (mode !== "human") return false;
  if (!isStdoutTTY) return false;
  if (env?.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env?.TERM === "dumb") return false;
  return true;
}

function colorVerdictWord(word, color) {
  if (!color || !word) return word;
  const upper = String(word).toUpperCase();
  if (upper === "ALLOW") return `${ANSI.green}${word}${ANSI.reset}`;
  if (upper === "WARN") return `${ANSI.yellow}${word}${ANSI.reset}`;
  if (upper === "BLOCK") return `${ANSI.red}${word}${ANSI.reset}`;
  return word;
}

function colorHeadline(headline, color) {
  if (!color || !headline) return headline;
  return String(headline).replace(/^(ALLOW|WARN|BLOCK)\b/, (m) => colorVerdictWord(m, true));
}

export const GLOBAL_HELP = `LaunchGuard Pro — check a Solana token for rug-pull risk before you buy.

Usage: launchguard-pro <command> [options]

Commands:
  gate <mint>        Verdict for one mint: ALLOW, WARN, or BLOCK (exit 0/1)
  scan <mint>        Full scan of one mint [--deep] [--bundle <file>]
  sellsim <mint>     Simulate selling: can the largest holder actually exit?
  batch <file>       Gate many mints from a file (one per line)
  watch <file>       Re-check mints on an interval, alert on change
  timeline <mint>    Render a watch history as JSON/HTML
  verify-bundle <f>  Re-verify a saved evidence bundle offline
  doctor             Check your setup (RPC, config) and report honestly

Global flags:
  --human            Human-readable output (default on a terminal)
  --json             JSON output (default when piped)
  --cluster <name>   Solana cluster (default mainnet-beta)
  --lenient          Warn instead of failing on unknown flags/policy items
  --help             Show help; use "help <command>" for one command
  --version          Print the version

Examples:
  launchguard-pro gate DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263
  launchguard-pro scan <mint> --deep --bundle evidence.json
  launchguard-pro batch mints.txt --preset strict

Output is JSON with a frozen shape (docs/JSON_CONTRACT_V1.md) when piped,
and a readable summary on a terminal. Exit codes: 0 allow, 1 block,
2 usage/run errors, 3 watch alerts.`;

const GLOBAL_FLAGS_HELP = [
  "  --human                  Human-readable output (default on a terminal)",
  "  --json                   JSON output (default when piped)",
  "  --cluster <name>         Solana cluster (default mainnet-beta)",
  "  --lenient                Warn instead of failing on unknown flags/policy items",
  "  --help, -h               Show help",
  "  --version                Print the version",
];

export const COMMAND_HELP = {
  gate: {
    usage: "launchguard-pro gate <mint> [--policy <file>] [--preset strict|balanced|degen] [--blacklist <file>] [--sell-gate <file>] [--full]",
    summary: "Evaluate a single mint against the frozen scoring core and your policy to produce ALLOW, WARN, or BLOCK.",
    flags: [
      "  --policy <file>          Load a custom policy JSON file",
      "  --preset <name>          Use built-in preset: strict, balanced, or degen",
      "  --blacklist <file>       File of mint addresses to force-BLOCK (one per line)",
      "  --sell-gate <file>       Apply a saved sellsim JSON result as an extra gate",
      "  --full                   Request full-tier mode (rejected by gate tier budget)",
    ],
    examples: [
      "launchguard-pro gate DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
      "launchguard-pro gate <mint> --preset strict --blacklist blocked.txt",
    ],
    note: "Exit codes: 0 for ALLOW/WARN, 1 for BLOCK, 2 for usage/run errors.",
  },
  scan: {
    usage: "launchguard-pro scan <mint> [--deep] [--deep-budget <n>] [--bundle <file>]",
    summary: "Run a deep-tier scan and optionally capture a verifiable offline evidence bundle.",
    flags: [
      "  --deep                   Run deep signals (creator history, funding cluster, first-slot, metadata)",
      "  --deep-budget <n>        Cap per-owner / creator transaction lookup budget",
      "  --bundle <file>          Capture and write a replayable evidence bundle JSON file",
    ],
    examples: [
      "launchguard-pro scan <mint> --deep",
      "launchguard-pro scan <mint> --deep --bundle evidence.json",
    ],
    note: "Deep scans are refused on public RPC endpoints; set LAUNCHGUARD_RPC_MAINNET to a keyed endpoint.",
  },
  sellsim: {
    usage: "launchguard-pro sellsim <mint> [--amount <raw>] [--dust]",
    summary: "Build and simulate a read-only sell transaction for the largest holder to check transferability.",
    flags: [
      "  --amount <raw>           Override sell amount in base token units",
      "  --dust                   Simulate a minimal dust-sized sell amount",
    ],
    examples: [
      "launchguard-pro sellsim <mint>",
      "launchguard-pro sellsim <mint> --amount 1000000",
    ],
    note: "Exit codes: 0 when sell succeeds or is inconclusive, 1 when a sell restriction is confirmed, 2 on errors.",
  },
  batch: {
    usage: "launchguard-pro batch [<file>|-] [--concurrency <n>] [--cache-ttl <seconds>] [--policy <file>] [--preset <name>] [--blacklist <file>]",
    summary: "Run the gate check over a list of mints from a file (one per line) or stdin.",
    flags: [
      "  --concurrency <n>        Number of concurrent mint scans (default 2)",
      "  --cache-ttl <seconds>    Fact cache TTL in seconds (default 60; 0 disables)",
      "  --policy <file>          Load a custom policy JSON file",
      "  --preset <name>          Use built-in preset: strict, balanced, or degen",
      "  --blacklist <file>       File of mint addresses to force-BLOCK (one per line)",
    ],
    examples: [
      "launchguard-pro batch mints.txt --preset strict",
      "launchguard-pro batch - --concurrency 4 < mints.txt",
    ],
    note: "Streams NDJSON in input order when piped, or per-mint summary lines with totals on a terminal.",
  },
  watch: {
    usage: "launchguard-pro watch [<file>|-] [--state <file>] [--webhook <url>] [--discord <url>] [--test-alert] [--policy <file>] [--preset <name>] [--blacklist <file>]",
    summary: "Re-check a list of mints against saved watch state and fire alerts when risk changes.",
    flags: [
      "  --state <file>           Path to persistent watch state JSON file",
      "  --webhook <url>          Webhook URL for JSON alert delivery",
      "  --discord <url>          Discord webhook URL for alert delivery",
      "  --test-alert             Send one synthetic test alert to configured channels",
      "  --policy <file>          Load a custom policy JSON file",
      "  --preset <name>          Use built-in preset: strict, balanced, or degen",
      "  --blacklist <file>       File of mint addresses to force-BLOCK (one per line)",
    ],
    examples: [
      "launchguard-pro watch mints.txt --state watch-state.json",
      "launchguard-pro watch --test-alert --webhook https://example.com/hook",
    ],
    note: "Exit codes: 0 no alerts, 3 alerts fired, 1 all mints errored, 2 usage/public-RPC refusal.",
  },
  timeline: {
    usage: "launchguard-pro timeline <mint> [--state <file>] [--out <html-file>]",
    summary: "Render the stored watch history, alerts, and observation gaps for a mint from a watch state file.",
    flags: [
      "  --state <file>           Path to watch state JSON file",
      "  --out <html-file>        Write a standalone HTML timeline report to <html-file>",
    ],
    examples: [
      "launchguard-pro timeline <mint> --state watch-state.json",
      "launchguard-pro timeline <mint> --state watch-state.json --out timeline.html",
    ],
    note: "Fully offline; reads only the local watch state file.",
  },
  "verify-bundle": {
    usage: "launchguard-pro verify-bundle <file>",
    summary: "Replay a saved evidence bundle offline and verify that the score and digest match.",
    flags: [],
    examples: [
      "launchguard-pro verify-bundle evidence.json",
      "launchguard-pro verify-bundle -- --bundle.json",
    ],
    note: "Exit codes: 0 when all checks pass, 1 when verification fails, 2 on unreadable/invalid JSON.",
  },
  doctor: {
    usage: "launchguard-pro doctor",
    summary: "Probe the configured RPC endpoint and report reachability, latency, and getProgramAccounts support.",
    flags: [],
    examples: [
      "launchguard-pro doctor",
      "launchguard-pro doctor --cluster mainnet-beta",
    ],
    note: "Exit codes: 0 when reachable, 2 on configuration or endpoint errors.",
  },
};

export function formatCommandHelp(command) {
  const entry = COMMAND_HELP[command];
  if (!entry) return null;
  const flagLines = [...entry.flags, ...GLOBAL_FLAGS_HELP];
  return [
    `Usage: ${entry.usage}`,
    "",
    entry.summary,
    "",
    "Flags:",
    ...flagLines,
    "",
    "Examples:",
    ...entry.examples.map((ex) => `  ${ex}`),
    "",
    entry.note,
  ].join("\n");
}

function formatFlagLine(flag) {
  if (!flag || typeof flag !== "object") return String(flag);
  const key = flag.key ?? flag.label ?? "flag";
  const detail = flag.detail ?? flag.label ?? "";
  const pts = typeof flag.points === "number" ? ` (+${flag.points})` : "";
  return detail && detail !== key ? `${key}: ${detail}${pts}` : `${key}${pts}`;
}

export function renderHumanResult({ command, output, headline, color = false } = {}) {
  if (command === "sellsim") {
    const wording = output?.sell_simulation?.wording ?? headline ?? "";
    return `${wording}\n`;
  }

  const lines = [];
  if (headline) {
    lines.push(colorHeadline(headline, color));
  }

  if (command === "gate" || command === "scan") {
    const verdict = output?.verdict?.decision
      ? String(output.verdict.decision).toUpperCase()
      : output?.gate ?? (command === "scan" ? "SCAN" : null);
    if (verdict) lines.push(`Verdict:  ${colorVerdictWord(verdict, color)}`);
    if (typeof output?.score === "number" || output?.band) {
      const scorePart = typeof output?.score === "number" ? `${output.score}/100` : "n/a";
      const bandPart = output?.band ? ` (${output.band})` : "";
      lines.push(`Score:    ${scorePart}${bandPart}`);
    }
    if (output?.mint) lines.push(`Mint:     ${output.mint}`);
    if (output?.cluster) lines.push(`Cluster:  ${output.cluster}`);
    if (typeof output?.elapsed_ms === "number") lines.push(`Elapsed:  ${output.elapsed_ms} ms`);
    if (output?.bundle?.path) lines.push(`Bundle:   ${output.bundle.path}`);

    const reasons = [];
    if (Array.isArray(output?.verdict?.reasons)) {
      for (const r of output.verdict.reasons) {
        if (r?.detail) reasons.push(r.detail);
        else if (r?.key) reasons.push(r.key);
      }
    }
    if (Array.isArray(output?.flags)) {
      for (const f of output.flags) {
        reasons.push(formatFlagLine(f));
      }
    }
    if (reasons.length) {
      lines.push("Reasons / flags:");
      for (const item of reasons) {
        lines.push(`- ${item}`);
      }
    }

    const notes = [];
    if (output?.confidence?.level) {
      notes.push(`Confidence: ${output.confidence.level}`);
    }
    if (Array.isArray(output?.confidence?.reasons)) {
      for (const r of output.confidence.reasons) notes.push(r);
    }
    if (Array.isArray(output?.report?.confidence?.reasons)) {
      for (const r of output.report.confidence.reasons) notes.push(r);
    }
    if (Array.isArray(output?.indeterminateReasons) && output.indeterminateReasons.length) {
      notes.push(`Indeterminate: ${output.indeterminateReasons.join(", ")}`);
    }
    if (output?.proAssessment?.headline && command === "scan") {
      notes.push(`Pro assessment: ${output.proAssessment.headline}`);
    }
    if (notes.length) {
      lines.push("Coverage / notes:");
      for (const n of notes) lines.push(`- ${n}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function formatBatchRowHuman(row, { color = false } = {}) {
  const mint = row?.mint ?? "(unknown)";
  if (row?.error) {
    return `${mint}  ${color ? `${ANSI.red}ERROR${ANSI.reset}` : "ERROR"}  ${row.error.kind ?? "error"}`;
  }
  const decision = row?.verdict?.decision
    ? String(row.verdict.decision).toUpperCase()
    : row?.gate ?? "OK";
  const score = typeof row?.score === "number" ? row.score : "n/a";
  return `${mint}  ${colorVerdictWord(decision, color)}  score ${score}`;
}

export function formatBatchSummaryHuman(summary = {}) {
  const total = summary.total ?? 0;
  const ok = summary.ok ?? 0;
  const errors = summary.errors ?? 0;
  const cacheHits = summary.cache_hits ?? 0;
  const elapsed = typeof summary.elapsed_ms === "number" ? `  elapsed ${summary.elapsed_ms} ms` : "";
  return `Summary: total ${total}, ok ${ok}, errors ${errors}, cache_hits ${cacheHits}${elapsed}`;
}

export function renderHumanError({ command = null, errorObj, isUsageError = false, color = false } = {}) {
  const kind = errorObj?.error?.kind ?? "error";
  const label = isUsageError ? "Usage error" : kind;
  const message = errorObj?.error?.message ?? "Unknown error";
  const prefix = color ? `${ANSI.red}ERROR${ANSI.reset}` : "ERROR";
  const lines = [`${prefix} — ${label}: ${message}`];
  if (errorObj?.error?.fix) {
    lines.push(`Fix: ${errorObj.error.fix}`);
  }
  if (command && Object.hasOwn(COMMAND_HELP, command)) {
    lines.push(`Try: launchguard-pro help ${command}`);
  }
  return `${lines.join("\n")}\n`;
}

export function createSpinner({
  mint,
  stream = process.stderr,
  isTTY = Boolean(process.stderr.isTTY),
  env = process.env,
  intervalMs = 100,
} = {}) {
  const disabled = !isTTY || env?.LAUNCHGUARD_NO_PROGRESS === "1";
  if (disabled) {
    return {
      start() {},
      stop() {},
      isActive: false,
    };
  }
  let timer = null;
  let frame = 0;
  let startedAt = 0;
  let active = false;

  const render = () => {
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    const spin = BRAILLE_FRAMES[frame % BRAILLE_FRAMES.length];
    frame += 1;
    stream.write(`\r\x1b[2K${spin} Checking ${mint}… ${elapsedSec}s`);
  };

  return {
    get isActive() {
      return active;
    },
    start() {
      if (active) return;
      active = true;
      startedAt = Date.now();
      render();
      timer = setInterval(render, intervalMs);
      if (typeof timer.unref === "function") timer.unref();
    },
    stop() {
      if (!active) return;
      active = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      stream.write("\r\x1b[2K");
    },
  };
}
