// LaunchGuard Pro — study v2 §13 analysis CLI (thin wrapper around analyzeStudy).
//
// Usage:
//   node cohort-tools/analyze-v2.mjs [--data-dir <path>]

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

import { FROZEN_RISK_SHA256, analyzeStudy } from "./lib-v2.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = join(HERE, "..", "cohort-v2");
const RISK_PATH = join(HERE, "..", "src", "lib", "risk.js");

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function readJsonl(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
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
      `FROZEN CORE HASH MISMATCH: got ${h}, expected ${FROZEN_RISK_SHA256}. Aborting.`,
    );
  }
  return h;
}

export function runAnalyzeV2({
  dataDir = DEFAULT_DATA_DIR,
  riskPath = RISK_PATH,
} = {}) {
  verifyFrozenHash(riskPath);
  const scoresPath = join(dataDir, "scores.jsonl");
  const labelsPath = join(dataDir, "labels.jsonl");
  const horizonsPath = join(dataDir, "horizons.jsonl");
  const controlsPath = join(dataDir, "controls-result.json");
  const analysisPath = join(dataDir, "analysis.json");

  const enrollees = readJsonl(scoresPath);
  const labels = readJsonl(labelsPath);
  const horizons = readJsonl(horizonsPath);
  const controls = existsSync(controlsPath)
    ? JSON.parse(readFileSync(controlsPath, "utf8"))
    : null;

  const report = {
    generated_at: new Date().toISOString(),
    frozen_risk_sha256: FROZEN_RISK_SHA256,
    ...analyzeStudy({ enrollees, labels, controls, horizons }),
  };

  writeJsonAtomic(analysisPath, report);
  return report;
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  try {
    const idx = process.argv.indexOf("--data-dir");
    const dataDir = idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : DEFAULT_DATA_DIR;
    const out = runAnalyzeV2({ dataDir });
    console.log(JSON.stringify(out, null, 2));
  } catch (err) {
    console.error(err?.message ?? err);
    process.exit(1);
  }
}
