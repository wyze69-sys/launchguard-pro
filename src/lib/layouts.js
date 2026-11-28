// layouts.js — frozen on-chain account layouts for LaunchGuard Pro, step 1.
//
// Every layout below was verified LIVE on mainnet during build step 1
// (2026-11-27): one known pool account per venue was fetched as raw base64
// through the buyer's RPC and decoded; a layout only counts as verified when
// the decoded mint fields exactly match the pool's known token pair
// (self-validation). Source pool addresses are recorded in
// test/step1-venues.test.js and validation/step1-verification.md.
//
// Decoder discipline (prep §1 ground rules): every decoder checks the
// account size and, where the program uses one, the Anchor discriminator,
// and returns null on any mismatch — never a guessed decode. Callers must
// additionally self-validate that the mint being scanned appears in the
// decoded pool (see poolMentionsMint).

import { base58Decode, findProgramAddress, pubkeyAt, u64At } from './pda.js';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function dataBuffer(accountDataBase64) {
  if (typeof accountDataBase64 !== 'string') return null;
  return Buffer.from(accountDataBase64, 'base64');
}

function discMatches(buf, hex) {
  return buf.length >= 8 && buf.subarray(0, 8).toString('hex') === hex;
}

// ---------------------------------------------------------------------------
// Venue pool layouts. Offsets are absolute byte offsets from the start of the
// account data (Anchor discriminator included where present).
// ---------------------------------------------------------------------------

