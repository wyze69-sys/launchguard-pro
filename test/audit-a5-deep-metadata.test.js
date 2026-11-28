// Part A5 regression tests (#7, #11, #12, #22).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  deriveMetadataAddress,
  parseMetadataAccount,
  checkSocialLink,
  fetchMetadataFacts,
  METAPLEX_METADATA_PROGRAM_ID,
} from "../src/lib/checks/metadata.js";
import {
  buildSharedFundingReport,
  fetchFirstSlotConcentration,
} from "../src/lib/checks/deep.js";
import {
  deriveBondingCurveAddress,
  PUMP_CURVE_DISCRIMINATOR,
  PUMP_PROGRAM_ID,
  VENUES,
} from "../src/lib/chain/layouts.js";
import { base58Encode, base58Decode } from "../src/lib/memo.js";

const execFileAsync = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

const pk = (b) => base58Encode(Buffer.alloc(32, b));
const MINT = pk(0x77);
const UPDATE_AUTH = pk(0xaa);
const CREATOR = pk(0xcc);
const BUYER = pk(0xb1);
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const PUMP_MINT = "B9CrpCNzNHMv15yTUmezbd2DZQppZcB6n36MWU6pump";

const RAYDIUM_AMM_V4_AUTH = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1";
const RAYDIUM_CPMM_AUTH = "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL";

function strField(s) {
  const body = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([len, body]);
}

function metaplexMetadataAccount({ updateAuthority = UPDATE_AUTH, uri = "https://example.com/meta.json", isMutable = true } = {}) {
  return Buffer.concat([
    Buffer.from([4]),
    updateAuthority ? Buffer.from(base58Decode(updateAuthority)) : Buffer.alloc(32, 0),
    Buffer.from(base58Decode(MINT)),
    strField("Test Token"),
    strField("TEST"),
    strField(uri),
    Buffer.from([0, 0]),
    Buffer.from([0]),
    Buffer.from([0]),
    Buffer.from([isMutable ? 1 : 0]),
  ]);
}

function curveBase64({ creator = CREATOR, supply = 1000000000000000n } = {}) {
  const buf = Buffer.alloc(166, 0);
  Buffer.from(PUMP_CURVE_DISCRIMINATOR, "hex").copy(buf, 0);
  buf.writeBigUInt64LE(supply, 40);
  Buffer.from(base58Decode(creator)).copy(buf, 49);
  return buf.toString("base64");
}

function createIx(mint) {
  const data = Buffer.concat([Buffer.from("e929e42e25d6e8f4", "hex"), Buffer.alloc(10)]).toString("base64");
  return { programId: PUMP_PROGRAM_ID, accounts: [mint, CREATOR], data };
}

function raydiumAmmV4PoolBase64({ coinVault, pcVault, coinMint, pcMint, lpMint }) {
  const layout = VENUES["raydium-amm-v4"];
  const buf = Buffer.alloc(layout.accountSize, 0);
  buf.writeBigUInt64LE(6n, 0); // active status = 6
  Buffer.from(base58Decode(coinVault)).copy(buf, layout.fields.poolCoinTokenAccount);
  Buffer.from(base58Decode(pcVault)).copy(buf, layout.fields.poolPcTokenAccount);
  Buffer.from(base58Decode(coinMint)).copy(buf, layout.fields.coinMint);
  Buffer.from(base58Decode(pcMint)).copy(buf, layout.fields.pcMint);
  Buffer.from(base58Decode(lpMint)).copy(buf, layout.fields.lpMint);
  return buf.toString("base64");
}

test("#7: Metaplex isMutable=false with non-null updateAuthority is immutable and headline cites isMutable flag", async () => {
  const raw = metaplexMetadataAccount({ updateAuthority: UPDATE_AUTH, isMutable: false });
  const parsed = parseMetadataAccount(raw);
  assert.equal(parsed.isMutable, false);
  assert.equal(parsed.updateAuthority, UPDATE_AUTH);
  assert.equal(parsed.metadataMutable, false);

  const transport = {
    async call(method, params) {
      if (method !== "getAccountInfo") throw new Error(`unexpected ${method}`);
      if (params[0] === deriveMetadataAddress(MINT)) {
        return { value: { owner: METAPLEX_METADATA_PROGRAM_ID, data: [raw.toString("base64"), "base64"] } };
      }
      return { value: { owner: TOKEN_PROGRAM, data: [Buffer.alloc(82).toString("base64"), "base64"] } };
    },
  };
  const facts = await fetchMetadataFacts({ transport, mint: MINT, checkSocials: false });
  assert.equal(facts.metadataMutable, false);
  assert.equal(facts.signalCandidate.status, "evaluated-no-signal");
  assert.match(facts.headline, /isMutable/i);
  assert.doesNotMatch(facts.headline, /update authority is revoked/i);
});

