// Step 7 — deep signals (U3 + U4 + U6) offline tests against stub
// transports. Live differential evidence lives in
// validation/step7-deep-signals.md.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DeepBudgetError,
  createBudget,
  paginateSignatures,
  findEarliestFunder,
  buildSharedFundingReport,
  fetchCreatorFacts,
  fetchFirstSlotConcentration,
  parsePumpCreateMint,
  SHARED_FUNDING_WORDING,
} from "../src/lib/checks/deep.js";
import { deriveBondingCurveAddress, PUMP_CURVE_DISCRIMINATOR, PUMP_PROGRAM_ID } from "../src/lib/chain/layouts.js";
import { base58Encode, base58Decode } from "../src/lib/memo.js";

const SYSTEM = "11111111111111111111111111111111";
const pk = (byte) => base58Encode(Buffer.alloc(32, byte));
const FUNDER = pk(0xf1);
const FUNDER2 = pk(0xf2);
const OWNER_A = pk(0xa1);
const OWNER_B = pk(0xa2);
const OWNER_C = pk(0xa3);
const MINT = pk(0x77) + ""; // valid-ish base58 (may not end pump; deep.js does not require it)
const PUMP_MINT = "B9CrpCNzNHMv15yTUmezbd2DZQppZcB6n36MWU6pump";

function transport(handler) {
  return {
    calls: [],
    async call(method, params) {
      this.calls.push(method);
      return handler(method, params);
    },
  };
}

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

// Owner history stub: each owner has exactly 2 signatures; the OLDEST
// is its funding transfer.
function fundingTransport(funderByOwner) {
  const sigsByAddr = new Map();
  const txBySig = new Map();
  for (const [owner, funder] of Object.entries(funderByOwner)) {
    const fundSig = `fund-${owner}`;
    const laterSig = `later-${owner}`;
    sigsByAddr.set(owner, [
      { signature: laterSig, slot: 200, err: null },
      { signature: fundSig, slot: 100, err: null },
    ]);
    txBySig.set(fundSig, transferTx({ from: funder, to: owner, lamports: 500_000_000, slot: 100 }));
    txBySig.set(laterSig, transferTx({ from: owner, to: pk(0x99), lamports: 1, slot: 200 }));
  }
  return transport(async (method, params) => {
    if (method === "getSignaturesForAddress") return sigsByAddr.get(params[0]) ?? [];
    if (method === "getTransaction") return txBySig.get(params[0]) ?? null;
    throw new Error(`unexpected ${method}`);
  });
}

test("deep engine: budget exhaustion is a typed budget_exhausted error", () => {
  const b = createBudget(1, "test walk");
  b.consume(1);
  assert.throws(() => b.consume(1), (e) => e instanceof DeepBudgetError && e.kind === "budget_exhausted");
});

test("deep engine: signature pagination reports truncation at maxPages", async () => {
  const page = Array.from({ length: 1000 }, (_, i) => ({ signature: `s${i}`, slot: i, err: null }));
  const t = transport(async () => page);
  const { coverage } = await paginateSignatures(t, OWNER_A, { maxPages: 1, paceMs: 0 });
  assert.equal(coverage.signaturesScanned, 1000);
  assert.equal(coverage.signaturesTruncated, true);
});

test("U3 engine: earliest funder found scanning oldest-first", async () => {
  const t = fundingTransport({ [OWNER_A]: FUNDER });
  const walk = await findEarliestFunder(t, OWNER_A, { budgetPerOwner: 30, paceMs: 0 });
  assert.equal(walk.status, "found");
  assert.equal(walk.funder, FUNDER);
  assert.equal(walk.coverage.txRead, 1); // oldest tx read first — the funding tx
  assert.equal(walk.coverage.truncated, false);
});

test("U3 engine: budget exhaustion truncates honestly, funder stays unknown", async () => {
  const t = fundingTransport({ [OWNER_A]: FUNDER });
  const walk = await findEarliestFunder(t, OWNER_A, { budgetPerOwner: 0, paceMs: 0 });
  assert.equal(walk.status, "truncated");
  assert.equal(walk.funder, null);
  assert.equal(walk.coverage.truncated, true);
});

