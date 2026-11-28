// LaunchGuard Pro — batched-round fetch layer (LAUNCHGUARD_PRO_PREP.md
// §10.1 / §10.4 / §10.5 step 2, phase 1).
//
// This module sits ALONGSIDE the frozen fetch layer in solana.js and
// produces the SAME facts object shape that fetchMintFacts returns, so
// the frozen risk.js scorer and report.js consume its output unchanged.
// It never calls the redundant per-mint supply method the frozen layer
// uses: supply and decimals are read from the parsed mint account that
// the batched round already fetched (§10.1: that call is deleted).
//
// ROUND — the precise definition used everywhere in Pro:
//   A round is one wave of JSON-RPC calls that are all ISSUED together
//   (constructed as a single list and started in the same tick, via
//   Promise.all over the transport) and then awaited as a group before
//   any call of the next round is issued. A call belongs to round N+1
//   only when its parameters depend on a result from round N. Wall
//   clock time, retries inside a transport, and response arrival order
//   do not create rounds. Callers can observe rounds through the
//   `onRound(roundIndex, methods)` option, fired once per round at
//   issue time.
//
// TRANSPORT — injectable, so tests stub it and production can pace or
// retry inside it without this layer changing:
//   transport.call(method, params) -> Promise<result>
//   `createFetchTransport(endpoint)` builds one over global fetch.
//   A transport must throw (ideally the frozen layer's RpcError) on
//   RPC/transport failure; per-call degradation is handled here, in
//   exactly the places the frozen layer degrades.
//
// SHAPE / BEHAVIOUR PARITY with fetchMintFacts (solana.js), and the
// deliberate differences:
//   - Same returned fields, same degradation contract: a failed
//     largest-accounts call degrades to unknown holder facts with the
//     `largestAccountsUnavailable` marker; liquidity NEVER throws and
//     degrades per-venue toward "unknown"; malformed payloads throw
//     RpcError; a missing / non-mint account throws MintNotFoundError.
//   - Difference 1 (the point of step 2): the mint account is read
//     with getMultipleAccounts, and supply/decimals come from that
//     parsed account. There is therefore no second supply source, so
//     the `supplySourcesDisagree` marker can never occur here — one
//     source cannot disagree with itself.
//   - Difference 2: getEpochInfo and getSignaturesForAddress are issued
//     SPECULATIVELY in round 1 (the frozen layer waits until it knows a
//     transferFeeConfig exists). Gate tier runs round 1 + ONE custody
//     Batch A round (poolVerification: false, 2 rounds total); Deep tier
//     merges top-20 holder accounts and the bonding-curve PDA into round 2
//     and runs conditional pool-verification and LP rounds (>= round 3,
//     bounded by custody's caps) when off-curve pool candidates exist.
//
// PRICE POLICY (batched layer determinism):
//   fetchGateFacts and fetchDeepFacts ALWAYS pass an explicit `solPriceUsd`
//   to buildCustodyFacts (options.solPriceUsd when provided by the caller,
//   otherwise null). The batched layer NEVER triggers fetchSolPriceUsd
//   itself: a replayable facts layer must never perform an unrecorded live
//   HTTP fetch. Consequently, bundle capture and offline verification both
//   run deterministically with solPriceUsd = null (facts.exitProbe reports
//   'price-unavailable' and pool depth remains null unless supplied).
//   - Difference 3: an UNPARSED token-program account (no jsonParsed
//     mint info) reports supplyUi as null. The frozen layer fills it
//     from the deleted supply call; with that call gone and no parsed
//     supply to read, the honest value is unknown, not invented.
//   - Difference 4: the venue GPA queries are issued in the same
//     round-1 wave (the frozen layer paces GPA starts 5/second for
//     the free demo's public-key constraints). Pacing, when a buyer's
//     endpoint needs it, belongs inside the transport.
//
// TLV FALLBACK (§10.4, phase 2 — implemented): extension extraction
// goes through the single internal function `resolveExtensions` below.
// Round 1 also fetches the mint account a second time with base64
// encoding, and the raw account bytes are passed to `resolveExtensions`
// alongside the parsed info. Where jsonParsed extension data is
// unavailable or incomplete, the TLV branch decodes the extension
// region from those raw bytes (tlv.js) and produces the same facts;
// where both sources exist they are cross-checked and a disagreement
// is recorded as a confidence hit, never silently resolved. See the
// `resolveExtensions` section header for the full rule.

import { getRpcEndpoint, RPC_TIMEOUT_MS } from "../config.js";
import { base58Encode, base58Decode } from "../memo.js";
import {
  RpcError,
  MintNotFoundError,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  RAYDIUM_AMM_V4_PROGRAM_ID,
  METEORA_DLMM_PROGRAM_ID,
  METEORA_DAMM_V2_PROGRAM_ID,
  METEORA_DAMM_V1_PROGRAM_ID,
  ORCA_WHIRLPOOL_PROGRAM_ID,
  extractExtensions,
  supplyUiFromRaw,
} from "../solana.js";
import { FACT_CLASS } from "./factcache.js";
import { decodeMintExtensions, decodeScaledUiAmountConfig } from "./tlv.js";
import { buildCustodyFacts } from "./custody.js";
import { deriveBondingCurveAddress } from "./layouts.js";

export { RpcError, MintNotFoundError };

// ---------------------------------------------------------------------------
// Local mint-address validation (deep-verify round 3, lane 4 repair)
//
// A mint address that does not base58-decode to exactly 32 bytes is a
// LOCAL input error, not an endpoint failure: Solana RPC rejects any
// pubkey parameter of the wrong decoded length with
// `-32602 Invalid param: WrongSize`, and surfacing that as
// `rpc_unreachable` blames the endpoint for a typo'd address (it once
// sent a verifier chasing a non-existent "mega-mint limitation").
// Every public entry point below therefore validates the address
// BEFORE any round is constructed: a malformed address fails here,
// with zero transport calls, as a typed InvalidMintAddressError whose
// message names the address and the actual decoded length. The gate
// tier maps it onto the existing contract-v1 `rpc_unreachable` kind
// (contract §8: local failures use that kind with the message naming
// the local cause) — no new error kind, no exit-code change.
// ---------------------------------------------------------------------------

export class InvalidMintAddressError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidMintAddressError";
    this.kind = "invalid-mint-address";
  }
}

