// Step 2 phase 1 — batched-round fetch layer tests (offline, stubbed
// transport). Targets from LAUNCHGUARD_PRO_PREP.md §10.5 step 2:
// gate facts in 1 round, standard deep scan in <= 2 rounds, and the
// redundant supply call deleted from this layer entirely.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  fetchGateFacts,
  fetchDeepFacts,
  fetchImmutableFacts,
  MintNotFoundError,
} from "../src/lib/chain/batchfetch.js";
import { createFactCache, FACT_CLASS } from "../src/lib/chain/factcache.js";
import { scoreMint } from "../src/lib/risk.js";
import {
  makeResponder,
  createStubTransport,
  MINT_CLASSIC,
  MINT_2022,
} from "./step2-stub.js";

const here = dirname(fileURLToPath(import.meta.url));

function roundRecorder() {
  const rounds = [];
  return { rounds, onRound: (idx, methods) => rounds.push({ idx, methods }) };
}

test("gate facts are fetched in 2 rounds (round 1 wave + custody Batch A)", async () => {
  const transport = createStubTransport(makeResponder());
  const { rounds, onRound } = roundRecorder();
  const facts = await fetchGateFacts(MINT_CLASSIC, { transport, onRound });

  assert.equal(rounds.length, 2, `expected 2 rounds, got ${JSON.stringify(rounds)}`);
  assert.equal(transport.waveCount, 2, "stub transport must also observe 2 waves");
  const methods = rounds[0].methods;
  assert.equal(methods.filter((m) => m === "getMultipleAccounts").length, 2);
  assert.equal(methods.filter((m) => m === "getProgramAccounts").length, 10);
  assert.ok(methods.includes("getTokenLargestAccounts"));
  assert.ok(methods.includes("getEpochInfo"));

  // The facts the gate tier needs (everything scoreMint consumes):
  assert.equal(facts.mintAuthorityActive, false);
  assert.equal(facts.freezeAuthorityActive, false);
  assert.equal(facts.topHolderPct, 40);
  assert.equal(facts.top10HolderPct, 80);
  assert.equal(facts.top20HolderPct, 80);
  assert.equal(facts.holderCount, 3);
  assert.equal(facts.holderCountIsFloor, false);
  assert.equal(facts.supplyUi, 1); // from the parsed mint account, not a supply call
  assert.equal(facts.slot, 777);
  assert.equal(facts.liquidity.status, "detected");
  assert.equal(facts.liquidity.poolCount, 1);
  assert.equal(facts.liquidity.venues.raydiumAmmV4, 1);
  assert.equal(facts.liquidity.venues.meteoraDlmm, 0);

  const verdict = scoreMint(facts); // frozen scorer consumes it unchanged
  assert.equal(typeof verdict.score, "number");
  assert.equal(verdict.gate, null);
});

test("gate facts for a fee-carrying Token-2022 mint also take 2 rounds (speculative epoch + custody Batch A)", async () => {
  const transport = createStubTransport(makeResponder());
  const { rounds, onRound } = roundRecorder();
  const facts = await fetchGateFacts(MINT_2022, { transport, onRound });

  assert.equal(rounds.length, 2);
  assert.equal(facts.mintAuthorityActive, true);
  assert.equal(facts.supplyUi, 5000);
  assert.equal(facts.extensions.hasTransferFee, true);
  // Epoch 500 < newer-fee epoch 600: older fee (100 bps) is effective,
  // the 250 bps fee is the scheduled one.
  assert.equal(facts.extensions.effectiveFeeBasisPoints, 100);
  assert.equal(facts.extensions.scheduledFeeBasisPoints, 250);
  assert.equal(facts.extensions.scheduledFeeEpoch, "600"); // frozen extractor passes the raw epoch value through
  assert.equal(facts.liquidity.status, "not-detected");
  assert.equal(scoreMint(facts).gate, "BLOCK"); // mint authority gate fires
});

