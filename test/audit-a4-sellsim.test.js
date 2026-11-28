// Part A4 regression tests (#6, #9, #20).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  readRestrictionCorroboration,
  classifyFlowFailure,
  runRoundTripSimulation,
  deriveAta,
  SOL_MINT,
  TOKEN_PROGRAM_ID,
  JUPITER_PROGRAM_ID,
} from "../src/lib/checks/sellsim.js";
import { base58Encode, base58Decode } from "../src/lib/memo.js";

const execFileAsync = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

const MINT = base58Encode(Buffer.alloc(32, 0x21));
const PAUSE_AUTH = base58Encode(Buffer.alloc(32, 0x22));
const HOLDER_OWNER = base58Encode(Buffer.alloc(32, 0x23));
const HOLDER_ADDR = deriveAta(HOLDER_OWNER, MINT, TOKEN_PROGRAM_ID);
const PRE_AMT = 10_000_000n;
const RECEIPT = 500_000n;
const BUY_IN = "1000000";
const PRE_LAMPORTS = 10_000_000n;

function minimalTx(programId = JUPITER_PROGRAM_ID) {
  const prog = base58Decode(programId);
  const payer = new Uint8Array(32).fill(7);
  const keys = [payer, prog];
  const sv = (n) => {
    const o = [];
    let r = n;
    for (;;) {
      const b = r & 0x7f;
      r >>= 7;
      if (r === 0) { o.push(b); break; }
      o.push(b | 0x80);
    }
    return o;
  };
  const parts = [
    Uint8Array.from(sv(1)), new Uint8Array(64),
    Uint8Array.from([1, 0, 1]),
    Uint8Array.from(sv(keys.length)), ...keys, new Uint8Array(32),
    Uint8Array.from(sv(1)), Uint8Array.from([1]), Uint8Array.from(sv(0)), Uint8Array.from(sv(1)), Uint8Array.from([0]),
  ];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return Buffer.from(out).toString("base64");
}

function tokenAcct(amount) {
  return {
    data: { parsed: { info: { tokenAmount: { amount: String(amount) } } } },
    executable: false,
    lamports: 2039280,
    owner: TOKEN_PROGRAM_ID,
    rentEpoch: 0,
  };
}

