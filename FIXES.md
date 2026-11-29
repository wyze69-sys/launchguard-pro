# Audit Fixes Report (`FIXES.md`)

All approved verified findings from `REVIEW_FINDINGS.md` (Parts **A1** through **A8**) have been implemented, regression-tested, verified against the full Windows suite, and pushed to `origin/main` in ordered commits.

Excluded / out-of-scope items remain untouched per approval scope:
- `#8` claim 2 (`computeMetrics` `warned` score-only definition in `cohort-tools/label.mjs`)
- `#25` part 1 (`CHECKPOINT.md` historical build-log paths)
- `#19` (`src/lib/ops/batch.js` — unapproved)
- Frozen scoring/core files (`src/lib/risk.js`, `src/lib/solana.js`, `src/lib/config.js`, `src/lib/memo.js`, `src/lib/report.js`)
- Cohort study files (`cohort/*`), `docs/JSON_CONTRACT_V1.md` frozen output key sets, and Meteora DAMM v2 / DBC pool handling (`#12`)

---

## Commit History (Ordered A1 → A8)

| Part | Commit | Findings |
|---|---|---|
| Baseline | `7a7e425` | Original flat layout (Windows baseline: 447 pass / 27 fail of 474) |
| Reorg | `d4ef56e` | Moved `src/lib/` modules into subfolders + updated relative imports |
| Audit | `b4ea79b` | Added `REVIEW_FINDINGS.md` |
| **A1** | `e455c40` | `#1`, `#2` — Windows CLI entry point & test path |
| **A2** | `4e5795f` | `#5`, `#17(1)`, `#17(2)`, `#17(3)`, `#18` — Watch & timeline correctness |
| **A3** | `d4c268e` | `#3`, `#4`, `#10`, `#16`, `#23` — LP evidence accuracy & safety |
| **A4** | `19c6c3e` | `#6`, `#9`, `#20` — Sell simulation & CLI error mapping |
| **A5** | `a2ea2ce` | `#7`, `#11`, `#12`, `#22` — Deep signals, metadata, & venues exclusion |
| **A6** | `f3390b7` | `#13`, `#14`, `#15`, `#21`, `#24`, `#25(2)` — Gate, proscore, depth/venues, CLI |
| **A7** | `7b508b8` | `#8` claim 1 — Cohort unamended record fallback |
| **A8** | `d4576d0` | Rename `README (1).md` → `README.md` |

---

## Findings Breakdown

### Part A1 — Windows Entry Point (`e455c40`)

- **#1 (critical): Windows main-guard in `src/cli.js`**
  - **Changed:** `src/cli.js` — imported `realpathSync` (`node:fs`) and `pathToFileURL` (`node:url`); replaced `import.meta.url === \`file://\${process.argv[1]}\`` with `pathToFileURL(realpathSync(process.argv[1])).href` (guarded for missing `argv[1]`, with fallback to `pathToFileURL(process.argv[1]).href`).
  - **Regression test & before/after:** Existing CLI subprocess tests across `test/*.test.js` (`26` CLI subprocess failures pre-fix + manual lowercase-drive invocation `node d:\PROJECT\launchguard-pro\src\cli.js`). Before: CLI exited `0` with empty stdout (`27` Windows failures including `#2`); After: CLI executes commands on Windows (`0` failures across all `474` baseline tests).

- **#2 (minor, test-only): `.pathname` Windows drive-letter path bug**
  - **Changed:** `test/step6-sellsim.test.js` (~line 1002) — replaced `new URL("../src/cli.js", import.meta.url).pathname` with `fileURLToPath(new URL("../src/cli.js", import.meta.url))`.
  - **Regression test & before/after:** `test/step6-sellsim.test.js` (`CLI sellsim`). Before: spawned `\D:\PROJECT\...` -> `ENOENT`; After: passes cleanly (`474/474`).

---

### Part A2 — Watch & Timeline Correctness (`4e5795f`)

- **#5 (critical): `steadyStateScan` re-extracts mutable Token-2022 extension state**
  - **Changed:** `src/lib/chain/batchfetch.js` (exported `extractParsedExtensions(parsedInfo, owner, currentEpoch)` wrapping `normalizeParsedInfo` + `extractExtensions` + `scaledUiFromParsedState`), `src/lib/ops/watch.js` (`steadyStateScan` re-extracts fresh `extensions` & `scaledUiAmountConfig` from the already-fetched `mintRes` `jsonParsed` account with zero extra RPC calls, keeping cached `extensions` only as fallback when `info.extensions` is absent).
  - **Regression test & before/after:** `test/audit-a2-watch.test.js` (`#5 + #17(1): steadyStateScan detects mid-watch transfersPaused false->true as BLOCK and alerts after hysteresis` and `#5: steadyStateScan picks up mid-watch transferFeeConfig bps change`). Before: run 2 stayed `gate: null`, `gatesFired: []`, score stayed `13`; After: run 2 returns `scanPath: "steady-state"`, `callsUsed <= 5`, `gate: "BLOCK"`, `gatesFired: ["transfersPaused"]`, pending transition recorded, and score jumps on fee change.

- **#17(1) (major): Alert candidates on new `severity: "gate"` flags**
  - **Changed:** `src/lib/ops/watch.js` (`computeCandidates` & `candidatePersists` accept `flag.severity === "high" || flag.severity === "gate"`, wording `Class-1 BLOCK gate` for `severity === "gate"` while preserving silence for `low`/`medium`).
  - **Regression test & before/after:** `test/audit-a2-watch.test.js` (`#17(1)` + `#5 + #17(1)` Run 3 hysteresis confirmation). Before: `computeCandidates` returned `[]` for `transfers-paused`; After: emits pending candidate on Run 2 / first sight and fires confirmed alert (`to: "transfers-paused"`) on confirmation.

- **#17(2) + #18 (minor, landed together): Forward-only 30-day lock-expiry window & historical observation clock**
  - **Changed:** `src/lib/ops/watch.js` (`computeCandidates` & `candidatePersists` changed `within(t)` / check from `t >= nowMs - LOCK_EXPIRY_WINDOW_MS` to `t >= nowMs && t - nowMs <= LOCK_EXPIRY_WINDOW_MS`), `src/lib/evidence/timeline.js` (`buildTimeline` passes `parseTime(curr.timestamp) ?? Date.now()` as `nowMs` to `computeCandidates`).
  - **Regression test & before/after:** `test/audit-a2-watch.test.js` (`#17(2)` and `#18`). Before: past `lockExpiresAt` (-5d) falsely emitted and persisted `lp-lock-expiring`, and `buildTimeline` failed to match historical alerts (`unmatched_alerted_signatures: ['lp-lock-expiring:2026-06-15T00:00:00.000Z']`); After: expired locks never emit/persist `lp-lock-expiring`, and >60-day-old timeline alerts match cleanly (`unmatched_alerted_signatures: []`).

- **#17(3) (minor): Thread `--blacklist` through `runWatch` (full and steady-state)**
  - **Changed:** `src/cli.js` (passes `blacklist` to `runWatch`), `src/lib/ops/watch.js` (`runWatch` forwards `blacklist` to both `steadyStateScan` and `scanMintWithBackoff`; `steadyStateScan` evaluates `blacklist.has(mint)` in `evaluateVerdict` and records `blacklist: { listed }`).
  - **Regression test & before/after:** `test/audit-a2-watch.test.js` (`#17(3)` covering full path, steady-state path, and CLI `watch --blacklist`). Before: `report.blacklist.listed` was `false`; After: `true` and `verdict.decision === "block"` on both paths and CLI.

---

### Part A3 — LP Evidence (`d4c268e`)

- **#3 (major): Cancelable Jupiter Lock & Streamflow escrows**
  - **Changed:** `src/lib/venues/lp.js` — `decodeStreamflowContract` decodes `cancelableBySender` (`@457`), `cancelableByRecipient` (`@458`), and `isCancelable`; Jupiter & Streamflow lock entries surface cancelability flags (`cancelMode`, `cancelableByCreator`/`Sender`, `cancelableByRecipient`, `isCancelable`) and any lock with `isCancelable === true` (`cancelMode !== 0` or `cancelableBySender || cancelableByRecipient`) is classified `status: "cancelable"` with `lockedRaw: "0"`, `longLockedRaw: "0"`, excluded from `buckets.locked`, `riskReduction`, and `majority-not-withdrawable-by-any-single-party`.
  - **Regression test & before/after:** `test/audit-a3-lp.test.js` (`#3` tests for Jupiter `cancelMode` 1/2/3 & Streamflow sender/recipient flags). Before: reported `'1000'` (`100.00%`) locked and `riskReduction.applies = true`; After: `'0'` locked, `riskReduction = null`, `withdrawalControl.assessment !== 'majority-not-withdrawable-by-any-single-party'`.

- **#4 (major): Schedule-aware unvested computation (current & >6 months)**
  - **Changed:** `src/lib/venues/lp.js` — added `jupiterVestedAt` and `streamflowVestedAt` helpers using `cliffTime`/`startTime`, `cliffUnlockAmount`/`cliffAmount`, `frequency`/`period`, `amountPerPeriod`, `numberOfPeriod`, and `totalClaimedAmount` at `now` and at `horizon = now + SIX_MONTHS_SECONDS`. Locks track `longLockedRaw` from tokens still unvested beyond 6 months (`<= lockedRaw`).
  - **Existing pre-#4 test fixture updates:** Updated `test/step5-lp-evidence.test.js` (line 237 future cliff, lines 598–605 `live-ammv4-jupiter-lock-active-pool.json` real-data assertion reflecting 6–7 elapsed monthly periods: `11.16%` / `5695660371765` + `21230673406434`, lines 644/653 Streamflow `startTime`/`cliff` at `NOW`) and `test/step5-repair-l4d1.test.js` (line 194 active Streamflow contract `startTime`/`cliff` at `NOW`, 1-period 200d).
  - **Regression test & before/after:** `test/audit-a3-lp.test.js` (`#4`). Before: 990 past-cliff unclaimed tokens reported `'1000'` locked and `riskReduction.applies = true`; After: only unvested `'10'` (or `'200'` on Streamflow) locked and mixed <6m/>6m schedules do not trigger `riskReduction`.

- **#10 (major): Per-owner aggregation for plain-wallet LP majority**
  - **Changed:** `src/lib/venues/lp.js` — aggregates `plainHoldersOut` by `owner` before testing `ownerRaw * 2n > supply`, surfacing combined `raw`, `percent`, and all `accounts` in candidate `evidence` and `withdrawalControl.controller`.
  - **Regression test & before/after:** `test/audit-a3-lp.test.js` (`#10` 300+300 split across two accounts). Before: candidate absent, `withdrawalControl.assessment = "distributed-or-unclassified"`; After: `lp-majority-single-plain-wallet` fires (`60.00%`) and `withdrawalControl.assessment = "single-plain-wallet-controls-majority"`.

- **#16 (minor): Range-check lock timestamps before `.toISOString()`**
  - **Changed:** `src/lib/venues/lp.js` — added `formatUnlockTimestamp(epochSeconds)` guarding `Math.abs(n * 1000) <= 8.64e15` with safe `epoch <n>` fallback for permanent / `i64::MAX` timestamps in both active and expired fact builders.
  - **Regression test & before/after:** `test/audit-a3-lp.test.js` (`#16`). Before: threw `RangeError: Invalid time value`; After: succeeds (`buckets.locked.raw === '1000'`).

- **#23 (minor): Vault lock accumulation & incinerator-owned Streamflow exclusion**
  - **Changed:** `src/lib/venues/lp.js` — `escrowVaultLocked` tracks cumulative allocated balance per vault capped at remaining free account balance; Streamflow pre-excludes `INCINERATOR_ADDRESS`-owned vault accounts (`status: "vault-owned-by-incinerator"`, `0n` locked/longLocked) so burned LP never double-counts in `longLockedRaw`.
  - **Regression test & before/after:** `test/audit-a3-lp.test.js` (`#23(a)`, `#23(b)`). Before: two contracts sharing a vault yielded `'400'` instead of `'700'`; 40% incinerator-owned Streamflow vault doubled to `combinedPercent: '80.00'` (`riskReduction.applies = true`); After: `'700'` accumulated and incinerator-owned Streamflow vault stays `'0'` locked with `riskReduction = null`.

---

### Part A4 — Sell Simulation (`19c6c3e`)

- **#6 (major): `pausableConfig` corroboration shape**
  - **Changed:** `src/lib/checks/sellsim.js` (`readRestrictionCorroboration` matches `"pausableConfig"` as well as `"pausable"`), `test/step6-sellsim.test.js` (~line 1731 updated to real `"pausableConfig"` fixture shape).
  - **Regression test & before/after:** `test/audit-a4-sellsim.test.js` (`#6`) + updated `test/step6-sellsim.test.js:1717`. Before: `corr.mintPaused === false`, `Custom 67` downgraded to `"inconclusive"`; After: `mintPaused === true`, `Custom 67` -> `"confirmed-restriction"`.

