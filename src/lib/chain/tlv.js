// tlv.js — Token-2022 mint extension decoder over the raw account bytes.
//
// Pro does not depend solely on jsonParsed for Token-2022 extensions
// (prep §10.4): this decoder reads the extension TLV region directly from
// the base64 mint account, so it works on endpoints without jsonParsed and
// cross-checks endpoints that have it.
//
// Layout (spl-token-2022 StateWithExtensions for a mint):
//   bytes 0..82    base mint state
//   bytes 82..165  padding when extensions are present (mint accounts with
//                  extensions are allocated padded to the 165-byte token
//                  account length before the extension region)
//   byte  165      account type (1 = Mint, 2 = Account) — when unpadded
//                  accounts exist, the type byte sits directly at 82;
//                  both positions are handled.
//   then           TLV entries: u16 LE type, u16 LE length, value bytes.
//
// Known-answer verification (step 1): for PYUSD, USDG and a pump.fun
// Mayhem-mode mint, this decoder's extension name list exactly matched the
// jsonParsed extension list for the same account (fixtures in
// test/fixtures/step1/, see validation/step1-verification.md).

export const MINT_BASE_LEN = 82;
export const TOKEN_ACCOUNT_LEN = 165;

// Extension type id -> jsonParsed extension name (the names Solana's
// jsonParsed encoding emits). Account-side types are included so a stray
// account payload is named rather than dropped; mint decoders should only
// ever see mint-side types on real mints.
export const EXTENSION_TYPES = {
  0: 'uninitialized',
  1: 'transferFeeConfig',
  2: 'transferFeeAmount',
  3: 'mintCloseAuthority',
  4: 'confidentialTransferMint',
  5: 'confidentialTransferAccount',
  6: 'defaultAccountState',
  7: 'immutableOwner',
  8: 'memoTransfer',
  9: 'nonTransferable',
  10: 'interestBearingConfig',
  11: 'cpiGuard',
  12: 'permanentDelegate',
  13: 'nonTransferableAccount',
  14: 'transferHook',
  15: 'transferHookAccount',
  16: 'confidentialTransferFeeConfig',
  17: 'confidentialTransferFeeAmount',
  18: 'metadataPointer',
  19: 'tokenMetadata',
  20: 'groupPointer',
  21: 'tokenGroup',
  22: 'groupMemberPointer',
  23: 'tokenGroupMember',
  // Repair 2026-11-27 (repair-scaledui): ids >= 24 were off by one.
  // The SPL Token-2022 ExtensionType enum (repr u16, ordinal order)
  // inserts ConfidentialMintBurn at 24, so ScaledUiAmount is 25,
  // Pausable 26, PausableAccount 27, PermissionedBurn 28. Proven
  // against live AAPLx/TSLAx accounts (raw id 25 = jsonParsed
  // scaledUiAmountConfig, raw id 26 = jsonParsed pausableConfig);
  // see validation/deep-verify/repair-scaledui-log.md.
  24: 'confidentialMintBurn',
  25: 'scaledUiAmountConfig',
  26: 'pausableConfig',
  27: 'pausableAccount',
  28: 'permissionedBurn',
};

// Fail-closed input conversion, mirroring layouts.js `dataBuffer`: only a
// base64 string or raw bytes (Buffer/Uint8Array) are decodable input.
// Anything else is unknown -> null, never a throw and never a silent
// coercion (the previous `Buffer.from(input || [])` threw a raw TypeError
// on numbers/plain objects and silently coerced null/arrays to bytes).
function toBuffer(input) {
  if (typeof input === 'string') return Buffer.from(input, 'base64');
  if (input instanceof Uint8Array) return Buffer.from(input);
  return null;
}