test("#22(a): collectLinks reads top-level twitter/telegram/discord keys (pump.fun schema)", async () => {
  const raw = metaplexMetadataAccount();
  const transport = {
    async call(method, params) {
      if (params[0] === deriveMetadataAddress(MINT)) {
        return { value: { owner: METAPLEX_METADATA_PROGRAM_ID, data: [raw.toString("base64"), "base64"] } };
      }
      return { value: { owner: TOKEN_PROGRAM, data: [Buffer.alloc(82).toString("base64"), "base64"] } };
    },
  };
  const fetchImpl = async (url) => {
    if (url === "https://example.com/meta.json") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          name: "PumpCoin",
          symbol: "PUMP",
          twitter: "https://x.com/pumpcoin",
          telegram: "https://t.me/pumpcoin",
          discord: "https://discord.gg/pumpcoin",
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const facts = await fetchMetadataFacts({ transport, mint: MINT, fetchImpl });
  assert.equal(facts.socials.status, "checked");
  assert.deepEqual(
    facts.socials.links.map((l) => l.kind).sort(),
    ["discord", "telegram", "twitter"],
  );
});

test("#22(b): off-chain metadata and social fetches honor timeout via AbortController signal", { timeout: 500 }, async () => {
  const seenSignals = [];
  const hangingFetch = (_url, opts = {}) => new Promise((_, reject) => {
    seenSignals.push(opts.signal);
    if (opts.signal) {
      if (opts.signal.aborted) reject(new Error("aborted"));
      opts.signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
    }
  });

  const socialRes = await checkSocialLink(hangingFetch, { url: "https://x.com/hang", kind: "twitter" }, { timeoutMs: 25 });
  assert.equal(socialRes.status, "unknown");
  assert.ok(seenSignals[0] instanceof AbortSignal);

  const raw = metaplexMetadataAccount();
  const transport = {
    async call(_m, params) {
      if (params[0] === deriveMetadataAddress(MINT)) {
        return { value: { owner: METAPLEX_METADATA_PROGRAM_ID, data: [raw.toString("base64"), "base64"] } };
      }
      return { value: { owner: TOKEN_PROGRAM, data: [Buffer.alloc(82).toString("base64"), "base64"] } };
    },
  };
  const facts = await fetchMetadataFacts({ transport, mint: MINT, fetchImpl: hangingFetch, timeoutMs: 25 });
  assert.equal(facts.socials.status, "metadata-json-unreadable");
  assert.ok(seenSignals[1] instanceof AbortSignal);
});

test("#11(a): U6 returns status truncated with null creationSlot when bonding-curve signatures truncate", async () => {
  const curveAddr = deriveBondingCurveAddress(PUMP_MINT).address;
  let beforeCounter = 0;
  const fullPage = () => Array.from({ length: 1000 }, (_, i) => ({
    signature: `sig-${beforeCounter++}-${i}`,
    slot: 50000 - beforeCounter,
    err: null,
  }));
  const t = {
    async call(method, params) {
      if (method === "getAccountInfo" && params[0] === curveAddr) {
        return { value: { owner: PUMP_PROGRAM_ID, data: [curveBase64(), "base64"] } };
      }
      if (method === "getSignaturesForAddress") return fullPage();
      if (method === "getTransaction") {
        throw new Error("should not fabricate creationSlot from truncated signature walk");
      }
      throw new Error(`unexpected ${method}`);
    },
  };

  const res = await fetchFirstSlotConcentration({ transport: t, mint: PUMP_MINT, paceMs: 0 });
  assert.equal(res.status, "truncated");
  assert.equal(res.creationSlot, null);
  assert.deepEqual(res.firstSlotOver5Pct, []);
  assert.equal(res.coverage.truncated, true);
  assert.equal(res.signalCandidate.status, "not-available");
});

test("#11(b): non-pump oldest transaction does not poison U6 creation latch before pump creation tx", async () => {
  const curveAddr = deriveBondingCurveAddress(PUMP_MINT).address;
  const sigs = [
    { signature: "create-tx", slot: 100, err: null },
    { signature: "pre-dust-tx", slot: 90, err: null }, // oldest in list, NON-pump
  ];
  const preDustTx = {
    slot: 90,
    blockTime: 1700000090,
    transaction: {
      message: {
        accountKeys: [{ pubkey: pk(0xd1) }],
        instructions: [{ programId: SYSTEM_PROGRAM, program: "system", parsed: { type: "transfer", info: { source: pk(0xd1), destination: curveAddr, lamports: 1 } } }],
      },
    },
    meta: { innerInstructions: [], preTokenBalances: [], postTokenBalances: [] },
  };
  const creationTx = {
    slot: 100,
    blockTime: 1700000100,
    transaction: {
      message: { accountKeys: [{ pubkey: CREATOR }], instructions: [createIx(PUMP_MINT)] },
    },
    meta: {
      innerInstructions: [],
      preTokenBalances: [],
      postTokenBalances: [
        { accountIndex: 1, mint: PUMP_MINT, owner: BUYER, uiTokenAmount: { amount: "60000000000000", decimals: 6 } },
        { accountIndex: 2, mint: PUMP_MINT, owner: curveAddr, uiTokenAmount: { amount: "940000000000000", decimals: 6 } },
      ],
    },
  };
  const t = {
    async call(method, params) {
      if (method === "getAccountInfo" && params[0] === curveAddr) {
        return { value: { owner: PUMP_PROGRAM_ID, data: [curveBase64(), "base64"] } };
      }
      if (method === "getSignaturesForAddress") return sigs;
      if (method === "getTransaction") return params[0] === "pre-dust-tx" ? preDustTx : creationTx;
      throw new Error(`unexpected ${method}`);
    },
  };

  const res = await fetchFirstSlotConcentration({ transport: t, mint: PUMP_MINT, paceMs: 0 });
  assert.equal(res.status, "observed");
  assert.equal(res.creationSlot, 100);
  assert.equal(res.firstSlotOver5Pct.length, 1);
  assert.equal(res.firstSlotOver5Pct[0].buyer, BUYER);
});

test("#12: PROGRAM_OWNERS fallback excludes immutable Raydium authority PDAs and CLI runDeepScan passes discovered venues into U3", async () => {
  // 1) Unit fallback without venues: Raydium AMM v4 & CPMM authority PDAs must never be walked.
  const walkedAddresses = [];
  const report = await buildSharedFundingReport({
    transport: {
      async call(method, params) {
        if (method === "getAccountInfo") return { value: null };
        if (method === "getSignaturesForAddress") {
          walkedAddresses.push(params[0]);
          return [];
        }
        throw new Error(`unexpected ${method}`);
      },
    },
    mint: MINT,
    holderAccounts: [
      { address: pk(0x01), owner: RAYDIUM_AMM_V4_AUTH, amount: "500" },
      { address: pk(0x02), owner: RAYDIUM_CPMM_AUTH, amount: "300" },
    ],
    supplyRaw: "1000",
    paceMs: 0,
  });
  assert.deepEqual(walkedAddresses, [], `immutable Raydium authority PDAs must not be walked: ${walkedAddresses}`);
  assert.equal(report.excluded.length, 2);

  // 2) Full CLI scan --deep discovery test: pool's pcVault is owned by CUSTOM_VAULT_AUTH
  //    (NOT in PROGRAM_OWNERS), so ONLY passing scanVenues() into buildSharedFundingReport avoids walking it.
  const POOL_ADDR = pk(0x50);
  const COIN_VAULT = pk(0x51);
  const PC_VAULT = pk(0x52);
  const LP_MINT = pk(0x53);
  const WSOL_MINT = "So11111111111111111111111111111111111111112";
  const CUSTOM_VAULT_AUTH = pk(0x54); // simulates arbitrary vault owner discovered via venues.pools[].vaults
  const PLAIN_WALLET = pk(0x55);
  const POOL_B64 = raydiumAmmV4PoolBase64({
    coinVault: COIN_VAULT,
    pcVault: PC_VAULT,
    coinMint: MINT,
    pcMint: WSOL_MINT,
    lpMint: LP_MINT,
  });

  const cliWalked = [];
  const mintB64 = Buffer.alloc(82, 0);
  mintB64.writeBigUInt64LE(1000n, 36);
  mintB64[44] = 6;
  mintB64[45] = 1;

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const { method, params } = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      let result = null;
      if (method === "getMultipleAccounts") {
        const [addrs, cfg] = params;
        if (cfg?.encoding === "base64") {
          result = {
            context: { slot: 10 },
            value: addrs.map((a) => (a === MINT ? { lamports: 1, owner: TOKEN_PROGRAM, data: [mintB64.toString("base64"), "base64"] } : null)),
          };
        } else {
          result = {
            context: { slot: 10 },
            value: addrs.map((a) => {
              if (a === MINT) {
                return { lamports: 1, owner: TOKEN_PROGRAM, data: { parsed: { type: "mint", info: { supply: "1000", decimals: 6, isInitialized: true, mintAuthority: null, freezeAuthority: null } } } };
              }
              if (a === COIN_VAULT) return { lamports: 1, owner: TOKEN_PROGRAM, data: { parsed: { type: "account", info: { owner: CUSTOM_VAULT_AUTH, amount: "600" } } } };
              if (a === PLAIN_WALLET) return { lamports: 1, owner: TOKEN_PROGRAM, data: { parsed: { type: "account", info: { owner: PLAIN_WALLET, amount: "100" } } } };
              return null;
            }),
          };
        }
      } else if (method === "getTokenLargestAccounts") {
        result = {
          context: { slot: 10 },
          value: [
            { address: COIN_VAULT, amount: "600", decimals: 6 },
            { address: PLAIN_WALLET, amount: "100", decimals: 6 },
          ],
        };
      } else if (method === "getProgramAccounts") {
        const [progId] = params;
        result = progId === VENUES["raydium-amm-v4"].programId
          ? [{ pubkey: POOL_ADDR, account: { owner: progId, lamports: 1, data: [POOL_B64, "base64"] } }]
          : [];
      } else if (method === "getAccountInfo") {
        const addr = params[0];
        if (addr === POOL_ADDR) result = { context: { slot: 10 }, value: { owner: VENUES["raydium-amm-v4"].programId, lamports: 1, data: [POOL_B64, "base64"] } };
        else if (addr === COIN_VAULT) result = { context: { slot: 10 }, value: { owner: TOKEN_PROGRAM, lamports: 1, data: { parsed: { type: "account", info: { owner: CUSTOM_VAULT_AUTH, mint: MINT, tokenAmount: { amount: "600" } } } } } };
        else if (addr === PC_VAULT) result = { context: { slot: 10 }, value: { owner: TOKEN_PROGRAM, lamports: 1, data: { parsed: { type: "account", info: { owner: CUSTOM_VAULT_AUTH, mint: WSOL_MINT, tokenAmount: { amount: "1000000" } } } } } };
        else if (addr === MINT) result = { context: { slot: 10 }, value: { owner: TOKEN_PROGRAM, lamports: 1, data: { parsed: { type: "mint", info: { supply: "1000", decimals: 6 } } } } };
        else result = { context: { slot: 10 }, value: null };
      } else if (method === "getSignaturesForAddress") {
        cliWalked.push(params[0]);
        result = [];
      } else if (method === "getEpochInfo") {
        result = { epoch: 1, slotIndex: 0, slotsInEpoch: 1000, absoluteSlot: 10 };
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const { stdout } = await execFileAsync(process.execPath, [CLI, "scan", MINT, "--deep"], {
      env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint },
    });
    const out = JSON.parse(stdout);
    assert.ok(!cliWalked.includes(CUSTOM_VAULT_AUTH), `vault owner from discovered pool must not be walked by U3: walked=${cliWalked}`);
    assert.ok(out.deep.fundingCluster.excluded.some((e) => e.owner === CUSTOM_VAULT_AUTH));
  } finally {
    server.close();
  }
});
