// deep.js — LaunchGuard Pro Step 7: deep signals (PREP §9 U3/U4/U6,
// §10.2 Class 2, §10.7 override).
//
// One shared budget/pagination engine rides under three signals:
//   U3 shared-funding report   — facts about earliest observed funders
//   U4 creator facts           — pump.fun observed launches + generic
//                                mint creation facts
//   U6 first-slot concentration — pump.fun only, earliest curve txs
//
// Discipline (house rules, §9 wording binds):
//   - Every walk is hard-budgeted; truncation is reported into
//     coverage, never silent. Budget exhaustion is the typed
//     DeepBudgetError (kind "budget_exhausted", the gate contract
//     taxonomy's kind for deep walks).
//   - Classification comes ONLY from structured parsed data
//     (instruction program/programId fields, parsed instruction
//     types, pre/post token balances). Log text is never scanned.
//   - Unknown never punishes and never reassures: every signal has an
//     explicit not-available / partial state.
//   - Headline strings lead with the result; coverage and caveats
//     live in coverage/evidence fields (owner presentation directive).

import { createHash } from "node:crypto";
import { base58Decode } from "../memo.js";
import { PUMP_PROGRAM_ID, VENUES, deriveBondingCurveAddress, decodePumpBondingCurve } from "../chain/layouts.js";
import { fetchGateFacts } from "../chain/batchfetch.js";
import { scoreMint } from "../risk.js";
import { assessPool } from "../venues/venues.js";

export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/** §9 U3 verbatim wording — binds every U3 string this module emits. */
export const SHARED_FUNDING_WORDING =
  "shared funding is evidence of a relationship, not proof of coordination";

/** Typed budget error, mapped onto the contract taxonomy kind. */
export class DeepBudgetError extends Error {
  constructor(message) {
    super(message);
    this.name = "DeepBudgetError";
    this.kind = "budget_exhausted";
  }
}

