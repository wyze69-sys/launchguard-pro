// lp.js — LaunchGuard Pro step 5: LP burn/lock evidence (prep §1(a)).
//
// For one fungible-LP pool (Raydium AMM v4, Raydium CPMM, PumpSwap) this
// module breaks the LP position into percentages of the LP mint's CURRENT
// supply, in raw BigInt math:
//
//   - incinerator-held: LP in token accounts owned by the Solana
//     incinerator 1nc1nerator11111111111111111111111111111111.
//   - locked: per locker — the v1 locker set is { Jupiter Lock,
//     Streamflow } (Streamflow was cut in step 1 for lack of a
//     validated layout and un-cut in the solve-and-enhance round once
//     its layout was cross-validated; see
//     validation/solve-enhance/item1-streamflow.md). A holder counts
//     as locked ONLY via a decoded, matching locker state account:
//     program-owned account, correct discriminator/magic, state
//     naming this LP mint, the locked amount taken from the locker's
//     own state, and an unlock time in the future. An off-curve
//     address alone proves nothing.
//   - plain wallets: the largest remaining holders, listed individually.
//   - unclassified: ALWAYS shown. The three buckets above never
//     silently claim to be the whole supply.
//
// Wording rule (§1(a), binding): the incinerator bucket is reported as
// "X% of outstanding LP supply is held by the incinerator address (the
// ecosystem's burn convention)". It NEVER claims "% of original
// issuance was burned" — that cannot be reconstructed from current
// supply.
//
// Outputs are Pro-layer structures AROUND the frozen core: Class-2
// signal CANDIDATES (§10.2: LP control / pool origin) with §1(a)'s
// indicative weighting recorded as DATA, plus Class-3 facts. The frozen
// core (risk.js) cannot consume new weights; nothing here edits it.
// Risk reduction follows §1(a): majority incinerator-held or locked
// beyond 6 months is expressed as the ABSENCE of LP flags plus a
// positive fact row — additive-only scoring stays intact.
//
// §A.1: LP withdrawal control is its own finding line
// (`withdrawalControl`), never merged with pool-held supply or depth.
// §A.3: the context slot of each evidence-bearing call is recorded in
// `slots.calls`, with a [min_slot, max_slot] span.
//
// Transport: any object with `call(method, params)` returning the
// JSON-RPC `result` (see batchfetch.js createFetchTransport). Tests
// replay recorded live fixtures through a stub transport, fully offline.

import {
  decodeJupiterVestingEscrow,
  JUPITER_LOCK_PROGRAM_ID,
  JUPITER_ESCROW_ACCOUNT_SIZE,
} from '../chain/layouts.js';
import { base58Decode, base58Encode, isOnCurve, pubkeyAt, u64At } from '../chain/pda.js';

// ---------------------------------------------------------------------------
// Streamflow locker (un-cut in the solve-and-enhance round).
//
// Program + Contract layout derived from TWO official sources that
// agree field-for-field: the JS SDK's buffer-layout definition
// (streamflow-finance/js-sdk, packages/stream/solana/layout.ts) and
// the Rust SDK's repr(C) Contract struct (streamflow-finance/rust-sdk,
// programs/streamflow-sdk/src/state.rs, METADATA_LEN = 1104). The
// account has NO Anchor discriminator; it opens with magic u64 = 4
// (the JS SDK's own decoder synthesises magic: 4 for API records).
// Cross-validated live against Streamflow's public API
// (api-public.streamflow.finance tabularium) for three real
// contracts: sender, recipient, mint, escrow token account, amounts,
// period and start/end times decoded from raw on-chain bytes matched
// the API records exactly. Evidence:
// validation/solve-enhance/item1-streamflow.md.
// ---------------------------------------------------------------------------

export const STREAMFLOW_PROGRAM_ID = 'strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m';
export const STREAMFLOW_LOCKER_NAME = 'streamflow';
export const STREAMFLOW_CONTRACT_ACCOUNT_SIZE = 1104;
export const STREAMFLOW_MAGIC = 4n;
// Absolute offsets in the 1104-byte Contract account.
export const STREAMFLOW_FIELDS = {
  magic: 0, version: 8, createdAt: 9, amountWithdrawn: 17, canceledAt: 25,
  endTime: 33, lastWithdrawnAt: 41, sender: 49, senderTokens: 81,
  recipient: 113, recipientTokens: 145, mint: 177, escrowTokens: 209,
  startTime: 409, netAmountDeposited: 417, period: 425,
  amountPerPeriod: 433, cliff: 441, cliffAmount: 449,
  cancelableBySender: 457, cancelableByRecipient: 458, canTopup: 462,
  closed: 671,
};

export function decodeStreamflowContract(accountDataBase64) {
  if (typeof accountDataBase64 !== 'string') return null;
  const buf = Buffer.from(accountDataBase64, 'base64');
  if (buf.length !== STREAMFLOW_CONTRACT_ACCOUNT_SIZE) return null;
  const F = STREAMFLOW_FIELDS;
  if (u64At(buf, F.magic) !== STREAMFLOW_MAGIC) return null;
  const out = {
    version: buf[F.version],
    createdAt: u64At(buf, F.createdAt),
    totalClaimedAmount: u64At(buf, F.amountWithdrawn),
    cancelledAt: u64At(buf, F.canceledAt),
    endTime: u64At(buf, F.endTime),
    sender: pubkeyAt(buf, F.sender),
    recipient: pubkeyAt(buf, F.recipient),
    tokenMint: pubkeyAt(buf, F.mint),
    escrowTokens: pubkeyAt(buf, F.escrowTokens),
    startTime: u64At(buf, F.startTime),
    totalLockedAmount: u64At(buf, F.netAmountDeposited),
    period: u64At(buf, F.period),
    amountPerPeriod: u64At(buf, F.amountPerPeriod),
    cliffTime: u64At(buf, F.cliff),
    cliffAmount: u64At(buf, F.cliffAmount),
    cancelableBySender: buf[F.cancelableBySender] !== 0,
    cancelableByRecipient: buf[F.cancelableByRecipient] !== 0,
    isClosed: buf[F.closed] !== 0,
  };
  if (out.sender === null || out.recipient === null || out.tokenMint === null || out.escrowTokens === null) return null;
  if (out.totalLockedAmount === null || out.endTime === null) return null;
  out.finalUnlockTime = out.endTime;
  out.isCancelled = out.cancelledAt !== 0n;
  out.isCancelable = out.cancelableBySender || out.cancelableByRecipient;
  return out;
}

