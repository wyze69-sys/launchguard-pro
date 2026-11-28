// Step 2 phase 1 — shape parity: the batched layer and the FROZEN
// fetchMintFacts, run against the same stubbed RPC responses, must
// produce facts that match on every field scoreMint / report consume,
// and the frozen scorer + confidence assessment must agree on both.

import { test } from "node:test";
import assert from "node:assert/strict";

import { fetchGateFacts } from "../src/lib/chain/batchfetch.js";
import { fetchMintFacts } from "../src/lib/solana.js";
import { scoreMint } from "../src/lib/risk.js";
import { assessConfidence } from "../src/lib/report.js";
import {
  makeResponder,
  createStubTransport,
  MINT_CLASSIC,
  MINT_2022,
} from "./step2-stub.js";

// Fields scoreMint and report.js (assessConfidence / buildReport)
// consume from the facts object.
const CONSUMED_FIELDS = [
  "mintAuthorityActive",
  "freezeAuthorityActive",
  "topHolderPct",
  "top10HolderPct",
  "top20HolderPct",
  "slot",
  "holderCount",
  "holderCountIsFloor",
  "supplyUi",
  "programId",
  "extensions",
  "liquidity",
];

// Point the frozen layer at a local endpoint (allowed by config.js)
// and stub global fetch with the same responder the batched layer's
// stub transport uses.
function installFrozenFetchStub(respond) {
  const previousConfig = globalThis.LAUNCHGUARD_CONFIG;
  const previousFetch = globalThis.fetch;
  globalThis.LAUNCHGUARD_CONFIG = {
    rpcEndpoints: { "mainnet-beta": "http://127.0.0.1:18777" },
  };
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const result = await respond(body.method, body.params);
    return {
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: "2.0", id: body.id, result }),
    };
  };
  return () => {
    globalThis.LAUNCHGUARD_CONFIG = previousConfig;
    globalThis.fetch = previousFetch;
  };
}

async function parityCheck(mint) {
  const respond = makeResponder();
  let rpcTarget = "frozen";
  const restore = installFrozenFetchStub(async (method, params) => {
    if (rpcTarget !== "frozen") {
      throw new Error(`batched layer leaked RPC ${method} onto global fetch`);
    }
    return respond(method, params);
  });
  let frozenFacts;
  let batchedFacts;
  let deepFacts;
  try {
    frozenFacts = await fetchMintFacts(mint, "mainnet-beta");
    rpcTarget = "batched";
    const transportGate = createStubTransport(makeResponder());
    batchedFacts = await fetchGateFacts(mint, { transport: transportGate });
  } finally {
    restore();
  }

  for (const field of CONSUMED_FIELDS) {
    assert.deepEqual(
      batchedFacts[field],
      frozenFacts[field],
      `field ${field} differs: batched=${JSON.stringify(batchedFacts[field])} frozen=${JSON.stringify(frozenFacts[field])}`,
    );
  }
  // Optional marker fields must agree too (present-and-true vs absent).
  for (const marker of ["supplySourcesDisagree", "holderSetExceedsSupply", "largestAccountsUnavailable"]) {
    assert.equal(
      Boolean(batchedFacts[marker]),
      Boolean(frozenFacts[marker]),
      `marker ${marker} differs`,
    );
  }
  assert.deepEqual(scoreMint(batchedFacts), scoreMint(frozenFacts));
  assert.deepEqual(assessConfidence(batchedFacts), assessConfidence(frozenFacts));
  return { frozenFacts, batchedFacts };
}

test("parity: classic Token-program mint", async () => {
  const { batchedFacts } = await parityCheck(MINT_CLASSIC);
  assert.equal(batchedFacts.supplyUi, 1);
  assert.equal(batchedFacts.liquidity.status, "detected");
});

test("parity: Token-2022 mint with a transfer-fee schedule (epoch-selected fee)", async () => {
  const { batchedFacts, frozenFacts } = await parityCheck(MINT_2022);
  assert.equal(batchedFacts.extensions.effectiveFeeBasisPoints, 100);
  assert.deepEqual(batchedFacts.extensions, frozenFacts.extensions);
});
