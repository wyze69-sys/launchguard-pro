// Step 2 phase 2 — TLV fallback integration tests (offline, stubbed
// transport). Covers the §10.4 behaviour matrix:
//   (a) jsonParsed extensions missing + raw present -> TLV facts
//   (b) both present and agreeing -> no confidence hit, phase-1 facts
//   (c) both present and disagreeing -> confidence hit, parsed wins
//   (d) neither present -> phase-1 unknown handling (never punishes)
// plus the scaled-UI fact, the fetchImmutableFacts raw read, and a
// known-answer check against step 1's live PYUSD fixture.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { fetchGateFacts, fetchImmutableFacts } from "../src/lib/chain/batchfetch.js";
import { createFactCache } from "../src/lib/chain/factcache.js";
import { scoreMint } from "../src/lib/risk.js";
import { assessConfidence } from "../src/lib/report.js";
import { base58Encode } from "../src/lib/memo.js";
import { decodeMintExtensions, extensionNames } from "../src/lib/chain/tlv.js";
import { createStubTransport } from "./step2-stub.js";

const here = dirname(fileURLToPath(import.meta.url));
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const EPOCH = 500;

// --- raw account construction ----------------------------------------------

const pk = (fill) => Buffer.alloc(32, fill);
const pk58 = (fill) => base58Encode(pk(fill));

// PodCOption<Pubkey>: 32 bytes, all-zero = none (the real TLV layout,
// as in step 1's live PYUSD fixture).
function coptionPubkey(fill) {
  return fill === null ? Buffer.alloc(32) : pk(fill);
}

function transferFeeValue({ olderBps, newerBps = 250, authorityFill = 0x11 }) {
  const b = Buffer.alloc(108);
  coptionPubkey(authorityFill).copy(b, 0); // transferFeeConfigAuthority
  coptionPubkey(null).copy(b, 32); // withdrawWithheldAuthority = none
  b.writeBigUInt64LE(0n, 64); // withheldAmount
  b.writeBigUInt64LE(400n, 72); // older epoch
  b.writeBigUInt64LE(5000n, 80); // older maximumFee
  b.writeUInt16LE(olderBps, 88); // older bps
  b.writeBigUInt64LE(600n, 90); // newer epoch
  b.writeBigUInt64LE(9000n, 98); // newer maximumFee
  b.writeUInt16LE(newerBps, 106); // newer bps
  return b;
}

function scaledUiValue() {
  // CORRECTED 2026-11-27 (repair-scaledui): true live layout (AAPLx) —
  // 56-byte Pod: bare pubkey @0, multiplier f64 @32, ts i64 @40, new f64 @48.
  // The old 60-byte COption layout was factually wrong; the downstream
  // assertions on the decoded fact are unchanged. See
  // validation/deep-verify/repair-scaledui-log.md.
  const b = Buffer.alloc(56);
  pk(0x22).copy(b, 0);
  b.writeDoubleLE(2.5, 32);
  b.writeBigInt64LE(1234567890n, 40);
  b.writeDoubleLE(3.0, 48);
  return b;
}

function buildRawMint({ decimals = 2, entries = [] }) {
  const parts = [];
  for (const { typeId, value } of entries) {
    const head = Buffer.alloc(4);
    head.writeUInt16LE(typeId, 0);
    head.writeUInt16LE(value.length, 2);
    parts.push(head, value);
  }
  const tlv = Buffer.concat(parts);
  const buf = Buffer.alloc(166 + tlv.length);
  buf.writeBigUInt64LE(500000n, 36); // supply
  buf[44] = decimals;
  buf[45] = 1; // isInitialized
  buf[165] = 1; // account type: Mint
  tlv.copy(buf, 166);
  return buf;
}

// --- fixture mints -----------------------------------------------------------