function jupiterVestedAt(decoded, atTime) {
  if (atTime < decoded.cliffTime) return 0n;
  if (atTime >= decoded.finalUnlockTime) return decoded.totalLockedAmount;
  let vested = decoded.cliffUnlockAmount;
  if (decoded.frequency > 0n) {
    const elapsedPeriods = (atTime - decoded.cliffTime) / decoded.frequency;
    const capped = elapsedPeriods < decoded.numberOfPeriod ? elapsedPeriods : decoded.numberOfPeriod;
    vested += capped * decoded.amountPerPeriod;
  } else {
    vested += decoded.numberOfPeriod * decoded.amountPerPeriod;
  }
  return vested > decoded.totalLockedAmount ? decoded.totalLockedAmount : vested;
}

function streamflowVestedAt(decoded, atTime) {
  if (atTime < decoded.startTime) return 0n;
  if (decoded.cliffTime > 0n && atTime < decoded.cliffTime) return 0n;
  if (atTime >= decoded.endTime) return decoded.totalLockedAmount;
  const effectiveCliff = decoded.cliffTime > decoded.startTime ? decoded.cliffTime : decoded.startTime;
  let vested = decoded.cliffAmount;
  if (decoded.period > 0n && decoded.amountPerPeriod > 0n && atTime >= effectiveCliff) {
    const elapsedPeriods = (atTime - effectiveCliff) / decoded.period;
    vested += elapsedPeriods * decoded.amountPerPeriod;
  }
  return vested > decoded.totalLockedAmount ? decoded.totalLockedAmount : vested;
}

function formatUnlockTimestamp(epochSeconds) {
  const n = typeof epochSeconds === 'bigint' ? Number(epochSeconds) : epochSeconds;
  if (typeof n !== 'number' || !Number.isFinite(n)) return `epoch ${String(epochSeconds)}`;
  const ms = n * 1000;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) {
    return `epoch ${String(epochSeconds)}`;
  }
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? `epoch ${String(epochSeconds)}` : d.toISOString();
}

const LOCKER_DISPLAY_NAMES = {
  'jupiter-lock': 'Jupiter Lock',
  streamflow: 'Streamflow',
};

// Canonical Solana incinerator (43 base58 chars, decodes to 32 bytes;
// live-verified in step 5 — a longer rendering with extra "1"s decodes
// to the wrong length and the RPC rejects it with "WrongSize").
export const INCINERATOR_ADDRESS = '1nc1nerator11111111111111111111111111111111';
export const JUPITER_LOCK_LOCKER_NAME = 'jupiter-lock';

// Venues with a fungible LP mint (prep §1(a)/(c)).
export const FUNGIBLE_LP_VENUES = new Set(['raydium-amm-v4', 'raydium-cpmm', 'pumpswap']);
// Concentrated / position-based venues: no fungible LP token exists.
export const POSITION_LP_VENUES = new Set([
  'orca-whirlpool',
  'raydium-clmm',
  'meteora-dlmm',
  'meteora-damm-v2',
]);

const DAY_SECONDS = 86400n;
const SIX_MONTHS_SECONDS = 180n * DAY_SECONDS;
const THIRTY_DAYS_SECONDS = 30n * DAY_SECONDS;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function toBig(value, label) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) return BigInt(value);
  throw new TypeError(`lp: ${label} must be a non-negative integer (bigint, safe number, or decimal string)`);
}

// Basis points of supply, floored, as BigInt. Null when supply is 0.
export function basisPointsOf(amountRaw, supplyRaw) {
  const amount = toBig(amountRaw, 'amount');
  const supply = toBig(supplyRaw, 'supply');
  if (supply === 0n) return null;
  return (amount * 10000n) / supply;
}

// "12.34" style percent string from basis points; null stays null.
export function percentString(basisPoints) {
  if (basisPoints === null || basisPoints === undefined) return null;
  const bp = toBig(basisPoints, 'basisPoints');
  return `${bp / 100n}.${String(bp % 100n).padStart(2, '0')}`;
}

// The §1(a) wording rule, verbatim shape. This is the ONLY sentence the
// report uses for the incinerator bucket.
export function incineratorWording(percent) {
  return `${percent}% of outstanding LP supply is held by the incinerator address (the ecosystem's burn convention)`;
}

// SPL token account layout (classic 165-byte; Token-2022 accounts keep
// the same base fields): mint @0, owner @32, amount u64 @64.
export function decodeSplTokenAccount(accountDataBase64) {
  if (typeof accountDataBase64 !== 'string') return null;
  const buf = Buffer.from(accountDataBase64, 'base64');
  if (buf.length < 165) return null;
  const mint = base58Encode(buf.subarray(0, 32));
  const owner = base58Encode(buf.subarray(32, 64));
  const amount = buf.readBigUInt64LE(64);
  return { mint, owner, amount };
}

function ownerIsOnCurve(owner) {
  try {
    return isOnCurve(base58Decode(owner));
  } catch {
    return false;
  }
}

function contextSlot(result) {
  const slot = result?.context?.slot;
  return typeof slot === 'number' && Number.isSafeInteger(slot) ? slot : null;
}

// ---------------------------------------------------------------------------
// Applicability
// ---------------------------------------------------------------------------

export function lpApplicability(venue) {
  if (FUNGIBLE_LP_VENUES.has(venue)) return { applicable: true, reason: null };
  if (POSITION_LP_VENUES.has(venue)) {
    return { applicable: false, reason: 'not applicable (position-based liquidity)' };
  }
  if (venue === 'meteora-dbc') {
    return { applicable: false, reason: 'not applicable (bonding curve; no fungible LP token before migration)' };
  }
  return { applicable: false, reason: `not applicable (unknown venue: ${String(venue)})` };
}

