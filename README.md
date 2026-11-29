# LaunchGuard Pro

**A command-line tool that checks a Solana token for rug-pull risk before you buy it.**

You give it a token mint address. It reads the token's real on-chain data, scores the risk with a fixed rule set, applies your policy, and gives you a verdict — **ALLOW**, **WARN**, or **BLOCK** — with the reasons spelled out. No vibes, no influencer opinions: every number in the report is either read from the chain or honestly marked `unknown`.

It is built for traders who buy new launches (especially pump.fun tokens), where most losses come from tokens that were dangerous from the first minute: mint authority still active, transfers pausable, liquidity fake or unlocked, or a token you can buy but cannot sell.

LaunchGuard Pro is the paid, much deeper successor of the free browser-based LaunchGuard (v0.4.6). The free version checks the basics in a web page; Pro is a Node.js CLI that goes several layers deeper and keeps verifiable evidence of everything it claims.

---

## What it checks

1. **Token control facts** — mint authority, freeze authority, permanent delegate, default-frozen accounts, non-transferable, transfer fees/hooks, Token-2022 extensions. The dangerous ones are *hard gates*: if any is present, the verdict is BLOCK no matter how good everything else looks.
2. **Holder concentration** — measured against the token's float (total supply minus verified bonding-curve inventory): the largest holder, the top 10, and the creator are combined into a single concentration component, so the same supply is never counted twice. Pool-held supply is excluded from the ranking only when the pool is verified, its two-sided depth is at least $10,000, and its LP is locked beyond 7 days; a verified $1,000 exit probe that returns under $800 adds its own flag. When the float cannot be determined, the result says so (indeterminate) instead of guessing.
3. **Venues and real depth** — decodes pools on Raydium (AMM v4, CPMM, CLMM), Orca Whirlpool, PumpSwap, pump.fun bonding curves, and Meteora (DLMM, DAMM v2, DBC), and measures the actual quote-side depth from vault balances. Prices are never invented: if every price source fails, amounts stay in SOL and USD is `unknown`.
4. **LP evidence** — where the LP tokens actually are: burned (incinerator), locked (Jupiter Lock, Streamflow — decoded from the locker's own state, with expiry respected), plain wallets, or unclassified. The buckets always sum to the real supply.
5. **Sell simulation** — the "can I actually get out?" test. It builds a real sell transaction for the largest holder and simulates it (nothing is ever broadcast). Results are three-state and never blurred together: *confirmed restriction*, *ordinary failure* (e.g. slippage), or *inconclusive*. A round-trip check can even show a loss on a trade the quote claimed was profitable.
6. **Deep signals** — creator history (how many tokens this creator launched and what happened to them), shared-funding links between early buyers, first-slot buyer concentration, metadata mutability and social liveness. Reported as facts with sources; the spec deliberately assigns some of them no score weight rather than inventing one.
7. **Evidence bundles** — a scan can be saved as a bundle that anyone can re-verify **offline**: the stored RPC responses are replayed through the real derivation code and the score is recomputed, so a report can be proven untampered (or caught if it was).

## Commands

```
launchguard-pro gate <mint> [--preset strict|balanced|degen] [--policy <file>]
launchguard-pro scan <mint> [--deep] [--bundle <file>]
launchguard-pro sellsim <mint>
launchguard-pro batch <file-of-mints>
launchguard-pro watch <mints...>        # re-checks on an interval, alerts on change
launchguard-pro timeline <state-file>   # renders a watch history as JSON/HTML
launchguard-pro verify-bundle <file>    # offline re-verification of a saved bundle
launchguard-pro doctor                  # checks your setup and reports honestly
```

Output is JSON with a frozen, documented shape (`docs/JSON_CONTRACT_V1.md`) plus a human-readable form. Exit codes are part of the contract (0 allow, 1 block, 2 usage/run errors, 3 watch alerts).

## How it works

```
Solana RPC ──> fact layer ──> frozen scoring core ──> Pro assessment ──> policy gate ──> report
              (raw on-chain    (scoreMint: fixed       (venues, LP,        (your preset
               facts, cached    rules, hash-pinned)     sell-sim, deep      or policy file)
               by class)                                signals)
```

Three design rules run through the whole codebase:

- **Facts or `unknown`, never guesses.** If a value cannot be read or derived, the report says so. A missing signal is shown as not-available, never silently treated as zero risk.
- **The scoring core is frozen.** Five modules (`risk.js`, `solana.js`, `config.js`, `memo.js`, `report.js`) are pinned by sha256 in `FREEZE.md` and are verify-only. They are the exact scorer used by the validation study below, so they do not change mid-study — a defect there is a decision, not a quick edit.
- **Wording is a feature.** Verdicts and failure labels are scoped to exactly what was tested (amount, holder, venue, slot). "Simulation failed" is never printed as "cannot sell" unless the evidence proves a restriction.

## Validation (why the core is frozen)

LaunchGuard Pro is being validated **prospectively** under a pre-registered protocol (study v2, locked 2026-11-28; the full protocol is `study/STUDY-DESIGN-V2.md`). Fresh pump.fun tokens — the first 25 launches of each UTC day across 4 fixed windows (2026-11-30 to 2026-12-03), 100 in total — are scored about 60 minutes after launch, with the verdict, the buyer action it implies, and a same-session RugCheck verdict frozen in append-only files *before* anyone knows the outcome. Every token is also re-scored blind at 12 and 24 hours (a descriptive comparison arm that never affects the verdict) and labelled 7 days later from DexScreener prices and liquidity under a three-valued rule (collapsed / survived / unknown — an outage is never silently scored as either). The pre-registered bars: a hit rate of at least 50% over **all** tokens that went bad (including tokens the scan failed on or could not fully determine), false discoveries at most 40% of warnings, a buyer-cost margin of at least 5 loss points over the best trivial baseline at 3:1 miss-to-alarm costs, at least 80% determinate coverage, and — on the paired subset — a hit rate at least RugCheck's with strictly fewer false discoveries. Unresolved outcomes that could reverse a bar make the result inconclusive rather than passed. The protocol, the frozen core, and every study tool are pinned by SHA-256 in a registration bundle (`study/REGISTRATION.md`) whose hash was published before window 1 in a public GitHub commit (7e276cec in wyze69-sys/launchguard). The product gets listed for sale only if the study meets its pre-registered bars (or the owner explicitly overrides in writing). An earlier pilot cohort (80 tokens, in `cohort/`) is kept as pilot evidence; it is not the listing gate. Study tooling lives in `cohort-tools/` and the v2 study data in `cohort-v2/` — append-only by design.

## Project layout

- `src/cli.js` — the entry point and all commands.
- `src/lib/` — the library modules, one responsibility each:
  - *Frozen core (root, never edited):* `risk.js` (scoring), `solana.js` (RPC), `config.js`, `memo.js` (on-chain memo anchors), `report.js` (rendering).
  - *Fact layer (`chain/`):* `batchfetch.js` (batched RPC reads), `custody.js` (holder classification, curve authentication, pool verification), `factcache.js`, `layouts.js` (account layouts), `pda.js`, `tlv.js` (Token-2022 extension decoding).
  - *Venues & liquidity (`venues/`):* `venues.js`, `depth.js`, `lp.js`.
  - *Scoring & policy (`scoring/`):* `gate.js`, `proscore.js` (itemised Pro assessment above the frozen core).
  - *Checks & signals (`checks/`):* `sellsim.js`, `deep.js`, `metadata.js`.
  - *Evidence (`evidence/`):* `bundle.js`, `timeline.js`.
  - *Operations (`ops/`):* `batch.js`, `watch.js`.
  - The Pro modules are grouped into subfolders (`chain/`, `venues/`, `scoring/`, `checks/`, `evidence/`, `ops/`); the frozen core stays at the root.
- `policies/` — the built-in presets (strict / balanced / degen) as policy JSON.
- `docs/JSON_CONTRACT_V1.md` — the frozen output contract.
- `FREEZE.md` — the scoring-core freeze: hashes, the exact change list vs the free scorer, and the ambiguity register (A1–A6) recording how spec gaps were resolved; it also carries the A-10 wording amendment and the v2 re-freeze amendment (2026-11-28) recording the enhanced core's hashes.
- `CHECKPOINT.md` — the build and verification record, step by step.
- `test/` — the test suite (564 tests, Node's built-in runner, no dependencies).
- `study/` — the locked study v2 protocol and the registration bundle manifest.
- `cohort-v2/` — the v2 study's append-only data (enrollment, scores, horizons, labels).
- `cohort/` — the cancelled pilot cohort (80 records, kept as pilot evidence only).
- `cohort-tools/` — the study tools: the v1 pilot tools plus the v2 collection runner, labeller, analysis, and controls.
- `validation/` — verification evidence from every review round (not in the review zip; available on request).

## Running it

Requires Node.js (ES modules; there are **no npm dependencies** — the tool uses only Node built-ins).

```bash
export LAUNCHGUARD_RPC_MAINNET="https://mainnet.helius-rpc.com/?api-key=<your-key>"
node src/cli.js gate DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263   # BONK: allow, score 6
node --test test/                                                    # run the test suite
```

A public RPC endpoint is refused by design for batch/watch work — use a real provider key.

## What this tool is not

- It is **not financial advice** and it never guarantees a token is safe. ALLOW means "no risk signals were found in what was checked", not "this will go up".
- It cannot see off-chain intent: a clean token can still be abandoned, and a dev can hold supply through wallets the tool honestly reports as unclassified.
- It reads Solana only, and sell simulation proves transferability for the tested holder and amount — not for every wallet and every size.

## Status

In active development and prospective validation (see above). Planned launch price is $99 one-time, including 12 months of updates, listed only after the validation gate passes.