/** Throw InvalidMintAddressError unless `mintAddress` base58-decodes to exactly 32 bytes. */
export function assertValidMintAddress(mintAddress) {
  if (typeof mintAddress !== "string") {
    const got =
      mintAddress === null ? "null" : `${typeof mintAddress} (${String(mintAddress)})`;
    throw new InvalidMintAddressError(
      `Invalid mint address: expected a base58 string that decodes to a 32-byte address, got ${got}`,
    );
  }
  let decoded;
  try {
    decoded = base58Decode(mintAddress);
  } catch (err) {
    throw new InvalidMintAddressError(
      `Invalid mint address "${mintAddress}": not a valid 32-byte address (${err.message})`,
    );
  }
  if (decoded.length !== 32) {
    throw new InvalidMintAddressError(
      `Invalid mint address "${mintAddress}": base58 decodes to ${decoded.length} bytes, not a valid 32-byte address`,
    );
  }
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/**
 * Build a transport over plain fetch JSON-RPC (single attempt per call;
 * retry/backoff policy, if wanted, is layered inside a custom
 * transport). Throws RpcError with the frozen layer's kinds.
 *
 * PER-REQUEST TIMEOUT (L6-2 repair): every call is bounded by
 * `timeoutMs` (default RPC_TIMEOUT_MS from config.js — the same
 * 10 s per-attempt bound the frozen layer's rpc() in solana.js uses).
 * The bound is enforced with the frozen layer's own mechanism: an
 * AbortController whose signal goes to fetch, plus a guard promise
 * raced against the whole request (headers AND body), so an endpoint
 * that accepts the connection and then stalls forever still loses the
 * race. A timeout throws RpcError kind "timeout" — the frozen layer's
 * kind — which the gate tier maps to the contract §8 `rpc_unreachable`
 * error ("timed out"). Without this, a stalling endpoint hung the CLI
 * forever and that contract path could never fire.
 */
export function createFetchTransport(endpoint, fetchImpl = globalThis.fetch, { timeoutMs = RPC_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== "function") {
    throw new TypeError("batchfetch: no fetch implementation available");
  }
  return {
    async call(method, params) {
      const controller = new AbortController();
      let timer = null;
      const guard = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new RpcError(`RPC ${method} timed out after ${timeoutMs} ms`, "timeout"));
        }, timeoutMs);
      });
      const attempt = (async () => {
        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: controller.signal,
        });
        if (res.status === 429) {
          throw new RpcError(`RPC ${method} failed: HTTP 429 (rate limited)`, "rate-limited", 429);
        }
        if (!res.ok) throw new RpcError(`RPC ${method} failed: HTTP ${res.status}`, "rpc", res.status);
        let body;
        try {
          body = await res.json();
        } catch {
          throw new RpcError(`RPC ${method} failed: response was not valid JSON`, "rpc");
        }
        if (!body || typeof body !== "object") {
          throw new RpcError(`RPC ${method} failed: malformed response envelope`, "rpc");
        }
        // Error envelopes carry no `result` key, so the error must be
        // read BEFORE the result-presence check — the frozen layer's
        // rpc() does it in this order (solana.js). Checking `result`
        // first (the previous order here) misreported every JSON-RPC
        // error as a "malformed response envelope" and discarded the
        // endpoint's actual message (e.g. Helius's GPA guard text,
        // which doctor's probe classification depends on).
        if (body.error) {
          const detail =
            typeof body.error.message === "string" && body.error.message
              ? body.error.message
              : body.error.code !== undefined
                ? `error code ${body.error.code}`
                : "unknown RPC error";
          throw new RpcError(`RPC ${method} failed: ${detail}`, "rpc");
        }
        if (!("result" in body)) {
          throw new RpcError(`RPC ${method} failed: malformed response envelope`, "rpc");
        }
        return body.result;
      })();
      try {
        return await Promise.race([attempt, guard]);
      } catch (cause) {
        if (cause instanceof RpcError) throw cause;
        if (cause?.name === "AbortError") {
          // Our own timeout abort (or an abort surfacing before the
          // guard's rejection won the race): same typed timeout the
          // frozen layer raises for this case.
          throw new RpcError(`RPC ${method} timed out after ${timeoutMs} ms`, "timeout");
        }
        throw new RpcError(
          `RPC ${method} failed: network unreachable (${cause.message})`,
          "unreachable",
        );
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    },
  };
}

/** Convenience: a fetch transport resolved from a cluster name via config.js. */
export function createClusterTransport(cluster = "mainnet-beta") {
  return createFetchTransport(getRpcEndpoint(cluster));
}

// ---------------------------------------------------------------------------
// Rounds
// ---------------------------------------------------------------------------

// Issue one round: every request is started in the same tick, then the
// group is awaited. Each request may carry `settle: true`, meaning its
// failure is captured as { ok: false, error } instead of rejecting the
// round (the degradation points the frozen layer defines).
async function runRound(transport, requests, roundIndex, onRound) {
  if (typeof onRound === "function") {
    onRound(roundIndex, requests.map((r) => r.method));
  }
  const started = requests.map((r) => {
    let p;
    try {
      p = Promise.resolve(transport.call(r.method, r.params));
    } catch (err) {
      p = Promise.reject(err);
    }
    return r.settle
      ? p.then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error }),
        )
      : p;
  });
  return Promise.all(started);
}

// ---------------------------------------------------------------------------
// Payload helpers (mirrors of the frozen layer's private validators —
// same contract: malformed amounts are typed RpcErrors, never invented)
// ---------------------------------------------------------------------------

function parseAmount(value, label) {
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "bigint" && value >= 0n) return value;
  throw new RpcError(
    `RPC returned a malformed ${label}: expected a non-negative integer amount`,
    "rpc",
  );
}

function validateDecimals(value) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255) {
    return value;
  }
  throw new RpcError(
    "RPC returned a malformed decimals value: expected an integer between 0 and 255",
    "rpc",
  );
}

function epochNumber(value) {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
}