const FEE_STATE = ({ olderBps }) => ({
  transferFeeConfigAuthority: pk58(0x11),
  withdrawWithheldAuthority: null,
  withheldAmount: "0",
  olderTransferFee: { epoch: "400", maximumFee: "5000", transferFeeBasisPoints: olderBps },
  newerTransferFee: { epoch: "600", maximumFee: "9000", transferFeeBasisPoints: 250 },
});

function parsed2022({ extensions }) {
  const info = {
    decimals: 2,
    freezeAuthority: null,
    isInitialized: true,
    mintAuthority: null,
    supply: "500000",
  };
  if (extensions !== undefined) info.extensions = extensions;
  return {
    lamports: 1461600,
    owner: TOKEN_2022,
    executable: false,
    rentEpoch: 0,
    space: 200,
    data: { program: "spl-token-2022", parsed: { info, type: "mint" }, space: 200 },
  };
}

function unparsed2022(rawBuf) {
  return {
    lamports: 1461600,
    owner: TOKEN_2022,
    executable: false,
    rentEpoch: 0,
    space: rawBuf.length,
    data: [rawBuf.toString("base64"), "base64"],
  };
}

const RAW_TLV_ONLY = buildRawMint({
  entries: [
    { typeId: 1, value: transferFeeValue({ olderBps: 100 }) },
    { typeId: 12, value: coptionPubkey(0x33) }, // permanentDelegate
    { typeId: 9, value: Buffer.alloc(0) }, // nonTransferable
  ],
});
const RAW_AGREE = buildRawMint({
  entries: [{ typeId: 1, value: transferFeeValue({ olderBps: 100 }) }],
});
const RAW_DISAGREE = buildRawMint({
  entries: [{ typeId: 1, value: transferFeeValue({ olderBps: 300 }) }],
});
const RAW_SCALED = buildRawMint({
  entries: [{ typeId: 25, value: scaledUiValue() }],
});

const MINTS = {
  FYKEVDRVdTwgJZEiLjdQvXqcfZrZKD9pKhSsAS9VJ8rz: {
    parsed: parsed2022({ extensions: undefined }), // parsed, but NO extension list
    raw: RAW_TLV_ONLY,
  },
  Agree11111111111111111111111111111111111111: {
    parsed: parsed2022({
      extensions: [{ extension: "transferFeeConfig", state: FEE_STATE({ olderBps: 100 }) }],
    }),
    raw: RAW_AGREE,
  },
  BfamoGnpdp1ygumsm1sf8Ere6N68MDQW6WpCYR8J3Am5: {
    parsed: parsed2022({
      extensions: [{ extension: "transferFeeConfig", state: FEE_STATE({ olderBps: 100 }) }],
    }),
    raw: RAW_DISAGREE,
  },
  EezqNPnG8nqgSBiNtLCdGA3sB7cKKUjGp6toRWS8ApGC: {
    parsed: unparsed2022(RAW_TLV_ONLY),
    raw: RAW_TLV_ONLY,
  },
  Ewyy26w9s7G8GHtJ1aCA58uFuv26b2PbY6Vdv1JBzoe9: {
    parsed: unparsed2022(Buffer.alloc(82)),
    raw: null, // base64 read returns no account
  },
  CGTSpj7W2PkMSMSo4HG4sj4iy9VsuaJrghkG9BQLP1bs: {
    parsed: parsed2022({ extensions: undefined }),
    raw: RAW_SCALED,
  },
};

function makeTlvResponder() {
  return async (method, params) => {
    switch (method) {
      case "getMultipleAccounts": {
        const [addresses, cfg] = params;
        return {
          context: { slot: 777 },
          value: addresses.map((a) => {
            const mint = MINTS[a];
            if (!mint) return null;
            if (cfg?.encoding === "base64") {
              return mint.raw
                ? {
                    lamports: 1461600,
                    owner: TOKEN_2022,
                    executable: false,
                    rentEpoch: 0,
                    space: mint.raw.length,
                    data: [mint.raw.toString("base64"), "base64"],
                  }
                : null;
            }
            return mint.parsed;
          }),
        };
      }
      case "getTokenLargestAccounts":
        return { context: { slot: 777 }, value: [] };
      case "getEpochInfo":
        return { epoch: EPOCH, slotIndex: 0, slotsInEpoch: 432000, absoluteSlot: 777, blockHeight: 1, transactionCount: 1 };
      case "getProgramAccounts":
        return [];
      default:
        throw new Error(`tlv stub: unexpected method ${method}`);
    }
  };
}

