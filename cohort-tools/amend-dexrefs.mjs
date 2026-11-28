// One-off amendment pass (2026-11-27): the first 40 frozen records were
// written with a DexScreener parser that expected { pairs: [...] } while
// the live tokens/v1 endpoint returns a top-level array — so every
// record was marked label_excluded. scores.jsonl is append-only and is
// NOT rewritten. This script re-fetches DexScreener for each frozen mint
// (still within the scoring hour) with the fixed parser and writes the
// corrected references to cohort/dexscreener_amendments.jsonl, which
// supersedes the dexscreener_ref / label_excluded fields of the original
// lines for the T+7d labelling step. See RUNBOOK.md.
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseDexScreenerRef } from "./lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const COHORT = join(HERE, "..", "cohort");
const scores = readFileSync(join(COHORT, "scores.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
// Amendment v2 (final): v1 entries used a parser that also required a
// liquidity field; live evidence shows pump.fun bonding-curve pairs
// carry priceUsd but no liquidity object until graduation, so v2
// requires a readable PRICE only (liquidity recorded when present).
// Labelling uses the LATEST amendment per mint.
const amended = new Set();

for (const rec of scores) {
  if (amended.has(rec.mint)) continue;
  let raw = null, error = null;
  try {
    const res = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${rec.mint}`, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    raw = await res.json();
  } catch (e) { error = String(e?.message ?? e); }
  const ref = parseDexScreenerRef(raw);
  const amendment = {
    mint: rec.mint,
    amendment_version: 2,
    amends_scored_at: rec.scored_at,
    amended_at: new Date().toISOString(),
    reason: "original record used a DexScreener parser expecting {pairs:[...]}; live tokens/v1 returns a top-level array. v1 amendments additionally required a liquidity field, but pump.fun bonding-curve pairs carry priceUsd with no liquidity object until graduation; v2 requires a readable price only. Original line in scores.jsonl is unchanged (append-only).",
    fetch_error: error,
    dexscreener_ref_corrected: {
      price_usd: ref.priceUsd, liquidity_usd: ref.liquidityUsd,
      pair_address: ref.pairAddress, dex_id: ref.dexId,
    },
    label_excluded_corrected: !ref.readable,
    label_exclude_reason_corrected: ref.readable ? null
      : "no readable DexScreener price at scoring time (pair absent, or pair carries no priceUsd field)",
  };
  appendFileSync(join(COHORT, "dexscreener_amendments.jsonl"), JSON.stringify(amendment) + "\n");
  console.log(rec.mint, "readable=", ref.readable, "price=", ref.priceUsd, "liq=", ref.liquidityUsd);
}
console.log("amendments done");