function decodeBase64(data) {
  const b64 = Array.isArray(data) ? data[0] : typeof data === "string" ? data : null;
  if (typeof b64 !== "string" || b64.length === 0) return null;
  try {
    if (typeof Buffer !== "undefined") return Buffer.from(b64, "base64");
    const bin = atob(b64);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Liquidity venues — same venue set, offsets, discriminators and
// classification contract as the frozen layer's fetchLiquidity (see
// solana.js for the layout derivations). Replicated here because the
// frozen module does not export its venue table; the facts produced
// must match, and the parity test pins that they do.
// ---------------------------------------------------------------------------

const LIQUIDITY_VENUES = [
  { key: "raydiumAmmV4", programId: RAYDIUM_AMM_V4_PROGRAM_ID, mintOffsets: [400, 432], dataSize: 752, discriminator: null },
  { key: "meteoraDlmm", programId: METEORA_DLMM_PROGRAM_ID, mintOffsets: [88, 120], dataSize: null, discriminator: [33, 11, 49, 98, 181, 101, 177, 13] },
  { key: "meteoraDammV2", programId: METEORA_DAMM_V2_PROGRAM_ID, mintOffsets: [168, 200], dataSize: null, discriminator: [241, 154, 109, 4, 17, 177, 109, 188] },
  { key: "meteoraDammV1", programId: METEORA_DAMM_V1_PROGRAM_ID, mintOffsets: [40, 72], dataSize: null, discriminator: [241, 154, 109, 4, 17, 177, 109, 188] },
  { key: "orcaWhirlpool", programId: ORCA_WHIRLPOOL_PROGRAM_ID, mintOffsets: [101, 181], dataSize: null, discriminator: [63, 149, 209, 12, 225, 128, 99, 9] },
];

const UNKNOWN_VENUES = {
  raydiumAmmV4: null, meteoraDlmm: null, meteoraDammV2: null, meteoraDammV1: null, orcaWhirlpool: null,
};

function isWellFormedPoolEntry(entry) {
  return (
    entry !== null &&
    typeof entry === "object" &&
    typeof entry.pubkey === "string" &&
    entry.pubkey.length > 0 &&
    entry.account !== null &&
    typeof entry.account === "object"
  );
}

function decodePoolStatus(entry) {
  const bytes = decodeBase64(entry?.account?.data);
  if (!bytes || bytes.length < 8) return null;
  for (let i = 1; i < 8; i++) if (bytes[i] !== 0) return null;
  return bytes[0] <= 7 ? bytes[0] : null;
}

function hasPoolDiscriminator(entry, discriminator) {
  const bytes = decodeBase64(entry?.account?.data);
  if (!bytes || bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) if (bytes[i] !== discriminator[i]) return false;
  return true;
}

function liquidityRequests(mintAddress) {
  const requests = [];
  for (const venue of LIQUIDITY_VENUES) {
    for (const offset of venue.mintOffsets) {
      const filters = [{ memcmp: { offset, bytes: mintAddress } }];
      if (venue.discriminator) {
        filters.push({
          memcmp: { offset: 0, bytes: base58Encode(Uint8Array.from(venue.discriminator)) },
        });
      }
      if (venue.dataSize) filters.push({ dataSize: venue.dataSize });
      requests.push({
        method: "getProgramAccounts",
        params: [
          venue.programId,
          { encoding: "base64", dataSlice: { offset: 0, length: 8 }, filters },
        ],
        settle: true,
        venueKey: venue.key,
        venue,
      });
    }
  }
  return requests;
}

// Classify settled GPA results (in liquidityRequests order) exactly as
// the frozen layer does: a venue with a counting pool resolves even if
// another venue is unknown; "not-detected" requires every venue known
// and empty; anything else unresolved is "unknown".
function classifyLiquidity(settledResults) {
  const perVenue = [];
  const discoveredPoolsByVenue = new Map();
  let idx = 0;
  for (const venue of LIQUIDITY_VENUES) {
    const pair = settledResults.slice(idx, idx + venue.mintOffsets.length);
    idx += venue.mintOffsets.length;
    const classified = pair.map((settled) => {
      if (!settled.ok || !Array.isArray(settled.value)) return null;
      const live = new Set();
      let unclassifiable = 0;
      for (const entry of settled.value.filter(isWellFormedPoolEntry)) {
        if (venue.discriminator) {
          if (hasPoolDiscriminator(entry, venue.discriminator)) live.add(entry.pubkey);
          else unclassifiable += 1;
        } else {
          const status = decodePoolStatus(entry);
          if (status === null) unclassifiable += 1;
          else if (status >= 1) live.add(entry.pubkey);
        }
      }
      return { live, unclassifiable };
    });
    const [a, b] = classified;
    const live = new Set([...(a?.live ?? []), ...(b?.live ?? [])]);
    if (live.size > 0) {
      discoveredPoolsByVenue.set(venue.key, live);
      perVenue.push({ key: venue.key, count: live.size });
    } else if (a === null || b === null) perVenue.push({ key: venue.key, count: null });
    else if (a.unclassifiable + b.unclassifiable > 0) perVenue.push({ key: venue.key, count: null });
    else perVenue.push({ key: venue.key, count: 0 });
  }
  const venues = {};
  let total = 0;
  let anyUnknown = false;
  for (const v of perVenue) {
    venues[v.key] = v.count;
    if (v.count === null) anyUnknown = true;
    else total += v.count;
  }
  const liquidity =
    total > 0
      ? { status: "detected", poolCount: total, lpStatus: "not-checked", venues }
      : anyUnknown
        ? { status: "unknown", poolCount: null, lpStatus: "not-checked", venues }
        : { status: "not-detected", poolCount: 0, lpStatus: "not-checked", venues };
  return { liquidity, discoveredPoolsByVenue };
}

// ---------------------------------------------------------------------------
// Extension resolution — the seam named in phase 1, now with the
// phase-2 TLV fallback (§10.4) implemented inside it.
//
// Sources, in precedence order:
//   1. jsonParsed (parsedInfo.extensions) — the primary source. It is
//      the endpoint's canonical parse and the only source the frozen
//      layer ever had, so where it exists its values WIN (see the
//      disagreement rule below).
//   2. The base64 TLV decode of the raw account bytes (tlv.js) — the
//      fallback for endpoints whose jsonParsed is unavailable (an
//      unparsed account) or incomplete (a parsed mint whose extension
//      list is missing). TLV values are first translated into the
//      jsonParsed state shapes, then run through the SAME frozen
//      extractor, so downstream facts are produced by one code path.
//
// CROSS-CHECK / DISAGREEMENT RULE: where both sources exist, their
// extension name sets and their extracted fact objects are compared.
// On any disagreement the jsonParsed facts are kept (deterministic:
// the primary source always wins, never a coin flip or a merge), and
// a confidence hit is recorded on the returned extensions object in
// exactly the shape the frozen layer uses for such hits (the
// `feeScheduleUncertain` marker precedent in solana.js / report.js):
//   extensions.extensionSourcesDisagree = true
//   extensions.disputedExtensions = [names...]
// The marker rides inside facts.extensions, so buildReport embeds and
// digests it like every other confidence marker. A malformed TLV
// region (decoder fails closed) counts as "TLV unavailable", not as a
// disagreement — there is no second decode to disagree with.
//
// Fallback use is also marked: extensions produced from TLV carry
// `tlvFallback: true`, so a report never hides which source its
// extension facts came from.
//
// Returns { extensions, scaledUiAmountConfig } — extensions is the
// frozen extractor's object or null (unknown); scaledUiAmountConfig
// is the additive §10.4 fact { authority, multiplier, newMultiplier,
// newMultiplierEffectiveTimestamp } or null when the mint carries no
// scaled-UI-amount extension.
// ---------------------------------------------------------------------------

// PodCOption<Pubkey> in an extension value: exactly 32 bytes — the
// pubkey itself, with the all-zero pubkey representing none. (This is
// the spl-token-2022 Pod serialization the TLV region actually uses;
// verified against step 1's live PYUSD fixture, whose
// mintCloseAuthority / permanentDelegate values are 32 bytes and whose
// transferFeeConfig value is 108 bytes.) Returns the base58 string,
// null for none, or undefined when the bytes are short.
function readCOptionPubkey(buf, off) {
  if (off + 32 > buf.length) return undefined;
  const bytes = buf.subarray(off, off + 32);
  if (bytes.every((b) => b === 0)) return null;
  return base58Encode(bytes);
}

function readU64String(buf, off) {
  return buf.readBigUInt64LE(off).toString();
}

// Translate one decoded TLV entry into the { extension, state } shape
// jsonParsed emits, for the extensions whose state the frozen
// extractor reads. Presence-driven extensions get an empty state.
// A value too short for its parser also gets an empty state: the
// presence fact stays true and value facts read as unknown, never
// invented (e.g. a short transferFeeConfig still yields hasTransferFee
// with an unreadable fee, which the scorer treats as unknown).
function tlvEntryToParsed(buf, entry) {
  const v = entry.offset + 4; // value start (after type u16 + length u16)
  const len = entry.length;
  const state = {};
  switch (entry.typeId) {
    case 1: // transferFeeConfig (108 bytes: 2 PodCOption pubkeys +
      // withheld u64 + two 18-byte TransferFee schedules)
      if (len >= 108) {
        state.transferFeeConfigAuthority = readCOptionPubkey(buf, v) ?? null;
        state.withdrawWithheldAuthority = readCOptionPubkey(buf, v + 32) ?? null;
        state.withheldAmount = readU64String(buf, v + 64);
        state.olderTransferFee = {
          epoch: readU64String(buf, v + 72),
          maximumFee: readU64String(buf, v + 80),
          transferFeeBasisPoints: buf.readUInt16LE(v + 88),
        };
        state.newerTransferFee = {
          epoch: readU64String(buf, v + 90),
          maximumFee: readU64String(buf, v + 98),
          transferFeeBasisPoints: buf.readUInt16LE(v + 106),
        };
      }
      break;
    case 3: // mintCloseAuthority (PodCOption<Pubkey>, 32 bytes)
      if (len >= 32) state.authority = readCOptionPubkey(buf, v) ?? null;
      break;
    case 6: { // defaultAccountState (u8)
      if (len >= 1) {
        const s = buf[v];
        state.state = s === 2 ? "frozen" : s === 1 ? "initialized" : "uninitialized";
      }
      break;
    }
    case 12: // permanentDelegate (PodCOption<Pubkey>, 32 bytes)
      if (len >= 32) state.delegate = readCOptionPubkey(buf, v) ?? null;
      break;
    case 14: // transferHook (authority + programId PodCOption pubkeys, 64 bytes)
      if (len >= 64) {
        state.authority = readCOptionPubkey(buf, v) ?? null;
        state.programId = readCOptionPubkey(buf, v + 32) ?? null;
      }
      break;
    case 25: { // scaledUiAmountConfig — authority via the tlv.js parser
      // (id corrected 24->25 in repair-tlvswitch: registry in tlv.js
      // puts confidentialMintBurn at 24, scaledUiAmount at 25)
      const scaled = decodeScaledUiAmountConfig(buf);
      if (scaled) state.authority = scaled.authority;
      break;
    }
    case 26: // pausableConfig (authority PodCOption pubkey + paused u8 @32, 33 bytes)
      // (id corrected 25->26 in repair-tlvswitch; 33-byte layout unchanged)
      if (len >= 33) {
        state.authority = readCOptionPubkey(buf, v) ?? null;
        state.paused = buf[v + 32] === 1;
      }
      break;
    default:
      break; // presence-driven: nonTransferable, confidentialTransferMint, pointers, metadata, ...
  }
  return { extension: entry.type, state };
}

// Build the TLV view of a raw mint account: a synthetic parsed-info
// object the frozen extractor can consume, the extension name list,
// and the scaled-UI fact. Returns null when the raw bytes carry no
// decodable TLV view (malformed region — the decoder fails closed).
function buildTlvView(rawData) {
  const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData ?? []);
  const decoded = decodeMintExtensions(buf);
  if (!decoded) return null;
  const extensions = decoded.extensions.map((entry) => tlvEntryToParsed(buf, entry));
  const decimals =
    buf.length > 44 && Number.isInteger(buf[44]) ? buf[44] : null;
  const scaled = decodeScaledUiAmountConfig(buf);
  return {
    names: decoded.extensions.map((e) => e.type),
    syntheticInfo: { extensions, decimals },
    scaledUiAmountConfig: scaled
      ? {
          authority: scaled.authority,
          multiplier: scaled.multiplier,
          newMultiplier: scaled.newMultiplier,
          newMultiplierEffectiveTimestamp: scaled.newMultiplierEffectiveTimestamp,
        }
      : null,
  };
}

// The scaled-UI fact from a jsonParsed extension state (values may be
// strings or numbers depending on the endpoint's rendering).
function scaledUiFromParsedState(state) {
  if (!state || typeof state !== "object") return null;
  const num = (x) => {
    const n = typeof x === "string" && x.trim() !== "" ? Number(x) : x;
    return typeof n === "number" && Number.isFinite(n) ? n : null;
  };
  const multiplier = num(state.multiplier);
  if (multiplier === null) return null;
  return {
    authority: typeof state.authority === "string" && state.authority ? state.authority : null,
    multiplier,
    newMultiplier: num(state.newMultiplier),
    newMultiplierEffectiveTimestamp: num(state.newMultiplierEffectiveTimestamp),
  };
}

// Deterministic deep equality for the flat extracted-facts objects
// (canonical JSON: recursively key-sorted).
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// Endpoint alias normalisation for the jsonParsed side (LB-2).
// Live evidence (lane B diag-pyusd.log, PYUSD/USD G): the endpoint
// renders the mint-close-authority state with the key `closeAuthority`
// where the frozen extractor reads `authority`, and some endpoints
// name the extension itself `closeAuthority`. Without normalisation
// the parsed side reports hasMintCloseAuthority:false while the TLV
// side (raw bytes) reports true, so the cross-check fires on every
// scan of those mints. Normalise a COPY of the parsed info here, in
// the new layer — the frozen extractor is never edited — mapping
// both alias forms onto the canonical mintCloseAuthority/authority
// shape before extraction. Only aliases evidenced in live data are
// mapped; nothing else is renamed.
function normalizeParsedInfo(parsedInfo) {
  if (!parsedInfo || !Array.isArray(parsedInfo.extensions)) return parsedInfo;
  let changed = false;
  const extensions = parsedInfo.extensions.map((entry) => {
    if (!entry || typeof entry.extension !== "string") return entry;
    let name = entry.extension;
    let state = entry.state;
    if (name === "closeAuthority") {
      name = "mintCloseAuthority";
      changed = true;
    }
    if (
      name === "mintCloseAuthority" &&
      state &&
      typeof state === "object" &&
      state.authority == null &&
      typeof state.closeAuthority === "string" &&
      state.closeAuthority
    ) {
      state = { ...state, authority: state.closeAuthority };
      changed = true;
    }
    return name !== entry.extension || state !== entry.state
      ? { ...entry, extension: name, state }
      : entry;
  });
  return changed ? { ...parsedInfo, extensions } : parsedInfo;
}

/**
 * Re-extract Token / Token-2022 extension facts directly from a freshly fetched
 * jsonParsed mint info object without extra RPC calls.
 */
export function extractParsedExtensions(parsedInfo, owner, currentEpoch = null) {
  if (!parsedInfo) return null;
  if (owner === TOKEN_PROGRAM_ID) {
    return {
      extensions: extractExtensions(parsedInfo, owner, currentEpoch),
      scaledUiAmountConfig: null,
    };
  }
  if (!Array.isArray(parsedInfo.extensions)) return null;
  const normalizedInfo = normalizeParsedInfo(parsedInfo);
  const scaledEntry = parsedInfo.extensions.find((e) => e && e.extension === "scaledUiAmountConfig");
  return {
    extensions: extractExtensions(normalizedInfo, owner, currentEpoch),
    scaledUiAmountConfig: scaledEntry ? scaledUiFromParsedState(scaledEntry.state) : null,
  };
}

// Which extracted-fact fields each extension name owns. Used to name
// ONLY the genuinely differing extensions when the name sets agree
// but fact values differ (LB-2: the previous rule named every shared
// extension, so a one-field mismatch on PYUSD listed all 8).
const FACT_FIELDS_BY_EXTENSION = {
  transferFeeConfig: [
    "hasTransferFee", "effectiveFeeBasisPoints", "scheduledFeeBasisPoints",
    "scheduledFeeEpoch", "transferFeeConfigAuthority", "withdrawWithheldAuthority",
    "transferFeeMaximumFee", "effectiveFeeRateBps",
  ],
  permanentDelegate: ["hasPermanentDelegate"],
  defaultAccountState: ["defaultFrozen"],
  nonTransferable: ["nonTransferable"],
  transferHook: ["hasTransferHook", "transferHookAuthority", "transferHookProgramId"],
  confidentialTransferMint: ["hasConfidentialTransfer"],
  mintCloseAuthority: ["hasMintCloseAuthority"],
  pausableConfig: ["hasPausableConfig", "pausableAuthorityActive", "transfersPaused"],
  scaledUiAmountConfig: ["hasScaledUiAmount", "scaledUiAuthorityActive"],
};

function disputedFromFactDiff(parsedFacts, tlvFacts, sharedNames) {
  const disputed = new Set();
  for (const [name, fields] of Object.entries(FACT_FIELDS_BY_EXTENSION)) {
    if (!sharedNames.includes(name)) continue;
    if (fields.some((f) => canonicalJson(parsedFacts[f]) !== canonicalJson(tlvFacts[f]))) {
      disputed.add(name);
    }
  }
  // unknownExtensions differences belong to the names themselves.
  const pUnknown = parsedFacts.unknownExtensions ?? [];
  const tUnknown = tlvFacts.unknownExtensions ?? [];
  for (const n of pUnknown) if (!tUnknown.includes(n)) disputed.add(n);
  for (const n of tUnknown) if (!pUnknown.includes(n)) disputed.add(n);
  if ((parsedFacts.unparseableExtensionCount ?? 0) !== (tlvFacts.unparseableExtensionCount ?? 0)) {
    for (const n of sharedNames) disputed.add(n);
  }
  return disputed;
}

function resolveExtensions({ parsedInfo, owner, currentEpoch, rawData }) {
  if (owner === TOKEN_PROGRAM_ID) {
    // Classic Token program: extensions are impossible; the frozen
    // extractor's all-false object (parsed) or null (unparsed) stands.
    return {
      extensions: parsedInfo ? extractExtensions(parsedInfo, owner, currentEpoch) : null,
      scaledUiAmountConfig: null,
    };
  }

  const tlv = rawData ? buildTlvView(rawData) : null;
  const parsedHasExtensions = Boolean(parsedInfo && Array.isArray(parsedInfo.extensions));

  // Scaled-UI fact: parsed state first (primary source), TLV second.
  let scaledUiAmountConfig = null;
  if (parsedHasExtensions) {
    const entry = parsedInfo.extensions.find((e) => e && e.extension === "scaledUiAmountConfig");
    if (entry) scaledUiAmountConfig = scaledUiFromParsedState(entry.state);
  }
  if (!scaledUiAmountConfig && tlv) scaledUiAmountConfig = tlv.scaledUiAmountConfig;

  if (parsedHasExtensions) {
    const normalizedInfo = normalizeParsedInfo(parsedInfo);
    const parsedFacts = extractExtensions(normalizedInfo, owner, currentEpoch);
    if (tlv) {
      const tlvFacts = extractExtensions(tlv.syntheticInfo, owner, currentEpoch);
      const parsedNames = [
        ...new Set(
          normalizedInfo.extensions
            .filter((e) => e && typeof e.extension === "string")
            .map((e) => e.extension),
        ),
      ];
      const nameSetsDiffer =
        parsedNames.length !== tlv.names.length ||
        parsedNames.some((n) => !tlv.names.includes(n));
      const factsDiffer = canonicalJson(parsedFacts) !== canonicalJson(tlvFacts);
      if (nameSetsDiffer || factsDiffer) {
        // jsonParsed wins for the fact values (see the rule above);
        // the disagreement is recorded, never silently resolved.
        const disputed = new Set();
        for (const n of parsedNames) if (!tlv.names.includes(n)) disputed.add(n);
        for (const n of tlv.names) if (!parsedNames.includes(n)) disputed.add(n);
        if (disputed.size === 0) {
          // Same extension set, differing values: name only the
          // extensions whose own fact fields actually differ (LB-2),
          // not every shared extension.
          for (const n of disputedFromFactDiff(parsedFacts, tlvFacts, parsedNames)) disputed.add(n);
        }
        if (disputed.size === 0) {
          // A difference the field map cannot attribute: fall back to
          // the symmetric name difference (empty here) — never invent
          // a broader list than the evidence supports; if names also
          // agree, record the shared set as before so the marker is
          // never empty while a real difference exists.
          for (const n of parsedNames) disputed.add(n);
        }
        parsedFacts.extensionSourcesDisagree = true;
        parsedFacts.disputedExtensions = [...disputed].sort();
      }
    }
    return { extensions: parsedFacts, scaledUiAmountConfig };
  }

  if (tlv) {
    // Fallback: jsonParsed unavailable (unparsed account) or
    // incomplete (parsed mint with no extension list). If there is no
    // parsed info at all, the synthetic info also supplies decimals
    // from the raw account (byte 44) for the fee-rate computation.
    const facts = extractExtensions(tlv.syntheticInfo, owner, currentEpoch);
    // LB-1: mark the fallback only when TLV actually supplied
    // extension data the facts use. A bare raw account (e.g. an
    // 82-byte mint with no TLV region) decodes to zero extensions and
    // contributed nothing, so claiming a TLV fallback there would be
    // a false source attribution.
    if (tlv.names.length > 0) facts.tlvFallback = true;
    return { extensions: facts, scaledUiAmountConfig };
  }

  // Neither source: phase-1 behaviour — parsed info without an
  // extension list extracts as-is; no parsed info means unknown.
  return {
    extensions: parsedInfo ? extractExtensions(parsedInfo, owner, currentEpoch) : null,
    scaledUiAmountConfig,
  };
}

// ---------------------------------------------------------------------------
// Mint classification + facts assembly (shared by gate and deep tiers)
// ---------------------------------------------------------------------------

function classifyMintAccount(mintAddress, account) {
  if (!account) throw new MintNotFoundError(mintAddress);
  const parsedInfo = account?.data?.parsed?.info;
  const parsedType = account?.data?.parsed?.type;
  const programId = account.owner;
  if (parsedInfo && parsedType === "mint") {
    if (programId !== TOKEN_PROGRAM_ID && programId !== TOKEN_2022_PROGRAM_ID) {
      throw new MintNotFoundError(mintAddress);
    }
    if (parsedInfo.isInitialized === false) throw new MintNotFoundError(mintAddress);
    return { kind: "parsed", parsedInfo, programId };
  }
  if (!parsedInfo && (programId === TOKEN_PROGRAM_ID || programId === TOKEN_2022_PROGRAM_ID)) {
    return { kind: "unparsed", parsedInfo: null, programId };
  }
  throw new MintNotFoundError(mintAddress);
}

function holderFacts(largestSettled, totalRaw) {
  // Same degradation contract as the frozen layer: a FAILED
  // largest-accounts call degrades to unknown holder facts with the
  // marker; a malformed SUCCESSFUL payload is a typed error.
  let largestAccountsFailed = false;
  let largest;
  if (!largestSettled.ok) {
    largestAccountsFailed = true;
    largest = { value: null };
  } else {
    largest = largestSettled.value;
  }
  if (!largest || typeof largest !== "object" || !("value" in largest)) {
    throw new RpcError("RPC returned a malformed getTokenLargestAccounts result: missing value", "rpc");
  }
  let accounts = null;
  if (largest.value !== null) {
    if (!Array.isArray(largest.value)) {
      throw new RpcError("RPC returned a malformed getTokenLargestAccounts result: value is not a list", "rpc");
    }
    accounts = largest.value.map((entry) => {
      if (!entry || typeof entry !== "object") {
        throw new RpcError("RPC returned a malformed largest-account entry", "rpc");
      }
      return {
        address: typeof entry.address === "string" ? entry.address : null,
        amount: parseAmount(entry.amount, "largest-account amount"),
      };
    });
    accounts.sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0));
  }

  const pctOf = (amt) => (totalRaw === null || totalRaw === 0n ? 0 : Number((amt * 10000n) / totalRaw) / 100);
  let topHolderPct = null;
  let top10HolderPct = null;
  let top20HolderPct = null;
  let holderSetExceedsSupply = false;
  if (totalRaw !== null && accounts !== null && accounts.length) {
    const sumAll = accounts.reduce((sum, a) => sum + a.amount, 0n);
    if (sumAll > totalRaw) holderSetExceedsSupply = true;
  }
  if (holderSetExceedsSupply) {
    topHolderPct = null;
    top10HolderPct = null;
  } else if (totalRaw !== null && accounts !== null && accounts.length) {
    if (totalRaw === 0n && accounts.some((a) => a.amount > 0n)) {
      topHolderPct = null;
      top10HolderPct = null;
    } else {
      const top = pctOf(accounts[0].amount);
      const top10 = pctOf(accounts.slice(0, 10).reduce((sum, a) => sum + a.amount, 0n));
      const top20 = pctOf(accounts.slice(0, 20).reduce((sum, a) => sum + a.amount, 0n));
      topHolderPct = top > 100 ? null : top;
      top10HolderPct = top10 > 100 ? null : top10;
      top20HolderPct = top20 > 100 ? null : top20;
    }
  }
  return {
    accounts,
    topHolderPct,
    top10HolderPct,
    top20HolderPct,
    holderSetExceedsSupply,
    largestAccountsFailed,
  };
}