test("U3: shared funder groups owners, carries share, verbatim wording, no invented weight", async () => {
  const t = fundingTransport({ [OWNER_A]: FUNDER, [OWNER_B]: FUNDER, [OWNER_C]: FUNDER2 });
  const report = await buildSharedFundingReport({
    transport: t,
    mint: MINT,
    holderAccounts: [
      { address: pk(0x01), owner: OWNER_A, amount: "200" },
      { address: pk(0x02), owner: OWNER_B, amount: "140" },
      { address: pk(0x03), owner: OWNER_C, amount: "100" },
      { address: pk(0x04), owner: PUMP_PROGRAM_ID, amount: "500" }, // pool/program-owned: excluded
    ],
    supplyRaw: "1000",
    paceMs: 0,
  });
  assert.equal(report.groups.length, 1);
  const g = report.groups[0];
  assert.equal(g.funder, FUNDER);
  assert.equal(g.ownersFunded, 2);
  assert.equal(g.sharePct, 34);
  assert.equal(g.weight, null);
  assert.equal(g.flagConfiguration, null);
  assert.equal(report.wording, SHARED_FUNDING_WORDING);
  assert.match(report.caveats.join(" "), /exchange, bridge or faucet/);
  assert.equal(report.excluded.length, 1);
  assert.equal(report.signalCandidate.key, "funding-linked-cluster-share");
  assert.equal(report.signalCandidate.weight, null);
});

test("U3: the two §9 flag configurations are named (deployer / top holder), weight stays null", async () => {
  const deployer = FUNDER;
  const t1 = fundingTransport({ [OWNER_A]: deployer, [OWNER_B]: deployer });
  const r1 = await buildSharedFundingReport({
    transport: t1, mint: MINT,
    holderAccounts: [
      { address: pk(0x01), owner: OWNER_A, amount: "100" },
      { address: pk(0x02), owner: OWNER_B, amount: "100" },
    ],
    supplyRaw: "1000", deployer, paceMs: 0,
  });
  assert.equal(r1.groups[0].flagConfiguration, "shared-funder-is-deployer");
  assert.equal(r1.groups[0].weight, null);

  const t2 = fundingTransport({ [OWNER_A]: OWNER_C, [OWNER_B]: OWNER_C, [OWNER_C]: FUNDER2 });
  const r2 = await buildSharedFundingReport({
    transport: t2, mint: MINT,
    holderAccounts: [
      { address: pk(0x01), owner: OWNER_A, amount: "100" },
      { address: pk(0x02), owner: OWNER_B, amount: "100" },
      { address: pk(0x03), owner: OWNER_C, amount: "100" },
    ],
    supplyRaw: "1000", paceMs: 0,
  });
  assert.equal(r2.groups[0].flagConfiguration, "shared-funder-is-top-holder");
});

// --- U4 fixtures ------------------------------------------------------------

function curveBase64({ creator, complete = false, supply = 1000000000000000n }) {
  const buf = Buffer.alloc(166, 0);
  Buffer.from(PUMP_CURVE_DISCRIMINATOR, "hex").copy(buf, 0);
  buf.writeBigUInt64LE(supply, 40);
  buf[48] = complete ? 1 : 0;
  Buffer.from(base58Decode(creator)).copy(buf, 49);
  return buf.toString("base64");
}

const CREATOR = pk(0xcc);
const LAUNCH1 = "Bar929h8JpWb4KQpBQA3UiMhXiMqzdvLY9N1EGW4pump";
const LAUNCH2 = "Gy4RCwe19sw5MPnipmMNCojhYuuLmAtj7LhYNt2Cpump";

function createIx(mint) {
  const data = Buffer.concat([Buffer.from("e929e42e25d6e8f4", "hex"), Buffer.alloc(10)]).toString("base64");
  return { programId: PUMP_PROGRAM_ID, accounts: [mint, CREATOR], data };
}