const roundsOf = () => {
  const rounds = [];
  return { rounds, onRound: (idx, methods) => rounds.push({ idx, methods }) };
};

// --- (a) fallback ------------------------------------------------------------

test("(a) parsed mint with NO extension list + raw present -> TLV facts, still 1 round", async () => {
  const transport = createStubTransport(makeTlvResponder());
  const { rounds, onRound } = roundsOf();
  const facts = await fetchGateFacts("FYKEVDRVdTwgJZEiLjdQvXqcfZrZKD9pKhSsAS9VJ8rz", { transport, onRound });

  assert.equal(rounds.length, 1);
  const ext = facts.extensions;
  assert.equal(ext.tlvFallback, true);
  assert.equal(ext.hasTransferFee, true);
  assert.equal(ext.effectiveFeeBasisPoints, 100); // epoch 500 < 600: older fee
  assert.equal(ext.scheduledFeeBasisPoints, 250);
  assert.equal(ext.transferFeeConfigAuthority, pk58(0x11));
  assert.equal(ext.hasPermanentDelegate, true);
  assert.equal(ext.nonTransferable, true);
  assert.equal(ext.extensionSourcesDisagree, undefined);
  assert.equal(scoreMint(facts).gate, "BLOCK"); // permanent delegate + non-transferable gates
});

test("(a2) unparsed account + raw present -> TLV facts; authorities stay unknown", async () => {
  const transport = createStubTransport(makeTlvResponder());
  const facts = await fetchGateFacts("EezqNPnG8nqgSBiNtLCdGA3sB7cKKUjGp6toRWS8ApGC", { transport });
  assert.equal(facts.mintAuthorityActive, null);
  assert.equal(facts.extensions.tlvFallback, true);
  assert.equal(facts.extensions.hasTransferFee, true);
  assert.equal(facts.extensions.effectiveFeeBasisPoints, 100);
  assert.equal(scoreMint(facts).gate, "BLOCK");
});

// --- (b) agreement -----------------------------------------------------------

test("(b) both present and agreeing -> no confidence hit, facts are the parsed ones", async () => {
  const transport = createStubTransport(makeTlvResponder());
  const facts = await fetchGateFacts("Agree11111111111111111111111111111111111111", { transport });
  const ext = facts.extensions;
  assert.equal(ext.extensionSourcesDisagree, undefined);
  assert.equal(ext.disputedExtensions, undefined);
  assert.equal(ext.tlvFallback, undefined);
  assert.equal(ext.hasTransferFee, true);
  assert.equal(ext.effectiveFeeBasisPoints, 100);
  assert.equal(ext.scheduledFeeBasisPoints, 250);
  assert.equal(ext.transferFeeConfigAuthority, pk58(0x11));
});

// --- (c) disagreement --------------------------------------------------------

test("(c) both present and disagreeing -> confidence hit recorded, jsonParsed wins, deterministic", async () => {
  const run = async () => {
    const transport = createStubTransport(makeTlvResponder());
    return fetchGateFacts("BfamoGnpdp1ygumsm1sf8Ere6N68MDQW6WpCYR8J3Am5", { transport });
  };
  const first = await run();
  const second = await run();
  const ext = first.extensions;
  assert.equal(ext.extensionSourcesDisagree, true);
  assert.deepEqual(ext.disputedExtensions, ["transferFeeConfig"]);
  assert.equal(ext.effectiveFeeBasisPoints, 100); // parsed (100) wins over TLV (300)
  assert.deepEqual(second.extensions, ext); // deterministic across runs
});

