// Part E2 regression tests: command-aware strict CLI flag/arity validation,
// --lenient loud-warn mode, Decision 1 USAGE-aligned regressions, Decision 2
// preset-name collision cases, and byte-identical pre-E2 golden matrix.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeResponder, MINT_CLASSIC, MINT_2022, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "./step2-stub.js";
import { base58Encode } from "../src/lib/memo.js";

const run = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

const NORMAL_MINT = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const HIGH_SCORE_MINT = base58Encode(Buffer.alloc(32, 0x55));

function highScoreParsedMint() {
  return {
    lamports: 1461600,
    owner: TOKEN_2022_PROGRAM_ID,
    executable: false,
    rentEpoch: 0,
    space: 278,
    data: {
      program: "spl-token-2022",
      parsed: {
        info: {
          decimals: 6,
          freezeAuthority: null,
          isInitialized: true,
          mintAuthority: null,
          supply: "1000000",
          extensions: [
            {
              extension: "transferFeeConfig",
              state: {
                transferFeeConfigAuthority: null,
                withdrawWithheldAuthority: null,
                withheldAmount: "0",
                olderTransferFee: { epoch: "400", maximumFee: "500000000", transferFeeBasisPoints: 5000 },
                newerTransferFee: { epoch: "600", maximumFee: "500000000", transferFeeBasisPoints: 5000 },
              },
            },
          ],
        },
        type: "mint",
      },
      space: 278,
    },
  };
}

function highScoreRawMintBase64() {
  const fee = Buffer.alloc(108);
  fee.writeBigUInt64LE(400n, 72);
  fee.writeBigUInt64LE(500000000n, 80);
  fee.writeUInt16LE(5000, 88);
  fee.writeBigUInt64LE(600n, 90);
  fee.writeBigUInt64LE(500000000n, 98);
  fee.writeUInt16LE(5000, 106);
  const head = Buffer.alloc(4);
  head.writeUInt16LE(1, 0);
  head.writeUInt16LE(fee.length, 2);
  const buf = Buffer.alloc(166 + 4 + fee.length);
  buf.writeBigUInt64LE(1000000n, 36);
  buf[44] = 6;
  buf[45] = 1;
  buf[165] = 1;
  head.copy(buf, 166);
  fee.copy(buf, 170);
  return buf.toString("base64");
}
const HOLDER = { address: "1Gk61tCtchHRiQctf4nm31U9TvkYBwDQoLXPUpwJwj5", owner: "CGM4BpGGQL6WiJgHDM3NvxtnAVkqw6jUZKgfu4avJE8T", amount: "1719965507378" };
const SECOND = { address: "172pNukDpbXxWWzemKCTwx3nTwcismdJNtAPhroGFqh", owner: "3YtPhcyp6QJkbDen3ymkSh2NZGhuDidyrfsh3sz7wWMt", amount: "855336774879" };
const HIGH_HOLDER_1 = base58Encode(Buffer.alloc(32, 0x61));
const HIGH_HOLDER_2 = base58Encode(Buffer.alloc(32, 0x62));
const HIGH_OWNER_1 = base58Encode(Buffer.alloc(32, 0x71));
const HIGH_OWNER_2 = base58Encode(Buffer.alloc(32, 0x72));

const parsedAcct = (a) => ({
  data: { parsed: { info: { owner: a.owner, tokenAmount: { amount: a.amount }, state: "initialized" } } },
});