test("U4 parser: pump Create instruction yields its mint from structured fields only", () => {
  assert.equal(parsePumpCreateMint(createIx(LAUNCH1)), LAUNCH1);
  assert.equal(parsePumpCreateMint({ programId: SYSTEM, accounts: [LAUNCH1], data: createIx(LAUNCH1).data }), null);
  assert.equal(parsePumpCreateMint({ programId: PUMP_PROGRAM_ID, accounts: [LAUNCH1], data: Buffer.alloc(4).toString("base64") }), null);
});

test("U4: pump creator — observed launches enumerated with coverage, states attached", async () => {
  const curveAddr = deriveBondingCurveAddress(PUMP_MINT).address;
  // Test correction (fixture only, repair V7): real launches have
  // bonding-curve accounts whose creator field (@49) is the creator,
  // and mint signature histories whose oldest signature is the
  // creation signature already inside the creator's walked window
  // (c1 for LAUNCH1, c2 for LAUNCH2) — the structural evidence the
  // repaired U4 confirmation requires.
  const launchCurveAddrs = new Map([
    [deriveBondingCurveAddress(LAUNCH1).address, LAUNCH1],
    [deriveBondingCurveAddress(LAUNCH2).address, LAUNCH2],
  ]);
  const launchSigs = new Map([
    [LAUNCH1, [{ signature: "c1", slot: 200, err: null }]],
    [LAUNCH2, [{ signature: "c2", slot: 300, err: null }]],
  ]);
  const creatorSigs = [
    { signature: "c2", slot: 300, err: null },
    { signature: "c1", slot: 200, err: null },
  ];
  const txs = {
    c1: { slot: 200, blockTime: 1700000200, transaction: { message: { accountKeys: [{ pubkey: CREATOR }], instructions: [createIx(LAUNCH1)] } }, meta: { innerInstructions: [] } },
    c2: { slot: 300, blockTime: 1700000300, transaction: { message: { accountKeys: [{ pubkey: CREATOR }], instructions: [createIx(LAUNCH2)] } }, meta: { innerInstructions: [] } },
  };
  const t = transport(async (method, params) => {
    if (method === "getAccountInfo" && params[0] === curveAddr) {
      return { value: { owner: PUMP_PROGRAM_ID, data: [curveBase64({ creator: CREATOR }), "base64"] } };
    }
    if (method === "getAccountInfo" && launchCurveAddrs.has(params[0])) {
      return { value: { owner: PUMP_PROGRAM_ID, data: [curveBase64({ creator: CREATOR }), "base64"] } };
    }
    if (method === "getAccountInfo") return { value: null };
    if (method === "getSignaturesForAddress" && params[0] === CREATOR) return creatorSigs;
    if (method === "getSignaturesForAddress" && launchSigs.has(params[0])) return launchSigs.get(params[0]);
    if (method === "getSignaturesForAddress") return [];
    if (method === "getTransaction") return txs[params[0]] ?? null;
    // fetchGateFacts machinery: fail fast — creator code records score null
    throw new Error("stub: no gate facts");
  });
  const facts = await fetchCreatorFacts({ transport: t, mint: PUMP_MINT, paceMs: 0 });
  assert.equal(facts.applicable, true);
  assert.equal(facts.creator, CREATOR);
  assert.equal(facts.observedLaunches.count, 2);
  assert.match(facts.observedLaunches.summary, /2 observed launches in scanned history/);
  assert.doesNotMatch(facts.headline, /all launches|rugged/);
  assert.equal(facts.signalCandidate.key, "deployer-history");
  assert.equal(facts.signalCandidate.weight, null);
  assert.equal(facts.coverage.txRead, 2);
});