function notApplicableResult(venue, pool, lpMint) {
  const { reason } = lpApplicability(venue);
  return {
    kind: 'lp-evidence',
    version: 1,
    applicable: false,
    reason,
    venue: venue ?? null,
    pool: pool ?? null,
    lpMint: lpMint ?? null,
    buckets: null,
    signalCandidates: [],
    facts: [
      {
        key: 'lp-not-applicable',
        class: 3,
        text: `LP burn/lock analysis is ${reason}; no LP percentage is reported for this venue.`,
      },
    ],
    withdrawalControl: null,
    slots: { calls: [], span: null, slotSpan: null },
  };
}

// ---------------------------------------------------------------------------
// Pure classification core (offline-testable)
// ---------------------------------------------------------------------------

/**
 * Classify observed LP token accounts + Jupiter Lock escrow candidates
 * into the §1(a) buckets.
 *
 * input: {
 *   venue, pool, lpMint, vaults?, poolOrigin?,
 *   supplyRaw, decimals?,
 *   accounts: [{ address, owner, amountRaw }],   // deduped union of the
 *     largest-accounts list, the incinerator's accounts and escrow vault
 *     accounts; amounts are raw base units.
 *   escrows: [{ address, owner, dataBase64 }],   // Jupiter Lock program
 *     accounts whose state claims this LP mint (memcmp candidates);
 *     every one is re-validated here (owner, discriminator, mint).
 *   nowSeconds, slots?, coverage?
 * }
 */