const GOLDENS = {
  "gate_basic": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"gate\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"slot\":777,\"data_as_of\":\"<ISO>\",\"endpoint\":{\"host\":\"127.0.0.1:<PORT>\",\"kind\":\"local\"},\"policy\":{\"name\":\"balanced\",\"source\":\"preset:balanced\"},\"verdict\":{\"decision\":\"allow\",\"reasons\":[{\"type\":\"none\",\"key\":null,\"detail\":\"No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold\"}],\"headline\":\"ALLOW — No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold · score 25/100 · band LOWER OBSERVED RISK\"},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flags\":[{\"key\":\"concentration\",\"severity\":\"high\",\"points\":25,\"detail\":\"Float concentration (driver: largest authority): largest authority 50.0% (whale 25 pts), top-10 authorities 80.0% (top-10 8 pts) of float (100.0% of supply). Observed points act as a floor: unobserved tail (20.0% of float) could raise a tier.\"},{\"key\":\"exit-depth-indeterminate\",\"severity\":\"low\",\"points\":0,\"detail\":\"Exit depth could not be completely verified (price-unavailable). Informational only (0 points).\"}],\"blacklist\":{\"listed\":false},\"confidence\":{\"level\":\"high\",\"reasons\":[]},\"facts\":{\"mint_authority_active\":false,\"freeze_authority_active\":false,\"top_holder_pct\":40,\"top10_holder_pct\":80,\"holder_count\":3,\"supply_ui\":1,\"program_id\":\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\",\"liquidity_status\":\"detected\"}}\n"
  },
  "gate_preset_bl": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"gate\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"slot\":777,\"data_as_of\":\"<ISO>\",\"endpoint\":{\"host\":\"127.0.0.1:<PORT>\",\"kind\":\"local\"},\"policy\":{\"name\":\"degen\",\"source\":\"preset:degen\"},\"verdict\":{\"decision\":\"allow\",\"reasons\":[{\"type\":\"none\",\"key\":null,\"detail\":\"No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold\"}],\"headline\":\"ALLOW — No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold · score 25/100 · band LOWER OBSERVED RISK\"},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flags\":[{\"key\":\"concentration\",\"severity\":\"high\",\"points\":25,\"detail\":\"Float concentration (driver: largest authority): largest authority 50.0% (whale 25 pts), top-10 authorities 80.0% (top-10 8 pts) of float (100.0% of supply). Observed points act as a floor: unobserved tail (20.0% of float) could raise a tier.\"},{\"key\":\"exit-depth-indeterminate\",\"severity\":\"low\",\"points\":0,\"detail\":\"Exit depth could not be completely verified (price-unavailable). Informational only (0 points).\"}],\"blacklist\":{\"listed\":false},\"confidence\":{\"level\":\"high\",\"reasons\":[]},\"facts\":{\"mint_authority_active\":false,\"freeze_authority_active\":false,\"top_holder_pct\":40,\"top10_holder_pct\":80,\"holder_count\":3,\"supply_ui\":1,\"program_id\":\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\",\"liquidity_status\":\"detected\"}}\n"
  },
  "gate_policy_sell": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"gate\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"slot\":777,\"data_as_of\":\"<ISO>\",\"endpoint\":{\"host\":\"127.0.0.1:<PORT>\",\"kind\":\"local\"},\"policy\":{\"name\":\"custom\",\"source\":\"file:<TMP>\\\\pol.json\"},\"verdict\":{\"decision\":\"allow\",\"reasons\":[{\"type\":\"none\",\"key\":null,\"detail\":\"No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold\"}],\"headline\":\"ALLOW — No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold · score 25/100 · band LOWER OBSERVED RISK\"},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flags\":[{\"key\":\"concentration\",\"severity\":\"high\",\"points\":25,\"detail\":\"Float concentration (driver: largest authority): largest authority 50.0% (whale 25 pts), top-10 authorities 80.0% (top-10 8 pts) of float (100.0% of supply). Observed points act as a floor: unobserved tail (20.0% of float) could raise a tier.\"},{\"key\":\"exit-depth-indeterminate\",\"severity\":\"low\",\"points\":0,\"detail\":\"Exit depth could not be completely verified (price-unavailable). Informational only (0 points).\"}],\"blacklist\":{\"listed\":false},\"confidence\":{\"level\":\"high\",\"reasons\":[]},\"facts\":{\"mint_authority_active\":false,\"freeze_authority_active\":false,\"top_holder_pct\":40,\"top10_holder_pct\":80,\"holder_count\":3,\"supply_ui\":1,\"program_id\":\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\",\"liquidity_status\":\"detected\"}}\n"
  },
  "gate_cluster": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"gate\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"devnet\",\"elapsed_ms\":0,\"slot\":777,\"data_as_of\":\"<ISO>\",\"endpoint\":{\"host\":\"127.0.0.1:<PORT>\",\"kind\":\"local\"},\"policy\":{\"name\":\"balanced\",\"source\":\"preset:balanced\"},\"verdict\":{\"decision\":\"allow\",\"reasons\":[{\"type\":\"none\",\"key\":null,\"detail\":\"No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold\"}],\"headline\":\"ALLOW — No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold · score 25/100 · band LOWER OBSERVED RISK\"},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flags\":[{\"key\":\"concentration\",\"severity\":\"high\",\"points\":25,\"detail\":\"Float concentration (driver: largest authority): largest authority 50.0% (whale 25 pts), top-10 authorities 80.0% (top-10 8 pts) of float (100.0% of supply). Observed points act as a floor: unobserved tail (20.0% of float) could raise a tier.\"},{\"key\":\"exit-depth-indeterminate\",\"severity\":\"low\",\"points\":0,\"detail\":\"Exit depth could not be completely verified (price-unavailable). Informational only (0 points).\"}],\"blacklist\":{\"listed\":false},\"confidence\":{\"level\":\"high\",\"reasons\":[]},\"facts\":{\"mint_authority_active\":false,\"freeze_authority_active\":false,\"top_holder_pct\":40,\"top10_holder_pct\":80,\"holder_count\":3,\"supply_ui\":1,\"program_id\":\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\",\"liquidity_status\":\"detected\"}}\n"
  },
  "gate_full": {
    "code": 2,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"gate\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"slot\":null,\"data_as_of\":\"<ISO>\",\"error\":{\"kind\":\"budget_exhausted\",\"message\":\"The gate tier runs one batched round within a 2000 ms budget; mode \\\"full\\\" is a deep-tier mode and exceeds that budget.\",\"fix\":\"Run the gate tier for a buy decision; deep/full scans are the deep tier's surface.\"}}\n"
  },
  "sellsim_basic": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"sellsim\",\"mint\":\"EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"data_as_of\":\"<ISO>\",\"sell_simulation\":{\"mint\":\"EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm\",\"verdict\":\"succeeded\",\"verdict_text\":\"A sell of 1000000 base units of EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm via Jupiter route (Whirlpool) to SOL simulated successfully at slot 999 (dust-size probe). This proves only that this sell, of this size, by this account, at this moment, passed. A larger sell, a sell by a different account, or a later sell can still fail — size-selective or later-activated restrictions (transfer hooks, freeze, pause) can pass this probe and still block a real exit.\",\"layer\":2,\"layer_name\":\"full-sell-simulation\",\"cause_class\":null,\"reason\":null,\"route\":{\"venue\":\"Jupiter route (Whirlpool) to SOL\",\"input_mint\":\"EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm\",\"output_mint\":\"So11111111111111111111111111111111111111112\",\"in_amount\":\"1000000\",\"out_amount\":\"1969112\",\"route_plan\":[\"Whirlpool\"]},\"evidence\":{\"venue\":\"Jupiter route (Whirlpool) to SOL\",\"tested_amount_raw\":\"1000000\",\"holder_account\":\"1Gk61tCtchHRiQctf4nm31U9TvkYBwDQoLXPUpwJwj5\",\"holder_owner\":\"CGM4BpGGQL6WiJgHDM3NvxtnAVkqw6jUZKgfu4avJE8T\",\"slot\":999,\"no_route_found\":false,\"jupiter_status\":\"route-found\",\"balance_change\":{\"account\":\"1Gk61tCtchHRiQctf4nm31U9TvkYBwDQoLXPUpwJwj5\",\"pre_raw\":\"1719965507378\",\"post_raw\":\"1719964507378\",\"decrease_raw\":\"1000000\"},\"logs\":[],\"err\":null,\"tested_amount_label\":\"1000000 base units of EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm\"},\"wording\":\"A sell of 1000000 base units of EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm via Jupiter route (Whirlpool) to SOL simulated successfully at slot 999 (dust-size probe). This proves only that this sell, of this size, by this account, at this moment, passed. A larger sell, a sell by a different account, or a later sell can still fail — size-selective or later-activated restrictions (transfer hooks, freeze, pause) can pass this probe and still block a real exit.\",\"not_proof\":\"What a success does NOT prove: that other holders can sell (restrictions can be selective), that a sell will succeed later, that price impact is acceptable, or that liquidity will remain. A successful probe is per-account, per-moment evidence only; it is not a guarantee that this token can be sold in general, by anyone, at any size, at any later time.\",\"dust\":true,\"sell_block\":null}}\n"
  },
  "sellsim_opts": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"sellsim\",\"mint\":\"EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"data_as_of\":\"<ISO>\",\"sell_simulation\":{\"mint\":\"EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm\",\"verdict\":\"unknown\",\"verdict_text\":\"The sell probe of 1000 base units of EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm via Jupiter route (Whirlpool) to SOL at slot 999 was inconclusive (dust-size probe): the simulation reported no error, but the holder's token balance changed by 1000000 base units instead of the expected 1000, so success is not claimed. No conclusion about this token's sellability is drawn from an inconclusive probe.\",\"layer\":2,\"layer_name\":\"full-sell-simulation\",\"cause_class\":\"inconclusive\",\"reason\":\"the simulation reported no error, but the holder's token balance changed by 1000000 base units instead of the expected 1000, so success is not claimed\",\"route\":{\"venue\":\"Jupiter route (Whirlpool) to SOL\",\"input_mint\":\"EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm\",\"output_mint\":\"So11111111111111111111111111111111111111112\",\"in_amount\":\"1000\",\"out_amount\":\"1967\",\"route_plan\":[\"Whirlpool\"]},\"evidence\":{\"venue\":\"Jupiter route (Whirlpool) to SOL\",\"tested_amount_raw\":\"1000\",\"holder_account\":\"1Gk61tCtchHRiQctf4nm31U9TvkYBwDQoLXPUpwJwj5\",\"holder_owner\":\"CGM4BpGGQL6WiJgHDM3NvxtnAVkqw6jUZKgfu4avJE8T\",\"slot\":999,\"no_route_found\":false,\"jupiter_status\":\"route-found\",\"balance_change\":{\"account\":\"1Gk61tCtchHRiQctf4nm31U9TvkYBwDQoLXPUpwJwj5\",\"pre_raw\":\"1719965507378\",\"post_raw\":\"1719964507378\",\"decrease_raw\":\"1000000\"},\"logs\":[],\"err\":null,\"tested_amount_label\":\"1000 base units of EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm\"},\"wording\":\"The sell probe of 1000 base units of EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm via Jupiter route (Whirlpool) to SOL at slot 999 was inconclusive (dust-size probe): the simulation reported no error, but the holder's token balance changed by 1000000 base units instead of the expected 1000, so success is not claimed. No conclusion about this token's sellability is drawn from an inconclusive probe.\",\"not_proof\":\"What a success does NOT prove: that other holders can sell (restrictions can be selective), that a sell will succeed later, that price impact is acceptable, or that liquidity will remain. A successful probe is per-account, per-moment evidence only; it is not a guarantee that this token can be sold in general, by anyone, at any size, at any later time.\",\"dust\":true,\"sell_block\":null}}\n"
  },
  "scan_bundle": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"scan\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"slot\":777,\"data_as_of\":\"<ISO>\",\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"digest\":\"<HEX64>\",\"report\":{\"version\":1,\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"slot\":777,\"coverage\":{\"checked\":[\"Mint and freeze authorities: who can create new supply or freeze holder accounts.\",\"Holder concentration: the largest token account's share, and the top 10 and top 20 accounts' shares of supply.\",\"Token-2022 extensions: none apply — this is a classic Token program mint.\",\"Liquidity pools on the checked venues (Raydium AMM v4, Meteora DLMM, Meteora DAMM v2, Meteora DAMM v1, Orca Whirlpool).\"],\"notChecked\":[\"Whether liquidity pool (LP) tokens are locked or burned: not covered by this core report; Pro LP evidence, when supplied, is reported separately.\",\"Whether several holder accounts belong to the same owner (owner clusters): not covered by this core report; Pro deep evidence, when supplied, is reported separately.\",\"The token deployer's history with other tokens: not covered by this core report; Pro deep evidence, when supplied, is reported separately.\"]},\"observedAt\":\"<ISO>\",\"facts\":{\"mintAuthorityActive\":false,\"freezeAuthorityActive\":false,\"topHolderPct\":40,\"top10HolderPct\":80,\"top20HolderPct\":80,\"slot\":777,\"holderCount\":3,\"holderCountIsFloor\":false,\"supplyUi\":1,\"supplyRaw\":\"1000000\",\"programId\":\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\",\"extensions\":{\"hasPermanentDelegate\":false,\"hasTransferFee\":false,\"effectiveFeeBasisPoints\":null,\"scheduledFeeBasisPoints\":null,\"scheduledFeeEpoch\":null,\"nonTransferable\":false,\"defaultFrozen\":false,\"hasTransferHook\":false,\"hasConfidentialTransfer\":false,\"hasMintCloseAuthority\":false,\"transferFeeConfigAuthority\":null,\"withdrawWithheldAuthority\":null,\"transferFeeMaximumFee\":null,\"effectiveFeeRateBps\":null,\"transferHookAuthority\":null,\"transferHookProgramId\":null,\"hasPausableConfig\":false,\"pausableAuthorityActive\":false,\"transfersPaused\":false,\"hasScaledUiAmount\":false,\"scaledUiAuthorityActive\":false,\"unknownExtensions\":[],\"unparseableExtensionCount\":0},\"scaledUiAmountConfig\":null,\"liquidity\":{\"status\":\"detected\",\"poolCount\":1,\"lpStatus\":\"not-checked\",\"venues\":{\"raydiumAmmV4\":1,\"meteoraDlmm\":0,\"meteoraDammV2\":0,\"meteoraDammV1\":0,\"orcaWhirlpool\":0}},\"holderAccounts\":[{\"address\":\"Acct111111111111111111111111111111111111111\",\"owner\":\"Owner11111111111111111111111111111111111111\",\"amount\":\"400000\"},{\"address\":\"Acct222222222222222222222222222222222222222\",\"owner\":\"Owner22222222222222222222222222222222222222\",\"amount\":\"300000\"},{\"address\":\"Acct333333333333333333333333333333333333333\",\"owner\":\"Owner11111111111111111111111111111111111111\",\"amount\":\"100000\"}],\"holderClasses\":[{\"address\":\"Acct111111111111111111111111111111111111111\",\"authority\":\"Owner11111111111111111111111111111111111111\",\"rawBalance\":\"400000\",\"holderClass\":\"unresolved\",\"evidence\":\"unresolved\"},{\"address\":\"Acct222222222222222222222222222222222222222\",\"authority\":\"Owner22222222222222222222222222222222222222\",\"rawBalance\":\"300000\",\"holderClass\":\"unresolved\",\"evidence\":\"unresolved\"},{\"address\":\"Acct333333333333333333333333333333333333333\",\"authority\":\"Owner11111111111111111111111111111111111111\",\"rawBalance\":\"100000\",\"holderClass\":\"unresolved\",\"evidence\":\"unresolved\"}],\"authorityBalances\":[{\"authority\":\"Owner11111111111111111111111111111111111111\",\"rawBalance\":\"500000\",\"accountCount\":2},{\"authority\":\"Owner22222222222222222222222222222222222222\",\"rawBalance\":\"300000\",\"accountCount\":1}],\"creatorHoldings\":{\"creator\":null,\"creatorHeldRaw\":null,\"creatorHeldPctOfSupply\":null,\"evidence\":\"not-observed\"},\"exitProbe\":{\"inputUsd\":1000,\"netOutUsd\":null,\"routesChecked\":[],\"complete\":false,\"reason\":\"price-unavailable\"},\"withdrawalControl\":[{\"venue\":\"raydium-amm-v4\",\"vault\":\"Pool111111111111111111111111111111111111111\",\"status\":\"unresolved\",\"evidence\":{\"reason\":\"not-evaluated\"}}],\"shadowSignatures\":[],\"observationSlot\":777},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"flagKeys\":[\"concentration\",\"exit-depth-indeterminate\"],\"confidence\":{\"level\":\"high\",\"reasons\":[]},\"digest\":\"<HEX64>\"},\"bundle\":{\"path\":\"<TMP>\\\\bundle.json\",\"digest\":\"<HEX64>\",\"file_digest\":\"<HEX64>\",\"pair_count\":16}}\n"
  },
  "scan_deep": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"scan\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"slot\":777,\"data_as_of\":\"<ISO>\",\"endpoint\":{\"host\":\"127.0.0.1:<PORT>\",\"kind\":\"local\"},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flags\":[{\"key\":\"concentration\",\"severity\":\"high\",\"points\":25,\"detail\":\"Float concentration (driver: largest authority): largest authority 50.0% (whale 25 pts), top-10 authorities 80.0% (top-10 8 pts) of float (100.0% of supply). Observed points act as a floor: unobserved tail (20.0% of float) could raise a tier.\"},{\"key\":\"exit-depth-indeterminate\",\"severity\":\"low\",\"points\":0,\"detail\":\"Exit depth could not be completely verified (price-unavailable). Informational only (0 points).\"}],\"digest\":\"<HEX64>\",\"report\":{\"version\":1,\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"slot\":777,\"coverage\":{\"checked\":[\"Mint and freeze authorities: who can create new supply or freeze holder accounts.\",\"Holder concentration: the largest token account's share, and the top 10 and top 20 accounts' shares of supply.\",\"Token-2022 extensions: none apply — this is a classic Token program mint.\",\"Liquidity pools on the checked venues (Raydium AMM v4, Meteora DLMM, Meteora DAMM v2, Meteora DAMM v1, Orca Whirlpool).\"],\"notChecked\":[\"Whether liquidity pool (LP) tokens are locked or burned: not covered by this core report; Pro LP evidence, when supplied, is reported separately.\",\"Whether several holder accounts belong to the same owner (owner clusters): not covered by this core report; Pro deep evidence, when supplied, is reported separately.\",\"The token deployer's history with other tokens: not covered by this core report; Pro deep evidence, when supplied, is reported separately.\"]},\"observedAt\":\"<ISO>\",\"facts\":{\"mintAuthorityActive\":false,\"freezeAuthorityActive\":false,\"topHolderPct\":40,\"top10HolderPct\":80,\"top20HolderPct\":80,\"slot\":777,\"holderCount\":3,\"holderCountIsFloor\":false,\"supplyUi\":1,\"supplyRaw\":\"1000000\",\"programId\":\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\",\"extensions\":{\"hasPermanentDelegate\":false,\"hasTransferFee\":false,\"effectiveFeeBasisPoints\":null,\"scheduledFeeBasisPoints\":null,\"scheduledFeeEpoch\":null,\"nonTransferable\":false,\"defaultFrozen\":false,\"hasTransferHook\":false,\"hasConfidentialTransfer\":false,\"hasMintCloseAuthority\":false,\"transferFeeConfigAuthority\":null,\"withdrawWithheldAuthority\":null,\"transferFeeMaximumFee\":null,\"effectiveFeeRateBps\":null,\"transferHookAuthority\":null,\"transferHookProgramId\":null,\"hasPausableConfig\":false,\"pausableAuthorityActive\":false,\"transfersPaused\":false,\"hasScaledUiAmount\":false,\"scaledUiAuthorityActive\":false,\"unknownExtensions\":[],\"unparseableExtensionCount\":0},\"scaledUiAmountConfig\":null,\"liquidity\":{\"status\":\"detected\",\"poolCount\":1,\"lpStatus\":\"not-checked\",\"venues\":{\"raydiumAmmV4\":1,\"meteoraDlmm\":0,\"meteoraDammV2\":0,\"meteoraDammV1\":0,\"orcaWhirlpool\":0}},\"holderAccounts\":[{\"address\":\"Acct111111111111111111111111111111111111111\",\"owner\":\"Owner11111111111111111111111111111111111111\",\"amount\":\"400000\"},{\"address\":\"Acct222222222222222222222222222222222222222\",\"owner\":\"Owner22222222222222222222222222222222222222\",\"amount\":\"300000\"},{\"address\":\"Acct333333333333333333333333333333333333333\",\"owner\":\"Owner11111111111111111111111111111111111111\",\"amount\":\"100000\"}],\"holderClasses\":[{\"address\":\"Acct111111111111111111111111111111111111111\",\"authority\":\"Owner11111111111111111111111111111111111111\",\"rawBalance\":\"400000\",\"holderClass\":\"unresolved\",\"evidence\":\"unresolved\"},{\"address\":\"Acct222222222222222222222222222222222222222\",\"authority\":\"Owner22222222222222222222222222222222222222\",\"rawBalance\":\"300000\",\"holderClass\":\"unresolved\",\"evidence\":\"unresolved\"},{\"address\":\"Acct333333333333333333333333333333333333333\",\"authority\":\"Owner11111111111111111111111111111111111111\",\"rawBalance\":\"100000\",\"holderClass\":\"unresolved\",\"evidence\":\"unresolved\"}],\"authorityBalances\":[{\"authority\":\"Owner11111111111111111111111111111111111111\",\"rawBalance\":\"500000\",\"accountCount\":2},{\"authority\":\"Owner22222222222222222222222222222222222222\",\"rawBalance\":\"300000\",\"accountCount\":1}],\"creatorHoldings\":{\"creator\":null,\"creatorHeldRaw\":null,\"creatorHeldPctOfSupply\":null,\"evidence\":\"not-observed\"},\"exitProbe\":{\"inputUsd\":1000,\"netOutUsd\":null,\"routesChecked\":[],\"complete\":false,\"reason\":\"price-unavailable\"},\"withdrawalControl\":[{\"venue\":\"raydium-amm-v4\",\"vault\":\"Pool111111111111111111111111111111111111111\",\"status\":\"unresolved\",\"evidence\":{\"reason\":\"not-evaluated\"}}],\"shadowSignatures\":[],\"observationSlot\":777},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"flagKeys\":[\"concentration\",\"exit-depth-indeterminate\"],\"confidence\":{\"level\":\"high\",\"reasons\":[]},\"digest\":\"<HEX64>\"},\"deep\":{\"creatorFacts\":{\"kind\":\"creator-facts\",\"version\":1,\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"applicable\":false,\"reason\":\"not a pump.fun mint (no pump.fun bonding curve): creator history is not available; creation facts only, no lineage invented (§9 U4)\",\"headline\":\"Creator facts: this is not a pump.fun mint, so only this mint's own creation facts are reported — no creator lineage is claimed.\",\"creator\":null,\"creation\":{\"status\":\"not-available\",\"reason\":\"no signatures found for this mint\",\"coverage\":{\"signaturesScanned\":0,\"signaturePages\":1,\"signaturesTruncated\":false}},\"observedLaunches\":null,\"coverage\":{\"signaturesScanned\":0,\"signaturePages\":1,\"signaturesTruncated\":false},\"signalCandidate\":{\"key\":\"deployer-history\",\"class\":2,\"status\":\"not-available\",\"weight\":null,\"weightNote\":\"No attributable creator exists for a generic SPL mint in v1 (§9 U4); recorded as not available, never fabricated.\",\"evidence\":{\"creation\":{\"status\":\"not-available\",\"reason\":\"no signatures found for this mint\",\"coverage\":{\"signaturesScanned\":0,\"signaturePages\":1,\"signaturesTruncated\":false}}}}},\"fundingCluster\":{\"kind\":\"shared-funding-report\",\"version\":1,\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"headline\":\"Shared-funding check complete: no two walked top-holder owners share an earliest observed funder in the history read.\",\"wording\":\"shared funding is evidence of a relationship, not proof of coordination\",\"groups\":[],\"owners\":[{\"owner\":\"Owner11111111111111111111111111111111111111\",\"accounts\":[\"Acct111111111111111111111111111111111111111\",\"Acct333333333333333333333333333333333333333\"],\"sharePct\":50,\"earliestFunder\":null,\"funderStatus\":\"not-found\",\"funderScope\":null,\"walkCoverage\":{\"truncated\":false,\"signaturesTruncated\":false,\"signaturesScanned\":0,\"txRead\":0},\"fundedLamports\":null,\"fundedSlot\":null,\"fundedAt\":null},{\"owner\":\"Owner22222222222222222222222222222222222222\",\"accounts\":[\"Acct222222222222222222222222222222222222222\"],\"sharePct\":30,\"earliestFunder\":null,\"funderStatus\":\"not-found\",\"funderScope\":null,\"walkCoverage\":{\"truncated\":false,\"signaturesTruncated\":false,\"signaturesScanned\":0,\"txRead\":0},\"fundedLamports\":null,\"fundedSlot\":null,\"fundedAt\":null}],\"excluded\":[],\"coverage\":{\"distinctOwners\":2,\"excludedAccounts\":0,\"venuePoolsClassified\":0,\"ownersWalked\":2,\"ownersWithFunder\":0,\"truncatedOwners\":0,\"budgetPerOwner\":5,\"signaturesScanned\":0,\"txRead\":0},\"caveats\":[],\"signalCandidate\":{\"key\":\"funding-linked-cluster-share\",\"class\":2,\"status\":\"evaluated-no-signal\",\"weight\":null,\"weightNote\":\"§9 names only two flag configurations (shared funder is the deployer; shared funder is itself a top holder) and assigns neither a weight level; §10.7 promotes U3 to a Class-2 weighted signal in the deep tier with coverage attached, so the configurations are carried as facts with weight null — no level invented.\",\"flagConfigurations\":[],\"largestGroupSharePct\":null,\"coverage\":{\"distinctOwners\":2,\"excludedAccounts\":0,\"venuePoolsClassified\":0,\"ownersWalked\":2,\"ownersWithFunder\":0,\"truncatedOwners\":0,\"budgetPerOwner\":5,\"signaturesScanned\":0,\"txRead\":0}}},\"firstSlot\":{\"kind\":\"first-slot-concentration\",\"version\":1,\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"applicable\":false,\"status\":\"not-available\",\"reason\":\"not available: first-slot buyer concentration is a pump.fun-only signal and this mint has no pump.fun bonding curve; no approximation is substituted (§9 U6)\",\"headline\":\"First-slot buyer concentration is not available for this mint: it is a pump.fun-only check and no approximation is substituted.\",\"bundleNote\":\"Bundle membership cannot be determined from RPC data.\",\"coverage\":null},\"metadata\":{\"kind\":\"metadata-facts\",\"version\":1,\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"headline\":\"Metadata check complete: no readable metadata account was found for this mint, so mutability is unknown — not clean, not flagged.\",\"metadataAddress\":\"5w4n2MwoEoJmEv1wfVm1h8QCK6pp9X5iNjjfX1v9tD8W\",\"metaplex\":null,\"token2022Metadata\":null,\"metadataMutable\":null,\"socials\":{\"layer\":\"off-chain\",\"offChain\":true,\"note\":\"Social liveness is the off-chain layer (plain HTTPS, not RPC): a live link proves nothing official, a dead or suspended one is a weak fact, never a verdict; fetch failures are unknown (§9 U5).\",\"status\":\"no-uri\",\"links\":[]},\"signalCandidate\":{\"key\":\"metadata-mutable\",\"class\":2,\"status\":\"not-available\",\"weight\":null,\"evidence\":null,\"weightNote\":\"metadata could not be read; unknown, never scored\"},\"coverage\":{\"metaplexRead\":false,\"token2022Read\":false,\"socialsStatus\":\"no-uri\"}}},\"proAssessment\":{\"kind\":\"pro-assessment\",\"version\":1,\"headline\":\"Pro assessment adds the itemised Class-2 signal coverage on top of the core score; each signal’s availability is listed entry by entry below.\",\"coreScore\":{\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gatesFired\":[],\"flags\":[{\"key\":\"concentration\",\"severity\":\"high\",\"points\":25,\"detail\":\"Float concentration (driver: largest authority): largest authority 50.0% (whale 25 pts), top-10 authorities 80.0% (top-10 8 pts) of float (100.0% of supply). Observed points act as a floor: unobserved tail (20.0% of float) could raise a tier.\"},{\"key\":\"exit-depth-indeterminate\",\"severity\":\"low\",\"points\":0,\"detail\":\"Exit depth could not be completely verified (price-unavailable). Informational only (0 points).\"}]},\"coreScoreUnchanged\":true,\"scoreAdjustment\":null,\"assessment\":{\"lpControlRisk\":\"unknown\",\"highestAppliedWeight\":null,\"riskReductionApplies\":false,\"appliedContributionCount\":0,\"notAvailableCount\":6},\"contributions\":[{\"signal\":\"lp-majority-single-plain-wallet\",\"source\":\"step5 lp.js (§1(a) indicative weighting, §10.2 Class 2)\",\"status\":\"not-available\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":null,\"note\":\"LP evidence was not supplied for this mint, so this signal could not be evaluated. Recorded as not available; it contributes nothing and hides nothing.\"},{\"signal\":\"lp-lock-expiring-within-30-days\",\"source\":\"step5 lp.js (§1(a) indicative weighting, §10.2 Class 2)\",\"status\":\"not-available\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":null,\"note\":\"LP evidence was not supplied for this mint, so this signal could not be evaluated. Recorded as not available; it contributes nothing and hides nothing.\"},{\"signal\":\"lp-majority-burned-or-long-locked\",\"source\":\"step5 lp.js (§1(a) indicative weighting, §10.2 Class 2)\",\"status\":\"not-available\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":null,\"note\":\"LP evidence was not supplied for this mint, so the risk-reduction check could not be evaluated. Recorded as not available.\"},{\"signal\":\"pool-origin\",\"source\":\"step5 lp.js (§1(a) indicative weighting, §10.2 Class 2)\",\"status\":\"not-available\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":null,\"note\":\"LP evidence was not supplied for this mint, so pool origin is not available.\"},{\"signal\":\"deployer-history\",\"source\":\"step7 deep.js U4 creator facts (§10.2 Class 2, strongest published signal)\",\"status\":\"not-available\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":{\"creation\":{\"status\":\"not-available\",\"reason\":\"no signatures found for this mint\",\"coverage\":{\"signaturesScanned\":0,\"signaturePages\":1,\"signaturesTruncated\":false}},\"coverage\":{\"signaturesScanned\":0,\"signaturePages\":1,\"signaturesTruncated\":false},\"truncated\":false},\"note\":\"not a pump.fun mint (no pump.fun bonding curve): creator history is not available; creation facts only, no lineage invented (§9 U4)\"},{\"signal\":\"funding-linked-cluster-share\",\"source\":\"step7 deep.js U3 shared-funding report (§10.2 Class 2)\",\"status\":\"fact-only\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":{\"coverage\":{\"distinctOwners\":2,\"excludedAccounts\":0,\"venuePoolsClassified\":0,\"ownersWalked\":2,\"ownersWithFunder\":0,\"truncatedOwners\":0,\"budgetPerOwner\":5,\"signaturesScanned\":0,\"txRead\":0},\"truncated\":false},\"note\":\"§9 names only two flag configurations (shared funder is the deployer; shared funder is itself a top holder) and assigns neither a weight level; §10.7 promotes U3 to a Class-2 weighted signal in the deep tier with coverage attached, so the configurations are carried as facts with weight null — no level invented.\"},{\"signal\":\"first-slot-buyer-concentration\",\"source\":\"step7 deep.js U6 first-slot concentration (§9 U6, pump.fun only)\",\"status\":\"not-available\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":null,\"note\":\"not available: first-slot buyer concentration is a pump.fun-only signal and this mint has no pump.fun bonding curve; no approximation is substituted (§9 U6)\"}],\"facts\":[]}}\n"
  },
  "scan_deep_bundle": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"scan\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"slot\":777,\"data_as_of\":\"<ISO>\",\"endpoint\":{\"host\":\"127.0.0.1:<PORT>\",\"kind\":\"local\"},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flags\":[{\"key\":\"concentration\",\"severity\":\"high\",\"points\":25,\"detail\":\"Float concentration (driver: largest authority): largest authority 50.0% (whale 25 pts), top-10 authorities 80.0% (top-10 8 pts) of float (100.0% of supply). Observed points act as a floor: unobserved tail (20.0% of float) could raise a tier.\"},{\"key\":\"exit-depth-indeterminate\",\"severity\":\"low\",\"points\":0,\"detail\":\"Exit depth could not be completely verified (price-unavailable). Informational only (0 points).\"}],\"digest\":\"<HEX64>\",\"report\":{\"version\":1,\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"slot\":777,\"coverage\":{\"checked\":[\"Mint and freeze authorities: who can create new supply or freeze holder accounts.\",\"Holder concentration: the largest token account's share, and the top 10 and top 20 accounts' shares of supply.\",\"Token-2022 extensions: none apply — this is a classic Token program mint.\",\"Liquidity pools on the checked venues (Raydium AMM v4, Meteora DLMM, Meteora DAMM v2, Meteora DAMM v1, Orca Whirlpool).\"],\"notChecked\":[\"Whether liquidity pool (LP) tokens are locked or burned: not covered by this core report; Pro LP evidence, when supplied, is reported separately.\",\"Whether several holder accounts belong to the same owner (owner clusters): not covered by this core report; Pro deep evidence, when supplied, is reported separately.\",\"The token deployer's history with other tokens: not covered by this core report; Pro deep evidence, when supplied, is reported separately.\"]},\"observedAt\":\"<ISO>\",\"facts\":{\"mintAuthorityActive\":false,\"freezeAuthorityActive\":false,\"topHolderPct\":40,\"top10HolderPct\":80,\"top20HolderPct\":80,\"slot\":777,\"holderCount\":3,\"holderCountIsFloor\":false,\"supplyUi\":1,\"supplyRaw\":\"1000000\",\"programId\":\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\",\"extensions\":{\"hasPermanentDelegate\":false,\"hasTransferFee\":false,\"effectiveFeeBasisPoints\":null,\"scheduledFeeBasisPoints\":null,\"scheduledFeeEpoch\":null,\"nonTransferable\":false,\"defaultFrozen\":false,\"hasTransferHook\":false,\"hasConfidentialTransfer\":false,\"hasMintCloseAuthority\":false,\"transferFeeConfigAuthority\":null,\"withdrawWithheldAuthority\":null,\"transferFeeMaximumFee\":null,\"effectiveFeeRateBps\":null,\"transferHookAuthority\":null,\"transferHookProgramId\":null,\"hasPausableConfig\":false,\"pausableAuthorityActive\":false,\"transfersPaused\":false,\"hasScaledUiAmount\":false,\"scaledUiAuthorityActive\":false,\"unknownExtensions\":[],\"unparseableExtensionCount\":0},\"scaledUiAmountConfig\":null,\"liquidity\":{\"status\":\"detected\",\"poolCount\":1,\"lpStatus\":\"not-checked\",\"venues\":{\"raydiumAmmV4\":1,\"meteoraDlmm\":0,\"meteoraDammV2\":0,\"meteoraDammV1\":0,\"orcaWhirlpool\":0}},\"holderAccounts\":[{\"address\":\"Acct111111111111111111111111111111111111111\",\"owner\":\"Owner11111111111111111111111111111111111111\",\"amount\":\"400000\"},{\"address\":\"Acct222222222222222222222222222222222222222\",\"owner\":\"Owner22222222222222222222222222222222222222\",\"amount\":\"300000\"},{\"address\":\"Acct333333333333333333333333333333333333333\",\"owner\":\"Owner11111111111111111111111111111111111111\",\"amount\":\"100000\"}],\"holderClasses\":[{\"address\":\"Acct111111111111111111111111111111111111111\",\"authority\":\"Owner11111111111111111111111111111111111111\",\"rawBalance\":\"400000\",\"holderClass\":\"unresolved\",\"evidence\":\"unresolved\"},{\"address\":\"Acct222222222222222222222222222222222222222\",\"authority\":\"Owner22222222222222222222222222222222222222\",\"rawBalance\":\"300000\",\"holderClass\":\"unresolved\",\"evidence\":\"unresolved\"},{\"address\":\"Acct333333333333333333333333333333333333333\",\"authority\":\"Owner11111111111111111111111111111111111111\",\"rawBalance\":\"100000\",\"holderClass\":\"unresolved\",\"evidence\":\"unresolved\"}],\"authorityBalances\":[{\"authority\":\"Owner11111111111111111111111111111111111111\",\"rawBalance\":\"500000\",\"accountCount\":2},{\"authority\":\"Owner22222222222222222222222222222222222222\",\"rawBalance\":\"300000\",\"accountCount\":1}],\"creatorHoldings\":{\"creator\":null,\"creatorHeldRaw\":null,\"creatorHeldPctOfSupply\":null,\"evidence\":\"not-observed\"},\"exitProbe\":{\"inputUsd\":1000,\"netOutUsd\":null,\"routesChecked\":[],\"complete\":false,\"reason\":\"price-unavailable\"},\"withdrawalControl\":[{\"venue\":\"raydium-amm-v4\",\"vault\":\"Pool111111111111111111111111111111111111111\",\"status\":\"unresolved\",\"evidence\":{\"reason\":\"not-evaluated\"}}],\"shadowSignatures\":[],\"observationSlot\":777},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"flagKeys\":[\"concentration\",\"exit-depth-indeterminate\"],\"confidence\":{\"level\":\"high\",\"reasons\":[]},\"digest\":\"<HEX64>\"},\"deep\":{\"creatorFacts\":{\"kind\":\"creator-facts\",\"version\":1,\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"applicable\":false,\"reason\":\"not a pump.fun mint (no pump.fun bonding curve): creator history is not available; creation facts only, no lineage invented (§9 U4)\",\"headline\":\"Creator facts: this is not a pump.fun mint, so only this mint's own creation facts are reported — no creator lineage is claimed.\",\"creator\":null,\"creation\":{\"status\":\"not-available\",\"reason\":\"no signatures found for this mint\",\"coverage\":{\"signaturesScanned\":0,\"signaturePages\":1,\"signaturesTruncated\":false}},\"observedLaunches\":null,\"coverage\":{\"signaturesScanned\":0,\"signaturePages\":1,\"signaturesTruncated\":false},\"signalCandidate\":{\"key\":\"deployer-history\",\"class\":2,\"status\":\"not-available\",\"weight\":null,\"weightNote\":\"No attributable creator exists for a generic SPL mint in v1 (§9 U4); recorded as not available, never fabricated.\",\"evidence\":{\"creation\":{\"status\":\"not-available\",\"reason\":\"no signatures found for this mint\",\"coverage\":{\"signaturesScanned\":0,\"signaturePages\":1,\"signaturesTruncated\":false}}}}},\"fundingCluster\":{\"kind\":\"shared-funding-report\",\"version\":1,\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"headline\":\"Shared-funding check complete: no two walked top-holder owners share an earliest observed funder in the history read.\",\"wording\":\"shared funding is evidence of a relationship, not proof of coordination\",\"groups\":[],\"owners\":[{\"owner\":\"Owner11111111111111111111111111111111111111\",\"accounts\":[\"Acct111111111111111111111111111111111111111\",\"Acct333333333333333333333333333333333333333\"],\"sharePct\":50,\"earliestFunder\":null,\"funderStatus\":\"not-found\",\"funderScope\":null,\"walkCoverage\":{\"truncated\":false,\"signaturesTruncated\":false,\"signaturesScanned\":0,\"txRead\":0},\"fundedLamports\":null,\"fundedSlot\":null,\"fundedAt\":null},{\"owner\":\"Owner22222222222222222222222222222222222222\",\"accounts\":[\"Acct222222222222222222222222222222222222222\"],\"sharePct\":30,\"earliestFunder\":null,\"funderStatus\":\"not-found\",\"funderScope\":null,\"walkCoverage\":{\"truncated\":false,\"signaturesTruncated\":false,\"signaturesScanned\":0,\"txRead\":0},\"fundedLamports\":null,\"fundedSlot\":null,\"fundedAt\":null}],\"excluded\":[],\"coverage\":{\"distinctOwners\":2,\"excludedAccounts\":0,\"venuePoolsClassified\":0,\"ownersWalked\":2,\"ownersWithFunder\":0,\"truncatedOwners\":0,\"budgetPerOwner\":30,\"signaturesScanned\":0,\"txRead\":0},\"caveats\":[],\"signalCandidate\":{\"key\":\"funding-linked-cluster-share\",\"class\":2,\"status\":\"evaluated-no-signal\",\"weight\":null,\"weightNote\":\"§9 names only two flag configurations (shared funder is the deployer; shared funder is itself a top holder) and assigns neither a weight level; §10.7 promotes U3 to a Class-2 weighted signal in the deep tier with coverage attached, so the configurations are carried as facts with weight null — no level invented.\",\"flagConfigurations\":[],\"largestGroupSharePct\":null,\"coverage\":{\"distinctOwners\":2,\"excludedAccounts\":0,\"venuePoolsClassified\":0,\"ownersWalked\":2,\"ownersWithFunder\":0,\"truncatedOwners\":0,\"budgetPerOwner\":30,\"signaturesScanned\":0,\"txRead\":0}}},\"firstSlot\":{\"kind\":\"first-slot-concentration\",\"version\":1,\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"applicable\":false,\"status\":\"not-available\",\"reason\":\"not available: first-slot buyer concentration is a pump.fun-only signal and this mint has no pump.fun bonding curve; no approximation is substituted (§9 U6)\",\"headline\":\"First-slot buyer concentration is not available for this mint: it is a pump.fun-only check and no approximation is substituted.\",\"bundleNote\":\"Bundle membership cannot be determined from RPC data.\",\"coverage\":null},\"metadata\":{\"kind\":\"metadata-facts\",\"version\":1,\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"headline\":\"Metadata check complete: no readable metadata account was found for this mint, so mutability is unknown — not clean, not flagged.\",\"metadataAddress\":\"5w4n2MwoEoJmEv1wfVm1h8QCK6pp9X5iNjjfX1v9tD8W\",\"metaplex\":null,\"token2022Metadata\":null,\"metadataMutable\":null,\"socials\":{\"layer\":\"off-chain\",\"offChain\":true,\"note\":\"Social liveness is the off-chain layer (plain HTTPS, not RPC): a live link proves nothing official, a dead or suspended one is a weak fact, never a verdict; fetch failures are unknown (§9 U5).\",\"status\":\"no-uri\",\"links\":[]},\"signalCandidate\":{\"key\":\"metadata-mutable\",\"class\":2,\"status\":\"not-available\",\"weight\":null,\"evidence\":null,\"weightNote\":\"metadata could not be read; unknown, never scored\"},\"coverage\":{\"metaplexRead\":false,\"token2022Read\":false,\"socialsStatus\":\"no-uri\"}}},\"proAssessment\":{\"kind\":\"pro-assessment\",\"version\":1,\"headline\":\"Pro assessment adds the itemised Class-2 signal coverage on top of the core score; each signal’s availability is listed entry by entry below.\",\"coreScore\":{\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gatesFired\":[],\"flags\":[{\"key\":\"concentration\",\"severity\":\"high\",\"points\":25,\"detail\":\"Float concentration (driver: largest authority): largest authority 50.0% (whale 25 pts), top-10 authorities 80.0% (top-10 8 pts) of float (100.0% of supply). Observed points act as a floor: unobserved tail (20.0% of float) could raise a tier.\"},{\"key\":\"exit-depth-indeterminate\",\"severity\":\"low\",\"points\":0,\"detail\":\"Exit depth could not be completely verified (price-unavailable). Informational only (0 points).\"}]},\"coreScoreUnchanged\":true,\"scoreAdjustment\":null,\"assessment\":{\"lpControlRisk\":\"unknown\",\"highestAppliedWeight\":null,\"riskReductionApplies\":false,\"appliedContributionCount\":0,\"notAvailableCount\":6},\"contributions\":[{\"signal\":\"lp-majority-single-plain-wallet\",\"source\":\"step5 lp.js (§1(a) indicative weighting, §10.2 Class 2)\",\"status\":\"not-available\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":null,\"note\":\"LP evidence was not supplied for this mint, so this signal could not be evaluated. Recorded as not available; it contributes nothing and hides nothing.\"},{\"signal\":\"lp-lock-expiring-within-30-days\",\"source\":\"step5 lp.js (§1(a) indicative weighting, §10.2 Class 2)\",\"status\":\"not-available\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":null,\"note\":\"LP evidence was not supplied for this mint, so this signal could not be evaluated. Recorded as not available; it contributes nothing and hides nothing.\"},{\"signal\":\"lp-majority-burned-or-long-locked\",\"source\":\"step5 lp.js (§1(a) indicative weighting, §10.2 Class 2)\",\"status\":\"not-available\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":null,\"note\":\"LP evidence was not supplied for this mint, so the risk-reduction check could not be evaluated. Recorded as not available.\"},{\"signal\":\"pool-origin\",\"source\":\"step5 lp.js (§1(a) indicative weighting, §10.2 Class 2)\",\"status\":\"not-available\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":null,\"note\":\"LP evidence was not supplied for this mint, so pool origin is not available.\"},{\"signal\":\"deployer-history\",\"source\":\"step7 deep.js U4 creator facts (§10.2 Class 2, strongest published signal)\",\"status\":\"not-available\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":{\"creation\":{\"status\":\"not-available\",\"reason\":\"no signatures found for this mint\",\"coverage\":{\"signaturesScanned\":0,\"signaturePages\":1,\"signaturesTruncated\":false}},\"coverage\":{\"signaturesScanned\":0,\"signaturePages\":1,\"signaturesTruncated\":false},\"truncated\":false},\"note\":\"not a pump.fun mint (no pump.fun bonding curve): creator history is not available; creation facts only, no lineage invented (§9 U4)\"},{\"signal\":\"funding-linked-cluster-share\",\"source\":\"step7 deep.js U3 shared-funding report (§10.2 Class 2)\",\"status\":\"fact-only\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":{\"coverage\":{\"distinctOwners\":2,\"excludedAccounts\":0,\"venuePoolsClassified\":0,\"ownersWalked\":2,\"ownersWithFunder\":0,\"truncatedOwners\":0,\"budgetPerOwner\":30,\"signaturesScanned\":0,\"txRead\":0},\"truncated\":false},\"note\":\"§9 names only two flag configurations (shared funder is the deployer; shared funder is itself a top holder) and assigns neither a weight level; §10.7 promotes U3 to a Class-2 weighted signal in the deep tier with coverage attached, so the configurations are carried as facts with weight null — no level invented.\"},{\"signal\":\"first-slot-buyer-concentration\",\"source\":\"step7 deep.js U6 first-slot concentration (§9 U6, pump.fun only)\",\"status\":\"not-available\",\"weight\":null,\"direction\":\"none\",\"numericEffect\":\"none\",\"evidence\":null,\"note\":\"not available: first-slot buyer concentration is a pump.fun-only signal and this mint has no pump.fun bonding curve; no approximation is substituted (§9 U6)\"}],\"facts\":[]},\"bundle\":{\"path\":\"<TMP>\\\\bundle-deep.json\",\"digest\":\"<HEX64>\",\"file_digest\":\"<HEX64>\",\"pair_count\":16}}\n"
  },
  "verify_bundle": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"verify-bundle\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"data_as_of\":\"<ISO>\",\"bundle_file\":\"<TMP>\\\\bundle.json\",\"ok\":true,\"checks\":[{\"name\":\"bundle-format\",\"ok\":true,\"detail\":\"bundle format v1, 16 recorded pair(s)\"},{\"name\":\"rule-version\",\"ok\":true,\"detail\":\"rule set matches the frozen core (risk.js sha256 c0bcc52e91b5…, freeze 2026-11-27)\"},{\"name\":\"report-digest\",\"ok\":true,\"detail\":\"the stored report's canonical digest equals the bundle's stored digest\"},{\"name\":\"evidence-completeness\",\"ok\":true,\"detail\":\"all 16 recorded pair(s) consumed exactly once by the re-derivation\"},{\"name\":\"score-recompute\",\"ok\":true,\"detail\":\"frozen scoreMint over the re-derived facts reproduces score 25/100, band LOWER OBSERVED RISK, and the stored flag keys exactly\"},{\"name\":\"facts-recompute\",\"ok\":true,\"detail\":\"the report rebuilt from the re-derived facts digests to the bundle's stored digest — every scored fact reproduces exactly\"},{\"name\":\"anchor\",\"ok\":true,\"detail\":\"no memo anchor in this bundle — anchor comparison skipped\"}],\"recomputedScore\":25,\"recomputedBand\":\"LOWER OBSERVED RISK\",\"digestMatch\":true,\"anchorMatch\":null}\n"
  },
  "batch_default": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"gate\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"slot\":777,\"data_as_of\":\"<ISO>\",\"endpoint\":{\"host\":\"127.0.0.1:<PORT>\",\"kind\":\"local\"},\"policy\":{\"name\":\"balanced\",\"source\":\"preset:balanced\"},\"verdict\":{\"decision\":\"allow\",\"reasons\":[{\"type\":\"none\",\"key\":null,\"detail\":\"No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold\"}],\"headline\":\"ALLOW — No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold · score 25/100 · band LOWER OBSERVED RISK\"},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flags\":[{\"key\":\"concentration\",\"severity\":\"high\",\"points\":25,\"detail\":\"Float concentration (driver: largest authority): largest authority 50.0% (whale 25 pts), top-10 authorities 80.0% (top-10 8 pts) of float (100.0% of supply). Observed points act as a floor: unobserved tail (20.0% of float) could raise a tier.\"},{\"key\":\"exit-depth-indeterminate\",\"severity\":\"low\",\"points\":0,\"detail\":\"Exit depth could not be completely verified (price-unavailable). Informational only (0 points).\"}],\"blacklist\":{\"listed\":false},\"confidence\":{\"level\":\"high\",\"reasons\":[]},\"facts\":{\"mint_authority_active\":false,\"freeze_authority_active\":false,\"top_holder_pct\":40,\"top10_holder_pct\":80,\"holder_count\":3,\"supply_ui\":1,\"program_id\":\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\",\"liquidity_status\":\"detected\"},\"calls_used\":16,\"attempts\":1}\n"
  },
  "batch_opts": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"gate\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"slot\":777,\"data_as_of\":\"<ISO>\",\"endpoint\":{\"host\":\"127.0.0.1:<PORT>\",\"kind\":\"local\"},\"policy\":{\"name\":\"custom\",\"source\":\"file:<TMP>\\\\pol.json\"},\"verdict\":{\"decision\":\"allow\",\"reasons\":[{\"type\":\"none\",\"key\":null,\"detail\":\"No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold\"}],\"headline\":\"ALLOW — No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold · score 25/100 · band LOWER OBSERVED RISK\"},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flags\":[{\"key\":\"concentration\",\"severity\":\"high\",\"points\":25,\"detail\":\"Float concentration (driver: largest authority): largest authority 50.0% (whale 25 pts), top-10 authorities 80.0% (top-10 8 pts) of float (100.0% of supply). Observed points act as a floor: unobserved tail (20.0% of float) could raise a tier.\"},{\"key\":\"exit-depth-indeterminate\",\"severity\":\"low\",\"points\":0,\"detail\":\"Exit depth could not be completely verified (price-unavailable). Informational only (0 points).\"}],\"blacklist\":{\"listed\":false},\"confidence\":{\"level\":\"high\",\"reasons\":[]},\"facts\":{\"mint_authority_active\":false,\"freeze_authority_active\":false,\"top_holder_pct\":40,\"top10_holder_pct\":80,\"holder_count\":3,\"supply_ui\":1,\"program_id\":\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\",\"liquidity_status\":\"detected\"},\"calls_used\":16,\"attempts\":1}\n"
  },
  "batch_preset": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"gate\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"slot\":777,\"data_as_of\":\"<ISO>\",\"endpoint\":{\"host\":\"127.0.0.1:<PORT>\",\"kind\":\"local\"},\"policy\":{\"name\":\"strict\",\"source\":\"preset:strict\"},\"verdict\":{\"decision\":\"allow\",\"reasons\":[{\"type\":\"none\",\"key\":null,\"detail\":\"No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold\"}],\"headline\":\"ALLOW — No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold · score 25/100 · band LOWER OBSERVED RISK\"},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flags\":[{\"key\":\"concentration\",\"severity\":\"high\",\"points\":25,\"detail\":\"Float concentration (driver: largest authority): largest authority 50.0% (whale 25 pts), top-10 authorities 80.0% (top-10 8 pts) of float (100.0% of supply). Observed points act as a floor: unobserved tail (20.0% of float) could raise a tier.\"},{\"key\":\"exit-depth-indeterminate\",\"severity\":\"low\",\"points\":0,\"detail\":\"Exit depth could not be completely verified (price-unavailable). Informational only (0 points).\"}],\"blacklist\":{\"listed\":false},\"confidence\":{\"level\":\"high\",\"reasons\":[]},\"facts\":{\"mint_authority_active\":false,\"freeze_authority_active\":false,\"top_holder_pct\":40,\"top10_holder_pct\":80,\"holder_count\":3,\"supply_ui\":1,\"program_id\":\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\",\"liquidity_status\":\"detected\"},\"calls_used\":16,\"attempts\":1}\n"
  },
  "watch_run": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"watch\",\"mint\":null,\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"data_as_of\":\"<ISO>\",\"alerts\":[],\"deliveries\":{},\"calls_used\":16,\"results\":[{\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"status\":\"baseline\",\"calls_used\":16}]}\n"
  },
  "watch_preset": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"watch\",\"mint\":null,\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"data_as_of\":\"<ISO>\",\"alerts\":[],\"deliveries\":{},\"calls_used\":5,\"results\":[{\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"status\":\"pending\",\"calls_used\":5,\"pending_candidates\":[\"lp-bucket:pool-present->no-pool\"]}]}\n"
  },
  "watch_test_alert": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"watch\",\"mint\":null,\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"data_as_of\":\"<ISO>\",\"alerts\":[{\"mint\":\"TEST\",\"trigger\":\"test\",\"signature\":\"test\",\"headline\":\"TEST ALERT — LaunchGuard Pro watch delivery is wired up\",\"detail\":\"This is a synthetic test alert sent by sendTestAlert (--test-alert). No token changed; it only proves the delivery channel works.\",\"from\":null,\"to\":null,\"timestamp\":\"<ISO>\"}],\"deliveries\":{\"discord\":{\"ok\":true,\"status\":200},\"webhook\":{\"ok\":true,\"status\":200}}}\n"
  },
  "timeline_out": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"timeline\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"data_as_of\":\"<ISO>\",\"timeline\":{\"kind\":\"launchguard-timeline\",\"version\":1,\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"generated_at\":\"<ISO>\",\"observation_count\":2,\"report_count\":2,\"error_count\":0,\"gap_rule\":{\"multiple\":3,\"median_interval_ms\":0,\"basis\":\"an interval between consecutive observations is a gap when it is strictly greater than the multiple times the median of all consecutive-observation intervals; gaps are shown as gaps — nothing is interpolated or smoothed\"},\"observations\":[{\"index\":0,\"kind\":\"report\",\"timestamp\":\"<ISO>\",\"slot\":777,\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flag_keys\":[\"concentration\",\"exit-depth-indeterminate\"],\"digest\":\"<HEX64>\",\"scan_path\":\"full\",\"calls_used\":16,\"error\":null,\"anchor\":null},{\"index\":1,\"kind\":\"report\",\"timestamp\":\"<ISO>\",\"slot\":777,\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flag_keys\":[\"concentration\",\"exit-depth-indeterminate\",\"no-liquidity-detected\"],\"digest\":\"<HEX64>\",\"scan_path\":\"steady-state\",\"calls_used\":5,\"error\":null,\"anchor\":null}],\"gaps\":[],\"alerts\":[{\"status\":\"pending\",\"trigger\":\"lp-bucket-change\",\"signature\":\"lp-bucket:pool-present->no-pool\",\"headline\":\"H2Ts…DYHb LP bucket changed: pool-present → no-pool\",\"detail\":\"LP bucket changed from pool-present to no-pool (liquidity status detected → not-detected).\",\"from\":\"pool-present\",\"to\":\"no-pool\",\"first_seen_at\":\"<ISO>\",\"digest\":\"<HEX64>\"}],\"unmatched_alerted_signatures\":[],\"events\":[{\"type\":\"observation\",\"index\":0,\"kind\":\"report\",\"timestamp\":\"<ISO>\",\"slot\":777,\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flag_keys\":[\"concentration\",\"exit-depth-indeterminate\"],\"digest\":\"<HEX64>\",\"scan_path\":\"full\",\"calls_used\":16,\"error\":null,\"anchor\":null},{\"type\":\"observation\",\"index\":1,\"kind\":\"report\",\"timestamp\":\"<ISO>\",\"slot\":777,\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flag_keys\":[\"concentration\",\"exit-depth-indeterminate\",\"no-liquidity-detected\"],\"digest\":\"<HEX64>\",\"scan_path\":\"steady-state\",\"calls_used\":5,\"error\":null,\"anchor\":null},{\"type\":\"alert\",\"status\":\"pending\",\"trigger\":\"lp-bucket-change\",\"signature\":\"lp-bucket:pool-present->no-pool\",\"headline\":\"H2Ts…DYHb LP bucket changed: pool-present → no-pool\",\"detail\":\"LP bucket changed from pool-present to no-pool (liquidity status detected → not-detected).\",\"from\":\"pool-present\",\"to\":\"no-pool\",\"first_seen_at\":\"<ISO>\",\"digest\":\"<HEX64>\"}]},\"html_file\":\"<TMP>\\\\tl.html\"}\n"
  },
  "doctor": {
    "code": 2,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"doctor\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"slot\":null,\"data_as_of\":\"<ISO>\",\"endpoint\":{\"host\":\"127.0.0.1:<PORT>\",\"kind\":\"local\"},\"checks\":{\"reachable\":false,\"endpoint_kind\":\"local\",\"rate_limit\":{\"status\":\"unknown\",\"detail\":\"Probe getSlot failed: RPC getSlot failed: HTTP 500\"},\"get_program_accounts_permitted\":true},\"tiers\":{\"gate\":{\"calls_per_run\":14,\"rounds\":1,\"runs_on_this_endpoint\":true,\"note\":\"Endpoint was not reachable in the probe; gate-tier checks could not be verified.\"},\"deep_scan\":{\"calls_per_run\":15,\"rounds\":2,\"runs_on_this_endpoint\":true,\"note\":\"Standard deep scan is ~2 rounds; venue queries are the slow leg.\"},\"batch_and_full\":{\"runs_on_this_endpoint\":true,\"note\":\"Permitted; cost scales with mints scanned (short-TTL fact cache applies in the batch hot loop).\"},\"watch\":{\"calls_per_mint_steady_state\":5,\"runs_on_this_endpoint\":true,\"note\":\"Fact-class caching keeps steady-state watch at ~5 calls/mint.\"}}}\n"
  },
  "batch_stdin": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"gate\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"slot\":777,\"data_as_of\":\"<ISO>\",\"endpoint\":{\"host\":\"127.0.0.1:<PORT>\",\"kind\":\"local\"},\"policy\":{\"name\":\"balanced\",\"source\":\"preset:balanced\"},\"verdict\":{\"decision\":\"allow\",\"reasons\":[{\"type\":\"none\",\"key\":null,\"detail\":\"No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold\"}],\"headline\":\"ALLOW — No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold · score 25/100 · band LOWER OBSERVED RISK\"},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flags\":[{\"key\":\"concentration\",\"severity\":\"high\",\"points\":25,\"detail\":\"Float concentration (driver: largest authority): largest authority 50.0% (whale 25 pts), top-10 authorities 80.0% (top-10 8 pts) of float (100.0% of supply). Observed points act as a floor: unobserved tail (20.0% of float) could raise a tier.\"},{\"key\":\"exit-depth-indeterminate\",\"severity\":\"low\",\"points\":0,\"detail\":\"Exit depth could not be completely verified (price-unavailable). Informational only (0 points).\"}],\"blacklist\":{\"listed\":false},\"confidence\":{\"level\":\"high\",\"reasons\":[]},\"facts\":{\"mint_authority_active\":false,\"freeze_authority_active\":false,\"top_holder_pct\":40,\"top10_holder_pct\":80,\"holder_count\":3,\"supply_ui\":1,\"program_id\":\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\",\"liquidity_status\":\"detected\"},\"calls_used\":16,\"attempts\":1}\n"
  },
  "batch_omit": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"gate\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"slot\":777,\"data_as_of\":\"<ISO>\",\"endpoint\":{\"host\":\"127.0.0.1:<PORT>\",\"kind\":\"local\"},\"policy\":{\"name\":\"balanced\",\"source\":\"preset:balanced\"},\"verdict\":{\"decision\":\"allow\",\"reasons\":[{\"type\":\"none\",\"key\":null,\"detail\":\"No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold\"}],\"headline\":\"ALLOW — No gate fired and score 25/100 (LOWER OBSERVED RISK) is below every policy threshold · score 25/100 · band LOWER OBSERVED RISK\"},\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flags\":[{\"key\":\"concentration\",\"severity\":\"high\",\"points\":25,\"detail\":\"Float concentration (driver: largest authority): largest authority 50.0% (whale 25 pts), top-10 authorities 80.0% (top-10 8 pts) of float (100.0% of supply). Observed points act as a floor: unobserved tail (20.0% of float) could raise a tier.\"},{\"key\":\"exit-depth-indeterminate\",\"severity\":\"low\",\"points\":0,\"detail\":\"Exit depth could not be completely verified (price-unavailable). Informational only (0 points).\"}],\"blacklist\":{\"listed\":false},\"confidence\":{\"level\":\"high\",\"reasons\":[]},\"facts\":{\"mint_authority_active\":false,\"freeze_authority_active\":false,\"top_holder_pct\":40,\"top10_holder_pct\":80,\"holder_count\":3,\"supply_ui\":1,\"program_id\":\"TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA\",\"liquidity_status\":\"detected\"},\"calls_used\":16,\"attempts\":1}\n"
  },
  "timeline_default_state": {
    "code": 0,
    "stdout": "{\"schema_version\":\"1\",\"command\":\"timeline\",\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"elapsed_ms\":0,\"data_as_of\":\"<ISO>\",\"timeline\":{\"kind\":\"launchguard-timeline\",\"version\":1,\"mint\":\"H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb\",\"cluster\":\"mainnet-beta\",\"generated_at\":\"<ISO>\",\"observation_count\":1,\"report_count\":1,\"error_count\":0,\"gap_rule\":{\"multiple\":3,\"median_interval_ms\":null,\"basis\":\"an interval between consecutive observations is a gap when it is strictly greater than the multiple times the median of all consecutive-observation intervals; gaps are shown as gaps — nothing is interpolated or smoothed\"},\"observations\":[{\"index\":0,\"kind\":\"report\",\"timestamp\":\"<ISO>\",\"slot\":777,\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flag_keys\":[\"concentration\",\"exit-depth-indeterminate\"],\"digest\":\"<HEX64>\",\"scan_path\":\"full\",\"calls_used\":16,\"error\":null,\"anchor\":null}],\"gaps\":[],\"alerts\":[],\"unmatched_alerted_signatures\":[],\"events\":[{\"type\":\"observation\",\"index\":0,\"kind\":\"report\",\"timestamp\":\"<ISO>\",\"slot\":777,\"score\":25,\"band\":\"LOWER OBSERVED RISK\",\"gate\":null,\"gates_fired\":[],\"flag_keys\":[\"concentration\",\"exit-depth-indeterminate\"],\"digest\":\"<HEX64>\",\"scan_path\":\"full\",\"calls_used\":16,\"error\":null,\"anchor\":null}]}}\n"
  }
};