// Round 1, shared by both tiers. Returns the assembled facts plus the
// internals the deep tier's round 2 depends on.
async function fetchRound1(mintAddress, { transport, cache, onRound }) {
  const liqRequests = liquidityRequests(mintAddress);
  const requests = [
    {
      method: "getMultipleAccounts",
      params: [[mintAddress], { encoding: "jsonParsed" }],
      key: "mintParsed",
    },
    {
      method: "getMultipleAccounts",
      params: [[mintAddress], { encoding: "base64" }],
      settle: true,
      key: "mintRaw",
    },
    { method: "getTokenLargestAccounts", params: [mintAddress], settle: true, key: "largest" },
    { method: "getEpochInfo", params: [], settle: true, key: "epoch" },
    { method: "getSignaturesForAddress", params: [mintAddress, { limit: 20 }], settle: true, key: "sigs" },
    ...liqRequests.map((r) => ({ ...r, key: "gpa" })),
  ];
  const results = await runRound(transport, requests, 1, onRound);
  const byKey = {};
  requests.forEach((r, i) => {
    if (r.key !== "gpa") byKey[r.key] = results[i];
  });
  const gpaResults = results.slice(5);

  const gmaParsed = byKey.mintParsed;
  if (!gmaParsed || typeof gmaParsed !== "object" || !Array.isArray(gmaParsed.value)) {
    throw new RpcError("RPC returned a malformed getMultipleAccounts result: missing value list", "rpc");
  }
  const slot =
    typeof gmaParsed.context?.slot === "number" &&
    Number.isInteger(gmaParsed.context.slot) &&
    gmaParsed.context.slot >= 0
      ? gmaParsed.context.slot
      : null;
  const account = gmaParsed.value[0] ?? null;
  const { kind, parsedInfo, programId } = classifyMintAccount(mintAddress, account);

  // Raw account bytes (the phase-2 TLV seam's input). A failed or
  // malformed raw read never breaks the scan in phase 1: parsed info
  // is the primary source and the raw bytes are only a fallback feed.
  let rawData = null;
  const gmaRaw = byKey.mintRaw;
  if (gmaRaw?.ok && gmaRaw.value && typeof gmaRaw.value === "object" && Array.isArray(gmaRaw.value.value)) {
    rawData = decodeBase64(gmaRaw.value.value[0]?.data);
  }

  // Epoch: speculative round-1 read, used only when a transferFeeConfig
  // extension is present (mirrors the frozen layer's selection rules,
  // including the feeScheduleUncertain marker on epoch failure).
  let currentEpoch = null;
  let epochFailed = false;
  if (byKey.epoch.ok) {
    const epoch = epochNumber(byKey.epoch.value?.epoch);
    if (epoch === null) epochFailed = true;
    else currentEpoch = epoch;
  } else {
    epochFailed = true;
  }
  // A transferFeeConfig can be visible in either source (phase 2:
  // the TLV decode counts too — a fallback mint's fee selection needs
  // the epoch exactly as much as a parsed mint's).
  const tlvViewForEpoch = rawData ? buildTlvView(rawData) : null;
  const needsEpoch =
    programId === TOKEN_2022_PROGRAM_ID &&
    ((kind === "parsed" &&
      Array.isArray(parsedInfo.extensions) &&
      parsedInfo.extensions.some((e) => e && e.extension === "transferFeeConfig")) ||
      (tlvViewForEpoch !== null && tlvViewForEpoch.names.includes("transferFeeConfig")));

  let mintAuthorityActive = null;
  let freezeAuthorityActive = null;
  let extensions = null;
  let scaledUiAmountConfig = null;
  let totalRaw = null;
  let supplyUi = null;
  let decimals = null;
  if (kind === "parsed") {
    mintAuthorityActive = parsedInfo.mintAuthority
      ? true
      : parsedInfo.mintAuthority === null
        ? false
        : null;
    freezeAuthorityActive = parsedInfo.freezeAuthority
      ? true
      : parsedInfo.freezeAuthority === null
        ? false
        : null;
    // Supply comes from this same parsed mint account — the deleted
    // supply call's replacement (§10.1).
    totalRaw = parseAmount(parsedInfo.supply, "parsed mint supply");
    decimals = validateDecimals(parsedInfo.decimals);
    supplyUi = supplyUiFromRaw(totalRaw, decimals);
    ({ extensions, scaledUiAmountConfig } = resolveExtensions({
      parsedInfo,
      owner: programId,
      currentEpoch,
      rawData,
    }));
    if (needsEpoch && extensions && epochFailed) extensions.feeScheduleUncertain = true;
  } else {
    // Unparsed token-program account: authorities are unknown (null)
    // and supply unknown (see module header, difference 3). Extension
    // facts may still be recoverable from the raw account via the
    // phase-2 TLV fallback inside resolveExtensions; when they are
    // not, extensions stays null exactly as in phase 1.
    ({ extensions, scaledUiAmountConfig } = resolveExtensions({
      parsedInfo: null,
      owner: programId,
      currentEpoch,
      rawData,
    }));
    if (needsEpoch && extensions && epochFailed) extensions.feeScheduleUncertain = true;
    decimals = tlvViewForEpoch?.syntheticInfo?.decimals ?? null;
  }

  const holders = holderFacts(byKey.largest, totalRaw);
  const { liquidity, discoveredPoolsByVenue } = classifyLiquidity(gpaResults);
  const preFetchedSignatures = {
    value: byKey.sigs.ok
      ? byKey.sigs.value
      : { error: byKey.sigs.error?.message ?? String(byKey.sigs.error) },
  };

  const facts = {
    mintAuthorityActive,
    freezeAuthorityActive,
    topHolderPct: holders.topHolderPct,
    top10HolderPct: holders.top10HolderPct,
    top20HolderPct: holders.top20HolderPct,
    slot,
    holderCount: holders.accounts === null ? null : holders.accounts.length,
    holderCountIsFloor: holders.accounts === null ? false : holders.accounts.length >= 20,
    ...(holders.holderSetExceedsSupply ? { holderSetExceedsSupply: true } : {}),
    ...(holders.largestAccountsFailed ? { largestAccountsUnavailable: true } : {}),
    supplyUi,
    ...(totalRaw !== null ? { supplyRaw: totalRaw.toString() } : {}),
    programId,
    extensions,
    // Additive §10.4 fact (phase 2): the scaled-UI-amount
    // configuration, or null. Not consumed by the frozen scorer or
    // confidence assessment; carried for the report layer.
    scaledUiAmountConfig,
    liquidity,
  };

  // Fact-class cache integration (§10.4): the immutable bundle is
  // stored for watch mode; volatile facts are offered to the cache
  // too, and the cache by design retains none of them.
  if (cache) {
    cache.put(mintAddress, FACT_CLASS.IMMUTABLE, "programId", programId);
    if (kind === "parsed") {
      cache.put(mintAddress, FACT_CLASS.IMMUTABLE, "decimals", validateDecimals(parsedInfo.decimals));
    } else if (tlvViewForEpoch && tlvViewForEpoch.syntheticInfo.decimals !== null) {
      cache.put(mintAddress, FACT_CLASS.IMMUTABLE, "decimals", tlvViewForEpoch.syntheticInfo.decimals);
    }
    if (extensions) cache.put(mintAddress, FACT_CLASS.IMMUTABLE, "extensions", extensions);
    cache.put(mintAddress, FACT_CLASS.VOLATILE, "supply", supplyUi);
    cache.put(mintAddress, FACT_CLASS.VOLATILE, "liquidity", liquidity);
  }

  return {
    facts,
    holderAccountsRaw: holders.accounts,
    largestAccountsFailed: holders.largestAccountsFailed,
    totalRaw,
    decimals,
    liquidity,
    discoveredPoolsByVenue,
    preFetchedSignatures,
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Gate-tier facts: round-1 wave (mint, raw mint, largest accounts, epoch,
 * shadow signatures, liquidity GPA) plus ONE custody Batch A round
 * (top-20 holder accounts + derived bonding-curve PDA) with pool
 * verification disabled (custody-lite, 2 rounds total).
 * @param {string} mintAddress
 * @param {{transport: object, cache?: object, onRound?: function, solPriceUsd?: number, creator?: string}} options
 * @returns {Promise<object>} facts in the fetchMintFacts shape
 */
export async function fetchGateFacts(mintAddress, options = {}) {
  assertValidMintAddress(mintAddress);
  const { transport, cache = null, onRound = null } = options;
  if (!transport || typeof transport.call !== "function") {
    throw new TypeError("batchfetch: options.transport with a call(method, params) function is required");
  }
  const {
    facts,
    holderAccountsRaw,
    largestAccountsFailed,
    totalRaw,
    decimals,
    liquidity,
    preFetchedSignatures,
  } = await fetchRound1(mintAddress, { transport, cache, onRound });

  const custodyRpcCall = async (method, params) => {
    const [res] = await runRound(transport, [{ method, params, settle: true }], 2, onRound);
    if (!res.ok) throw res.error;
    return res.value;
  };

  const { custody } = await buildCustodyFacts({
    rpcCall: custodyRpcCall,
    mintAddress,
    mintProgramId: facts.programId,
    mintSupply: totalRaw,
    totalRaw,
    decimals,
    extensions: facts.extensions,
    accounts: holderAccountsRaw,
    largestAccountsFailed,
    discoveredPoolsByVenue: new Map(),
    liquidityPromise: Promise.resolve(liquidity),
    preFetchedSignatures,
    options: { ...options, poolVerification: false, solPriceUsd: options?.solPriceUsd ?? null },
  });

  return { ...facts, ...custody };
}

/**
 * Deep-tier facts: standard deep scan runs round 1 + a merged round 2
 * (top-20 holder token accounts + derived bonding-curve PDA), preserving
 * `facts.holderAccounts` for the original addresses and attaching full
 * custody facts. When off-curve pool candidates exist, further bounded
 * custody pool-verification and LP rounds follow under custody's caps
 * (<=2 pool batches, <=2 LP largest calls).
 */
export async function fetchDeepFacts(mintAddress, options = {}) {
  assertValidMintAddress(mintAddress);
  const { transport, cache = null, onRound = null } = options;
  if (!transport || typeof transport.call !== "function") {
    throw new TypeError("batchfetch: options.transport with a call(method, params) function is required");
  }
  const {
    facts,
    holderAccountsRaw,
    largestAccountsFailed,
    totalRaw,
    decimals,
    liquidity,
    discoveredPoolsByVenue,
    preFetchedSignatures,
  } = await fetchRound1(mintAddress, { transport, cache, onRound });

  const withAddresses = (holderAccountsRaw ?? []).filter((a) => a.address).slice(0, 20);
  const { address: curvePda } = deriveBondingCurveAddress(mintAddress);
  const batchAddrs = withAddresses.map((a) => a.address);
  if (!batchAddrs.includes(curvePda)) batchAddrs.push(curvePda);

  const [r2Settled] = await runRound(
    transport,
    [
      {
        method: "getMultipleAccounts",
        params: [batchAddrs, { encoding: "jsonParsed" }],
        settle: true,
        key: "holderAccounts",
      },
    ],
    2,
    onRound,
  );

  let preFetchedBatchRes = null;
  let holderAccounts = holderAccountsRaw === null ? null : [];
  if (r2Settled.ok) {
    const gma = r2Settled.value;
    if (!gma || typeof gma !== "object" || !Array.isArray(gma.value)) {
      throw new RpcError("RPC returned a malformed getMultipleAccounts result: missing value list", "rpc");
    }
    preFetchedBatchRes = gma;
    if (holderAccountsRaw !== null) {
      holderAccounts = withAddresses.map((a, i) => ({
        address: a.address,
        owner: gma.value[i]?.data?.parsed?.info?.owner ?? null,
        amount: a.amount.toString(),
      }));
    }
  } else if (withAddresses.length > 0) {
    throw r2Settled.error;
  }

  let nextRound = 3;
  const deepRpcCall = async (method, params) => {
    const rIdx = nextRound++;
    const [res] = await runRound(transport, [{ method, params, settle: true }], rIdx, onRound);
    if (!res.ok) throw res.error;
    return res.value;
  };

  const { custody } = await buildCustodyFacts({
    rpcCall: deepRpcCall,
    mintAddress,
    mintProgramId: facts.programId,
    mintSupply: totalRaw,
    totalRaw,
    decimals,
    extensions: facts.extensions,
    accounts: holderAccountsRaw,
    largestAccountsFailed,
    discoveredPoolsByVenue,
    liquidityPromise: Promise.resolve(liquidity),
    preFetchedSignatures,
    preFetchedBatchRes,
    preFetchedBatchAddrs: batchAddrs,
    options: { ...options, poolVerification: true, solPriceUsd: options?.solPriceUsd ?? null },
  });

  return { ...facts, holderAccounts, ...custody };
}

/**
 * The immutable fact bundle for a mint (§10.4 watch mode): programId,
 * decimals, extensions. Served from the fact-class cache with ZERO
 * rounds when present; otherwise fetched in one round and stored.
 * @returns {Promise<{bundle: object, fromCache: boolean}>}
 */
export async function fetchImmutableFacts(mintAddress, options = {}) {
  assertValidMintAddress(mintAddress);
  const { transport, cache = null, onRound = null } = options;
  if (cache) {
    const programId = cache.get(mintAddress, FACT_CLASS.IMMUTABLE, "programId");
    const decimals = cache.get(mintAddress, FACT_CLASS.IMMUTABLE, "decimals");
    const extensions = cache.get(mintAddress, FACT_CLASS.IMMUTABLE, "extensions");
    if (programId !== undefined && decimals !== undefined && extensions !== undefined) {
      return { bundle: { programId, decimals, extensions }, fromCache: true };
    }
  }
  if (!transport || typeof transport.call !== "function") {
    throw new TypeError("batchfetch: options.transport with a call(method, params) function is required");
  }
  // Phase-2 resolution of the phase-1 watch-out: this path now makes
  // the same base64 read as round 1 of the main fetch (same round, no
  // extra wave), so the TLV fallback covers immutable-fact reads too
  // — an endpoint without jsonParsed no longer leaves watch mode's
  // cached extension facts permanently unknown.
  const results = await runRound(
    transport,
    [
      { method: "getMultipleAccounts", params: [[mintAddress], { encoding: "jsonParsed" }], key: "mintParsed" },
      { method: "getMultipleAccounts", params: [[mintAddress], { encoding: "base64" }], settle: true, key: "mintRaw" },
      { method: "getEpochInfo", params: [], settle: true, key: "epoch" },
    ],
    1,
    onRound,
  );
  const gma = results[0];
  if (!gma || typeof gma !== "object" || !Array.isArray(gma.value)) {
    throw new RpcError("RPC returned a malformed getMultipleAccounts result: missing value list", "rpc");
  }
  const { kind, parsedInfo, programId } = classifyMintAccount(mintAddress, gma.value[0] ?? null);
  let rawData = null;
  const gmaRaw = results[1];
  if (gmaRaw?.ok && gmaRaw.value && typeof gmaRaw.value === "object" && Array.isArray(gmaRaw.value.value)) {
    rawData = decodeBase64(gmaRaw.value.value[0]?.data);
  }
  let currentEpoch = null;
  if (results[2].ok) currentEpoch = epochNumber(results[2].value?.epoch);
  const { extensions } = resolveExtensions({
    parsedInfo: kind === "parsed" ? parsedInfo : null,
    owner: programId,
    currentEpoch,
    rawData,
  });
  if (kind !== "parsed" && !extensions) {
    // Unparsed and no TLV recovery: the immutable bundle is genuinely
    // unknown; cache nothing rather than a fabricated bundle.
    return { bundle: { programId, decimals: null, extensions: null }, fromCache: false };
  }
  const tlvDecimals =
    kind !== "parsed" && rawData ? (buildTlvView(rawData)?.syntheticInfo.decimals ?? null) : null;
  const bundle = {
    programId,
    decimals: kind === "parsed" ? validateDecimals(parsedInfo.decimals) : tlvDecimals,
    extensions,
  };
  if (cache) {
    cache.put(mintAddress, FACT_CLASS.IMMUTABLE, "programId", bundle.programId);
    cache.put(mintAddress, FACT_CLASS.IMMUTABLE, "decimals", bundle.decimals);
    if (extensions) cache.put(mintAddress, FACT_CLASS.IMMUTABLE, "extensions", extensions);
  }
  return { bundle, fromCache: false };
}
