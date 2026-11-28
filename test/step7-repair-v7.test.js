// Step 7 repair V7 — regression tests for the four defects confirmed
// by the independent verifier (validation/verification-step7.md).
// Append-only: no pre-existing test file is touched by this repair.
//
// Fixture provenance (real-shaped, from live mainnet captures taken
// 2026-11-28 through the Helius proxy, stored in
// ~/workspace/tmp-steps789/repair-v7/):
//  - V7-1/V7-2: mint AVboajW6QmcUJEYYenqVVNA648v7VeCdVqpKjz1Upump,
//    created slot 474752702 by creator
//    EojLkJadiHcxZu21gz1h1mdbCpKypd3EfBGXMUUxAQNX; its creation
//    instruction carries the per-transaction discriminator
//    71d427cc0aa1bdf1 (NOT in any allowlist); creation-tx post
//    balances: Mayhem agent vault
//    BwWK17cbHxwWBKZkUYvzxLcNQ1YVyaFezduWbtm2de6s = 1,000,000,000,000,000
//    (100% of curve supply, issuance), creator = 3,470,075,086,473
//    (0.34%, a real buy), curve inventory = 996,529,924,913,527.
//  - V7-1 deployer EZtmBzGp2kExCjY3Br17VnszMP3Qg9YK4DQqT7pcdaFF and
//    its real launches Bar929h8…pump / Cu6cqjQ1…pump / HrhHgRwp…pump
//    are the builder's live-verified set (step7-deep-signals.md).
//  - V7-4: PumpSwap pool layout/offets are Step 1's live-verified
//    layout (layouts.js pumpswap: 301-byte account, pool
//    7dG2BLDuv1hmh6KzQaweaTf49pfVF9hXw2iGSKWCW5N6 held 77.09% of
//    78MDshncZv7dAc5kx4Sr4QjTZYrykTM57G6jBkyKpump on mainnet).
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  findEarliestFunder,
  buildSharedFundingReport,
  fetchCreatorFacts,
  fetchFirstSlotConcentration,
} from "../src/lib/checks/deep.js";
import { deriveBondingCurveAddress, PUMP_CURVE_DISCRIMINATOR, PUMP_PROGRAM_ID } from "../src/lib/chain/layouts.js";
import { base58Encode, base58Decode } from "../src/lib/memo.js";

const SYSTEM = "11111111111111111111111111111111";
const PUMPSWAP = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
const WSOL = "So11111111111111111111111111111111111111112";
const pk = (byte) => base58Encode(Buffer.alloc(32, byte));

function transport(handler) {
  return {
    calls: [],
    async call(method, params) {
      this.calls.push(method);
      return handler(method, params);
    },
  };
}

function curveBase64({ creator, complete = false, supply = 1000000000000000n }) {
  const buf = Buffer.alloc(166, 0);
  Buffer.from(PUMP_CURVE_DISCRIMINATOR, "hex").copy(buf, 0);
  buf.writeBigUInt64LE(supply, 40);
  buf[48] = complete ? 1 : 0;
  Buffer.from(base58Decode(creator)).copy(buf, 49);
  return buf.toString("base64");
}

function pumpIx(mint, discHex) {
  const data = Buffer.concat([Buffer.from(discHex, "hex"), Buffer.alloc(10)]).toString("base64");
  return { programId: PUMP_PROGRAM_ID, accounts: [mint, pk(0x01)], data };
}

function txWithIxs(ixs, { slot = 100, feePayer = pk(0x09), postTokenBalances = [] } = {}) {
  return {
    slot,
    blockTime: 1700000000 + slot,
    transaction: { message: { accountKeys: [{ pubkey: feePayer }], instructions: ixs } },
    meta: { innerInstructions: [], preTokenBalances: [], postTokenBalances },
  };
}

// --- V7-1: structural launch enumeration (unknown discriminator) ------------