/** A hard call budget for one walk. `consume` throws DeepBudgetError. */
export function createBudget(limit, label = "walk") {
  if (!Number.isInteger(limit) || limit < 0) throw new TypeError("deep: budget limit must be a non-negative integer");
  return {
    label,
    limit,
    used: 0,
    consume(n = 1) {
      if (this.used + n > this.limit) {
        throw new DeepBudgetError(
          `deep ${label} budget exhausted: ${this.limit} transaction reads allowed, walk needed more`,
        );
      }
      this.used += n;
    },
    get exhausted() {
      return this.used >= this.limit;
    },
    get remaining() {
      return this.limit - this.used;
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Shared engine: signature pagination + transaction walks
// ---------------------------------------------------------------------------

/**
 * Paginate getSignaturesForAddress backwards (newest first, 1000/page)
 * until the address's history is exhausted or `maxPages` is hit.
 * Returns signatures in newest-first order plus coverage. Signature
 * page reads are paced (Helius free-plan GPA/RPS limits).
 */
export async function paginateSignatures(transport, address, { maxPages = 10, pageSize = 1000, paceMs = 120 } = {}) {
  const signatures = [];
  let before = null;
  let pages = 0;
  let truncated = false;
  for (let page = 0; page < maxPages; page++) {
    if (page > 0 && paceMs > 0) await sleep(paceMs);
    const params = [address, { limit: pageSize, ...(before ? { before } : {}) }];
    const batch = await transport.call("getSignaturesForAddress", params);
    pages += 1;
    if (!Array.isArray(batch) || batch.length === 0) break;
    signatures.push(...batch);
    before = batch[batch.length - 1].signature;
    if (batch.length < pageSize) break;
    if (page === maxPages - 1) truncated = true;
  }
  return {
    signatures,
    coverage: { signaturesScanned: signatures.length, signaturePages: pages, signaturesTruncated: truncated },
  };
}

async function getTx(transport, signature) {
  return transport.call("getTransaction", [
    signature,
    { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 },
  ]);
}

/** All instructions of a parsed transaction: top-level + inner (CPI). */
export function allInstructions(tx) {
  const top = tx?.transaction?.message?.instructions ?? [];
  const inner = (tx?.meta?.innerInstructions ?? []).flatMap((g) => g.instructions ?? []);
  return [...top, ...inner];
}

function instructionDataBytes(ix) {
  if (!ix || typeof ix.data !== "string" || !ix.data) return null;
  try {
    return Buffer.from(ix.data, "base64");
  } catch {
    return null;
  }
}

export function anchorDiscriminator(name) {
  return createHash("sha256").update(`global:${name}`).digest().subarray(0, 8).toString("hex");
}

// pump.fun Create discriminators: the Anchor `create` discriminator
// plus the live-observed pump create discriminators (verified on
// mainnet creation transactions: the instruction whose accounts[0] is
// the new mint and whose fee payer is the curve's creator field —
// e929… on a Mayhem-mode launch, 09ab… on a Token-2022 launch; see
// validation/step7-deep-signals.md).
export const PUMP_CREATE_DISCRIMINATORS = new Set([
  anchorDiscriminator("create"),
  "e929e42e25d6e8f4",
  "09ab090fad8634c5",
]);
export const PUMP_BUY_DISCRIMINATORS = new Set([
  anchorDiscriminator("buy"),
  anchorDiscriminator("buy_exact_sol_in"),
  "1e7435e21cba7f11", // live-observed pump buy variant in create+buy txs
]);

/**
 * If `ix` is a pump-program Create instruction, return the created
 * mint (accounts[0]); otherwise null. Structured fields only:
 * programId + instruction data discriminator + account list.
 *
 * REPAIR V7-1/V7-2: this discriminator match is NO LONGER used to
 * identify launches (U4) or creation transactions (U6). Live mainnet
 * launch bots emit creation instructions with per-transaction-unique
 * 8-byte prefixes, so any discriminator allowlist undercounts
 * launches and misses issuance recipients (see
 * validation/verification-step7.md checks 2/4). Identification is now
 * structural (curve-account creator confirmation for U4; the mint's
 * own creation transaction for U6). This helper is retained as a
 * descriptive parser for the historically observed variants only.
 */
export function parsePumpCreateMint(ix) {
  if (!ix || ix.programId !== PUMP_PROGRAM_ID) return null;
  const data = instructionDataBytes(ix);
  if (!data || data.length < 8) return null;
  if (!PUMP_CREATE_DISCRIMINATORS.has(data.subarray(0, 8).toString("hex"))) return null;
  const mint = Array.isArray(ix.accounts) ? ix.accounts[0] : null;
  return typeof mint === "string" && mint ? mint : null;
}

/**
 * Candidate mints referenced by a transaction's pump-program
 * instructions (accounts[0] of each, structured fields only, NO
 * discriminator check). A candidate is only a *candidate*: U4
 * confirms it as a launch of a given creator from protocol state
 * (the candidate's bonding-curve account creator field) plus the
 * candidate mint's own creation falling inside the walked window.
 */
export function collectPumpCandidateMints(tx) {
  const out = [];
  for (const ix of allInstructions(tx)) {
    if (!ix || ix.programId !== PUMP_PROGRAM_ID) continue;
    const mint = Array.isArray(ix.accounts) ? ix.accounts[0] : null;
    if (typeof mint === "string" && mint) out.push(mint);
  }
  return out;
}

export function isPumpBuyInstruction(ix) {
  if (!ix || ix.programId !== PUMP_PROGRAM_ID) return null;
  const data = instructionDataBytes(ix);
  if (!data || data.length < 8) return false;
  return PUMP_BUY_DISCRIMINATORS.has(data.subarray(0, 8).toString("hex"));
}

/** Parsed system-program SOL transfers in a tx (structured parsed data). */
export function parseSolTransfers(tx) {
  const out = [];
  for (const ix of allInstructions(tx)) {
    if (ix.programId !== SYSTEM_PROGRAM_ID) continue;
    if (ix.parsed?.type !== "transfer") continue;
    const info = ix.parsed.info ?? {};
    if (typeof info.source === "string" && typeof info.destination === "string" && Number.isFinite(info.lamports)) {
      out.push({ source: info.source, destination: info.destination, lamports: info.lamports });
    }
  }
  return out;
}

/**
 * Walk one address's history OLDEST-first under a transaction-read
 * budget and find its earliest observed inbound SOL transfer.
 * Scanning starts at the true oldest signature (pagination reaches
 * it unless signature pages truncated) and reads contiguously newer,
 * so the first inbound transfer found IS the earliest observed one
 * within the read window. When the budget runs out first, the result
 * is explicitly truncated/unknown — never a guessed funder.
 */
export async function findEarliestFunder(transport, owner, { budgetPerOwner = 30, maxSigPages = 100, paceMs = 120 } = {}) {
  const budget = createBudget(budgetPerOwner, `earliest-funder walk for ${owner}`);
  const { signatures, coverage: sigCoverage } = await paginateSignatures(transport, owner, { maxPages: maxSigPages, paceMs });
  const chronological = [...signatures].reverse(); // oldest first
  let txRead = 0;
  let truncated = sigCoverage.signaturesTruncated;
  for (const sig of chronological) {
    if (sig.err) continue;
    try {
      budget.consume(1);
    } catch (err) {
      if (err instanceof DeepBudgetError) {
        truncated = true;
        break;
      }
      throw err;
    }
    txRead += 1;
    let tx;
    try {
      tx = await getTx(transport, sig.signature);
    } catch {
      continue; // unreadable tx: counted, skipped, never invented
    }
    if (!tx) continue;
    const inbound = parseSolTransfers(tx).filter((t) => t.destination === owner && t.source !== owner);
    if (inbound.length) {
      // Earliest inbound within this tx: the first in instruction order.
      // REPAIR V7-3: truncation state propagates on the FOUND path too.
      // If signature pagination hit its cap, the walk never reached
      // the owner's true oldest history, so this funder is the
      // earliest WITHIN the walked coverage — labelled as such in
      // `funderScope`, never presented as the earliest ever.
      const first = inbound[0];
      return {
        owner,
        status: "found",
        funder: first.source,
        lamports: first.lamports,
        slot: tx.slot ?? sig.slot ?? null,
        blockTime: tx.blockTime ?? sig.blockTime ?? null,
        signature: sig.signature,
        funderScope: truncated ? "earliest-within-walked-coverage" : "earliest-observed",
        coverage: { ...sigCoverage, txRead, budgetLimit: budgetPerOwner, truncated },
      };
    }
    if (budget.exhausted && txRead < chronological.length) truncated = true;
  }
  return {
    owner,
    status: truncated ? "truncated" : "not-found",
    funder: null,
    lamports: null,
    slot: null,
    blockTime: null,
    signature: null,
    funderScope: null,
    coverage: { ...sigCoverage, txRead, budgetLimit: budgetPerOwner, truncated },
  };
}

// ---------------------------------------------------------------------------
// U3 — shared-funding report
// ---------------------------------------------------------------------------

// Owners that are programs, never wallets: a top-holder account owned
// by one of these is a pool/custodian/program account, excluded from
// the funding walk (§9: pools/custodians are excluded). Callers add
// venue-specific pool/curve owners via `excludeOwners`.
export const PROGRAM_OWNERS = new Set([
  SYSTEM_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  PUMP_PROGRAM_ID,
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", // ATA program
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", // Raydium AMM v4
  "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1", // Raydium AMM v4 authority PDA
  "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", // Raydium CPMM
  "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL", // Raydium CPMM authority PDA
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", // PumpSwap
  "LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn", // Jupiter Lock
  "strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m", // Streamflow
]);

/**
 * Build the U3 shared-funding report for a mint.
 *
 * @param {object} input
 * @param {object} input.transport
 * @param {string} input.mint
 * @param {Array<{address:string, owner:string|null, amount:string}>} input.holderAccounts
 *        the deep facts' holder accounts (fetchDeepFacts shape)
 * @param {string|bigint|null} [input.supplyRaw] total supply, raw units
 * @param {string|null} [input.deployer] the mint's creator/deployer, if known
 * @param {Set<string>|string[]} [input.excludeOwners] extra owners to exclude (pool/curve)
 * @param {number} [input.budgetPerOwner=30] per-owner transaction-read budget (--deep-budget raises it)
 */
// REPAIR V7-4: venue pool classification for the U3 exclusion set.
// Two sources, unioned:
//  (a) a caller-supplied venues result (scanVenues shape) — every
//      assessed pool contributes its pool account, its vault token
//      accounts and its vault owners;
//  (b) direct structural classification of each distinct holder
//      owner: the owner's own account is read, and if it is owned by
//      a covered venue program AND decodes under that venue's layout
//      AND names this mint (venues.js assessPool performs exactly
//      this decode + self-validation), the owner IS a pool account
//      for this mint. This path does not depend on
//      getProgramAccounts discovery, which some RPC tiers refuse for
//      large programs (PumpSwap GPA is rejected by the Helius proxy
//      in favour of getProgramAccountsV2).
// Returns { poolOwnerReason: Map<owner, reason>, poolVaultReason:
// Map<tokenAccountAddress, reason>, poolsClassified: number }.
const VENUE_BY_PROGRAM = new Map(Object.entries(VENUES).map(([venue, l]) => [l.programId, venue]));
async function classifyVenuePools(transport, mint, holderAccounts, suppliedVenues) {
  const poolOwnerReason = new Map();
  const poolVaultReason = new Map();
  let poolsClassified = 0;
  const notePool = (venue, poolAddress, decoded, vaults) => {
    poolsClassified += 1;
    poolOwnerReason.set(poolAddress, `venue pool account (${venue} pool ${poolAddress}) (excluded per §9)`);
    const layout = VENUES[venue];
    const vaultAddrs = new Set();
    if (decoded && layout) {
      for (const f of layout.vaultFields) if (typeof decoded[f] === "string") vaultAddrs.add(decoded[f]);
    }
    for (const v of vaults ?? []) {
      if (v && typeof v.address === "string") vaultAddrs.add(v.address);
      if (v && typeof v.owner === "string" && v.owner && !poolOwnerReason.has(v.owner)) {
        poolOwnerReason.set(v.owner, `venue pool vault owner (${venue} pool ${poolAddress}) (excluded per §9)`);
      }
    }
    for (const addr of vaultAddrs) {
      poolVaultReason.set(addr, `venue pool vault token account (${venue} pool ${poolAddress}) (excluded per §9)`);
    }
  };
  for (const pool of suppliedVenues?.pools ?? []) {
    if (!pool || pool.status !== "ok" || !pool.decoded || !pool.poolAddress) continue;
    notePool(pool.venue, pool.poolAddress, pool.decoded, pool.vaults);
  }
  // (b) direct classification of distinct owners.
  const ownersToCheck = new Set();
  for (const acct of holderAccounts) {
    if (acct && typeof acct.owner === "string" && acct.owner) ownersToCheck.add(acct.owner);
  }
  for (const owner of ownersToCheck) {
    if (poolOwnerReason.has(owner)) continue;
    let acc = null;
    try {
      acc = await transport.call("getAccountInfo", [owner, { encoding: "base64" }]);
    } catch {
      acc = null; // unreadable owner account: not classified as a pool; the walk proceeds as before
    }
    const program = acc?.value?.owner ?? null;
    const venue = program ? VENUE_BY_PROGRAM.get(program) : null;
    if (!venue || !acc?.value?.data?.[0]) continue;
    let assessed = null;
    try {
      assessed = await assessPool({ transport, venue, poolAddress: owner, mint, supplyRaw: null });
    } catch {
      assessed = null;
    }
    if (assessed && assessed.status === "ok") notePool(venue, owner, assessed.decoded, assessed.vaults);
  }
  return { poolOwnerReason, poolVaultReason, poolsClassified };
}

export async function buildSharedFundingReport(input) {
  const {
    transport,
    mint,
    holderAccounts,
    supplyRaw = null,
    deployer = null,
    excludeOwners = [],
    budgetPerOwner = 30,
    paceMs = 120,
    venues = undefined,
  } = input ?? {};
  if (!transport || typeof transport.call !== "function") throw new TypeError("deep: transport required");
  if (!Array.isArray(holderAccounts)) throw new TypeError("deep: holderAccounts array required");
  const exclude = new Set([...PROGRAM_OWNERS, ...excludeOwners]);
  const supply = supplyRaw === null || supplyRaw === undefined ? null : BigInt(supplyRaw);

  // REPAIR V7-4: venue pool accounts and their vault token accounts
  // join the exclusion set BEFORE any owner is walked (§9: pools are
  // excluded, never walked as wallets).
  const poolExclusions = await classifyVenuePools(transport, mint, holderAccounts, venues);

  // Distinct owners behind the top-holder accounts (§9 step 1).
  const byOwner = new Map();
  const excluded = [];
  for (const acct of holderAccounts) {
    if (!acct || typeof acct.address !== "string") continue;
    const owner = acct.owner ?? null;
    const amount = (() => { try { return BigInt(acct.amount ?? "0"); } catch { return 0n; } })();
    if (poolExclusions.poolVaultReason.has(acct.address)) {
      excluded.push({ account: acct.address, owner, amountRaw: amount.toString(), reason: poolExclusions.poolVaultReason.get(acct.address) });
      continue;
    }
    if (!owner || exclude.has(owner) || poolExclusions.poolOwnerReason.has(owner)) {
      excluded.push({
        account: acct.address, owner, amountRaw: amount.toString(),
        reason: !owner
          ? "owner unreadable"
          : poolExclusions.poolOwnerReason.get(owner) ?? "pool/custodian/program-owned account (excluded per §9)",
      });
      continue;
    }
    const prev = byOwner.get(owner) ?? { owner, accounts: [], amountRaw: 0n };
    prev.accounts.push(acct.address);
    prev.amountRaw += amount;
    byOwner.set(owner, prev);
  }
  const owners = [...byOwner.values()];
  const pctOf = (amt) => (supply && supply > 0n ? Number((amt * 10000n) / supply) / 100 : null);

  const walks = [];
  for (const o of owners) {
    const walk = await findEarliestFunder(transport, o.owner, { budgetPerOwner, paceMs });
    walks.push({ ...o, amountRaw: o.amountRaw.toString(), sharePct: pctOf(o.amountRaw), walk });
  }

  // Group owners by identical earliest funder.
  const groupsByFunder = new Map();
  for (const w of walks) {
    if (w.walk.status !== "found" || !w.walk.funder) continue;
    const g = groupsByFunder.get(w.walk.funder) ?? [];
    g.push(w);
    groupsByFunder.set(w.walk.funder, g);
  }
  const topOwnerSet = new Set(owners.map((o) => o.owner));
  const groups = [...groupsByFunder.entries()]
    .filter(([, members]) => members.length >= 2)
    .map(([funder, members]) => {
      const totalRaw = members.reduce((s, m) => s + BigInt(m.amountRaw), 0n);
      const times = members.map((m) => m.walk.blockTime).filter((t) => typeof t === "number");
      const isDeployer = deployer !== null && funder === deployer;
      const isTopHolder = topOwnerSet.has(funder);
      const flagConfiguration = isDeployer
        ? "shared-funder-is-deployer"
        : isTopHolder
          ? "shared-funder-is-top-holder"
          : null;
      return {
        funder,
        // REPAIR V7-3: a group resting on a truncated walk carries
        // that truncation on the group record itself.
        truncated: members.some((m) => m.walk.coverage.truncated),
        ownersFunded: members.length,
        owners: members.map((m) => m.owner),
        sharePct: pctOf(totalRaw),
        shareRaw: totalRaw.toString(),
        amountsLamports: members.map((m) => ({ owner: m.owner, lamports: m.walk.lamports })),
        fundingTimes: times.length ? { earliest: Math.min(...times), latest: Math.max(...times) } : null,
        flagConfiguration,
        // §9 assigns NO weight level to either flag configuration and
        // §10.7 promotes U3 to Class 2 with coverage attached; the
        // level stays null (fact-only) rather than invented.
        weight: null,
        wording: SHARED_FUNDING_WORDING,
      };
    })
    .sort((a, b) => (b.sharePct ?? 0) - (a.sharePct ?? 0));

  const truncatedOwners = walks.filter((w) => w.walk.coverage.truncated).length;
  const coverage = {
    distinctOwners: owners.length,
    excludedAccounts: excluded.length,
    venuePoolsClassified: poolExclusions.poolsClassified,
    ownersWalked: walks.length,
    ownersWithFunder: walks.filter((w) => w.walk.status === "found").length,
    truncatedOwners,
    budgetPerOwner,
    signaturesScanned: walks.reduce((s, w) => s + w.walk.coverage.signaturesScanned, 0),
    txRead: walks.reduce((s, w) => s + w.walk.coverage.txRead, 0),
  };
  const caveats = [];
  if (groups.length) {
    caveats.push(
      "A shared funder can also be an exchange, bridge or faucet hot wallet linking strangers; v1 ships no label database, so the funder address speaks for itself. Dusting can manufacture links and multi-hop funding hides real ones (§9).",
    );
  }
  if (truncatedOwners) {
    caveats.push(
      `${truncatedOwners} owner walk(s) were truncated (per-owner budget of ${budgetPerOwner} transaction reads or the signature-pagination cap): a truncated walk's earliest funder is either unknown, or — where one was found — the earliest within the walked coverage only, labelled per owner in the owner rows.`,
    );
  }

  const top = groups[0];
  const headline = top
    ? `Shared-funding check found ${groups.length} linked owner group(s): owners of ${top.sharePct ?? "an unknown share"}% of supply share earliest observed funder ${top.funder} (${top.ownersFunded} owners)${top.truncated ? " within truncated walk coverage (walks hit budget or pagination limit; true earliest funder may lie earlier)" : ""}.`
    : coverage.ownersWalked === 0
      ? "Shared-funding check is not available for this mint's top holders: every top-holder account is pool/custodian/program-owned, so there are no wallet owners to walk."
      : truncatedOwners > 0
        ? `Shared-funding check incomplete: ${truncatedOwners} of ${coverage.ownersWalked} owner walk(s) were truncated before finding a funder; no shared earliest observed funder appeared within the walked window.`
        : "Shared-funding check complete: no two walked top-holder owners share an earliest observed funder in the history read.";

  return {
    kind: "shared-funding-report",
    version: 1,
    mint,
    headline,
    wording: SHARED_FUNDING_WORDING,
    groups,
    owners: walks.map((w) => ({
      owner: w.owner,
      accounts: w.accounts,
      sharePct: w.sharePct,
      earliestFunder: w.walk.funder,
      funderStatus: w.walk.status,
      // REPAIR V7-3: the coverage limit rides on the fact row itself —
      // a funder from a truncated walk is scoped as the earliest
      // WITHIN the walked coverage, never the earliest ever.
      funderScope: w.walk.funderScope ?? null,
      walkCoverage: {
        truncated: w.walk.coverage.truncated,
        signaturesTruncated: w.walk.coverage.signaturesTruncated,
        signaturesScanned: w.walk.coverage.signaturesScanned,
        txRead: w.walk.coverage.txRead,
      },
      fundedLamports: w.walk.lamports,
      fundedSlot: w.walk.slot,
      fundedAt: w.walk.blockTime ? new Date(w.walk.blockTime * 1000).toISOString() : null,
    })),
    excluded,
    coverage,
    caveats,
    signalCandidate: {
      key: "funding-linked-cluster-share",
      class: 2,
      status: groups.length ? "observed" : coverage.ownersWalked ? "evaluated-no-signal" : "not-available",
      weight: null,
      weightNote:
        "§9 names only two flag configurations (shared funder is the deployer; shared funder is itself a top holder) and assigns neither a weight level; §10.7 promotes U3 to a Class-2 weighted signal in the deep tier with coverage attached, so the configurations are carried as facts with weight null — no level invented.",
      flagConfigurations: groups.map((g) => g.flagConfiguration).filter(Boolean),
      largestGroupSharePct: top?.sharePct ?? null,
      coverage,
    },
  };
}

// ---------------------------------------------------------------------------
// U4 — creator facts
// ---------------------------------------------------------------------------

async function fetchCurve(transport, mint) {
  const curveAddress = deriveBondingCurveAddress(mint).address;
  const res = await transport.call("getAccountInfo", [curveAddress, { encoding: "base64" }]);
  const data = res?.value?.data?.[0] ?? null;
  if (!data || res?.value?.owner !== PUMP_PROGRAM_ID) return null;
  const decoded = decodePumpBondingCurve(data);
  if (!decoded) return null;
  return { curveAddress, ...decoded, tokenTotalSupply: decoded.tokenTotalSupply?.toString() ?? null };
}

// REPAIR V7-1: page cap for confirming a candidate launch's own
// creation signature. Deliberately deeper than the creator-walk cap:
// a launch's mint can accumulate many signatures after creation, and
// its OLDEST signature is the confirmation evidence, so the walk
// must be able to reach it (100 pages = 100,000 signatures).
const LAUNCH_CONFIRM_MAX_SIG_PAGES = 100;

/** Creation facts from a mint's oldest signature page (§9 generic SPL). */
export async function fetchMintCreationFacts(transport, mint, { maxSigPages = 10, paceMs = 120 } = {}) {
  const { signatures, coverage } = await paginateSignatures(transport, mint, { maxPages: maxSigPages, paceMs });
  if (!signatures.length) {
    return { status: "not-available", reason: "no signatures found for this mint", coverage };
  }
  const oldest = signatures[signatures.length - 1];
  // REPAIR L7-1: a signature walk that terminates by CAP (pagination
  // hit maxSigPages on a full page) never reached the mint's true
  // first transaction, so the oldest WALKED transaction is not the
  // creation transaction and must not be reported as one. This is
  // the V7-3 rule applied to creation facts: a value derived from a
  // truncated walk is scoped on the fact row itself or withheld.
  // Here it is withheld — every creation field is null — and the
  // walked boundary is carried, labelled with the V7-3 vocabulary,
  // in `earliestWithinWalkedCoverage` (signature record only:
  // nothing is parsed out of the boundary transaction, which is not
  // a creation transaction). A history whose length is exactly the
  // cap lands here too: pagination proves exhaustion only on a
  // short or empty page, so a full final page at the cap cannot
  // prove the walked oldest signature is the mint's first.
  if (coverage.signaturesTruncated) {
    const boundaryTime = oldest.blockTime ?? null;
    return {
      status: "truncated",
      reason:
        "the mint's signature history exceeds the walked coverage " +
        `(${coverage.signaturesScanned} signatures in ${coverage.signaturePages} pages, pagination cap reached), ` +
        "so the mint's true oldest transaction was not reached and its creation facts are unknown; " +
        "the oldest transaction within the walked coverage is not the creation transaction",
      creationSlot: null,
      creationTime: null,
      initialMintAuthority: null,
      feePayer: null,
      signature: null,
      creationScope: "earliest-within-walked-coverage",
      earliestWithinWalkedCoverage: {
        signature: oldest.signature,
        slot: oldest.slot ?? null,
        blockTime: boundaryTime,
        time: boundaryTime ? new Date(boundaryTime * 1000).toISOString() : null,
      },
      coverage: { ...coverage, truncated: true },
    };
  }
  let tx = null;
  try {
    tx = await getTx(transport, oldest.signature);
  } catch {
    tx = null;
  }
  if (!tx) {
    return { status: "not-available", reason: "the mint's oldest transaction could not be read", coverage, oldestSignature: oldest.signature };
  }
  let initialMintAuthority = null;
  for (const ix of allInstructions(tx)) {
    const parsed = ix.parsed;
    if (parsed?.type === "initializeMint" || parsed?.type === "initializeMint2") {
      initialMintAuthority = parsed.info?.mintAuthority ?? null;
      break;
    }
  }
  const feePayer = tx.transaction?.message?.accountKeys?.[0]?.pubkey ?? null;
  return {
    status: "found",
    creationSlot: tx.slot ?? oldest.slot ?? null,
    creationTime: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null,
    initialMintAuthority,
    feePayer,
    signature: oldest.signature,
    coverage,
  };
}

/**
 * U4 creator facts. Pump.fun: creator from the curve account (@49),
 * observed launches from the creator's scanned signature history,
 * each found mint's CURRENT state via the existing fact layers.
 * Generic SPL: creation facts only — no invented lineage.
 */
export async function fetchCreatorFacts(input) {
  const {
    transport,
    mint,
    creatorTxBudget = 300,
    maxLaunchesDetailed = 10,
    maxSigPages = 10,
    paceMs = 120,
  } = input ?? {};
  if (!transport || typeof transport.call !== "function") throw new TypeError("deep: transport required");

  const curve = await fetchCurve(transport, mint);
  if (!curve) {
    const creation = await fetchMintCreationFacts(transport, mint, { maxSigPages, paceMs });
    return {
      kind: "creator-facts",
      version: 1,
      mint,
      applicable: false,
      reason: "not a pump.fun mint (no pump.fun bonding curve): creator history is not available; creation facts only, no lineage invented (§9 U4)",
      headline: "Creator facts: this is not a pump.fun mint, so only this mint's own creation facts are reported — no creator lineage is claimed.",
      creator: null,
      creation,
      observedLaunches: null,
      coverage: creation.coverage ?? null,
      signalCandidate: {
        key: "deployer-history",
        class: 2,
        status: "not-available",
        weight: null,
        weightNote: "No attributable creator exists for a generic SPL mint in v1 (§9 U4); recorded as not available, never fabricated.",
        evidence: { creation },
      },
    };
  }

  const creator = curve.creator;
  const { signatures, coverage: sigCoverage } = await paginateSignatures(transport, creator, { maxPages: maxSigPages, paceMs });
  const budget = createBudget(creatorTxBudget, `creator-history walk for ${creator}`);
  // REPAIR V7-1: launches are identified STRUCTURALLY, never by
  // instruction discriminator. The walk collects candidate mints
  // (accounts[0] of every pump-program instruction in the creator's
  // read transactions) plus the exact set of signatures read (the
  // walked window). A candidate is confirmed as a launch of this
  // creator only from protocol state: its bonding-curve account's
  // creator field (@49) equals this creator AND the candidate mint's
  // own oldest signature is inside the walked window (its creation
  // transaction was read). Anything else is rejected or recorded
  // unconfirmed in coverage — never silently counted, never silently
  // dropped.
  const candidateMints = new Set();
  const readSignatures = new Set();
  let txRead = 0;
  let truncated = sigCoverage.signaturesTruncated;
  for (const sig of signatures) {
    if (sig.err) continue;
    try {
      budget.consume(1);
    } catch (err) {
      if (err instanceof DeepBudgetError) { truncated = true; break; }
      throw err;
    }
    txRead += 1;
    readSignatures.add(sig.signature);
    let tx;
    try {
      tx = await getTx(transport, sig.signature);
    } catch {
      continue;
    }
    if (!tx) continue;
    for (const cand of collectPumpCandidateMints(tx)) candidateMints.add(cand);
  }
  if (budget.exhausted && txRead < signatures.filter((s) => !s.err).length) truncated = true;

  const foundMints = new Map(); // mint -> { signature, slot }
  const curveByMint = new Map(); // mint -> curve|null (reused by the detail pass)
  const rejected = { curveCreatorMismatch: 0, createdOutsideWindow: 0 };
  let windowUnconfirmed = 0;
  for (const cand of candidateMints) {
    const candCurve = cand === mint ? curve : await fetchCurve(transport, cand);
    curveByMint.set(cand, candCurve);
    if (!candCurve || candCurve.creator !== creator) { rejected.curveCreatorMismatch += 1; continue; }
    const mintSigs = await paginateSignatures(transport, cand, { maxPages: LAUNCH_CONFIRM_MAX_SIG_PAGES, paceMs });
    if (mintSigs.coverage.signaturesTruncated) { windowUnconfirmed += 1; continue; }
    const oldest = mintSigs.signatures[mintSigs.signatures.length - 1];
    if (!oldest || !readSignatures.has(oldest.signature)) { rejected.createdOutsideWindow += 1; continue; }
    foundMints.set(cand, { signature: oldest.signature, slot: oldest.slot ?? null });
  }

  // Current state of each observed launch (bounded detail pass).
  const launches = [];
  const allFound = [...foundMints.entries()];
  for (const [launchMint, meta] of allFound.slice(0, maxLaunchesDetailed)) {
    const launchCurve = curveByMint.get(launchMint) ?? (launchMint === mint ? curve : await fetchCurve(transport, launchMint));
    let score = null;
    let band = null;
    let gate = null;
    try {
      const facts = await fetchGateFacts(launchMint, { transport });
      const scored = scoreMint(facts);
      score = scored.score; band = scored.band; gate = scored.gate;
    } catch {
      score = null; // current score unknown — stated, not invented
    }
    launches.push({
      mint: launchMint,
      createdSignature: meta.signature,
      createdSlot: meta.slot,
      state: launchCurve ? (launchCurve.complete ? "graduated" : "still-on-curve") : "curve-not-found (dead or migrated beyond read)",
      curveComplete: launchCurve?.complete ?? null,
      currentScore: score,
      currentBand: band,
      currentGate: gate,
    });
  }
  const coverage = {
    ...sigCoverage,
    txRead,
    budgetLimit: creatorTxBudget,
    truncated,
    launchesDetailed: launches.length,
    launchesObserved: allFound.length,
    // REPAIR V7-1: the structural confirmation funnel is part of
    // coverage — candidates seen in the walked window, how many were
    // confirmed as this creator's launches, and why the rest were
    // not (curve creator mismatch / creation outside the walked
    // window / window membership unconfirmable within the signature
    // cap). Launches created outside the walked window are outside
    // coverage by definition and are counted, never hidden.
    candidateMintsSeen: candidateMints.size,
    candidatesRejectedCurveCreatorMismatch: rejected.curveCreatorMismatch,
    candidatesRejectedCreatedOutsideWindow: rejected.createdOutsideWindow,
    candidatesWindowUnconfirmed: windowUnconfirmed,
  };
  const graduated = launches.filter((l) => l.state === "graduated").length;
  const onCurve = launches.filter((l) => l.state === "still-on-curve").length;
  const headline =
    `Creator ${creator} has ${allFound.length} observed launch(es) in scanned history: ` +
    `${onCurve} still on curve, ${graduated} graduated among the ${launches.length} detailed.`;

  return {
    kind: "creator-facts",
    version: 1,
    mint,
    applicable: true,
    headline,
    creator,
    curve: { address: curve.curveAddress, complete: curve.complete, isMayhemMode: curve.isMayhemMode },
    creation: null,
    observedLaunches: {
      count: allFound.length,
      launches,
      summary: `${allFound.length} observed launches in scanned history (coverage: ${sigCoverage.signaturesScanned} signatures, ${txRead} transactions read${truncated ? ", history truncated at budget" : ""})`,
      neverClaim: "observed launches in scanned history only — never 'all launches', never a cause for a dead curve",
    },
    coverage,
    signalCandidate: {
      key: "deployer-history",
      class: 2,
      status: "observed",
      // §10.2 calls deployer history the strongest Class-2 signal but
      // §1(a)/§9 assign it no weight LEVEL; carried fact-only, weight
      // null — no level invented, no blacklist, no label.
      weight: null,
      weightNote:
        "§10.2 ranks deployer history as the strongest Class-2 signal, but neither §9 U4 nor §1(a) assigns it a weight level; carried as a fact with coverage attached, weight null. This creator's own observed record only — no blacklist, no 'known rugger' label, no guilt by association.",
      evidence: {
        creator,
        launchesObserved: allFound.length,
        graduatedAmongDetailed: graduated,
        stillOnCurveAmongDetailed: onCurve,
        coverage,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// U6 — first-slot buyer concentration (pump.fun only)
// ---------------------------------------------------------------------------

function tokenBalanceMap(balances, mint) {
  const map = new Map(); // owner -> raw amount (BigInt)
  for (const b of balances ?? []) {
    if (!b || b.mint !== mint || typeof b.owner !== "string") continue;
    const amt = (() => { try { return BigInt(b.uiTokenAmount?.amount ?? "0"); } catch { return 0n; } })();
    map.set(b.owner, (map.get(b.owner) ?? 0n) + amt);
  }
  return map;
}

// The curve's own token vault (its ATA, under either token program)
// and the creation transaction's initial-issuance recipient are not
// buyers: the issuance minting is not a purchase, and in Mayhem mode
// the issuance recipient is the protocol agent position (the Step-4
// `mayhem-protocol-agent-position` annotation). Both are excluded
// from buyer deltas and the exclusion is recorded in the evidence.
import { deriveAta } from "./sellsim.js";
function curveVaultAddresses(curveAddress, mint) {
  const out = new Set();
  for (const prog of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    try { out.add(deriveAta(curveAddress, mint, prog)); } catch { /* unresolvable: owner exclusion still applies */ }
  }
  return out;
}

/**
 * U6: from the curve's earliest signature page (bounded ~25 txs),
 * parse pump-program buy instructions in slot order and report the
 * share of curve supply each buyer acquired within the first 1/3/10
 * slots after the creation slot. Buyer amounts come from structured
 * pre/post token-balance deltas in transactions that carry a
 * pump-program instruction — never from log text.
 */
export async function fetchFirstSlotConcentration(input) {
  const { transport, mint, maxTx = 25, paceMs = 120 } = input ?? {};
  if (!transport || typeof transport.call !== "function") throw new TypeError("deep: transport required");
  const curve = await fetchCurve(transport, mint);
  if (!curve) {
    return {
      kind: "first-slot-concentration",
      version: 1,
      mint,
      applicable: false,
      status: "not-available",
      reason: "not available: first-slot buyer concentration is a pump.fun-only signal and this mint has no pump.fun bonding curve; no approximation is substituted (§9 U6)",
      headline: "First-slot buyer concentration is not available for this mint: it is a pump.fun-only check and no approximation is substituted.",
      bundleNote: "Bundle membership cannot be determined from RPC data.",
      coverage: null,
    };
  }
  const { signatures, coverage: sigCoverage } = await paginateSignatures(transport, curve.curveAddress, { maxPages: 10, paceMs });
  if (sigCoverage.signaturesTruncated) {
    return {
      kind: "first-slot-concentration",
      version: 1,
      mint,
      applicable: true,
      status: "truncated",
      reason:
        "the bonding curve's signature history exceeds the walked coverage " +
        `(${sigCoverage.signaturesScanned} signatures in ${sigCoverage.signaturePages} pages, pagination cap reached), ` +
        "so the curve creation transaction was not reached and first-slot buyer concentration is not available (§9 U6)",
      headline:
        "First-slot buyer concentration is not available: the curve's signature history exceeded pagination coverage before reaching creation.",
      creationSlot: null,
      curve: curve.curveAddress,
      curveSupplyRaw: curve.tokenTotalSupply,
      issuanceRecipientExcluded: null,
      issuanceRecipientsExcluded: [],
      issuanceNote: null,
      windows: { first1Slots: [], first3Slots: [], first10Slots: [] },
      firstSlotOver5Pct: [],
      perTx: [],
      bundleNote: "Bundle membership cannot be determined from RPC data.",
      coverage: {
        ...sigCoverage,
        txRead: 0,
        txBound: maxTx,
        truncated: true,
      },
      signalCandidate: {
        key: "first-slot-buyer-concentration",
        class: 2,
        status: "not-available",
        weight: null,
        weightNote: "§9 U6 assigns no weight level; truncated history leaves creation unreached, so status is not-available with weight null.",
        evidence: null,
      },
    };
  }
  const chronological = [...signatures].reverse(); // oldest first
  const windowSigs = chronological.slice(0, maxTx);
  const supply = BigInt(curve.tokenTotalSupply ?? "0");
  const pctOf = (amt) => (supply > 0n ? Number((amt * 10000n) / supply) / 100 : null);

  const buyersByWindow = { 1: new Map(), 3: new Map(), 10: new Map() };
  let creationSlot = null;
  // REPAIR V7-2: issuance recipients are identified STRUCTURALLY from
  // the mint's own creation transaction — the first (oldest)
  // transaction read for the curve — never gated on recognising a
  // create instruction (discriminator allowlists miss live launch
  // patterns; see validation/verification-step7.md check 4). In the
  // creation transaction, an account that receives at least half the
  // curve supply, is not the curve/vault, is not the curve's creator
  // and is not the transaction fee payer received the initial
  // issuance (in Mayhem mode: the protocol agent position), not a
  // purchase. The creator/fee-payer guards keep a genuine large
  // creator buy in the creation slot counted as a buy.
  const issuanceRecipients = new Set();
  let creationTxSeen = false;
  let txRead = 0;
  const perTx = [];
  for (const sig of windowSigs) {
    if (sig.err) continue;
    let tx;
    try {
      tx = await getTx(transport, sig.signature);
    } catch {
      continue;
    }
    if (!tx) continue;
    txRead += 1;
    const ixs = allInstructions(tx);
    const hasPump = ixs.some((ix) => ix.programId === PUMP_PROGRAM_ID);
    const hasCreate = ixs.some((ix) => parsePumpCreateMint(ix) === mint);
    const hasBuy = ixs.some((ix) => isPumpBuyInstruction(ix));
    if (!hasPump) continue;
    const isCreationTx = !creationTxSeen;
    creationTxSeen = true;
    const slot = tx.slot ?? sig.slot ?? null;
    if (creationSlot === null) creationSlot = slot;
    const offset = slot !== null && creationSlot !== null ? slot - creationSlot : null;
    const pre = tokenBalanceMap(tx.meta?.preTokenBalances, mint);
    const post = tokenBalanceMap(tx.meta?.postTokenBalances, mint);
    // Account-address level exclusion: entries sitting in the curve's
    // own vault account are the curve's inventory, not a buyer.
    const vaultAddrs = curveVaultAddresses(curve.curveAddress, mint);
    const accountKeys = tx.transaction?.message?.accountKeys ?? [];
    const vaultOwners = new Set();
    for (const b of tx.meta?.postTokenBalances ?? []) {
      if (b.mint !== mint) continue;
      const addr = accountKeys[b.accountIndex]?.pubkey;
      if (addr && vaultAddrs.has(addr)) vaultOwners.add(b.owner);
    }
    if (isCreationTx) {
      const feePayer = accountKeys[0]?.pubkey ?? null;
      for (const [owner, postAmt] of post.entries()) {
        if (owner === curve.curveAddress || vaultOwners.has(owner)) continue;
        if (owner === curve.creator || owner === feePayer) continue; // a creator buy is a buy, not issuance
        const delta = postAmt - (pre.get(owner) ?? 0n);
        if (supply > 0n && delta * 2n >= supply) issuanceRecipients.add(owner);
      }
    }
    const deltas = [];
    for (const [owner, postAmt] of post.entries()) {
      if (owner === curve.curveAddress) continue; // the curve itself is not a buyer
      if (vaultOwners.has(owner)) continue; // curve vault inventory
      if (issuanceRecipients.has(owner)) continue; // issuance / Mayhem agent position
      const delta = postAmt - (pre.get(owner) ?? 0n);
      if (delta > 0n) deltas.push({ buyer: owner, amountRaw: delta.toString(), sharePct: pctOf(delta) });
    }
    perTx.push({ signature: sig.signature, slot, offset, hasCreate, hasBuy, deltas });
    if (offset !== null) {
      for (const w of [1, 3, 10]) {
        if (offset <= w) {
          for (const d of deltas) {
            buyersByWindow[w].set(d.buyer, (buyersByWindow[w].get(d.buyer) ?? 0n) + BigInt(d.amountRaw));
          }
        }
      }
    }
  }
  const windows = {};
  for (const w of [1, 3, 10]) {
    windows[`first${w}Slots`] = [...buyersByWindow[w].entries()]
      .map(([buyer, amt]) => ({ buyer, amountRaw: amt.toString(), sharePct: pctOf(amt) }))
      .sort((a, b) => (b.sharePct ?? 0) - (a.sharePct ?? 0));
  }
  const firstSlotBuyers = perTx.filter((t) => t.offset === 0).flatMap((t) => t.deltas);
  const over5 = firstSlotBuyers.filter((d) => (d.sharePct ?? 0) > 5);
  const topFirst = windows.first1Slots[0];
  const headline = topFirst
    ? `First-slot check complete: the largest early buyer took ${topFirst.sharePct}% of curve supply within the first slot window${over5.length ? `; ${over5.length} buyer(s) took over 5% in the creation slot itself` : ""}.`
    : "First-slot check complete: no buyer acquisitions were observed in the earliest curve transactions read.";

  return {
    kind: "first-slot-concentration",
    version: 1,
    mint,
    applicable: true,
    status: "observed",
    headline,
    creationSlot,
    curve: curve.curveAddress,
    curveSupplyRaw: curve.tokenTotalSupply,
    issuanceRecipientExcluded: [...issuanceRecipients][0] ?? null,
    issuanceRecipientsExcluded: [...issuanceRecipients],
    issuanceNote: issuanceRecipients.size
      ? `The creation transaction's initial-issuance recipient(s) (${[...issuanceRecipients].join(", ")}) are excluded from buyer deltas: issuance is not a purchase, and in Mayhem mode this recipient is the protocol agent position (Step-4 annotation), not a market buyer.`
      : null,
    windows,
    firstSlotOver5Pct: over5,
    perTx,
    bundleNote: "Bundle membership cannot be determined from RPC data.",
    coverage: {
      ...sigCoverage,
      txRead,
      txBound: maxTx,
      truncated: chronological.length > maxTx || sigCoverage.signaturesTruncated,
    },
    signalCandidate: {
      key: "first-slot-buyer-concentration",
      class: 2,
      status: "observed",
      weight: null,
      weightNote: "§9 U6 assigns no weight level; carried as a fact with coverage attached, weight null.",
      evidence: { creationSlot, firstSlotOver5Pct: over5, topBuyerFirstSlotWindow: topFirst ?? null },
    },
  };
}
