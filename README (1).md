# LaunchGuard Pro

**A command-line tool that checks a Solana token for rug-pull risk before you buy it.**

You give it a token mint address. It reads the token's real on-chain data, scores the risk with a fixed rule set, applies your policy, and gives you a verdict — **ALLOW**, **WARN**, or **BLOCK** — with the reasons spelled out. No vibes, no influencer opinions: every number in the report is either read from the chain or honestly marked `unknown`.

It is built for traders who buy new launches (especially pump.fun tokens), where most losses come from tokens that were dangerous from the first minute: mint authority still active, transfers pausable, liquidity fake or unlocked, or a token you can buy but cannot sell.

LaunchGuard Pro is the paid, much deeper successor of the free browser-based LaunchGuard (v0.4.6). The free version checks the basics in a web page; Pro is a Node.js CLI that goes several layers deeper and keeps verifiable evidence of everything it claims.

---

## What it checks

1. **Token control facts** — mint authority, freeze authority, permanent delegate, default-frozen accounts, non-transferable, transfer fees/hooks, Token-2022 extensions. The dangerous ones are *hard gates*: if any is present, the verdict is BLOCK no matter how good everything else looks.
2. **Holder concentration** — whale tiers, top-holder share, compound concentration, with pool-held supply treated honestly (excluded from the "whale" numerator only when the pool's vaults and two-sided depth are actually verified).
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

LaunchGuard Pro is being validated **prospectively**: fresh pump.fun tokens are scored about 60 minutes after launch, the scores are frozen in an append-only file *before* anyone knows the outcome, and each token is labelled 7 days later (price outcome via DexScreener, same-hour RugCheck verdict stored for comparison). The pre-registered pass bar requires at least 100 tokens across at least 4 windows, a hit rate ≥ 50% on tokens that went bad, false alarms ≤ 40%, beating a trivial baseline by ≥ 15 points, and matching or beating RugCheck's hit rate with strictly fewer false alarms. The product gets listed for sale only if it passes (or the owner explicitly overrides in writing). Study data lives in `cohort/` and the labelling tool in `cohort-tools/` — both are append-only by design.

## Project layout

- `src/cli.js` — the entry point and all commands.
- `src/lib/` — the library modules, one responsibility each:
  - *Frozen core (root, never edited):* `risk.js` (scoring), `solana.js` (RPC), `config.js`, `memo.js` (on-chain memo anchors), `report.js` (rendering).
  - *Fact layer:* `batchfetch.js` (batched RPC reads), `factcache.js`, `layouts.js` (account layouts), `pda.js`, `tlv.js` (Token-2022 extension decoding).
  - *Venues & liquidity:* `venues.js`, `depth.js`, `lp.js`.
  - *Scoring & policy:* `gate.js`, `proscore.js` (itemised Pro assessment above the frozen core).
  - *Checks & signals:* `sellsim.js`, `deep.js`, `metadata.js`.
  - *Evidence:* `bundle.js`, `timeline.js`.
  - *Operations:* `batch.js`, `watch.js`.
  - The Pro modules are being grouped into subfolders (`chain/`, `venues/`, `scoring/`, `checks/`, `evidence/`, `ops/`); the frozen core stays at the root.
- `policies/` — the built-in presets (strict / balanced / degen) as policy JSON.
- `docs/JSON_CONTRACT_V1.md` — the frozen output contract.
- `FREEZE.md` — the scoring-core freeze: hashes, the exact change list vs the free scorer, and the ambiguity register (A1–A6) recording how spec gaps were resolved.
- `CHECKPOINT.md` — the build and verification record, step by step.
- `test/` — the test suite (474 tests, Node's built-in runner, no dependencies).
- `cohort/`, `cohort-tools/` — the prospective validation study data and its tools.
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