let rpcServer;
let webhookServer;
let endpoint;
let hookUrl;
let scratch;
let rpcCalls = 0;

before(async () => {
  const baseRespond = makeResponder();
  rpcServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      rpcCalls += 1;
      const { method, params } = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      try {
        let result;
        if (params?.[0] === NORMAL_MINT || (Array.isArray(params?.[0]) && params[0].includes(HOLDER.address))) {
          if (method === "getTokenLargestAccounts") {
            result = { context: { slot: 999 }, value: [{ address: HOLDER.address, amount: HOLDER.amount, decimals: 6 }, { address: SECOND.address, amount: SECOND.amount, decimals: 6 }] };
          } else if (method === "getMultipleAccounts") {
            result = { context: { slot: 999 }, value: params[0].map((a) => (a === HOLDER.address ? parsedAcct(HOLDER) : a === SECOND.address ? parsedAcct(SECOND) : null)) };
          } else if (method === "getAccountInfo") {
            result = { context: { slot: 999 }, value: { owner: TOKEN_PROGRAM_ID, data: { parsed: { info: { decimals: 6 } } } } };
          } else {
            result = await baseRespond(method, params);
          }
        } else if (method === "simulateTransaction") {
          const post = (BigInt(HOLDER.amount) - 1000000n).toString();
          result = { context: { slot: 999 }, value: { err: null, logs: [], unitsConsumed: 5000, accounts: [{ data: { parsed: { info: { tokenAmount: { amount: post } } } }, executable: false, lamports: 0, owner: TOKEN_PROGRAM_ID, rentEpoch: 0 }] } };
        } else if (Array.isArray(params?.[0]) && params[0][0] === HIGH_SCORE_MINT) {
          const isBase64 = params?.[1]?.encoding === "base64";
          result = {
            context: { slot: 777 },
            value: [
              isBase64
                ? {
                    lamports: 1461600,
                    owner: TOKEN_2022_PROGRAM_ID,
                    executable: false,
                    rentEpoch: 0,
                    space: 278,
                    data: [highScoreRawMintBase64(), "base64"],
                  }
                : highScoreParsedMint(),
            ],
          };
        } else if (method === "getTokenLargestAccounts" && params?.[0] === HIGH_SCORE_MINT) {
          result = { context: { slot: 777 }, value: [{ address: HIGH_HOLDER_1, amount: "500000", decimals: 6 }, { address: HIGH_HOLDER_2, amount: "400000", decimals: 6 }] };
        } else if (Array.isArray(params?.[0]) && params[0].includes(HIGH_HOLDER_1)) {
          result = {
            context: { slot: 777 },
            value: params[0].map((a) =>
              a === HIGH_HOLDER_1
                ? { owner: TOKEN_PROGRAM_ID, data: { parsed: { info: { owner: HIGH_OWNER_1, tokenAmount: { amount: "500000" } } } } }
                : a === HIGH_HOLDER_2
                  ? { owner: TOKEN_PROGRAM_ID, data: { parsed: { info: { owner: HIGH_OWNER_2, tokenAmount: { amount: "400000" } } } } }
                  : null,
            ),
          };
        } else {
          result = await baseRespond(method, params);
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
      } catch (err) {
        res.statusCode = 500;
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: err.message } }));
      }
    });
  });

  webhookServer = createServer((req, res) => { req.resume(); req.on("end", () => res.end("ok")); });
  await new Promise((r) => rpcServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => webhookServer.listen(0, "127.0.0.1", r));
  endpoint = `http://127.0.0.1:${rpcServer.address().port}`;
  hookUrl = `http://127.0.0.1:${webhookServer.address().port}/hook`;
  scratch = await mkdtemp(join(tmpdir(), "lg-e2-"));
});