function makeRtHarness({ wsolPreMode, wsolPreAmount = "500000", wsolPostAmount, ownerPostLamports }) {
  let simIdx = 0;
  const sims = [
    {
      context: { slot: 100 },
      value: { err: null, logs: [], unitsConsumed: 5000, accounts: [tokenAcct(PRE_AMT + RECEIPT)] },
    },
    {
      context: { slot: 101 },
      value: {
        err: null,
        logs: [],
        unitsConsumed: 200000,
        fee: 5000,
        accounts: [
          tokenAcct(PRE_AMT), // buy credited +RECEIPT to pre=PRE_AMT -> sell leaves PRE_AMT (Wait: pre_raw=PRE_AMT+RECEIPT? No, holder pre is PRE_AMT+RECEIPT? Let's pass HOLDER amountRaw=PRE_AMT)
          { data: ["", "base64"], executable: false, lamports: Number(ownerPostLamports), owner: "11111111111111111111111111111111", rentEpoch: 0 },
          tokenAcct(wsolPostAmount),
        ],
      },
    },
  ];
  // NOTE: holder.amountRaw is PRE_AMT: buy accounts[0] post = PRE_AMT+RECEIPT (increase=RECEIPT),
  // sell accounts[0] post = PRE_AMT - RECEIPT (decrease = RECEIPT).
  sims[1].value.accounts[0] = tokenAcct(PRE_AMT - RECEIPT);

  const transport = {
    async call(method) {
      if (method === "simulateTransaction") return sims[Math.min(simIdx++, sims.length - 1)];
      if (method === "getBalance") return { context: { slot: 100 }, value: Number(PRE_LAMPORTS) };
      if (method === "getTokenAccountBalance") {
        if (wsolPreMode === "nonexistent") {
          const err = new Error("Invalid param: could not find account");
          err.code = -32602;
          throw err;
        }
        return { context: { slot: 100 }, value: { amount: wsolPreAmount } };
      }
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
  const jupiter = {
    async getQuote({ inputMint, outputMint }) {
      if (inputMint === SOL_MINT && outputMint === MINT) {
        return { inAmount: BUY_IN, outAmount: String(RECEIPT), routePlan: [{ swapInfo: { label: "Whirlpool" } }] };
      }
      if (inputMint === MINT && outputMint === SOL_MINT) {
        return { inAmount: String(RECEIPT), outAmount: "990000", routePlan: [{ swapInfo: { label: "Whirlpool" } }] };
      }
      return null;
    },
    async buildSwap() { return { swapTransaction: minimalTx() }; },
  };
  return { transport, jupiter };
}

test("#6: readRestrictionCorroboration and classifyFlowFailure recognize real Token-2022 'pausableConfig' jsonParsed extension", async () => {
  const err67 = { InstructionError: [1, { Custom: 67 }] };
  const jupTx = minimalTx(JUPITER_PROGRAM_ID);
  const pausedTransport = {
    async call(method, params) {
      if (method === "getAccountInfo" && params?.[0] === MINT) {
        return {
          value: {
            data: {
              parsed: {
                info: {
                  extensions: [
                    { extension: "pausableConfig", state: { authority: PAUSE_AUTH, paused: true } },
                  ],
                },
              },
            },
          },
        };
      }
      return { value: { data: { parsed: { info: { state: "initialized" } } } } };
    },
  };

  const corr = await readRestrictionCorroboration(pausedTransport, { holderAddress: HOLDER_ADDR, mint: MINT });
  assert.equal(corr.mintPaused, true);

  const cls = await classifyFlowFailure(pausedTransport, err67, {
    transactionBase64: jupTx,
    holderAddress: HOLDER_ADDR,
    mint: MINT,
  });
  assert.equal(cls.causeClass, "confirmed-restriction");
  assert.ok(cls.reason.includes("paused"), cls.reason);
});

test("#9: runRoundTripSimulation subtracts pre-sim WSOL ATA balance (and clamps at 0; nonexistent = 0)", async () => {
  const holder = { address: HOLDER_ADDR, owner: HOLDER_OWNER, amountRaw: PRE_AMT.toString() };

  // Case 1: Pre WSOL = 500,000, Post WSOL = 512,345 -> delta residual = 12,345; lamport gain = 977,655 - 5000 -> gross = 990,000
  const postOwner1 = PRE_LAMPORTS + 977_655n - 5_000n;
  const h1 = makeRtHarness({ wsolPreMode: "exists", wsolPreAmount: "500000", wsolPostAmount: "512345", ownerPostLamports: postOwner1 });
  const r1 = await runRoundTripSimulation(MINT, { ...h1, holder, buyAmountRaw: BUY_IN, decimals: 6 });
  assert.equal(r1.evidence.loss_basis, "measured-output-delta");
  assert.equal(r1.evidence.sell.output_delta.wsol_residual_raw, "12345");
  assert.equal(r1.evidence.sell.output_delta.gross_out_raw, "990000");

  // Case 2: Pre WSOL = 500,000, Post WSOL = 300,000 (decreased) -> clamped at 0
  const postOwner2 = PRE_LAMPORTS + 990_000n - 5_000n;
  const h2 = makeRtHarness({ wsolPreMode: "exists", wsolPreAmount: "500000", wsolPostAmount: "300000", ownerPostLamports: postOwner2 });
  const r2 = await runRoundTripSimulation(MINT, { ...h2, holder, buyAmountRaw: BUY_IN, decimals: 6 });
  assert.equal(r2.evidence.sell.output_delta.wsol_residual_raw, "0");
  assert.equal(r2.evidence.sell.output_delta.gross_out_raw, "990000");

  // Case 3: Pre WSOL ATA does not exist (-32602 could not find account), Post WSOL = 12,345 -> residual = 12,345
  const h3 = makeRtHarness({ wsolPreMode: "nonexistent", wsolPostAmount: "12345", ownerPostLamports: postOwner1 });
  const r3 = await runRoundTripSimulation(MINT, { ...h3, holder, buyAmountRaw: BUY_IN, decimals: 6 });
  assert.equal(r3.evidence.sell.output_delta.wsol_residual_raw, "12345");
  assert.equal(r3.evidence.sell.output_delta.gross_out_raw, "990000");
});

test("#20: CLI sellsim maps 429 rate_limited via toGateError instead of rpc_unreachable", async () => {
  const server = createServer((req, res) => {
    res.statusCode = 429;
    res.end("rate limited");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    let out;
    let code;
    try {
      await execFileAsync(process.execPath, [CLI, "sellsim", MINT], {
        env: { ...process.env, LAUNCHGUARD_RPC_MAINNET: endpoint },
      });
      code = 0;
    } catch (err) {
      code = err.code;
      out = JSON.parse(err.stdout);
    }
    assert.equal(code, 2);
    assert.equal(out.error.kind, "rate_limited");
  } finally {
    server.close();
  }
});
