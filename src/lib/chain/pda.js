// pda.js — base58 + Solana program-derived-address (PDA) derivation in pure JS.
// Zero dependencies: SHA-256 from node:crypto, ed25519 off-curve check in BigInt math.
// Verified live in build step 1 (see validation/step1-verification.md):
// pump.fun bonding-curve PDAs reproduce the addresses published by the pump.fun
// API for the same mints, and the Jupiter Lock escrow PDA reproduces a live escrow.

import { createHash } from 'node:crypto';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58Encode(bytes) {
  const buf = Buffer.from(bytes);
  let zeros = 0;
  while (zeros < buf.length && buf[zeros] === 0) zeros++;
  if (zeros === buf.length) return '1'.repeat(zeros);
  let n = BigInt('0x' + buf.toString('hex'));
  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return '1'.repeat(zeros) + out;
}

export function base58Decode(text) {
  if (typeof text !== 'string' || text.length === 0) throw new Error('base58: empty input');
  let zeros = 0;
  while (zeros < text.length && text[zeros] === '1') zeros++;
  let n = 0n;
  for (let i = zeros; i < text.length; i++) {
    const v = ALPHABET.indexOf(text[i]);
    if (v < 0) throw new Error('base58: invalid character ' + JSON.stringify(text[i]));
    n = n * 58n + BigInt(v);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  const out = Buffer.concat([Buffer.alloc(zeros), body]);
  if (out.length > 32 && zeros === 0) {
    // A canonical Solana pubkey is exactly 32 bytes; longer decodes are caller errors.
    throw new Error('base58: decoded length ' + out.length + ' exceeds 32 bytes');
  }
  return out;
}

// ed25519 field prime and curve constant d = -121665/121666 mod p.
const FIELD_P = 2n ** 255n - 19n;
const EDWARDS_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;

function modPow(base, exp, mod) {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

// True if the 32 bytes encode a valid ed25519 point (compressed Y with sign bit).
// A PDA must NOT be on-curve, so findProgramAddress keeps hashing until this is false.
// Existence of x for a given y is decided by the Legendre symbol of x^2 = (y^2-1)/(d*y^2+1):
// x exists iff x^2 is 0 or a quadratic residue mod p.
export function isOnCurve(bytes) {
  if (!bytes || bytes.length !== 32) return false;
  const b = Buffer.from(bytes);
  b[31] &= 0x7f; // strip sign bit to recover y
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) + BigInt(b[i]);
  if (y >= FIELD_P) return false;
  const y2 = (y * y) % FIELD_P;
  const u = (y2 - 1n + FIELD_P) % FIELD_P;
  const v = (EDWARDS_D * y2 + 1n) % FIELD_P;
  const x2 = (u * modPow(v, FIELD_P - 2n, FIELD_P)) % FIELD_P;
  const legendre = modPow(x2, (FIELD_P - 1n) / 2n, FIELD_P);
  return legendre === 0n || legendre === 1n;
}

const PDA_MARKER = Buffer.from('ProgramDerivedAddress', 'utf8');
const MAX_SEEDS = 16;
const MAX_SEED_LEN = 32;

// seeds: array of Buffers (each <= 32 bytes). programId: base58 string.
// Returns { address (base58), bump }.
export function findProgramAddress(seeds, programId) {
  if (!Array.isArray(seeds) || seeds.length > MAX_SEEDS) throw new Error('pda: bad seed count');
  for (const s of seeds) {
    if (!Buffer.isBuffer(s) || s.length > MAX_SEED_LEN) throw new Error('pda: bad seed');
  }
  const programBytes = base58Decode(programId);
  if (programBytes.length !== 32) throw new Error('pda: program id must decode to 32 bytes');
  for (let bump = 255; bump >= 0; bump--) {
    const hash = createHash('sha256');
    for (const s of seeds) hash.update(s);
    hash.update(Buffer.from([bump]));
    hash.update(programBytes);
    hash.update(PDA_MARKER);
    const digest = hash.digest();
    if (!isOnCurve(digest)) return { address: base58Encode(digest), bump };
  }
  throw new Error('pda: no viable off-curve address for these seeds');
}

// Convenience helpers used across Pro (lockers, pump.fun, metadata).
export function pubkeyAt(buf, offset) {
  if (!buf || offset < 0 || offset + 32 > buf.length) return null;
  return base58Encode(buf.subarray(offset, offset + 32));
}

export function u64At(buf, offset) {
  if (!buf || offset < 0 || offset + 8 > buf.length) return null;
  return buf.readBigUInt64LE(offset);
}