after(async () => {
  rpcServer.close();
  webhookServer.close();
  await rm(scratch, { recursive: true, force: true });
});

async function cli(args, { cwd = process.cwd(), stdin = null } = {}) {
  const env = { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint, LAUNCHGUARD_RPC_DEVNET: endpoint };
  if (stdin !== null) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(stdin);
    });
  }
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { env, cwd });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

function normalizeTmpSeparators(s) {
  return s.replace(/<TMP>[^"]*/g, (m) => m.replace(/\\\\/g, "/"));
}

function normalizeGolden(s, dir) {
  const escDir = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const normalized = s
    .replace(/"elapsed_ms":\d+/g, '"elapsed_ms":0')
    .replace(/"median_interval_ms":\d+/g, '"median_interval_ms":0')
    .replace(/"\d{4}-\d{2}-\d{2}T[^"]+"/g, '"<ISO>"')
    .replace(/"digest":"[0-9a-f]{64}"/g, '"digest":"<HEX64>"')
    .replace(/"file_digest":"[0-9a-f]{64}"/g, '"file_digest":"<HEX64>"')
    .replace(new RegExp(`127\\.0\\.0\\.1:${rpcServer.address().port}`, "g"), "127.0.0.1:<PORT>")
    .replace(new RegExp(escDir.replace(/\\\\/g, "\\\\\\\\"), "g"), "<TMP>");
  return normalizeTmpSeparators(normalized);
}

function normalizeSellsimVolatile(s) {
  return s
    .replace(/"out_amount":"\d+"/g, '"out_amount":"<OUT>"')
    .replace(/"route_plan":\[[^\]]*\]/g, '"route_plan":["<ROUTE>"]')
    .replace(/Jupiter route \([^)]+\) to SOL/g, "Jupiter route (<ROUTE>) to SOL");
}

