// LaunchGuard Pro — sell simulation (LAUNCHGUARD_PRO_PREP.md §1(b),
// §10.2 Class 1/Class 3 wiring, §A.2 wording — §10.5 step 6).
//
// Three layers, run in order, stopping at the first conclusive layer:
//   1. Route check — Jupiter lite API (keyless, third-party, NOT the
//      buyer's RPC). No quote is recorded as "no route found", NEVER
//      as "cannot sell": Jupiter can lack a route for indexing or
//      liquidity-threshold reasons on a token that is sellable
//      elsewhere.
//   2. Full sell simulation — Jupiter builds the swap transaction for
//      the largest holder; the buyer's RPC simulates it with
//      sigVerify:false / replaceRecentBlockhash:true. "succeeded"
//      REQUIRES the expected balance change (the holder's input token
//      account decreasing by the tested amount) in the simulation
//      result — a clean error field alone is not enough. A failure on
//      lamports/fees for the holder-payer is `unknown`, not "failed".
//   3. Transfer probe — pure-RPC fallback (no route / pre-graduation):
//      a hand-built one-instruction SPL transfer out of the largest
//      holder's token account, simulated the same way. This layer
//      proves transferability of that account, NOT DEX sellability,
//      and every string it produces says so.
//
// Simulation is READ-ONLY: simulateTransaction only. Nothing here is
// ever signed or broadcast.
//
// §A.2 WORDING BINDS on every user-facing string this module emits:
// verdicts are amount-scoped, failures are classified by cause class
// (confirmed restriction / ordinary liquidity or construction failure
// / inconclusive), and no string ever states a general sellability
// guarantee.

import { base58Decode, base58Encode } from "../memo.js";
import { findProgramAddress } from "../chain/pda.js";

export const JUPITER_LITE_BASE = "https://lite-api.jup.ag/swap/v1";
export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
export const DUST_PROBE_THRESHOLD_USD = 100;
export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ATA_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

function parsePositiveNumber(v) {
  const n = typeof v === "string" || typeof v === "number" ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function estimateProbeUsdValue({
  inputMint = null,
  amountRaw = null,
  decimals = null,
  quote = null,
  inputPriceUsd = null,
  solPriceUsd = null,
} = {}) {
  const rawNum = parsePositiveNumber(amountRaw);
  if (rawNum !== null && (inputMint === USDC_MINT || inputMint === USDT_MINT)) {
    return rawNum / 1e6;
  }
  const priceUsd = parsePositiveNumber(inputPriceUsd);
  if (rawNum !== null && priceUsd !== null && Number.isInteger(decimals) && decimals >= 0) {
    return (rawNum / 10 ** decimals) * priceUsd;
  }
  const solUsd = parsePositiveNumber(solPriceUsd);
  if (rawNum !== null && inputMint === SOL_MINT && solUsd !== null) {
    return (rawNum / 1e9) * solUsd;
  }
  const swapUsd = parsePositiveNumber(quote?.swapUsdValue);
  if (swapUsd !== null) return swapUsd;
  return null;
}

function probeSizeLabel({ dust = false, probeValueUsd = undefined } = {}) {
  if (dust || (typeof probeValueUsd === "number" && Number.isFinite(probeValueUsd) && probeValueUsd < DUST_PROBE_THRESHOLD_USD)) {
    return " (dust-size probe)";
  }
  if (probeValueUsd === null) {
    return " (probe value unknown)";
  }
  return "";
}

/** The §1(b) block that accompanies every sell section. */
export const WHAT_SUCCESS_DOES_NOT_PROVE =
  "What a success does NOT prove: that other holders can sell (restrictions can be selective), " +
  "that a sell will succeed later, that price impact is acceptable, or that liquidity will remain. " +
  "A successful probe is per-account, per-moment evidence only; it is not a guarantee that this " +
  "token can be sold in general, by anyone, at any size, at any later time.";

export const CAUSE_CLASSES = {
  CONFIRMED_RESTRICTION: "confirmed-restriction",
  ORDINARY: "ordinary",
  INCONCLUSIVE: "inconclusive",
};

const CAUSE_CLASS_LABELS = {
  "confirmed-restriction": "confirmed restriction",
  ordinary: "ordinary liquidity or construction failure",
  inconclusive: "inconclusive",
};

/**
 * The §A.2 amount-scoped success wording (shape verbatim from §A.2,
 * parameters filled from the actual probe).
 */
export function successWording({ amount, venue, slot, dust = false, probeValueUsd = undefined }) {
  const sizeLabel = probeSizeLabel({ dust, probeValueUsd });
  const slotPart = slot === null || slot === undefined ? "" : ` at slot ${slot}`;
  return (
    `A sell of ${amount} via ${venue} simulated successfully${slotPart}${sizeLabel}. ` +
    "This proves only that this sell, of this size, by this account, at this moment, passed. " +
    "A larger sell, a sell by a different account, or a later sell can still fail — " +
    "size-selective or later-activated restrictions (transfer hooks, freeze, pause) can pass " +
    "this probe and still block a real exit."
  );
}

/** §A.2 amount-scoped wording for the layer-3 transfer probe: the
 *  layer is named and its limit (transferability, not DEX
 *  sellability) is stated in the wording itself. */
export function transferSuccessWording({ amount, holderAccount, slot, dust = false, probeValueUsd = undefined }) {
  const sizeLabel = probeSizeLabel({ dust, probeValueUsd });
  const slotPart = slot === null || slot === undefined ? "" : ` at slot ${slot}`;
  return (
    `A transfer of ${amount} out of holder account ${holderAccount} simulated successfully` +
    `${slotPart} via the transfer probe (layer 3)${sizeLabel}. This proves only that this ` +
    "account could transfer this amount, at this moment, in simulation. It proves " +
    "transferability of that account, not DEX sellability: no route was used, no pool was " +
    "touched, and a real sell, a larger amount, a different account, or a later attempt can " +
    "still fail — size-selective or later-activated restrictions (transfer hooks, freeze, " +
    "pause) can pass this probe and still block a real exit."
  );
}

/** §A.2 amount-scoped failure wording, classified by cause class. */
export function failureWording({ amount, venue, slot, reason, causeClass, dust = false, probeValueUsd = undefined }) {
  const sizeLabel = probeSizeLabel({ dust, probeValueUsd });
  const cls = CAUSE_CLASS_LABELS[causeClass] ?? "inconclusive";
  const slotPart = slot === null || slot === undefined ? "" : ` at slot ${slot}`;
  return (
    `A sell of ${amount} via ${venue} failed in simulation${slotPart}${sizeLabel}: ` +
    `${reason} (cause class: ${cls}). This proves only that this sell, of this size, by this ` +
    "account, at this moment, failed in simulation. It is not a finding about any other " +
    "amount, account, or moment."
  );
}

export function unknownWording({ amount, venue, slot, reason, dust = false, probeValueUsd = undefined }) {
  const sizeLabel = probeSizeLabel({ dust, probeValueUsd });
  const slotPart = slot === null || slot === undefined ? "" : ` at slot ${slot}`;
  return (
    `The sell probe of ${amount} via ${venue}${slotPart} was inconclusive${sizeLabel}: ` +
    `${reason}. No conclusion about this token's sellability is drawn from an inconclusive probe.`
  );
}

// ---------------------------------------------------------------------------
// Jupiter lite API client (layer 1–2 dependency; third-party, keyless)
// ---------------------------------------------------------------------------

export class JupiterError extends Error {
  constructor(message, kind) {
    super(message);
    this.name = "JupiterError";
    this.kind = kind; // "rate-limited" | "unavailable" | "bad-response"
  }
}

/**
 * Jupiter client with the §1(b) discipline built in: quotes are cached
 * per mint+pair+amount for the life of the client (one run), and quote
 * starts are spaced (default 1100 ms — the lite tier is ~1 RPS). The
 * client is never called inside a batch hot loop by this module.
 */
export function createJupiterClient({
  fetchImpl = globalThis.fetch,
  baseUrl = JUPITER_LITE_BASE,
  minIntervalMs = 1100,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
} = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("sellsim: no fetch implementation available");
  const cache = new Map();
  let lastQuoteStart = 0;

  async function getQuote({ inputMint, outputMint, amount }) {
    const key = `${inputMint}->${outputMint}:${amount}`;
    if (cache.has(key)) return cache.get(key);
    const wait = Math.max(0, lastQuoteStart + minIntervalMs - now());
    if (wait > 0) await sleep(wait);
    lastQuoteStart = now();
    const url =
      `${baseUrl}/quote?inputMint=${encodeURIComponent(inputMint)}` +
      `&outputMint=${encodeURIComponent(outputMint)}&amount=${encodeURIComponent(String(amount))}&slippageBps=50`;
    let res;
    try {
      res = await fetchImpl(url, { method: "GET", headers: { accept: "application/json" } });
    } catch (err) {
      throw new JupiterError(`Jupiter quote request failed: network unreachable (${err.message})`, "unavailable");
    }
    if (res.status === 429) {
      throw new JupiterError("Jupiter quote failed: HTTP 429 (rate limited)", "rate-limited");
    }
    if (res.status === 400 || res.status === 404) {
      // Jupiter answers a routeless pair with a 400/404 error body.
      // That is "no route found" — recorded, never upgraded.
      cache.set(key, null);
      return null;
    }
    if (!res.ok) throw new JupiterError(`Jupiter quote failed: HTTP ${res.status}`, "unavailable");
    let body;
    try {
      body = await res.json();
    } catch {
      throw new JupiterError("Jupiter quote failed: response was not valid JSON", "bad-response");
    }
    if (!body || typeof body !== "object" || !body.outAmount) {
      cache.set(key, null);
      return null;
    }
    cache.set(key, body);
    return body;
  }

  async function buildSwap({ quoteResponse, userPublicKey }) {
    let res;
    try {
      res = await fetchImpl(`${baseUrl}/swap`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ quoteResponse, userPublicKey, wrapAndUnwrapSol: true }),
      });
    } catch (err) {
      throw new JupiterError(`Jupiter swap request failed: network unreachable (${err.message})`, "unavailable");
    }
    if (res.status === 429) throw new JupiterError("Jupiter swap failed: HTTP 429 (rate limited)", "rate-limited");
    if (!res.ok) throw new JupiterError(`Jupiter swap failed: HTTP ${res.status}`, "unavailable");
    let body;
    try {
      body = await res.json();
    } catch {
      throw new JupiterError("Jupiter swap failed: response was not valid JSON", "bad-response");
    }
    if (!body || typeof body.swapTransaction !== "string" || !body.swapTransaction) {
      throw new JupiterError("Jupiter swap failed: response carried no swapTransaction", "bad-response");
    }
    return body;
  }

  return { getQuote, buildSwap, cacheSize: () => cache.size };
}

// ---------------------------------------------------------------------------
// Simulation-error classification (§A.2 cause classes)
// ---------------------------------------------------------------------------

