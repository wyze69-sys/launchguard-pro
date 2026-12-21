<p align="center">
  <img src="assets/banner.webp" alt="LaunchGuard Pro — check a Solana token for rug-pull risk before you buy it" width="100%">
</p>

# LaunchGuard Pro

<p align="center">
  <img src="https://img.shields.io/badge/version-0.1.0-00c853?labelColor=0a0e14" alt="Version 0.1.0">
  <img src="https://img.shields.io/badge/tests-474%20passing-00c853?labelColor=0a0e14" alt="474 tests passing">
  <img src="https://img.shields.io/badge/dependencies-zero-00c853?labelColor=0a0e14" alt="Zero dependencies">
  <img src="https://img.shields.io/badge/chain-Solana-9945FF?labelColor=0a0e14" alt="Solana">
  <img src="https://img.shields.io/badge/status-prospective%20validation-d29922?labelColor=0a0e14" alt="Status: prospective validation">
</p>

**A command-line tool that checks a Solana token for rug-pull risk before you buy it.**

You give it a token mint address. It reads the token's real on-chain data, scores the risk with a fixed rule set, applies your policy, and gives you a verdict — **ALLOW**, **WARN**, or **BLOCK** — with the reasons spelled out. No vibes, no influencer opinions: every number in the report is either read from the chain or honestly marked `unknown`.

