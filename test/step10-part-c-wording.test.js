// Step 10 Part C regression tests (C1-C4, C6-C11; C5 deferred per Ruling 4):
//   C1:  sellsim verdict_text === wording on success & unknown
//   C2:  quote-derived round-trip explicitly labelled quote-derived (never "measured")
//   C3:  null/undefined slot omits "at slot ..." across sellsim wording builders
//   C4:  negative round-trip loss (net gain) labelled net gain in wording & verdict_text
//   C6:  deep.js headline & proscore.js shared-funding-group fact qualify truncated coverage
//   C7:  proscore.js riskReduction headline qualifies active lock duration when longLockedRaw > 0
//   C8:  proscore.js deepContribution truncated note with weight === null avoids "weight of this signal"
//   C9:  watch.js baseline headline reports baseline established, not "no changes detected"
//   C10: CLI gate --human surfaces holder_count floor (>=20) in stderr headline only
//   C11: metadata.js combines Metaplex + Token-2022 metadataMutable with logical OR

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  runSellSimulation,
  runRoundTripSimulation,
  successWording,
  transferSuccessWording,
  failureWording,
  roundTripSuccessWording,
} from "../src/lib/checks/sellsim.js";
import { buildSharedFundingReport } from "../src/lib/checks/deep.js";
import { buildProAssessment } from "../src/lib/scoring/proscore.js";
import { runWatch } from "../src/lib/ops/watch.js";
import { fetchMetadataFacts, deriveMetadataAddress } from "../src/lib/checks/metadata.js";
import { scoreMint } from "../src/lib/risk.js";
import { base58Encode, base58Decode } from "../src/lib/memo.js";
import { makeResponder, MINT_CLASSIC, TOKEN_PROGRAM_ID } from "./step2-stub.js";

const run = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const pk = (b) => base58Encode(Buffer.alloc(32, b));

const MINT = "So11111111111111111111111111111111111111112".replace("So1", "Tkn");
const HOLDER = { address: pk(0x01), owner: pk(0x02), amountRaw: "10000000" };
const SECOND = { address: pk(0x03), owner: pk(0x04), amountRaw: "5000000" };

function cleanCore() {
  return scoreMint({
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    topHolderPct: 5,
    top10HolderPct: 20,
    holderCount: 100,
    supplyUi: 1000000,
    liquidity: { status: "detected" },
  });
}

function tokenAcctJson(amount) {
  return {
    data: { parsed: { info: { tokenAmount: { amount: String(amount) } } } },
    executable: false,
    lamports: 2039280,
    owner: TOKEN_PROGRAM_ID,
    rentEpoch: 0,
  };
}

function lamportAcct(lamports) {
  return {
    data: ["", "base64"],
    executable: false,
    lamports,
    owner: "11111111111111111111111111111111",
    rentEpoch: 0,
  };
}

test("C1: sellsim verdict_text equals wording on succeeded and unknown paths", async () => {
  const quote = { inAmount: "1000", outAmount: "2000", routePlan: [{ swapInfo: { label: "Whirlpool" } }] };
  const okSim = {
    context: { slot: 555 },
    value: { err: null, logs: [], unitsConsumed: 1000, accounts: [tokenAcctJson("9999000")] },
  };
  const ok = await runSellSimulation(MINT, {
    transport: { async call() { return okSim; } },
    jupiter: { async getQuote() { return quote; }, async buildSwap() { return { swapTransaction: "dGVzdA==" }; } },
    holder: HOLDER,
    secondHolder: SECOND,
    amountRaw: "1000",
    decimals: 6,
  });
  assert.equal(ok.verdict, "succeeded");
  assert.equal(ok.verdict_text, ok.wording);

  const unk = await runSellSimulation(MINT, {
    transport: { async call() { return { context: { slot: 556 }, value: { err: null, logs: [], accounts: [] } }; } },
    jupiter: { async getQuote() { return null; }, async buildSwap() { return { swapTransaction: "dGVzdA==" }; } },
    holder: HOLDER,
    secondHolder: null,
    amountRaw: "1000",
    decimals: 6,
  });
  assert.equal(unk.verdict, "unknown");
  assert.equal(unk.verdict_text, unk.wording);
});

test("C2: quote-derived round-trip explicitly states quote-derived basis and never says measured", () => {
  const s = roundTripSuccessWording({
    buyAmountLabel: "1000000 SOL lamports",
    tokenAmountLabel: "500000 base units",
    venue: "Jupiter route (Whirlpool)",
    slot: 123,
    lossPct: "1.2500",
    measured: false,
  });
  assert.ok(!s.includes("measured"), s);
  assert.ok(s.includes("for a round-trip loss of 1.2500%"), s);
  assert.match(s, /quote-derived/i);
});

