// Shared stub fixtures for the step-2 tests. NOT a test file.
//
// One responder serves both layers under test:
//   - the new batched layer, through createStubTransport (records every
//     method call and the wave/round it was issued in), and
//   - the frozen fetchMintFacts, through a stubbed global fetch
//     (installed by the parity test), which calls the same responder.

import { base58Encode } from "../src/lib/memo.js";

export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const RAYDIUM_AMM_V4_PROGRAM_ID = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";

export const MINT_CLASSIC = "H2TsZTujPoUDRiwymdwRgyZYu6YTwSMnveW3kmENDYHb";
export const MINT_2022 = "b7WLYJreorgiV7yy1n5wPbzm2zgB8ooiCzSWarm1seN";
export const SLOT = 777;
export const EPOCH = 500;

const statusB64 = (status) =>
  Buffer.from([status, 0, 0, 0, 0, 0, 0, 0]).toString("base64");

function classicMintAccount() {
  return {
    lamports: 1461600,
    owner: TOKEN_PROGRAM_ID,
    executable: false,
    rentEpoch: 0,
    space: 82,
    data: {
      program: "spl-token",
      parsed: {
        info: {
          decimals: 6,
          freezeAuthority: null,
          isInitialized: true,
          mintAuthority: null,
          supply: "1000000",
        },
        type: "mint",
      },
      space: 82,
    },
  };
}

// The fee authority's pubkey bytes; the parsed fixture below carries
// their base58 form, and the raw fixture carries the bytes, so the two
// encodings of the same account agree by construction.
const FEE_AUTH_BYTES = Buffer.alloc(32, 0x2a);
const FEE_AUTH = base58Encode(FEE_AUTH_BYTES);

function fee2022MintAccount() {
  return {
    lamports: 1461600,
    owner: TOKEN_2022_PROGRAM_ID,
    executable: false,
    rentEpoch: 0,
    space: 82,
    data: {
      program: "spl-token-2022",
      parsed: {
        info: {
          decimals: 2,
          freezeAuthority: null,
          isInitialized: true,
          mintAuthority: "Auth111111111111111111111111111111111111111",
          supply: "500000",
          extensions: [
            {
              extension: "transferFeeConfig",
              state: {
                transferFeeConfigAuthority: FEE_AUTH,
                withdrawWithheldAuthority: null,
                withheldAmount: "0",
                olderTransferFee: { epoch: "400", maximumFee: "5000", transferFeeBasisPoints: 100 },
                newerTransferFee: { epoch: "600", maximumFee: "9000", transferFeeBasisPoints: 250 },
              },
            },
          ],
        },
        type: "mint",
      },
      space: 82,
    },
  };
}

function tokenAccount(owner) {
  return {
    lamports: 2039280,
    owner: TOKEN_PROGRAM_ID,
    executable: false,
    rentEpoch: 0,
    space: 165,
    data: {
      program: "spl-token",
      parsed: { info: { owner, amount: "0" }, type: "account" },
      space: 165,
    },
  };
}

const LARGEST = {
  [MINT_CLASSIC]: [
    { address: "Acct111111111111111111111111111111111111111", amount: "400000", decimals: 6, uiAmount: 0.4 },
    { address: "Acct222222222222222222222222222222222222222", amount: "300000", decimals: 6, uiAmount: 0.3 },
    { address: "Acct333333333333333333333333333333333333333", amount: "100000", decimals: 6, uiAmount: 0.1 },
  ],
  [MINT_2022]: [
    { address: "AcctB11111111111111111111111111111111111111", amount: "250000", decimals: 2, uiAmount: 2500 },
  ],
};

const OWNERS = {
  Acct111111111111111111111111111111111111111: "Owner11111111111111111111111111111111111111",
  Acct222222222222222222222222222222222222222: "Owner22222222222222222222222222222222222222",
  Acct333333333333333333333333333333333333333: "Owner11111111111111111111111111111111111111",
  AcctB11111111111111111111111111111111111111: "OwnerB1111111111111111111111111111111111111",
};

function rawMintDataBase64() {
  const buf = Buffer.alloc(82);
  buf.writeBigUInt64LE(1000000n, 36);
  buf[44] = 6;
  buf[45] = 1;
  return buf.toString("base64");
}