**Status: open source, in prospective validation.** The scoring core stays frozen while a pre-registered study runs (see [Validation](#validation-why-the-core-is-frozen)).

| Verdict | Meaning |
|---|---|
| 🟢 **ALLOW** | No risk signals found in what was checked, under your policy. |
| 🟡 **WARN** | Risk signals present — read the reasons before you decide. |
| 🔴 **BLOCK** | A hard gate or your policy says no. The report says exactly why. |

## Quickstart

Requires Node.js (ES modules; there are **no npm dependencies** — the tool uses only Node built-ins).

```bash
git clone https://github.com/wyze69-sys/launchguard-pro.git
cd launchguard-pro
export LAUNCHGUARD_RPC_MAINNET="https://mainnet.helius-rpc.com/?api-key=<your-key>"
node src/cli.js gate DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263   # example mint (BONK)
```

Run `npm link` once if you want the `launchguard-pro` binary used in the command reference below; otherwise every command works as `node src/cli.js …`. A public RPC endpoint is refused by design for batch/watch work — use a real provider key.

It is built for traders who buy new launches (especially pump.fun tokens), where most losses come from tokens that were dangerous from the first minute: mint authority still active, transfers pausable, liquidity fake or unlocked, or a token you can buy but cannot sell.

LaunchGuard Pro is the much deeper successor of the free browser-based LaunchGuard (v0.4.6). The free version checks the basics in a web page; Pro is a Node.js CLI that goes several layers deeper and keeps verifiable evidence of everything it claims.

---

## What it checks

| # | Check | In one line |
|---|---|---|
| 1 | **Token control facts** | Mint/freeze authority, permanent delegate, Token-2022 extensions — the dangerous ones are hard gates. |
| 2 | **Holder concentration** | Whale tiers and top-holder share, with pool-held supply treated honestly. |
| 3 | **Venues and real depth** | Decodes Raydium, Orca, PumpSwap, pump.fun and Meteora pools; measures real quote-side depth from vault balances. |
| 4 | **LP evidence** | Where the LP tokens actually are: burned, locked, plain wallets, or unclassified. |
| 5 | **Sell simulation** | Builds a real sell for the largest holder and simulates it — can you actually get out? |
| 6 | **Deep signals** | Creator history, shared-funding links, first-slot buyers, metadata and social liveness. |
| 7 | **Evidence bundles** | Any scan can be re-verified offline, so a report can be proven untampered. |

The details that matter:

- **Hard gates are absolute.** If a dangerous control fact is present (active mint authority, pausable transfers, …), the verdict is BLOCK no matter how good everything else looks.
- **Pool supply is excluded from the "whale" numerator only when** the pool's vaults and two-sided depth are actually verified — never assumed.
- **Prices are never invented.** If every price source fails, amounts stay in SOL and USD is `unknown`.
- **LP buckets always sum to the real supply** — burned (incinerator), locked (Jupiter Lock, Streamflow, decoded from the locker's own state with expiry respected), plain wallets, or unclassified.
- **Sell simulation is three-state, never blurred:** *confirmed restriction*, *ordinary failure* (e.g. slippage), or *inconclusive*. Nothing is ever broadcast. A round-trip check can even show a loss on a trade the quote claimed was profitable.
- **Deep signals are facts with sources.** The spec deliberately assigns some of them no score weight rather than inventing one.
- **Evidence bundles replay the stored RPC responses** through the real derivation code and recompute the score offline.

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

Output is JSON with a frozen, documented shape ([`docs/JSON_CONTRACT_V1.md`](docs/JSON_CONTRACT_V1.md)) plus a human-readable form. Exit codes are part of the contract (0 allow, 1 block, 2 usage/run errors, 3 watch alerts).

## How it works

```mermaid
flowchart LR
    RPC["Solana RPC"] --> FACT["Fact layer<br/>raw on-chain facts"]
    FACT --> CORE["Frozen scoring core<br/>fixed rules, hash-pinned"]
    CORE --> PRO["Pro assessment<br/>venues · LP · sell-sim · deep signals"]
    PRO --> GATE["Policy gate<br/>your preset or policy file"]
    GATE --> REPORT["Report<br/>ALLOW / WARN / BLOCK + evidence"]
```

Three design rules run through the whole codebase:

- **Facts or `unknown`, never guesses.** If a value cannot be read or derived, the report says so. A missing signal is shown as not-available, never silently treated as zero risk.
- **The scoring core is frozen.** Five modules (`risk.js`, `solana.js`, `config.js`, `memo.js`, `report.js`) are pinned by sha256 in [`FREEZE.md`](FREEZE.md) and are verify-only. They are the exact scorer used by the validation study below, so they do not change mid-study — a defect there is a decision, not a quick edit.
- **Wording is a feature.** Verdicts and failure labels are scoped to exactly what was tested (amount, holder, venue, slot). "Simulation failed" is never printed as "cannot sell" unless the evidence proves a restriction.

## Validation (why the core is frozen)

LaunchGuard Pro is being validated **prospectively**: fresh pump.fun tokens are scored about 60 minutes after launch, the scores are frozen in an append-only file *before* anyone knows the outcome, and each token is labelled 7 days later (price outcome via DexScreener, same-hour RugCheck verdict stored for comparison). The pre-registered pass bar requires at least 100 tokens across at least 4 windows, a hit rate ≥ 50% on tokens that went bad, false alarms ≤ 40%, beating a trivial baseline by ≥ 15 points, and matching or beating RugCheck's hit rate with strictly fewer false alarms. The pass bar was pre-registered before any outcomes were known, and the results will be published either way. Study data lives in `cohort/` and the labelling tool in `cohort-tools/` — both are append-only by design.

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
- `policies/` — the built-in presets (strict / balanced / degen) as policy JSON.
- [`docs/JSON_CONTRACT_V1.md`](docs/JSON_CONTRACT_V1.md) — the frozen output contract.
- [`FREEZE.md`](FREEZE.md) — the scoring-core freeze: hashes, the exact change list vs the free scorer, and the ambiguity register (A1–A6) recording how spec gaps were resolved.
- [`CHECKPOINT.md`](CHECKPOINT.md) — the build and verification record, step by step.
- `test/` — the test suite (474 tests, Node's built-in runner, no dependencies). Run it with `node --test 'test/*.test.js'`.
- `cohort/`, `cohort-tools/` — the prospective validation study data and its tools.
- `validation/` — verification evidence from every review round.

## What this tool is not

- It is **not financial advice** and it never guarantees a token is safe. ALLOW means "no risk signals were found in what was checked", not "this will go up".
- It cannot see off-chain intent: a clean token can still be abandoned, and a dev can hold supply through wallets the tool honestly reports as unclassified.
- It reads Solana only, and sell simulation proves transferability for the tested holder and amount — not for every wallet and every size.

## Status

Open source and in active development. The prospective validation study above is still running; its results will be published here either way.

Questions, or a verdict you think is wrong? Open an issue with the mint and the report — disagreements with evidence are exactly what the validation study needs.

## License

MIT — see [LICENSE](LICENSE). Use it, fork it, build on it.