export const VENUES = {
  // Prep §1(c)/§1(a). LIQUIDITY_STATE_LAYOUT_V4, fixed 752-byte account, no
  // Anchor discriminator (first u64 is the pool status enum).
  // Live proof: 58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2 (SOL/USDC) —
  // coinMint@400 = WSOL, pcMint@432 = USDC.
  'raydium-amm-v4': {
    programId: '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8',
    accountSize: 752,
    discriminator: null,
    fields: {
      poolCoinTokenAccount: 336,
      poolPcTokenAccount: 368,
      coinMint: 400,
      pcMint: 432,
      lpMint: 464,
    },
    mintFields: ['coinMint', 'pcMint'],
    vaultFields: ['poolCoinTokenAccount', 'poolPcTokenAccount'],
    lpMintField: 'lpMint',
  },

  // Prep §1(c), offsets computed from the PoolState field order and now
  // live-verified. NOTE: the prep pack prints the CPMM program id ending
  // "...QB5qKP1P"; the live on-chain owner (and Raydium's own API) end
  // "...QB5qKP1C" — a one-character typo in the pack. The live value is
  // frozen here.
  // Live proof: fAjTnZ9QqJkUmrr8cXutkYhpVge2qqtSZNt9qKn7YC2 (SOL/USDC) —
  // token0Mint@168 = WSOL, token1Mint@200 = USDC.
  'raydium-cpmm': {
    programId: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
    accountSize: 637,
    discriminator: 'f7ede3f5d7c3de46',
    fields: {
      token0Vault: 72,
      token1Vault: 104,
      lpMint: 136,
      token0Mint: 168,
      token1Mint: 200,
    },
    mintFields: ['token0Mint', 'token1Mint'],
    vaultFields: ['token0Vault', 'token1Vault'],
    lpMintField: 'lpMint',
  },

  // Prep §1(c). Live proof: 3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv
  // (SOL/USDC) — tokenMint0@73 = WSOL, tokenMint1@105 = USDC.
  'raydium-clmm': {
    programId: 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK',
    accountSize: 1544,
    discriminator: 'f7ede3f5d7c3de46',
    fields: {
      tokenMint0: 73,
      tokenMint1: 105,
      tokenVault0: 137,
      tokenVault1: 169,
    },
    mintFields: ['tokenMint0', 'tokenMint1'],
    vaultFields: ['tokenVault0', 'tokenVault1'],
    lpMintField: null, // concentrated liquidity: position NFTs, no fungible LP mint
  },

  // Prep §1(c). The prep pack says "account size 324" — that is the packed
  // struct size; live Whirlpool accounts are allocated at 653 bytes. The
  // field offsets are as specced and live-verified.
  // Live proof: Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE (SOL/USDC) —
  // tokenMintA@101 = WSOL, tokenMintB@181 = USDC.
  'orca-whirlpool': {
    programId: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
    accountSize: 653,
    discriminator: null, // not enforced; size + mint self-validation is the guard
    fields: {
      tokenMintA: 101,
      tokenVaultA: 133,
      tokenMintB: 181,
      tokenVaultB: 213,
    },
    mintFields: ['tokenMintA', 'tokenMintB'],
    vaultFields: ['tokenVaultA', 'tokenVaultB'],
    lpMintField: null, // position NFTs
  },

  // Prep §1(c), from the official IDL mirrors.
  // Live proof: Gf7sXMoP8iRw4iiXmJ1nq4vxcRycbGXy5RL8a8LnTd3v —
  // baseMint@43 = USDC, quoteMint@75 = WSOL (this pool is USDC-based).
  pumpswap: {
    programId: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
    accountSize: 301,
    discriminator: 'f19a6d0411b16dbc', // account:Pool
    fields: {
      baseMint: 43,
      quoteMint: 75,
      lpMint: 107,
      poolBaseTokenAccount: 139,
      poolQuoteTokenAccount: 171,
      lpSupply: 203, // u64
    },
    mintFields: ['baseMint', 'quoteMint'],
    vaultFields: ['poolBaseTokenAccount', 'poolQuoteTokenAccount'],
    lpMintField: 'lpMint',
  },

  // Derived in step 1 from the official IDL
  // (MeteoraAg/dynamic-bonding-curve-sdk, packages/dynamic-bonding-curve/
  // src/idl/dynamic-bonding-curve/idl.json): VirtualPool is a bytemuck
  // wrapper over PoolState. The quote mint is NOT stored in the pool
  // account; it lives in the linked PoolConfig account (pool.config @72,
  // PoolConfig.quoteMint @8), so decoding a DBC pool takes both accounts.
  // Live proof: CuybUnXjtEiTRH7ku9TkFE7TWSQGjLgVxCWTmzRkjpGM —
  // baseMint@136 matched the pair's base token and the config's
  // quoteMint@8 = WSOL matched the pair's quote token.
  'meteora-dbc': {
    programId: 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN',
    accountSize: 424,
    discriminator: 'd5e005d16245775c', // account:VirtualPool
    fields: {
      config: 72,
      creator: 104,
      baseMint: 136,
      baseVault: 168,
      quoteVault: 200,
      baseReserve: 232, // u64
      quoteReserve: 240, // u64
      isMigrated: 305, // u8
    },
    configFields: {
      quoteMint: 8,
    },
    configAccountSize: 1048,
    mintFields: ['baseMint'], // plus quoteMint from the config account
    vaultFields: ['baseVault', 'quoteVault'],
    lpMintField: null, // bonding curve; LP appears only after DAMM migration
  },

  // Derived in step 1 from the official IDL (MeteoraAg/damm-v2-sdk,
  // src/idl/cp_amm.json, account Pool).
  // Live proof: 8Pm2kZpnxD3hoMmt4bjStX2Pw2Z9abpbHzZxMPqxPmie (SOL/USDC) —
  // tokenAMint@168 = WSOL, tokenBMint@200 = USDC.
  'meteora-damm-v2': {
    programId: 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG',
    accountSize: 1112,
    discriminator: 'f19a6d0411b16dbc', // account:Pool
    fields: {
      tokenAMint: 168,
      tokenBMint: 200,
      tokenAVault: 232,
      tokenBVault: 264,
    },
    mintFields: ['tokenAMint', 'tokenBMint'],
    vaultFields: ['tokenAVault', 'tokenBVault'],
    lpMintField: null, // position-based (NFT) liquidity
  },

  // Derived in step 1 from the official IDL (MeteoraAg/dlmm-sdk,
  // idls/dlmm.json, account LbPair, total size 904 = live account size).
  // Live proof: BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y (SOL/USDC) —
  // tokenXMint@88 = WSOL, tokenYMint@120 = USDC.
  'meteora-dlmm': {
    programId: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
    accountSize: 904,
    discriminator: '210b3162b565b10d', // account:LbPair
    fields: {
      tokenXMint: 88,
      tokenYMint: 120,
      reserveX: 152,
      reserveY: 184,
    },
    mintFields: ['tokenXMint', 'tokenYMint'],
    vaultFields: ['reserveX', 'reserveY'],
    lpMintField: null, // position-based liquidity
  },
};

