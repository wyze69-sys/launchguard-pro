// metadata.js — LaunchGuard Pro Step 7, U5: metadata mutability +
// social-link checks (PREP §9 U5).
//
// On-chain layer: the Metaplex metadata PDA (updateAuthority) and the
// Token-2022 tokenMetadata TLV extension on the mint itself.
// Off-chain layer: plain HTTPS GETs on the links stored in metadata —
// the one place Pro leaves RPC, flagged as such in every output. A
// dead/suspended link is a weak fact, never a verdict; a fetch
// failure is unknown, never a finding.

import { findProgramAddress, base58Encode, base58Decode } from "../chain/pda.js";
import { decodeMintExtensions } from "../chain/tlv.js";

export const METAPLEX_METADATA_PROGRAM_ID = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";

export function deriveMetadataAddress(mint) {
  return findProgramAddress(
    [Buffer.from("metadata", "utf8"), base58Decode(METAPLEX_METADATA_PROGRAM_ID), base58Decode(mint)],
    METAPLEX_METADATA_PROGRAM_ID,
  ).address;
}

function readString(buf, off) {
  if (off + 4 > buf.length) return null;
  const len = buf.readUInt32LE(off);
  if (len > 4096 || off + 4 + len > buf.length) return null;
  return { value: buf.subarray(off + 4, off + 4 + len).toString("utf8").replace(/\0+$/g, "").trim(), next: off + 4 + len };
}

/**
 * Parse a Metaplex token-metadata account (raw bytes). Layout:
 * key(1) updateAuthority(32) mint(32) name(str) symbol(str) uri(str)
 * sellerFeeBasisPoints(u16) creators(option: 0 | 1 + u32 count +
 * count*(32+1+1)) primarySaleHappened(1) isMutable(1).
 * Returns null on any structural mismatch — never a guessed parse.
 */
export function parseMetadataAccount(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input ?? []);
  if (buf.length < 69) return null;
  const updateAuthorityBytes = buf.subarray(1, 33);
  const updateAuthority = updateAuthorityBytes.every((b) => b === 0) ? null : base58Encode(updateAuthorityBytes);
  let off = 65;
  const name = readString(buf, off); if (!name) return null; off = name.next;
  const symbol = readString(buf, off); if (!symbol) return null; off = symbol.next;
  const uri = readString(buf, off); if (!uri) return null; off = uri.next;
  if (off + 2 > buf.length) return null;
  off += 2; // sellerFeeBasisPoints
  if (off >= buf.length) return null;
  const hasCreators = buf[off]; off += 1;
  if (hasCreators === 1) {
    if (off + 4 > buf.length) return null;
    const count = buf.readUInt32LE(off); off += 4;
    if (count > 32 || off + count * 34 > buf.length) return null;
    off += count * 34;
  } else if (hasCreators !== 0) {
    return null;
  }
  if (off + 2 > buf.length) return null;
  const isMutable = buf[off + 1] !== 0;
  return {
    updateAuthority,
    name: name.value,
    symbol: symbol.value,
    uri: uri.value,
    isMutable,
    metadataMutable: isMutable && updateAuthority !== null,
  };
}

/** Parse the Token-2022 tokenMetadata TLV value from raw mint bytes. */
export function parseToken2022Metadata(rawMintBytes) {
  const decoded = decodeMintExtensions(rawMintBytes);
  if (!decoded) return null;
  const ext = decoded.extensions.find((e) => e.type === "tokenMetadata");
  if (!ext) return null;
  const buf = Buffer.isBuffer(rawMintBytes) ? rawMintBytes : Buffer.from(rawMintBytes ?? []);
  const v = ext.offset + 4;
  if (v + 64 > buf.length) return null;
  const uaBytes = buf.subarray(v, v + 32);
  const updateAuthority = uaBytes.every((b) => b === 0) ? null : base58Encode(uaBytes);
  let off = v + 64;
  const name = readString(buf, off); if (!name) return { updateAuthority, metadataMutable: updateAuthority !== null, name: null, symbol: null, uri: null };
  off = name.next;
  const symbol = readString(buf, off); if (!symbol) return { updateAuthority, metadataMutable: updateAuthority !== null, name: name.value, symbol: null, uri: null };
  off = symbol.next;
  const uri = readString(buf, off);
  return {
    updateAuthority,
    metadataMutable: updateAuthority !== null,
    name: name.value,
    symbol: symbol.value,
    uri: uri?.value ?? null,
  };
}