test("C3: sellsim wording builders omit 'at slot ...' when slot is null or undefined", () => {
  for (const s of [
    successWording({ amount: "100", venue: "Jupiter", slot: null }),
    successWording({ amount: "100", venue: "Jupiter", slot: undefined }),
    transferSuccessWording({ amount: "100", holderAccount: HOLDER.address, slot: null }),
    failureWording({ amount: "100", venue: "Jupiter", slot: null, reason: "reverted", causeClass: "ordinary" }),
    roundTripSuccessWording({ buyAmountLabel: "100", tokenAmountLabel: "50", venue: "Jupiter", slot: null, lossPct: "1.0000", measured: true }),
    roundTripSuccessWording({ buyAmountLabel: "100", tokenAmountLabel: "50", venue: "Jupiter", slot: undefined, lossPct: "1.0000", measured: false }),
  ]) {
    assert.ok(!/at slot (?:null|undefined)/i.test(s), `leaked null/undefined slot: ${s}`);
    assert.ok(!/at slot /i.test(s), `unexpected 'at slot ' when null: ${s}`);
  }
});

test("C4: negative round-trip loss (net gain) is reported as net gain in wording and verdict_text", async () => {
  const wMeasuredGain = roundTripSuccessWording({
    buyAmountLabel: "1000000 SOL lamports",
    tokenAmountLabel: "500000 base units",
    venue: "Jupiter route (Whirlpool)",
    slot: 123,
    lossPct: "-1.5000",
    measured: true,
  });
  assert.ok(!wMeasuredGain.includes("-1.5000%"), wMeasuredGain);
  assert.match(wMeasuredGain, /measured net gain of 1\.5000%/i);

  const wQuoteGain = roundTripSuccessWording({
    buyAmountLabel: "1000000 SOL lamports",
    tokenAmountLabel: "500000 base units",
    venue: "Jupiter route (Whirlpool)",
    slot: 123,
    lossPct: "-2.0000",
    measured: false,
  });
  assert.ok(!wQuoteGain.includes("measured"), wQuoteGain);
  assert.ok(!wQuoteGain.includes("-2.0000%"), wQuoteGain);
  assert.match(wQuoteGain, /net gain of 2\.0000%.*quote-derived/i);

  const buySim = { context: { slot: 700 }, value: { err: null, logs: [], accounts: [tokenAcctJson("500000")] } };
  const sellSim = {
    context: { slot: 701 },
    value: { err: null, logs: [], unitsConsumed: 1000, fee: 5000, accounts: [tokenAcctJson("9500000"), lamportAcct(100000000 + 1015000 - 5000), lamportAcct(0)] },
  };
  let simIdx = 0;
  const rt = await runRoundTripSimulation(MINT, {
    transport: {
      async call(method) {
        if (method === "getBalance") return { context: { slot: 700 }, value: 100000000 };
        if (method === "getTokenAccountBalance") return { context: { slot: 700 }, value: { amount: "0" } };
        if (method === "simulateTransaction") return [buySim, sellSim][simIdx++];
        throw new Error(`unexpected ${method}`);
      },
    },
    jupiter: {
      async getQuote({ inputMint }) {
        if (inputMint === "So11111111111111111111111111111111111111112") {
          return { inAmount: "1000000", outAmount: "500000", routePlan: [{ swapInfo: { label: "Whirlpool" } }] };
        }
        return { inAmount: "500000", outAmount: "1010000", routePlan: [{ swapInfo: { label: "Whirlpool" } }] };
      },
      async buildSwap() { return { swapTransaction: "dGVzdA==" }; },
    },
    holder: HOLDER,
    buyAmountRaw: "1000000",
    decimals: 6,
  });
  assert.equal(rt.round_trip_loss_pct, "-1.5000");
  assert.equal(rt.round_trip_loss_raw, "-15000");
  assert.match(rt.wording, /measured net gain of 1\.5000%/i);
  assert.match(rt.verdict_text, /measured net gain 1\.5000%/i);
  assert.ok(!rt.verdict_text.includes("loss"), rt.verdict_text);
});