test("V7-1: launch with an unknown per-tx create discriminator is confirmed structurally via its curve creator + in-window creation", async () => {
  const CREATOR = "EZtmBzGp2kExCjY3Br17VnszMP3Qg9YK4DQqT7pcdaFF";
  const TARGET = "Bar929h8JpWb4KQpBQA3UiMhXiMqzdvLY9N1EGW4pump";
  const LAUNCH_X = "Cu6cqjQ1cxM1VJPmNSKdb3XTafor4q27fqxQsHtUpump"; // created in-window, unknown disc
  const OLD_LAUNCH = "HrhHgRwpkzXrnNiw7pHhMaTu1CFN8gDtxfMpd9Uapump"; // this creator's, but created BEFORE the window
  const OTHER = pk(0x55); // referenced in-window, but its curve creator is someone else
  const UNKNOWN_DISC = "71d427cc0aa1bdf1"; // AVbo's real per-tx create prefix

  const curveCreatorByMint = new Map([
    [TARGET, CREATOR],
    [LAUNCH_X, CREATOR],
    [OLD_LAUNCH, CREATOR],
    [OTHER, pk(0x66)],
  ]);
  const sigsByAddr = new Map([
    [CREATOR, [
      { signature: "c3", slot: 300, err: null },
      { signature: "c2", slot: 200, err: null },
      { signature: "c1", slot: 100, err: null },
    ]],
    [LAUNCH_X, [{ signature: "c1", slot: 100, err: null }]],
    [OLD_LAUNCH, [
      { signature: "c3", slot: 300, err: null },
      { signature: "old-create", slot: 10, err: null },
    ]],
    [OTHER, [{ signature: "c2", slot: 200, err: null }]],
  ]);
  const txs = {
    c1: txWithIxs([pumpIx(LAUNCH_X, UNKNOWN_DISC)], { slot: 100 }),
    c2: txWithIxs([pumpIx(OTHER, UNKNOWN_DISC)], { slot: 200 }),
    c3: txWithIxs([pumpIx(OLD_LAUNCH, "1e7435e21cba7f11")], { slot: 300 }),
  };
  const t = transport(async (method, params) => {
    if (method === "getAccountInfo") {
      for (const [mint, creator] of curveCreatorByMint) {
        if (params[0] === deriveBondingCurveAddress(mint).address) {
          return { value: { owner: PUMP_PROGRAM_ID, data: [curveBase64({ creator }), "base64"] } };
        }
      }
      return { value: null };
    }
    if (method === "getSignaturesForAddress") return sigsByAddr.get(params[0]) ?? [];
    if (method === "getTransaction") return txs[params[0]] ?? null;
    throw new Error("stub: no gate facts");
  });

  const facts = await fetchCreatorFacts({ transport: t, mint: TARGET, paceMs: 0 });
  assert.equal(facts.observedLaunches.count, 1);
  assert.equal(facts.observedLaunches.launches[0].mint, LAUNCH_X);
  assert.equal(facts.observedLaunches.launches[0].createdSignature, "c1");
  assert.equal(facts.coverage.candidateMintsSeen, 3);
  assert.equal(facts.coverage.candidatesRejectedCurveCreatorMismatch, 1);
  assert.equal(facts.coverage.candidatesRejectedCreatedOutsideWindow, 1);
});

// --- V7-2: issuance exclusion on a Mayhem-shaped creation tx ----------------