function decodeBase64(data) {
  const b64 = Array.isArray(data) ? data[0] : typeof data === "string" ? data : null;
  if (!b64) return null;
  try { return Buffer.from(b64, "base64"); } catch { return null; }
}

const SOCIAL_KINDS = [
  ["twitter", /(?:twitter\.com|x\.com)\//i],
  ["telegram", /(?:t\.me|telegram\.(?:me|org))\//i],
  ["discord", /discord\.(?:gg|com)\//i],
  ["website", /^https?:\/\//i],
];

export function classifySocialUrl(url) {
  for (const [kind, re] of SOCIAL_KINDS) if (re.test(url)) return kind;
  return "link";
}

export const DEFAULT_OFFCHAIN_FETCH_TIMEOUT_MS = 10_000;

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs = DEFAULT_OFFCHAIN_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`off-chain fetch timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
  try {
    return await Promise.race([
      fetchImpl(url, { ...init, signal: controller.signal }),
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function collectLinks(metadataJson, uri) {
  const links = new Map();
  const add = (u) => {
    if (typeof u === "string" && /^https?:\/\//i.test(u.trim())) links.set(u.trim(), classifySocialUrl(u.trim()));
  };
  const addTwitter = (val) => {
    if (typeof val !== "string") return;
    const trimmed = val.trim();
    if (!trimmed) return;
    if (/^https?:/i.test(trimmed)) add(trimmed);
    else add(`https://x.com/${trimmed.replace(/^@/, "")}`);
  };
  if (metadataJson && typeof metadataJson === "object") {
    for (const k of ["external_url", "website", "twitter", "telegram", "discord"]) add(metadataJson[k]);
    addTwitter(metadataJson.twitter);
    const ext = metadataJson.extensions ?? {};
    for (const k of ["twitter", "telegram", "discord", "website", "web"]) add(ext[k]);
    addTwitter(ext.twitter);
  }
  if (uri && /^https?:\/\//i.test(uri) && !/\.json($|\?)/i.test(uri)) add(uri);
  return [...links.entries()].map(([url, kind]) => ({ url, kind }));
}

/**
 * One social-liveness check. Live = HTTP 2xx/3xx; dead = 404/410;
 * anything else reachable = reachable-other; a fetch failure is
 * unknown. Never a verdict — a weak fact only (§9 U5).
 */
export async function checkSocialLink(fetchImpl, { url, kind }, { timeoutMs = DEFAULT_OFFCHAIN_FETCH_TIMEOUT_MS } = {}) {
  try {
    const res = await fetchWithTimeout(fetchImpl, url, { method: "GET", redirect: "follow" }, timeoutMs);
    const status = typeof res?.status === "number" ? res.status : null;
    if (status === null) return { url, kind, status: "unknown", httpStatus: null, note: "the fetch returned no HTTP status" };
    if (status >= 200 && status < 400) return { url, kind, status: "live", httpStatus: status, note: null };
    if (status === 404 || status === 410) return { url, kind, status: "dead", httpStatus: status, note: "the link answered 404/410 — a weak fact, never a verdict (§9 U5)" };
    return { url, kind, status: "reachable-other", httpStatus: status, note: `the link answered HTTP ${status}` };
  } catch (err) {
    return { url, kind, status: "unknown", httpStatus: null, note: `fetch failed (${err.message}); liveness unknown` };
  }
}

/**
 * U5 metadata + socials for one mint.
 * @param {object} input { transport, mint, fetchImpl?, checkSocials?, timeoutMs? }
 */
export async function fetchMetadataFacts(input) {
  const {
    transport,
    mint,
    fetchImpl = globalThis.fetch,
    checkSocials = true,
    timeoutMs = DEFAULT_OFFCHAIN_FETCH_TIMEOUT_MS,
  } = input ?? {};
  if (!transport || typeof transport.call !== "function") throw new TypeError("metadata: transport required");

  const metadataAddress = deriveMetadataAddress(mint);
  const [metaRes, mintRes] = await Promise.all([
    transport.call("getAccountInfo", [metadataAddress, { encoding: "base64" }]),
    transport.call("getAccountInfo", [mint, { encoding: "base64" }]),
  ]);
  const metaBytes = decodeBase64(metaRes?.value?.data);
  const metaplex = metaBytes ? parseMetadataAccount(metaBytes) : null;
  const mintBytes = decodeBase64(mintRes?.value?.data);
  const token2022 = mintBytes ? parseToken2022Metadata(mintBytes) : null;

  const primary = metaplex ?? token2022;
  const hasMetaplex = metaplex !== null;
  const hasToken2022 = token2022 !== null;
  const metadataMutable = (!hasMetaplex && !hasToken2022)
    ? null
    : Boolean(metaplex?.metadataMutable || token2022?.metadataMutable);

  // Off-chain layer: fetch the metadata JSON for social links.
  let socials = [];
  let socialsStatus = "not-checked";
  const uri = (primary?.uri || token2022?.uri || metaplex?.uri) ?? null;
  if (checkSocials && uri && /^https?:\/\//i.test(uri) && typeof fetchImpl === "function") {
    let metadataJson = null;
    try {
      const res = await fetchWithTimeout(fetchImpl, uri, { method: "GET", headers: { accept: "application/json" } }, timeoutMs);
      if (res && res.ok) metadataJson = await res.json().catch(() => null);
    } catch {
      metadataJson = null;
    }
    const links = collectLinks(metadataJson, uri);
    socialsStatus = links.length ? "checked" : metadataJson ? "no-links-found" : "metadata-json-unreadable";
    for (const link of links) socials.push(await checkSocialLink(fetchImpl, link, { timeoutMs }));
  } else if (checkSocials) {
    socialsStatus = uri ? "not-checked" : "no-uri";
  }

  let headline;
  if (metadataMutable === null) {
    headline = "Metadata check complete: no readable metadata account was found for this mint, so mutability is unknown — not clean, not flagged.";
  } else if (metadataMutable) {
    if (metaplex && !metaplex.metadataMutable && token2022?.metadataMutable) {
      headline = "Metadata check found Token-2022 metadata extension can still be changed by its update authority (even though the Metaplex metadata account is immutable) — name and image can be changed after purchase.";
    } else if (token2022 && !token2022.metadataMutable && metaplex?.metadataMutable) {
      headline = "Metadata check found Metaplex metadata can still be changed by its update authority (even though Token-2022 metadata is immutable) — name and image can be swapped after purchase.";
    } else {
      headline = "Metadata check found this token's metadata can still be changed by its update authority — name and image can be swapped after purchase.";
    }
  } else {
    const authorityRevoked = (!metaplex || metaplex.updateAuthority === null) && (!token2022 || token2022.updateAuthority === null);
    headline = authorityRevoked
      ? "Metadata check strengthens this result: the metadata update authority is revoked, so the token's name and image are locked."
      : "Metadata check strengthens this result: the metadata isMutable flag is false, so the token's name and image are locked.";
  }

  return {
    kind: "metadata-facts",
    version: 1,
    mint,
    headline,
    metadataAddress,
    metaplex: metaplex ? { ...metaplex } : null,
    token2022Metadata: token2022,
    metadataMutable,
    socials: {
      layer: "off-chain",
      offChain: true,
      note: "Social liveness is the off-chain layer (plain HTTPS, not RPC): a live link proves nothing official, a dead or suspended one is a weak fact, never a verdict; fetch failures are unknown (§9 U5).",
      status: socialsStatus,
      links: socials,
    },
    signalCandidate: metadataMutable === null
      ? { key: "metadata-mutable", class: 2, status: "not-available", weight: null, evidence: null, weightNote: "metadata could not be read; unknown, never scored" }
      : {
          key: "metadata-mutable",
          class: 2,
          status: metadataMutable ? "observed" : "evaluated-no-signal",
          // §9 U5: "small flag, matching competitor weights" — §1(a)
          // assigns no named level to metadata mutability, so the
          // flag is carried as a fact with weight null; no level
          // invented (recorded in validation/step7-deep-signals.md).
          weight: null,
          weightNote: "§9 U5 calls for a small flag at competitor-matching weight; no §1(a) level exists for this signal, so it is carried fact-only with weight null.",
          evidence: { updateAuthority: primary.updateAuthority, source: metaplex ? "metaplex-metadata-pda" : "token-2022-metadata-extension" },
        },
    coverage: {
      metaplexRead: Boolean(metaplex),
      token2022Read: Boolean(token2022),
      socialsStatus,
    },
  };
}