// --- (d) neither -------------------------------------------------------------

test("(d) neither parsed extensions nor raw -> phase-1 unknown handling, unknown never punishes", async () => {
  const transport = createStubTransport(makeTlvResponder());
  const facts = await fetchGateFacts("Ewyy26w9s7G8GHtJ1aCA58uFuv26b2PbY6Vdv1JBzoe9", { transport });
  assert.equal(facts.extensions, null);
  const verdict = scoreMint(facts);
  assert.equal(verdict.gate, null);
  assert.ok(verdict.flags.some((f) => f.key === "extensions-unknown"));
  assert.ok(
    assessConfidence(facts).reasons.some((r) => r.includes("Token-2022 extensions could not be read")),
  );
});

// --- scaled-UI fact ----------------------------------------------------------

test("scaled-UI-amount configuration is surfaced as an additive fact (TLV source)", async () => {
  const transport = createStubTransport(makeTlvResponder());
  const facts = await fetchGateFacts("CGTSpj7W2PkMSMSo4HG4sj4iy9VsuaJrghkG9BQLP1bs", { transport });
  assert.deepEqual(facts.scaledUiAmountConfig, {
    authority: pk58(0x22),
    multiplier: 2.5,
    newMultiplier: 3.0,
    newMultiplierEffectiveTimestamp: 1234567890,
  });
  assert.equal(facts.extensions.hasScaledUiAmount, true);
  assert.equal(facts.extensions.scaledUiAuthorityActive, true);
  // Frozen consumers unaffected: the scorer runs and sees no gate.
  assert.equal(scoreMint(facts).gate, null);
});

// --- fetchImmutableFacts resolution ------------------------------------------

test("fetchImmutableFacts now has TLV coverage: unparsed mint yields a cached extension bundle", async () => {
  const cache = createFactCache();
  const transport = createStubTransport(makeTlvResponder());
  const { rounds, onRound } = roundsOf();
  const first = await fetchImmutableFacts("EezqNPnG8nqgSBiNtLCdGA3sB7cKKUjGp6toRWS8ApGC", {
    transport,
    cache,
    onRound,
  });
  assert.equal(first.fromCache, false);
  assert.equal(rounds.length, 1); // the raw read rides the same single round
  assert.equal(first.bundle.decimals, 2);
  assert.equal(first.bundle.extensions.tlvFallback, true);
  assert.equal(first.bundle.extensions.hasTransferFee, true);

  const callsBefore = transport.calls.length;
  const second = await fetchImmutableFacts("EezqNPnG8nqgSBiNtLCdGA3sB7cKKUjGp6toRWS8ApGC", { transport, cache });
  assert.equal(second.fromCache, true);
  assert.equal(transport.calls.length, callsBefore);
  assert.equal(second.bundle.extensions.hasTransferFee, true);
});

// --- known-answer: step-1 PYUSD fixture --------------------------------------

