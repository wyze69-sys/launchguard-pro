// LaunchGuard Pro — study v2 pre-registration controls (Appendix A.6).
//
// Modes:
//   node cohort-tools/controls-v2.mjs record
//   node cohort-tools/controls-v2.mjs check

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

import { scoreMint } from "../src/lib/risk.js";
import {
  FROZEN_RISK_SHA256,
  priceCollapse,
  liquidityCollapse,
  vanishedStatus,
  compositeWentBad,
} from "./lib-v2.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(HERE, "fixtures");
const EXPECTED_PATH = join(FIXTURES_DIR, "expected.json");
const DEFAULT_DATA_DIR = join(HERE, "..", "cohort-v2");
const RISK_PATH = join(HERE, "..", "src", "lib", "risk.js");

export const CONTROL_MINTS = Object.freeze([
  "4wopERxtKHjzaANSywo9BVVycGJ7q7uXJ38Q6EoCpump",
  "EHPugw1ghE46BeySAa7cHvoZHwYometbp1aK1Q7jpump",
  "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
]);

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function writeJsonAtomic(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2));
  renameSync(tmp, filePath);
}

export function verifyFrozenHash(riskPath = RISK_PATH) {
  const h = sha256Hex(readFileSync(riskPath));
  if (h !== FROZEN_RISK_SHA256) {
    throw new Error(
      `FROZEN CORE HASH MISMATCH: got ${h}, expected ${FROZEN_RISK_SHA256}. Aborting controls.`,
    );
  }
  return h;
}

function replayFixture(mint, fixturesDir = FIXTURES_DIR) {
  const filePath = join(fixturesDir, `${mint}.json`);
  const bytes = readFileSync(filePath);
  const parsed = JSON.parse(bytes.toString("utf8"));
  const res = scoreMint(parsed.facts);
  return {
    fixtureSha256: sha256Hex(bytes),
    symbol: parsed.symbol,
    observedAt: parsed.observedAt,
    output: {
      score: res.score,
      band: res.band,
      gate: res.gate ?? null,
      gatesFired: Array.isArray(res.gatesFired) ? [...res.gatesFired] : [],
      flags: Array.isArray(res.flags) ? res.flags : [],
      determinate: Boolean(res.determinate),
      indeterminateReasons: Array.isArray(res.indeterminateReasons)
        ? [...res.indeterminateReasons]
        : [],
    },
  };
}

export function recordControls({
  fixturesDir = FIXTURES_DIR,
  expectedPath = EXPECTED_PATH,
  riskPath = RISK_PATH,
} = {}) {
  const frozenHash = verifyFrozenHash(riskPath);
  const fixtures = {};
  for (const mint of CONTROL_MINTS) {
    const r = replayFixture(mint, fixturesDir);
    fixtures[mint] = {
      fixture_sha256: r.fixtureSha256,
      symbol: r.symbol,
      observedAt: r.observedAt,
      expected: r.output,
    };
  }
  const payload = {
    recorded_at: new Date().toISOString(),
    frozen_risk_sha256: frozenHash,
    fixtures,
  };
  writeJsonAtomic(expectedPath, payload);
  return payload;
}

