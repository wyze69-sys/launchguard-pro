# LaunchGuard Pro — Scoring-Core Freeze (Step 0b)

- **Freeze date:** 2026-11-27
- **Governing spec:** `~/workspace/hackathons-nov25/dev3pack/LAUNCHGUARD_PRO_PREP.md` §10.2 (scoring re-rank), §10.5 Step 0b, Addendum §A.4.
- **Base version:** free LaunchGuard **v0.4.6**. The five modules in `src/lib/` began as byte copies of the free repo's `src/lib/` (verified by hash at copy time); only `risk.js` was then edited. The free repo was never modified.
- **Base `risk.js` sha256 (free v0.4.6):** `05ed41fb2c67afc39207ecb4cbb8a1deba35a092a7f6f9732453c08f88c60631`
- **Frozen core `risk.js` sha256:** `c0bcc52e91b5e6553b9da6af77c27ed179dc86c04c295c39e9f48e202552b647`
- **Sanity evidence:** `validation/freeze-sanity.txt` — hand fixtures run through BOTH the free scorer and this frozen core; all assertions pass.
- **Status:** FROZEN. After this file was written, the core files under `src/` must not be edited in this task; any later change is a new freeze with a new hash.

## Representation (frozen contract of the core)

The exported name `scoreMint` is kept. Its return value is the free shape
`{score, band, flags}` **plus**:

- `gate`: `"BLOCK"` when any Class 1 condition is present, otherwise `null`.
- `gatesFired`: array of the condition keys that fired (see A5).

Gated conditions still appear in `flags` with **0 points** and severity
`"gate"`, so reports stay explainable. The numeric `score` is computed from
the remaining weighted rules only.

## Precise change list vs the free v0.4.6 scorer

1. **Class 1 hard gates (§10.2) — points removed, gate verdict added:**
   - `mint-authority`: +30 removed → flag `mint-authority`, severity `gate`, 0 points; gate key `mintAuthorityActive`.
   - `freeze-authority`: +25 removed → flag `freeze-authority`, severity `gate`, 0 points; gate key `freezeAuthorityActive`.
   - `permanent-delegate`: +30 removed → flag `permanent-delegate`, severity `gate`, 0 points; gate key `hasPermanentDelegate`.
   - `default-frozen`: +25 removed → flag `default-frozen`, severity `gate`, 0 points; gate key `defaultFrozen`.
   - `non-transferable`: +40 removed → flag `non-transferable`, severity `gate`, 0 points; gate key `nonTransferable`.
   - `transfers-paused`: floor-at-60 flag replaced by a gate (see A2) → severity `gate`, 0 points; gate key `transfersPaused`.
2. **Raw holder count demoted (§10.2 Class 3):** the `few-holders` (+10) and `few-holders-100` (+4) rules are **deleted entirely**. `holderCount` remains a normalised fact; it produces no flag and no points, exact or floor (`holderCountIsFloor`) alike.
3. **Paired-control-traps floor removed** (see A3): the floor-at-60 flag no longer exists; both components are individual Class 1 gates.
4. **Return shape:** `scoreMint` now also returns `gate` and `gatesFired` (see A4/A5).
5. **Comments/JSDoc only:** header, §A.4 note, and ambiguity annotations (A1–A3) in the copied `risk.js`. No other file under `src/lib/` differs from its free v0.4.6 byte copy.

## Explicitly unchanged (verified in the sanity run)

- **Class 2 kept exactly, no retuned numbers:** whale tiers (≥50% +25, ≥25% +15, ≥10% +6); concentration tiers (≥90% +15, ≥85% +15, ≥70% +8); compound-concentration +20; spread-concentration floor at 60.
- Liquidity `no-liquidity-detected` flag: 0 points, unchanged.
- Unknown-authority informational flags (`mint-authority-unknown`, `freeze-authority-unknown`): 0 points, unchanged — unknown is not a gate.
- `extensions-unknown` flag: 0 points, unchanged.
- Confidential-transfer extension: **not scored** (§A.4 — privacy is not a rug signal; 0 points).
- Transfer-fee scheduled-change informational flag (`transfer-fee-mutable`): 0 points, unchanged.
- Score clamping (0–100) and band thresholds (≥60 HIGH RISK, ≥30 CAUTION, else LOWER OBSERVED RISK): unchanged (see A6).

## Ambiguity register

§10.2 is silent on the points below. A1–A4 are coordinator-directed readings;
A5–A6 were found during this build, resolved by the reading closest to the
spec text, and recorded here per the freeze instructions.

- **A1 — Transfer-fee tiered points, `transfer-fee-authority` (+5), `transfer-hook` (+5).**
  §10.2 names them in no class. **Chosen reading: keep their free scoring unchanged.**
- **A2 — `transfers-paused`.**
  §10.2 does not name it. A token that cannot be sold at all right now is mechanically decisive like non-transferable. **Chosen reading: Class 1 hard gate (BLOCK)**, replacing the free scorer's floor-at-60 flag; flag carries 0 points, severity `gate`.