test("known-answer: PYUSD raw account (step-1 fixture) decodes to its recorded extension facts", async () => {
  const fixture = JSON.parse(
    readFileSync(join(here, "fixtures", "step1", "tlv-pyusd.json"), "utf8"),
  );
  // The decoder's name list matches the recorded jsonParsed list.
  assert.deepEqual(extensionNames(decodeMintExtensions(fixture.base64)), fixture.jsonParsedExtensions);

  const raw = Buffer.from(fixture.base64, "base64");
  const mint = fixture.address;
  const respond = async (method, params) => {
    if (method === "getMultipleAccounts") {
      const cfg = params[1];
      const account =
        cfg?.encoding === "base64"
          ? { lamports: 1, owner: fixture.owner, executable: false, rentEpoch: 0, space: raw.length, data: [fixture.base64, "base64"] }
          : unparsed2022(raw); // endpoint without jsonParsed: the fallback case
      return { context: { slot: fixture.slot }, value: [account] };
    }
    if (method === "getTokenLargestAccounts") return { context: { slot: fixture.slot }, value: [] };
    if (method === "getEpochInfo") return { epoch: EPOCH, slotIndex: 0, slotsInEpoch: 432000, absoluteSlot: fixture.slot, blockHeight: 1, transactionCount: 1 };
    if (method === "getProgramAccounts") return [];
    throw new Error(`pyusd stub: unexpected method ${method}`);
  };
  const transport = createStubTransport(respond);
  const facts = await fetchGateFacts(mint, { transport });
  const ext = facts.extensions;
  assert.equal(ext.tlvFallback, true);
  assert.equal(ext.hasPermanentDelegate, true);
  // Known-answer subtlety: PYUSD's transferHook entry carries a ZERO
  // programId in the raw account (verified byte-for-byte in the
  // fixture), so the hook is inert and hasTransferHook is false —
  // exactly the conclusion the frozen extractor reaches on the
  // jsonParsed form (programId null). Its authority does decode.
  assert.equal(ext.hasTransferHook, false);
  assert.equal(ext.transferHookAuthority, "2apBGMsS6ti9RyF5TwQTDswXBWskiJP2LD4cUEDqYJjk");
  assert.equal(ext.transferHookProgramId, null);
  assert.equal(ext.hasConfidentialTransfer, true);
  assert.equal(ext.hasMintCloseAuthority, true);
  assert.equal(ext.hasTransferFee, true);
  // confidentialTransferFeeConfig is not in the frozen extractor's
  // known set, so it is honestly reported as unrecognised — the same
  // treatment the parsed path gives it.
  assert.ok(ext.unknownExtensions.includes("confidentialTransferFeeConfig"));
  assert.equal(scoreMint(facts).gate, "BLOCK"); // permanent delegate gate
});

// --- Repair regressions: LB-1 / LB-2 -----------------------------------------

function makePairResponder(pairs) {
  return async (method, params) => {
    switch (method) {
      case "getMultipleAccounts": {
        const [addresses, cfg] = params;
        return {
          context: { slot: 777 },
          value: addresses.map((a) => {
            const mint = pairs[a];
            if (!mint) return null;
            if (cfg?.encoding === "base64") {
              return mint.raw
                ? { lamports: 1461600, owner: TOKEN_2022, executable: false, rentEpoch: 0, space: mint.raw.length, data: [mint.raw.toString("base64"), "base64"] }
                : null;
            }
            return mint.parsed;
          }),
        };
      }
      case "getTokenLargestAccounts":
        return { context: { slot: 777 }, value: [] };
      case "getEpochInfo":
        return { epoch: EPOCH, slotIndex: 0, slotsInEpoch: 432000, absoluteSlot: 777, blockHeight: 1, transactionCount: 1 };
      case "getProgramAccounts":
        return [];
      default:
        throw new Error(`pair stub: unexpected method ${method}`);
    }
  };
}

test("LB-1 regression: bare 82-byte raw + missing parsed list -> NO tlvFallback marker (TLV recovered nothing)", async () => {
  const bare = Buffer.alloc(82);
  bare.writeBigUInt64LE(500000n, 36);
  bare[44] = 2;
  bare[45] = 1;
  const transport = createStubTransport(makePairResponder({
    BareRaw111111111111111111111111111111111111: { parsed: parsed2022({ extensions: undefined }), raw: bare },
  }));
  const facts = await fetchGateFacts("BareRaw111111111111111111111111111111111111", { transport });
  assert.equal(facts.extensions.tlvFallback, undefined);
  assert.equal(facts.extensions.hasPermanentDelegate, false);
  assert.equal(facts.extensions.hasMintCloseAuthority, false);
  assert.equal(facts.extensions.hasTransferFee, false);
});