export function runSyntheticLabelControls() {
  const cases = {};

  // 1. Migration: baseline pool gone, new pool alive at 40% of baseline price -> all false
  {
    const vanished = vanishedStatus({
      baselineLiquidityUsd: 10000,
      followReadable: true,
      followHasLivePool: true,
      venueCheck: { performed: false, livePoolFound: null },
    });
    const price = priceCollapse(1.0, 0.4);
    const liquidity = liquidityCollapse(10000, 8000, vanished);
    const wentBad = compositeWentBad({ price, liquidity, vanished });
    cases.migration = {
      pass: vanished === "false" && price === "false" && liquidity === "false" && wentBad === "false",
      price,
      liquidity,
      vanished,
      wentBad,
    };
  }

  // 2. Disappearance (price + liq gone, DexScreener empty & venueCheck finds no pool) -> vanished true, wentBad true
  {
    const vanished = vanishedStatus({
      baselineLiquidityUsd: 5000,
      followReadable: false,
      followHasLivePool: false,
      venueCheck: { performed: true, livePoolFound: false },
    });
    const price = priceCollapse(0.5, null);
    const liquidity = liquidityCollapse(5000, null, vanished);
    const wentBad = compositeWentBad({ price, liquidity, vanished });
    cases.disappearance = {
      pass: vanished === "true" && price === "unknown" && liquidity === "true" && wentBad === "true",
      price,
      liquidity,
      vanished,
      wentBad,
    };
  }

  // 3. Absent baseline (curve-only or missing baseline) -> price/liquidity unknown, vanished false -> wentBad unknown
  {
    const vanished = vanishedStatus({
      baselineLiquidityUsd: null,
      followReadable: true,
      followHasLivePool: true,
      venueCheck: { performed: false, livePoolFound: null },
    });
    const price = priceCollapse(null, 0.01);
    const liquidity = liquidityCollapse(null, 500, vanished);
    const wentBad = compositeWentBad({ price, liquidity, vanished });
    cases["absent-baseline"] = {
      pass: vanished === "false" && price === "unknown" && liquidity === "unknown" && wentBad === "unknown",
      price,
      liquidity,
      vanished,
      wentBad,
    };
  }

  // 4. Source outage (follow-up unreadable AND RPC venue check failed) -> all unknown
  {
    const vanished = vanishedStatus({
      baselineLiquidityUsd: 5000,
      followReadable: false,
      followHasLivePool: false,
      venueCheck: { performed: false, livePoolFound: null },
    });
    const price = priceCollapse(1.0, null);
    const liquidity = liquidityCollapse(5000, null, vanished);
    const wentBad = compositeWentBad({ price, liquidity, vanished });
    cases["source-outage"] = {
      pass: vanished === "unknown" && price === "unknown" && liquidity === "unknown" && wentBad === "unknown",
      price,
      liquidity,
      vanished,
      wentBad,
    };
  }

  // 5. Vanished with baseline > 0, followReadable true with zero-liquidity pairs, venueCheck false -> vanished true
  {
    const vanished = vanishedStatus({
      baselineLiquidityUsd: 2000,
      followReadable: true,
      followHasLivePool: false,
      venueCheck: { performed: true, livePoolFound: false },
    });
    const price = priceCollapse(1.0, 0.8);
    const liquidity = liquidityCollapse(2000, 0, vanished);
    const wentBad = compositeWentBad({ price, liquidity, vanished });
    cases.vanished = {
      pass: vanished === "true" && price === "false" && liquidity === "true" && wentBad === "true",
      price,
      liquidity,
      vanished,
      wentBad,
    };
  }

  return cases;
}

export function checkControls({
  fixturesDir = FIXTURES_DIR,
  expectedPath = EXPECTED_PATH,
  dataDir = DEFAULT_DATA_DIR,
  riskPath = RISK_PATH,
} = {}) {
  const frozenHash = verifyFrozenHash(riskPath);
  if (!existsSync(expectedPath)) {
    throw new Error(`controls expected file missing: ${expectedPath}. Run 'record' first.`);
  }
  const expectedBytes = readFileSync(expectedPath);
  const expected = JSON.parse(expectedBytes.toString("utf8"));

  const perMint = {};
  let mintsOk = expected.frozen_risk_sha256 === frozenHash;
  for (const mint of CONTROL_MINTS) {
    const r = replayFixture(mint, fixturesDir);
    const exp = expected.fixtures?.[mint];
    const hashMatch = Boolean(exp && exp.fixture_sha256 === r.fixtureSha256);
    const outputMatch = Boolean(
      exp && JSON.stringify(exp.expected) === JSON.stringify(r.output),
    );
    const pass = hashMatch && outputMatch && expected.frozen_risk_sha256 === frozenHash;
    if (!pass) mintsOk = false;
    perMint[mint] = {
      pass,
      hashMatch,
      outputMatch,
      actual: {
        score: r.output.score,
        band: r.output.band,
        gate: r.output.gate,
        determinate: r.output.determinate,
      },
    };
  }

  const labelCases = runSyntheticLabelControls();
  const labelsOk = Object.values(labelCases).every((c) => c.pass);
  const result = {
    at: new Date().toISOString(),
    overall: mintsOk && labelsOk ? "pass" : "fail",
    frozen_risk_sha256: frozenHash,
    expected_json_sha256: sha256Hex(expectedBytes),
    perMint,
    labelCases,
  };
  writeJsonAtomic(join(dataDir, "controls-result.json"), result);
  return result;
}

export async function runControlsCli(argv = process.argv.slice(2), deps = {}) {
  const mode = argv[0] ?? "check";
  if (mode === "record") {
    const payload = recordControls(deps);
    console.log(JSON.stringify(payload, null, 2));
    return payload;
  }
  if (mode === "check") {
    const res = checkControls(deps);
    console.log(JSON.stringify(res, null, 2));
    if (res.overall !== "pass") process.exitCode = 1;
    return res;
  }
  throw new Error(`unknown mode: ${mode}`);
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  runControlsCli().catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
  });
}