/**
 * Classify a simulation failure (layers 2–3 entry point).
 * Returns { causeClass, reason, lamports } — `lamports: true` marks the
 * §1(b) holder-payer fee/rent failure, which is `unknown`, never
 * "failed". That includes the transaction-level preflight rejection
 * `InvalidAccountForFee` (the fee payer — e.g. a program/PDA-owned
 * largest holder — cannot pay at all): the probe never ran, so the
 * outcome is `unknown` (deep-verify R3, F1).
 *
 * UNIFIED STRUCTURED-ONLY CLASSIFICATION (deep-verify FULL, Lane 5
 * defect L5-D1; repair-l5d1): this function and the round-trip path
 * share ONE classifier, `classifyStructuredFailure` below. The
 * `logs` parameter is retained for call-site compatibility and is
 * DELIBERATELY NEVER CONSULTED: log text is arbitrary third-party
 * program output (a transfer hook logs on every transfer, success
 * included) and must never mint ANY cause class by substring — the
 * R3 repair tightened two specific log strings and Lane 5 minted
 * `confirmed-restriction` from five more (a slippage failure beside
 * "0 failed checks", "blocked accounts: 0", "is frozen: false",
 * "non-transferable: disabled", "not paused"), while a genuine
 * Token `Custom: 17` (AccountFrozen) with keyword-free logs was
 * missed. Classification therefore rests ONLY on the structured
 * simulation error object (decoded per-program error codes and the
 * runtime's named error strings carried in the error itself). An
 * error that cannot be decoded from its structured form is
 * `inconclusive`, not `ordinary`: §1(b)/§A.2 do not permit asserting
 * a cause without evidence (R3, F5).
 *
 * PASS 2 (re-verification of L5-D1): a bare numeric custom code is
 * PROGRAM-SPECIFIC — a simulation error carries only the failing
 * instruction's index and the code, no program id, and CPI propagates
 * codes unchanged — so a program-specific code may mint
 * `confirmed-restriction` only with ATTRIBUTION or CORROBORATION.
 * The optional `context` argument carries that evidence:
 * `context.attributedProgramId` (the failing instruction's program,
 * known by construction — the layer-3 probe builds a single
 * Token/Token-2022 instruction), `context.transactionBase64` (the
 * simulated transaction; the failing instruction's program is
 * resolved from the instruction at the error's index), and
 * `context.corroboration` ({ frozenAccount, mintPaused,
 * transferDisabled } booleans READ from on-chain account state by
 * the caller — never inferred from the error or the logs). With
 * neither attribution to the Token/Token-2022 program nor matching
 * corroboration, a bare token-shaped code is `inconclusive`. See
 * `classifyStructuredFailure` for the complete rules.
 */
export function classifySimFailure(err, logs = [], context = {}) {
  void logs; // never consulted — see the discipline note above (L5-D1)
  return classifyStructuredFailure(err, context);
}

// ---------------------------------------------------------------------------
// Hand-built SPL transfer transaction (layer 3)
// ---------------------------------------------------------------------------

function shortvec(len) {
  const out = [];
  let r = len;
  for (;;) {
    let b = r & 0x7f;
    r >>= 7;
    if (r === 0) { out.push(b); break; }
    out.push(b | 0x80);
  }
  return Uint8Array.from(out);
}

function concat(parts) {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function u64le(value) {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, BigInt(value), true);
  return buf;
}

/**
 * Build a serialized legacy transaction carrying ONE SPL transfer
 * instruction (TransferChecked when decimals are known — the form
 * Token-2022 hooks/fees expect — plain Transfer otherwise), with a
 * zero placeholder signature and a zero blockhash. It is only ever
 * simulated with replaceRecentBlockhash:true; it cannot be broadcast
 * as built (no real signature, no real blockhash).
 */
export function buildTransferProbeTransaction({ source, destination, owner, mint, tokenProgramId, amountRaw, decimals = null }) {
  const ownerB = base58Decode(owner);
  const sourceB = base58Decode(source);
  const destB = base58Decode(destination);
  const mintB = base58Decode(mint);
  const programB = base58Decode(tokenProgramId);
  const useChecked = decimals !== null && decimals !== undefined;
  // Account order: fee payer/authority first (writable signer), then
  // source, destination, [mint], program.
  const keys = useChecked ? [ownerB, sourceB, destB, mintB, programB] : [ownerB, sourceB, destB, programB];
  const readonlyUnsigned = useChecked ? 2 : 1; // mint + program (checked) or program only
  const data = useChecked
    ? concat([Uint8Array.from([12]), u64le(amountRaw), Uint8Array.from([decimals])])
    : concat([Uint8Array.from([3]), u64le(amountRaw)]);
  const accountIdxs = useChecked ? [1, 3, 2, 0] : [1, 2, 0]; // source, [mint], dest, owner
  const message = concat([
    Uint8Array.from([1, 0, readonlyUnsigned]),
    shortvec(keys.length),
    ...keys,
    new Uint8Array(32), // blockhash placeholder — replaced in simulation
    shortvec(1),
    Uint8Array.from([keys.length - 1]), // programIdIndex = last key
    shortvec(accountIdxs.length),
    Uint8Array.from(accountIdxs),
    shortvec(data.length),
    data,
  ]);
  return concat([shortvec(1), new Uint8Array(64), message]);
}