test("LB-2 regression: jsonParsed closeAuthority state-key alias agrees with TLV — no disagreement marker", async () => {
  const raw = buildRawMint({ entries: [{ typeId: 3, value: coptionPubkey(0x44) }] }); // mintCloseAuthority
  const transport = createStubTransport(makePairResponder({
    B48pnjx176o3YvSMb6SECsPFc71LfeCcdMssHvK6Zebr: {
      parsed: parsed2022({
        extensions: [{ extension: "mintCloseAuthority", state: { closeAuthority: pk58(0x44) } }],
      }),
      raw,
    },
  }));
  const facts = await fetchGateFacts("B48pnjx176o3YvSMb6SECsPFc71LfeCcdMssHvK6Zebr", { transport });
  assert.equal(facts.extensions.hasMintCloseAuthority, true);
  assert.equal(facts.extensions.extensionSourcesDisagree, undefined);
  assert.equal(facts.extensions.disputedExtensions, undefined);
});

test("LB-2 regression: a one-extension value difference names ONLY that extension as disputed", async () => {
  const raw = buildRawMint({
    entries: [
      { typeId: 1, value: transferFeeValue({ olderBps: 300 }) }, // parsed says 100
      { typeId: 12, value: coptionPubkey(0x33) }, // permanentDelegate — agrees
    ],
  });
  const transport = createStubTransport(makePairResponder({
    FbcVwotKLDXEaGwpzjjVPM7PDn3KPL8ieHXo31UfnDV3: {
      parsed: parsed2022({
        extensions: [
          { extension: "transferFeeConfig", state: FEE_STATE({ olderBps: 100 }) },
          { extension: "permanentDelegate", state: { delegate: pk58(0x33) } },
        ],
      }),
      raw,
    },
  }));
  const facts = await fetchGateFacts("FbcVwotKLDXEaGwpzjjVPM7PDn3KPL8ieHXo31UfnDV3", { transport });
  assert.equal(facts.extensions.extensionSourcesDisagree, true);
  assert.deepEqual(facts.extensions.disputedExtensions, ["transferFeeConfig"]);
  assert.equal(facts.extensions.effectiveFeeBasisPoints, 100); // parsed still wins
  assert.equal(facts.extensions.hasPermanentDelegate, true);
});

// --- Repair regressions: repair-tlvswitch (batchfetch switch ids) -----------
// Appended 2026-11-28. The tlv.js registry correction (scaled 25, pausable 26,
// confidentialMintBurn 24) had not been mirrored in batchfetch.js
// tlvEntryToParsed, which still switched on the old ids 24/25. These tests
// pin the fallback path against the corrected ids. No existing test edited.

function pausableValue({ authorityFill = 0x44, paused = true } = {}) {
  const b = Buffer.alloc(33);
  coptionPubkey(authorityFill).copy(b, 0); // Pod pubkey @0
  b[32] = paused ? 1 : 0; // paused u8 @32
  return b;
}

test("repair-tlvswitch: fallback pausable entry (type 26, paused) -> transfersPaused + authority active, gate BLOCKs", async () => {
  const raw = buildRawMint({ entries: [{ typeId: 26, value: pausableValue({ paused: true }) }] });
  const transport = createStubTransport(makePairResponder({
    Hmn8wQyUpPnRhuAXodx6Pqrhzk2Hr5DicBC6bzMX5Agb: { parsed: parsed2022({ extensions: undefined }), raw },
  }));
  const facts = await fetchGateFacts("Hmn8wQyUpPnRhuAXodx6Pqrhzk2Hr5DicBC6bzMX5Agb", { transport });
  assert.equal(facts.extensions.tlvFallback, true);
  assert.equal(facts.extensions.hasPausableConfig, true);
  assert.equal(facts.extensions.pausableAuthorityActive, true);
  assert.equal(facts.extensions.transfersPaused, true);
  const verdict = scoreMint(facts);
  assert.equal(verdict.gate, "BLOCK");
  assert.ok(verdict.gatesFired.includes("transfersPaused"));
});