test("E2 cases 1-4 & 7-14 + dangling --cluster + doctor extra: strict errors exit 2, name offending token, make ZERO RPC calls", async () => {
  const polTop = join(scratch, "pol-unknown-top.json");
  const polSig = join(scratch, "pol-unknown-sig.json");
  await writeFile(polTop, JSON.stringify({ name: "custom", bogus_top: 123 }));
  await writeFile(polSig, JSON.stringify({ name: "custom", signals: { block_scor: 60 } }));

  const strictCases = [
    { name: "1. gate --preset bogus", args: ["gate", MINT_CLASSIC, "--preset", "bogus"], token: "bogus" },
    { name: "2. gate --preset toString", args: ["gate", MINT_CLASSIC, "--preset", "toString"], token: "toString" },
    { name: "3. policy unknown top-level key", args: ["gate", MINT_CLASSIC, "--policy", polTop], token: "bogus_top" },
    { name: "4. policy unknown signals key", args: ["gate", MINT_CLASSIC, "--policy", polSig], token: "block_scor" },
    { name: "7. cross-command --webhook on gate", args: ["gate", MINT_CLASSIC, "--webhook", "http://x"], token: "--webhook" },
    { name: "8. cross-command --concurrency on sellsim", args: ["sellsim", NORMAL_MINT, "--concurrency", "2"], token: "--concurrency" },
    { name: "9. dangling --policy on gate", args: ["gate", MINT_CLASSIC, "--policy"], token: "--policy" },
    { name: "10. dangling --concurrency on batch", args: ["batch", "--concurrency"], token: "--concurrency" },
    { name: "11. unknown --bogus on gate", args: ["gate", MINT_CLASSIC, "--bogus"], token: "--bogus" },
    { name: "12. extra positional on gate", args: ["gate", MINT_CLASSIC, "extra-pos"], token: "extra-pos" },
    { name: "13. dangling --deep-budget on scan", args: ["scan", MINT_CLASSIC, "--deep", "--deep-budget"], token: "--deep-budget" },
    { name: "14. typo --polciy on gate", args: ["gate", MINT_CLASSIC, "--polciy", "f.json"], token: "--polciy" },
    { name: "dangling --cluster on gate", args: ["gate", MINT_CLASSIC, "--cluster"], token: "--cluster" },
    { name: "extra positional on doctor", args: ["doctor", "extra"], token: "extra" },
    { name: "cross-command --deep on gate", args: ["gate", MINT_CLASSIC, "--deep"], token: "--deep" },
  ];

  for (const c of strictCases) {
    rpcCalls = 0;
    const res = await cli(c.args);
    assert.equal(rpcCalls, 0, `${c.name}: must make 0 RPC calls`);
    assert.equal(res.code, 2, `${c.name}: expected exit 2, got ${res.code} (${res.stdout})`);
    const errObj = JSON.parse(res.stdout);
    assert.equal(errObj.schema_version, "1");
    assert.ok(errObj.error && typeof errObj.error.message === "string", `${c.name}: missing error object`);
    assert.ok(errObj.error.message.includes(c.token), `${c.name}: expected "${c.token}" in "${errObj.error.message}"`);
  }
});

