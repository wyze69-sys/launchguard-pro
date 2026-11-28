# LaunchGuard Pro — Prospective Mini-Cohort RUNBOOK

Step 0c machinery for VALIDATION_PLAN.md §4 Part 2 (Source B, §1.2).
Built 2026-11-27 following the **studio-build** skill. The frozen scoring
core is never edited by this machinery; the tools live outside `src/`.

## Files

| Path | What |
| --- | --- |
| `~/workspace/products/launchguard-pro/cohort-tools/run-cohort.mjs` | Sampler + queue + scorer (the scoring entry point) |
| `~/workspace/products/launchguard-pro/cohort-tools/lib.mjs` | Pure helpers (window, DexScreener/RugCheck parsing) |
| `~/workspace/products/launchguard-pro/cohort-tools/test.mjs` | Unit tests: `node test.mjs` |
| `~/workspace/products/launchguard-pro/cohort-tools/label.mjs` | Production T+7d labelling tool (see "Labelling at T+7 days" below) |
| `~/workspace/products/launchguard-pro/cohort-tools/test-label.mjs` | Labelling unit tests (no network, stubbed fetcher): `node test-label.mjs` |
| `~/workspace/products/launchguard-pro/cohort/state.json` | Queue state — every sampled mint: `queued` / `scored` / `excluded` + skip reason. Nothing is silently dropped. |
| `~/workspace/products/launchguard-pro/cohort/scores.jsonl` | **Append-only** frozen records, one JSON line per scored mint. Never rewrite or delete lines. |
| `~/workspace/products/launchguard-pro/cohort/labels.jsonl` | **Append-only** day-7 labels, one JSON line per labelled mint, written only by `label.mjs`. Never rewrite or delete lines. |
| `~/workspace/products/launchguard-pro/FREEZE.md` | Freeze record for the scoring core |

## Frozen-core check (MANDATORY before any scoring)

```bash
sha256sum ~/workspace/products/launchguard-pro/src/lib/risk.js
# must equal: c0bcc52e91b5e6553b9da6af77c27ed179dc86c04c295c39e9f48e202552b647
```

`run-cohort.mjs` re-verifies this hash itself at startup and aborts on
mismatch. If the hash differs, STOP: a new freeze (new FREEZE.md) is a
separate, coordinator-owned step; do not score against an unverified core.

## Environment

- RPC **only** via the localhost credential proxy (coordinator-owned —
  do not start or stop it):
  `LAUNCHGUARD_RPC_MAINNET=http://127.0.0.1:18777`
- Scratch: `TMPDIR=~/workspace/tmp-lgpro` (`/tmp` is full on this VM).
- All other calls are read-only public GETs: pump.fun frontend API,
  RugCheck summary API, DexScreener token API. No transactions, no
  signing, no publishing, no API keys printed or logged.

## Commands

```bash
cd ~/workspace/products/launchguard-pro/cohort-tools
node test.mjs                                   # helper unit tests
node run-cohort.mjs status                      # counts: state + frozen records
LAUNCHGUARD_RPC_MAINNET=http://127.0.0.1:18777 node run-cohort.mjs once
LAUNCHGUARD_RPC_MAINNET=http://127.0.0.1:18777 node run-cohort.mjs run 55   # loop up to 55 min
```

## How the queue drains

1. **Discover** pages the pump.fun API newest-first
   (`coins?sort=created_timestamp&order=DESC&includeNsfw=false`, no
   market-cap / liquidity / name / social filters — plan §1.2), stepping
   by the returned page length and deduplicating by mint, until a full
   page is older than 75 min + 15 min grace.
2. Coins first seen at age ≤ 75 min enter `state.json` as `queued`
   (with their pump.fun first-observation snapshot, the §V.2 audit
   input). Coins first seen already older are `excluded` with reason
   `aged-out-before-first-observation`.
3. **Score** queued coins whose age is **45–75 min** (target T+60),
   oldest first. Each scoring run: frozen-core `fetchMintFacts` +
   `scoreMint`, then in the same hour a keyless RugCheck summary fetch
   (raw response + `score_normalised`; on failure `rugcheck: null` +
   `rugcheck_error` — the record is never dropped for this) and a
   DexScreener fetch stored as `dexscreener_ref` (price + pool
   liquidity). If no readable DexScreener price/liquidity exists, the
   record gets `label_excluded: true` + `label_exclude_reason` — the
   plan's only allowed exclusion, counted and reported.
4. Queued coins that pass 75 min unscored become `excluded` with reason
   `aged-out-of-window-while-queued`. Unscorable mints (e.g.
   mint-not-found) become `excluded` with the error recorded.
5. `run` mode loops discover → score → sleep-until-next-window-entry
   until **40 records** are frozen or its minute budget ends. Leftover
   `queued` entries stay in `state.json` for the next run to drain
   (they will mostly age out and be marked excluded — that is expected
   accounting, not data loss; a later run samples a fresh window).

## Amendment file (read before labelling)

`cohort/dexscreener_amendments.jsonl` (produced by
`cohort-tools/amend-dexrefs.mjs`) corrects the `dexscreener_ref` /
`label_excluded` fields of the original frozen lines, which were
written by a parser that mismatched the live DexScreener shape
(top-level array, and bonding-curve pairs carry no `liquidity` object
until graduation). `scores.jsonl` itself was **not** rewritten
(append-only). For labelling, use the **latest amendment per mint**
(`amendment_version: 2`): 27 of 40 mints have a readable scoring-time
price reference; 13 are corrected `label_excluded` (no readable price
at scoring time). All 40 corrected references have `liquidity_usd:
null` (ungraduated bonding-curve pairs quote none), so the day-7
went-bad rule applies on the price leg for this cohort, and on the
liquidity leg only where a day-7 pair reports liquidity against a
non-null reference — record which leg fired per mint.

