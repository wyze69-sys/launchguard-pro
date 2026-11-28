# LaunchGuard Pro — Code Audit & Reorganization Verification Report

**Audit Date:** 2026-11-28  
**Scope:** Full repository (`src/`, `test/`, `cohort-tools/`, `docs/JSON_CONTRACT_V1.md`, `FREEZE.md`, `CHECKPOINT.md`, `policies/`, `cohort/`)  
**Mode:** Report-only (zero code changes made during audit; Part 1 reorganization completed and verified prior to Part 2).

## Executive Summary

| Category | Count |
|---|---:|
| **Total Findings** | **25** |
| **By Severity — Critical** | 4 |
| **By Severity — Major** | 10 |
| **By Severity — Minor** | 10 |
| **By Severity — Nit** | 1 |
| **By Status — CONFIRMED** | 25 |
| **By Status — SUSPECTED** | 0 |

---

## Findings

### 1. Windows `import.meta.url` main-guard mismatch causes CLI to silently exit 0 with no output
- **Severity:** critical
- **Status:** CONFIRMED
- **Location:** [src/cli.js](file:///d:/PROJECT/launchguard-pro/src/cli.js#L653-L662)
- **Explanation:** The CLI entrypoint guard checks `if (import.meta.url === \`file://${process.argv[1]}\`)`. On Windows, `import.meta.url` is `file:///D:/PROJECT/launchguard-pro/src/cli.js` (three slashes + forward slashes), whereas `process.argv[1]` is `D:\PROJECT\launchguard-pro\src\cli.js` (backslashes, no leading slash). They never match, so `main()` is never invoked and Node exits `0` with empty `stdout` and `stderr`.
- **Trigger:** Running `node src/cli.js <any-command>` (or `npx launchguard-pro ...`) on Windows.
- **Evidence:** Running the baseline and post-move test suites on Windows (`Node.js v24.16.0`) fails 26 CLI-subprocess tests across `test/step2-invalid-address.test.js`, `test/step3-cli.test.js`, `test/step5-rpc-timeout.test.js`, `test/step6-cli-holdersource.test.js`, `test/step9-batch-streaming.test.js`, `test/step9-cli-integration.test.js`, and `test/step9-repair-l9.test.js` with `code: 0` and empty stdout (`SyntaxError: Unexpected end of JSON input` / `0 !== 1` / `0 !== 2` / timed out waiting for stdout lines).
- **Suggested Fix Direction:** Compare `import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href` (guarded by `process.argv[1]`) using `node:url` and `node:fs`.

---

### 2. `test/step6-sellsim.test.js` uses `URL.prototype.pathname` as a filesystem path on Windows
- **Severity:** minor (test-only)
- **Status:** CONFIRMED
- **Location:** [test/step6-sellsim.test.js](file:///d:/PROJECT/launchguard-pro/test/step6-sellsim.test.js#L1001)
- **Explanation:** Test `R3-F4` resolves the CLI path via `new URL("../src/cli.js", import.meta.url).pathname`. On Windows, `.pathname` returns `/D:/PROJECT/launchguard-pro/src/cli.js` with a leading slash, which Node interprets relative to the drive root as `D:\D:\PROJECT\launchguard-pro\src\cli.js` (`MODULE_NOT_FOUND`).
- **Trigger:** Running `node --test test/step6-sellsim.test.js` on Windows.
- **Evidence:** Observed test failure:
  `Error: Cannot find module 'D:\D:\PROJECT\launchguard-pro\src\cli.js'` on command `C:\Program Files\nodejs\node.exe /D:/PROJECT/launchguard-pro/src/cli.js gate ...`.
- **Suggested Fix Direction:** Use `fileURLToPath(new URL("../src/cli.js", import.meta.url))` from `node:url`.

---

### 3. Cancelable Jupiter Lock and Streamflow escrows are counted as locked and risk-reducing
- **Severity:** critical
- **Status:** CONFIRMED
- **Location:** [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L82), [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L92-L114), [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L328-L393), [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L403-L460), [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L667-L708), [src/lib/chain/layouts.js](file:///d:/PROJECT/launchguard-pro/src/lib/chain/layouts.js#L318)
- **Explanation:** Both lockers decode whether a lock can be unilaterally cancelled by its creator/sender (`cancelMode` in Jupiter Lock, `cancelableBySender` at offset `457` in Streamflow), yet `decodeStreamflowContract` ignores `cancelableBySender` completely and `classifyLpEvidence` never checks `decoded.cancelMode !== 0` or `cancelableBySender`. A lock that the deployer can cancel at any moment is placed into the `locked` bucket, triggers `riskReduction` ("majority of LP supply is incinerator-held or locked beyond 6 months"), and outputs `withdrawalControl.assessment = "majority-not-withdrawable-by-any-single-party"`.
- **Trigger:** An LP pool whose tokens sit in a Jupiter Lock escrow with `cancelMode !== 0` (e.g. `1`, `2`, `3`) or a Streamflow contract with `cancelableBySender = 1`.
- **Evidence:** Read-only reproduction via `classifyLpEvidence`:
  `F3: {"jupLocked":"100.00","jupRR":true,"jupWC":"majority-not-withdrawable-by-any-single-party","sfLocked":"100.00","sfRR":true,"sfWC":"majority-not-withdrawable-by-any-single-party"}`
- **Suggested Fix Direction:** Surface cancelability on decoded locker records and exclude cancelable-by-creator/sender locks from irreducible `locked` / `riskReduction` / `majority-not-withdrawable-by-any-single-party` claims (treat them as revocable/cancelable or unclassified/high-risk).

---

### 4. Already-vested (unlocked but unclaimed) LP tokens are counted 100% as locked and long-locked
- **Severity:** critical
- **Status:** CONFIRMED
- **Location:** [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L340), [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L364-L377), [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L415), [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L439-L445), [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L667-L686)
- **Explanation:** Both Jupiter Lock and Streamflow compute `remaining = totalLockedAmount - totalClaimedAmount` and treat the entire `remaining` balance as locked until `finalUnlockTime` (`endTime`) as long as `finalUnlockTime > now`. Tokens whose `cliffTime` or earlier vesting periods have already unlocked (`< now`) are immediately withdrawable by the recipient if unclaimed, yet `classifyLpEvidence` counts 100% of `remaining` as actively locked and eligible for the `> 6 months` `riskReduction` credit.
- **Trigger:** A vesting escrow with e.g. 99% `cliffUnlockAmount` already past `cliffTime` (`cliffTime < now`) and 1% vesting 200 days in the future, with `totalClaimedAmount = 0`.
- **Evidence:** Read-only reproduction via `classifyLpEvidence`:
  `F4: {"locked":"100.00","rr":true}` — 100% of LP is reported as locked and `riskReduction.applies = true`, even though 99% is immediately claimable right now.
- **Suggested Fix Direction:** Compute the currently-unvested (still-locked) portion from the schedule (`startTime`, `cliffTime`, `cliffUnlockAmount`, `frequency`/`period`, `amountPerPeriod`, `numberOfPeriod`, `totalClaimedAmount`, `now`) and similarly compute the portion still locked beyond 6 months for `riskReduction`.

---

### 5. Watch mode steady-state path freezes Token-2022 `extensions` forever and misses live pauses/freezes
- **Severity:** critical
- **Status:** CONFIRMED
- **Location:** [src/lib/ops/watch.js](file:///d:/PROJECT/launchguard-pro/src/lib/ops/watch.js#L571), [src/lib/ops/watch.js](file:///d:/PROJECT/launchguard-pro/src/lib/ops/watch.js#L578), [src/lib/ops/watch.js](file:///d:/PROJECT/launchguard-pro/src/lib/ops/watch.js#L658), [src/lib/chain/batchfetch.js](file:///d:/PROJECT/launchguard-pro/src/lib/chain/batchfetch.js#L1018), [src/lib/chain/factcache.js](file:///d:/PROJECT/launchguard-pro/src/lib/chain/factcache.js#L46)
- **Explanation:** `fetchGateFacts` stores the entire `extensions` object (which includes mutable runtime states: `transfersPaused`, `effectiveFeeBasisPoints`, `scheduledFeeBasisPoints`, `transferFeeConfigAuthority`, `transferHookProgramId`, `pausableAuthorityActive`, `scaledUiAuthorityActive`) under `FACT_CLASS.IMMUTABLE` in `factcache`. On subsequent runs, `runWatch` takes `steadyStateScan` whenever `baseline.lpSummary.status === "detected"`, fetches the fresh `jsonParsed` mint account (`mintRes`), reads authorities and supply from `info`, **ignores `info.extensions`**, and passes the stale cached `extensions` object into `scoreMint(facts)`.
- **Trigger:** Watching a Token-2022 mint with a detected pool whose pause authority calls `pause()`, whose transfer fee increases/activates, or whose transfer-hook program changes between watch runs.
- **Evidence:** Read-only two-run `runWatch` reproduction where `pausableConfig.state.paused` flips `false` -> `true` before run 2:
  `F5: {"run1Gate":null,"run2ScanPath":"steady-state","run2Gate":null,"run2Status":"unchanged","alerts":0}` — run 2 misses the `transfersPaused` `BLOCK` gate entirely.
- **Suggested Fix Direction:** Re-extract mutable extension state (`transfersPaused`, active transfer fee schedule/authorities, hook program/authority, `defaultAccountState`) from the fresh `info` already fetched in `steadyStateScan` instead of reusing cached extension state as immutable.

---

### 6. `readRestrictionCorroboration` checks `"pausable"` instead of Solana's `"pausableConfig"`, breaking Custom 67 corroboration
- **Severity:** major
- **Status:** CONFIRMED
- **Location:** [src/lib/checks/sellsim.js](file:///d:/PROJECT/launchguard-pro/src/lib/checks/sellsim.js#L1091) (and synthetic test [test/step6-sellsim.test.js](file:///d:/PROJECT/launchguard-pro/test/step6-sellsim.test.js#L1730))
- **Explanation:** Live Solana `jsonParsed` mint accounts emit the pausable extension under `extension: "pausableConfig"` (as verified in `test/fixtures/step1/tlv-aaplx-scaledui.json`, `src/lib/solana.js:521,670`, and `src/lib/chain/tlv.js:64`). However, `readRestrictionCorroboration` checks `e?.extension === "pausable"`. When a Jupiter swap fails via CPI with bare Token-2022 error `Custom: 67` (`MintPaused`), corroboration returns `mintPaused: false`, causing `classifyFlowFailure` to downgrade a genuine paused-mint restriction to `inconclusive` (`unknown`) instead of `confirmed-restriction` (`sellProbeBlocked`).
- **Trigger:** Layer-2 or round-trip sell simulation on a paused Token-2022 mint where `Custom: 67` is returned without direct Token-2022 instruction attribution (e.g. CPI through an AMM/router).
- **Evidence:** Read-only reproduction calling `readRestrictionCorroboration`:
  `F6: {"realShape":{"mintPaused":false,"transferDisabled":false},"syntheticShape":{"mintPaused":true,"transferDisabled":false}}`
- **Suggested Fix Direction:** Match `e?.extension === "pausableConfig" || e?.extension === "pausable"` in `readRestrictionCorroboration`.

---

### 7. `parseMetadataAccount` decodes Metaplex `isMutable` and ignores it, using `updateAuthority !== null` instead
- **Severity:** major
- **Status:** CONFIRMED
- **Location:** [src/lib/checks/metadata.js](file:///d:/PROJECT/launchguard-pro/src/lib/checks/metadata.js#L59), [src/lib/checks/metadata.js](file:///d:/PROJECT/launchguard-pro/src/lib/checks/metadata.js#L65-L66)
- **Explanation:** In Metaplex Token Metadata, `isMutable: false` locks metadata permanently even when `updateAuthority` is non-zero (standard on pump.fun launches, where `isMutable = 0` while `updateAuthority` remains set). `parseMetadataAccount` parses `const isMutable = buf[off + 1] !== 0;` on line 59, then sets `metadataMutable: updateAuthority !== null` on line 66, discarding `isMutable`.
- **Trigger:** Any Metaplex token with `isMutable === false` and a non-zero `updateAuthority`.
- **Evidence:** Read-only reproduction calling `parseMetadataAccount` on a valid MetadataV1 buffer with non-zero `updateAuthority` and `isMutable = 0`:
  `F7: {"updateAuthority":"CVDFLCAjXhVWiPXH9nTCTpCgVzmDVoiPzNJYuccr1dqB","name":"T","symbol":"T","uri":"https://e.com","isMutable":false,"metadataMutable":true}`
- **Suggested Fix Direction:** Set `metadataMutable: isMutable && updateAuthority !== null` for Metaplex PDA metadata.

---

### 8. `cohort-tools/label.mjs` excludes all 40 Window-2 records and ignores `gate === "BLOCK"` in metrics
- **Severity:** major
- **Status:** CONFIRMED
- **Location:** [cohort-tools/label.mjs](file:///d:/PROJECT/launchguard-pro/cohort-tools/label.mjs#L91-L97), [cohort-tools/label.mjs](file:///d:/PROJECT/launchguard-pro/cohort-tools/label.mjs#L269)
- **Explanation:** Two bugs in the T+7d cohort labelling/reporting tool:
  1. `isAmendmentExcluded` returns `true` whenever a mint has no entry in `dexscreener_amendments.jsonl`, even though `dexscreener_amendments.jsonl` only covers the 40 Window-1 mints (`amend-dexrefs.mjs` was a one-off fix for Window 1). All 40 Window-2 records in `cohort/scores.jsonl` (37 of which have `label_excluded: false` and valid `dexscreener_ref.price_usd`) are treated as `amendmentExcluded` and will never be labelled by `label.mjs` (and `runLabel` line 207 assumes `g.amendment` exists).
  2. `computeMetrics` defines `const warned = (rec, t) => typeof rec.score === "number" && rec.score >= t;`, ignoring `rec.gate === "BLOCK"`. Per `FREEZE.md` A4/A6 ("BLOCK counts as warned only at analysis time (outside this freeze)"), a gated mint with `score < 30` is counted as NOT warned at `>=30` and `>=60`.
- **Trigger:** Running `cohort-tools/label.mjs` against `cohort/` when Window-2 records become due (2026-12-04), or evaluating any `gate === "BLOCK"` mint with `score < 30` in `computeMetrics`.
- **Evidence:** Read-only reproduction against the actual `cohort/scores.jsonl` (80 records) and `cohort/dexscreener_amendments.jsonl` (40 mints):
  `F8: {"total":80,"excluded":53,"due":27,"gatedHit30":{"num":0,"den":1}}` — all 40 Window-2 records (37 readable + 3 excluded) are added to the 13 Window-1 excluded records (`13 + 40 = 53`), leaving `due = 27` instead of `64`, and a gated `score: 0` `went-bad` mint yields `hit30: 0/1`.
- **Suggested Fix Direction:** Fall back to `rec.label_excluded` / `rec.dexscreener_ref` when a mint has no amendment in `dexscreener_amendments.jsonl`, and treat `rec.gate === "BLOCK"` as warned in `computeMetrics`.

---

### 9. `runRoundTripSimulation` includes pre-existing WSOL ATA balance in `wsolResidual`, corrupting measured loss %
- **Severity:** major
- **Status:** CONFIRMED
- **Location:** [src/lib/checks/sellsim.js](file:///d:/PROJECT/launchguard-pro/src/lib/checks/sellsim.js#L1737-L1743), [src/lib/checks/sellsim.js](file:///d:/PROJECT/launchguard-pro/src/lib/checks/sellsim.js#L1822-L1841)
- **Explanation:** When `inputMint === SOL_MINT`, `runRoundTripSimulation` reads `outPreLamports` for `holder.owner`, requests `wsolAta` in `sellSimAccounts`, and computes `gross = lamportDelta + fee + wsolResidual` where `wsolResidual` is the full post-simulation token balance of `wsolAta`. It never reads the pre-simulation WSOL ATA balance, so any pre-existing wrapped SOL already in the holder's WSOL ATA is added directly to `gross_out_raw`.
- **Trigger:** Running `runRoundTripSimulation` on a holder whose owner already has a non-zero WSOL ATA balance before the sell simulation.
- **Evidence:** Read-only reproduction where `buyAmountRaw = 10_000_000` (0.01 SOL) and the owner's WSOL ATA already holds 10 SOL (`10_000_000_000`):
  `F9: {"gross":"10010000000","wsolRes":"10000000000","lossPct":"-100000.0000"}` (reports a 100,000% gain instead of ~0% loss).
- **Suggested Fix Direction:** Read the pre-simulation WSOL ATA balance (via `getTokenAccountBalance`) and add only `max(0n, postWsol - preWsol)` (or `postWsol - preWsol`) as the wrapped residual delta.

---

### 10. `lp.js` checks majority plain-wallet LP control per token account instead of per owner
- **Severity:** major
- **Status:** CONFIRMED
- **Location:** [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L503-L506), [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L638)
- **Explanation:** `plainHolders` pushes one entry per token account, and line 638 checks `plainHoldersOut.find((h) => supply > 0n && BigInt(h.raw) * 2n > supply)`. A single plain wallet holding 60% of LP supply split across two token accounts (30% + 30%) fails to trigger `lp-majority-single-plain-wallet` (`high` weight) and causes `withdrawalControl.assessment` to report `"distributed-or-unclassified"` ("no single plain wallet holds a majority of outstanding LP supply").
- **Trigger:** One on-curve wallet owner holding >50% of LP supply split across two or more LP token accounts.
- **Evidence:** Read-only reproduction with one on-curve owner holding 300 + 300 out of 1000 LP tokens across two accounts:
  `F10: {"owner":"4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi","plainPct":"60.00","candidates":[],"wc":"distributed-or-unclassified"}`
- **Suggested Fix Direction:** Aggregate `plainHolders` raw balances by `owner` before testing `ownerTotalRaw * 2n > supply`.

---

### 11. U6 `fetchFirstSlotConcentration` ignores `signaturesTruncated` and consumes `isCreationTx` on non-pump transactions
- **Severity:** major
- **Status:** CONFIRMED
- **Location:** [src/lib/checks/deep.js](file:///d:/PROJECT/launchguard-pro/src/lib/checks/deep.js#L892-L934), [src/lib/checks/deep.js](file:///d:/PROJECT/launchguard-pro/src/lib/checks/deep.js#L947-L955)
- **Explanation:** Two defects in `fetchFirstSlotConcentration`:
  1. `paginateSignatures(..., { maxPages: 10 })` stops at 10,000 signatures (newest-first) and sets `sigCoverage.signaturesTruncated = true`. When truncated, `chronological = [...signatures].reverse()` starts at the 10,000th-newest transaction — NOT the bonding curve's creation transaction — yet the code treats it as `creationSlot` and `isCreationTx` and returns `status: "observed"`.
  2. In the `windowSigs` loop, `creationTxSeen = true` and `creationSlot = slot` are set on lines 925–928 **before** `if (!hasPump) continue;` on line 934. If the first transaction read has no pump instruction (e.g. a stray SOL transfer/dust), `isCreationTx` is consumed and `creationSlot` is set to that non-pump transaction's slot, preventing issuance-recipient exclusion on the actual creation transaction.
- **Trigger:** Any graduated/active pump.fun bonding curve with >10,000 signatures, or any curve whose earliest transaction in `windowSigs` lacks a `PUMP_PROGRAM_ID` instruction.
- **Evidence:** Read-only reproduction with 1,000 signatures (capped at `maxPages: 10` * `pageSize: 1000`? Note: `paginateSignatures` uses `pageSize = 1000`, so `1000` returned triggers `maxPages` loop; on `maxPages: 10` returning `1000` sigs each, `signaturesTruncated: true` — simulated here via `pageSize` boundary where 1000 sigs returned on page 10 or `maxPages=10` mock):
  `F11: {"status":"observed","creationSlot":100,"truncated":true,"sigsTruncated":true}`
- **Suggested Fix Direction:** When `sigCoverage.signaturesTruncated` is true, return `status: "truncated"` / `"not-available"` without fabricating `creationSlot` or first-slot deltas; move `creationSlot` / `isCreationTx` latching below `if (!hasPump) continue`.

---

### 12. U3 `classifyVenuePools` fails to exclude DEX pool vaults on global-authority AMMs when `venues` is omitted
- **Severity:** major
- **Status:** CONFIRMED
- **Location:** [src/lib/checks/deep.js](file:///d:/PROJECT/launchguard-pro/src/lib/checks/deep.js#L290-L301), [src/lib/checks/deep.js](file:///d:/PROJECT/launchguard-pro/src/lib/checks/deep.js#L333-L384), [src/cli.js](file:///d:/PROJECT/launchguard-pro/src/cli.js#L153-L161)
- **Explanation:** In `src/cli.js`, `runDeepScan` calls `buildSharedFundingReport` **without** passing `venues`. When `suppliedVenues` is undefined, `classifyVenuePools` falls back to branch `(b)`: reading `getAccountInfo(acct.owner)` for each top-holder token account's `owner` and checking if `owner` is owned by a DEX program (`VENUE_BY_PROGRAM`). That only works when the pool account itself is the token account's `owner` (PumpSwap / Meteora DLMM / Orca). For Raydium AMM v4, Raydium CPMM, Meteora DAMM v2, and Meteora DBC, the vault token account's `owner` is a **global program authority PDA** (e.g., Raydium Authority V4 `5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1`, Meteora Pool Authority), whose `getAccountInfo` owner is `11111111111111111111111111111111` (System Program), NOT the DEX program. Those authority PDAs are also absent from `PROGRAM_OWNERS` (`deep.js:290-301`), so U3 treats the DEX vault authority as a normal wallet and walks its ~100k+ transaction history.
- **Trigger:** `launchguard-pro scan <mint> --deep` on any token with a Raydium AMM v4, Raydium CPMM, Meteora DAMM v2, or Meteora DBC pool in its top 20 holders.
- **Evidence:** Code trace across [src/cli.js#L153-L161](file:///d:/PROJECT/launchguard-pro/src/cli.js#L153-L161) (`venues` not passed) -> [src/lib/checks/deep.js#L364-L382](file:///d:/PROJECT/launchguard-pro/src/lib/checks/deep.js#L364-L382) (`VENUE_BY_PROGRAM.get(acc.value.owner)` returns `undefined` for System-owned authority PDAs) -> [src/lib/checks/deep.js#L290-L301](file:///d:/PROJECT/launchguard-pro/src/lib/checks/deep.js#L290-L301) (only program IDs listed, no authority PDAs) -> [src/lib/checks/deep.js#L437-L440](file:///d:/PROJECT/launchguard-pro/src/lib/checks/deep.js#L437-L440) (`findEarliestFunder` walks the DEX authority).
- **Suggested Fix Direction:** Discover/pass `venues` (or look up pools via `discoverPools` / `assessPool` for the mint) into `buildSharedFundingReport` in `runDeepScan`, and/or include known immutable DEX authority PDAs in `PROGRAM_OWNERS` as a fallback.

---

### 13. `proscore.js` emits LP-control headlines and `lpControlRisk` from non-LP deep signals
- **Severity:** major
- **Status:** CONFIRMED
- **Location:** [src/lib/scoring/proscore.js](file:///d:/PROJECT/launchguard-pro/src/lib/scoring/proscore.js#L570-L585), [src/lib/scoring/proscore.js](file:///d:/PROJECT/launchguard-pro/src/lib/scoring/proscore.js#L612)
- **Explanation:** `highestWeight` is computed across `contributions` (which includes both LP signals and Step-7 deep signals `deployer-history`, `funding-linked-cluster-share`, `first-slot-buyer-concentration`). However, lines 580–585 and 612 map `highestWeight === "high"` / `"medium"` unconditionally to `"Pro LP-control check found a high-weight warning...: one plain wallet holds the majority of this pool’s LP..."` and `assessment.lpControlRisk = "high"`.
- **Trigger:** Calling `buildProAssessment` with `lpEvidence: null` (or clean LP) and a deep signal whose `signalCandidate.weight` is `"high"` or `"medium"`.
- **Evidence:** Read-only reproduction with `lpEvidence: null` and `deepSignals.fundingCluster.signalCandidate.weight = "high"`:
  `F13: {"lpControlRisk":"high","headline":"Pro LP-control check found a high-weight warning the core score does not price in: one plain wallet holds the majority of this pool’s LP and can pull its liquidity at will."}`
- **Suggested Fix Direction:** Compute `lpControlRisk` and LP-control headlines solely from the LP contributions, and handle deep-signal weights separately in the headline/assessment summary.

---

### 14. `scan --deep --bundle` skips deep signals, ignores `--deep-budget`, and violates FREEZE A6 in `--human` headlines
- **Severity:** major
- **Status:** CONFIRMED
- **Location:** [src/cli.js](file:///d:/PROJECT/launchguard-pro/src/cli.js#L83), [src/cli.js](file:///d:/PROJECT/launchguard-pro/src/cli.js#L217), [src/cli.js](file:///d:/PROJECT/launchguard-pro/src/cli.js#L416-L441)
- **Explanation:**
  1. The CLI usage line advertises `scan <mint> --deep [--deep-budget N] [--bundle <file>] [--human]`. However, when `--bundle <file>` is passed (line 416), `cli.js` executes `captureScan` and immediately `return 0;` on line 440, completely skipping `runDeepScan` (so the JSON output omits `deep` and `proAssessment` and ignores `--deep-budget`).
  2. Both `scan --deep` (line 217) and `scan --bundle` (line 439) format the `--human` headline starting with `SCAN — score ${result.score}/100 · band ${result.band}`, which violates `FREEZE.md` A6 whenever `result.gate === "BLOCK"` accompanies `band: "LOWER OBSERVED RISK"`.
- **Trigger:** Running `scan <mint> --deep --bundle out.json` or running `scan <gated-mint> --deep --human`.
- **Evidence:** Code inspection of [src/cli.js#L416-L444](file:///d:/PROJECT/launchguard-pro/src/cli.js#L416-L444) and [src/cli.js#L217](file:///d:/PROJECT/launchguard-pro/src/cli.js#L217) vs `FREEZE.md` A6 and `CHECKPOINT.md` Step 3.
- **Suggested Fix Direction:** Either run both `captureScan` and `runDeepScan` (or document `--bundle` and `--deep` as mutually exclusive), and lead `scan` `--human` headlines with `BLOCK` + `gatesFired` when `result.gate === "BLOCK"`.

---

### 15. `gate.js` `PRESETS[...]` lookup lacks own-property check, allowing `"toString"`/`"constructor"` to bypass validation or crash
- **Severity:** major
- **Status:** CONFIRMED
- **Location:** [src/lib/scoring/gate.js](file:///d:/PROJECT/launchguard-pro/src/lib/scoring/gate.js#L91), [src/lib/scoring/gate.js](file:///d:/PROJECT/launchguard-pro/src/lib/scoring/gate.js#L94), [src/lib/scoring/gate.js](file:///d:/PROJECT/launchguard-pro/src/lib/scoring/gate.js#L133)
- **Explanation:** `validatePolicy` checks `!PRESETS[raw.preset]` and `resolvePolicy` checks `!PRESETS[name]`. Because `PRESETS` is a plain object, prototype property names like `"toString"`, `"valueOf"`, or `"constructor"` are truthy. `validatePolicy({ preset: "toString" })` passes validation and produces `{ name: "toString", gates: {}, signals: {}, unknown: undefined }`, silently disabling `unknown: "warn"` and `warn_at_score` (and throwing later when `evaluateVerdict` destructures `policy.signals`). `resolvePolicy({ presetName: "toString" })` passes validation and throws an unhandled `DataCloneError` from `structuredClone(Object.prototype.toString)`.
- **Trigger:** Passing `--preset toString` on the CLI or `{ "preset": "toString" }` in a policy file.
- **Evidence:** Read-only reproduction:
  `F15: {"validateResult":{"name":"toString","gates":{},"signals":{}},"resolveErr":"DataCloneError: function toString() { [native code] } could not be cloned."}`
- **Suggested Fix Direction:** Use `Object.hasOwn(PRESETS, key)` (or `Object.create(null)`) for all `PRESETS` lookups.

---

### 16. `lp.js` throws `RangeError: Invalid time value` on permanent / max-i64 lock timestamps
- **Severity:** minor
- **Status:** CONFIRMED
- **Location:** [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L619), [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L629)
- **Explanation:** Both active and expired lock fact builders execute `new Date(lock.finalUnlockTime * 1000).toISOString()`. JavaScript `Date` only accepts timestamps up to `±8.64e15` ms (`±275,760` years). On-chain permanent locks or sentinel schedules using `i64::MAX` (`9223372036854775807`), `u64::MAX`, or large far-future epochs produce `NaN` in `Date` and throw `RangeError: Invalid time value`, crashing `classifyLpEvidence` / `fetchLpEvidence`.
- **Trigger:** An active or expired Jupiter Lock or Streamflow escrow whose `finalUnlockTime * 1000` exceeds `8.64e15` (or overflows `Number.MAX_SAFE_INTEGER`).
- **Evidence:** Read-only reproduction with `cliffTime: 9223372036854775807n` (`i64::MAX`):
  `F16: RangeError: Invalid time value`
- **Suggested Fix Direction:** Guard `finalUnlockTime * 1000` against `Number.isSafeInteger` and `<= 8.64e15`, formatting out-of-range timestamps safely (e.g. raw epoch seconds string) instead of calling `.toISOString()`.

---

### 17. Watch mode drops Class-1 gate alerts, mis-alerts on already-expired locks, and ignores CLI `--blacklist`
- **Severity:** minor
- **Status:** CONFIRMED
- **Location:** [src/lib/ops/watch.js](file:///d:/PROJECT/launchguard-pro/src/lib/ops/watch.js#L341-L354), [src/lib/ops/watch.js](file:///d:/PROJECT/launchguard-pro/src/lib/ops/watch.js#L388), [src/lib/ops/watch.js](file:///d:/PROJECT/launchguard-pro/src/lib/ops/watch.js#L663), [src/cli.js](file:///d:/PROJECT/launchguard-pro/src/cli.js#L467-L475), [src/cli.js](file:///d:/PROJECT/launchguard-pro/src/cli.js#L551-L559)
- **Explanation:** Three related issues in `watch`:
  1. `computeCandidates` checks `if (flag.severity === "high" && !prevFlags.has(flag.key))` for new flags, and only checks `mint_authority_active` / `freeze_authority_active` for flips. Other Class-1 hard gates (`transfersPaused`, `hasPermanentDelegate`, `defaultFrozen`, `nonTransferable`) carry `severity: "gate"` and `points: 0`, so a token becoming `transfersPaused` mid-watch never triggers any alert unless its score/band also changes.
  2. Line 388 defines `within = (t) => ... && t - nowMs <= LOCK_EXPIRY_WINDOW_MS && t >= nowMs - LOCK_EXPIRY_WINDOW_MS`. The lower bound accepts timestamps up to 30 days **in the past**, emitting `"LP lock expires inside 30 days"` for an already-expired lock.
  3. `src/cli.js` loads `--blacklist` for both `batch` and `watch` (lines 467–475), then omits `blacklist` in the `runWatch` call (lines 551–559), while `steadyStateScan` hardcodes `blacklisted: false` (line 663).
- **Trigger:** Watching a token that gains `transfersPaused`, watching an LP lock that expired 1–30 days ago, or running `launchguard-pro watch --blacklist ...`.
- **Evidence:** Direct code trace across `watch.js:341-389, 663` and `cli.js:467-475, 551-559`.
- **Suggested Fix Direction:** Alert on new `severity === "gate"` flags (or `gatesFired` changes), require `t >= nowMs` in `within`, and either pass `blacklist` into `runWatch` or reject `--blacklist` on `watch`.

---

### 18. `timeline.js` calls `computeCandidates` with wall-clock `Date.now()` instead of observation time, breaking historical `lp-lock-expiring` attribution
- **Severity:** minor
- **Status:** CONFIRMED
- **Location:** [src/lib/evidence/timeline.js](file:///d:/PROJECT/launchguard-pro/src/lib/evidence/timeline.js#L147)
- **Explanation:** `buildTimeline` reconstructs fired alerts by calling `computeCandidates(prev, curr, mint)` without passing the 4th argument `nowMs`. `computeCandidates` defaults `nowMs = Date.now()`. Once real-world time moves more than 30 days past an `lp-lock-expiring` lock's expiry date, `computeCandidates` no longer generates the `lp-lock-expiring:...` candidate for that historical `(prev, curr)` pair, pushing a valid fired alert into `unmatched_alerted_signatures`.
- **Trigger:** Rendering a watch timeline more than 30 days after an `lp-lock-expiring` alert's lock expired.
- **Evidence:** Read-only reproduction with `prev` (no expiry), `curr` (timestamp 45 days ago, `lockExpiresAt` 40 days ago — inside 30 days at observation time), and `alerted_signatures: ["lp-lock-expiring:..."]`:
  `F18: {"fired":0,"unmatched":["lp-lock-expiring:2026-10-19T06:41:32.485Z"]}`
- **Suggested Fix Direction:** Pass `parseTime(curr.timestamp) ?? Date.now()` as the 4th argument to `computeCandidates` in `buildTimeline`.

---

### 19. `runBatch` marks concurrent duplicate error rows as `cache: { hit: true }`
- **Severity:** minor
- **Status:** CONFIRMED
- **Location:** [src/lib/ops/batch.js](file:///d:/PROJECT/launchguard-pro/src/lib/ops/batch.js#L232-L238)
- **Explanation:** `scanRow` only populates `ttlCache` when `!row.error` (line 213), so sequential duplicate error mints re-run cleanly without `cache: { hit: true }`. However, when the same mint appears twice concurrently in a batch (`inFlight.has(mint)`), the second worker awaits the shared promise, increments `cacheHits`, and unconditionally attaches `cache: { hit: true, ttl_ms: cacheTtlMs }` even when `shared.error` is present.
- **Trigger:** Running `runBatch([mint, mint], ...)` when `mint` fails (e.g., `mint_not_found`, `rpc_unreachable`, invalid address).
- **Evidence:** Read-only reproduction with `[MINT, MINT]` on a failing transport:
  `F19: {"cacheHits":1,"row0Err":true,"row1Err":true,"row1Cache":{"hit":true,"ttl_ms":60000}}`
- **Suggested Fix Direction:** Only increment `cacheHits` and attach `cache: { hit: true, ttl_ms }` for `inFlight` shares when `!shared?.error` (or strip `calls_used`/`attempts` consistently).

---

### 20. `cli.js` `sellsim` catch block hardcodes `rpc_unreachable` instead of `toGateError(err)`
- **Severity:** minor
- **Status:** CONFIRMED
- **Location:** [src/cli.js](file:///d:/PROJECT/launchguard-pro/src/cli.js#L384-L388)
- **Explanation:** In `sellsim`, `catch (err)` wraps every thrown error in `new GateError("rpc_unreachable", ...)`, unlike `scan` (line 446) and `runGate` (line 416) which use `toGateError(err)`. An HTTP 429 rate-limit (`RpcError(..., "rate-limited", 429)`) or `InvalidMintAddressError` during `resolveLargestHolder` is misclassified as `rpc_unreachable` instead of `rate_limited` (or with the invalid-address fix message).
- **Trigger:** Running `launchguard-pro sellsim <mint>` when the RPC returns HTTP 429 on `getTokenLargestAccounts` (and DAS fallback fails) or `getAccountInfo`.
- **Evidence:** Code inspection of [src/cli.js#L384-L388](file:///d:/PROJECT/launchguard-pro/src/cli.js#L384-L388) vs [src/lib/scoring/gate.js#L322-L340](file:///d:/PROJECT/launchguard-pro/src/lib/scoring/gate.js#L322-L340).
- **Suggested Fix Direction:** Replace `new GateError("rpc_unreachable", ...)` with `toGateError(err)` in the `sellsim` catch block.

---

### 21. `gate.js` misclassifies IPv6 `::1` as `"custom"`, and `runGate` fails when `endpoint` is passed without `transport`
- **Severity:** minor
- **Status:** CONFIRMED
- **Location:** [src/lib/scoring/gate.js](file:///d:/PROJECT/launchguard-pro/src/lib/scoring/gate.js#L292), [src/lib/scoring/gate.js](file:///d:/PROJECT/launchguard-pro/src/lib/scoring/gate.js#L386), [src/lib/scoring/gate.js](file:///d:/PROJECT/launchguard-pro/src/lib/scoring/gate.js#L414)
- **Explanation:**
  1. `classifyEndpoint` checks `url.hostname === "::1"`, whereas Node's `URL` parser preserves brackets (`url.hostname === "[::1]"`) for IPv6 URLs (note `config.js:92` explicitly checks both `"[::1]"` and `"::1"`). Thus `http://[::1]:8899` is classified as `"custom"` instead of `"local"`.
  2. `runGate` resolves `ep` when `transport` is omitted, but never constructs a fetch transport from `ep`, passing `transport: undefined` to `fetchGateFacts` which immediately throws `TypeError: batchfetch: options.transport ... is required` (`rpc_unreachable`).
- **Trigger:** Calling `classifyEndpoint("http://[::1]:8899")` or calling `runGate(mint, { endpoint: "http://127.0.0.1:18777" })` programmatically without `transport`.
- **Evidence:** Read-only reproduction:
  `F21: {"ep21":{"host":"[::1]:8899","kind":"custom"},"gateErr":{"kind":"rpc_unreachable","message":"batchfetch: options.transport with a call(method, params) function is required","fix":"Check the RPC endpoint is reachable, or set LAUNCHGUARD_RPC_MAINNET to a working endpoint."}}`
- **Suggested Fix Direction:** Check `url.hostname === "[::1]"` in `classifyEndpoint`, and create `createFetchTransport(ep)` in `runGate` when `transport` is not provided.

---

### 22. `metadata.js` misses top-level social links (`twitter`/`telegram`/`discord`) and has no fetch timeouts
- **Severity:** minor
- **Status:** CONFIRMED
- **Location:** [src/lib/checks/metadata.js](file:///d:/PROJECT/launchguard-pro/src/lib/checks/metadata.js#L114-L130), [src/lib/checks/metadata.js](file:///d:/PROJECT/launchguard-pro/src/lib/checks/metadata.js#L139), [src/lib/checks/metadata.js](file:///d:/PROJECT/launchguard-pro/src/lib/checks/metadata.js#L178)
- **Explanation:**
  1. `collectLinks` checks `metadataJson.external_url`, `metadataJson.website`, and `metadataJson.extensions.{twitter,telegram,discord,website,web}`, but pump.fun and many Metaplex JSON schemas place `twitter`, `telegram`, and `discord` at the **top level** of the JSON object. Those links are silently missed (`socialsStatus: "no-links-found"`).
  2. Off-chain `fetchImpl(uri)` and `checkSocialLink` `fetchImpl(url)` calls pass no `AbortSignal.timeout(...)` / `AbortController` timeout, so a slow or tar-pitting metadata/social server hangs `scan --deep` indefinitely.
- **Trigger:** Scanning a pump.fun token whose IPFS metadata JSON has top-level `twitter`/`telegram`/`discord` keys, or a metadata URI pointing to a stalled HTTP server.
- **Evidence:** Direct code trace of [src/lib/checks/metadata.js#L114-L185](file:///d:/PROJECT/launchguard-pro/src/lib/checks/metadata.js#L114-L185).
- **Suggested Fix Direction:** Check top-level `twitter`/`telegram`/`discord` in `collectLinks` and bound off-chain fetches with an `AbortController` timeout.

---

### 23. `lp.js` `escrowVaultLocked` overwrite and incinerator-owned Streamflow vault double-counting
- **Severity:** minor
- **Status:** CONFIRMED
- **Location:** [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L457), [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L472), [src/lib/venues/lp.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/lp.js#L667-L670)
- **Explanation:** Two edge cases in `classifyLpEvidence`:
  1. In Streamflow (line 457) and Jupiter Lock (line 390), `escrowVaultLocked.set(a.address, take)` overwrites rather than accumulates (`+=`). If two distinct valid Streamflow contracts pointed at the same `escrowTokens` account, `locks` would sum both in `longLockedRaw` while `lockedRaw` kept only the last contract's `take`.
  2. In the bucket loop (lines 472–476), `acct.owner === INCINERATOR_ADDRESS` hits `continue;` before checking `escrowVaultLocked`. If a Streamflow contract names an `escrowTokens` token account owned by `INCINERATOR_ADDRESS` (Streamflow matches by `escrowTokens` address, not `owner`), `incineratorRaw` counts the account AND `longLockedRaw` (lines 667–669) ALSO counts the contract's `lockedRaw`, double-counting the same tokens in `burnedOrLongLockedRaw` (`riskReduction.combinedPercent` can reach 200% or falsely exceed 50%).
- **Trigger:** A Streamflow contract whose `escrowTokens` account is owned by `INCINERATOR_ADDRESS` (or two active Streamflow contracts sharing an `escrowTokens` account).
- **Evidence:** Read-only reproduction with 400/1000 LP tokens in an incinerator-owned `SF_VAULT` referenced by an active >6-month Streamflow contract:
  `F23: {"rr":{"applies":true,"expression":"absence-of-lp-flags-plus-positive-fact","incineratorRaw":"400","longLockedRaw":"400","combinedPercent":"80.00"},"sumCheck":{"bucketsRawSum":"1000","supplyRaw":"1000","equalsSupply":true,"observedExceedsSupply":false}}` (40% of supply reported as 80.00% and `riskReduction.applies = true`).
- **Suggested Fix Direction:** Reject or exclude Streamflow contracts whose vault account is incinerator-owned (or already attributed in `escrowVaultLocked`), and accumulate/cap `escrowVaultLocked` per account without exceeding `acct.amount`.

---

### 24. `zeroDepthFlag` ignores `bonding-curve` pools; `scanVenues` defaults to hardcoded localhost proxy
- **Severity:** minor
- **Status:** CONFIRMED
- **Location:** [src/lib/venues/depth.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/depth.js#L260), [src/lib/venues/depth.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/depth.js#L268), [src/lib/venues/depth.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/depth.js#L281), [src/lib/venues/depth.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/depth.js#L370), [src/lib/venues/venues.js](file:///d:/PROJECT/launchguard-pro/src/lib/venues/venues.js#L397)
- **Explanation:**
  1. `computeDepth` explicitly computes `zeroDepth: !twoSided` for verified Meteora DBC (`kind === 'bonding-curve'`) pools on lines 260, 268, and 281, yet `zeroDepthFlag` (line 370) returns `null` whenever `depth.kind !== 'constant-product'`, suppressing the `zero-depth` Class-3 flag for empty verified DBC pools.
  2. `scanVenues` defaults to `createFetchTransport(options.endpoint ?? 'http://127.0.0.1:18777')` instead of `getRpcEndpoint()` from `config.js`, failing if called without an explicit transport/endpoint outside the local dev proxy.
- **Trigger:** Assessing a verified non-migrated Meteora DBC pool with zero balance on one side, or calling `scanVenues(mint)` without `transport`/`endpoint`.
- **Evidence:** Direct code inspection of [src/lib/venues/depth.js#L260-L282](file:///d:/PROJECT/launchguard-pro/src/lib/venues/depth.js#L260-L282), [src/lib/venues/depth.js#L370](file:///d:/PROJECT/launchguard-pro/src/lib/venues/depth.js#L370), and [src/lib/venues/venues.js#L397](file:///d:/PROJECT/launchguard-pro/src/lib/venues/venues.js#L397).
- **Suggested Fix Direction:** Allow `depth.kind === 'bonding-curve' && depth.depthVerified` in `zeroDepthFlag`, and default `scanVenues` endpoint via `getRpcEndpoint('mainnet-beta')`.

---

### 25. Stale flat `src/lib/` paths in `CHECKPOINT.md` after reorganization, and silent coercion of invalid `batch` CLI numeric flags
- **Severity:** nit
- **Status:** CONFIRMED
- **Location:** [CHECKPOINT.md](file:///d:/PROJECT/launchguard-pro/CHECKPOINT.md#L33-L35), [CHECKPOINT.md](file:///d:/PROJECT/launchguard-pro/CHECKPOINT.md#L97-L99), [CHECKPOINT.md](file:///d:/PROJECT/launchguard-pro/CHECKPOINT.md#L125), [CHECKPOINT.md](file:///d:/PROJECT/launchguard-pro/CHECKPOINT.md#L139-L141), [src/cli.js](file:///d:/PROJECT/launchguard-pro/src/cli.js#L522-L523)
- **Explanation:**
  1. Per Part 1 rules, documentation was not edited during the reorganization. `CHECKPOINT.md` still references old flat paths (`src/lib/layouts.js`, `src/lib/batchfetch.js`, `src/lib/factcache.js`, `src/lib/gate.js`, `src/lib/venues.js`, `src/lib/depth.js`, `src/lib/lp.js`, `src/lib/sellsim.js`, `src/lib/proscore.js`, `src/lib/deep.js`, `src/lib/metadata.js`, `src/lib/bundle.js`, `src/lib/timeline.js`, `src/lib/batch.js`, `src/lib/watch.js`). (`FREEZE.md` and `cohort/RUNBOOK.md` only name the five frozen files, which did not move; `docs/JSON_CONTRACT_V1.md` has no `src/lib/` paths.)
  2. In `src/cli.js:522-523`, `batch` parses `--concurrency abc` via `Number.parseInt(...) || 4` (silently falling back to `4`, and turning `--concurrency 0` into `4`) and `--cache-ttl abc` via `(Number.parseFloat(...) || 0) * 1000` (silently disabling cache), whereas `scan --deep-budget` validates strictly and exits `2`.
- **Trigger:** Reading `CHECKPOINT.md` for current module locations post-reorganization, or passing `--concurrency abc` / `--cache-ttl abc` to `batch`.
- **Evidence:** Observed via `Select-String` on `CHECKPOINT.md` and code inspection of `src/cli.js:522-523`.
- **Suggested Fix Direction:** Update module path references in `CHECKPOINT.md` in a subsequent doc pass if desired, and validate `--concurrency` / `--cache-ttl` in `src/cli.js` with exit `2` on non-numeric or invalid values.

---

## Checked and Decided NOT an Issue (Deliberate / Documented)

1. **`band: "LOWER OBSERVED RISK"` alongside `gate: "BLOCK"`** (`src/lib/risk.js`, `src/lib/scoring/gate.js`): Deliberate per `FREEZE.md` Ambiguity Register **A4** and **A6** — `band` is derived solely from weighted Class-2 numeric score while Class-1 gates carry `0` points; the policy verdict and `--human` headline lead with `BLOCK`.
2. **`summarize()` in `risk.js` not mentioning `BLOCK`** (`src/lib/risk.js:290-293`): Deliberate per `FREEZE.md` **A5**.
3. **Transfer-fee tiers, `transfer-fee-authority` (+5), and `transfer-hook` (+5) kept scored; `transfersPaused` as hard gate; paired-control-traps floor removed** (`src/lib/risk.js`): Deliberate per `FREEZE.md` **A1–A3**.
4. **Confidential transfer extension (`hasConfidentialTransfer`) scoring 0 points**: Deliberate per `FREEZE.md` and `LAUNCHGUARD_PRO_PREP.md` §A.4 (privacy is not a rug signal; surfaced in `assessConfidence` and `buildCoverageReceipt`).
5. **Unknown policy top-level/`signals` keys ignored (`validatePolicy` in `gate.js`)**: Already documented as open contract v1.1 proposal **P-1** in `CHECKPOINT.md` (and `P-2`–`P-10`).
6. **`verify-bundle` and `timeline` success JSON omitting `slot`** (`src/cli.js`): Explicitly noted as a carried contract-clarification item in `CHECKPOINT.md` (line 159).
7. **Step-7 deep signals (`U3`/`U4`/`U5`/`U6`) carrying `weight: null` and `cli.js` `proReady` filtering out `signalCandidate`-less deep results**: Explicitly documented in `CHECKPOINT.md` (lines 139, 159) and `src/cli.js:181-186`.
8. **Window-1 `already_collapsed_audit` fields `null` (`L5-4`) and `label.mjs` printing §V.2 NOT PRODUCIBLE**: Intentional, documented in `CHECKPOINT.md` (lines 62, 75, 84) and `cohort/RUNBOOK.md`.
9. **Round-trip chaining (`chained_state: false`)**: Honest limitation documented in `sellsim.js:928-940` and `CHECKPOINT.md` (line 126).
10. **Batch `fetchGateFacts` omitting `getTokenSupply` (`supplySourcesDisagree` never firing)**: Intentional §10.1 optimization documented in `batchfetch.js:37-41`.
11. **`timeline.js` `events.sort` when gap and observation share a timestamp**: Checked `buildTimeline` lines 189–198 — `observations` and `gaps` are pushed in order and `gap.to_timestamp` is used for sort key, keeping gaps strictly between the two bounding observations (`Array.prototype.sort` is stable in Node >= 12).

---

## Areas Checked and Found Clean

- **Frozen scoring core** (`src/lib/risk.js`, `src/lib/solana.js`, `src/lib/config.js`, `src/lib/memo.js`, `src/lib/report.js`): Pure scoring logic, canonical JSON digest (6-decimal rounding, cycle/depth guards, BigInt canonicalization), memo delimiter sanitization, and timeout/429 retry logic in `solana.js`/`memo.js` are clean and byte-identical to `FREEZE.md`.
- **Base58 / PDA / TLV / Layouts** (`src/lib/chain/pda.js`, `src/lib/chain/tlv.js`, `src/lib/chain/layouts.js`): Ed25519 curve check, PDA bump search, Token-2022 TLV padding/unpadded region detection, `scaledUiAmountConfig` 56-byte Pod layout, and all 8 venue decoders + `decodePumpBondingCurve` + `decodeJupiterVestingEscrow` fail closed cleanly.
- **Fact-class cache** (`src/lib/chain/factcache.js`): Volatile refusal, monotonic slot cursor, and `Object.fromEntries` `__proto__` safety in `snapshot()` are clean.
- **Evidence bundle & replay** (`src/lib/evidence/bundle.js`): `createRecordingTransport`, `createReplayTransport`, `verifyBundle` (format, rule-set hash, stored digest, replay completeness, score/facts recompute, memo anchor) are clean and offline-safe.
- **Timeline HTML escaping** (`src/lib/evidence/timeline.js`): Zero-JS static HTML output escapes all untrusted strings and validates explorer URLs via `memo.js` `explorerUrlForSignature`.
- **Batch concurrency, backoff & ordered streaming** (`src/lib/ops/batch.js`): Concurrency worker pool, 429 exponential backoff, public-RPC refusal, and longest-in-order-prefix `onOrderedRow` streaming are clean (aside from Finding 19 on concurrent error deduplication).
- **Sell-sim structured error classifier & balance verification** (`src/lib/checks/sellsim.js`): `classifyStructuredFailure` (no log-keyword scanning, Token-program attribution + `AMM_CUSTOM_SLIPPAGE` scoping) and input-account `balance_change` verification are clean (aside from Findings 6 and 9).
- **Shipped policy presets** (`policies/strict.json`, `policies/balanced.json`, `policies/degen.json`): All three match `docs/JSON_CONTRACT_V1.md` §6 and `src/lib/scoring/gate.js` `PRESETS` exactly.

---

## Part 1 — Reorganization Verification Report

### 1. File Moves (17 files moved, 5 frozen files untouched)

| Old Path | New Path | Content Diff vs Baseline |
|---|---|---|
| `src/lib/batchfetch.js` | `src/lib/chain/batchfetch.js` | Import paths only (3 lines) |
| `src/lib/factcache.js` | `src/lib/chain/factcache.js` | Identical (0 lines changed) |
| `src/lib/layouts.js` | `src/lib/chain/layouts.js` | Identical (0 lines changed) |
| `src/lib/pda.js` | `src/lib/chain/pda.js` | Identical (0 lines changed) |
| `src/lib/tlv.js` | `src/lib/chain/tlv.js` | Identical (0 lines changed) |
| `src/lib/venues.js` | `src/lib/venues/venues.js` | Import paths only (3 lines) |
| `src/lib/depth.js` | `src/lib/venues/depth.js` | Identical (0 lines changed) |
| `src/lib/lp.js` | `src/lib/venues/lp.js` | Import paths only (2 lines) |
| `src/lib/gate.js` | `src/lib/scoring/gate.js` | Import paths only (4 lines) |
| `src/lib/proscore.js` | `src/lib/scoring/proscore.js` | Identical (0 lines changed) |
| `src/lib/sellsim.js` | `src/lib/checks/sellsim.js` | Import paths only (2 lines) |
| `src/lib/deep.js` | `src/lib/checks/deep.js` | Import paths only (5 lines) |
| `src/lib/metadata.js` | `src/lib/checks/metadata.js` | Import paths only (2 lines) |
| `src/lib/bundle.js` | `src/lib/evidence/bundle.js` | Import paths only (3 lines) |
| `src/lib/timeline.js` | `src/lib/evidence/timeline.js` | Import paths only (2 lines) |
| `src/lib/batch.js` | `src/lib/ops/batch.js` | Import paths only (2 lines) |
| `src/lib/watch.js` | `src/lib/ops/watch.js` | Import paths only (6 lines) |

**Untouched Frozen Files (remained at `src/lib/`):** `src/lib/risk.js`, `src/lib/solana.js`, `src/lib/config.js`, `src/lib/memo.js`, `src/lib/report.js`.  
**Other Updated Files:** `src/cli.js` (11 import path lines) and 32 `test/*.test.js` files (import path lines only, plus 1 `readFileSync` path in `test/step2-batchfetch.test.js:134` updated from `src/lib/` to `src/lib/chain/` so the moved-file source grep test resolves `batchfetch.js` and `factcache.js` in their new folder). `cohort-tools/*.mjs` required zero edits.

### 2. Test Counts & Failing-Set Comparison (Windows Baseline)

- **Baseline (`node --test "test/*.test.js"`):** `474` total, `447` pass, `27` fail (`0` cancelled, `0` skipped, `0` todo) — saved to gitignored `BASELINE_FAILURES.txt`.
- **After Reorganization (`node --test "test/*.test.js"`):** `474` total, `447` pass, `27` fail (`0` cancelled, `0` skipped, `0` todo) — saved to gitignored `AFTER_FAILURES.txt`.
- **ESM entrypoint smoke check:** `node -e "import('./src/cli.js').then(m => console.log('cli exports:', Object.keys(m)))"` -> `cli exports: [ 'SCHEMA_VERSION', 'main' ]` (exit 0).
- **Failing-Set Diff (`BASELINE_FAILURES.txt` vs `AFTER_FAILURES.txt`):** **Identical (empty diff)** — exact same 27 tests failed, with identical error signatures (26 CLI-subprocess tests exiting 0 with empty stdout due to Finding 1; 1 test `R3-F4` failing `MODULE_NOT_FOUND` on `/D:/...` due to Finding 2; zero new `MODULE_NOT_FOUND` or import-resolution errors).

### 3. Frozen-File & Cohort SHA-256 Verification

| File | Expected (`FREEZE.md` / Baseline) | Observed After Reorganization | Match |
|---|---|---|---|
| `src/lib/config.js` | `330803edd0effa1b8b0e0fd73fa24ff34b7f6ef5ff9f008f7bafbf51f7f371d1` | `330803edd0effa1b8b0e0fd73fa24ff34b7f6ef5ff9f008f7bafbf51f7f371d1` | PASS |
| `src/lib/memo.js` | `28e87da71ff97167db57b05656d11e06fc08c64c851b4ed9c0ea3b118c8ef880` | `28e87da71ff97167db57b05656d11e06fc08c64c851b4ed9c0ea3b118c8ef880` | PASS |
| `src/lib/report.js` | `c21165fd17ac8e5fa286c851c91feb8b3f9b9fbe87d3ad877fe4303d8d735c20` | `c21165fd17ac8e5fa286c851c91feb8b3f9b9fbe87d3ad877fe4303d8d735c20` | PASS |
| `src/lib/risk.js` | `c0bcc52e91b5e6553b9da6af77c27ed179dc86c04c295c39e9f48e202552b647` | `c0bcc52e91b5e6553b9da6af77c27ed179dc86c04c295c39e9f48e202552b647` | PASS |
| `src/lib/solana.js` | `31c497787441ab5f2ad5db87fb01ecf9c3b0116a8b9e1cd602ae3862df2e9900` | `31c497787441ab5f2ad5db87fb01ecf9c3b0116a8b9e1cd602ae3862df2e9900` | PASS |
| `cohort/scores.jsonl` | starts with `63c14c48` | `63c14c48d14ad77ac4e8865e39181fbd9de8e57b3ff1ebb7dd14be2ccf121dda` | PASS |

### 4. Git Commits & Push Status

- **Repository:** `https://github.com/wyze69-sys/launchguard-pro.git` (`main`)
- **Baseline Commit:** `7a7e42505827d5d5f5aaf1dc763068d4be46a2ad` — `Baseline: original flat layout as received (Windows baseline 447/474, 27 known CLI-subprocess failures)` (pushed to `origin/main`)
- **Reorganization Commit:** `d4ef56e9bb316a38c2a6663bda137e3358e78281` — `Reorganize src/lib into subfolders (moves and import paths only)` (pushed to `origin/main`; `50 files changed, 109 insertions(+), 109 deletions(-)`, gitignored `BASELINE_FAILURES.txt` / `AFTER_FAILURES.txt` excluded)
- **Audit Report Commit:** Pending immediately following creation of `REVIEW_FINDINGS.md` (`Add REVIEW_FINDINGS.md: reorganization verification and code audit (report only)`).