test("V7-2: Mayhem issuance recipient is excluded structurally (unknown create discriminator); the creator's real buy still counts", async () => {
  const MINT = "AVboajW6QmcUJEYYenqVVNA648v7VeCdVqpKjz1Upump";
  const CREATOR = "EojLkJadiHcxZu21gz1h1mdbCpKypd3EfBGXMUUxAQNX";
  const AGENT = "BwWK17cbHxwWBKZkUYvzxLcNQ1YVyaFezduWbtm2de6s";
  const curveAddr = deriveBondingCurveAddress(MINT).address;
  const creationTx = {
    slot: 474752702,
    blockTime: 1764000000,
    transaction: {
      message: {
        accountKeys: [{ pubkey: CREATOR }, { pubkey: pk(0x21) }, { pubkey: pk(0x22) }, { pubkey: pk(0x23) }],
        instructions: [pumpIx(MINT, "71d427cc0aa1bdf1")],
      },
    },
    meta: {
      innerInstructions: [],
      preTokenBalances: [],
      postTokenBalances: [
        { accountIndex: 1, mint: MINT, owner: curveAddr, uiTokenAmount: { amount: "996529924913527", decimals: 6 } },
        { accountIndex: 2, mint: MINT, owner: CREATOR, uiTokenAmount: { amount: "3470075086473", decimals: 6 } },
        { accountIndex: 3, mint: MINT, owner: AGENT, uiTokenAmount: { amount: "1000000000000000", decimals: 6 } },
      ],
    },
  };
  const t = transport(async (method, params) => {
    if (method === "getAccountInfo" && params[0] === curveAddr) {
      return { value: { owner: PUMP_PROGRAM_ID, data: [curveBase64({ creator: CREATOR }), "base64"] } };
    }
    if (method === "getAccountInfo") return { value: null };
    if (method === "getSignaturesForAddress") return [{ signature: "avbo-create", slot: 474752702, err: null }];
    if (method === "getTransaction") return creationTx;
    throw new Error(`unexpected ${method}`);
  });
  const res = await fetchFirstSlotConcentration({ transport: t, mint: MINT, paceMs: 0 });
  assert.equal(res.issuanceRecipientExcluded, AGENT);
  assert.deepEqual(res.issuanceRecipientsExcluded, [AGENT]);
  assert.ok(!res.windows.first1Slots.some((b) => b.buyer === AGENT));
  assert.equal(res.firstSlotOver5Pct.length, 0);
  assert.equal(res.windows.first1Slots[0].buyer, CREATOR);
  assert.equal(res.windows.first1Slots[0].sharePct, 0.34);
});

test("V7-2 control: a normal mint's large creator buy in the creation slot is NOT excluded as issuance", async () => {
  const MINT = "B9CrpCNzNHMv15yTUmezbd2DZQppZcB6n36MWU6pump";
  const CREATOR = pk(0xcc);
  const curveAddr = deriveBondingCurveAddress(MINT).address;
  const creationTx = {
    slot: 500,
    blockTime: 1700000500,
    transaction: {
      message: {
        accountKeys: [{ pubkey: CREATOR }, { pubkey: pk(0x21) }],
        instructions: [pumpIx(MINT, "e929e42e25d6e8f4")],
      },
    },
    meta: {
      innerInstructions: [],
      preTokenBalances: [],
      postTokenBalances: [
        { accountIndex: 1, mint: MINT, owner: curveAddr, uiTokenAmount: { amount: "940000000000000", decimals: 6 } },
        { accountIndex: 0, mint: MINT, owner: CREATOR, uiTokenAmount: { amount: "60000000000000", decimals: 6 } }, // 6% creator buy
      ],
    },
  };
  const t = transport(async (method, params) => {
    if (method === "getAccountInfo" && params[0] === curveAddr) {
      return { value: { owner: PUMP_PROGRAM_ID, data: [curveBase64({ creator: CREATOR }), "base64"] } };
    }
    if (method === "getAccountInfo") return { value: null };
    if (method === "getSignaturesForAddress") return [{ signature: "n1", slot: 500, err: null }];
    if (method === "getTransaction") return creationTx;
    throw new Error(`unexpected ${method}`);
  });
  const res = await fetchFirstSlotConcentration({ transport: t, mint: MINT, paceMs: 0 });
  assert.equal(res.issuanceRecipientExcluded, null);
  assert.equal(res.firstSlotOver5Pct.length, 1);
  assert.equal(res.firstSlotOver5Pct[0].buyer, CREATOR);
  assert.equal(res.firstSlotOver5Pct[0].sharePct, 6);
});

// --- V7-3: truncation propagation -------------------------------------------