test("E2 case 5 & batch/JSON edge cases: --lenient warns once on unknown policy keys, preserves verdict, batch prints once, bad JSON hard-fails", async () => {
  const polClean = join(scratch, "pol-clean.json");
  const polTop = join(scratch, "pol-lenient-top.json");
  const polSig = join(scratch, "pol-lenient-sig.json");
  const polBadJson = join(scratch, "pol-bad-json.json");
  const mints3 = join(scratch, "mints3.txt");

  await writeFile(polClean, JSON.stringify({ name: "custom", signals: { warn_at_score: 50 } }));
  await writeFile(polTop, JSON.stringify({ name: "custom", signals: { warn_at_score: 50 }, unknown_top: true }));
  await writeFile(polSig, JSON.stringify({ name: "custom", signals: { warn_at_score: 50, block_scor: 90 } }));
  await writeFile(polBadJson, "{bad json");
  await writeFile(mints3, `${MINT_CLASSIC}\n${MINT_CLASSIC}\n${MINT_CLASSIC}\n`);

  const clean = await cli(["gate", MINT_CLASSIC, "--policy", polClean]);
  assert.equal(clean.code, 0);
  const cleanJson = JSON.parse(clean.stdout);

  for (const [file, key] of [[polTop, "unknown_top"], [polSig, "block_scor"]]) {
    const res = await cli(["gate", MINT_CLASSIC, "--policy", file, "--lenient"]);
    assert.equal(res.code, 0, res.stdout);
    assert.match(res.stderr, /WARNING:/);
    assert.ok(res.stderr.includes(key), `stderr must name ${key}: ${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.verdict, cleanJson.verdict);
    assert.equal(out.score, cleanJson.score);
    assert.deepEqual(out.flags, cleanJson.flags);
  }

  // Batch prints policy warning ONCE per batch run (3 mints -> 1 warning line)
  const batchRes = await cli(["batch", mints3, "--policy", polSig, "--lenient"]);
  assert.equal(batchRes.code, 0, batchRes.stdout);
  const warnLines = batchRes.stderr.split(/\r?\n/).filter((l) => l.startsWith("WARNING:"));
  assert.equal(warnLines.length, 1, `expected 1 warning line for batch, got ${batchRes.stderr}`);
  assert.ok(warnLines[0].includes("block_scor"));

  // Unparseable policy JSON still fails exit 2 even with --lenient
  rpcCalls = 0;
  const badJsonRes = await cli(["gate", MINT_CLASSIC, "--policy", polBadJson, "--lenient"]);
  assert.equal(rpcCalls, 0);
  assert.equal(badJsonRes.code, 2);
  assert.ok(JSON.parse(badJsonRes.stdout).error);
});

test("E2 Decision 2: {name:'strict'} (no preset key) -> strict verdict & zero warnings; {preset:'balanced',name:'strict'} -> 1 collision warning & balanced verdict", async () => {
  const polNameStrict = join(scratch, "name-strict.json");
  const polCollision = join(scratch, "collision.json");
  await writeFile(polNameStrict, JSON.stringify({ name: "strict" }));
  await writeFile(polCollision, JSON.stringify({ preset: "balanced", name: "strict" }));

  // {"name":"strict"} selects strict preset -> blocks score=60 HIGH RISK (exit 1), NO warning in strict or lenient
  for (const extra of [[], ["--lenient"]]) {
    const r = await cli(["gate", HIGH_SCORE_MINT, "--policy", polNameStrict, ...extra]);
    assert.equal(r.code, 1, `{"name":"strict"} must BLOCK HIGH score 60 (exit 1), got ${r.code}: ${r.stdout}`);
    assert.equal(r.stderr.trim(), "", `expected empty stderr, got: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.verdict.decision, "block");
    assert.equal(out.policy.name, "strict");
  }

  // {"preset":"balanced","name":"strict"} -> balanced preset (WARNs exit 0 on score=60) + 1 warning in strict & lenient
  for (const extra of [[], ["--lenient"]]) {
    const r = await cli(["gate", HIGH_SCORE_MINT, "--policy", polCollision, ...extra]);
    assert.equal(r.code, 0, `collision with balanced preset must WARN (exit 0), got ${r.code}: ${r.stdout}`);
    const lines = r.stderr.split(/\r?\n/).filter(Boolean);
    assert.equal(lines.length, 1, `expected 1 warning line, got: ${r.stderr}`);
    assert.equal(
      lines[0],
      'WARNING: policy name "strict" matches a preset name but the effective preset is "balanced"; the name is a label only',
    );
    assert.equal(JSON.parse(r.stdout).verdict.decision, "warn");
  }
});