test("repair-tlvswitch: fallback live AAPLx account -> pausable/scaled facts match recorded jsonParsed ground truth", async () => {
  const fixture = JSON.parse(
    readFileSync(join(here, "fixtures", "step1", "tlv-aaplx-scaledui.json"), "utf8"),
  );
  const raw = Buffer.from(fixture.base64, "base64");
  const transport = createStubTransport(makePairResponder({
    [fixture.address]: { parsed: parsed2022({ extensions: undefined }), raw },
  }));
  const facts = await fetchGateFacts(fixture.address, { transport });
  assert.equal(facts.extensions.tlvFallback, true);
  // Live pausableConfig (type 26, 33 bytes): authority
  // JDq14BWvqCRFNu1krb12bcRpbGtJZ1FLEakMw6FdxJNs active, paused byte 0.
  assert.equal(facts.extensions.hasPausableConfig, true);
  assert.equal(facts.extensions.pausableAuthorityActive, true);
  assert.equal(facts.extensions.transfersPaused, false);
  // Live scaledUiAmountConfig (type 25) still translates on the same path.
  assert.equal(facts.extensions.hasScaledUiAmount, true);
  assert.equal(facts.extensions.scaledUiAuthorityActive, true);
  assert.deepEqual(facts.scaledUiAmountConfig, {
    authority: fixture.jsonParsedScaledUiAmountConfig.authority,
    multiplier: fixture.jsonParsedScaledUiAmountConfig.multiplier,
    newMultiplier: fixture.jsonParsedScaledUiAmountConfig.newMultiplier,
    newMultiplierEffectiveTimestamp: fixture.jsonParsedScaledUiAmountConfig.newMultiplierEffectiveTimestamp,
  });
});

test("repair-tlvswitch: fallback scaled entry (type 25) still translates, with no spurious paused state", async () => {
  const raw = buildRawMint({ entries: [{ typeId: 25, value: scaledUiValue() }] });
  const transport = createStubTransport(makePairResponder({
    EVAXji1QFNPMafbagnAHAQPKoJxhWCFu4edccUj4JQWL: { parsed: parsed2022({ extensions: undefined }), raw },
  }));
  const facts = await fetchGateFacts("EVAXji1QFNPMafbagnAHAQPKoJxhWCFu4edccUj4JQWL", { transport });
  assert.equal(facts.extensions.tlvFallback, true);
  assert.equal(facts.extensions.hasScaledUiAmount, true);
  assert.equal(facts.extensions.scaledUiAuthorityActive, true);
  assert.equal(facts.extensions.hasPausableConfig, false);
  assert.equal(facts.extensions.transfersPaused, false);
  assert.deepEqual(facts.scaledUiAmountConfig, {
    authority: pk58(0x22),
    multiplier: 2.5,
    newMultiplier: 3.0,
    newMultiplierEffectiveTimestamp: 1234567890,
  });
  assert.equal(scoreMint(facts).gate, null);
});

test("repair-tlvswitch: raw type 24 (confidentialMintBurn) is NOT misread as scaled-UI", async () => {
  // A 56-byte scaled-shaped payload under id 24 must not produce any
  // scaled-UI fact: id 24 is confidentialMintBurn in the corrected registry.
  const raw = buildRawMint({ entries: [{ typeId: 24, value: scaledUiValue() }] });
  const transport = createStubTransport(makePairResponder({
    ixgvYJqDjYYHy8jcjaVnkN5KiSEYJS5ww2zWkXDeg7J: { parsed: parsed2022({ extensions: undefined }), raw },
  }));
  const facts = await fetchGateFacts("ixgvYJqDjYYHy8jcjaVnkN5KiSEYJS5ww2zWkXDeg7J", { transport });
  assert.equal(facts.extensions.hasScaledUiAmount, false);
  assert.equal(facts.extensions.scaledUiAuthorityActive, false);
  assert.equal(facts.scaledUiAmountConfig, null);
  assert.equal(facts.extensions.hasPausableConfig, false);
  assert.ok(facts.extensions.unknownExtensions.includes("confidentialMintBurn"));
});