// Locate the TLV region of a state-with-extensions account.
// Returns { accountType, tlvStart } or null when the account carries no
// extension region.
export function findTlvRegion(buf, baseLen = MINT_BASE_LEN) {
  if (!(buf instanceof Uint8Array) || buf.length <= baseLen) return null;
  // Padded form: type byte at TOKEN_ACCOUNT_LEN (165) for mints, TLV after it.
  if (buf.length > TOKEN_ACCOUNT_LEN + 1) {
    const t = buf[TOKEN_ACCOUNT_LEN];
    if (t === 1 || t === 2) return { accountType: t, tlvStart: TOKEN_ACCOUNT_LEN + 1 };
  }
  // Unpadded form: type byte directly after the base state.
  const t = buf[baseLen];
  if (t === 1 || t === 2) return { accountType: t, tlvStart: baseLen + 1 };
  return null;
}

// Decode the extension list of a mint account given as raw bytes or base64.
// Returns { accountType, extensions: [{ typeId, type, length, offset }] }.
// An account with no extension region returns an empty list. Malformed TLV
// (truncated entry) returns null — unknown, never a partial guess.
export function decodeMintExtensions(input) {
  const buf = toBuffer(input);
  if (!buf) return null;
  if (buf.length <= MINT_BASE_LEN) return { accountType: null, extensions: [] };
  const region = findTlvRegion(buf, MINT_BASE_LEN);
  if (!region) {
    // Longer than a bare mint but no recognisable extension region: the
    // account may be padded with no extensions, which jsonParsed reports
    // as an empty list only when the padding is all zero.
    const rest = buf.subarray(MINT_BASE_LEN);
    if (rest.every((b) => b === 0)) return { accountType: null, extensions: [] };
    return null;
  }
  const extensions = [];
  let off = region.tlvStart;
  while (off + 4 <= buf.length) {
    const typeId = buf.readUInt16LE(off);
    const length = buf.readUInt16LE(off + 2);
    if (typeId === 0 && length === 0) break; // uninitialized padding tail
    if (off + 4 + length > buf.length) return null; // truncated: fail closed
    extensions.push({
      typeId,
      type: EXTENSION_TYPES[typeId] || 'unknown-' + typeId,
      length,
      offset: off,
    });
    off += 4 + length;
  }
  return { accountType: region.accountType, extensions };
}

export function extensionNames(decoded) {
  if (!decoded || !Array.isArray(decoded.extensions)) return null;
  return decoded.extensions.map((e) => e.type);
}

// Scaled-UI-amount configuration (prep §10.4: surfaced as a fact because it
// changes what displayed amounts mean). Value layout (56-byte Pod struct,
// proven against the live AAPLx account — see repair-scaledui-log.md):
//   authority: bare Pod pubkey @0 (32 bytes; all-zero = none, the same
//              Pod convention as mintCloseAuthority/permanentDelegate)
//   multiplier: f64 @32
//   newMultiplierEffectiveTimestamp: i64 @40
//   newMultiplier: f64 @48
// Returns null when the mint has no such extension or the value is short.
export function decodeScaledUiAmountConfig(input) {
  const buf = toBuffer(input);
  if (!buf) return null;
  const decoded = decodeMintExtensions(buf);
  if (!decoded) return null;
  const ext = decoded.extensions.find((e) => e.typeId === 25);
  if (!ext || ext.length < 56) return null;
  const v = ext.offset + 4;
  // Local copy of the pubkey read to avoid a circular import.
  const authorityBytes = buf.subarray(v, v + 32);
  const authority = authorityBytes.every((b) => b === 0) ? null : base58EncodeLocal(authorityBytes);
  return {
    authority,
    multiplier: buf.readDoubleLE(v + 32),
    newMultiplierEffectiveTimestamp: Number(buf.readBigInt64LE(v + 40)),
    newMultiplier: buf.readDoubleLE(v + 48),
  };
}

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58EncodeLocal(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  if (zeros === bytes.length) return '1'.repeat(zeros);
  let n = BigInt('0x' + Buffer.from(bytes).toString('hex'));
  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return '1'.repeat(zeros) + out;
}