export function classifyLpEvidence(input) {
  if (!input || typeof input !== 'object') throw new TypeError('lp: input object required');
  const { venue, pool = null, lpMint } = input;
  if (!FUNGIBLE_LP_VENUES.has(venue)) return notApplicableResult(venue, pool, lpMint ?? null);
  if (typeof lpMint !== 'string' || !lpMint) throw new TypeError('lp: lpMint required for a fungible-LP venue');

  const supply = toBig(input.supplyRaw, 'supplyRaw');
  const decimals = input.decimals ?? null;
  const now = toBig(input.nowSeconds ?? Math.floor(Date.now() / 1000), 'nowSeconds');
  const poolOrigin = input.poolOrigin ?? 'unknown';

  // Dedupe accounts by address (first occurrence wins; the fetch layer
  // orders sources largest-accounts first). This is the double-counting
  // guard: one token account can appear in the largest list AND the
  // incinerator list AND as an escrow vault, but it is counted once.
  const byAddress = new Map();
  const duplicateAccounts = [];
  for (const acct of input.accounts ?? []) {
    if (!acct || typeof acct.address !== 'string') continue;
    if (byAddress.has(acct.address)) {
      duplicateAccounts.push(acct.address);
      continue;
    }
    byAddress.set(acct.address, {
      address: acct.address,
      owner: typeof acct.owner === 'string' ? acct.owner : null,
      amount: toBig(acct.amountRaw, `amount of ${acct.address}`),
    });
  }
  const accounts = [...byAddress.values()];

  // Dedupe escrow candidates by escrow account address (L4-D1 repair,
  // pass 2: the seen-set is shared across BOTH locker lists). An escrow
  // account address is a unique on-chain identity: a Solana account has
  // exactly one owner program, so the same address can never be both a
  // Jupiter Lock escrow and a Streamflow contract. First occurrence in
  // processing order wins — the Jupiter list is processed first, then
  // the Streamflow list, exactly the order the loops below already run —
  // and a later candidate with an already-seen address contributes
  // NOTHING further: no lock row, no fact row, no rejected/expired row,
  // no amount in any sum. This mirrors how duplicate token accounts are
  // treated above (first occurrence wins, whatever the later copy
  // claims, and whatever the first copy's validation outcome). Without
  // this guard a caller feeding the same escrow twice — within one list
  // (pass 1) or across both lists (pass 2) — duplicated its locksAll /
  // fact / signal rows and double-counted the long-lock sum while the
  // vault-attribution map deduped the bucket, so
  // riskReduction.combinedPercent could exceed 100%.
  // Candidates without a string address are kept in order and do not
  // claim an address; the loops below skip them exactly as before.
  const seenEscrowAddresses = new Set();
  const dedupeEscrowCandidates = (list) => {
    const out = [];
    for (const cand of list ?? []) {
      if (!cand || typeof cand.address !== 'string') { out.push(cand); continue; }
      if (seenEscrowAddresses.has(cand.address)) continue;
      seenEscrowAddresses.add(cand.address);
      out.push(cand);
    }
    return out;
  };

  // --- Jupiter Lock escrow validation -------------------------------------
  // A holder counts as locked ONLY via a decoded, matching escrow.
  const locks = [];
  const expiredLocks = [];
  const rejectedEscrows = [];
  const escrowVaultLocked = new Map(); // token account address -> locked amount (active escrows)
  const escrowVaultAccounts = new Set(); // token accounts owned by any validated escrow
  const horizon = now + SIX_MONTHS_SECONDS;

  const evaluateActiveLock = ({
    base, decoded, vaultAccts, vestedFn,
  }) => {
    const rawRemaining = decoded.totalLockedAmount - decoded.totalClaimedAmount;
    const remaining = rawRemaining > 0n ? rawRemaining : 0n;
    const freeVaultBalance = vaultAccts.reduce((s, a) => {
      const used = escrowVaultLocked.get(a.address) ?? 0n;
      return s + (a.amount > used ? a.amount - used : 0n);
    }, 0n);
    const vaultBalance = vaultAccts.reduce((s, a) => s + a.amount, 0n);
    const enrichedBase = {
      ...base,
      vaultAccounts: vaultAccts.map((a) => a.address),
      vaultBalanceRaw: vaultBalance.toString(),
      stateTotalLockedRaw: decoded.totalLockedAmount.toString(),
      stateClaimedRaw: decoded.totalClaimedAmount.toString(),
      stateRemainingRaw: remaining.toString(),
      cliffTime: Number(decoded.cliffTime),
      finalUnlockTime: Number(decoded.finalUnlockTime),
    };

    if (decoded.isCancelled) {
      locks.push({ ...enrichedBase, status: 'cancelled', lockedRaw: '0', longLockedRaw: '0' });
      return;
    }
    if (decoded.isClosed || remaining <= 0n) {
      locks.push({
        ...enrichedBase,
        status: decoded.isClosed && remaining > 0n ? 'closed' : 'fully-claimed',
        lockedRaw: '0',
        longLockedRaw: '0',
      });
      return;
    }
    if (decoded.finalUnlockTime <= now) {
      expiredLocks.push({ ...enrichedBase, status: 'expired', lockedRaw: '0', longLockedRaw: '0' });
      return;
    }
    if (enrichedBase.isCancelable) {
      locks.push({ ...enrichedBase, status: 'cancelable', lockedRaw: '0', longLockedRaw: '0' });
      return;
    }

    const unvestedBySchedule = decoded.totalLockedAmount - vestedFn(decoded, now);
    const stillUnvested = unvestedBySchedule > 0n
      ? (unvestedBySchedule < remaining ? unvestedBySchedule : remaining)
      : 0n;
    if (stillUnvested <= 0n) {
      locks.push({ ...enrichedBase, status: 'vested-unclaimed', lockedRaw: '0', longLockedRaw: '0' });
      return;
    }

    let locked = stillUnvested;
    let shortfall = false;
    if (locked > freeVaultBalance) {
      locked = freeVaultBalance;
      shortfall = true;
    }

    const unvestedBeyond6m = decoded.finalUnlockTime > horizon
      ? decoded.totalLockedAmount - vestedFn(decoded, horizon)
      : 0n;
    const boundedBeyond6m = unvestedBeyond6m > 0n
      ? (unvestedBeyond6m < locked ? unvestedBeyond6m : locked)
      : 0n;

    locks.push({
      ...enrichedBase,
      status: 'active',
      lockedRaw: locked.toString(),
      longLockedRaw: boundedBeyond6m.toString(),
      balanceShortfall: shortfall,
      unlocksInSeconds: Number(decoded.finalUnlockTime - now),
    });

    // Accumulate locked amounts across contracts sharing a vault, capped at remaining capacity.
    let left = locked;
    const sortedVaults = [...vaultAccts].sort((x, y) => (y.amount > x.amount ? 1 : y.amount < x.amount ? -1 : 0));
    for (const a of sortedVaults) {
      if (left <= 0n) break;
      const already = escrowVaultLocked.get(a.address) ?? 0n;
      const free = a.amount > already ? a.amount - already : 0n;
      if (free <= 0n) continue;
      const take = free < left ? free : left;
      escrowVaultLocked.set(a.address, already + take);
      left -= take;
    }
  };

  for (const cand of dedupeEscrowCandidates(input.escrows)) {
    const reject = (reason) => rejectedEscrows.push({ escrow: cand?.address ?? null, reason });
    if (!cand || typeof cand.address !== 'string') continue;
    if (cand.owner !== JUPITER_LOCK_PROGRAM_ID) { reject('account-not-owned-by-jupiter-lock-program'); continue; }
    const decoded = decodeJupiterVestingEscrow(cand.dataBase64);
    if (!decoded) { reject('escrow-decode-failed (size or discriminator mismatch)'); continue; }
    if (decoded.tokenMint !== lpMint) { reject('escrow-names-a-different-mint'); continue; }

    const vaultAccts = accounts.filter((a) => a.owner === cand.address && a.owner !== INCINERATOR_ADDRESS);
    for (const a of vaultAccts) escrowVaultAccounts.add(a.address);

    evaluateActiveLock({
      base: {
        locker: JUPITER_LOCK_LOCKER_NAME,
        lockerProgram: JUPITER_LOCK_PROGRAM_ID,
        escrow: cand.address,
        recipient: decoded.recipient,
        creator: decoded.creator,
        cancelMode: decoded.cancelMode,
        cancelableByCreator: decoded.cancelMode === 2 || decoded.cancelMode === 3,
        cancelableByRecipient: decoded.cancelMode === 1 || decoded.cancelMode === 3,
        isCancelable: decoded.cancelMode !== 0,
      },
      decoded,
      vaultAccts,
      vestedFn: jupiterVestedAt,
    });
  }

  for (const cand of dedupeEscrowCandidates(input.streamflowEscrows)) {
    const reject = (reason) => rejectedEscrows.push({ escrow: cand?.address ?? null, reason });
    if (!cand || typeof cand.address !== 'string') continue;
    if (cand.owner !== STREAMFLOW_PROGRAM_ID) { reject('account-not-owned-by-streamflow-program'); continue; }
    const decoded = decodeStreamflowContract(cand.dataBase64);
    if (!decoded) { reject('streamflow-decode-failed (size or magic mismatch)'); continue; }
    if (decoded.tokenMint !== lpMint) { reject('streamflow-contract-names-a-different-mint'); continue; }

    const matchedVaultAccts = accounts.filter((a) => a.address === decoded.escrowTokens);
    const nonIncineratorVaults = matchedVaultAccts.filter((a) => a.owner !== INCINERATOR_ADDRESS);
    // Keep incinerator-held and locked buckets strictly disjoint (#23b).
    if (matchedVaultAccts.length > 0 && nonIncineratorVaults.length === 0) {
      const rem = decoded.totalLockedAmount - decoded.totalClaimedAmount;
      locks.push({
        locker: STREAMFLOW_LOCKER_NAME,
        lockerProgram: STREAMFLOW_PROGRAM_ID,
        escrow: cand.address,
        recipient: decoded.recipient,
        creator: decoded.sender,
        cancelableBySender: decoded.cancelableBySender,
        cancelableByRecipient: decoded.cancelableByRecipient,
        isCancelable: decoded.isCancelable,
        vaultAccounts: [],
        vaultBalanceRaw: '0',
        stateTotalLockedRaw: decoded.totalLockedAmount.toString(),
        stateClaimedRaw: decoded.totalClaimedAmount.toString(),
        stateRemainingRaw: (rem > 0n ? rem : 0n).toString(),
        cliffTime: Number(decoded.cliffTime),
        finalUnlockTime: Number(decoded.finalUnlockTime),
        status: 'vault-owned-by-incinerator',
        lockedRaw: '0',
        longLockedRaw: '0',
      });
      continue;
    }
    for (const a of nonIncineratorVaults) escrowVaultAccounts.add(a.address);

    evaluateActiveLock({
      base: {
        locker: STREAMFLOW_LOCKER_NAME,
        lockerProgram: STREAMFLOW_PROGRAM_ID,
        escrow: cand.address,
        recipient: decoded.recipient,
        creator: decoded.sender,
        cancelableBySender: decoded.cancelableBySender,
        cancelableByRecipient: decoded.cancelableByRecipient,
        isCancelable: decoded.isCancelable,
      },
      decoded,
      vaultAccts: nonIncineratorVaults,
      vestedFn: streamflowVestedAt,
    });
  }

  // --- Bucket assignment (disjoint by construction) -----------------------
  let incineratorRaw = 0n;
  let lockedRaw = 0n;
  let plainRaw = 0n;
  let unclassifiedRaw = 0n;
  const incineratorAccounts = [];
  const plainHolders = [];
  const unclassifiedAccounts = [];

  for (const acct of accounts) {
    if (acct.owner === INCINERATOR_ADDRESS) {
      incineratorRaw += acct.amount;
      incineratorAccounts.push({ account: acct.address, raw: acct.amount.toString() });
      continue;
    }
    const lockedHere = escrowVaultLocked.get(acct.address) ?? 0n;
    if (lockedHere > 0n) {
      lockedRaw += lockedHere;
      const excess = acct.amount - lockedHere;
      if (excess > 0n) {
        // Partly-restricted escrow balance: only the escrow-state
        // amount is locked; the excess is NOT attributed to any bucket
        // the evidence supports, so it lands in unclassified.
        unclassifiedRaw += excess;
        unclassifiedAccounts.push({
          account: acct.address, owner: acct.owner, raw: excess.toString(),
          reason: 'escrow-vault-balance-above-escrow-state-locked-amount',
        });
      }
      continue;
    }
    if (escrowVaultAccounts.has(acct.address)) {
      // Vault of a cancelled / fully-claimed / expired escrow: not
      // locked, and its owner is a program PDA, not a plain wallet.
      unclassifiedRaw += acct.amount;
      unclassifiedAccounts.push({
        account: acct.address, owner: acct.owner, raw: acct.amount.toString(),
        reason: 'escrow-vault-without-an-active-lock',
      });
      continue;
    }
    if (acct.owner && ownerIsOnCurve(acct.owner)) {
      plainRaw += acct.amount;
      plainHolders.push({ owner: acct.owner, account: acct.address, raw: acct.amount.toString() });
      continue;
    }
    // Off-curve owner with no decoded matching escrow (unknown venue,
    // unknown locker, program PDA): proves nothing — unclassified.
    unclassifiedRaw += acct.amount;
    unclassifiedAccounts.push({
      account: acct.address, owner: acct.owner, raw: acct.amount.toString(),
      reason: 'owner-is-an-off-curve-address-without-a-decoded-matching-escrow',
    });
  }

  // Supply never observed (holders beyond the largest-accounts list,
  // or accounts closed between calls) is unclassified by design.
  const observedRaw = accounts.reduce((s, a) => s + a.amount, 0n);
  let unobservedRaw = supply - observedRaw;
  let observedExceedsSupply = false;
  if (unobservedRaw < 0n) { observedExceedsSupply = true; unobservedRaw = 0n; }
  unclassifiedRaw += unobservedRaw;

  const bucket = (raw, extra = {}) => {
    const bp = basisPointsOf(raw, supply);
    return { raw: raw.toString(), basisPoints: bp === null ? null : Number(bp), percent: percentString(bp), ...extra };
  };

  plainHolders.sort((a, b) => (BigInt(b.raw) > BigInt(a.raw) ? 1 : BigInt(b.raw) < BigInt(a.raw) ? -1 : 0));
  const plainHoldersOut = plainHolders.map((h) => {
    const bp = basisPointsOf(BigInt(h.raw), supply);
    return { ...h, basisPoints: bp === null ? null : Number(bp), percent: percentString(bp) };
  });

  const buckets = {
    incineratorHeld: bucket(incineratorRaw, {
      accounts: incineratorAccounts,
      wording: incineratorWording(percentString(basisPointsOf(incineratorRaw, supply)) ?? 'unknown'),
    }),
    locked: bucket(lockedRaw, {
      locker: (() => {
        const names = [...new Set(locks.filter((l) => l.status === 'active').map((l) => l.locker))];
        return names.length === 1 ? names[0] : names.length === 0 ? JUPITER_LOCK_LOCKER_NAME : 'multiple-lockers';
      })(),
      locks: locks.filter((l) => l.status === 'active'),
    }),
    plainWallets: bucket(plainRaw, { holders: plainHoldersOut }),
    unclassified: bucket(unclassifiedRaw, {
      accounts: unclassifiedAccounts,
      unobservedRaw: unobservedRaw.toString(),
      alwaysShown: true,
    }),
  };

  const sumRaw = incineratorRaw + lockedRaw + plainRaw + unclassifiedRaw;
  const sumCheck = {
    bucketsRawSum: sumRaw.toString(),
    supplyRaw: supply.toString(),
    equalsSupply: sumRaw === supply && !observedExceedsSupply,
    observedExceedsSupply,
  };

  // --- Class-2 signal candidates + Class-3 facts (§10.2 / §1(a)) ---------
  const facts = [];
  const signalCandidates = [];

  facts.push({
    key: 'lp-incinerator-held',
    class: 3,
    text: buckets.incineratorHeld.wording,
    percent: buckets.incineratorHeld.percent,
  });

  // Pool origin is a first-class fact/signal input (§10.2).
  facts.push({
    key: 'pool-origin',
    class: 3,
    value: poolOrigin,
    text:
      poolOrigin === 'bonding-curve-graduation'
        ? 'Pool origin: bonding-curve graduation (the pool was created by a bonding-curve migration).'
        : poolOrigin === 'direct-pool-creation'
          ? 'Pool origin: direct pool creation (the pool did not arrive via a bonding-curve graduation).'
          : 'Pool origin: unknown (not determined by the caller).',
  });
  if (poolOrigin === 'direct-pool-creation') {
    signalCandidates.push({
      key: 'pool-origin-direct-creation',
      class: 2,
      indicativeWeight: null,
      weightNote:
        '§10.2 makes pool origin a first-class Class-2 signal input but assigns it no numeric/level weight in §1(a); recorded as a signal candidate with the weight left unset rather than invented.',
      evidence: { poolOrigin },
    });
  }

  // Venue facts (§1(a)): reportable once the venue/origin is detected.
  if (venue === 'pumpswap' && poolOrigin === 'bonding-curve-graduation') {
    facts.push({
      key: 'pumpswap-graduation-lp-burn',
      class: 3,
      text: 'Venue fact: graduated pump.fun tokens have their PumpSwap LP burned by the protocol at migration (pump.fun official docs). The incinerator bucket above is the on-chain evidence for this pool.',
    });
  }
  if (venue === 'raydium-cpmm' && incineratorRaw > 0n) {
    facts.push({
      key: 'raydium-cpmm-burn-and-earn',
      class: 3,
      text: 'Venue fact: Raydium CPMM has a native Burn & Earn path for LP tokens. Incinerator-held LP is present for this pool, which is consistent with Burn & Earn or a manual incinerator transfer; the on-chain evidence does not distinguish the two paths.',
    });
  }

  for (const lock of locks) {
    if (lock.status === 'active') {
      facts.push({
        key: 'lp-lock-active',
        class: 3,
        text: `${LOCKER_DISPLAY_NAMES[lock.locker] ?? lock.locker} escrow ${lock.escrow} locks ${lock.lockedRaw} LP base units until ${formatUnlockTimestamp(lock.finalUnlockTime)} (amount from the escrow's own state).`,
        escrow: lock.escrow,
        finalUnlockTime: lock.finalUnlockTime,
      });
    } else if (lock.status === 'cancelable') {
      facts.push({
        key: 'lp-lock-cancelable',
        class: 3,
        text: `${LOCKER_DISPLAY_NAMES[lock.locker] ?? lock.locker} escrow ${lock.escrow} is cancelable before unlock and is excluded from the irreducible locked and risk-reduction totals.`,
        escrow: lock.escrow,
        finalUnlockTime: lock.finalUnlockTime,
      });
    }
  }
  for (const lock of expiredLocks) {
    facts.push({
      key: 'lp-lock-expired',
      class: 3,
      text: `${LOCKER_DISPLAY_NAMES[lock.locker] ?? lock.locker} escrow ${lock.escrow} reached its final unlock at ${formatUnlockTimestamp(lock.finalUnlockTime)} and is expired; its remaining LP is NOT counted as locked.`,
      escrow: lock.escrow,
      finalUnlockTime: lock.finalUnlockTime,
    });
  }

  // §1(a) indicative weighting, recorded as DATA (the frozen core
  // cannot consume it — see the owner-decision finding in the step
  // record). Majority of LP in a single plain wallet (aggregated across
  // all plain token accounts owned by that wallet) -> high.
  const plainByOwner = new Map();
  for (const h of plainHoldersOut) {
    const prev = plainByOwner.get(h.owner) ?? { owner: h.owner, raw: 0n, accounts: [] };
    prev.raw += BigInt(h.raw);
    prev.accounts.push(h.account);
    plainByOwner.set(h.owner, prev);
  }
  const majorityOwner = [...plainByOwner.values()]
    .filter((o) => supply > 0n && o.raw * 2n > supply)
    .sort((a, b) => (b.raw > a.raw ? 1 : b.raw < a.raw ? -1 : 0))[0] ?? null;
  const majorityPlain = majorityOwner
    ? {
        owner: majorityOwner.owner,
        account: majorityOwner.accounts[0],
        accounts: majorityOwner.accounts,
        raw: majorityOwner.raw.toString(),
        percent: percentString(basisPointsOf(majorityOwner.raw, supply)),
      }
    : null;
  if (majorityPlain) {
    signalCandidates.push({
      key: 'lp-majority-single-plain-wallet',
      class: 2,
      indicativeWeight: 'high',
      weightSource: 'PREP §1(a) indicative weighting: "majority of LP in a single plain wallet → high"',
      evidence: {
        owner: majorityPlain.owner,
        account: majorityPlain.account,
        accounts: majorityPlain.accounts,
        raw: majorityPlain.raw,
        percent: majorityPlain.percent,
      },
    });
  }

  // Lock expiring within 30 days → medium.
  for (const lock of locks) {
    if (lock.status !== 'active') continue;
    const until = BigInt(lock.finalUnlockTime) - now;
    if (until >= 0n && until <= THIRTY_DAYS_SECONDS) {
      signalCandidates.push({
        key: 'lp-lock-expiring-within-30-days',
        class: 2,
        indicativeWeight: 'medium',
        weightSource: 'PREP §1(a) indicative weighting: "lock expiring within 30 days → medium"',
        evidence: { escrow: lock.escrow, finalUnlockTime: lock.finalUnlockTime, unlocksInSeconds: lock.unlocksInSeconds },
      });
    }
  }

  // Majority incinerator-held or locked beyond 6 months → risk
  // reduction expressed as the ABSENCE of LP flags plus a positive
  // fact row (additive-only scoring stays intact).
  const longLockedRaw = locks
    .filter((l) => l.status === 'active')
    .reduce((s, l) => s + BigInt(l.longLockedRaw ?? '0'), 0n);
  const burnedOrLongLockedRaw = incineratorRaw + longLockedRaw;
  let riskReduction = null;
  if (supply > 0n && burnedOrLongLockedRaw * 2n > supply) {
    riskReduction = {
      applies: true,
      expression: 'absence-of-lp-flags-plus-positive-fact',
      incineratorRaw: incineratorRaw.toString(),
      longLockedRaw: longLockedRaw.toString(),
      combinedPercent: percentString(basisPointsOf(burnedOrLongLockedRaw, supply)),
    };
    facts.push({
      key: 'lp-majority-burned-or-long-locked',
      class: 3,
      positive: true,
      text: `Positive fact: ${riskReduction.combinedPercent}% of outstanding LP supply is incinerator-held or locked beyond 6 months, so no LP-control flag is raised for this pool.`,
    });
  }

  // --- §A.1: withdrawal control is its own finding line -------------------
  let withdrawalControl;
  if (majorityPlain) {
    withdrawalControl = {
      finding: 'lp-withdrawal-control',
      separateFindingLine: true,
      mergedWithPoolHeldSupplyOrDepth: false,
      assessment: 'single-plain-wallet-controls-majority',
      controller: majorityPlain.owner,
      text: `Withdrawal control: a single plain wallet (${majorityPlain.owner}) holds ${majorityPlain.percent}% of outstanding LP supply and can withdraw the majority of this pool's liquidity at will. This finding is reported separately from pool-held supply and depth (§A.1).`,
    };
  } else if (riskReduction) {
    withdrawalControl = {
      finding: 'lp-withdrawal-control',
      separateFindingLine: true,
      mergedWithPoolHeldSupplyOrDepth: false,
      assessment: 'majority-not-withdrawable-by-any-single-party',
      controller: null,
      text: 'Withdrawal control: the majority of outstanding LP supply is incinerator-held (irrecoverable) or locked beyond 6 months, so no single party can withdraw the majority of this pool\'s liquidity. This finding is reported separately from pool-held supply and depth (§A.1).',
    };
  } else {
    const plainPct = buckets.plainWallets.percent ?? 'unknown';
    const unclassPct = buckets.unclassified.percent ?? 'unknown';
    const lockedPct = buckets.locked.percent ?? '0.00';
    const burnedPct = buckets.incineratorHeld.percent ?? '0.00';
    const unclassNum = Number(unclassPct);
    const hasUnclassified = Number.isFinite(unclassNum) && unclassNum > 0;
    withdrawalControl = {
      finding: 'lp-withdrawal-control',
      separateFindingLine: true,
      mergedWithPoolHeldSupplyOrDepth: false,
      assessment: 'distributed-or-unclassified',
      controller: null,
      text: hasUnclassified
        ? `Withdrawal control: no single known wallet holds a majority of outstanding LP supply (${plainPct}% held across known plain wallets, ${burnedPct}% incinerator-held, ${lockedPct}% locked); the remaining ${unclassPct}% is unclassified (unknown withdrawal control — not verified as distributed). This finding is reported separately from pool-held supply and depth (§A.1).`
        : `Withdrawal control: 0.00% unclassified; no single plain wallet holds a majority of outstanding LP supply (${plainPct}% distributed across known plain wallets, ${burnedPct}% incinerator-held, ${lockedPct}% locked). This finding is reported separately from pool-held supply and depth (§A.1).`,
    };
  }
  facts.push({ key: 'lp-withdrawal-control', class: 3, text: withdrawalControl.text });

  const slots = input.slots ?? { calls: [], span: null, slotSpan: null };

  return {
    kind: 'lp-evidence',
    version: 1,
    applicable: true,
    venue,
    pool,
    lpMint,
    vaults: input.vaults ?? [],
    poolOrigin: { value: poolOrigin, class: 2, role: 'first-class signal input (§10.2)' },
    supply: { raw: supply.toString(), decimals },
    buckets,
    locksAll: locks,
    expiredLocks,
    rejectedEscrows,
    duplicateAccountsIgnored: duplicateAccounts,
    withdrawalControl,
    signalCandidates,
    facts,
    riskReduction,
    coverage: input.coverage ?? null,
    sumCheck,
    slots,
    nowSeconds: Number(now),
  };
}