test("C6 + C7 + C8: deep.js and proscore.js qualify truncated coverage, null-weight notes, and active lock risk-reduction", async () => {
  const funder = pk(0x0a);
  const owner1 = pk(0x0b);
  const owner2 = pk(0x0c);
  const fullPage = Array.from({ length: 1000 }, (_, i) => ({
    signature: `sig-${i}`,
    err: null,
    slot: 100,
    blockTime: 1700000000,
  }));
  const shared = await buildSharedFundingReport({
    transport: {
      async call(method) {
        if (method === "getSignaturesForAddress") return fullPage;
        if (method === "getTransaction") {
          return {
            slot: 100,
            blockTime: 1700000000,
            transaction: {
              message: {
                instructions: [
                  { programId: "11111111111111111111111111111111", parsed: { type: "transfer", info: { source: funder, destination: owner1, lamports: 1000 } } },
                  { programId: "11111111111111111111111111111111", parsed: { type: "transfer", info: { source: funder, destination: owner2, lamports: 1000 } } },
                ],
              },
            },
          };
        }
        throw new Error(`unexpected ${method}`);
      },
    },
    mint: MINT,
    holderAccounts: [
      { owner: owner1, address: pk(0x1b), amount: "100" },
      { owner: owner2, address: pk(0x1c), amount: "100" },
    ],
    supplyRaw: "1000",
    budgetPerOwner: 2,
    paceMs: 0,
    venues: { pools: [] },
  });
  assert.equal(shared.groups.length, 1);
  assert.equal(shared.groups[0].truncated, true);
  assert.match(shared.headline, /truncated/i);

  const truncatedNoGroup = await buildSharedFundingReport({
    transport: {
      async call(method) {
        if (method === "getSignaturesForAddress") return [{ signature: "s1", err: null, slot: 10 }, { signature: "s2", err: null, slot: 9 }];
        if (method === "getTransaction") return { slot: 9, blockTime: 1700000000, transaction: { message: { instructions: [] } } };
        throw new Error(`unexpected ${method}`);
      },
    },
    mint: MINT,
    holderAccounts: [
      { owner: owner1, address: pk(0x1b), amount: "100" },
      { owner: owner2, address: pk(0x1c), amount: "100" },
    ],
    supplyRaw: "1000",
    budgetPerOwner: 1,
    paceMs: 0,
    venues: { pools: [] },
  });
  assert.equal(truncatedNoGroup.groups.length, 0);
  assert.match(truncatedNoGroup.headline, /truncated/i);

  const assessed = buildProAssessment({
    core: cleanCore(),
    lpEvidence: {
      kind: "lp-evidence",
      applicable: true,
      venue: "raydium-amm-v4",
      pool: pk(0x21),
      signalCandidates: [],
      facts: [],
      riskReduction: { applies: true, combinedPercent: "80.00", incineratorRaw: "0", longLockedRaw: "8000", expression: "absence-of-lp-flags-plus-positive-fact" },
      buckets: { incineratorHeld: { percent: "0.00" }, locked: { percent: "80.00" }, unclassified: { percent: "0.00" } },
    },
    deepSignals: {
      fundingCluster: {
        status: "available",
        groups: shared.groups,
        coverage: { truncatedOwners: 2, ownersWalked: 2 },
        signalCandidate: {
          key: "funding-linked-cluster-share",
          status: "available",
          weight: null,
          weightNote: "No numeric weight assigned.",
          evidence: { groups: shared.groups.length },
        },
      },
      creatorFacts: {
        status: "available",
        applicable: true,
        observedLaunches: { count: 1, summary: "1 observed launch." },
        signalCandidate: {
          key: "deployer-history",
          status: "available",
          weight: null,
          weightNote: "Deployer launches observed.",
          evidence: {},
        },
      },
    },
  });

  // C6: fact row qualifies truncated coverage
  const groupFact = assessed.proAssessment.facts.find((f) => f.key === "shared-funding-group");
  assert.match(groupFact.text, /truncated/i);

  // C7: riskReduction headline qualifies active lock duration (longLockedRaw > 0)
  assert.match(assessed.proAssessment.headline, /while (?:these |the )?locks remain active/i);

  // C8: deepContribution truncated note when weight === null does not claim a weight is carried
  const clusterContrib = assessed.proAssessment.contributions.find((c) => c.signal === "funding-linked-cluster-share");
  assert.equal(clusterContrib.weight, null);
  assert.ok(!/the weight of this signal is carried/i.test(clusterContrib.note), clusterContrib.note);
  assert.match(clusterContrib.note, /no.*weight|fact-only/i);
});