// Decode one venue pool account (raw base64 as returned by getAccountInfo).
// Returns an object of decoded fields, or null on size/discriminator mismatch.
// For meteora-dbc, pass the PoolConfig account base64 as the second argument;
// the returned object then also carries quoteMint.
export function decodePool(venue, accountDataBase64, configDataBase64 = null) {
  const layout = VENUES[venue];
  if (!layout) return null;
  const buf = dataBuffer(accountDataBase64);
  if (!buf || buf.length !== layout.accountSize) return null;
  if (layout.discriminator && !discMatches(buf, layout.discriminator)) return null;
  const out = { venue };
  for (const [name, off] of Object.entries(layout.fields)) {
    if (name === 'lpSupply' || name === 'baseReserve' || name === 'quoteReserve') {
      out[name] = u64At(buf, off);
    } else if (name === 'isMigrated') {
      out[name] = buf[off] !== 0;
    } else {
      out[name] = pubkeyAt(buf, off);
    }
    if (out[name] === null) return null;
  }
  if (venue === 'meteora-dbc') {
    if (typeof configDataBase64 !== 'string') return null;
    const cfg = dataBuffer(configDataBase64);
    if (!cfg || cfg.length !== layout.configAccountSize) return null;
    out.quoteMint = pubkeyAt(cfg, layout.configFields.quoteMint);
    if (!out.quoteMint) return null;
  }
  return out;
}

// Self-validation: the decoded pool must name the scanned mint in one of its
// mint fields, otherwise the decode is not evidence about that mint.
export function poolMentionsMint(decoded, mint) {
  if (!decoded || typeof mint !== 'string') return false;
  const layout = VENUES[decoded.venue];
  if (!layout) return false;
  const fields = [...layout.mintFields];
  if (decoded.venue === 'meteora-dbc') fields.push('quoteMint');
  return fields.some((f) => decoded[f] === mint);
}

export const KNOWN_PAIR = { SOL, USDC };

// ---------------------------------------------------------------------------
// pump.fun bonding curve. Prep §1(c) layout (verified against pump.fun's
// official public docs) plus the Mayhem-mode byte from §10.4.
// Live proofs (fixtures in test/fixtures/step1/):
//  - live curve FzxYh6vTWTxCgSbN8ffS2wNpwoFoLv9czcnwkU3qAxHr (reserves > 0,
//    complete = 0, isMayhemMode = 0)
//  - Mayhem curve 37pUWRvrfTdikQwfePGnykiqj1iRUkkUxhJkjaVNNZQt for mint
//    B9CrpCNzNHMv15yTUmezbd2DZQppZcB6n36MWU6pump: byte @81 = 1, matching the
//    pump.fun API's mayhem state "active" for the same mint.
// ---------------------------------------------------------------------------

export const PUMP_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const PUMP_CURVE_DISCRIMINATOR = '17b7f83760d8ac60';
export const PUMP_CURVE_ACCOUNT_SIZE = 166; // current layout; the §1(c) fields end at 81