// ---------------------------------------------------------------------------
// Live fetch layer (transport-injected)
// ---------------------------------------------------------------------------

/**
 * Fetch all evidence for one pool's LP mint through `transport` and
 * classify it. `pool` is the pool account address; `vaults` are the
 * pool's base/quote vault token accounts (recorded in the output; the
 * LP evidence itself is read from the LP mint's own accounts).
 *
 * Calls (paced sequentially, Helius free tier):
 *   getTokenSupply, getTokenLargestAccounts, getMultipleAccounts
 *   (owners of the largest accounts), getTokenAccountsByOwner
 *   (incinerator), getProgramAccounts (Jupiter Lock escrows naming
 *   this mint, memcmp on tokenMint @40), getTokenAccountsByOwner
 *   per escrow (its vault token accounts).
 */
export async function fetchLpEvidence(transport, options) {
  if (!transport || typeof transport.call !== 'function') {
    throw new TypeError('lp: a transport with call(method, params) is required');
  }
  const {
    venue,
    pool = null,
    lpMint,
    vaults = [],
    poolOrigin = 'unknown',
    nowSeconds = Math.floor(Date.now() / 1000),
  } = options ?? {};
  const applicability = lpApplicability(venue);
  if (!applicability.applicable) return notApplicableResult(venue, pool, lpMint ?? null);
  if (typeof lpMint !== 'string' || !lpMint) throw new TypeError('lp: lpMint required');

  const slotCalls = [];
  const record = (method, result) => slotCalls.push({ method, slot: contextSlot(result) });
  const coverage = {
    tokenSupply: false,
    largestAccounts: false,
    largestAccountOwners: false,
    incineratorAccounts: false,
    jupiterLockEscrows: false,
    escrowVaultAccounts: false,
    streamflowEscrows: false,
    streamflowVaultAccounts: false,
    errors: [],
  };
  const settle = async (method, params, key) => {
    try {
      const result = await transport.call(method, params);
      record(method, result);
      coverage[key] = true;
      return result;
    } catch (err) {
      record(method, null);
      coverage.errors.push({ method, error: String(err?.message ?? err) });
      return null;
    }
  };

  // Supply is load-bearing: without it no percentage exists. Hard fail.
  const supplyResult = await transport.call('getTokenSupply', [lpMint]);
  record('getTokenSupply', supplyResult);
  coverage.tokenSupply = true;
  const supplyRaw = supplyResult?.value?.amount;
  const decimals = supplyResult?.value?.decimals ?? null;
  if (typeof supplyRaw !== 'string') throw new Error('lp: getTokenSupply returned no amount');

  const accounts = [];
  const seen = new Set();
  const addAccount = (address, owner, amountRaw) => {
    if (typeof address !== 'string' || seen.has(address)) return;
    seen.add(address);
    accounts.push({ address, owner: owner ?? null, amountRaw: String(amountRaw) });
  };

  // Largest accounts first (authoritative amounts), then owners.
  const largestResult = await settle('getTokenLargestAccounts', [lpMint], 'largestAccounts');
  const largest = Array.isArray(largestResult?.value) ? largestResult.value : [];
  if (largest.length > 0) {
    const infosResult = await settle(
      'getMultipleAccounts',
      [largest.map((a) => a.address), { encoding: 'base64' }],
      'largestAccountOwners',
    );
    const infos = Array.isArray(infosResult?.value) ? infosResult.value : [];
    largest.forEach((entry, i) => {
      const info = infos[i];
      const data = Array.isArray(info?.data) ? info.data[0] : null;
      const decoded = data ? decodeSplTokenAccount(data) : null;
      addAccount(entry.address, decoded?.owner ?? null, entry.amount);
    });
  }

  // Incinerator accounts (cross-check source: the same accounts also
  // appear in the largest list when they are large; dedupe by address
  // in classifyLpEvidence keeps them counted exactly once).
  const incResult = await settle(
    'getTokenAccountsByOwner',
    [INCINERATOR_ADDRESS, { mint: lpMint }, { encoding: 'jsonParsed' }],
    'incineratorAccounts',
  );
  for (const entry of incResult?.value ?? []) {
    const info = entry?.account?.data?.parsed?.info;
    if (info?.tokenAmount?.amount !== undefined) {
      addAccount(entry.pubkey, info.owner ?? INCINERATOR_ADDRESS, info.tokenAmount.amount);
    }
  }

  // Jupiter Lock escrows naming this LP mint: memcmp on the escrow
  // state's tokenMint field (absolute offset 40, discriminator
  // included), size pinned to the validated 296-byte layout.
  const escrowResult = await settle(
    'getProgramAccounts',
    [
      JUPITER_LOCK_PROGRAM_ID,
      {
        encoding: 'base64',
        filters: [{ dataSize: JUPITER_ESCROW_ACCOUNT_SIZE }, { memcmp: { offset: 40, bytes: lpMint } }],
      },
    ],
    'jupiterLockEscrows',
  );
  const escrows = [];
  for (const entry of escrowResult ?? []) {
    const data = Array.isArray(entry?.account?.data) ? entry.account.data[0] : null;
    if (!data) continue;
    escrows.push({ address: entry.pubkey, owner: entry.account.owner, dataBase64: data });
    // The escrow's vault token account(s): owned by the escrow PDA.
    const vaultResult = await settle(
      'getTokenAccountsByOwner',
      [entry.pubkey, { mint: lpMint }, { encoding: 'jsonParsed' }],
      'escrowVaultAccounts',
    );
    for (const v of vaultResult?.value ?? []) {
      const info = v?.account?.data?.parsed?.info;
      if (info?.tokenAmount?.amount !== undefined) {
        addAccount(v.pubkey, info.owner ?? entry.pubkey, info.tokenAmount.amount);
      }
    }
  }

  // Streamflow contracts naming this LP mint: memcmp on the Contract
  // state's mint field (absolute offset 177), size pinned to the
  // validated 1104-byte layout. The vault is the escrow token account
  // named in the contract state itself; it is fetched only for
  // candidates that decode and name this mint, and its balance is
  // accepted only when the account's own mint field matches.
  const sfResult = await settle(
    'getProgramAccounts',
    [
      STREAMFLOW_PROGRAM_ID,
      {
        encoding: 'base64',
        filters: [{ dataSize: STREAMFLOW_CONTRACT_ACCOUNT_SIZE }, { memcmp: { offset: STREAMFLOW_FIELDS.mint, bytes: lpMint } }],
      },
    ],
    'streamflowEscrows',
  );
  const streamflowEscrows = [];
  for (const entry of sfResult ?? []) {
    const data = Array.isArray(entry?.account?.data) ? entry.account.data[0] : null;
    if (!data) continue;
    streamflowEscrows.push({ address: entry.pubkey, owner: entry.account.owner, dataBase64: data });
    const decoded = decodeStreamflowContract(data);
    if (!decoded || decoded.tokenMint !== lpMint) continue;
    const vaultInfo = await settle(
      'getMultipleAccounts',
      [[decoded.escrowTokens], { encoding: 'base64' }],
      'streamflowVaultAccounts',
    );
    const info = Array.isArray(vaultInfo?.value) ? vaultInfo.value[0] : null;
    const vdata = Array.isArray(info?.data) ? info.data[0] : null;
    const vdecoded = vdata ? decodeSplTokenAccount(vdata) : null;
    if (vdecoded && vdecoded.mint === lpMint) {
      addAccount(decoded.escrowTokens, vdecoded.owner, vdecoded.amount);
    }
  }

  const slotsWithValues = slotCalls.map((c) => c.slot).filter((s) => s !== null);
  const span = slotsWithValues.length
    ? [Math.min(...slotsWithValues), Math.max(...slotsWithValues)]
    : null;
  const slots = {
    calls: slotCalls,
    span,
    slotSpan: span ? span[1] - span[0] : null,
  };

  return classifyLpEvidence({
    venue,
    pool,
    lpMint,
    vaults,
    poolOrigin,
    supplyRaw,
    decimals,
    accounts,
    escrows,
    streamflowEscrows,
    nowSeconds,
    slots,
    coverage,
  });
}
