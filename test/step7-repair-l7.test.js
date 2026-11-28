// Step 7 repair L7-1 — regression tests for the generic-SPL creation
// facts fabrication confirmed by Lane 7 (validation/deep-verify-full/
// lane7-deep-signals.md, defect L7-1). Append-only: no pre-existing
// test file is touched by this repair.
//
// Defect: fetchMintCreationFacts walks a mint's signatures with a cap
// (default 10 pages / 10,000 signatures). When the walk hit the cap
// before reaching the mint's true first transaction, it still
// reported the OLDEST WALKED transaction as the creation
// (status "found", creationSlot/creationTime/feePayer), with no scope
// label on the creation object — unlike the V7-3-repaired funder
// path, which scopes a truncated walk's value as
// "earliest-within-walked-coverage" on the fact row itself.
//
// Fix semantics pinned here (mirroring the V7-3 vocabulary):
//  - walk truncated by the cap -> status "truncated", every creation
//    field null, creationScope "earliest-within-walked-coverage",
//    and the walked boundary carried ONLY in
//    earliestWithinWalkedCoverage { signature, slot, blockTime, time }
//    — never under creation* field names, and nothing (mint
//    authority, fee payer) is parsed out of the boundary transaction.
//  - walk reaches the true first signature (history exhausted: a
//    short or empty page ends pagination) -> status "found" with the
//    exact creation slot/time/authority/fee payer, exactly as before.
//  - boundary: a history whose length is EXACTLY the cap is NOT
//    provably exhausted — pagination only proves exhaustion on a
//    short/empty page; a full final page at the cap is
//    indistinguishable from more history existing — so it is
//    "truncated", not "found".
import { test } from "node:test";
import assert from "node:assert/strict";

import { fetchMintCreationFacts, fetchCreatorFacts } from "../src/lib/checks/deep.js";
import { base58Encode } from "../src/lib/memo.js";

const pk = (byte) => base58Encode(Buffer.alloc(32, byte));
const MINT = pk(0x77);
const AUTHORITY = pk(0xa1);
const PAYER = pk(0xb2);

function transport(handler) {
  return {
    calls: [],
    async call(method, params) {
      this.calls.push(method);
      return handler(method, params);
    },
  };
}