function transferTx({ from, to, lamports, slot }) {
  return {
    slot,
    blockTime: 1700000000 + slot,
    transaction: {
      message: {
        accountKeys: [{ pubkey: from }],
        instructions: [
          { programId: SYSTEM, program: "system", parsed: { type: "transfer", info: { source: from, destination: to, lamports } } },
        ],
      },
    },
    meta: { innerInstructions: [] },
  };
}

test("V7-3: a funder found in a signature-truncated walk reports truncated:true and the within-coverage scope", async () => {
  const OWNER = pk(0xa1);
  const FUNDER = pk(0xf1);
  const page = Array.from({ length: 1000 }, (_, i) => ({ signature: `s${i}`, slot: i, err: null }));
  const t = transport(async (method, params) => {
    if (method === "getSignaturesForAddress") return page; // always a full page -> pagination cap hits
    if (method === "getTransaction") return transferTx({ from: FUNDER, to: OWNER, lamports: 500, slot: 1 });
    throw new Error(`unexpected ${method}`);
  });
  const walk = await findEarliestFunder(t, OWNER, { budgetPerOwner: 30, maxSigPages: 1, paceMs: 0 });
  assert.equal(walk.status, "found");
  assert.equal(walk.funder, FUNDER);
  assert.equal(walk.coverage.signaturesTruncated, true);
  assert.equal(walk.coverage.truncated, true);
  assert.equal(walk.funderScope, "earliest-within-walked-coverage");
});

test("V7-3: report rows and group records carry the truncation of a found funder", async () => {
  const FUNDER = pk(0xf1);
  const OWNER_A = pk(0xa1);
  const OWNER_B = pk(0xa2);
  const page = Array.from({ length: 1000 }, (_, i) => ({ signature: `s${i}`, slot: i, err: null }));
  // Row-level: a single-owner report whose walk is signature-truncated
  // (the stub always returns a full page, so the pagination cap hits).
  const singleTransport = transport(async (method) => {
    if (method === "getAccountInfo") return { value: null };
    if (method === "getSignaturesForAddress") return page;
    if (method === "getTransaction") return transferTx({ from: FUNDER, to: OWNER_A, lamports: 500, slot: 1 });
    throw new Error(`unexpected ${method}`);
  });
  const single = await buildSharedFundingReport({
    transport: singleTransport,
    mint: pk(0x77),
    holderAccounts: [{ address: pk(0x01), owner: OWNER_A, amount: "100" }],
    supplyRaw: "1000",
    paceMs: 0,
  });
  assert.equal(single.owners[0].funderScope, "earliest-within-walked-coverage");
  assert.equal(single.owners[0].walkCoverage.truncated, true);
  assert.equal(single.coverage.truncatedOwners, 1);

  // Group-level: two owners, each walk truncated, same funder. The
  // funder destination is derived from the signature being read:
  // both owners share the page, so key the transfer on the owner by
  // alternating on call order is brittle — instead each owner's page
  // is distinct (owner-tagged signatures).
  const pageFor = (tag) => Array.from({ length: 1000 }, (_, i) => ({ signature: `${tag}-${i}`, slot: i, err: null }));
  const destBySigPrefix = { a: OWNER_A, b: OWNER_B };
  const t2 = transport(async (method, params) => {
    if (method === "getAccountInfo") return { value: null };
    if (method === "getSignaturesForAddress") return pageFor(params[0] === OWNER_A ? "a" : "b");
    if (method === "getTransaction") {
      const dest = destBySigPrefix[params[0].split("-")[0]];
      return transferTx({ from: FUNDER, to: dest, lamports: 500, slot: 1 });
    }
    throw new Error(`unexpected ${method}`);
  });
  const grouped = await buildSharedFundingReport({
    transport: t2,
    mint: pk(0x77),
    holderAccounts: [
      { address: pk(0x01), owner: OWNER_A, amount: "100" },
      { address: pk(0x02), owner: OWNER_B, amount: "100" },
    ],
    supplyRaw: "1000",
    paceMs: 0,
  });
  assert.equal(grouped.groups.length, 1);
  assert.equal(grouped.groups[0].truncated, true);
  assert.equal(grouped.coverage.truncatedOwners, 2);
});