- **A3 — Paired-control-traps floor.**
  Both components (permanent delegate, default-frozen) are individually Class 1 gates now, so the floor is redundant. **Chosen reading: remove the floor flag.** No effect is lost: either gate already BLOCKs.
- **A4 — Gate/score interplay.**
  **Chosen reading: the frozen core returns BOTH the numeric score (remaining weighted rules only) and the gate verdict; cohort records store both.** BLOCK counts as warned only at analysis time (outside this freeze).
- **A5 — `gatesFired` key naming (found during build).**
  §10.2/§10.5 do not specify the gate representation's key vocabulary. **Chosen reading: `gatesFired` lists the fact/condition keys exactly as named in the task/spec** — `mintAuthorityActive`, `freezeAuthorityActive`, `hasPermanentDelegate`, `defaultFrozen`, `nonTransferable`, `transfersPaused` — while `flags` keep the free flag keys (`mint-authority`, etc.) so report rendering stays compatible with the copied `report.js`. Relatedly, `summarize()` is left byte-identical in behaviour: it still summarises score/band/top flag keys and does not mention the gate; surfacing BLOCK in one-line summaries belongs to the gate tier (§10.5 step 3), not the frozen core.
- **A6 — Band derivation when a gate fires (found during build).**
  §10.2 does not say a BLOCK changes the band. **Chosen reading: `band` is still derived from the numeric score alone** (a gated mint with no weighted points therefore shows band `LOWER OBSERVED RISK` alongside `gate: "BLOCK"`). The gate is the decisive verdict; §10.3's policy layer (`strict`/`balanced`/`degen`) is where BLOCK is presented as the headline, not the band. Recorded because the pairing looks odd out of context and must not be "fixed" inside the frozen core.

## Full hash list — every file under `src/` at freeze time

```
330803edd0effa1b8b0e0fd73fa24ff34b7f6ef5ff9f008f7bafbf51f7f371d1  src/lib/config.js
28e87da71ff97167db57b05656d11e06fc08c64c851b4ed9c0ea3b118c8ef880  src/lib/memo.js
0a322decc532178ebe1ee4c3f388d984de3246184ed8f3fd35a1ca37145fa262  src/lib/report.js
c0bcc52e91b5e6553b9da6af77c27ed179dc86c04c295c39e9f48e202552b647  src/lib/risk.js
31c497787441ab5f2ad5db87fb01ecf9c3b0116a8b9e1cd602ae3862df2e9900  src/lib/solana.js
```

All frozen files except `risk.js` and `report.js` remain byte-identical to their free v0.4.6 sources
(their hashes above equal the free repo's); `report.js` differs only by the A-10 wording amendment below. Free-repo integrity re-verified
after the build: free `risk.js` still hashes to
`05ed41fb2c67afc39207ecb4cbb8a1deba35a092a7f6f9732453c08f88c60631`.

## Re-freeze amendment — A-10 (2026-11-28)

- **Authorization:** Owner (Wyze) approved on 2026-11-28 to re-freeze `src/lib/report.js` only, for wording only.
- **Old `src/lib/report.js` SHA-256:** `c21165fd17ac8e5fa286c851c91feb8b3f9b9fbe87d3ad877fe4303d8d735c20`
- **New `src/lib/report.js` SHA-256:** `0a322decc532178ebe1ee4c3f388d984de3246184ed8f3fd35a1ca37145fa262`
- **Scope:** JSDoc sentence on `buildCoverageReceipt` plus the three trailing `notChecked.push(...)` coverage-receipt strings only.
- **Unchanged semantics:** No scoring, gate, flag, confidence, canonicalization, or digest-algorithm change.
- **Expected consequence:** Report SHA-256 digests can change for identical facts because the `coverage.notChecked` text lives inside the canonicalized report object; `score`, `band`, `gate`, `gates_fired`, `flags`, and `confidence` do not change.
- **Verification evidence:**
  - Pre-fix focused test (`node --test test/step10-a10-coverage.test.js` at `47471f1`): 0 passed, 1 failed (`deepStrictEqual` on old `"not checked in this free version (Pro)."` lines).
  - Post-fix focused test (`node --test test/step10-a10-coverage.test.js`): 1 passed, 0 failed.
  - Full Windows suite (`node --test "test/*.test.js"`): **544 tests, 544 pass, 0 fail, 0 skipped**.
  - Cohort suites (`node cohort-tools/test.mjs`, `node cohort-tools/test-label.mjs`): all assertions passed.
  - Other four frozen files unchanged (`config.js` `330803ed...`, `memo.js` `28e87da7...`, `risk.js` `c0bcc52e...`, `solana.js` `31c49778...`).
  - Cohort hashes unchanged: `cohort/scores.jsonl` = `63c14c48d14ad77ac4e8865e39181fbd9de8e57b3ff1ebb7dd14be2ccf121dda`, `cohort/state.json` = `e938d0289a8411da0130719d0794b1b0d2eaaa3ffcb23f4f45d2ea38ed83b5bc`.