function creationTx({ slot, authority = AUTHORITY, payer = PAYER }) {
  return {
    slot,
    blockTime: 1700000000 + slot,
    transaction: {
      message: {
        accountKeys: [{ pubkey: payer }],
        instructions: [
          { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", program: "spl-token", parsed: { type: "initializeMint", info: { mintAuthority: authority, decimals: 6 } } },
        ],
      },
    },
    meta: { innerInstructions: [] },
  };
}

// A stub whose every signature page is FULL (1000 entries), so any
// page cap truncates. The oldest walked signature is `walked-oldest`;
// its transaction deliberately carries an initializeMint instruction
// and a fee payer — neither may be reported as a creation fact,
// because that transaction is not the mint's creation transaction.
function cappedTransport() {
  const page = Array.from({ length: 1000 }, (_, i) => ({
    signature: i === 999 ? "walked-oldest" : `w${i}`, slot: 900 - i, err: null, blockTime: 1700000900 - i,
  }));
  return transport(async (method, params) => {
    if (method === "getAccountInfo") return { value: null };
    if (method === "getSignaturesForAddress") return page;
    if (method === "getTransaction") return creationTx({ slot: 424242 });
    throw new Error(`unexpected ${method}`);
  });
}

test("L7-1: a signature-capped walk reports NO creation — status truncated, creation fields null, boundary scoped", async () => {
  const t = cappedTransport();
  const creation = await fetchMintCreationFacts(t, MINT, { maxSigPages: 2, paceMs: 0 });
  assert.equal(creation.status, "truncated");
  assert.notEqual(creation.status, "found");
  assert.equal(creation.creationSlot, null);
  assert.equal(creation.creationTime, null);
  assert.equal(creation.initialMintAuthority, null);
  assert.equal(creation.feePayer, null);
  assert.equal(creation.signature, null);
  assert.equal(creation.creationScope, "earliest-within-walked-coverage");
  assert.equal(creation.coverage.signaturesTruncated, true);
  assert.equal(creation.coverage.truncated, true);
  // The walked boundary is present, labelled as what it is, and only there.
  assert.equal(creation.earliestWithinWalkedCoverage.signature, "walked-oldest");
  assert.equal(creation.earliestWithinWalkedCoverage.slot, -99);
  assert.match(creation.reason, /creation/i);
  assert.match(creation.reason, /not.*creation transaction|was not reached/);
});

test("L7-1: fetchCreatorFacts inherits the honest creation state (no fabricated creation in the signal evidence)", async () => {
  const t = cappedTransport();
  const facts = await fetchCreatorFacts({ transport: t, mint: MINT, maxSigPages: 2, paceMs: 0 });
  assert.equal(facts.applicable, false);
  assert.equal(facts.creation.status, "truncated");
  assert.equal(facts.creation.creationSlot, null);
  assert.equal(facts.signalCandidate.evidence.creation.status, "truncated");
  assert.equal(facts.signalCandidate.evidence.creation.creationSlot, null);
  assert.equal(facts.coverage.signaturesTruncated, true);
});

test("L7-1: an exhausted walk still reports found with the exact creation facts (unchanged)", async () => {
  const t = transport(async (method, params) => {
    if (method === "getAccountInfo") return { value: null };
    if (method === "getSignaturesForAddress") {
      return [
        { signature: "later", slot: 60, err: null },
        { signature: "true-oldest", slot: 50, err: null },
      ];
    }
    if (method === "getTransaction") return creationTx({ slot: 50 });
    throw new Error(`unexpected ${method}`);
  });
  const creation = await fetchMintCreationFacts(t, MINT, { paceMs: 0 });
  assert.equal(creation.status, "found");
  assert.equal(creation.creationSlot, 50);
  assert.equal(creation.creationTime, new Date(1700000050 * 1000).toISOString());
  assert.equal(creation.initialMintAuthority, AUTHORITY);
  assert.equal(creation.feePayer, PAYER);
  assert.equal(creation.signature, "true-oldest");
  assert.equal(creation.coverage.signaturesTruncated, false);
});

test("L7-1: a full page followed by a short page proves exhaustion — found with the true oldest (unchanged)", async () => {
  const full = Array.from({ length: 1000 }, (_, i) => ({ signature: `f${i}`, slot: 2000 - i, err: null }));
  const tail = [
    { signature: "t2", slot: 3, err: null },
    { signature: "t1", slot: 2, err: null },
    { signature: "true-oldest", slot: 1, err: null },
  ];
  const t = transport(async (method, params) => {
    if (method === "getAccountInfo") return { value: null };
    if (method === "getSignaturesForAddress") return params[1]?.before ? tail : full;
    if (method === "getTransaction") return creationTx({ slot: 1 });
    throw new Error(`unexpected ${method}`);
  });
  const creation = await fetchMintCreationFacts(t, MINT, { maxSigPages: 5, paceMs: 0 });
  assert.equal(creation.status, "found");
  assert.equal(creation.creationSlot, 1);
  assert.equal(creation.signature, "true-oldest");
  assert.equal(creation.coverage.signaturesTruncated, false);
});

test("L7-1 boundary: history length exactly at the cap is NOT provably the creation — truncated, not found", async () => {
  // Exactly maxSigPages*1000 signatures exist. Pagination ends on a
  // FULL page at the cap: nothing in the walk proves no older
  // signature exists (only a short/empty page would prove that), so
  // the oldest walked signature cannot be claimed as the creation.
  const pageA = Array.from({ length: 1000 }, (_, i) => ({ signature: `a${i}`, slot: 3000 - i, err: null }));
  const pageB = Array.from({ length: 1000 }, (_, i) => ({
    signature: i === 999 ? "cap-boundary" : `b${i}`, slot: 2000 - i, err: null, blockTime: 1700001001,
  }));
  const t = transport(async (method, params) => {
    if (method === "getAccountInfo") return { value: null };
    if (method === "getSignaturesForAddress") return params[1]?.before ? pageB : pageA;
    if (method === "getTransaction") return creationTx({ slot: 1001 });
    throw new Error(`unexpected ${method}`);
  });
  const creation = await fetchMintCreationFacts(t, MINT, { maxSigPages: 2, paceMs: 0 });
  assert.equal(creation.coverage.signaturesScanned, 2000);
  assert.equal(creation.status, "truncated");
  assert.equal(creation.creationSlot, null);
  assert.equal(creation.creationScope, "earliest-within-walked-coverage");
  assert.equal(creation.earliestWithinWalkedCoverage.signature, "cap-boundary");
  assert.equal(creation.earliestWithinWalkedCoverage.slot, 1001);
});

test("L7-1: BONK-shaped fixture (Lane 7 live capture) — the walked boundary is not reported as BONK's creation", async () => {
  // Fixture values are Lane 7's live capture (evidence/lane7/
  // u4-bonk-generic-product.json + u4-bonk-older-sigs.log): the
  // product claimed creationSlot 474702936 / signature ck3wz4gk…jusC /
  // fee payer 2voZi2kSEeHNBYdrEAH7go5ft5Knd9b1eS45GaW9Y15N, while older
  // signatures (slots 474702934, 474702883, …) exist immediately
  // beyond it. Modelled offline: full pages whose oldest walked
  // signature is that captured boundary signature.
  const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
  const BOUNDARY_SIG = "ck3wz4gkAxRaHR7kqbu9jyjdpuUrisWbFRfn5UUDKEyJ2B9PD4sgAdbstahYrz9NKBrgaua7eBJLYP1gMRvjusC";
  const page = Array.from({ length: 1000 }, (_, i) => ({
    signature: i === 999 ? BOUNDARY_SIG : `bonk-w${i}`,
    slot: 474702936 + (999 - i), err: null, blockTime: 1764371710,
  }));
  const t = transport(async (method, params) => {
    if (method === "getAccountInfo") return { value: null };
    if (method === "getSignaturesForAddress") return page;
    if (method === "getTransaction") {
      return {
        slot: 474702936, blockTime: 1764371710,
        transaction: { message: { accountKeys: [{ pubkey: "2voZi2kSEeHNBYdrEAH7go5ft5Knd9b1eS45GaW9Y15N" }], instructions: [] } },
        meta: { innerInstructions: [] },
      };
    }
    throw new Error(`unexpected ${method}`);
  });
  const facts = await fetchCreatorFacts({ transport: t, mint: BONK, paceMs: 0 });
  assert.equal(facts.creation.status, "truncated");
  assert.equal(facts.creation.creationSlot, null);
  assert.equal(facts.creation.creationTime, null);
  assert.equal(facts.creation.feePayer, null);
  assert.equal(facts.creation.creationScope, "earliest-within-walked-coverage");
  assert.equal(facts.creation.earliestWithinWalkedCoverage.signature, BOUNDARY_SIG);
  assert.equal(facts.creation.earliestWithinWalkedCoverage.slot, 474702936);
  assert.equal(facts.creation.coverage.signaturesScanned, 10000);
  assert.equal(facts.creation.coverage.signaturesTruncated, true);
});