test("E2 case 15: --lenient converts strict CLI validation failures into stderr WARNINGs and continues cleanly (+ --human)", async () => {
  const mintsFile = join(scratch, "lenient-mints.txt");
  await writeFile(mintsFile, `${MINT_CLASSIC}\n`);

  const lenientCases = [
    { name: "7. gate --webhook", args: ["gate", MINT_CLASSIC, "--webhook", "http://x", "--lenient"], token: "--webhook", expectedExit: 0 },
    { name: "8. sellsim --concurrency", args: ["sellsim", NORMAL_MINT, "--concurrency", "2", "--lenient"], token: "--concurrency", expectedExit: 0 },
    { name: "9. gate dangling --policy", args: ["gate", MINT_CLASSIC, "--lenient", "--policy"], token: "--policy", expectedExit: 0 },
    { name: "10. batch dangling --concurrency", args: ["batch", mintsFile, "--lenient", "--concurrency"], token: "--concurrency", expectedExit: 0 },
    { name: "10b. batch stdin dangling --concurrency", args: ["batch", "--lenient", "--concurrency"], stdin: `${MINT_CLASSIC}\n`, token: "--concurrency", expectedExit: 0 },
    { name: "11. gate --bogus", args: ["gate", MINT_CLASSIC, "--bogus", "--lenient"], token: "--bogus", expectedExit: 0 },
    { name: "12. gate extra positional", args: ["gate", MINT_CLASSIC, "extra-pos", "--lenient"], token: "extra-pos", expectedExit: 0 },
    { name: "13. scan dangling --deep-budget", args: ["scan", MINT_CLASSIC, "--lenient", "--deep", "--deep-budget"], token: "--deep-budget", expectedExit: 0 },
    { name: "gate dangling --cluster", args: ["gate", MINT_CLASSIC, "--lenient", "--cluster"], token: "--cluster", expectedExit: 0 },
    { name: "doctor extra positional", args: ["doctor", "extra", "--lenient"], token: "extra", expectedExit: 2 },
  ];

  for (const c of lenientCases) {
    const res = await cli(c.args, { stdin: c.stdin ?? null });
    assert.equal(res.code, c.expectedExit, `${c.name}: unexpected exit ${res.code} (${res.stdout})`);
    const warnings = res.stderr.split(/\r?\n/).filter((l) => l.startsWith("WARNING:"));
    assert.ok(warnings.length >= 1, `${c.name}: expected WARNING on stderr, got "${res.stderr}"`);
    assert.ok(warnings.some((w) => w.includes(c.token)), `${c.name}: warning must name "${c.token}": ${res.stderr}`);
    // stdout remains valid JSON / NDJSON
    for (const line of res.stdout.trim().split(/\r?\n/)) JSON.parse(line);
  }

  // --human + --lenient: WARNING appears on stderr; full human report (not JSON) appears on stdout
  const humanRes = await cli(["gate", MINT_CLASSIC, "--bogus", "--lenient", "--human"]);
  assert.equal(humanRes.code, 0);
  assert.throws(() => JSON.parse(humanRes.stdout));
  assert.match(humanRes.stderr, /WARNING:.*--bogus/);
  assert.match(humanRes.stdout, /^ALLOW —/);
});