export function deriveBondingCurveAddress(mint) {
  return findProgramAddress([Buffer.from('bonding-curve', 'utf8'), base58Decode(mint)], PUMP_PROGRAM_ID);
}

export function decodePumpBondingCurve(accountDataBase64) {
  const buf = dataBuffer(accountDataBase64);
  if (!buf || buf.length < 82) return null;
  if (!discMatches(buf, PUMP_CURVE_DISCRIMINATOR)) return null;
  const out = {
    virtualTokenReserves: u64At(buf, 8),
    virtualSolReserves: u64At(buf, 16),
    realTokenReserves: u64At(buf, 24),
    realSolReserves: u64At(buf, 32),
    tokenTotalSupply: u64At(buf, 40),
    complete: buf[48] !== 0,
    creator: pubkeyAt(buf, 49),
    // §10.4: Mayhem mode flag at offset 81. Older/shorter accounts have no
    // byte there; report null (unknown) rather than false in that case.
    isMayhemMode: buf.length > 81 ? buf[81] !== 0 : null,
  };
  if (out.virtualTokenReserves === null || out.creator === null) return null;
  return out;
}

// ---------------------------------------------------------------------------
// Jupiter Lock (locker set, step 1). Program + VestingEscrow layout derived
// from the official IDL (jup-ag/lock-sdk, src/locker/idl.ts, locker v0.4.0)
// and validated against a live escrow for a Raydium AMM v4 LP mint:
//   escrow  9kZXWCLA1keSCfQKjxXEdcdWgvgvqNz2Zwodq2CtBjGE
//   tokenMint = 517nQ2mkVbZRrjngGfKUDkFrfsyQHY4XkDv2ukkf3EDg, which is the
//   lpMint@464 of AMM v4 pool 6SEsUo9J1AuAJMWRhuXWuxS77saZLPcLPUeHwk1PeyQv.
// Escrow PDA seeds (from the same IDL, createVestingEscrowV2):
//   ["escrow", base] — derivation reproduces the live escrow address exactly.
// ---------------------------------------------------------------------------

export const JUPITER_LOCK_PROGRAM_ID = 'LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn';
export const JUPITER_ESCROW_DISCRIMINATOR = 'f477b704497487c3';
export const JUPITER_ESCROW_ACCOUNT_SIZE = 296;

export function deriveJupiterEscrowAddress(basePubkey) {
  return findProgramAddress([Buffer.from('escrow', 'utf8'), base58Decode(basePubkey)], JUPITER_LOCK_PROGRAM_ID);
}

export function decodeJupiterVestingEscrow(accountDataBase64) {
  const buf = dataBuffer(accountDataBase64);
  if (!buf || buf.length !== JUPITER_ESCROW_ACCOUNT_SIZE) return null;
  if (!discMatches(buf, JUPITER_ESCROW_DISCRIMINATOR)) return null;
  const out = {
    recipient: pubkeyAt(buf, 8),
    tokenMint: pubkeyAt(buf, 40),
    creator: pubkeyAt(buf, 72),
    base: pubkeyAt(buf, 104),
    cancelMode: buf[138],
    cliffTime: u64At(buf, 144),
    frequency: u64At(buf, 152),
    cliffUnlockAmount: u64At(buf, 160),
    amountPerPeriod: u64At(buf, 168),
    numberOfPeriod: u64At(buf, 176),
    totalClaimedAmount: u64At(buf, 184),
    vestingStartTime: u64At(buf, 192),
    cancelledAt: u64At(buf, 200),
  };
  if (out.recipient === null || out.tokenMint === null || out.cliffTime === null) return null;
  // Derived schedule facts (BigInt throughout).
  out.totalLockedAmount = out.cliffUnlockAmount + out.amountPerPeriod * out.numberOfPeriod;
  out.finalUnlockTime = out.cliffTime + out.frequency * out.numberOfPeriod;
  out.isCancelled = out.cancelledAt !== 0n;
  return out;
}