// --- V7-4: venue pool exclusion ----------------------------------------------

test("V7-4: a PumpSwap pool owner and its vault token account are excluded, never walked as a wallet", async () => {
  const MINT = pk(0x78);
  const POOL = pk(0x7d);
  const VAULT = pk(0x71);
  const QUOTE_VAULT = pk(0x72);
  const OWNER_A = pk(0xa1);
  const OWNER_B = pk(0xa2);
  const FUNDER = pk(0xf1);

  const poolBuf = Buffer.alloc(301, 0);
  Buffer.from("f19a6d0411b16dbc", "hex").copy(poolBuf, 0); // pumpswap Pool discriminator
  Buffer.from(base58Decode(MINT)).copy(poolBuf, 43); // baseMint
  Buffer.from(base58Decode(WSOL)).copy(poolBuf, 75); // quoteMint
  Buffer.from(base58Decode(pk(0x73))).copy(poolBuf, 107); // lpMint
  Buffer.from(base58Decode(VAULT)).copy(poolBuf, 139); // poolBaseTokenAccount
  Buffer.from(base58Decode(QUOTE_VAULT)).copy(poolBuf, 171); // poolQuoteTokenAccount
  const poolB64 = poolBuf.toString("base64");

  const sigsByAddr = new Map();
  const txBySig = new Map();
  for (const owner of [OWNER_A, OWNER_B]) {
    const fundSig = `fund-${owner}`;
    sigsByAddr.set(owner, [{ signature: fundSig, slot: 100, err: null }]);
    txBySig.set(fundSig, transferTx({ from: FUNDER, to: owner, lamports: 500, slot: 100 }));
  }
  const vaultParsed = (vault, mint, amount) => ({
    value: {
      owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      data: { parsed: { info: { mint, owner: POOL, tokenAmount: { amount, decimals: 6, uiAmount: 1 } } } },
    },
  });
  const t = transport(async (method, params) => {
    if (method === "getAccountInfo" && params[0] === POOL) {
      if (params[1]?.encoding === "jsonParsed") return { value: null };
      return { value: { owner: PUMPSWAP, data: [poolB64, "base64"] } };
    }
    if (method === "getAccountInfo" && params[0] === VAULT) return vaultParsed(VAULT, MINT, "7709");
    if (method === "getAccountInfo" && params[0] === QUOTE_VAULT) return vaultParsed(QUOTE_VAULT, WSOL, "1000");
    if (method === "getAccountInfo") return { value: null };
    if (method === "getSignaturesForAddress") return sigsByAddr.get(params[0]) ?? [];
    if (method === "getTransaction") return txBySig.get(params[0]) ?? null;
    throw new Error(`unexpected ${method}`);
  });

  const report = await buildSharedFundingReport({
    transport: t,
    mint: MINT,
    holderAccounts: [
      { address: VAULT, owner: POOL, amount: "7709" }, // the pool vault itself (77.09% shape)
      { address: pk(0x03), owner: POOL, amount: "10" }, // another account owned by the pool account
      { address: pk(0x01), owner: OWNER_A, amount: "100" },
      { address: pk(0x02), owner: OWNER_B, amount: "100" },
    ],
    supplyRaw: "10000",
    paceMs: 0,
  });
  const vaultExcl = report.excluded.find((e) => e.account === VAULT);
  assert.ok(vaultExcl, "pool vault account must be excluded");
  assert.match(vaultExcl.reason, /venue pool vault token account \(pumpswap pool/);
  const poolOwnedExcl = report.excluded.find((e) => e.account === pk(0x03));
  assert.ok(poolOwnedExcl, "pool-owned account must be excluded");
  assert.match(poolOwnedExcl.reason, /venue pool account \(pumpswap pool/);
  assert.equal(report.coverage.ownersWalked, 2);
  assert.ok(report.coverage.venuePoolsClassified >= 1);
  assert.equal(report.groups.length, 1); // the two real wallets still group
});