test("C9: watch baseline headline reports baseline established rather than 'no changes detected'", async () => {
  const respond = makeResponder();
  const dir = await mkdtemp(join(tmpdir(), "lg-c9-"));
  try {
    const out = await runWatch([MINT_CLASSIC], {
      transport: { call: respond },
      endpoint: "http://127.0.0.1:8899",
      statePath: join(dir, "state.json"),
    });
    assert.equal(out.results[0].status, "baseline");
    assert.match(out.headline, /baseline established/i);
    assert.ok(!/no changes detected/i.test(out.headline), out.headline);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("C10: CLI gate --human notes holder_count floor (>=20) in stderr headline while keeping JSON v1 keys unchanged", async () => {
  const base = makeResponder();
  const holders20 = Array.from({ length: 20 }, (_, i) => ({
    address: pk(0x50 + i),
    amount: "10000",
    decimals: 6,
    uiAmount: 0.01,
    uiAmountString: "0.01",
  }));
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      const { method, params } = JSON.parse(body);
      let result;
      if (method === "getTokenLargestAccounts") {
        result = { context: { slot: 777 }, value: holders20 };
      } else if (method === "getMultipleAccounts") {
        const keys = params?.[0] ?? [];
        if (keys.length === 20) {
          result = {
            context: { slot: 777 },
            value: keys.map((_, i) => ({
              lamports: 2039280,
              owner: TOKEN_PROGRAM_ID,
              executable: false,
              rentEpoch: 0,
              data: { parsed: { info: { owner: pk(0x70 + i), tokenAmount: { amount: "10000" } } } },
            })),
          };
        } else {
          result = await base(method, params);
        }
      } else {
        result = await base(method, params);
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const res = await run(process.execPath, [CLI, "gate", MINT_CLASSIC, "--human"], {
      env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint },
    });
    assert.match(res.stdout, /holder_count is a floor \(>=20\)/i);
    assert.equal(res.stderr, "");
    const jsonRes = await run(process.execPath, [CLI, "gate", MINT_CLASSIC, "--json"], {
      env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint },
    });
    const json = JSON.parse(jsonRes.stdout);
    assert.ok(!Object.hasOwn(json.facts, "holder_count_is_floor"), "JSON v1 facts keys must not change");
    assert.ok(json.confidence.reasons.some((r) => /Holder count is a floor/i.test(r)));
  } finally {
    server.close();
  }
});

test("C11: metadata.js treats Metaplex + Token-2022 metadataMutable as logical OR", async () => {
  // Build raw Metaplex metadata account with updateAuthority != 0 and isMutable = false
  const bStr = (s) => {
    const b = Buffer.from(s, "utf8");
    const len = Buffer.alloc(4);
    len.writeUInt32LE(b.length, 0);
    return Buffer.concat([len, b]);
  };
  const metaBuf = Buffer.concat([
    Buffer.from([4]), // key
    Buffer.alloc(32, 0x11), // updateAuthority
    base58Decode(MINT_CLASSIC), // mint
    bStr("Test"),
    bStr("TST"),
    bStr(""),
    Buffer.from([0, 0]), // sellerFeeBasisPoints
    Buffer.from([0]), // creators None
    Buffer.from([0, 0]), // primarySaleHappened=0, isMutable=0
  ]);

  // Build Token-2022 padded mint account (166 bytes + TLV type=19 tokenMetadata with non-zero updateAuthority)
  const uaBytes = Buffer.alloc(32, 0x22);
  const tlvVal = Buffer.concat([uaBytes, Buffer.alloc(32, 0x33), bStr("Test"), bStr("TST"), bStr("")]);
  const tlvHdr = Buffer.alloc(4);
  tlvHdr.writeUInt16LE(19, 0); // tokenMetadata
  tlvHdr.writeUInt16LE(tlvVal.length, 2);
  const mintBuf = Buffer.concat([Buffer.alloc(165), Buffer.from([1]), tlvHdr, tlvVal]);

  const metaPda = deriveMetadataAddress(MINT_CLASSIC);
  const out = await fetchMetadataFacts({
    mint: MINT_CLASSIC,
    checkSocials: false,
    transport: {
      async call(method, params) {
        if (method !== "getAccountInfo") throw new Error(`unexpected ${method}`);
        const addr = params[0];
        if (addr === metaPda) return { value: { data: [metaBuf.toString("base64"), "base64"] } };
        if (addr === MINT_CLASSIC) return { value: { data: [mintBuf.toString("base64"), "base64"] } };
        return { value: null };
      },
    },
  });
  assert.equal(out.metaplex.metadataMutable, false);
  assert.equal(out.token2022Metadata.metadataMutable, true);
  assert.equal(out.metadataMutable, true);
  assert.match(out.headline, /can still be changed|mutable/i);
  assert.ok(!/are locked/i.test(out.headline), out.headline);
});