- **#9 (major): Pre-sim WSOL ATA balance delta in `runRoundTripSimulation`**
  - **Changed:** `src/lib/checks/sellsim.js` — reads `getTokenAccountBalance([wsolAta])` before sell simulation (treating `-32602`/not-found nonexistent ATA as `0n`, failing closed to `unmeasuredReason` if RPC balance is unreadable and `wsolPost > 0n`), sets `wsolResidual = wsolPost > wsolPre ? wsolPost - wsolPre : 0n`; updated `test/step6-sellsim.test.js:1183` stub call to pass `tokenBalance: "0"` matching real stub convention.
  - **Regression test & before/after:** `test/audit-a4-sellsim.test.js` (`#9` covering pre-existing `500000` -> `512345` delta `12345`, decreased `500000` -> `300000` clamp `0`, nonexistent ATA `-32602` -> `12345`). Before: `wsol_residual_raw === "512345"`; After: `wsol_residual_raw === "12345"` / `"0"`.

- **#20 (minor): `cli.js sellsim` error mapping**
  - **Changed:** `src/cli.js` (~line 387) — replaced hardcoded `new GateError("rpc_unreachable", ...)` with `toGateError(err)`.
  - **Regression test & before/after:** `test/audit-a4-sellsim.test.js` (`#20`). Before: HTTP 429 emitted `error.kind: "rpc_unreachable"`; After: emits `error.kind: "rate_limited"`.

---

### Part A5 — Deep Signals & Metadata (`a2ea2ce`)

- **#7 (major): Metaplex `isMutable` flag respected**
  - **Changed:** `src/lib/checks/metadata.js` — `parseMetadataAccount` sets `metadataMutable: isMutable && updateAuthority !== null` (Token-2022 unchanged); `fetchMetadataFacts` headline cites `isMutable` flag (`metadata isMutable flag is false`) when `isMutable === false` with non-null `updateAuthority`.
  - **Regression test & before/after:** `test/audit-a5-deep-metadata.test.js` (`#7`). Before: `metadataMutable === true`; After: `false` with accurate `isMutable` headline.

- **#11 (major): U6 `fetchFirstSlotConcentration` truncation & creation latch order**
  - **Changed:** `src/lib/checks/deep.js` — (a) returns `status: "truncated"`, `creationSlot: null`, `signalCandidate.status: "not-available"`, `coverage.truncated: true` immediately when `sigCoverage.signaturesTruncated` is true (mirroring U4); (b) moves `creationTxSeen` / `creationSlot` / `isCreationTx` latch below `if (!hasPump) continue;`.
  - **Regression test & before/after:** `test/audit-a5-deep-metadata.test.js` (`#11(a)`, `#11(b)`). Before: truncated curve returned `"observed"` with fabricated `creationSlot`; non-pump oldest tx latched `creationSlot: 90` instead of `100`; After: returns `"truncated"` with `creationSlot: null`, and latches `creationSlot: 100`.

- **#12 (major): `cli.js runDeepScan` discovers and passes `venues` into U3**
  - **Changed:** `src/cli.js` (`runDeepScan` calls `scanVenues(mint, { transport, supplyRaw, priceLookup: false, includePumpCurve: false, paceMs: 0 })` and passes `venues` into `buildSharedFundingReport`), `src/lib/checks/deep.js` (added immutable Raydium AMM v4 & CPMM authority PDAs `5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1` and `GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL` to `PROGRAM_OWNERS` fallback). Meteora DAMM v2 / DBC handling untouched.
  - **Regression test & before/after:** `test/audit-a5-deep-metadata.test.js` (`#12`). Before: Raydium authority PDAs walked via `getSignaturesForAddress`; After: both fallback PDAs and CLI-discovered pool vault owners are excluded cleanly without walking.

- **#22 (minor): Top-level socials + bounded off-chain fetches**
  - **Changed:** `src/lib/checks/metadata.js` — `collectLinks` checks top-level `twitter`/`telegram`/`discord` keys (including `@handle`); added `fetchWithTimeout` with `AbortController` + `timeoutMs` (`DEFAULT_OFFCHAIN_FETCH_TIMEOUT_MS = 10000`) for both metadata JSON fetch and `checkSocialLink`.
  - **Regression test & before/after:** `test/audit-a5-deep-metadata.test.js` (`#22(a)`, `#22(b)`). Before: top-level pump socials returned `"no-links-found"`, hanging fetch timed out test at 500ms; After: links checked (`discord, telegram, twitter`) and hanging fetch terminates in <60ms via abort signal.

---

### Part A6 — Gate, ProScore, Depth, Venues & CLI (`f3390b7`)

- **#15 (major): `Object.hasOwn` guard on `PRESETS` lookups**
  - **Changed:** `src/lib/scoring/gate.js` — added `hasPreset = (name) => typeof name === "string" && Object.hasOwn(PRESETS, name)` for all `PRESETS` lookups in `validatePolicy` and `resolvePolicy`.
  - **Regression test & before/after:** `test/audit-a6-gate-proscore-cli.test.js` (`#15`). Before: `resolvePolicy({ presetName: "toString" })` threw `DataCloneError` and `validatePolicy({ preset: "toString" })` accepted a prototype function; After: both throw `/unknown preset/i`, while custom label `{ name: "toString" }` safely falls back to `balanced`.

- **#14 (major + minor): `scan --deep --bundle` combination & A6 `BLOCK`-leading `--human` headline**
  - **Changed:** `src/cli.js` — `scan --deep --bundle` captures and writes the bundle first, then runs `runDeepScan` using `preCaptured` facts/report and attaches `bundle` metadata alongside `deep` and `proAssessment`; extracted `formatScanHeadline` so `gate === "BLOCK"` leads with `BLOCK — <gatesFired> · score ... · band ...` on both `runDeepScan` and `--bundle`.
  - **Regression test & before/after:** `test/audit-a6-gate-proscore-cli.test.js` (`#14`). Before: `--deep --bundle` skipped `runDeepScan`, `out.gate === undefined`; After: bundle written, `deep` + `proAssessment` + `bundle` present, and `--human` leads with `BLOCK` + `transfersPaused`.

- **#13 (minor): Isolate LP-control risk and headline in `proscore.js`**
  - **Changed:** `src/lib/scoring/proscore.js` — computes `lpHighestWeight` from `lpSource` contributions only for `assessment.lpControlRisk` and LP headlines; deep-signal weights drive a deep-signal headline when LP has no warning weight.
  - **Regression test & before/after:** `test/audit-a6-gate-proscore-cli.test.js` (`#13`). Before: `lpEvidence: null` + high-weight `fundingCluster` emitted `lpControlRisk: "high"` and `"one plain wallet holds the majority of this pool's LP"`; After: `lpControlRisk: "unknown"`, `highestAppliedWeight: "high"`, headline names `funding-linked-cluster-share`.

- **#21 (minor): IPv6 `[::1]` local classification & `runGate` endpoint transport fallback**
  - **Changed:** `src/lib/scoring/gate.js` — `classifyEndpoint` matches both `"::1"` and `"[::1]"`; `runGate` constructs `createFetchTransport(ep)` inside `try` when `transport` is omitted and `ep` resolves.
  - **Regression test & before/after:** `test/audit-a6-gate-proscore-cli.test.js` (`#21(a)`, `#21(b)`). Before: `http://[::1]:8899` classified `"custom"`, `runGate(mint, { endpoint })` exited 2 (`options.transport required`); After: classified `"local"` and `runGate(mint, { endpoint })` succeeds.