export function bytesToBase64(bytes) {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/** Derive the associated token account address for (owner, mint). */
export function deriveAta(owner, mint, tokenProgramId = TOKEN_PROGRAM_ID) {
  // findProgramAddress takes Buffer seeds and returns { address, bump }
  // (pda.js). The pre-solve-enhance form passed raw Uint8Array seeds
  // and destructured the result as an array, so this helper threw on
  // every call — dead code, never exercised by a test. Fixed in the
  // solve-enhance round (item 4 needs the buy leg's ATA); regression
  // test appended to test/step6-sellsim.test.js.
  const { address } = findProgramAddress(
    [Buffer.from(base58Decode(owner)), Buffer.from(base58Decode(tokenProgramId)), Buffer.from(base58Decode(mint))],
    ATA_PROGRAM_ID,
  );
  return address;
}

// ---------------------------------------------------------------------------
// Holder resolution (largest holder via the buyer's RPC)
// ---------------------------------------------------------------------------

/**
 * Resolve the largest holder of a mint from the buyer's RPC:
 * getTokenLargestAccounts + a jsonParsed read of that token account
 * (owner + amount), plus the mint's decimals/program from
 * getAccountInfo. Returns { holder, second, decimals, programId } —
 * holder/second are { address, owner, amountRaw }.
 */
export async function resolveLargestHolder(mint, options = {}) {
  const {
    transport,
    degrade = true,
    samplePages = 3,
    dasPageLimit = 1000,
    minIntervalMs = 1100,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = options;
  let largest;
  let holderSource = { degraded: false, source: "getTokenLargestAccounts" };
  try {
    largest = await transport.call("getTokenLargestAccounts", [mint]);
  } catch (primaryErr) {
    // Solve-enhance item 6 — mega-mint degradation. Endpoints reject
    // getTokenLargestAccounts for USDC-class mints ("Too many accounts
    // requested"); the pre-item-6 behaviour surfaced that as a typed
    // rpc_unreachable and no probe ran at all. Degradation path: a
    // bounded, paced sample of the Helius DAS `getTokenAccounts`
    // read (served by the same buyer's-RPC proxy, read-only) nominates
    // candidate holder accounts; the candidates are then read back
    // ON-CHAIN below (getMultipleAccounts jsonParsed, the same read
    // the primary path uses), and the on-chain owner/amount — never
    // the indexer's — is what the probe uses. The result is marked
    // degraded in `holderSource` so every downstream result can mark
    // its coverage unambiguously. If the fallback cannot produce a
    // verified holder, the ORIGINAL endpoint error is rethrown: the
    // failure surface is exactly the pre-item-6 one.
    if (!degrade) throw primaryErr;
    const sampled = await sampleDasHolders(mint, { transport, samplePages, dasPageLimit, minIntervalMs, sleep });
    if (!sampled || !sampled.candidates.length) throw primaryErr;
    // Verify the nominations ON-CHAIN before use: a candidate counts
    // only if its parsed account exists, has an owner, is not frozen,
    // and holds a positive balance in the on-chain read. The on-chain
    // amount replaces the indexer's amount in the candidate list.
    let verified = [];
    try {
      const check = await transport.call("getMultipleAccounts", [sampled.candidates.map((c) => c.address), { encoding: "jsonParsed" }]);
      verified = sampled.candidates.flatMap((c, i) => {
        const info = check?.value?.[i]?.data?.parsed?.info;
        if (!info || !info.owner || info.state === "frozen") return [];
        const amt = info.tokenAmount?.amount;
        if (typeof amt !== "string" || !/^\d+$/.test(amt) || BigInt(amt) === 0n) return [];
        return [{ address: c.address, amount: amt, owner: info.owner }];
      });
      verified.sort((a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : BigInt(b.amount) < BigInt(a.amount) ? -1 : 0));
    } catch {
      verified = [];
    }
    // L5-D2: verification must ALSO establish that the candidate's
    // OWNER account exists on-chain. The probe's transactions are
    // built with the owner as fee payer/authority; an owner with no
    // on-chain account (getAccountInfo -> value: null — the live USDT
    // shape Lane 5 filed) can never pay or sign, so the swap dies at
    // transaction load and the probe never runs. Such a candidate is
    // NOT verified: skip to the next candidate in the bounded sample.
    // An owner read that fails leaves existence unestablished, which
    // also does not verify the candidate. If no candidate verifies,
    // the original error is rethrown below (item-6 rule, unchanged).
    if (verified.length) {
      const withLiveOwner = [];
      for (const c of verified) {
        let ownerExists = false;
        try {
          const acct = await transport.call("getAccountInfo", [c.owner, { encoding: "base64" }]);
          ownerExists = acct?.value !== null && acct?.value !== undefined;
        } catch {
          ownerExists = false;
        }
        if (ownerExists) withLiveOwner.push({ address: c.address, amount: c.amount });
      }
      verified = withLiveOwner;
    }
    if (!verified.length) throw primaryErr;
    largest = { value: verified };
    holderSource = {
      degraded: true,
      source: "helius-das-getTokenAccounts-sample",
      reason: `getTokenLargestAccounts was rejected by the endpoint (${primaryErr.message}); the probe holder was taken from a bounded DAS sample and verified on-chain`,
      primary_error: primaryErr.message,
      sample: { ...sampled.sample, candidates_verified_onchain: verified.length },
    };
  }
  const list = Array.isArray(largest?.value) ? largest.value : [];
  if (!list.length) return { holder: null, second: null, decimals: null, programId: null };
  const addrs = list.slice(0, 2).map((e) => e.address);
  const accounts = await transport.call("getMultipleAccounts", [addrs, { encoding: "jsonParsed" }]);
  const mintInfo = await transport.call("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
  const parsed = (i) => accounts?.value?.[i]?.data?.parsed?.info ?? null;
  const toHolder = (i) =>
    parsed(i) ? { address: addrs[i], owner: parsed(i).owner ?? null, amountRaw: String(parsed(i).tokenAmount?.amount ?? list[i].amount) } : null;
  return {
    holder: toHolder(0),
    second: list.length > 1 ? toHolder(1) : null,
    decimals: mintInfo?.value?.data?.parsed?.info?.decimals ?? null,
    programId: mintInfo?.value?.owner ?? null,
    holderSource,
  };
}

/**
 * Bounded DAS sample for the item-6 degradation path: pages
 * 1..samplePages of `getTokenAccounts` for the mint (pubkey-ordered,
 * NOT amount-ordered — the endpoint offers no amount sort), paced at
 * minIntervalMs. Returns the top-5 accounts by sampled amount as
 * { address, amount } candidates (the shape getTokenLargestAccounts
 * entries carry), or null when the DAS read is unavailable/malformed.
 * Candidates are NOMINATIONS only — resolveLargestHolder verifies
 * each on-chain before any is used.
 */
export async function sampleDasHolders(mint, { transport, samplePages = 3, dasPageLimit = 1000, minIntervalMs = 1100, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const seen = new Map();
  let lastIndexedSlot = null;
  let pagesRead = 0;
  for (let page = 1; page <= samplePages; page++) {
    if (page > 1 && minIntervalMs > 0) await sleep(minIntervalMs);
    let res;
    try {
      // DAS methods take a bare-object params payload (not the usual
      // positional array); the fetch transport serialises it as-is.
      res = await transport.call("getTokenAccounts", { mint, page, limit: dasPageLimit });
    } catch {
      return null;
    }
    const accounts = Array.isArray(res?.token_accounts) ? res.token_accounts : null;
    if (!accounts) return null;
    pagesRead += 1;
    if (typeof res.last_indexed_slot === "number") lastIndexedSlot = res.last_indexed_slot;
    for (const a of accounts) {
      if (a && typeof a.address === "string" && a.address && (typeof a.amount === "number" || typeof a.amount === "string")) {
        const prev = seen.get(a.address);
        const amt = String(a.amount);
        if (!prev || BigInt(amt) > BigInt(prev)) seen.set(a.address, amt);
      }
    }
    if (accounts.length < dasPageLimit) break; // short page = end of the list
  }
  const candidates = [...seen.entries()]
    .map(([address, amount]) => ({ address, amount }))
    .sort((a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : BigInt(b.amount) < BigInt(a.amount) ? -1 : 0))
    .slice(0, 5);
  return {
    candidates,
    sample: {
      pages_read: pagesRead,
      page_limit: dasPageLimit,
      accounts_seen: seen.size,
      last_indexed_slot: lastIndexedSlot,
      ordering: "pubkey-ordered pages; largest accounts OF THIS SAMPLE, not of the mint",
    },
  };
}

// ---------------------------------------------------------------------------
// The probe itself
// ---------------------------------------------------------------------------

function baseResult(mint, holder, amountRaw, dust) {
  return {
    mint,
    verdict: "unknown",
    verdict_text: "unknown",
    layer: null,
    layer_name: null,
    cause_class: null,
    reason: null,
    route: null,
    evidence: {
      venue: null,
      tested_amount_raw: String(amountRaw),
      holder_account: holder?.address ?? null,
      holder_owner: holder?.owner ?? null,
      slot: null,
      no_route_found: false,
      jupiter_status: "not-tried",
      balance_change: null,
      logs: [],
      err: null,
    },
    wording: null,
    not_proof: WHAT_SUCCESS_DOES_NOT_PROVE,
    dust: Boolean(dust),
    sell_block: null,
  };
}

function finishSuccess(result, { venue, slot, wording, probeValueUsd = undefined }) {
  result.verdict = "succeeded";
  result.verdict_text = wording;
  result.evidence.venue = venue;
  result.evidence.slot = slot;
  if (typeof probeValueUsd === "number" && Number.isFinite(probeValueUsd) && probeValueUsd < DUST_PROBE_THRESHOLD_USD) {
    result.dust = true;
  }
  result.wording = wording;
  return result;
}

function finishFailure(result, { venue, slot, reason, causeClass, err, logs, probeValueUsd = undefined }) {
  result.verdict = "failed";
  result.verdict_text = `sell attempt failed: ${reason}`;
  result.cause_class = causeClass;
  result.reason = reason;
  result.evidence.venue = venue;
  result.evidence.slot = slot;
  result.evidence.err = err ?? null;
  result.evidence.logs = (logs ?? []).slice(-10);
  if (typeof probeValueUsd === "number" && Number.isFinite(probeValueUsd) && probeValueUsd < DUST_PROBE_THRESHOLD_USD) {
    result.dust = true;
  }
  result.wording = failureWording({
    amount: result.evidence.tested_amount_label ?? result.evidence.tested_amount_raw,
    venue,
    slot,
    reason,
    causeClass,
    dust: result.dust,
    probeValueUsd,
  });
  if (causeClass === CAUSE_CLASSES.CONFIRMED_RESTRICTION) {
    // §10.2: a BLOCKED probe (confirmed-restriction class) is a
    // hard-gate INPUT. Only this class produces a sell_block.
    result.sell_block = {
      gate_key: "sellProbeBlocked",
      cause_class: causeClass,
      reason,
      wording: result.wording,
    };
  }
  return result;
}

function finishUnknown(result, { venue, slot = null, reason, err = null, logs = [], probeValueUsd = undefined }) {
  result.verdict = "unknown";
  result.cause_class = CAUSE_CLASSES.INCONCLUSIVE;
  result.reason = reason;
  result.evidence.venue = venue;
  result.evidence.slot = slot;
  result.evidence.err = err;
  result.evidence.logs = (logs ?? []).slice(-10);
  if (typeof probeValueUsd === "number" && Number.isFinite(probeValueUsd) && probeValueUsd < DUST_PROBE_THRESHOLD_USD) {
    result.dust = true;
  }
  result.wording = unknownWording({
    amount: result.evidence.tested_amount_label ?? result.evidence.tested_amount_raw,
    venue: venue ?? "no venue",
    slot,
    reason,
    dust: result.dust,
    probeValueUsd,
  });
  result.verdict_text = result.wording;
  return result;
}

async function simulate(transport, txBase64, addresses = []) {
  const params = [
    txBase64,
    {
      sigVerify: false,
      replaceRecentBlockhash: true,
      encoding: "base64",
      ...(addresses.length ? { accounts: { encoding: "jsonParsed", addresses } } : {}),
    },
  ];
  const res = await transport.call("simulateTransaction", params);
  if (!res || typeof res !== "object" || !res.value) return null;
  // The RPC result is { context: { slot }, value: {...} }: the slot is
  // a sibling of `value`, not inside it.
  return { ...res.value, context: res.context ?? res.value.context ?? null };
}

function postTokenAmount(simValue, index = 0) {
  const acct = simValue?.accounts?.[index];
  const amt = acct?.data?.parsed?.info?.tokenAmount?.amount;
  return typeof amt === "string" && /^\d+$/.test(amt) ? BigInt(amt) : null;
}

/**
 * Run the three-layer sell probe.
 *
 * @param {string} mint
 * @param {object} options
 * @param {object} options.transport  buyer's-RPC transport { call(method, params) }
 * @param {object} [options.jupiter]  Jupiter client (createJupiterClient); omit to skip layers 1–2
 * @param {object} options.holder     { address, owner, amountRaw } — largest holder's token account
 * @param {object} [options.secondHolder] { address } — layer-3 transfer destination token account
 * @param {string|number|bigint} [options.amountRaw] tested amount (default: holder balance, capped by caller)
 * @param {number|null} [options.decimals]
 * @param {string} [options.tokenProgramId] mint's token program (default classic Token)
 * @param {boolean} [options.dust]    label the probe as a dust-size probe (§A.2)
 */
export async function runSellSimulation(mint, options = {}) {
  const {
    transport,
    jupiter = null,
    holder,
    secondHolder = null,
    amountRaw,
    decimals = null,
    tokenProgramId = TOKEN_PROGRAM_ID,
    dust = false,
    holderSource = null,
  } = options;
  if (!transport || typeof transport.call !== "function") {
    throw new TypeError("sellsim: options.transport with a call(method, params) function is required");
  }
  if (!holder?.address || !holder?.owner) {
    throw new TypeError("sellsim: options.holder { address, owner } (the largest holder's token account) is required");
  }
  const amount = amountRaw !== undefined ? String(amountRaw) : String(holder.amountRaw ?? "0");
  const result = baseResult(mint, holder, amount, dust);
  const amountLabel = `${amount} base units of ${mint}`;
  result.evidence.tested_amount_label = amountLabel;
  let probeValueUsd = estimateProbeUsdValue({
    inputMint: mint,
    amountRaw: amount,
    decimals,
    quote: null,
    inputPriceUsd: options.inputPriceUsd ?? null,
    solPriceUsd: options.solPriceUsd ?? null,
  });
  if (typeof probeValueUsd === "number" && Number.isFinite(probeValueUsd) && probeValueUsd < DUST_PROBE_THRESHOLD_USD) {
    result.dust = true;
  }
  if (holderSource) {
    // Item 6: the probe's coverage marking lives in the evidence /
    // coverage fields (owner presentation directive: headline strings
    // lead with the measured result; degradation is recorded here,
    // unambiguously, never in the headline and never dropped).
    result.evidence.holder_source = holderSource;
    result.coverage = {
      holder_resolution: holderSource.degraded ? "degraded-sample" : "largest-holder",
      degraded: Boolean(holderSource.degraded),
      holder_source: holderSource.source ?? null,
      degradation_reason: holderSource.degraded ? holderSource.reason ?? null : null,
    };
  }

  // --- Layers 1–2: Jupiter route + full sell simulation ---------------
  let jupiterNote = null;
  if (jupiter) {
    let quote = null;
    let outputMint = null;
    try {
      for (const out of [SOL_MINT, USDC_MINT]) {
        if (out === mint) continue;
        quote = await jupiter.getQuote({ inputMint: mint, outputMint: out, amount });
        if (quote) { outputMint = out; break; }
      }
      result.evidence.jupiter_status = quote ? "route-found" : "no-route";
    } catch (err) {
      // Dependency honesty: Jupiter down / rate-limited degrades to
      // layer 3, and the result says which happened.
      result.evidence.jupiter_status = err?.kind === "rate-limited" ? "rate-limited" : "unavailable";
      jupiterNote = `Jupiter's free lite API was ${result.evidence.jupiter_status === "rate-limited" ? "rate-limited" : "unavailable"} (${err.message}); layers 1-2 could not run and the probe degraded to layer 3`;
      quote = null;
    }

    if (quote) {
      probeValueUsd = estimateProbeUsdValue({
        inputMint: mint,
        amountRaw: amount,
        decimals,
        quote,
        inputPriceUsd: options.inputPriceUsd ?? null,
        solPriceUsd: options.solPriceUsd ?? null,
      });
      if (typeof probeValueUsd === "number" && Number.isFinite(probeValueUsd) && probeValueUsd < DUST_PROBE_THRESHOLD_USD) {
        result.dust = true;
      }
      const routeLabels = (quote.routePlan ?? []).map((r) => r.swapInfo?.label).filter(Boolean);
      const venue = `Jupiter route (${routeLabels.join(" -> ") || "aggregated"}) to ${outputMint === SOL_MINT ? "SOL" : "USDC"}`;
      result.route = {
        venue,
        input_mint: mint,
        output_mint: outputMint,
        in_amount: String(quote.inAmount ?? amount),
        out_amount: quote.outAmount ?? null,
        route_plan: routeLabels,
      };
      result.layer = 2;
      result.layer_name = "full-sell-simulation";
      let swap;
      try {
        swap = await jupiter.buildSwap({ quoteResponse: quote, userPublicKey: holder.owner });
      } catch (err) {
        jupiterNote = `Jupiter built a route but the swap build failed (${err.message}); the probe degraded to layer 3`;
        result.layer = null;
        result.layer_name = null;
      }
      if (swap) {
        let sim;
        try {
          sim = await simulate(transport, swap.swapTransaction, [holder.address]);
        } catch (err) {
          return finishUnknown(result, {
            venue,
            reason: `the buyer's RPC could not simulate the Jupiter swap transaction (${err.message})`,
            probeValueUsd,
          });
        }
        const slot = sim?.context?.slot ?? null;
        result.evidence.slot = slot;
        if (!sim) {
          return finishUnknown(result, { venue, reason: "the RPC returned no simulation result for the Jupiter swap transaction", probeValueUsd });
        }
        if (sim.err) {
          const cls = await classifyFlowFailure(transport, sim.err, {
            transactionBase64: swap.swapTransaction,
            holderAddress: holder.address,
            mint,
            payerAddress: holder.owner,
          });
          if (cls.lamports) {
            // §1(b): a lamports/fees failure for the holder-payer is
            // `unknown` — INCONCLUSIVE, not a conclusive layer. The
            // probe therefore does NOT stop here (deep-verify R3,
            // F1): layer 3's cheaper hand-built transfer may still
            // run on the same payer, and if it fails the same way its
            // own unknown is the final verdict. Record the layer-2
            // outcome and fall through.
            jupiterNote = `layer 2 was inconclusive: ${cls.reason}`;
            result.evidence.err = sim.err;
            result.layer = null;
            result.layer_name = null;
          } else {
            return finishFailure(result, { venue, slot, reason: cls.reason, causeClass: cls.causeClass, err: sim.err, logs: sim.logs, probeValueUsd });
          }
        } else {
        // Success REQUIRES the expected balance change: the holder's
        // input token account must decrease by the tested amount.
        const post = postTokenAmount(sim, 0);
        const pre = holder.amountRaw !== undefined ? BigInt(holder.amountRaw) : null;
        if (post === null || pre === null) {
          return finishUnknown(result, {
            venue,
            slot,
            reason: "the simulation reported no error, but the expected balance change could not be verified from the simulation result, so success is not claimed",
            logs: sim.logs,
            probeValueUsd,
          });
        }
        const decrease = pre - post;
        result.evidence.balance_change = {
          account: holder.address,
          pre_raw: pre.toString(),
          post_raw: post.toString(),
          decrease_raw: decrease.toString(),
        };
        if (decrease !== BigInt(amount)) {
          return finishUnknown(result, {
            venue,
            slot,
            reason: `the simulation reported no error, but the holder's token balance changed by ${decrease} base units instead of the expected ${amount}, so success is not claimed`,
            logs: sim.logs,
            probeValueUsd,
          });
        }
        return finishSuccess(result, {
          venue,
          slot,
          probeValueUsd,
          wording: successWording({ amount: amountLabel, venue, slot, dust: result.dust, probeValueUsd }),
        });
        }
      }
    } else if (result.evidence.jupiter_status === "no-route") {
      // §1(b): recorded as "no route found" — never as a sell failure.
      result.evidence.no_route_found = true;
    }
  } else {
    result.evidence.jupiter_status = "not-tried";
    jupiterNote = "no Jupiter client was supplied; layers 1-2 were skipped and the probe ran at layer 3";
  }

  // --- Layer 3: transfer probe (pure RPC) ------------------------------
  result.layer = 3;
  result.layer_name = "transfer-probe";
  const venue = "transfer probe (layer 3, pure RPC)";
  if (!secondHolder?.address) {
    return finishUnknown(result, {
      venue,
      reason: `${jupiterNote ? `${jupiterNote}; ` : ""}no second holder account was available as the transfer-probe destination, so layer 3 could not run`,
      probeValueUsd,
    });
  }
  const txBytes = buildTransferProbeTransaction({
    source: holder.address,
    destination: secondHolder.address,
    owner: holder.owner,
    mint,
    tokenProgramId,
    amountRaw: amount,
    decimals,
  });
  let sim;
  try {
    sim = await simulate(transport, bytesToBase64(txBytes), [holder.address]);
  } catch (err) {
    return finishUnknown(result, {
      venue,
      reason: `${jupiterNote ? `${jupiterNote}; ` : ""}the buyer's RPC could not simulate the transfer probe (${err.message})`,
      probeValueUsd,
    });
  }
  const slot = sim?.context?.slot ?? null;
  result.evidence.slot = slot;
  if (!sim) {
    return finishUnknown(result, { venue, reason: "the RPC returned no simulation result for the transfer probe", probeValueUsd });
  }
  if (sim.err) {
    // Layer 3 is attributable BY CONSTRUCTION: the probe transaction
    // carries exactly one instruction, built above against
    // `tokenProgramId` (the Token or Token-2022 program) — a bare
    // token-program code here is the token program's own error. A
    // payer-side AccountNotFound load failure (L5-D2) is checked
    // first: the probe's fee payer is holder.owner by construction,
    // and if that account does not exist the probe never ran.
    const cls = (await classifyPayerAccountNotFound(transport, sim.err, holder.owner))
      ?? classifySimFailure(sim.err, sim.logs, { attributedProgramId: tokenProgramId });
    if (cls.lamports) {
      return finishUnknown(result, { venue, slot, reason: `${jupiterNote ? `${jupiterNote}; ` : ""}${cls.reason}`, err: sim.err, logs: sim.logs, probeValueUsd });
    }
    // The failure wording names the layer: this is a transfer failure,
    // reported as a sell attempt failure only in the §1(b) verdict
    // vocabulary, with the layer-3 scope stated in the reason.
    return finishFailure(result, {
      venue,
      slot,
      reason: `${cls.reason} (found by the layer-3 transfer probe, which tests transferability of this account, not DEX sellability)`,
      causeClass: cls.causeClass,
      err: sim.err,
      logs: sim.logs,
      probeValueUsd,
    });
  }
  const post = postTokenAmount(sim, 0);
  const pre = holder.amountRaw !== undefined ? BigInt(holder.amountRaw) : null;
  // Layer 3 meets layer 2's evidence standard (deep-verify R3, F3):
  // "succeeded" REQUIRES the verified exact decrease. A simulation
  // that returns no accounts leaves the balance change unverifiable,
  // so the verdict is `unknown`, never success.
  if (post === null || pre === null) {
    return finishUnknown(result, {
      venue,
      slot,
      reason: "the transfer-probe simulation reported no error, but the expected balance change could not be verified from the simulation result, so success is not claimed",
      logs: sim.logs,
      probeValueUsd,
    });
  }
  result.evidence.balance_change = {
    account: holder.address,
    pre_raw: pre.toString(),
    post_raw: post.toString(),
    decrease_raw: (pre - post).toString(),
  };
  if (pre - post !== BigInt(amount)) {
    return finishUnknown(result, {
      venue,
      slot,
      reason: "the transfer-probe simulation reported no error, but the holder's token balance did not decrease by the tested amount, so success is not claimed",
      logs: sim.logs,
      probeValueUsd,
    });
  }
  return finishSuccess(result, {
    venue,
    slot,
    probeValueUsd,
    wording: transferSuccessWording({ amount: amountLabel, holderAccount: holder.address, slot, dust: result.dust, probeValueUsd }),
  });
}

/**
 * Convert a sell-probe result into the gate tier's additive, opt-in
 * extra-gates input (gate.js runGate `extraGates`). Only a BLOCKED
 * probe (verdict "failed" with the confirmed-restriction cause class)
 * produces an input; a success is a fact only and produces none, and
 * an unknown produces none. The action is the FIXED documented default
 * "block" — see the contract-v1.1 proposal in
 * validation/step6-sellsim.md (contract v1 §6 rejects unknown gate
 * keys, so this input is deliberately NOT policy-configurable in v1).
 */
export function toGateInput(result) {
  if (!result?.sell_block) return null;
  return [
    {
      key: "sellProbeBlocked",
      action: "block",
      detail: result.sell_block.wording,
    },
  ];
}

// ---------------------------------------------------------------------------
// Atomic round-trip simulation (§10.9 item 1) — solve-enhance item 4
//
// Jupiter builds a buy transaction (inputMint -> mint) and a sell
// transaction (mint -> inputMint) for the SAME holder account; both
// are simulated with sigVerify:false and the round-trip loss % is
// recorded — measured from simulation state where obtainable (F-V1),
// otherwise from the sell quote and labelled quote-derived in the
// evidence, never as measured in any string (F-V1-R1).
//
// CHAINING SEMANTICS — stated precisely, because §10.9 says "chained"
// and public RPC cannot do that literally: simulateTransaction runs
// ONE transaction against CURRENT on-chain state. There is no public
// RPC mode that feeds one simulation's post-state into the next
// simulation. The strongest honest form, implemented here, is
// INDEPENDENT SIMULATIONS AT MATCHED AMOUNTS: the sell leg's amount
// is exactly the buy leg's quoted (and simulation-verified) token
// receipt, and the sell leg is simulated against the holder's current
// on-chain balance — which must therefore already cover the sell
// amount (recorded in evidence.sell_precondition). What this proves
// and does not prove is carried in the result's chaining evidence and
// in the §A.2-scoped wording; the word "chained" is never claimed for
// the state semantics.
//
// CLASSIFICATION DISCIPLINE (Round-3 law, completed by the L5-D1
// repair): ALL sell-probe failures — round-trip legs AND layers 2–3 —
// are classified ONLY from structured simulation results (the
// simulation error object; success is separately bound to the pre/post
// balance deltas). Log lines are NEVER scanned for keywords anywhere
// in this module: the legacy layers 2–3 log scan was R3 defect F2 and,
// after its partial repair, deep-verify FULL Lane 5 defect L5-D1.
// `classifySimFailure` above now delegates to the same single
// classifier this path uses (`classifyStructuredFailure`).
// ---------------------------------------------------------------------------

const STRUCTURED_FROZEN_RE = /accountfrozen|account is frozen|account frozen/i;
const STRUCTURED_NONTRANSFERABLE_RE = /non-?transferable/i;
const STRUCTURED_PAUSED_RE = /transfers? (are |is )?paused|transferpaused/i;
const STRUCTURED_HOOK_RE = /transfer ?hook[^"]{0,60}(reject|fail|denied|blocked)|(reject|fail|denied)[^"]{0,60}transfer ?hook/i;
const STRUCTURED_LAMPORTS_RE = /invalidaccountforfee|insufficientfundsforfee|insufficient (funds|lamports)|accountnotfunded|insufficientfundsforrent/i;
const STRUCTURED_SLIPPAGE_RE = /slippage/i;
const STRUCTURED_LIQUIDITY_RE = /insufficient liquidity|no liquidity/i;
// Jupiter aggregator v6 program id — byte-verified against the
// recorded live layer-2 simulation fixture (test/fixtures/step6/
// live-sim-layer2.json program lines; it decodes to 32 bytes).
export const JUPITER_PROGRAM_ID = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
// SPL Token / Token-2022 program error codes (the programs' own error
// enums). A bare custom code is PROGRAM-SPECIFIC evidence: it decodes
// to a restriction ONLY when the failing instruction is attributed to
// the Token/Token-2022 program, or when independent on-chain state
// corroborates the restriction (L5-D1 pass 2 — see the classifier).
//   17 AccountFrozen — both Token and Token-2022.
//   37 — Token-2022 only: the mint's non-transferable extension makes
//        transfers impossible (TransferDisabled class).
//   67 MintPaused — Token-2022 only: the mint's pausable extension is
//        currently paused.
// 19 NonTransferable is NOT in the classic enum — do not guess codes
// beyond these documented ones.
const TOKEN_CUSTOM_CODES = {
  17: { key: "frozenAccount", programs: [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID], reason: "frozen account: the token program returned its AccountFrozen error (custom 17)", corroboratedReason: "frozen account: the holder's token account reads frozen in its on-chain state, corroborating the unattributed error 17" },
  37: { key: "transferDisabled", programs: [TOKEN_2022_PROGRAM_ID], reason: "non-transferable token: the Token-2022 program returned its transfer-disabled error (custom 37)", corroboratedReason: "non-transferable token: the mint's on-chain state carries the non-transferable extension, corroborating the unattributed error 37" },
  67: { key: "mintPaused", programs: [TOKEN_2022_PROGRAM_ID], reason: "transfers are paused for this mint: the Token-2022 program returned its MintPaused error (custom 67)", corroboratedReason: "transfers are paused for this mint: the mint's on-chain pausable extension reads paused, corroborating the unattributed error 67" },
};
// AMM error code 6001 (0x1771): its meaning is program-specific too.
// It is the slippage-tolerance error for the Jupiter aggregator
// program (the code Jupiter-route failures carry for slippage, as
// pinned by the Step-6 fixtures and Lane 5's repros); for other
// programs it is NOT slippage (e.g. Raydium CPMM 6001 is an
// account-owner mismatch). The class is `ordinary` either way; only
// the REASON differs (L5-D1 pass 2). No other AMM custom code is
// guessed at.
const AMM_CUSTOM_SLIPPAGE = 6001;
const SLIPPAGE_6001_PROGRAMS = new Set([JUPITER_PROGRAM_ID]);

/**
 * Resolve the program id of the instruction at `instructionIndex` in
 * a serialized transaction (legacy or v0 message; static account keys
 * only — an instruction whose program is loaded through an address
 * lookup table is NOT resolvable from the transaction bytes alone and
 * yields null, as does any undecodable input). Returns the base58
 * program id or null. This is ATTRIBUTION only: it identifies WHICH
 * program an instruction invokes; it never classifies by itself.
 */
export function failingInstructionProgramId(transactionBase64, instructionIndex) {
  try {
    if (typeof transactionBase64 !== "string" || !transactionBase64) return null;
    if (!Number.isInteger(instructionIndex) || instructionIndex < 0) return null;
    const raw = typeof Buffer !== "undefined"
      ? Buffer.from(transactionBase64, "base64")
      : Uint8Array.from(atob(transactionBase64), (c) => c.charCodeAt(0));
    let off = 0;
    const readShortvec = () => {
      let value = 0;
      let shift = 0;
      for (;;) {
        if (off >= raw.length) throw new Error("shortvec overrun");
        const b = raw[off++];
        value |= (b & 0x7f) * 2 ** shift;
        shift += 7;
        if (!(b & 0x80)) return value;
      }
    };
    const sigCount = readShortvec();
    off += 64 * sigCount;
    if (off >= raw.length) return null;
    if (raw[off] & 0x80) off += 1; // versioned (v0) message prefix byte
    if (off + 3 > raw.length) return null;
    off += 3; // message header
    const keyCount = readShortvec();
    const keys = [];
    for (let i = 0; i < keyCount; i++) {
      if (off + 32 > raw.length) return null;
      keys.push(base58Encode(raw.slice(off, off + 32)));
      off += 32;
    }
    if (off + 32 > raw.length) return null;
    off += 32; // recent blockhash
    const ixCount = readShortvec();
    for (let i = 0; i < ixCount; i++) {
      if (off >= raw.length) return null;
      const programIdx = raw[off++];
      const acctCount = readShortvec();
      off += acctCount;
      const dataLen = readShortvec();
      if (off + dataLen > raw.length) return null;
      off += dataLen;
      if (i === instructionIndex) return keys[programIdx] ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Attribution for a structured error: the program that owns the
 * failing instruction, from (in order) an explicit by-construction
 * attribution, or the simulated transaction's instruction at the
 * error's index. Null when neither source resolves — never guessed.
 */
function resolveAttribution(err, context) {
  if (context && typeof context.attributedProgramId === "string" && context.attributedProgramId) {
    return context.attributedProgramId;
  }
  const idx = err && typeof err === "object" ? err.InstructionError?.[0] : undefined;
  if (context && typeof context.transactionBase64 === "string" && Number.isInteger(idx)) {
    return failingInstructionProgramId(context.transactionBase64, idx);
  }
  return null;
}

/**
 * Read INDEPENDENT corroboration for a token-restriction reading from
 * on-chain state (jsonParsed reads of the probed holder account and
 * the mint) — read, never inferred from the error or the logs. A
 * failed read leaves the corresponding field unset (no corroboration
 * from that source), never a guessed value.
 */
export async function readRestrictionCorroboration(transport, { holderAddress, mint } = {}) {
  const corroboration = {};
  if (holderAddress) {
    try {
      const res = await transport.call("getAccountInfo", [holderAddress, { encoding: "jsonParsed" }]);
      const info = res?.value?.data?.parsed?.info;
      if (info) corroboration.frozenAccount = info.state === "frozen";
    } catch { /* no corroboration from this source */ }
  }
  if (mint) {
    try {
      const res = await transport.call("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
      const info = res?.value?.data?.parsed?.info;
      const extensions = Array.isArray(info?.extensions) ? info.extensions : null;
      if (info && extensions) {
        corroboration.mintPaused = extensions.some(
          (e) => (e?.extension === "pausableConfig" || e?.extension === "pausable") && e?.state?.paused === true,
        );
        corroboration.transferDisabled = extensions.some((e) => e?.extension === "nonTransferable");
      }
    } catch { /* no corroboration from this source */ }
  }
  return corroboration;
}

/**
 * True only for the TRANSACTION-LOAD form of AccountNotFound: the
 * bare top-level simulation error string. An AccountNotFound nested
 * in an InstructionError is an instruction-execution error, a
 * different situation, and is NOT matched here.
 */
export function isAccountNotFoundError(err) {
  return typeof err === "string" && err === "AccountNotFound";
}

/**
 * L5-D2 — payer-side AccountNotFound classification. A bare
 * `AccountNotFound` simulation error means the transaction failed to
 * LOAD: no instruction ran. Whether that is a probe failure depends
 * on WHICH account is missing, and the error does not name it — so
 * the discrimination is made from on-chain state, never from the
 * error string alone: if the transaction's fee payer (the holder's
 * owner, `payerAddress`) has NO on-chain account, the missing account
 * is the payer side — the probe could not even be loaded, let alone
 * executed — and the outcome is the §1(b) preflight class
 * (`lamports: true` → verdict `unknown`, the probe never ran), with
 * the cause named. If the payer account EXISTS, the missing account
 * is a non-payer account (a pool/route/lookup account): this helper
 * returns null and the existing structured rules classify the error
 * unchanged — AccountNotFound is never blanket-mapped to `unknown`.
 * If the payer read itself fails, existence is unestablished and the
 * helper likewise returns null (existing rules apply; payer-side is
 * never guessed).
 */
export async function classifyPayerAccountNotFound(transport, err, payerAddress) {
  if (!isAccountNotFoundError(err) || !payerAddress || !transport || typeof transport.call !== "function") return null;
  let payerExists;
  try {
    const res = await transport.call("getAccountInfo", [payerAddress, { encoding: "base64" }]);
    payerExists = res?.value !== null && res?.value !== undefined;
  } catch {
    return null;
  }
  if (payerExists) return null;
  return {
    causeClass: CAUSE_CLASSES.INCONCLUSIVE,
    lamports: true,
    payerAccountNotFound: true,
    reason: `the simulation failed at transaction load with AccountNotFound: the fee-payer account ${payerAddress} (the holder's owner) has no on-chain account, so the transaction could not be loaded and no instruction ran — the probe never ran`,
  };
}

/**
 * Flow-level classification for the multi-program paths (layer 2 and
 * the round-trip legs): builds the classifier context from the
 * simulated transaction, and — only when the error is a bare
 * token-restriction code that the transaction does NOT attribute to
 * a program whose enum defines it — reads on-chain corroboration
 * before classifying. Attribution is never guessed: when neither the
 * transaction nor corroboration supports the token reading, the
 * classifier's inconclusive rule applies. A payer-side
 * AccountNotFound load failure (L5-D2) is classified FIRST, via
 * `classifyPayerAccountNotFound`, when `payerAddress` is supplied.
 */
export async function classifyFlowFailure(transport, err, { transactionBase64 = null, holderAddress = null, mint = null, payerAddress = null } = {}) {
  const payerCls = await classifyPayerAccountNotFound(transport, err, payerAddress);
  if (payerCls) return payerCls;
  const context = { transactionBase64 };
  const custom = err && typeof err === "object" ? err.InstructionError?.[1]?.Custom : undefined;
  const spec = custom !== undefined ? TOKEN_CUSTOM_CODES[custom] : undefined;
  if (spec) {
    const attribution = resolveAttribution(err, context);
    if (!attribution || !spec.programs.includes(attribution)) {
      context.corroboration = await readRestrictionCorroboration(transport, { holderAddress, mint });
    }
  }
  return classifyStructuredFailure(err, context);
}

/**
 * THE single failure classifier for every sell-probe path (layers 2–3
 * via `classifySimFailure`, round-trip legs via
 * `classifyFlowFailure`). Input is the STRUCTURED simulation error
 * object plus an optional attribution/corroboration context; logs are
 * never consulted. Returns { causeClass, reason, lamports }. Rules,
 * in order (first match wins):
 *   1. Named fee/rent preflight errors in the error itself
 *      (InvalidAccountForFee, InsufficientFundsForFee/Rent,
 *      AccountNotFunded, insufficient funds/lamports phrasing carried
 *      BY THE ERROR) -> inconclusive, lamports: true (the probe never
 *      ran; §1(b) binds this class to `unknown`).
 *   2. Named frozen error in the error itself (AccountFrozen) ->
 *      confirmed-restriction. (Named/string errors keep this
 *      handling: a named error is the runtime's own decoding, not a
 *      bare program-specific number.)
 *   3. Bare custom code in the Token/Token-2022 restriction set
 *      {17 frozen, 37 transfer-disabled, 67 MintPaused}:
 *        a. the failing instruction is ATTRIBUTED (by construction,
 *           or resolved from the simulated transaction at the error's
 *           index) to a program whose enum defines that code ->
 *           confirmed-restriction;
 *        b. else, independent CORROBORATION read from on-chain state
 *           (context.corroboration: the probed account reads frozen /
 *           the mint reads paused / the mint carries the
 *           non-transferable extension) -> confirmed-restriction;
 *        c. else -> inconclusive, with the honest reason that the
 *           code is not attributable to the token program in this
 *           transaction (a CPI-propagated code from any other
 *           program — an AMM, the aggregator, an arbitrary transfer
 *           hook's own error #17 — is not token evidence).
 *   4. Named non-transferable / transfers-paused / transfer-hook
 *      REJECTION errors carried by the error itself (a decoded named
 *      error or a rejection phrase inside the error value — never a
 *      log line) -> confirmed-restriction.
 *   5. Named slippage error in the error itself -> ordinary
 *      (slippage reason). Bare Custom 6001 -> ordinary either way,
 *      but the slippage REASON is stated only when the failing
 *      instruction is attributed to a program whose 6001 IS slippage
 *      (the Jupiter aggregator); otherwise a neutral ordinary reason
 *      is used (6001 is program-specific — e.g. Raydium CPMM's 6001
 *      is an account-owner mismatch, not slippage).
 *   6. Named insufficient-liquidity error in the error itself ->
 *      ordinary.
 *   7. Anything else (undecodable custom codes, opaque runtime
 *      errors, missing error detail) -> inconclusive (the F5 rule:
 *      no cause is asserted without evidence).
 * `confirmed-restriction` can therefore arise ONLY from rules 2, 3a,
 * 3b and 4 — a restriction decoded from the error itself WITH
 * attribution or corroboration, or a named restriction error — never
 * from log text, never from a bare unattributed code.
 */
export function classifyStructuredFailure(err, context = {}) {
  const errText = typeof err === "string" ? err : err && typeof err === "object" ? JSON.stringify(err) : "";
  const custom = err && typeof err === "object" ? err.InstructionError?.[1]?.Custom : undefined;
  if (STRUCTURED_LAMPORTS_RE.test(errText)) {
    return {
      causeClass: CAUSE_CLASSES.INCONCLUSIVE,
      lamports: true,
      reason: "the simulation failed on lamports/fees for the holder-payer, so the probe could not be paid for in simulation",
    };
  }
  if (STRUCTURED_FROZEN_RE.test(errText)) {
    return { causeClass: CAUSE_CLASSES.CONFIRMED_RESTRICTION, lamports: false, reason: "frozen account: the holder's token account is frozen" };
  }
  const tokenSpec = custom !== undefined ? TOKEN_CUSTOM_CODES[custom] : undefined;
  if (tokenSpec) {
    const attribution = resolveAttribution(err, context);
    if (attribution && tokenSpec.programs.includes(attribution)) {
      return { causeClass: CAUSE_CLASSES.CONFIRMED_RESTRICTION, lamports: false, reason: tokenSpec.reason };
    }
    if (context?.corroboration?.[tokenSpec.key] === true) {
      return { causeClass: CAUSE_CLASSES.CONFIRMED_RESTRICTION, lamports: false, reason: tokenSpec.corroboratedReason };
    }
    return {
      causeClass: CAUSE_CLASSES.INCONCLUSIVE,
      lamports: false,
      reason: `an instruction failed with error ${custom}, which is not attributable to the token program in this transaction`,
    };
  }
  if (STRUCTURED_NONTRANSFERABLE_RE.test(errText)) {
    return { causeClass: CAUSE_CLASSES.CONFIRMED_RESTRICTION, lamports: false, reason: "non-transferable token: transfers are blocked by the mint's non-transferable extension" };
  }
  if (STRUCTURED_PAUSED_RE.test(errText)) {
    return { causeClass: CAUSE_CLASSES.CONFIRMED_RESTRICTION, lamports: false, reason: "transfers are paused for this mint" };
  }
  if (STRUCTURED_HOOK_RE.test(errText)) {
    return { causeClass: CAUSE_CLASSES.CONFIRMED_RESTRICTION, lamports: false, reason: "transfer-hook rejection: the mint's transfer hook rejected this transfer" };
  }
  if (STRUCTURED_SLIPPAGE_RE.test(errText)) {
    return { causeClass: CAUSE_CLASSES.ORDINARY, lamports: false, reason: "slippage: the route's output fell outside the slippage tolerance at simulation time" };
  }
  if (custom === AMM_CUSTOM_SLIPPAGE) {
    const attribution = resolveAttribution(err, context);
    if (attribution && SLIPPAGE_6001_PROGRAMS.has(attribution)) {
      return { causeClass: CAUSE_CLASSES.ORDINARY, lamports: false, reason: "slippage: the route's output fell outside the slippage tolerance at simulation time" };
    }
    return { causeClass: CAUSE_CLASSES.ORDINARY, lamports: false, reason: "ordinary program failure: an instruction failed with error 6001, a program-specific code whose cause is not further decoded for the failing program in this transaction" };
  }
  if (STRUCTURED_LIQUIDITY_RE.test(errText)) {
    return { causeClass: CAUSE_CLASSES.ORDINARY, lamports: false, reason: "pool state / insufficient liquidity on the simulated route" };
  }
  return {
    causeClass: CAUSE_CLASSES.INCONCLUSIVE,
    lamports: false,
    reason: `program error during simulation (${errText.slice(0, 200) || "no error detail"})`,
  };
}

/** §A.2 wording shape adapted to round-trip parameters. Basis-aware
 *  (F-V1-R1): the loss figure is called "measured" ONLY when it was
 *  measured from simulation state (`measured: true`, the
 *  measured-output-delta basis). On the quote-output basis the figure
 *  is stated plainly, with no measurement claim — a quote-derived
 *  figure is never labelled measured (§10.9 item 1); the basis and
 *  the reason live in the evidence fields. */
export function roundTripSuccessWording({ buyAmountLabel, tokenAmountLabel, venue, slot, lossPct, dust = false, measured = true, probeValueUsd = undefined }) {
  const sizeLabel = probeSizeLabel({ dust, probeValueUsd });
  const slotPart = slot === null || slot === undefined ? "" : ` at slot ${slot}`;
  const lossNum = Number(lossPct);
  const isGain = Number.isFinite(lossNum) && lossNum < 0;
  const absPct = isGain ? Math.abs(lossNum).toFixed(4) : lossPct;
  const outcomeClause = isGain
    ? (measured
        ? `for a measured net gain of ${absPct}%`
        : `for a net gain of ${absPct}% (quote-derived basis)`)
    : (measured
        ? `for a measured round-trip loss of ${lossPct}%`
        : `for a round-trip loss of ${lossPct}% (quote-derived basis)`);
  return (
    `A round trip of ${buyAmountLabel} via ${venue} simulated successfully${slotPart}${sizeLabel}: ` +
    `the buy leg received ${tokenAmountLabel} and the sell leg sold that full amount back, ` +
    `${outcomeClause}. ` +
    "This proves only that this round trip, of this size, by this account, at this moment, passed. " +
    "A larger round trip, a round trip by a different account, or a later round trip can still fail — " +
    "size-selective or later-activated restrictions (transfer hooks, freeze, pause) can pass " +
    "this probe and still block a real exit."
  );
}

export function roundTripFailureWording({ buyAmountLabel, venue, slot, leg, reason, causeClass, dust = false, probeValueUsd = undefined }) {
  const sizeLabel = probeSizeLabel({ dust, probeValueUsd });
  const cls = CAUSE_CLASS_LABELS[causeClass] ?? "inconclusive";
  const slotPart = slot === null || slot === undefined ? "" : ` at slot ${slot}`;
  return (
    `A round trip of ${buyAmountLabel} via ${venue} failed in simulation${slotPart}${sizeLabel}: ` +
    `the ${leg} leg failed: ${reason} (cause class: ${cls}). This proves only that this round trip, ` +
    "of this size, by this account, at this moment, failed in simulation. It is not a finding " +
    "about any other amount, account, or moment."
  );
}

function lossPctString(buyIn, sellOut) {
  // Loss % = (in - out) / in * 100, 4 decimal places. Negative = gain.
  // WHICH "out" figure feeds this is the F-V1 question: the caller
  // passes the simulation-measured output delta when one is
  // obtainable, otherwise the sell quote's outAmount, and records
  // which in evidence.loss_basis (see runRoundTripSimulation).
  const inN = Number(buyIn);
  const pct = ((inN - Number(sellOut)) / inN) * 100;
  return (Math.round(pct * 10000) / 10000).toFixed(4);
}

// ---------------------------------------------------------------------------
// F-V1 repair (verifier finding, solve-enhance round): the round-trip
// loss % must be measured on BOTH sides from simulation state wherever
// the simulation response makes that possible.
//
// What a sell-leg simulateTransaction response actually carries for
// the output side (investigated live against the WIF sell route and
// pinned by the appended F-V1 tests):
//   - `accounts` holds the POST-simulation state of exactly the
//     accounts requested in the simulation config — no others. The
//     pre-fix code requested only the holder's token account, so the
//     SOL receipt was never in the response at all.
//   - Requesting the holder OWNER's system account returns its
//     post-simulation `lamports`. With wrapAndUnwrapSol (the Jupiter
//     client above always sets it), a SOL-output sell unwraps into
//     that account, so: gross SOL out = (post − pre) lamports + the
//     transaction fee the payer was charged in the same simulation.
//     The pre balance is read on-chain (getBalance) just before the
//     simulation — a read, not a quote.
//   - The fee: current RPC responses DO carry a `fee` field (the
//     live WIF sell simulation returned fee 5000, exactly the owner
//     lamport shortfall vs the quote: delta 997,707 + fee 5,000 =
//     quoted 1,002,707). That field is preferred. When it is absent,
//     the fee is derived from the transaction itself: base fee 5000
//     lamports × signature count, plus the priority fee =
//     SetComputeUnitPrice (micro-lamports per CU, decoded from the
//     transaction's ComputeBudget instruction) × unitsConsumed
//     (which the response carries) / 1e6, rounded up. If neither
//     source yields the fee, the gross output is NOT reliably
//     derivable and the caller falls back to the quote figure,
//     labelled as such. (The response also carries preBalances /
//     postBalances arrays, but those are indexed by the transaction's
//     account keys; the requested-account lamports used here need no
//     transaction decoding to attribute.)
//   - A residual WSOL balance can remain in the owner's WSOL ATA if a
//     route leaves one open; that account is requested too and any
//     post-simulation token balance in it is added to the gross out.
//   - For a non-SOL output mint, the owner's output-token ATA is
//     requested and the gross out is its post − pre token delta
//     (pre read on-chain just before the simulation). No fee addback
//     is needed: the fee is paid in SOL, not in the output token.
// ---------------------------------------------------------------------------

export const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";
export const BASE_FEE_LAMPORTS_PER_SIGNATURE = 5000n;

/**
 * Decode the fee inputs of a serialized transaction (legacy or v0):
 * the signature count (→ base fee) and the ComputeBudget
 * SetComputeUnitPrice value, if the transaction carries one.
 * Returns null when the bytes cannot be decoded — the caller treats
 * an undecodable transaction as "fee not derivable", never guesses.
 */
export function deriveTxFeeInfo(txBase64) {
  try {
    const raw = typeof Buffer !== "undefined" ? Buffer.from(txBase64, "base64") : Uint8Array.from(atob(txBase64), (c) => c.charCodeAt(0));
    let off = 0;
    const readShortvec = () => {
      let value = 0;
      let shift = 0;
      for (;;) {
        if (off >= raw.length) throw new Error("shortvec overrun");
        const b = raw[off++];
        value |= (b & 0x7f) * 2 ** shift;
        shift += 7;
        if (!(b & 0x80)) return value;
      }
    };
    const sigCount = readShortvec();
    off += 64 * sigCount;
    if (off >= raw.length) return null;
    if (raw[off] & 0x80) off += 1; // versioned (v0) message prefix byte
    if (off + 3 > raw.length) return null;
    off += 3; // message header
    const keyCount = readShortvec();
    const keys = [];
    for (let i = 0; i < keyCount; i++) {
      if (off + 32 > raw.length) return null;
      keys.push(base58Encode(raw.slice(off, off + 32)));
      off += 32;
    }
    if (off + 32 > raw.length) return null;
    off += 32; // recent blockhash
    const ixCount = readShortvec();
    let computeUnitPriceMicroLamports = null;
    for (let i = 0; i < ixCount; i++) {
      if (off >= raw.length) return null;
      const programIdx = raw[off++];
      const acctCount = readShortvec();
      off += acctCount;
      const dataLen = readShortvec();
      if (off + dataLen > raw.length) return null;
      const data = raw.slice(off, off + dataLen);
      off += dataLen;
      if (keys[programIdx] === COMPUTE_BUDGET_PROGRAM_ID && data.length >= 9 && data[0] === 3) {
        // SetComputeUnitPrice: discriminator 3 + u64 LE micro-lamports/CU
        computeUnitPriceMicroLamports = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(1, true);
      }
    }
    return {
      signatures: sigCount,
      base_fee_lamports: (BASE_FEE_LAMPORTS_PER_SIGNATURE * BigInt(sigCount)).toString(),
      compute_unit_price_micro_lamports: computeUnitPriceMicroLamports === null ? null : computeUnitPriceMicroLamports.toString(),
    };
  } catch {
    return null;
  }
}

/**
 * Derive the total fee a transaction was charged in simulation:
 * base fee + priority fee (price × unitsConsumed / 1e6, rounded up —
 * the runtime charges ceil). Returns { total_lamports, base_fee_
 * lamports, priority_fee_lamports, units_consumed } or null when any
 * needed input is missing/undecodable.
 */
export function deriveSimFee(txBase64, unitsConsumed) {
  const info = deriveTxFeeInfo(txBase64);
  if (!info) return null;
  const base = BigInt(info.base_fee_lamports);
  let priority = 0n;
  if (info.compute_unit_price_micro_lamports !== null) {
    if (unitsConsumed === null || unitsConsumed === undefined) return null;
    const units = BigInt(Math.trunc(Number(unitsConsumed)));
    priority = (BigInt(info.compute_unit_price_micro_lamports) * units + 999999n) / 1000000n;
  }
  return {
    base_fee_lamports: base.toString(),
    priority_fee_lamports: priority.toString(),
    total_lamports: (base + priority).toString(),
    units_consumed: unitsConsumed === null || unitsConsumed === undefined ? null : Number(unitsConsumed),
  };
}

/**
 * Run the §10.9 item 1 round-trip probe.
 *
 * @param {string} mint
 * @param {object} options
 * @param {object} options.transport  buyer's-RPC transport { call(method, params) }
 * @param {object} options.jupiter    Jupiter client (createJupiterClient)
 * @param {object} options.holder     { address, owner, amountRaw } — holder token account (must be the owner's ATA for the buy leg's receipt to land in it; verified live for the Step-6 WIF holder)
 * @param {string|number|bigint} options.buyAmountRaw  input-asset amount spent on the buy leg (default input: SOL lamports)
 * @param {string} [options.inputMint]  input asset mint (default SOL)
 * @param {number|null} [options.decimals]
 * @param {string} [options.tokenProgramId]
 * @param {boolean} [options.dust]
 * @param {object|null} [options.holderSource]  item-6 holder-source marking, carried into coverage
 */
export async function runRoundTripSimulation(mint, options = {}) {
  const {
    transport,
    jupiter = null,
    holder,
    buyAmountRaw,
    inputMint = SOL_MINT,
    decimals = null,
    tokenProgramId = TOKEN_PROGRAM_ID,
    dust = false,
    holderSource = null,
  } = options;
  if (!transport || typeof transport.call !== "function") {
    throw new TypeError("sellsim: options.transport with a call(method, params) function is required");
  }
  if (!holder?.address || !holder?.owner) {
    throw new TypeError("sellsim: options.holder { address, owner } (the holder's token account) is required");
  }
  if (buyAmountRaw === undefined) {
    throw new TypeError("sellsim: options.buyAmountRaw (the buy leg's input amount) is required");
  }
  const buyIn = String(buyAmountRaw);
  const inputLabel = inputMint === SOL_MINT ? "SOL lamports" : `base units of ${inputMint}`;
  const buyAmountLabel = `${buyIn} ${inputLabel} of input for ${mint}`;
  const result = {
    mint,
    kind: "round-trip",
    verdict: "unknown",
    verdict_text: "unknown",
    leg: null,
    cause_class: null,
    reason: null,
    route: null,
    round_trip_loss_pct: null,
    round_trip_loss_raw: null,
    evidence: {
      venue: null,
      buy: null,
      sell: null,
      slot: null,
      no_route_found: false,
      no_route_leg: null,
      jupiter_status: "not-tried",
      chaining: {
        mode: "independent-simulations-at-matched-amounts",
        chained_state: false,
        note: "simulateTransaction runs one transaction against current on-chain state; no public RPC mode feeds one simulation's post-state into the next. The sell leg's amount is the buy leg's verified receipt amount, simulated against the holder's current on-chain balance (see sell_precondition).",
      },
      sell_precondition: null,
      loss_basis: null,
      loss_basis_reason: null,
    },
    wording: null,
    not_proof: WHAT_SUCCESS_DOES_NOT_PROVE,
    dust: Boolean(dust),
    sell_block: null,
  };
  if (holderSource) {
    result.evidence.holder_source = holderSource;
    result.coverage = {
      holder_resolution: holderSource.degraded ? "degraded-sample" : "largest-holder",
      degraded: Boolean(holderSource.degraded),
      holder_source: holderSource.source ?? null,
      degradation_reason: holderSource.degraded ? holderSource.reason ?? null : null,
    };
  }
  let probeValueUsd = estimateProbeUsdValue({
    inputMint,
    amountRaw: buyIn,
    decimals: inputMint === SOL_MINT ? 9 : 6,
    quote: null,
    inputPriceUsd: options.inputPriceUsd ?? null,
    solPriceUsd: options.solPriceUsd ?? null,
  });
  if (typeof probeValueUsd === "number" && Number.isFinite(probeValueUsd) && probeValueUsd < DUST_PROBE_THRESHOLD_USD) {
    result.dust = true;
  }
  const finishRtUnknown = ({ venue = null, slot = null, reason, leg = null }) => {
    result.verdict = "unknown";
    result.cause_class = CAUSE_CLASSES.INCONCLUSIVE;
    result.reason = reason;
    result.leg = leg;
    result.evidence.venue = venue;
    result.evidence.slot = slot;
    result.wording = unknownWording({ amount: buyAmountLabel, venue: venue ?? "no venue", slot, reason, dust: result.dust, probeValueUsd });
    result.verdict_text = result.wording;
    return result;
  };
  const finishRtFailure = ({ venue, slot, leg, reason, causeClass, err }) => {
    result.verdict = "failed";
    result.verdict_text = `round-trip attempt failed: ${leg} leg: ${reason}`;
    result.cause_class = causeClass;
    result.reason = reason;
    result.leg = leg;
    result.evidence.venue = venue;
    result.evidence.slot = slot;
    if (leg === "buy") result.evidence.buy = { ...(result.evidence.buy ?? {}), err: err ?? null };
    if (leg === "sell") result.evidence.sell = { ...(result.evidence.sell ?? {}), err: err ?? null };
    result.wording = roundTripFailureWording({ buyAmountLabel, venue, slot, leg, reason, causeClass, dust: result.dust, probeValueUsd });
    if (leg === "sell" && causeClass === CAUSE_CLASSES.CONFIRMED_RESTRICTION) {
      // Same §10.2 discipline as the sell probe: a sell leg blocked by
      // a confirmed restriction is a hard-gate input.
      result.sell_block = { gate_key: "sellProbeBlocked", cause_class: causeClass, reason, wording: result.wording };
    }
    return result;
  };

  if (!jupiter) {
    return finishRtUnknown({ reason: "no Jupiter client was supplied; the round-trip probe needs Jupiter to build both legs" });
  }

  // --- Buy leg ---------------------------------------------------------
  let buyQuote = null;
  try {
    buyQuote = await jupiter.getQuote({ inputMint, outputMint: mint, amount: buyIn });
    result.evidence.jupiter_status = buyQuote ? "route-found" : "no-route";
  } catch (err) {
    result.evidence.jupiter_status = err?.kind === "rate-limited" ? "rate-limited" : "unavailable";
    return finishRtUnknown({
      reason: `Jupiter's free lite API was ${result.evidence.jupiter_status} (${err.message}); the round-trip probe could not run`,
    });
  }
  if (!buyQuote) {
    result.evidence.no_route_found = true;
    result.evidence.no_route_leg = "buy";
    return finishRtUnknown({ leg: "buy", reason: "no Jupiter route was found for the buy leg; a missing route is recorded, never reported as a failed round trip" });
  }
  probeValueUsd = estimateProbeUsdValue({
    inputMint,
    amountRaw: buyIn,
    decimals: inputMint === SOL_MINT ? 9 : 6,
    quote: buyQuote,
    inputPriceUsd: options.inputPriceUsd ?? null,
    solPriceUsd: options.solPriceUsd ?? null,
  });
  if (typeof probeValueUsd === "number" && Number.isFinite(probeValueUsd) && probeValueUsd < DUST_PROBE_THRESHOLD_USD) {
    result.dust = true;
  }
  const buyLabels = (buyQuote.routePlan ?? []).map((r) => r.swapInfo?.label).filter(Boolean);
  const buyVenue = `Jupiter route (${buyLabels.join(" -> ") || "aggregated"})`;
  const tokenAmount = String(buyQuote.outAmount);
  const tokenAmountLabel = `${tokenAmount} base units of ${mint}`;
  result.evidence.buy = {
    venue: buyVenue,
    in_amount: buyIn,
    out_amount: tokenAmount,
    route_plan: buyLabels,
    slot: null,
    balance_change: null,
    err: null,
  };

  let buySwap;
  try {
    buySwap = await jupiter.buildSwap({ quoteResponse: buyQuote, userPublicKey: holder.owner });
  } catch (err) {
    return finishRtUnknown({ venue: buyVenue, leg: "buy", reason: `Jupiter built a buy route but the swap build failed (${err.message})` });
  }
  // The buy receipt lands in the holder owner's ATA for this mint. For
  // the Step-6 holder shape that IS holder.address (verified live);
  // when it differs, the ATA is simulated and its pre-balance read.
  let ata = holder.address;
  try { ata = deriveAta(holder.owner, mint, tokenProgramId); } catch { ata = holder.address; }
  let buyPre = null;
  if (ata === holder.address) {
    buyPre = holder.amountRaw !== undefined ? BigInt(holder.amountRaw) : null;
  } else {
    try {
      const bal = await transport.call("getTokenAccountBalance", [ata]);
      const amt = bal?.value?.amount;
      buyPre = typeof amt === "string" && /^\d+$/.test(amt) ? BigInt(amt) : null;
    } catch { buyPre = null; }
  }
  let buySim;
  try {
    buySim = await simulate(transport, buySwap.swapTransaction, [ata]);
  } catch (err) {
    return finishRtUnknown({ venue: buyVenue, leg: "buy", reason: `the buyer's RPC could not simulate the buy transaction (${err.message})` });
  }
  const buySlot = buySim?.context?.slot ?? null;
  result.evidence.buy.slot = buySlot;
  if (!buySim) return finishRtUnknown({ venue: buyVenue, leg: "buy", reason: "the RPC returned no simulation result for the buy transaction" });
  if (buySim.err) {
    const cls = await classifyFlowFailure(transport, buySim.err, {
      transactionBase64: buySwap.swapTransaction,
      holderAddress: holder.address,
      mint,
      payerAddress: holder.owner,
    });
    if (cls.lamports) return finishRtUnknown({ venue: buyVenue, slot: buySlot, leg: "buy", reason: cls.reason });
    return finishRtFailure({ venue: buyVenue, slot: buySlot, leg: "buy", reason: cls.reason, causeClass: cls.causeClass, err: buySim.err });
  }
  const buyPost = postTokenAmount(buySim, 0);
  if (buyPost === null || buyPre === null) {
    return finishRtUnknown({ venue: buyVenue, slot: buySlot, leg: "buy", reason: "the buy simulation reported no error, but the expected balance change could not be verified from the simulation result, so success is not claimed" });
  }
  const buyIncrease = buyPost - buyPre;
  result.evidence.buy.balance_change = { account: ata, pre_raw: buyPre.toString(), post_raw: buyPost.toString(), increase_raw: buyIncrease.toString() };
  if (buyIncrease <= 0n) {
    return finishRtUnknown({ venue: buyVenue, slot: buySlot, leg: "buy", reason: `the buy simulation reported no error, but the holder's token balance did not increase (change ${buyIncrease} base units), so success is not claimed` });
  }
  // The sell leg's amount is the buy leg's MEASURED receipt, not the
  // quote's outAmount: a quote is computed moments before simulation
  // and a live AMM's simulated output can differ from it by a few base
  // units (observed live on WIF: quoted 499852, simulated receipt
  // 499845). The quoted figure stays in evidence.buy.out_amount; the
  // measured receipt is evidence.buy.receipt_amount and drives the
  // sell leg, so the round trip is measured end to end.
  result.evidence.buy.quoted_out_amount = tokenAmount;
  result.evidence.buy.receipt_amount = buyIncrease.toString();
  const sellAmount = buyIncrease.toString();
  const sellAmountLabel = `${sellAmount} base units of ${mint}`;

  // --- Sell leg (amount = the buy leg's verified receipt) --------------
  result.evidence.sell_precondition = {
    holder_balance_raw: holder.amountRaw !== undefined ? String(holder.amountRaw) : null,
    sell_amount_raw: sellAmount,
    covered_by_current_balance:
      holder.amountRaw !== undefined ? BigInt(holder.amountRaw) >= BigInt(sellAmount) : null,
    note: "the sell leg is simulated against the holder's CURRENT on-chain balance, not against the buy leg's simulated post-state (no public RPC chains simulation state)",
  };
  let sellQuote = null;
  try {
    sellQuote = await jupiter.getQuote({ inputMint: mint, outputMint: inputMint, amount: sellAmount });
  } catch (err) {
    result.evidence.jupiter_status = err?.kind === "rate-limited" ? "rate-limited" : "unavailable";
    return finishRtUnknown({ venue: buyVenue, slot: buySlot, leg: "sell", reason: `Jupiter's free lite API was ${result.evidence.jupiter_status} (${err.message}); the sell leg could not be quoted` });
  }
  if (!sellQuote) {
    result.evidence.no_route_found = true;
    result.evidence.no_route_leg = "sell";
    return finishRtUnknown({ venue: buyVenue, slot: buySlot, leg: "sell", reason: "no Jupiter route was found for the sell leg; a missing route is recorded, never reported as a failed round trip" });
  }
  const sellLabels = (sellQuote.routePlan ?? []).map((r) => r.swapInfo?.label).filter(Boolean);
  const sellVenue = `Jupiter route (${sellLabels.join(" -> ") || "aggregated"})`;
  const venue = `${buyVenue} (buy) / ${sellVenue} (sell)`;
  result.route = {
    venue,
    buy: { input_mint: inputMint, output_mint: mint, in_amount: buyIn, out_amount: tokenAmount, route_plan: buyLabels },
    sell: { input_mint: mint, output_mint: inputMint, in_amount: sellAmount, out_amount: sellQuote.outAmount ?? null, route_plan: sellLabels },
  };
  result.evidence.sell = {
    venue: sellVenue,
    in_amount: sellAmount,
    out_amount: sellQuote.outAmount ?? null,
    route_plan: sellLabels,
    slot: null,
    balance_change: null,
    err: null,
  };
  let sellSwap;
  try {
    sellSwap = await jupiter.buildSwap({ quoteResponse: sellQuote, userPublicKey: holder.owner });
  } catch (err) {
    return finishRtUnknown({ venue, slot: buySlot, leg: "sell", reason: `Jupiter built a sell route but the swap build failed (${err.message})` });
  }
  // --- F-V1: prepare the OUTPUT-side measurement ---------------------
  // Request, alongside the holder's token account (index 0, the
  // verdict-bearing account exactly as before), the accounts that
  // carry the sell's output: for a SOL output, the holder owner's
  // system account (the unwrapped receipt lands there) and the
  // owner's WSOL ATA (any residual wrapped balance); for a token
  // output, the owner's ATA for the output mint. Pre-balances are
  // read on-chain just before the simulation. Any read that fails
  // leaves that side unmeasurable — the loss then falls back to the
  // quote figure, labelled quote-derived in the evidence (never
  // presented as measured). None of this touches the verdict rule:
  // success still requires the verified token-side decrease below.
  const outputIsSol = inputMint === SOL_MINT;
  const sellSimAccounts = [holder.address];
  let outAcctIndex = -1; // owner's system account (SOL) or output ATA (token)
  let wsolAcctIndex = -1;
  let wsolPre = null;
  let outPreLamports = null;
  let outPreToken = null;
  let outputAccount = null;
  if (outputIsSol) {
    outputAccount = holder.owner;
    outAcctIndex = sellSimAccounts.length;
    sellSimAccounts.push(holder.owner);
    try {
      const bal = await transport.call("getBalance", [holder.owner]);
      const v = bal?.value;
      outPreLamports = typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
    } catch { outPreLamports = null; }
    try {
      const wsolAta = deriveAta(holder.owner, SOL_MINT, TOKEN_PROGRAM_ID);
      if (!sellSimAccounts.includes(wsolAta)) {
        wsolAcctIndex = sellSimAccounts.length;
        sellSimAccounts.push(wsolAta);
        try {
          const wbal = await transport.call("getTokenAccountBalance", [wsolAta]);
          const amt = wbal?.value?.amount;
          wsolPre = typeof amt === "string" && /^\d+$/.test(amt) ? BigInt(amt) : null;
        } catch (err) {
          const msg = err?.message ?? String(err);
          // Solana RPC returns -32602 "could not find account" when an ATA has never been created -> pre-balance 0.
          if (err?.code === -32602 || /could not find account|not found|does not exist/i.test(msg)) {
            wsolPre = 0n;
          } else {
            wsolPre = null;
          }
        }
      }
    } catch { wsolAcctIndex = -1; wsolPre = null; }
  } else {
    try {
      const outAta = deriveAta(holder.owner, inputMint, TOKEN_PROGRAM_ID);
      outputAccount = outAta;
      if (outAta !== holder.address) {
        outAcctIndex = sellSimAccounts.length;
        sellSimAccounts.push(outAta);
        try {
          const bal = await transport.call("getTokenAccountBalance", [outAta]);
          const amt = bal?.value?.amount;
          outPreToken = typeof amt === "string" && /^\d+$/.test(amt) ? BigInt(amt) : null;
        } catch { outPreToken = null; }
      }
    } catch { outputAccount = null; outAcctIndex = -1; }
  }
  result.evidence.sell.output_account = outputAccount;
  let sellSim;
  try {
    sellSim = await simulate(transport, sellSwap.swapTransaction, sellSimAccounts);
  } catch (err) {
    return finishRtUnknown({ venue, leg: "sell", reason: `the buyer's RPC could not simulate the sell transaction (${err.message})` });
  }
  const sellSlot = sellSim?.context?.slot ?? null;
  result.evidence.sell.slot = sellSlot;
  if (!sellSim) return finishRtUnknown({ venue, leg: "sell", reason: "the RPC returned no simulation result for the sell transaction" });
  if (sellSim.err) {
    const cls = await classifyFlowFailure(transport, sellSim.err, {
      transactionBase64: sellSwap.swapTransaction,
      holderAddress: holder.address,
      mint,
      payerAddress: holder.owner,
    });
    if (cls.lamports) return finishRtUnknown({ venue, slot: sellSlot, leg: "sell", reason: cls.reason });
    return finishRtFailure({ venue, slot: sellSlot, leg: "sell", reason: cls.reason, causeClass: cls.causeClass, err: sellSim.err });
  }
  const sellPost = postTokenAmount(sellSim, 0);
  const sellPre = holder.amountRaw !== undefined ? BigInt(holder.amountRaw) : null;
  if (sellPost === null || sellPre === null) {
    return finishRtUnknown({ venue, slot: sellSlot, leg: "sell", reason: "the sell simulation reported no error, but the expected balance change could not be verified from the simulation result, so success is not claimed" });
  }
  const sellDecrease = sellPre - sellPost;
  result.evidence.sell.balance_change = { account: holder.address, pre_raw: sellPre.toString(), post_raw: sellPost.toString(), decrease_raw: sellDecrease.toString() };
  if (sellDecrease !== BigInt(sellAmount)) {
    return finishRtUnknown({ venue, slot: sellSlot, leg: "sell", reason: `the sell simulation reported no error, but the holder's token balance changed by ${sellDecrease} base units instead of the expected ${sellAmount}, so success is not claimed` });
  }

  // --- Success: round-trip loss, measured on BOTH sides where the
  // simulation response allows (F-V1 repair) --------------------------
  // The token-side decrease above is verified exactly as before (the
  // verdict rule is unchanged). For the OUTPUT side, derive the gross
  // output from simulation state; only when that is not obtainable
  // for this route shape does the sell quote's outAmount feed the
  // figure — and the evidence then says so (loss_basis).
  let measuredOut = null; // { gross_out_raw, method, ...raw deltas }
  let unmeasuredReason = null;
  if (outputIsSol) {
    const ownerAcct = outAcctIndex >= 0 ? sellSim.accounts?.[outAcctIndex] : null;
    const postLamports = typeof ownerAcct?.lamports === "number" ? BigInt(ownerAcct.lamports) : null;
    if (outPreLamports === null) {
      unmeasuredReason = "the holder owner's pre-simulation SOL balance could not be read, so the output-side lamport delta is not measurable";
    } else if (postLamports === null) {
      unmeasuredReason = "the sell simulation result carried no post-simulation lamports for the holder owner's account, so the output-side lamport delta is not measurable";
    } else {
      // Fee source, in order of reliability: the simulation response's
      // own `fee` field (present in live responses — the WIF sell
      // simulation returned fee 5000, exactly the owner lamport
      // shortfall vs the quote), else the fee derived from the
      // transaction (base + priority, deriveSimFee).
      let fee = null;
      if (typeof sellSim.fee === "number" && Number.isSafeInteger(sellSim.fee) && sellSim.fee >= 0) {
        fee = { total_lamports: String(sellSim.fee), source: "simulation-response" };
      } else {
        const derived = deriveSimFee(sellSwap.swapTransaction, sellSim.unitsConsumed);
        if (derived) fee = { ...derived, total_lamports: derived.total_lamports, source: "transaction-derived" };
      }
      if (!fee) {
        unmeasuredReason = "the sell transaction's fee was neither carried by the simulation response nor derivable from the transaction (undecodable transaction or missing unitsConsumed), so the gross SOL output cannot be separated from the fee the payer was charged";
      } else {
        let wsolResidual = 0n;
        let wsolOk = true;
        if (wsolAcctIndex >= 0) {
          const w = sellSim.accounts?.[wsolAcctIndex];
          if (w === null || w === undefined || w.lamports === 0) {
            // Closed / never existed post-simulation (live shape: the
            // RPC returns a zero-lamport system-owned shell for a
            // nonexistent requested account) — no residual possible.
            wsolResidual = 0n;
          } else {
            const amt = w?.data?.parsed?.info?.tokenAmount?.amount;
            if (typeof amt === "string" && /^\d+$/.test(amt)) {
              const wsolPost = BigInt(amt);
              if (wsolPost === 0n) {
                wsolResidual = 0n;
              } else if (wsolPre === null) {
                wsolOk = false;
              } else {
                wsolResidual = wsolPost > wsolPre ? wsolPost - wsolPre : 0n;
              }
            } else {
              wsolOk = false;
            }
          }
        }
        if (!wsolOk) {
          unmeasuredReason = "the sell simulation result carried an unreadable WSOL account state or unavailable pre-simulation WSOL balance, so a residual wrapped delta cannot be measured";
        } else {
          const lamportDelta = postLamports - outPreLamports;
          const gross = lamportDelta + BigInt(fee.total_lamports) + wsolResidual;
          if (gross <= 0n) {
            unmeasuredReason = `the measured output-side delta implies a non-positive gross output (${gross} lamports after fee addback), which is not a credible receipt figure`;
          } else {
            measuredOut = {
              method: "owner-lamports-delta-plus-fee-addback",
              output_account: holder.owner,
              pre_lamports: outPreLamports.toString(),
              post_lamports: postLamports.toString(),
              lamport_delta_raw: lamportDelta.toString(),
              fee_lamports: fee.total_lamports,
              fee_detail: fee,
              wsol_residual_raw: wsolResidual.toString(),
              gross_out_raw: gross.toString(),
            };
          }
        }
      }
    }
  } else {
    const postOut = outAcctIndex >= 0 ? postTokenAmount(sellSim, outAcctIndex) : null;
    if (outputAccount === null || outAcctIndex < 0) {
      unmeasuredReason = "the owner's output-token account could not be derived, so the output-side token delta is not measurable";
    } else if (outPreToken === null) {
      unmeasuredReason = "the output-token account's pre-simulation balance could not be read, so the output-side token delta is not measurable";
    } else if (postOut === null) {
      unmeasuredReason = "the sell simulation result carried no post-simulation balance for the output-token account, so the output-side token delta is not measurable";
    } else if (postOut <= outPreToken) {
      unmeasuredReason = `the measured output-token delta is not positive (pre ${outPreToken}, post ${postOut}), which is not a credible receipt figure`;
    } else {
      measuredOut = {
        method: "output-token-account-delta",
        output_account: outputAccount,
        pre_raw: outPreToken.toString(),
        post_raw: postOut.toString(),
        gross_out_raw: (postOut - outPreToken).toString(),
      };
    }
  }
  result.evidence.sell.output_delta = measuredOut;
  result.evidence.sell.quoted_out_amount = sellQuote.outAmount !== undefined && sellQuote.outAmount !== null ? String(sellQuote.outAmount) : null;
  let sellOut;
  if (measuredOut) {
    sellOut = measuredOut.gross_out_raw;
    result.evidence.loss_basis = "measured-output-delta";
    result.evidence.loss_basis_reason = null;
  } else {
    sellOut = String(sellQuote.outAmount);
    result.evidence.loss_basis = "quote-output";
    result.evidence.loss_basis_reason = unmeasuredReason ?? "the output-side simulation delta was not obtainable for this route shape";
  }
  result.round_trip_loss_pct = lossPctString(buyIn, sellOut);
  result.round_trip_loss_raw = (BigInt(buyIn) - BigInt(sellOut)).toString();
  result.verdict = "succeeded";
  const lossNum = Number(result.round_trip_loss_pct);
  const isGain = Number.isFinite(lossNum) && lossNum < 0;
  const absPct = isGain ? Math.abs(lossNum).toFixed(4) : result.round_trip_loss_pct;
  const sizeSuffix = probeSizeLabel({ dust: result.dust, probeValueUsd });
  result.verdict_text = (isGain
    ? (measuredOut
        ? `round-trip simulation succeeded: measured net gain ${absPct}% on ${buyAmountLabel} via ${venue}`
        : `round-trip simulation succeeded: net gain ${absPct}% on ${buyAmountLabel} via ${venue} (quote-derived basis)`)
    : (measuredOut
        ? `round-trip simulation succeeded: measured round-trip loss ${result.round_trip_loss_pct}% on ${buyAmountLabel} via ${venue}`
        : `round-trip simulation succeeded: round-trip loss ${result.round_trip_loss_pct}% on ${buyAmountLabel} via ${venue} (quote-derived basis)`)) + sizeSuffix;
  result.evidence.venue = venue;
  result.evidence.slot = sellSlot;
  result.wording = roundTripSuccessWording({
    buyAmountLabel,
    tokenAmountLabel: sellAmountLabel,
    venue,
    slot: sellSlot,
    lossPct: result.round_trip_loss_pct,
    dust: result.dust,
    measured: Boolean(measuredOut),
    probeValueUsd,
  });
  return result;
}