## First run results (2026-11-27, for orientation only — not results)

40/40 target records frozen in one pass, scored at ages 47.8–49.3 min
(the in-window slice available at the sitting; all inside 45–75).
RugCheck fetched 40/40 with `score_normalised`. All 40 scored exactly
60 / HIGH RISK via whale-50 + concentration-90 +
compound-concentration on genuinely tiny holder counts (1–10 token
accounts) — a composition fact about the oldest in-window slice of the
firehose, recorded here so the day-7 report is not surprised by it.
1,002 sampled mints remain `queued` in `state.json`; they age out
unscored and are marked excluded by the next run's pass.

## Labelling at T+7 days — `cohort-tools/label.mjs`

Production labelling tool built 2026-11-28 (closes Lane 5 finding
L5-1; build record:
`~/workspace/products/launchguard-pro/validation/labelling-tool/build-record.md`).

**Do NOT label early, do NOT rescore, do NOT peek for tuning.** The
tool enforces all three: a hard due-date guard, no import of the
frozen core or any RPC, and DexScreener reads only.

```bash
cd ~/workspace/products/launchguard-pro/cohort-tools
node test-label.mjs                 # labelling unit tests (no network)
node label.mjs --dry-run            # print the plan + what would be labelled; writes nothing
node label.mjs                      # label every due record, then print the §3.1 summary
node label.mjs --report             # §3.1 metrics summary only, no labelling
node label.mjs --cohort-dir <path>  # operate on another cohort dir (default: ../cohort, resolved relative to the tool)
```

- **Pre-flight (every mode, before any write):** the cohort dir must
  hold `scores.jsonl` + `dexscreener_amendments.jsonl`, and the frozen
  `risk.js` hash is re-verified against `FROZEN_RISK_SHA256` (the tool
  aborts on mismatch, like the runner). It then prints the plan:
  total records, amendment-excluded count, already-labelled count,
  due count, not-yet-due (pending) count.
- **Due-date guard:** a record is labelled ONLY when
  `scored_at + 7 days <= now`. Not-yet-due records are skipped and
  counted as pending. There is **no** `--force-early` flag and no
  environment override — early labelling is impossible by design, not
  just discouraged.
- **Amendment governance:** references come ONLY from the governing
  amendment per mint in `dexscreener_amendments.jsonl` — highest
  `amendment_version` (a missing field counts as version 1),
  tie-break latest `amended_at`. Its `label_excluded_corrected` and
  `dexscreener_ref_corrected` govern. The superseded
  `dexscreener_ref` / `label_excluded` fields on the frozen lines are
  never used for labelling. Amendment-excluded records are never
  labelled, only counted — even when past due.
- **Rule (plan §0):** keyless DexScreener GET
  (`api.dexscreener.com/tokens/v1/solana/<mint>`, parsed with
  `lib.mjs` `parseDexScreenerRef`, paced ~400 ms). **Went bad** =
  price fell ≥ 90% vs the corrected reference price, **or** pool
  liquidity fell ≥ 90% — the liquidity leg fires only where the
  corrected reference liquidity is non-null AND the day-7 read
  reports liquidity (all 40 corrected references in this cohort have
  `liquidity_usd: null`, so this cohort labels on the price leg). A
  mint whose pair has vanished entirely (no readable pair at day 7)
  counts as went-bad, recorded with leg `vanished-pair`. Every label
  records its leg: `price` | `liquidity` | `vanished-pair` | `none`
  (survived).
- **Output:** append-only `cohort/labels.jsonl`, one line per labelled
  mint: `mint`, `scored_at`, `labelled_at`, `outcome`
  (`went-bad` | `survived`), `leg`, `amendment_version_used`, and the
  evidence numbers used (reference price/liquidity, day-7
  price/liquidity, both drop percentages, day-7 pair address/dex).
  The tool NEVER writes to `scores.jsonl`, `state.json`, or the
  amendments file.
- **Idempotency:** mints already present in `labels.jsonl` are
  skipped; a re-run appends zero lines, so a crashed or partial run
  resumes safely. A per-mint fetch/parse failure is printed as a
  per-mint error, is NOT written as a label line, is never silently
  dropped, and stays retryable on the next run.
- **Metrics summary** (`--report`, and printed after a labelling
  run): counts labelled / amendment-excluded / pending /
  already-labelled; base rate (went-bad ÷ labelled); hit rate and
  false-alarm rate at warned ≥30 and at ≥60, with "warned" taken from
  the FROZEN score in `scores.jsonl` (never rescored); the trivial
  baseline (frozen `facts.mintAuthorityActive` OR
  `facts.freezeAuthorityActive`) hit/false-alarm rates on the same
  labelled set; and the stored RugCheck `score_normalised` reported
  as data only — the plan defines no warned threshold for it, so no
  RugCheck rate is computed or invented. The §3.2 gate table may be
  referenced, but the full gate needs ≥ 100 tokens / ≥ 25 went-bad /
  ≥ 4 sampling windows, so window-1 numbers are a wide-interval
  estimate, not a gate verdict.
- **§V.2 already-collapsed count: NOT PRODUCIBLE for window 1**
  pending the owner's L5-4 decision. The frozen
  `already_collapsed_audit` inputs do not support it and the tool
  does not recompute it; the line is printed as not producible in
  every report until that decision lands.