test("E2 Decision 1 regressions: watch policy/preset/blacklist, scan --bundle without --deep, timeline without --state, gate --cluster", async () => {
  const dir = await mkdtemp(join(scratch, "d1-"));
  const mintsFile = join(dir, "mints.txt");
  const polFile = join(dir, "pol.json");
  const blFile = join(dir, "bl.txt");
  const stateFile = join(dir, "wstate.json");
  const bundleFile = join(dir, "scan.json");
  await writeFile(mintsFile, `${MINT_CLASSIC}\n`);
  await writeFile(polFile, JSON.stringify({ name: "custom" }));
  await writeFile(blFile, `${MINT_2022}\n`);

  const w1 = await cli(["watch", mintsFile, "--state", stateFile, "--policy", polFile, "--blacklist", blFile]);
  assert.equal(w1.code, 0, w1.stdout);
  assert.equal(w1.stderr, "");

  const w2 = await cli(["watch", mintsFile, "--preset", "degen"], { cwd: dir });
  assert.equal(w2.code, 0, w2.stdout);

  const s = await cli(["scan", MINT_CLASSIC, "--bundle", bundleFile]);
  assert.equal(s.code, 0, s.stdout);
  assert.equal(JSON.parse(s.stdout).bundle.path, bundleFile);

  const tl = await cli(["timeline", MINT_CLASSIC], { cwd: dir });
  assert.equal(tl.code, 0, tl.stdout);
  assert.equal(JSON.parse(tl.stdout).timeline.report_count, 1);

  const gCluster = await cli(["gate", MINT_CLASSIC, "--cluster", "devnet"]);
  assert.equal(gCluster.code, 0, gCluster.stdout);
  assert.equal(JSON.parse(gCluster.stdout).cluster, "devnet");
});

test("E2 case 16: Golden valid-input matrix matches pre-E2 (97c00b3) stdout byte-for-byte", async () => {
  const gDir = await mkdtemp(join(scratch, "gold-"));
  const blFile = join(gDir, "bl.txt");
  const polFile = join(gDir, "pol.json");
  const sellFile = join(gDir, "sell.json");
  const bundleFile = join(gDir, "bundle.json");
  const bundleDeepFile = join(gDir, "bundle-deep.json");
  const mintsFile = join(gDir, "mints.txt");
  const stateFile = join(gDir, "state.json");
  const htmlFile = join(gDir, "tl.html");
  await writeFile(blFile, `${MINT_2022}\n`);
  await writeFile(polFile, JSON.stringify({ preset: "balanced", name: "custom" }));
  await writeFile(sellFile, JSON.stringify({ sell_simulation: { verdict: "succeeded", sell_block: false } }));
  await writeFile(mintsFile, `${MINT_CLASSIC}\n`);

  const shapes = [
    ["gate_basic", ["gate", MINT_CLASSIC]],
    ["gate_preset_bl", ["gate", MINT_CLASSIC, "--preset", "degen", "--blacklist", blFile]],
    ["gate_policy_sell", ["gate", MINT_CLASSIC, "--policy", polFile, "--sell-gate", sellFile]],
    ["gate_cluster", ["gate", MINT_CLASSIC, "--cluster", "devnet"]],
    ["gate_full", ["gate", MINT_CLASSIC, "--full"]],
    ["sellsim_basic", ["sellsim", NORMAL_MINT]],
    ["sellsim_opts", ["sellsim", NORMAL_MINT, "--amount", "1000", "--dust"]],
    ["scan_bundle", ["scan", MINT_CLASSIC, "--bundle", bundleFile]],
    ["scan_deep", ["scan", MINT_CLASSIC, "--deep", "--deep-budget", "5"]],
    ["scan_deep_bundle", ["scan", MINT_CLASSIC, "--deep", "--bundle", bundleDeepFile]],
    ["verify_bundle", ["verify-bundle", bundleFile]],
    ["batch_default", ["batch", mintsFile]],
    ["batch_opts", ["batch", mintsFile, "--concurrency", "2", "--cache-ttl", "0", "--policy", polFile, "--blacklist", blFile]],
    ["batch_preset", ["batch", mintsFile, "--preset", "strict"]],
    ["watch_run", ["watch", mintsFile, "--state", stateFile, "--policy", polFile, "--blacklist", blFile]],
    ["watch_preset", ["watch", mintsFile, "--state", stateFile, "--preset", "degen"]],
    ["watch_test_alert", ["watch", "--test-alert", "--webhook", hookUrl, "--discord", hookUrl]],
    ["timeline_out", ["timeline", MINT_CLASSIC, "--state", stateFile, "--out", htmlFile]],
    ["doctor", ["doctor"]],
  ];

  for (const [k, a] of shapes) {
    const r = await cli(a);
    assert.equal(r.code, GOLDENS[k].code, `${k}: exit code mismatch`);
    let actual = normalizeGolden(r.stdout, gDir);
    let expected = normalizeTmpSeparators(GOLDENS[k].stdout);
    if (k.startsWith("sellsim_")) {
      actual = normalizeSellsimVolatile(actual);
      expected = normalizeSellsimVolatile(expected);
    } else if (k === "timeline_out") {
      expected = expected.replace(/"median_interval_ms":\d+/g, '"median_interval_ms":0');
    }
    assert.equal(actual, expected, `${k}: golden stdout mismatch`);
  }

  for (const [k, a] of [["batch_stdin", ["batch", "-"]], ["batch_omit", ["batch"]]]) {
    const r = await cli(a, { stdin: `${MINT_CLASSIC}\n` });
    assert.equal(r.code, GOLDENS[k].code, `${k}: exit code`);
    assert.equal(normalizeGolden(r.stdout, gDir), normalizeTmpSeparators(GOLDENS[k].stdout), `${k}: stdout`);
  }

  await cli(["watch", mintsFile], { cwd: gDir });
  const tlDef = await cli(["timeline", MINT_CLASSIC], { cwd: gDir });
  assert.equal(tlDef.code, GOLDENS.timeline_default_state.code);
  assert.equal(normalizeGolden(tlDef.stdout, gDir), normalizeTmpSeparators(GOLDENS.timeline_default_state.stdout));
});
