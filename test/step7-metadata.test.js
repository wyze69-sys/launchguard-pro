// Step 7 — U5 metadata + socials offline tests.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  deriveMetadataAddress,
  parseMetadataAccount,
  parseToken2022Metadata,
  fetchMetadataFacts,
  METAPLEX_METADATA_PROGRAM_ID,
} from "../src/lib/checks/metadata.js";
import { base58Encode, base58Decode } from "../src/lib/memo.js";

const pk = (byte) => base58Encode(Buffer.alloc(32, byte));
const MINT = pk(0x77);
const UPDATE_AUTH = pk(0xaa);

function strField(s) {
  const body = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([len, body]);
}

function metadataAccount({ updateAuthority = UPDATE_AUTH, uri = "https://example.com/meta.json", mutable = true } = {}) {
  const parts = [
    Buffer.from([4]), // key: MetadataV1
    updateAuthority ? Buffer.from(base58Decode(updateAuthority)) : Buffer.alloc(32, 0),
    Buffer.from(base58Decode(MINT)),
    strField("Test Token"),
    strField("TEST"),
    strField(uri),
    Buffer.from([0, 0]), // sellerFeeBasisPoints
    Buffer.from([0]), // creators: none
    Buffer.from([0]), // primarySaleHappened
    Buffer.from([mutable ? 1 : 0]), // isMutable
  ];
  return Buffer.concat(parts);
}

test("U5: metadata PDA derivation is deterministic and program-scoped", () => {
  const a = deriveMetadataAddress(MINT);
  assert.equal(a, deriveMetadataAddress(MINT));
  assert.notEqual(a, MINT);
  assert.equal(typeof a, "string");
  assert.ok(METAPLEX_METADATA_PROGRAM_ID.length > 30);
});

test("U5: metadata account parse — mutable when update authority is set", () => {
  const parsed = parseMetadataAccount(metadataAccount());
  assert.equal(parsed.updateAuthority, UPDATE_AUTH);
  assert.equal(parsed.metadataMutable, true);
  assert.equal(parsed.isMutable, true);
  assert.equal(parsed.name, "Test Token");
  assert.equal(parsed.uri, "https://example.com/meta.json");
});

test("U5: metadata account parse — locked when update authority is revoked (all-zero)", () => {
  const parsed = parseMetadataAccount(metadataAccount({ updateAuthority: null }));
  assert.equal(parsed.updateAuthority, null);
  assert.equal(parsed.metadataMutable, false);
});

test("U5: malformed metadata account fails closed to null", () => {
  assert.equal(parseMetadataAccount(Buffer.alloc(10)), null);
  assert.equal(parseMetadataAccount(Buffer.alloc(200, 0xff)), null);
});

test("U5: Token-2022 tokenMetadata TLV parse from raw mint bytes", () => {
  // Build a mint account: 82 base + padding to 165 + type byte 1 +
  // TLV entry (type 19 tokenMetadata): updateAuthority(32) mint(32)
  // name symbol uri additionalCount(u32=0).
  const value = Buffer.concat([
    Buffer.from(base58Decode(UPDATE_AUTH)),
    Buffer.from(base58Decode(MINT)),
    strField("T22 Token"),
    strField("T22"),
    strField("https://example.com/t22.json"),
    Buffer.alloc(4),
  ]);
  const header = Buffer.alloc(4);
  header.writeUInt16LE(19, 0);
  header.writeUInt16LE(value.length, 2);
  const buf = Buffer.alloc(166 + 4 + value.length, 0);
  buf[165] = 1;
  header.copy(buf, 166);
  value.copy(buf, 170);
  const parsed = parseToken2022Metadata(buf);
  assert.equal(parsed.updateAuthority, UPDATE_AUTH);
  assert.equal(parsed.metadataMutable, true);
  assert.equal(parsed.name, "T22 Token");
  assert.equal(parsed.uri, "https://example.com/t22.json");
});

function stubTransport(metaBuf) {
  return {
    async call(method, params) {
      if (method !== "getAccountInfo") throw new Error(`unexpected ${method}`);
      if (params[0] === deriveMetadataAddress(MINT)) {
        return metaBuf
          ? { value: { owner: METAPLEX_METADATA_PROGRAM_ID, data: [metaBuf.toString("base64"), "base64"] } }
          : { value: null };
      }
      return { value: { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: [Buffer.alloc(82).toString("base64"), "base64"] } };
    },
  };
}

test("U5: fetch — mutable fact + social liveness as off-chain weak facts", async () => {
  const fetchImpl = async (url) => {
    if (url === "https://example.com/meta.json") {
      return { ok: true, status: 200, json: async () => ({ external_url: "https://example.com/", extensions: { twitter: "https://x.com/testtoken" } }) };
    }
    if (url === "https://x.com/testtoken") return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const facts = await fetchMetadataFacts({ transport: stubTransport(metadataAccount()), mint: MINT, fetchImpl });
  assert.equal(facts.metadataMutable, true);
  assert.equal(facts.signalCandidate.key, "metadata-mutable");
  assert.equal(facts.signalCandidate.weight, null); // no §1(a) level exists — none invented
  assert.equal(facts.socials.offChain, true);
  const tw = facts.socials.links.find((l) => l.kind === "twitter");
  assert.equal(tw.status, "dead");
  const web = facts.socials.links.find((l) => l.kind === "website");
  assert.equal(web.status, "live");
});

test("U5: fetch failure on socials is unknown, never a finding; missing metadata is unknown mutability", async () => {
  const fetchImpl = async () => { throw new Error("network down"); };
  const facts = await fetchMetadataFacts({ transport: stubTransport(null), mint: MINT, fetchImpl });
  assert.equal(facts.metadataMutable, null);
  assert.equal(facts.signalCandidate.status, "not-available");
  assert.match(facts.headline, /unknown/);
});