- **#24 (minor): Verified bonding-curve `zeroDepthFlag` & `scanVenues` default endpoint**
  - **Changed:** `src/lib/venues/depth.js` (`zeroDepthFlag` allows `depth.kind === "bonding-curve" && depth.depthVerified === true`, updated `test/step4-depth.test.js:601` pre-#24 assertion), `src/lib/venues/venues.js` (`scanVenues` defaults `options.endpoint ?? getRpcEndpoint(options.cluster ?? "mainnet-beta")`).
  - **Regression test & before/after:** `test/audit-a6-gate-proscore-cli.test.js` (`#24(a)`, `#24(b)`). Before: verified zero-quote DBC curve returned `null` from `zeroDepthFlag`, `scanVenues` hit hardcoded `127.0.0.1:18777`; After: emits `zero-depth` flag and `scanVenues` resolves via `getRpcEndpoint()`.

- **#25(2) (nit): Strict `batch` validation for `--concurrency` / `--cache-ttl`**
  - **Changed:** `src/cli.js` — `batch` validates `--concurrency` as `/^[1-9]\d*$/` and `--cache-ttl` as `/^\d+(?:\.\d+)?$/`, exiting `2` on invalid input.
  - **Regression test & before/after:** `test/audit-a6-gate-proscore-cli.test.js` (`#25(2)`). Before: `--concurrency abc` silently exited `0` (coerced to `4`); After: invalid `--concurrency` / `--cache-ttl` exit `2`.

---

### Part A7 — Cohort Labelling Tool (`7b508b8`)

- **#8 claim 1 (major): Unamended window fallback to frozen `dexscreener_ref` / `label_excluded`**
  - **Changed:** `cohort-tools/label.mjs` — `isAmendmentExcluded(rec, gov)` and `runLabel` use governing amendment when `gov.get(rec.mint)` exists (Window 1 untouched), and fall back to frozen `rec.label_excluded` / `rec.dexscreener_ref` (`amendment_version_used: null`) when no amendment exists (Window 2+). `computeMetrics` untouched per explicit scope.
  - **Regression test & before/after (`test-label.mjs` + temp copy of `cohort/` at `2026-12-10T00:00:00.000Z`):**
    - `cohort-tools/test-label.mjs` (`#8 claim 1` block): Before: `plan.amendmentExcluded === 3` (`3 !== 2`); After: `2` excluded, `2` due, `W2_READABLE` labelled with `amendment_version_used: null`.
    - Temporary copy of real `cohort/` (`total=80`, `2026-12-10T00:00:00.000Z`):
      - Before fix (dry-run): `total=80 amendment-excluded=53 already-labelled=0 due=27 pending(not-yet-due)=0`
      - After fix (dry-run): `total=80 amendment-excluded=16 already-labelled=0 due=64 pending(not-yet-due)=0`
      - Copy write run (stubbed fetcher, deleted after check): `newlyLabelled: 64, errors: 0, unamendedLabelled: 37`.

---

### Part A8 — README Rename (`d4576d0`)

- **Changed:** Renamed `README (1).md` → `README.md` via `git mv` (`100%` rename, zero content edits).

---

## Final Verification

### Windows Test Totals
- `node --test "test/*.test.js"`: **504 tests, 504 pass, 0 fail, 0 skipped** (up from 447 pass / 27 fail of 474 at Windows baseline; includes all 474 original tests + 30 new regression tests).
- `node cohort-tools/test.mjs`: **all assertions passed**.
- `node cohort-tools/test-label.mjs`: **all assertions passed**.

### Frozen Core SHA-256 Verification (Matches `FREEZE.md`)

| File | Expected (`FREEZE.md`) | Observed | Match |
|---|---|---|---|
| `src/lib/config.js` | `330803edd0effa1b8b0e0fd73fa24ff34b7f6ef5ff9f008f7bafbf51f7f371d1` | `330803edd0effa1b8b0e0fd73fa24ff34b7f6ef5ff9f008f7bafbf51f7f371d1` | Yes |
| `src/lib/memo.js` | `28e87da71ff97167db57b05656d11e06fc08c64c851b4ed9c0ea3b118c8ef880` | `28e87da71ff97167db57b05656d11e06fc08c64c851b4ed9c0ea3b118c8ef880` | Yes |
| `src/lib/report.js` | `c21165fd17ac8e5fa286c851c91feb8b3f9b9fbe87d3ad877fe4303d8d735c20` | `c21165fd17ac8e5fa286c851c91feb8b3f9b9fbe87d3ad877fe4303d8d735c20` | Yes |
| `src/lib/risk.js` | `c0bcc52e91b5e6553b9da6af77c27ed179dc86c04c295c39e9f48e202552b647` | `c0bcc52e91b5e6553b9da6af77c27ed179dc86c04c295c39e9f48e202552b647` | Yes |
| `src/lib/solana.js` | `31c497787441ab5f2ad5db87fb01ecf9c3b0116a8b9e1cd602ae3862df2e9900` | `31c497787441ab5f2ad5db87fb01ecf9c3b0116a8b9e1cd602ae3862df2e9900` | Yes |

### Cohort Data Byte-Identity Verification

All files under `cohort/` remain completely untouched (`git diff 7a7e425 -- cohort/` empty):

| File | SHA-256 |
|---|---|
| `cohort/RUNBOOK.md` | `9748807112b809da8324dccaa5cce1a6895a106b89a53d1a829b56de1131d868` |
| `cohort/dexscreener_amendments.jsonl` | `824a1400bf803a593f7a90c1fa1409b6576a0b4bff723900374b1ee815d2e7d0` |
| `cohort/scores.jsonl` | `63c14c48d14ad77ac4e8865e39181fbd9de8e57b3ff1ebb7dd14be2ccf121dda` |
| `cohort/state.json` | `e938d0289a8411da0130719d0794b1b0d2eaaa3ffcb23f4f45d2ea38ed83b5bc` |

### `label.mjs` Copy-Verification Summary

- Simulated evaluation date: `2026-12-10T00:00:00.000Z` (after `2026-12-04`) on an isolated temp copy of `cohort/`:
  - `total=80`, `amendment-excluded=16`, `already-labelled=0`, `due=64`, `pending(not-yet-due)=0`
  - Real `cohort/` was never written to.

---

### Part E1 — Strict Policy Keys & Preset-Name Collision Warning (P-1 / P-2)

- **Changed:**
  - `src/lib/scoring/gate.js` — `validatePolicy` rejects unknown top-level keys (outside consumed set `["preset", "name", "gates", "signals", "unknown"]`) and unknown `signals` keys (outside `["block_at_score", "warn_at_score"]`) with a `TypeError` naming the offending key(s) and location (matching unknown gate keys), guards array values on `gates`/`signals`, adds optional `onWarn` callback support across `validatePolicy` / `resolvePolicy` / `loadPolicyFile` while preserving all existing positional signatures, and emits `WARNING: policy name "<name>" matches a preset name but the effective preset is "<effective>"; the name is a label only` once whenever `raw.name` matches a built-in preset name that differs from `base.name`.
  - `src/cli.js` — added `writeCliWarning` (`process.stderr.write`) and passed `{ onWarn: writeCliWarning }` when loading/resolving policy in both `batch`/`watch` and `gate` so stdout JSON stays pure.
- **Pre-fix failure evidence (`node --test test/audit-e1-policy-strict.test.js` at `fb2d5a7`):** 3 failed, 2 passed out of 5 tests:
  - Unknown top-level key (`{ typo_key: 1 }`): `AssertionError: Missing expected exception.`
  - Unknown `signals` key (`{ signals: { block_scor: 60 } }`): `AssertionError: Missing expected exception.`
  - Preset-name collision (`{ preset: "balanced", name: "strict" }`): `AssertionError: Expected values to be strictly equal: 0 !== 1` (zero warnings emitted).
- **Post-fix result & Windows totals:**
  - `node --test test/audit-e1-policy-strict.test.js`: 5 passed, 0 failed.
  - `node --test "test/*.test.js"`: **509 tests, 509 pass, 0 fail, 0 skipped**.
  - `node cohort-tools/test.mjs` and `node cohort-tools/test-label.mjs`: all assertions passed.

---

### Part E2 — Strict Command-Aware CLI Validation & `--lenient` Mode (Manager Decisions 1 & 2)

- **Manager Decisions Applied:**
  1. **Decision 1 (`USAGE` aligned to implemented/tested CLI surface, Commit 1 `97c00b3`):** updated `USAGE` in `src/cli.js` to document `[--preset <name>] [--full]` on `gate`, `[--policy <file>] [--preset <name>] [--blacklist <file>]` on `watch`, optional `[--deep]` on `scan`, optional `[--state <file>]` on `timeline`, and global `[--cluster <name>] [--human] [--lenient]`.
  2. **Decision 2 (case #6 corrected):** confirmed `gate.js` `presetKey = raw.preset ?? raw.name` gives effective preset `"strict"` for `{"name":"strict"}` (zero warnings, strict verdict) and warns once for `{"preset":"balanced","name":"strict"}` (balanced verdict).

- **Per-Command CLI Spec Table (plus globals `--cluster <name>`, `--human`, `--lenient` on every command):**

  | Command | Positional Arity | Allowed Command Flags |
  |---|---|---|
  | `gate` | `<mint>` (`maxPos: 1`) | `--policy <file>`, `--preset <name>`, `--blacklist <file>`, `--sell-gate <file>`, `--full` |
  | `sellsim` | `<mint>` (`maxPos: 1`) | `--amount <raw>`, `--dust` |
  | `scan` | `<mint>` (`maxPos: 1`) | `--deep`, `--deep-budget <N>`, `--bundle <file>` |
  | `verify-bundle` | `<file>` (`maxPos: 1`) | *(none)* |
  | `batch` | `[<file>\|-]` (`maxPos: 1`) | `--concurrency <N>`, `--cache-ttl <seconds>`, `--policy <file>`, `--preset <name>`, `--blacklist <file>` |
  | `watch` | `[<file>\|-]` (`maxPos: 1`) | `--state <file>`, `--webhook <url>`, `--discord <url>`, `--test-alert`, `--policy <file>`, `--preset <name>`, `--blacklist <file>` |
  | `timeline` | `<mint>` (`maxPos: 1`) | `--state <file>`, `--out <html-file>` |
  | `doctor` | *(none)* (`maxPos: 0`) | *(none)* |

- **Changed:**
  - `src/cli.js` — replaced global flat `parseArgs` with command-aware `COMMAND_SPECS` validation (`unknown flag`, cross-command `flag not allowed`, dangling value flags, extra positionals beyond `maxPos`), exiting `2` via typed `GateError` BEFORE any RPC work in default strict mode; added `--lenient` converting those CLI errors and E1 unknown-policy-key rejections into per-item `WARNING:` stderr lines while ignoring offending items with pre-fix semantics (`stdout` JSON stays pure; `--human` prints warnings + headline on stderr; policy warnings print once per batch run; unparseable policy JSON still exits `2`).
  - `src/lib/scoring/gate.js` — threaded `lenient` option through `validatePolicy` / `resolvePolicy` / `loadPolicyFile` to warn-and-drop unknown keys on `stderr` (`onWarn`) when `lenient: true`, preserving hard errors for bad values/presets/JSON and strict rejections when `lenient: false`.
- **Pre-fix failure evidence (`node --test test/audit-e2-cli-strict.test.js` at `97c00b3`):** 3 passed (`Decision 2`, `Decision 1`, `Golden matrix`), 3 failed out of 6 tests:
  - Strict cases `1-4 & 7-14` + dangling `--cluster` + `doctor extra`: `7. cross-command --webhook on gate: must make 0 RPC calls` (`14 !== 0`).
  - `case 5` (`--lenient` unknown policy key): exited `2` instead of `0` (`unknown top-level key "unknown_top"` rejected).
  - `case 15` (`--lenient` CLI validation): `7. gate --webhook: expected WARNING on stderr, got ""`.
- **Post-fix result, Windows totals, and hash verification:**
  - `node --test test/audit-e2-cli-strict.test.js`: 6 passed, 0 failed (all 22 golden shapes match pre-E2 `97c00b3` byte-for-byte after normalizing dynamic timestamps/port/paths/digests).
  - `node --test "test/*.test.js"`: **520 tests, 520 pass, 0 fail, 0 skipped**.
  - `node cohort-tools/test.mjs` and `node cohort-tools/test-label.mjs`: all assertions passed.
  - Frozen five (`src/lib/{risk,solana,config,memo,report}.js`) and `cohort/*`, `cohort-tools/*`, `docs/JSON_CONTRACT_V1.md`, `CHECKPOINT.md` verified byte-identical (`git diff --name-only fb2d5a7..HEAD` empty).

---

### Part E3 — Proscore Direct Handling of `status: "not-available"` Deep Variants

- **Changed:**
  - `src/lib/scoring/proscore.js` — `validateDeepSignals` and `deepContribution` now accept deep results carrying `status === "not-available"` with a required non-empty string `reason` directly without requiring a `signalCandidate`, recording `status: "not-available"`, `weight: null`, `direction: "none"`, `numericEffect: "none"`, and `note: deepResult.reason`. Malformed deep objects lacking both `signalCandidate` and `{ status: "not-available", reason }` still throw `ProScoreInputError`; U3/U4/U6 weight levels remain `null`.
  - `src/cli.js` — removed the `proReady` filter in `runDeepScan` so `fundingCluster`, `creatorFacts`, and `firstSlot` pass directly to `buildProAssessment`.
- **Pre-fix failure evidence (`node --test test/audit-e3-proscore-unavailable.test.js` at `23712c9`):** 2 failed, 2 passed out of 4 tests:
  - Direct `not-available` variant without `signalCandidate`: threw `TypeError [ProScoreInputError]: proscore: deepSignals.fundingCluster must carry a signalCandidate (deep.js result shape)`.
  - `CLI scan --deep`: replaced `deep.firstSlot.reason` with fallback note `'First-slot concentration evidence was not supplied for this mint...'`.
- **Post-fix result & Windows totals:**
  - `node --test test/audit-e3-proscore-unavailable.test.js`: 4 passed, 0 failed.
  - `node --test "test/*.test.js"`: **513 tests, 513 pass, 0 fail, 0 skipped**.
  - `node cohort-tools/test.mjs` and `node cohort-tools/test-label.mjs`: all assertions passed.

---

### Part E4 — Default Batch Concurrency Reduced From 4 to 2

- **Measured evidence (Muse VM, 2026-11-28, Helius proxy, 12 real mints: BONK, WIF, 10 cohort mints; 168 RPC calls/run):**

  | Setting | Rep 1 | Rep 2 | Outcome |
  |---|---|---|---|
  | `--concurrency 4` (previous default) | 2 ok / 10 timeouts | 1 ok / 11 timeouts | Fails bar |
  | `--concurrency 1` | 12/12 ok, 0 timeouts (38.6 s) | 12/12 ok, 0 timeouts (42.3 s) | Passes, slower |
  | `--concurrency 2` | 12/12 ok, 0 timeouts (37.1 s) | 12/12 ok, 0 timeouts (33.7 s) | Meets bar (adopted) |

- **Changed:**
  - `src/lib/ops/batch.js` — changed `DEFAULT_CONCURRENCY` from `4` to `2` and updated the module header (`default 2 scans in flight`, `[--concurrency 2]`) and `runBatch` JSDoc (`options.concurrency=2`). Explicit `--concurrency` / `options.concurrency` values and batch JSON output shape remain unchanged (`src/cli.js` usage already documents generic `[--concurrency N]`).
- **Pre-fix failure evidence (`node --test test/step9-batch.test.js` at `e982231`):**
  - 9 tests: 8 passed, 1 failed — `E4: batch default concurrency is 2 when omitted and explicit --concurrency 4 overrides to 4` failed with `AssertionError: runBatch default concurrency must be 2 (4 !== 2)`.
- **Post-fix result & Windows totals:**
  - `test/step9-batch.test.js` (`E4` test): verified `runBatch()` without `concurrency` and CLI `batch <file> --cache-ttl 0` run 2 scans in flight, while explicit `concurrency: 4` and `--concurrency 4` run 4 scans in flight (`DEFAULT_CONCURRENCY === 2`).
  - `node --test "test/*.test.js"`: **514 tests, 514 pass, 0 fail, 0 skipped**.
  - `node cohort-tools/test.mjs` and `node cohort-tools/test-label.mjs`: all assertions passed.

---

### Prompt 4 — #19: Batch Error Rows Not Marked as Cache Hits

- **Changed:** `src/lib/ops/batch.js` (`inFlight` deduplication branch) — waits for `shared = await inFlight.get(mint)` before counting a hit, and only increments `cacheHits` and attaches `cache: { hit: true, ttl_ms: cacheTtlMs }` when `!shared?.error`. Concurrent error duplicates still share the in-flight scan result without falsely reporting a TTL cache hit.
- **Pre-fix failure evidence (`node --test test/audit-a7-batch.test.js` at `a288080`):** 1 passed (positive control), 1 failed (`#19: concurrent duplicate of a failing mint yields cache_hits 0 and no cache marker on duplicate error row` failed with `AssertionError: error rows must not increment cache_hits (1 !== 0)`).
- **Post-fix result & Windows totals:**
  - `node --test test/audit-a7-batch.test.js`: 2 passed, 0 failed (failing-transport + `mint_not_found` duplicates yield `cache_hits: 0` and `cache === undefined`; succeeding duplicate still counts `cache_hits: 1`).
  - `node --test "test/*.test.js"`: **522 tests, 522 pass, 0 fail, 0 skipped**.
  - `node cohort-tools/test.mjs` and `node cohort-tools/test-label.mjs`: all assertions passed.

---

### Step 10 Part A — CLI Parser Correctness (`A1`, `A2`, `A3`)

- **Changed (`src/cli.js`):**
  - `A1` — When any value-taking flag is followed by another flag token (`--...`) or EOF, that following token is consumed (`i += 1`) as the subject of the missing-value error so it can never self-downgrade into `--lenient`/`--human`. Genuine `--lenient --policy` states its consequence: `WARNING: flag "--policy" requires a value — no policy file will be used; the balanced preset applies`.
  - `A2` — Pre-command parsing accepts documented global flags (`--human`, `--lenient`, `--cluster <name>`) before the command word while keeping unrecognized first command words failing with `Unknown or missing command`.
  - `A3` — Added `--` end-of-options separator handling across all commands so tokens after `--` are parsed as positionals even when dash-prefixed (`batch -- --mints.txt`, `verify-bundle -- --bundle.json`), and refused to substitute `stdin` when `batch`/`watch` has an unreadable or dropped unknown `--...` mint-list token even under `--lenient` (hard exit `2` naming the file).
- **Approved Test Pin Updates (Rulings 1 & 1b):**
  - `test/audit-e2-cli-strict.test.js` lines 358–360, 363–364 (`E2 case 15`): moved `"--lenient"` before each dangling value flag (swallowed-flag strict exit-2 order now pinned in `test/step10-part-a-cli-parser.test.js` across 10 cases):
    - Before: `["gate", MINT_CLASSIC, "--policy", "--lenient"]` → After: `["gate", MINT_CLASSIC, "--lenient", "--policy"]`
    - Before: `["batch", mintsFile, "--concurrency", "--lenient"]` → After: `["batch", mintsFile, "--lenient", "--concurrency"]`
    - Before: `["batch", "--concurrency", "--lenient"]` → After: `["batch", "--lenient", "--concurrency"]`
    - Before: `["scan", MINT_CLASSIC, "--deep", "--deep-budget", "--lenient"]` → After: `["scan", MINT_CLASSIC, "--lenient", "--deep", "--deep-budget"]`
    - Before: `["gate", MINT_CLASSIC, "--cluster", "--lenient"]` → After: `["gate", MINT_CLASSIC, "--lenient", "--cluster"]`
  - `test/step9-batch.test.js` lines 174 & 206 (`E4` concurrency test): widened stub delay from `40 ms` to `100 ms` (`setTimeout(r, 40)` → `setTimeout(r, 100)`) to avoid parallel-suite CPU contention flakes (`3 !== 4`).
- **Pre-fix failure evidence (`node --test test/step10-part-a-cli-parser.test.js` at `148ea5d`):** 4 failed, 0 passed out of 4 tests (`A1` leaked 14 RPC calls, missing `--policy` consequence, `A2` exited 2 `Unknown or missing command ""`, `A3` exited 2 `unknown flag "--"`).
- **Post-fix result & Windows totals:**
  - `node --test test/step10-part-a-cli-parser.test.js`: 4 passed, 0 failed.
  - `node --test "test/*.test.js"`: **526 tests, 526 pass, 0 fail, 0 skipped**.
  - `node cohort-tools/test.mjs` and `node cohort-tools/test-label.mjs`: all assertions passed.

---

### Step 10 Part B — LP, Policy/CLI Warning, and Doctor Wording (`B1`–`B4`)

- **Changed:**
  - `B1` (`src/lib/scoring/proscore.js`): `buildProAssessment` now checks `lp.buckets?.unclassified?.percent` before generating the LP-control headline: only claims `"full LP coverage"` when `unclassified === 0`; when unclassified supply is present (`unclassNum > 0`), states the exact classified vs unclassified percentages and notes that the unclassified share is unverified (also validates optional `lpEvidence.buckets.unclassified.percent` type in `validateLpEvidence`).
  - `B2` (`src/lib/venues/lp.js`): `withdrawalControl.text` no longer describes unclassified LP supply as `"distributed across the holders and unclassified accounts"`; when `unclassified > 0`, states the plain-wallet, incinerator, and locked percentages alongside the unclassified percentage labelled as unknown withdrawal control (not verified as distributed).
  - `B3` (`src/lib/scoring/gate.js`, `src/cli.js`): `validatePolicy` lenient warnings (`unknown top-level key`, `unknown gate key`, `unknown signals key`) and `formatLenientCliWarning` (`missing-value`, `extra-positional`, `disallowed-flag`, `unknown-flag`) replace bare `"(ignored)"` suffixes with concrete operational consequences (what will not take effect and what default/preset applies).
  - `B4` (`src/lib/scoring/gate.js`): `runDoctor` replaces the hard-coded `"gate tier OK"` / `"One batched round; fits free keyed tiers comfortably."` strings with probe-derived state covering unreachable endpoints, reachable-without-GPA (`liquidity unknown`), and reachable-with-GPA (`getSlot and getProgramAccounts succeeded in the probe`).
- **Approved Test Pin Update (Ruling 2):**
  - `test/audit-e2-cli-strict.test.js` line 109 (`GOLDENS.doctor.stdout`, `tiers.gate.note` only — unreachable local stub probe):
    - Before: `"One batched round; fits free keyed tiers comfortably."`
    - After: `"Endpoint was not reachable in the probe; gate-tier checks could not be verified."`
- **Pre-fix failure evidence (`node --test test/step10-part-b-wording.test.js` at `eeb52e9`):** 4 failed, 0 passed out of 4 tests (`B1` failed with `"full LP coverage"` despite `51.71%` unclassified; `B2` failed with `"distributed across the holders and unclassified accounts"`; `B3` failed with bare `"(ignored)"` warnings; `B4` failed with `"gate tier OK"` when `getProgramAccounts` was disabled).
- **Post-fix result & Windows totals:**
  - `node --test "test/*.test.js"`: **530 tests, 530 pass, 0 fail, 0 skipped**.
  - `node cohort-tools/test.mjs` and `node cohort-tools/test-label.mjs`: all assertions passed.

---

### Step 10 Part C — Sellsim, Deep, Proscore, Watch, Gate, and Metadata Wording (`C1`–`C4`, `C6`–`C11`; `C5` Deferred)

- **Changed:**
  - `C1` (`src/lib/checks/sellsim.js`): `finishSuccess` sets `result.verdict_text = wording` and `finishUnknown` sets `result.verdict_text = result.wording` so `verdict_text` carries the full amount-scoped explanatory wording instead of bare `"sell simulation succeeded"` / `"unknown"`.
  - `C2` (`src/lib/checks/sellsim.js`): `roundTripSuccessWording` and `runRoundTripSimulation` (`verdict_text`) explicitly label unmeasured figures as `"(quote-derived basis)"` while never introducing `"measured"`.
  - `C3` (`src/lib/checks/sellsim.js`): `successWording`, `transferSuccessWording`, `failureWording`, and `roundTripSuccessWording` guard `slot === null || slot === undefined` with `slotPart` so `"at slot null"` / `"at slot undefined"` cannot appear.
  - `C4` (`src/lib/checks/sellsim.js`): when `Number(lossPct) < 0`, `roundTripSuccessWording` and `runRoundTripSimulation` `verdict_text` report `net gain of <abs>%` (`measured net gain` when measured; `(quote-derived basis)` when unmeasured) instead of `"loss of -<abs>%"`, leaving `result.round_trip_loss_pct` and `result.round_trip_loss_raw` signed as before.
  - `C5` (**DEFERRED per Ruling 4**): threshold-based dust probe labelling was deferred because no dust threshold constant exists yet in the repository; addressed in the subsequent threshold round (Prompt 9c).
  - `C6` (`src/lib/checks/deep.js`, `src/lib/scoring/proscore.js`): `buildSharedFundingReport` qualifies `headline` with `"within truncated walk coverage (walks hit budget or pagination limit; true earliest funder may lie earlier)"` when `top.truncated` is true (and reports truncated incomplete walks when `!top && truncatedOwners > 0`); `buildProAssessment` appends a truncated-coverage qualifier to `shared-funding-group` fact rows when `g.truncated` is true.
  - `C7` (`src/lib/scoring/proscore.js`): `riskReduction` headline distinguishes active long locks (`longLockedRaw > 0n` → `"while these locks remain active"`) from pure incinerator-held LP (`longLockedRaw === 0n` → `"incinerator-held (irrecoverable)"`).
  - `C8` (`src/lib/scoring/proscore.js`): `deepContribution` truncated note checks `weight === null` and states `"this fact-only signal carries no numeric/level weight and applies only within the walked history coverage"`.
  - `C9` (`src/lib/ops/watch.js`): `runWatch` reports `"WATCH — baseline established for N mint(s) (first observation recorded; no prior run to diff against)"` on all-baseline first runs rather than `"WATCH — no changes detected"`.
  - `C10` (`src/cli.js`): when `output.confidence?.reasons` carries the frozen `report.js` floor note (`Holder count is a floor (>=20), not an exact count.`), `gate --human` appends `· holder_count is a floor (>=20)` to the stderr headline without changing stdout JSON keys or `report.js`.
  - `C11` (`src/lib/checks/metadata.js`): `fetchMetadataFacts` computes `metadataMutable` across both `metaplex` and `token2022` via logical OR and names the mutable source in `headline` when only one of Metaplex / Token-2022 is mutable.
- **Approved Test Pin Updates (Ruling 3 & Prompt 9d):**
  1. `test/step6-sellsim.test.js:107` (Ruling 3):
     - Before: `assert.equal(result.verdict_text, "sell simulation succeeded");`
     - After: `assert.equal(result.verdict_text, result.wording);`
  2. `test/step6-sellsim.test.js:229` (Ruling 3):
     - Before: `assert.equal(result.verdict_text, "unknown");`
     - After: `assert.equal(result.verdict_text, result.wording);`
  3. `test/audit-e2-cli-strict.test.js:57` & `:61` (`GOLDENS.sellsim_basic` and `GOLDENS.sellsim_opts`, `verdict_text` field only — Ruling 3):
     - `sellsim_basic` Before: `"sell simulation succeeded"` → After: `"A sell of 1000000 base units of EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm via Jupiter route (Whirlpool) to SOL simulated successfully at slot 999. This proves only that this sell, of this size, by this account, at this moment, passed. A larger sell, a sell by a different account, or a later sell can still fail — size-selective or later-activated restrictions (transfer hooks, freeze, pause) can pass this probe and still block a real exit."`
     - `sellsim_opts` Before: `"unknown"` → After: `"The sell probe of 1000 base units of EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm via Jupiter route (Whirlpool) to SOL at slot 999 was inconclusive (dust-size probe): the simulation reported no error, but the holder's token balance changed by 1000000 base units instead of the expected 1000, so success is not claimed. No conclusion about this token's sellability is drawn from an inconclusive probe."`
  4. `test/step6-repair-l5d2.test.js:132` (Prompt 9d Pin a):
     - Before: `assert.equal(result.verdict_text, "unknown");`
     - After: `assert.equal(result.verdict_text, result.wording);`
  5. `test/step6-sellsim.test.js:549` (Prompt 9d Pin b; line 541 `round_trip_loss_pct === rtLive.round_trip_loss_pct` unchanged):
     - Before: ``assert.ok(result.wording.includes(`round-trip loss of ${rtLive.round_trip_loss_pct}%`), result.wording);``
     - After: `assert.ok(result.wording.includes("net gain of 0.0013% (quote-derived basis)"), result.wording);`
- **Pre-fix failure evidence (`node --test test/step10-part-c-wording.test.js` at `4332201`):** 8 failed, 0 passed out of 8 tests (`C1` `"sell simulation succeeded"`, `C2` missing `"quote-derived"`, `C3` `"at slot null"`, `C4` `"measured round-trip loss of -1.5000%"`, `C6+C7+C8` untruncated shared-funding headline, `C9` `"WATCH — no changes detected"`, `C10` missing `holder_count is a floor (>=20)`, `C11` `metadataMutable: false` when Token-2022 was mutable).
- **Post-fix result & Windows totals:**
  - `node --test "test/*.test.js"`: **538 tests, 538 pass, 0 fail, 0 skipped**.
  - `node cohort-tools/test.mjs` and `node cohort-tools/test-label.mjs`: all assertions passed.

---

### Prompt 9c — §A.1 Depth (\$10,000) and Sellsim Dust (\$100) Thresholds

- **Constants added (single named constant each; value appears once in source):**
  - `CONCENTRATION_EXCLUSION_MIN_DEPTH_USD = 10_000` exported in `src/lib/venues/venues.js` line 42 (resolving Item 1 / §A.1 concentration-exclusion floor).
  - `DUST_PROBE_THRESHOLD_USD = 100` exported in `src/lib/checks/sellsim.js` line 39 (resolving deferred C5 / Item 2 dust threshold).
- **Changed:**
  - `src/lib/venues/venues.js` (`assessPool`): §A.1 concentration exclusion (`excludedFromConcentrationNumerator`) now requires a verified pool vault AND verified two-sided quote depth with finite `depthUsd >= CONCENTRATION_EXCLUSION_MIN_DEPTH_USD`. Below threshold (or when `depthUsd` is `null`), `excludedFromConcentrationNumerator` is `false` (holdings stay in the numerator), and `poolHeldSupply.line` / `exclusionBasis` state the measured USD depth (or unknown USD depth) alongside the `$10,000` threshold. When exclusion fires, `exclusionBasis` names both the measured USD depth and the `$10,000` minimum threshold. JSON keys on `poolHeldSupply` are unchanged.
  - `src/lib/checks/sellsim.js` (`estimateProbeUsdValue`, `probeSizeLabel`, `runSellSimulation`, `runRoundTripSimulation`, and wording builders): values the probe's gross input value before fees and impact (`USDC_MINT`/`USDT_MINT` gross raw / `1e6`, explicit `inputPriceUsd`, `SOL_MINT` with `solPriceUsd`, or `quote.swapUsdValue`). When known and `< $100`, sets `result.dust = true` and labels `"(dust-size probe)"` in `wording` and `verdict_text`. When `>= $100` (without `--dust`), omits any dust or unknown label. When unpriceable (`null`), keeps `result.dust = false` (unless `--dust`) and includes the token amount plus `"(probe value unknown)"`. Explicit `--dust` still forces the dust label at any dollar size. JSON v1 keys are unchanged.
- **Repro results (after implementation):**
  - Item 1 withheld (`$1.51`): `excludedFromConcentrationNumerator: false`, `quoteDepthUsd: 1.51`, `line: "pool-held supply, exclusion withheld (verified quote depth $1.51 is below $10,000 minimum)"`, `exclusionBasis: "not excluded: verified two-sided quote depth is $1.51, below the $10,000 minimum threshold (§A.1)"`.
  - Item 1 fires at exact boundary (`$10,000.00`) & live Pool A (`$14,487,778.70`): `excludedFromConcentrationNumerator: true`, `line: "pool-held supply"`, `exclusionBasis: "verified pool vault AND verified two-sided quote depth of $10,000.00 (>= $10,000 minimum threshold, §A.1)"` (Pool A: `"verified pool vault AND verified two-sided quote depth of $14,487,778.70 (>= $10,000 minimum threshold, §A.1)"`).
  - Item 2 dust (`$12.50` `swapUsdValue`): `dust: true`, `wording`: `"A sell of 1000 base units of Tkn1111111111111111111111111111111111111112 via Jupiter route (Whirlpool) to SOL simulated successfully at slot 888 (dust-size probe). ..."`
  - Item 2 non-dust (`$100.00` `swapUsdValue`): `dust: false`, `wording`: `"A sell of 1000000 base units of Tkn1111111111111111111111111111111111111112 via Jupiter route (Whirlpool) to SOL simulated successfully at slot 888. ..."`
  - Item 2 value-unknown (unpriceable quote without `swapUsdValue`): `dust: false`, `wording`: `"A sell of 1000000 base units of Tkn1111111111111111111111111111111111111112 via Jupiter route (Whirlpool) to SOL simulated successfully at slot 888 (probe value unknown). ..."`
- **Pre-authorized Test Pin Updates:**
  1. `test/step4-depth.test.js:480–483` (`R3-F2`, `solPriceUsd: null` -> `depthUsd: null`, cannot verify `$10,000` minimum):
     - Before:
       `assert.equal(phs.excludedFromConcentrationNumerator, true);`
       `assert.equal(phs.line, 'pool-held supply');`
       `assert.equal(phs.exclusionBasis, 'verified pool vault AND verified two-sided quote depth (§A.1)');`
     - After:
       `assert.equal(phs.excludedFromConcentrationNumerator, false);`
       `assert.equal(phs.line, 'pool-held supply, exclusion withheld (USD quote depth unknown; cannot verify $10,000 minimum)');`
       `assert.equal(phs.exclusionBasis, 'not excluded: verified two-sided quote depth in SOL only (USD depth unknown; cannot verify $10,000 minimum threshold, §A.1)');`
  2. `test/step4-depth.test.js:545–546` (`Item5 DBC`, `depthUsd: 700` `< $10,000`):
     - Before:
       `assert.equal(phs.excludedFromConcentrationNumerator, true, 'Item 5 change: verified non-migrated DBC depth supports the §A.1 exclusion');`
       `assert.equal(phs.line, 'pool-held supply');`
     - After:
       `assert.equal(phs.excludedFromConcentrationNumerator, false, 'depth is $700.00 (< $10,000 minimum), so §A.1 exclusion is withheld');`
       `assert.equal(phs.line, 'pool-held supply, exclusion withheld (verified quote depth $700.00 is below $10,000 minimum)');`
  3. `test/audit-e2-cli-strict.test.js:57` (`GOLDENS.sellsim_basic` — `1 WIF` `swapUsdValue < $100`):
     - Before (`dust`, `verdict_text`, `wording`): `"dust":false`, `"A sell of 1000000 base units of EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm via Jupiter route (Whirlpool) to SOL simulated successfully at slot 999. This proves only ..."`
     - After (`dust`, `verdict_text`, `wording`): `"dust":true`, `"A sell of 1000000 base units of EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm via Jupiter route (Whirlpool) to SOL simulated successfully at slot 999 (dust-size probe). This proves only ..."`
- **Pre-fix failure evidence (`node --test test/prompt9c-thresholds.test.js` at `2d9f724`):** 5 failed, 0 passed out of 5 tests (`CONCENTRATION_EXCLUSION_MIN_DEPTH_USD` missing, `$1.51` excluded `true !== false`, `$10,000` missing basis threshold, `DUST_PROBE_THRESHOLD_USD` missing, `$12.50` `dust: false !== true`).
- **Post-fix result & Windows totals:**
  - `node --test "test/*.test.js"`: **543 tests, 543 pass, 0 fail, 0 skipped**.
  - `node cohort-tools/test.mjs` and `node cohort-tools/test-label.mjs`: all assertions passed.

---

### Prompt 10 — A-10: Core Report Coverage Receipt Wording (`report.js` Re-freeze)

- **Authorization & Hash Transition (`src/lib/report.js` only, wording only):**
  - Owner-approved re-freeze of `src/lib/report.js` recorded in `FREEZE.md` (`## Re-freeze amendment — A-10 (2026-11-28)`).
  - Old `src/lib/report.js` SHA-256: `c21165fd17ac8e5fa286c851c91feb8b3f9b9fbe87d3ad877fe4303d8d735c20`
  - New `src/lib/report.js` SHA-256: `0a322decc532178ebe1ee4c3f388d984de3246184ed8f3fd35a1ca37145fa262`
- **Changed in `src/lib/report.js` (`buildCoverageReceipt`):**
  - JSDoc sentence:
    - Before: `The not-checked list always names the Pro-only checks (LP lock/burn, owner clusters, deployer history) so a free report never implies coverage it does not have.`
    - After: `The not-covered list always names the checks handled outside this core report (LP lock/burn, owner clusters, deployer history) so the core report never implies coverage it does not have.`
  - Three `notChecked.push(...)` strings:
    1. LP lock/burn:
       - Before: `"Whether liquidity pool (LP) tokens are locked or burned: not checked in this free version (Pro)."`
       - After: `"Whether liquidity pool (LP) tokens are locked or burned: not covered by this core report; Pro LP evidence, when supplied, is reported separately."`
    2. Owner clusters:
       - Before: `"Whether several holder accounts belong to the same owner (owner clusters): not checked in this free version (Pro)."`
       - After: `"Whether several holder accounts belong to the same owner (owner clusters): not covered by this core report; Pro deep evidence, when supplied, is reported separately."`
    3. Deployer history:
       - Before: `"The token deployer's history with other tokens: not checked in this free version (Pro)."`
       - After: `"The token deployer's history with other tokens: not covered by this core report; Pro deep evidence, when supplied, is reported separately."`
- **Authorized Golden Pin Updates (`test/audit-e2-cli-strict.test.js`, 9 occurrences across `scan_bundle`, `scan_deep`, `scan_deep_bundle`):**
  - Updated ONLY the embedded `coverage.notChecked` strings in lines 65, 69, 73 from the `"not checked in this free version (Pro)."` before strings above to the three new `"not covered by this core report; Pro ..."` strings above (score, band, flags, confidence, digest placeholders, and all other bytes unchanged).
- **Verification Evidence:**
  - Pre-fix focused test (`node --test test/step10-a10-coverage.test.js` at `47471f1`): 0 passed, 1 failed (`deepStrictEqual` mismatch on old `"not checked in this free version (Pro)."` strings).
  - Post-fix focused test (`node --test test/step10-a10-coverage.test.js`): **1 test, 1 pass, 0 fail**.
  - Full Windows suite (`node --test "test/*.test.js"`): **544 tests, 544 pass, 0 fail, 0 skipped**.
  - Cohort suites (`node cohort-tools/test.mjs` and `node cohort-tools/test-label.mjs`): all assertions passed.
  - Integrity check: `risk.js`, `solana.js`, `config.js`, `memo.js`, `cohort/scores.jsonl` (`63c14c48d14ad77ac4e8865e39181fbd9de8e57b3ff1ebb7dd14be2ccf121dda`), and `cohort/state.json` (`e938d0289a8411da0130719d0794b1b0d2eaaa3ffcb23f4f45d2ea38ed83b5bc`) are all byte-identical.

---

### Prompt 11 — Facts Layer Extension (`solana.js` + `chain/custody.js`)

- **Authorization & Hash Transition (`src/lib/solana.js` authorized; `FREEZE.md` untouched for manager re-freeze):**
  - Before (`17d3346`) `src/lib/solana.js` SHA-256: `31c497787441ab5f2ad5db87fb01ecf9c3b0116a8b9e1cd602ae3862df2e9900`
  - After `src/lib/solana.js` SHA-256: `1762d258056d8447c73e4cded70ef13fe9c904a9d6a309b7ad461ded836e8f41`
  - New helper module: `src/lib/chain/custody.js`
  - Untouched protected files verified byte-identical:
    - `src/lib/risk.js`: `c0bcc52e91b5e6553b9da6af77c27ed179dc86c04c295c39e9f48e202552b647`
    - `src/lib/report.js`: `0a322decc532178ebe1ee4c3f388d984de3246184ed8f3fd35a1ca37145fa262`
    - `src/lib/config.js`: `330803edd0effa1b8b0e0fd73fa24ff34b7f6ef5ff9f008f7bafbf51f7f371d1`
    - `src/lib/memo.js`: `28e87da71ff97167db57b05656d11e06fc08c64c851b4ed9c0ea3b118c8ef880`
    - `cohort/scores.jsonl`: `63c14c48d14ad77ac4e8865e39181fbd9de8e57b3ff1ebb7dd14be2ccf121dda`
    - `cohort/state.json`: `e938d0289a8411da0130719d0794b1b0d2eaaa3ffcb23f4f45d2ea38ed83b5bc`
- **Key-Set Test Extensions:** None — zero existing tests were modified (`step2-parity.test.js` and all prior tests pass without changing existing assertions).
- **Supported Venue IDs (copied verbatim from `VENUES` in `src/lib/chain/layouts.js`):**
  - `'raydium-amm-v4'`, `'raydium-cpmm'`, `'raydium-clmm'`, `'orca-whirlpool'`, `'pumpswap'`, `'meteora-dbc'`, `'meteora-damm-v2'`, `'meteora-dlmm'`.
  - `'meteora-damm-v1'` remains existence-only in `src/lib/solana.js` `LIQUIDITY_VENUES` (no decoder; never classified as `pool-vault`).
- **Adapters Verified in `pool-vault` Fixtures (`test/prompt11-facts-layer.test.js`):**
  - `pumpswap` (`Gf7s...` style pool-owned vaults), `raydium-amm-v4` (`venue-raydium-amm-v4.json`, shared authority PDA `5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1` paired with `fetchLiquidity` GPA discovery), and `meteora-dbc` (Batch 1 pool + Batch 2 linked `PoolConfig` + vaults).
- **Creator & Sellsim Confirmation:**
  - Creator precedence: `options.creator` -> `curve.creator` (offset `49`) -> `dbc.creator` (offset `104`); disagreeing on-chain sources resolve to `evidence: 'conflict'` with null holdings; missing creator resolves to `'not-observed'` with null holdings; known creator with 0 matches resolves to measured `0` (`evidence: 'observed'`). No pump.fun HTTP API calls.
  - `src/lib/checks/sellsim.js` contains zero bonding-curve sell math (no conflict).
- **Exit Probe Scope Statement:**
  - `"pump-curve"` is the only `probed` route in Prompt 11 (`decodePumpBondingCurve` exposes no fee field; Token-2022 transfer fee applies first, then constant-product curve sell on virtual reserves with `100` bps `assumed-fee` on the quote leg).
  - Because no shipped pool decoder exposes a fee rate, every pool route in `exitProbe.routesChecked` is emitted with `disposition: "unsupported"` and `reason: "fee-rate-unavailable"` (pool route probing is deferred to a future enhancement; graduated tokens without a live curve report `complete: false`).
- **Pre-fix Failing-First Run (`node --test test/prompt11-facts-layer.test.js` at `17d3346`):** 6 failed, 1 passed (`scoreMint` old-vs-extended regression passed; all 6 live `fetchMintFacts` feature tests failed as expected before implementation).
- **Measurement (`scripts/prompt11-measure.mjs`):** `PENDING-RPC` — committed script compares pre-Prompt-11 baseline vs new `fetchMintFacts` on >=20 fresh mints (`LAUNCHGUARD_RPC_MAINNET`); intentionally not executed against public mainnet RPC due to `429` throttling on `getTokenLargestAccounts`.

---

### Prompt 12 — Scoring Layer: Float-Adjusted Concentration, Creator Component, Exit-Depth Points (`risk.js` + Part A)

- **Edited File SHA-256 Transitions (from `2e73924`):**
  - `src/lib/risk.js`:
    - Before: `c0bcc52e91b5e6553b9da6af77c27ed179dc86c04c295c39e9f48e202552b647`
    - After: `0ee0215c4c59c375a0f1dccfe7036f12d4044d4a950f2f7ab995c6a308358648`
  - `src/lib/chain/custody.js`:
    - Before: `55bd624db31dab58292f1f1c756a5d3430c35a0531f22070ec52ca5aea284eb0`
    - After: `ba4764f92cbd758c21f454f6fe02c53c2894a7b79e6ff18f9f0e0ca2c43da381`
  - `src/lib/solana.js` (Part A `supplyRaw` one-line addition only):
    - Before: `1762d258056d8447c73e4cded70ef13fe9c904a9d6a309b7ad461ded836e8f41`
    - After: `60f8ce9774e9ef771960ac65e6492abe1b4c12a4a796afc10414054205b33b7e`
- **Untouched Protected Files Confirmed:**
  - `src/lib/report.js`: `0a322decc532178ebe1ee4c3f388d984de3246184ed8f3fd35a1ca37145fa262`
  - `src/lib/config.js`: `330803edd0effa1b8b0e0fd73fa24ff34b7f6ef5ff9f008f7bafbf51f7f371d1`
  - `src/lib/memo.js`: `28e87da71ff97167db57b05656d11e06fc08c64c851b4ed9c0ea3b118c8ef880`
  - `FREEZE.md`: `8f650175208d750aff23d66694742505e4f83cb9e39398c821aebaa9567f086c`
  - `cohort/scores.jsonl`: `63c14c48d14ad77ac4e8865e39181fbd9de8e57b3ff1ebb7dd14be2ccf121dda`
  - `cohort/state.json`: `e938d0289a8411da0130719d0794b1b0d2eaaa3ffcb23f4f45d2ea38ed83b5bc`
- **Known Follow-up Gap (`batchfetch.js` Custody Port & Freeze Deferral):**
  - `src/lib/chain/batchfetch.js` (`fetchGateFacts` / `fetchDeepFacts`) does NOT yet produce the Prompt 11/12 custody fields (`holderClasses`, `authorityBalances`, `creatorHoldings`, `exitProbe`, `withdrawalControl`, `shadowSignatures`, `observationSlot`, `supplyRaw`), so CLI batch/gate/scan/watch paths running through `batchfetch.js` score in **legacy mode** until a follow-up prompt ports custody there. The manager re-freeze of `risk.js` and the cohort study wait for that `batchfetch.js` port.
  - Expected post-edit frozen-hash refusals (protected files untouched): `cohort-tools/run-cohort.mjs`, `cohort-tools/label.mjs`, and `cohort-tools/test-label.mjs` (`test-label.mjs` executes `runLabel()` which verifies `FROZEN_RISK_SHA256`, failing with `FROZEN CORE HASH MISMATCH: got 0ee0215c..., expected c0bcc52e...`); `cohort-tools/test.mjs` does not hash-check and continues to pass.
- **Corrected Existing Test Pins (Prompt 12b Rulings 1, 2, 4–6):**
  1. `test/step2-parity.test.js:88` (`parity: classic Token-program mint` & `parity: Token-2022 mint with a transfer-fee schedule`, **TEMPORARY CORRECTION** — Ruling 1):
     - Old expectation: `assert.deepEqual(scoreMint(batchedFacts), scoreMint(frozenFacts))` (assumed both produced legacy-only fields).
     - New expectation: added `legacyProjection(frozenFacts)` stripping Prompt 11/12 custody fields (`holderClasses`, `authorityBalances`, `creatorHoldings`, `exitProbe`, `withdrawalControl`, `shadowSignatures`, `observationSlot`, `supplyRaw`), asserting `scoreMint(batchedFacts)` equals `scoreMint(legacyProjection(frozenFacts))` while also verifying `scoreMint(frozenFacts)` scores numerically in float mode. **Restore condition:** MUST be restored to full `assert.deepEqual(scoreMint(batchedFacts), scoreMint(frozenFacts))` when `batchfetch.js` ports Prompt 11 custody fields.
  2. `test/prompt11-facts-layer.test.js:847` (`Prompt 11 regression: scoreMint output is byte-identical with new facts fields added` -> renamed `Prompt 12 Ruling 2: scoreMint separates legacy mode (oldFacts) from float mode (extendedFacts)`, **SUPERSEDED INTERIM PIN** — Ruling 2):
     - Old expectation: `scoreMint(extendedFacts)` byte-identical to `scoreMint(oldFacts)`.
     - New expectation: two-part field-by-field assertion verifying `scoreMint(oldFacts)` yields legacy `score: 6`, single `'concentration'` flag (`low`, `6`), `determinate: false`, `indeterminateReasons: ['exit-depth']`; and `scoreMint(extendedFacts)` yields float `score: 0`, `'concentration-indeterminate'` + `'exit-depth-indeterminate'`, `determinate: false`, `indeterminateReasons: ['concentration', 'exit-depth']`.
  3. `test/step3-gate.test.js:36,45,80,215,218` (`preset matrix: non-gated HIGH mint`, `strict: non-gated HIGH band BLOCKs`, `F-A1 regression: signal-top verdict line` — Ruling 4):
     - Old expectation: `highFacts = { ...baseFacts, topHolderPct: 50, top10HolderPct: 90 }` reached `score = 60` (`HIGH RISK`) via `25 + 15 + 20 (compound-concentration)`.
     - New expectation: rebuilt `highFacts` with `concentration` (`25` pts) + `50%` Token-2022 `transfer-fee` (`35` pts, `transferFeeConfigAuthority: null`, no gate extensions) reaching `score = 60` (`HIGH RISK`, `gate: null`); all test assertions unchanged.
  4. `test/audit-e2-cli-strict.test.js:321` (`E2 Decision 2: {name:'strict'} / {preset:'balanced',name:'strict'}` — Ruling 5):
     - Old expectation: `HIGH_SCORE_MINT` stubbed with classic mint + `50%/40%` holders reached `score = 60` (`HIGH RISK`) via `25 + 15 + 20 (compound-concentration)`.
     - New expectation: `HIGH_SCORE_MINT` stubbed with Token-2022 `50%` `transferFeeConfig` (`5000` bps, zero fee authority) + `50%/40%` holders reaching `score = 60` (`HIGH RISK`, `gate: null`); all Decision 2 assertions unchanged.
  5. `test/audit-e2-cli-strict.test.js:489` (`E2 case 16: Golden valid-input matrix` `GOLDENS` for `gate_basic`, `gate_preset_bl`, `gate_policy_sell`, `gate_cluster`, `scan_bundle`, `scan_deep`, `scan_deep_bundle`, `verify_bundle`, `batch_default`, `batch_opts`, `batch_preset`, `timeline_out`, `batch_stdin`, `batch_omit`, `timeline_default_state` — Ruling 6):
     - Old expectation: `MINT_CLASSIC` (`40%` top1, `80%` top10) scored `23` with flags `whale-25` (15) + `concentration-70` (8) (and `verify_bundle.recomputedScore: 23`).
     - New expectation: `MINT_CLASSIC` in legacy mode scores `15` with single flag `concentration` (15) and `recomputedScore: 15`.
  6. `test/audit-e3-proscore-unavailable.test.js:250,280` (`E3: CLI scan --deep preserves stdout keys` — Ruling 6):
     - Old expectation: `assert.equal(out.score, 23)` on `MINT_CLASSIC`.
     - New expectation: `assert.equal(out.score, 15)` on `MINT_CLASSIC`.
- **Pre-fix Failing-First Run (`node --test test/prompt12-scoring.test.js` on `2e73924`):** 8 failed, 1 passed (`Test 7` gates/fee tiers passed; 8 new Part A + Part B tests failed as expected).

---

### Prompt 13 — Custody Port to `batchfetch.js` (Gate + Deep) & `watch.js` Steady-State (`9c04670` + Rulings 13b/13c)

- **Edited File SHA-256 Transitions (from `9c04670`):**
  - `src/lib/chain/batchfetch.js`:
    - Before: `cdc0684477252ba6bc28b5db590c3f29a0db98b6bdfb4400305005d15ce39989`
    - After: `53c47e310aa111ef2a1c1016e1a78999efd9650da8c6344485a699c7999aac39`
  - `src/lib/chain/custody.js` (`poolVerification: false` guard, prefetched signatures/Batch A passthrough, `options.fetchImpl`):
    - Before: `ba4764f92cbd758c21f454f6fe02c53c2894a7b79e6ff18f9f0e0ca2c43da381`
    - After: `6f86374d766e8f31a12a5f0cbbc1d6a149c8677d06c431b859b4bc20da4fc2ba`
  - `src/lib/ops/watch.js` (`steadyStateScan` custody-lite assembly + `solPriceUsd: null`):
    - Before: `43caa188dbd50eec4c0cc3e1755136d80c229e93900e39e054afafd804686297`
    - After: `fc50d7f926edd68bd5e2b89f6ded18dc375dc5b9cff612a92c4e23d46f53185b`
- **Untouched Protected Files Confirmed:**
  - `src/lib/risk.js`: `0ee0215c4c59c375a0f1dccfe7036f12d4044d4a950f2f7ab995c6a308358648`
  - `src/lib/solana.js`: `60f8ce9774e9ef771960ac65e6492abe1b4c12a4a796afc10414054205b33b7e`
  - `src/lib/report.js`: `0a322decc532178ebe1ee4c3f388d984de3246184ed8f3fd35a1ca37145fa262`
  - `src/lib/config.js`: `330803edd0effa1b8b0e0fd73fa24ff34b7f6ef5ff9f008f7bafbf51f7f371d1`
  - `src/lib/memo.js`: `28e87da71ff97167db57b05656d11e06fc08c64c851b4ed9c0ea3b118c8ef880`
  - `src/lib/evidence/bundle.js`: `a04f53d7646fecd00b9dfab97088d949ad8c229a17e6a80d9e8172b97fe2f972`
  - `FREEZE.md`: `8f650175208d750aff23d66694742505e4f83cb9e39398c821aebaa9567f086c`
  - `cohort/scores.jsonl`: `63c14c48d14ad77ac4e8865e39181fbd9de8e57b3ff1ebb7dd14be2ccf121dda`
  - `cohort/state.json`: `e938d0289a8411da0130719d0794b1b0d2eaaa3ffcb23f4f45d2ea38ed83b5bc`
- **Closure of Prompt 12 Follow-up Gap:**
  - `fetchGateFacts`, `fetchDeepFacts`, and `watch.js` `steadyStateScan` now emit the full Prompt 11/12 custody fields (`supplyRaw`, `holderClasses`, `authorityBalances`, `creatorHoldings`, `exitProbe`, `withdrawalControl`, `shadowSignatures`, `observationSlot`), moving all batch, gate, scan, and watch paths onto float-mode scoring (`risk.js`).
  - `test/step2-parity.test.js` has been restored to full unprojected parity (`assert.deepEqual(scoreMint(batchedFacts), scoreMint(frozenFacts))`), removing the temporary `legacyProjection` workaround from Prompt 12b Ruling 1.
- **Updated Round Contracts & Batched-Layer SOL Price Policy (Prompt 13b Ruling A):**
  - **Gate tier (`fetchGateFacts`):** **2 rounds** (Round 1 wave including speculative `getSignaturesForAddress` = 15 calls + Round 2 custody Batch A `getMultipleAccounts` on top-20 holders + derived curve PDA = 1 call, total **16 calls**; `poolVerification: false`).
  - **Deep tier (`fetchDeepFacts`):** standard scans run **2 rounds** (Round 1 wave + merged Round 2 combining `holderAccounts` and curve PDA = **16 calls**; `holderAccounts` retains only the original top-20 addresses), plus conditional custody rounds (`<= 2` pool verification batches and `<= 2` LP `getTokenLargestAccounts` calls) when off-curve pool candidates exist (`poolVerification: true`). Even on failed `getTokenLargestAccounts`, merged Round 2 issues Batch A for `[curvePda]` (2 rounds total).
  - **Watch steady-state (`steadyStateScan`):** `<= 5` calls/mint (`<= 4` Wave 1 calls including `getSignaturesForAddress` + `1` custody Batch A call; `poolVerification: false`).
  - **Batched-layer SOL price policy:** A replayable facts layer must never perform unrecorded external HTTP fetches. `fetchGateFacts`, `fetchDeepFacts`, and `watch.js` `steadyStateScan` always pass an explicit `solPriceUsd` (`options.solPriceUsd ?? null` in `batchfetch.js`; `null` in `steadyStateScan`), so `buildCustodyFacts` never invokes `fetchSolPriceUsd` on batched/watch paths. `facts.exitProbe` deterministically reports `'price-unavailable'` and pool depth stays `null` unless the caller supplies `options.solPriceUsd`. `src/lib/solana.js` retains live price resolution.
- **Restored & Corrected Test Pins (Prompt 13 + Rulings 13b B/C/D + Ruling 13c):**
  1. `test/step2-parity.test.js` (**RESTORED** — Prompt 12b Ruling 1):
     - Old expectation: `scoreMint(batchedFacts)` compared against `scoreMint(legacyProjection(frozenFacts))` under stubbed fetch.
     - New expectation: full `assert.deepEqual(scoreMint(batchedFacts), scoreMint(frozenFacts))` with `installFrozenFetchStub` wrapping both producers (offline, deterministic `solPriceUsd: null`).
  2. `test/step2-stub.js` (Prompt 13b Ruling B): added `case "getSignaturesForAddress": return [];` to `makeResponder()` so HTTP stub test servers (`audit-a2`, `audit-a6`, `audit-e1`, `step10-part-b`, `step10-part-c`, `step6-sellsim`, `step9-batch`) handle Round 1 / Wave 1 signature fetches cleanly.
  3. `test/step2-batchfetch.test.js:34,67,104` (Prompt 13b Ruling D):
     - Old expectations: gate tests `rounds.length === 1` (`waveCount === 1`); failed largest-accounts deep scan `rounds.length === 1`.
     - New expectations: gate tests `rounds.length === 2` (`waveCount === 2`); failed largest-accounts deep scan `rounds.length === 2` (Batch A still reads `[curvePda]`).
  4. `test/step2-invalid-address.test.js:98,111` (Prompt 13b Ruling D):
     - Old expectations: gate `rounds.length === 1`, `calls === 14`; deep `calls === 15`.
     - New expectations: gate `rounds.length === 2`, `calls === 16`; deep `calls === 16`.
  5. `test/step2-tlv.test.js:218` (Prompt 13b Ruling D): `rounds.length` `1 -> 2`.
  6. `test/step5-rpc-timeout.test.js:124` (Prompt 13b Ruling D): gate control `transport.calls.length` `14 -> 16`.
  7. `test/audit-a7-batch.test.js:61` (Prompt 13b Ruling D): duplicate cache-hit shared `calls` `14 -> 16`.
  8. `test/step9-batch.test.js:98` (Prompt 13b Ruling D): concurrency in-flight call ceiling updated from `14` (`2 * 14`) per scan wave to `15` (`2 * 15`), matching 15 concurrent calls in Round 1.
  9. `test/audit-e2-cli-strict.test.js:489` (`E2 case 16: GOLDENS` — Prompt 13b Ruling C):
     - Old expectations: `MINT_CLASSIC` in legacy mode (`score: 15`, medium `concentration`, `calls_used: 14`, `pair_count: 15`, `watch_preset` `calls_used: 3`).
     - New expectations: `MINT_CLASSIC` in float mode (`score: 25`, high `concentration` 50% + `exit-depth-indeterminate`, `confidence: high`, `calls_used: 16`, `pair_count: 16`, `watch_preset` `calls_used: 5`, updated custody fields in `scan_bundle`/`scan_deep`/`scan_deep_bundle`).
  10. `test/audit-e3-proscore-unavailable.test.js:250,280` (Prompt 13b Ruling C): `out.score` updated from `15` to `25`.
  11. `test/step9-watch.test.js:193,210` (Prompt 13b Ruling C): synthetic baseline alert expectation updated from `['score-movement']` to `['new-high-severity-flag', 'score-movement']` because float-mode `concentration` on `MINT_CLASSIC` has severity `high`.
  12. `test/step8-bundle.test.js:103,111` (Prompt 13b Ruling A): tampered holder `amount` changed from `"900000"` (score-neutral 25 == 25 due to 25-pt whale cap) to `"100000"` (drops `Owner1` aggregate from 50% to 20% of float, failing `score-recompute` as intended).
  13. `test/step8-bundle.test.js:175,182` (`anchor-present bundle` — Prompt 13c Option 1): added `tier: "gate"` to `buildBundle(...)`. The test captured a gate-tier scan (`fetchGateFacts`) without declaring `tier`, causing `verifyBundle`'s legacy tier-less heuristic (`bundle.js:419`) to infer `"deep"` once Batch A produced a `holder-accounts` pair group; real historical tier-less bundles predate custody and carry no Batch A pair.
- **Pre-fix Failing-First Run (`node --test test/step2-parity.test.js test/prompt13-custody-port.test.js` on `9c04670`):** 0 pass, 6 fail (all expected).
- **Pre-existing Unrelated Live-Network Note (`test/step6-cli-holdersource.test.js:93`):** relies on live Jupiter quote API for `DEGRADED_MINT` and intermittently falls back to Layer 3 transfer probe depending on external quote state; excluded from Prompt 13 acceptance gate per Prompt 13b Item E (`sellsim.js` and `cli.js` untouched).

---

### Prompt 15 — Study v2 Collection Tooling (`a889faa` + Rulings 15b)

- **New Deliverable SHA-256 Hashes:**
  - `study/STUDY-DESIGN-V2.md`: `f427c85dc38d684b442896f9b018da9cce9657cc6aa9d16df39a4fc655bf7d67` (verbatim Appendix A locked study design copy)
  - `cohort-tools/shadow-risk-v1.js`: `c0bcc52e91b5e6553b9da6af77c27ed179dc86c04c295c39e9f48e202552b647` (extracted byte-identical via `git show 2e73924:src/lib/risk.js`, zero header added per Ruling 3)
  - `cohort-tools/lib-v2.mjs`: `24a197201529ed74ccefca7d20c091c3f6317318393aecd800556ba0e0cc2e68`
  - `cohort-tools/run-cohort-v2.mjs`: `b126d0c29e4f1487b6c05ebaf1b70beeff28206b7f04139d9d234c370f8fdc02`
  - `cohort-tools/test-v2.mjs`: `c7994cac57192a763bd61da3afdf696ad50a97cb71e9e38f71d126fa93836653`
- **V1 Cohort Data Verified Untouched (Before & After):**
  - `cohort/scores.jsonl`: `63c14c48d14ad77ac4e8865e39181fbd9de8e57b3ff1ebb7dd14be2ccf121dda`
  - `cohort/state.json`: `e938d0289a8411da0130719d0794b1b0d2eaaa3ffcb23f4f45d2ea38ed83b5bc`
- **§2 RugCheck Categorical Verdict Verification (`raw.risks[].level` rollup — Ruling 1):**
  - Live `GET /v1/tokens/<mint>/report/summary` responses fetched 2026-11-28 for BONK (`DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263`, HTTP 200) and two fresh pump.fun mints (`5Z5JMY1pnM5BDczzp5EJhRLgn3jxgZurmF7jmsjfpump`, `NUeWLfytGwZ1zhiyBLHUxZPZG97RZ74HvvMRW9V8jqM`, HTTP 200), plus cross-check across all 80 archived summaries in `cohort/scores.jsonl` (34 `"danger"`, 1 warn-only, 45 `risks: []`), confirm `/report/summary` has top-level keys `['tokenProgram', 'tokenType', 'risks', 'score', 'score_normalised', 'lpLockedPct']` and **no top-level categorical verdict field**.
  - Pilot mints `4wopERxtKHjzaANSywo9BVVycGJ7q7uXJ38Q6EoCpump` and `EHPugw1ghE46BeySAa7cHvoZHwYometbp1aK1Q7jpump` (and unindexed fresh mints) return HTTP 400 `{"error": "unable to generate report"}`.
  - Operationalization in `rugcheckVerdict(raw)`: reads `raw.risks[].level` rollup (`!Array.isArray(raw?.risks) -> null`; any `level === "danger" -> "DANGER"`; else any `level === "warn" -> "WARNING"`; else `"GOOD"`). Action per A.2: `1` iff verdict is `"DANGER"`. BONK's rollup verdict is `"WARNING"` (single `"warn"` `"Mutable metadata"` item), yielding action `0` identically to `"GOOD"`; failed/HTTP-400 captures store `verdict: null` and are never backfilled.
- **§3 Runner Operationalization Notes (Rulings 2–4):**
  - **Gates & State:** `verifyFrozenHash` validates `src/lib/risk.js === FROZEN_RISK_SHA256` (`0ee0215c...`) before scoring/init/horizons/reconciliation; `loadCalendar` requires `cohort-v2/calendar.json` (`{ windows: [4 UTC YYYY-MM-DD dates] }`); `init` creates `cohort-v2/state.json` (`version: 2`, `study: "launchguard-pro-study-v2"`).
  - **Error Taxonomy (Ruling 2):** `MintNotFoundError` (`kind === "mint-not-found"`) -> `"mint-not-found"`; `RpcError` (`kind === "timeout"`) -> `"rpc-timeout"`; thrown errors carrying `kind === "insufficient-evidence"` -> `"insufficient-evidence"`; remaining `RpcError` kinds (`rate-limited`, `unreachable`, `rpc`, `aborted`) and generic throws -> `"rpc-error"`. Non-throwing degraded scans return `facts` and score through `scoreMint` as `verdict_class.class === "indeterminate"` with `indeterminateReasons`.
  - **DexScreener Mint-Level Aggregate (Ruling 4):** `parseDexScreenerAggregate(raw)` filters finite `priceUsd > 0`, deduplicates repeated `pairAddress` entries by keeping higher finite `liquidity.usd` (first seen if equal/absent), sums finite `liquidity.usd` across deduplicated pools (returning `null` when none report finite liquidity), and picks `priceUsd` from the highest-liquidity pool breaking ties by `pairAddress` ascending.
  - **Enrollment, Primary, Horizons & Reconciliation:** quota `25` per calendar UTC day in `(created_timestamp asc, mint asc)` order (`enrollment.jsonl` append-only; overflow marked `observed-not-enrolled` in `state.json`); primary scan runs at 45–75 min (`>75m` records `scan-failed` / `"missed-deadline"`, action `0`, shadow unavailable, RugCheck + DexScreener baseline still captured); `horizons` re-scores from fresh facts at `+12h` (deadline `+14h`) and `+24h` (deadline `+26h`) into `horizons.jsonl` (without RugCheck, baseline, or shadow); `close-window <YYYY-MM-DD>` replays day launches, appends missed canonical top-25 mints as `enrolled-missed` + primary `"missed-enrollment"` (with close-time baseline marked `close_time_baseline: true`), preserves all existing enrollees, and writes `reconciliation-<date>.json`.

---

### Prompt 16 — Study v2 Labelling, Analysis, and Controls (`6f9da44` + Rulings 16b)

- **Created / Edited Deliverable SHA-256 Hashes:**
  - `cohort-tools/lib-v2.mjs`: `47ae2c61a8f8f38d9dc1b51c650ed297e5c8ceac74f03c654c017b3bf7d5a0d0` (added §1 label math `priceCollapse`, `liquidityCollapse`, `vanishedStatus`, `compositeWentBad`; Ruling 2 `deriveVenueCheckFromFacts`; §13 `analyzeStudy`)
  - `cohort-tools/label-v2.mjs`: `6828b36e2f4dc0c1c5c97857bc901521c29a851b6736f0528f4e273bf3a5c0fe`
  - `cohort-tools/analyze-v2.mjs`: `eb463d2b548283de20359c88712d671224828d389218060518adda8ff9e61b51`
  - `cohort-tools/controls-v2.mjs`: `c9f0be0f3551ad6c5a75cabc4e4376688425957cc759b77b2acd910ad290157f`
  - `cohort-tools/test-v2-label.mjs`: `18e101517a996bf180933745784b68696b7bb8a1257b95b6500680ae9ac4515d`
  - `cohort-tools/test-v2-analyze.mjs`: `64c5f849c72da3fe9957090548c22a7e31f5d3f0ff083bef785bdd098211961b`
  - `cohort-tools/fixtures/expected.json`: `8c27af51ea2bd316b56a44cb7d106c4a05f06715e5699cdae7cfa522b4310b02`
  - `cohort-tools/fixtures/4wopERxtKHjzaANSywo9BVVycGJ7q7uXJ38Q6EoCpump.json`: `1d5e8158cc04e1d23b11140d2506d1373c0d4dc29018268a27311a7b69acee76`
  - `cohort-tools/fixtures/EHPugw1ghE46BeySAa7cHvoZHwYometbp1aK1Q7jpump.json`: `ed47708e3d59154373c8988694ef4f67f4229edb7c48d499edb3f62ab2230586`
  - `cohort-tools/fixtures/DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263.json`: `3e803d591a6b5853d1558a02de579d5fc95473b8ad9c00d7461676ce16e2c728`
- **V1 Cohort Data Verified Untouched:**
  - `cohort/scores.jsonl`: `63c14c48d14ad77ac4e8865e39181fbd9de8e57b3ff1ebb7dd14be2ccf121dda`
  - `cohort/state.json`: `e938d0289a8411da0130719d0794b1b0d2eaaa3ffcb23f4f45d2ea38ed83b5bc`
- **Rulings Operationalized (Prompt 16b Rulings 1–4):**
  - **Label Anchor (Ruling 1):** `label-v2.mjs` anchors at `Date.parse(primary.scheduled_at) + 168 h` (`created_timestamp + 169 h`), scheduling attempts at `+0/+1/+3/+6/+12 h` (`+168/+169/+171/+174/+180 h` from `scheduled_at`) with earliest valid winning and hard stop at `target + 12 h`.
  - **Venue Check Derivation (`deriveVenueCheckFromFacts` — Ruling 2):** combines `facts.liquidity` AND `facts.holderClasses` because `fetchLiquidity` GPA covers only 5 of 8 venues (`raydiumAmmV4`, `meteoraDlmm`, `meteoraDammV2`, `meteoraDammV1`, `orcaWhirlpool`, omitting `pumpswap`, `raydium-cpmm`, `raydium-clmm`, `meteora-dbc`, and the bonding curve), whereas `holderClasses` classifies verified vaults across all 8. Any positive signal (`liquidity.status === "detected"` or verified `pool-vault`/`bonding-curve`) yields `livePoolFound: true`; `livePoolFound: false` requires `liquidity.status === "not-detected"` AND zero verified custody pools; otherwise `livePoolFound: null`.
  - **§13 Decision Rule Order & Paired Populations (Rulings 3–4):** evaluates Controls -> Sample -> Coverage (≥80%) -> Comparator Sample (≥60 paired resolved with `rugcheck.action !== null`, ≥15 paired bad) -> Resolved Bars (`hit >= 0.50`, `fdp <= 0.40`, `costMargin >= 5`, `paired: productHit >= rcHit && productFdp < rcFdp`) -> Worst-case pass-robustness check over unresolved outcomes (applied simultaneously to product and baselines/RugCheck).
- **Pre-registration Controls (`node cohort-tools/controls-v2.mjs record && check`, run against `risk.js` `0ee0215c...`):**
  - `controls-v2.mjs record`: wrote `cohort-tools/fixtures/expected.json` (`expected_json_sha256`: `8c27af51ea2bd316b56a44cb7d106c4a05f06715e5699cdae7cfa522b4310b02`).
  - `controls-v2.mjs check`: **`overall: "pass"`**; all 5 A.6 synthetic label cases (`migration`, `disappearance`, `absent-baseline`, `source-outage`, `vanished`) passed; fixture replay outputs:
    - `4wopERxtKHjzaANSywo9BVVycGJ7q7uXJ38Q6EoCpump` (Pokecity): `score: 25`, `band: "LOWER OBSERVED RISK"`, `gate: null`, `determinate: false`, `indeterminateReasons: ["exit-depth"]`, flags `["concentration", "no-liquidity-detected"]`.
    - `EHPugw1ghE46BeySAa7cHvoZHwYometbp1aK1Q7jpump` (MONEYBIZ): `score: 25`, `band: "LOWER OBSERVED RISK"`, `gate: null`, `determinate: false`, `indeterminateReasons: ["exit-depth"]`, flags `["concentration"]`.
    - `DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263` (BONK): `score: 6`, `band: "LOWER OBSERVED RISK"`, `gate: null`, `determinate: false`, `indeterminateReasons: ["exit-depth"]`, flags `["concentration"]`.

---

## Prompt 17 — Study v2 registration files (window calendar + bundle manifest)

- **Window calendar (`cohort-v2/calendar.json`):** Created with fixed UTC windows `["2026-11-30","2026-12-01","2026-12-02","2026-12-03"]` (SHA-256 `e3f391de30a1239461976ac7aaac9337873e37538a3d1f2d0ab47f6071e6de04`).
- **Registration manifest (`study/REGISTRATION.md`):** Created byte-for-byte from the approved manifest template; verified SHA-256 `c4c55c1abce73e8a17889ccd188087388b4548325a4290d55e34a06acef74ff0` (the registration bundle hash).
- **Manifest hash checks:** All 10 SHA-256 entries listed in `study/REGISTRATION.md` (`study/STUDY-DESIGN-V2.md`, `FREEZE.md`, `src/lib/risk.js`, `cohort-tools/lib-v2.mjs`, `cohort-tools/run-cohort-v2.mjs`, `cohort-tools/label-v2.mjs`, `cohort-tools/analyze-v2.mjs`, `cohort-tools/controls-v2.mjs`, `cohort-tools/shadow-risk-v1.js`, `cohort-tools/fixtures/expected.json`) recomputed cleanly against the working tree and matched 10/10.
- **Initialization & controls dry run:**
  - `node cohort-tools/run-cohort-v2.mjs init` initialized `cohort-v2/state.json` (untracked/local) against windows `["2026-11-30","2026-12-01","2026-12-02","2026-12-03"]` with `frozen_risk_sha256: "0ee0215c4c59c375a0f1dccfe7036f12d4044d4a950f2f7ab995c6a308358648"`.
  - `node cohort-tools/controls-v2.mjs check` returned `"overall": "pass"` (all 3 `perMint` positive-control checks and all 5 `labelCases` passed).

---

## Prompt 19 — Study v2 registration records (append-only evidence)

- **Registration records (`study/REGISTRATION-RECORDS.md`):** Created verbatim as a separate append-only record (not part of the registration bundle) capturing both pre-window-1 registrations and the owner's 2026-11-29 devnet decision:
  - Public GitHub commit: `7e276cec7c623638fe16644f55f1860f1a9d3d14` (`wyze69-sys/launchguard`, `STUDY-V2-REGISTRATION.md`), committed 2026-11-29 00:06 Asia/Phnom_Penh.
  - Solana devnet memo tx: `5BKZmDnFtbD6vgYqzGQCSVCjVsz8QAVusDNWQ8kSMNWYj5DLWNVtchDZkNTXVXYejraFpsPdnMrAosGjjcP5K4mL` (slot `527495758`, 2026-11-29 13:22 Asia/Phnom_Penh, signed by `8bWFLsvxctcnxwGrXzAiPb1eTsJU6hJxwRtJGQkVkzLM`).
- **Immutability verification:** `study/REGISTRATION.md` left completely untouched (SHA-256 remains `c4c55c1abce73e8a17889ccd188087388b4548325a4290d55e34a06acef74ff0`), and no code or Prompt 17 registered file changed (10/10 manifest SHA-256 hashes unchanged).

---

## Prompt 18 — README accuracy update (study v2, float concentration, layout)

- **README updates (`README.md`):** Applied the 4 verbatim documentation updates:
  1. **What it checks §2:** Updated holder concentration description to float-based measurement, unified component, pool-exclusion requirements (verified pool, `>= $10,000` two-sided depth, LP locked beyond 7 days), `$1,000` exit probe flag (`< $800`), and indeterminate reporting when float is unknown.
  2. **Validation:** Updated to study v2 protocol (`study/STUDY-DESIGN-V2.md`, 4 fixed UTC windows `2026-11-30` to `2026-12-03`, 25/day = 100 total, 12h/24h blind horizons, three-valued 7d DexScreener labelling, pre-registered bars & inconclusive rule, `study/REGISTRATION.md` bundle published in `7e276cec` in `wyze69-sys/launchguard`, pilot `cohort/` note, `cohort-v2/`).
  3. **Project layout:** Added subfolder names (`chain/`, `venues/`, `scoring/`, `checks/`, `evidence/`, `ops/`) and `custody.js`, updated `FREEZE.md` note (A-10 + v2 re-freeze), updated `test/` count to 564 tests, and added `study/`, `cohort-v2/`, `cohort/`, and `cohort-tools/` descriptions.
- **Immutability & verification:** No registered study file was touched (`study/REGISTRATION.md` SHA-256 `c4c55c1abce73e8a17889ccd188087388b4548325a4290d55e34a06acef74ff0` and all 10 manifest hashes unchanged); `node --test "test/*.test.js"` passed 564/564.

---

## Prompt 20 — CLI UX round (help, human output, progress, colour)

- **New UI module (`src/lib/ops/cli-ui.js`) & CLI wiring (`src/cli.js`):**
  - Deterministic output mode resolution (`resolveOutputMode`: last `--human`/`--json` flag > `LAUNCHGUARD_JSON=1`/`LAUNCHGUARD_HUMAN=1` > `process.stdout.isTTY`).
  - Real help system (`help`, `help <command>`, `--help`, `-h`, bare invocation in HUMAN mode, `help <unknown>` -> stderr + exit 2) and `--version` (`launchguard-pro 0.1.0` read at runtime from `package.json`).
  - Full HUMAN rendering on stdout for `gate`, `scan`, `sellsim`, and `batch` (with `watch`, `timeline`, `verify-bundle`, `doctor` keeping JSON stdout), plus HUMAN errors on stderr (`ERROR — Usage error:` / `ERROR — <kind>:`, `Fix:`, `Try: launchguard-pro help <command>`).
  - Braille progress spinner on stderr for `gate`, `scan`, `sellsim` in HUMAN mode when `process.stderr.isTTY` and `LAUNCHGUARD_NO_PROGRESS !== "1"`, cleared before output prints.
  - ANSI colour on verdict words (`ALLOW` green, `WARN` yellow, `BLOCK` red) and stderr `ERROR` prefix (red) when HUMAN + `process.stdout.isTTY` + `NO_COLOR` unset + `TERM !== "dumb"`.
- **§7 Test-pin updates (old `--human` routing -> new HUMAN stdout routing):**
  1. `test/step3-cli.test.js:79` (`CLI gate --human`): before: `JSON.parse(stdout)` + `stderr.startsWith("BLOCK")`; after: `assert.throws(() => JSON.parse(stdout))` + `stdout.startsWith("BLOCK")` + `stdout.includes("mintAuthorityActive")` + `stderr === ""`.
  2. `test/step10-part-a-cli-parser.test.js:117,136` (`A2`): before: `--human gate` expected `stderr` `/^ALLOW — /` + `JSON.parse(stdout)`, `--human frobnicate` expected `JSON.parse(stdout)`; after: `--human gate` asserts `stdout` `/^ALLOW — /` & `/Mint:/` + `stderr === ""`, `--human frobnicate` asserts `stdout === ""` + `stderr` `/ERROR — Usage error:.*frobnicate/`.
  3. `test/step10-part-c-wording.test.js:374` (`C10`): before: `--human` asserted `res.stderr` `/holder_count is a floor/` + `JSON.parse(res.stdout)`; after: `--human` asserts `res.stdout` `/holder_count is a floor/` + `res.stderr === ""`, and `--json` asserts `facts`/`confidence` JSON contract unchanged.
  4. `test/audit-a6-gate-proscore-cli.test.js:228` (`#14`): before: `scan ... --human` parsed `stdout` JSON + checked `stderr` `^BLOCK\b`; after: JSON mode verifies `out.gate`/`deep`/`proAssessment`/`bundle`, and `--human` asserts `stdout` `^BLOCK\b` + `transfersPaused` + `stderr === ""`.
  5. `test/audit-e2-cli-strict.test.js:450` (`E2 case 15`): before: `--bogus --lenient --human` expected `JSON.parse(stdout)` + `ALLOW —` on `stderr`; after: `WARNING:.*--bogus` on `stderr`, `^ALLOW —` on `stdout` (non-JSON).
  6. `test/step6-cli-holdersource.test.js:82-109` (`repair-cli`): before: `cliSellsim` passed `--human` and parsed `stdout` JSON + checked `stderr.startsWith("A sell of...")`; after: `cliSellsim` uses JSON mode for `sell_simulation` assertions, and `--human` asserts `stdout.startsWith("A sell of 1000000 base units")` + no `degrad`/`coverage` + `stderr === ""`.
- **New UX tests (`test/test-cli-ux.mjs`):** Added 9 tests covering global/per-command help, `help bogus`, `--version`, bare invocation, `resolveOutputMode`, JSON unknown-command contract, HUMAN rendering, `NO_COLOR`/`TERM=dumb`, and progress spinner.