test("U4: generic SPL mint — creation facts only, history not available", async () => {
  const mintSigs = [{ signature: "m1", slot: 50, err: null }];
  const creationTx = {
    slot: 50, blockTime: 1700000050,
    transaction: {
      message: {
        accountKeys: [{ pubkey: OWNER_A }],
        instructions: [
          { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", program: "spl-token", parsed: { type: "initializeMint", info: { mintAuthority: OWNER_A, decimals: 6 } } },
        ],
      },
    },
    meta: { innerInstructions: [] },
  };
  const t = transport(async (method, params) => {
    if (method === "getAccountInfo") return { value: null };
    if (method === "getSignaturesForAddress") return mintSigs;
    if (method === "getTransaction") return creationTx;
    throw new Error(`unexpected ${method}`);
  });
  const facts = await fetchCreatorFacts({ transport: t, mint: MINT, paceMs: 0 });
  assert.equal(facts.applicable, false);
  assert.equal(facts.creation.status, "found");
  assert.equal(facts.creation.initialMintAuthority, OWNER_A);
  assert.equal(facts.creation.feePayer, OWNER_A);
  assert.equal(facts.signalCandidate.status, "not-available");
});

// --- U6 ----------------------------------------------------------------------

test("U6: first-slot concentration from structured balance deltas; >5% in creation slot flagged", async () => {
  const curveAddr = deriveBondingCurveAddress(PUMP_MINT).address;
  const BUYER = pk(0xb1);
  const supply = "1000000000000000";
  const buyAmount = "60000000000000"; // 6% of supply
  const creationTx = {
    slot: 100, blockTime: 1700000100,
    transaction: { message: { accountKeys: [{ pubkey: CREATOR }], instructions: [createIx(PUMP_MINT)] } },
    meta: {
      innerInstructions: [],
      preTokenBalances: [],
      postTokenBalances: [
        { accountIndex: 1, mint: PUMP_MINT, owner: BUYER, uiTokenAmount: { amount: buyAmount, decimals: 6 } },
        { accountIndex: 2, mint: PUMP_MINT, owner: curveAddr, uiTokenAmount: { amount: "900000000000000", decimals: 6 } },
        // Initial-issuance recipient (Mayhem agent position shape):
        // receives the full curve supply at creation — NOT a buyer.
        { accountIndex: 3, mint: PUMP_MINT, owner: pk(0xe1), uiTokenAmount: { amount: "1000000000000000", decimals: 6 } },
      ],
    },
  };
  const t = transport(async (method, params) => {
    if (method === "getAccountInfo" && params[0] === curveAddr) {
      return { value: { owner: PUMP_PROGRAM_ID, data: [curveBase64({ creator: CREATOR }), "base64"] } };
    }
    if (method === "getAccountInfo") return { value: null };
    if (method === "getSignaturesForAddress") return [{ signature: "u1", slot: 100, err: null }];
    if (method === "getTransaction") return creationTx;
    throw new Error(`unexpected ${method}`);
  });
  const res = await fetchFirstSlotConcentration({ transport: t, mint: PUMP_MINT, paceMs: 0 });
  assert.equal(res.applicable, true);
  assert.equal(res.creationSlot, 100);
  assert.equal(res.firstSlotOver5Pct.length, 1);
  assert.equal(res.firstSlotOver5Pct[0].buyer, BUYER);
  assert.equal(res.firstSlotOver5Pct[0].sharePct, 6);
  assert.equal(res.issuanceRecipientExcluded, pk(0xe1));
  assert.ok(!res.windows.first1Slots.some((b) => b.buyer === pk(0xe1)));
  assert.match(res.bundleNote, /Bundle membership cannot be determined from RPC data/);
  // the word "bundle" appears ONLY in that membership sentence
  // (the field NAME bundleNote is excluded from the scan)
  const { bundleNote, ...rest } = res;
  assert.equal((JSON.stringify(rest).match(/bundle/gi) ?? []).length, 0);
  assert.equal((bundleNote.match(/bundle/gi) ?? []).length, 1);
});

test("U6: non-pump mint is explicitly not available, never approximated", async () => {
  const t = transport(async (method) => {
    if (method === "getAccountInfo") return { value: null };
    throw new Error(`unexpected ${method}`);
  });
  const res = await fetchFirstSlotConcentration({ transport: t, mint: MINT, paceMs: 0 });
  assert.equal(res.applicable, false);
  assert.equal(res.status, "not-available");
});