// The 2022 fixture's raw account: a faithful padded mint whose TLV
// region encodes exactly the transferFeeConfig its parsed form
// reports (108-byte Pod layout), so the phase-2 cross-check sees two
// encodings of the SAME account and agrees.
function raw2022MintDataBase64() {
  const fee = Buffer.alloc(108);
  FEE_AUTH_BYTES.copy(fee, 0); // transferFeeConfigAuthority
  // withdrawWithheldAuthority: all-zero = none (@32..64)
  fee.writeBigUInt64LE(0n, 64); // withheldAmount
  fee.writeBigUInt64LE(400n, 72); // older epoch
  fee.writeBigUInt64LE(5000n, 80); // older maximumFee
  fee.writeUInt16LE(100, 88); // older bps
  fee.writeBigUInt64LE(600n, 90); // newer epoch
  fee.writeBigUInt64LE(9000n, 98); // newer maximumFee
  fee.writeUInt16LE(250, 106); // newer bps
  const head = Buffer.alloc(4);
  head.writeUInt16LE(1, 0); // type: transferFeeConfig
  head.writeUInt16LE(fee.length, 2);
  const buf = Buffer.alloc(166 + 4 + fee.length);
  buf.writeBigUInt64LE(500000n, 36);
  buf[44] = 2;
  buf[45] = 1;
  buf[165] = 1; // account type: Mint
  head.copy(buf, 166);
  fee.copy(buf, 170);
  return buf.toString("base64");
}

/**
 * The fixture responder: (method, params) -> RPC result.
 * `overrides` may replace a method's behaviour (e.g. to make a call
 * fail): map of method -> (params) => result | throws.
 */
export function makeResponder(overrides = {}) {
  return async function respond(method, params) {
    if (overrides[method]) return overrides[method](params);
    switch (method) {
      case "getAccountInfo": {
        const mint = params[0];
        const value =
          mint === MINT_CLASSIC ? classicMintAccount()
          : mint === MINT_2022 ? fee2022MintAccount()
          : null;
        return { context: { slot: SLOT }, value };
      }
      case "getMultipleAccounts": {
        const [addresses, cfg] = params;
        if (cfg?.encoding === "base64") {
          return {
            context: { slot: SLOT },
            value: addresses.map((a) =>
              a === MINT_CLASSIC || a === MINT_2022
                ? {
                    lamports: 1461600,
                    owner: a === MINT_CLASSIC ? TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID,
                    executable: false,
                    rentEpoch: 0,
                    space: 82,
                    data: [a === MINT_2022 ? raw2022MintDataBase64() : rawMintDataBase64(), "base64"],
                  }
                : null,
            ),
          };
        }
        return {
          context: { slot: SLOT },
          value: addresses.map((a) => {
            if (a === MINT_CLASSIC) return classicMintAccount();
            if (a === MINT_2022) return fee2022MintAccount();
            if (OWNERS[a]) return tokenAccount(OWNERS[a]);
            return null;
          }),
        };
      }
      case "getTokenSupply": {
        // Served ONLY so the frozen layer can run in the parity test.
        // The batched layer must never ask for it (asserted in tests).
        const mint = params[0];
        return mint === MINT_2022
          ? { context: { slot: SLOT }, value: { amount: "500000", decimals: 2, uiAmount: 5000 } }
          : { context: { slot: SLOT }, value: { amount: "1000000", decimals: 6, uiAmount: 1 } };
      }
      case "getTokenLargestAccounts": {
        return { context: { slot: SLOT }, value: LARGEST[params[0]] ?? [] };
      }
      case "getEpochInfo": {
        return {
          epoch: EPOCH,
          slotIndex: 0,
          slotsInEpoch: 432000,
          absoluteSlot: SLOT,
          blockHeight: 1,
          transactionCount: 1,
        };
      }
      case "getProgramAccounts": {
        const [programId, cfg] = params;
        const offset = cfg?.filters?.find((f) => f.memcmp)?.memcmp?.offset;
        if (programId === RAYDIUM_AMM_V4_PROGRAM_ID && offset === 400) {
          // One live Raydium pool for the classic mint only: the GPA
          // filter bytes carry the mint, so dispatch on them.
          const mintBytes = cfg.filters[0].memcmp.bytes;
          if (mintBytes === MINT_CLASSIC) {
            return [
              {
                pubkey: "Pool111111111111111111111111111111111111111",
                account: {
                  lamports: 1,
                  owner: RAYDIUM_AMM_V4_PROGRAM_ID,
                  executable: false,
                  rentEpoch: 0,
                  space: 8,
                  data: [statusB64(6), "base64"],
                },
              },
            ];
          }
        }
        return [];
      }
      case "getSignaturesForAddress": {
        return [];
      }
      default:
        throw new Error(`stub: unexpected method ${method}`);
    }
  };
}

/**
 * A transport stub that records every call and the wave it arrived in.
 * A new wave starts when a call arrives while no earlier call is still
 * in flight — which is exactly how the batched layer issues rounds
 * (all calls of a round start in one tick; the next round starts only
 * after the previous round's promises settle).
 */
export function createStubTransport(respond) {
  const calls = [];
  let wave = 0;
  let pending = 0;
  let anyCall = false;
  return {
    calls,
    get waveCount() {
      return calls.length === 0 ? 0 : Math.max(...calls.map((c) => c.wave)) + 1;
    },
    methods() {
      return calls.map((c) => c.method);
    },
    async call(method, params) {
      if (anyCall && pending === 0) wave += 1;
      anyCall = true;
      pending += 1;
      calls.push({ method, params, wave });
      try {
        return await respond(method, params);
      } finally {
        pending -= 1;
      }
    },
  };
}