test("standard deep scan completes in <= 2 rounds and resolves holder owners in round 2", async () => {
  const transport = createStubTransport(makeResponder());
  const { rounds, onRound } = roundRecorder();
  const facts = await fetchDeepFacts(MINT_CLASSIC, { transport, onRound });

  assert.ok(rounds.length <= 2, `deep scan took ${rounds.length} rounds`);
  assert.equal(rounds.length, 2);
  assert.deepEqual(rounds[1].methods, ["getMultipleAccounts"]);
  assert.equal(transport.waveCount, 2);
  assert.equal(facts.holderAccounts.length, 3);
  assert.equal(facts.holderAccounts[0].amount, "400000");
  assert.equal(
    facts.holderAccounts[0].owner,
    "Owner11111111111111111111111111111111111111",
  );
  // Gate facts are unchanged by the deep round.
  assert.equal(facts.topHolderPct, 40);
});

test("deep scan with a failed largest-accounts call degrades like the frozen layer, in 2 rounds (curve PDA Batch A)", async () => {
  const respond = makeResponder({
    getTokenLargestAccounts: () => {
      throw new Error("Too many accounts requested");
    },
  });
  const transport = createStubTransport(respond);
  const { rounds, onRound } = roundRecorder();
  const facts = await fetchDeepFacts(MINT_CLASSIC, { transport, onRound });

  assert.equal(facts.largestAccountsUnavailable, true);
  assert.equal(facts.topHolderPct, null);
  assert.equal(facts.holderCount, null);
  assert.equal(facts.holderAccounts, null);
  assert.equal(rounds.length, 2); // Batch A still reads [curvePda]
});

test("ZERO supply-method calls anywhere in the batched layer", async () => {
  const transport = createStubTransport(makeResponder());
  await fetchGateFacts(MINT_CLASSIC, { transport });
  await fetchDeepFacts(MINT_2022, { transport });
  await fetchImmutableFacts(MINT_2022, { transport });
  assert.ok(
    !transport.methods().includes("getTokenSupply"),
    `recorded calls must never include the deleted supply method: ${transport.methods()}`,
  );

  // Source grep over the layer's own modules (this test file itself
  // names the method, so it is excluded — the grep covers src/lib).
  for (const file of ["batchfetch.js", "factcache.js"]) {
    const source = readFileSync(join(here, "..", "src", "lib", "chain", file), "utf8");
    assert.ok(!source.includes("getTokenSupply"), `${file} must not reference the deleted supply method`);
  }
});

test("missing mint throws MintNotFoundError", async () => {
  const transport = createStubTransport(makeResponder());
  await assert.rejects(
    fetchGateFacts("NoSuchMint111111111111111111111111111111111", { transport }),
    MintNotFoundError,
  );
});

test("fact-class cache integration: immutable bundle stored, volatile never retained", async () => {
  const cache = createFactCache();
  const transport = createStubTransport(makeResponder());
  await fetchGateFacts(MINT_2022, { transport, cache });

  assert.equal(cache.get(MINT_2022, FACT_CLASS.IMMUTABLE, "programId"), "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
  assert.equal(cache.get(MINT_2022, FACT_CLASS.IMMUTABLE, "decimals"), 2);
  assert.equal(cache.get(MINT_2022, FACT_CLASS.IMMUTABLE, "extensions")?.hasTransferFee, true);
  assert.equal(cache.get(MINT_2022, FACT_CLASS.VOLATILE, "supply"), undefined);
  assert.equal(cache.get(MINT_2022, FACT_CLASS.VOLATILE, "liquidity"), undefined);

  // Second immutable read is served from cache with zero new calls.
  const callsBefore = transport.calls.length;
  const { bundle, fromCache } = await fetchImmutableFacts(MINT_2022, { transport, cache });
  assert.equal(fromCache, true);
  assert.equal(transport.calls.length, callsBefore);
  assert.equal(bundle.decimals, 2);
  assert.equal(bundle.extensions.hasTransferFee, true);
});

test("fetchImmutableFacts without a cache hit fetches in 1 round and stores", async () => {
  const cache = createFactCache();
  const transport = createStubTransport(makeResponder());
  const { rounds, onRound } = roundRecorder();
  const { bundle, fromCache } = await fetchImmutableFacts(MINT_CLASSIC, { transport, cache, onRound });
  assert.equal(fromCache, false);
  assert.equal(rounds.length, 1);
  assert.equal(bundle.programId, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  assert.equal(bundle.decimals, 6);
  assert.equal(bundle.extensions.hasTransferFee, false); // classic mint: all-false extension facts
});
