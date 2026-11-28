// LaunchGuard PRO risk scoring — FROZEN CORE (Step 0b, 2026-11-27).
// Copied byte-for-byte from the free v0.4.6 scorer, then re-ranked per
// LAUNCHGUARD_PRO_PREP.md §10.2. See FREEZE.md for the precise change
// list and the ambiguity register (A1–A4). Pure functions, no network.
// Input is plain data assembled by solana.js from Solana RPC responses.

/**
 * Score a token mint's rug/pull risk from on-chain facts.
 * @param {object} facts
 * @param {boolean|null} facts.mintAuthorityActive  true if a mint authority can still create new supply
 * @param {boolean|null} facts.freezeAuthorityActive true if a freeze authority can freeze holder accounts
 * @param {number|null} facts.topHolderPct   % of supply held by the single largest holder (0-100)
 * @param {number|null} facts.top10HolderPct % of supply held by the 10 largest holders (0-100)
 * @param {number|null} facts.holderCount    number of token accounts with a non-zero balance
 * @param {number|null} facts.supplyUi       total supply in UI units
 * @param {string} [facts.programId]         owning token program (Token or Token-2022)
 * @param {object|null} [facts.extensions]   Token-2022 extension facts (see solana.js);
 *                                           null = Token-2022 mint but extensions unread
 * @param {object} [facts.liquidity]         { status: "detected"|"not-detected"|"unknown" }
 * @returns {{score:number, band:string, flags:Array<{key:string,severity:string,points:number,detail:string}>, gate:("BLOCK"|null), gatesFired:string[]}}
 * score = 0 (safest) .. 100 (highest risk), computed from the weighted
 * (Class 2) rules only. Class 1 conditions (§10.2) carry no points:
 * they appear in flags with 0 points and severity "gate", are listed
 * in gatesFired by condition key, and set gate to "BLOCK" when any
 * one is present (ambiguity A4: both the score and the gate verdict
 * are returned; cohort records store both).
 */
const EXCLUSION_MIN_DEPTH_USD = 10_000;
const EXIT_DEPTH_WEAK_THRESHOLD_USD = 800;

function whaleTier(pct) {
  if (pct === null || !Number.isFinite(pct)) return 0;
  if (pct >= 50) return 25;
  if (pct >= 25) return 15;
  if (pct >= 10) return 6;
  return 0;
}

function top10Tier(pct) {
  if (pct === null || !Number.isFinite(pct)) return 0;
  if (pct >= 85) return 15;
  if (pct >= 70) return 8;
  return 0;
}

function parseNonNegBigInt(v) {
  return typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : null;
}

function pctOfFloat(numBig, denomBig) {
  if (denomBig <= 0n) return 0;
  return (Number(numBig) / Number(denomBig)) * 100;
}

function scoreFloatConcentration(facts, add) {
  const holderClasses = facts.holderClasses;
  const supplyRaw = parseNonNegBigInt(facts.supplyRaw);
  let curveRaw = 0n;
  for (const h of holderClasses) {
    if (h && h.holderClass === "bonding-curve" && h.evidence === "verified") {
      const bal = parseNonNegBigInt(h.rawBalance);
      if (bal !== null) curveRaw += bal;
    }
  }

  let creatorConflict = facts.creatorHoldings?.evidence === "conflict";
  if (supplyRaw === null) {
    add("concentration-indeterminate", "low", 0, "Concentration is indeterminate: mint supplyRaw is missing or invalid.");
    return { concentrationIndeterminate: true, tailIndeterminate: false, creatorConflict };
  }
  const floatRaw = supplyRaw - curveRaw;
  if (floatRaw <= 0n) {
    add("concentration-indeterminate", "low", 0, "Concentration is indeterminate: verified bonding-curve holdings equal or exceed supply (float <= 0).");
    return { concentrationIndeterminate: true, tailIndeterminate: false, creatorConflict };
  }

  const wcByVault = new Map();
  if (Array.isArray(facts.withdrawalControl)) {
    for (const wc of facts.withdrawalControl) {
      if (wc && typeof wc.vault === "string") wcByVault.set(wc.vault, wc);
    }
  }

  const aggMap = new Map();
  let observedTotalRaw = 0n;
  let excludedPoolRaw = 0n;
  let exclusionOccurred = false;

  for (let i = 0; i < holderClasses.length; i += 1) {
    const h = holderClasses[i];
    if (!h) continue;
    const bal = parseNonNegBigInt(h.rawBalance) ?? 0n;
    observedTotalRaw += bal;

    if (h.holderClass === "bonding-curve" && h.evidence === "verified") {
      continue;
    }
    if (h.holderClass === "pool-vault" && h.evidence === "verified") {
      const wc = wcByVault.get(h.address);
      const d = wc?.depth;
      if (
        wc?.status === "verified-locked-beyond-7d" &&
        d &&
        (d.kind === "constant-product" || d.kind === "bonding-curve") &&
        d.twoSided === true &&
        typeof d.depthUsd === "number" &&
        Number.isFinite(d.depthUsd) &&
        d.depthUsd >= EXCLUSION_MIN_DEPTH_USD
      ) {
        excludedPoolRaw += bal;
        exclusionOccurred = true;
        continue;
      }
    }

    const hasAuth = typeof h.authority === "string" && h.authority.length > 0;
    const key = hasAuth ? `auth:${h.authority}` : `addr:${h.address ?? i}`;
    const prev = aggMap.get(key) ?? { authority: hasAuth ? h.authority : (h.address ?? null), raw: 0n, unresolved: !hasAuth };
    prev.raw += bal;
    aggMap.set(key, prev);
  }

  const ranked = [...aggMap.values()].sort((a, b) => (b.raw > a.raw ? 1 : b.raw < a.raw ? -1 : 0));
  const top1Entry = ranked[0] ?? null;
  const top1Raw = top1Entry ? top1Entry.raw : 0n;
  const top10Raw = ranked.slice(0, 10).reduce((s, e) => s + e.raw, 0n);

  const top1Pct = pctOfFloat(top1Raw, floatRaw);
  const top10Pct = pctOfFloat(top10Raw, floatRaw);
  const whaleObs = whaleTier(top1Pct);
  const top10Obs = top10Tier(top10Pct);

  let creatorObs = 0;
  let creatorPct = 0;
  let creatorMinFromTotal = 0;
  const hasObservedCreator =
    facts.creatorHoldings?.evidence === "observed" &&
    typeof facts.creatorHoldings.creator === "string" &&
    facts.creatorHoldings.creator.length > 0;
  if (hasObservedCreator) {
    const creatorBucket = aggMap.get(`auth:${facts.creatorHoldings.creator}`);
    const creatorFloatRaw = creatorBucket ? creatorBucket.raw : 0n;
    creatorPct = pctOfFloat(creatorFloatRaw, floatRaw);
    const totalHeldPct = facts.creatorHoldings.creatorHeldPctOfSupply;
    creatorMinFromTotal = typeof totalHeldPct === "number" && Number.isFinite(totalHeldPct) && totalHeldPct >= 5 ? 6 : 0;
    creatorObs = Math.max(whaleTier(creatorPct), creatorMinFromTotal);
  }

  const unobservedRaw = supplyRaw > observedTotalRaw ? supplyRaw - observedTotalRaw : 0n;
  const unobservedPct = pctOfFloat(unobservedRaw, floatRaw);
  const whaleUpper = whaleTier(Math.min(100, top1Pct + unobservedPct));
  const top10Upper = top10Tier(Math.min(100, top10Pct + unobservedPct));
  const creatorUpper = hasObservedCreator
    ? Math.max(whaleTier(Math.min(100, creatorPct + unobservedPct)), creatorMinFromTotal)
    : 0;
  const tailIndeterminate = whaleUpper > whaleObs || top10Upper > top10Obs || creatorUpper > creatorObs;

  const points = Math.max(whaleObs, top10Obs, creatorObs);
  if (points > 0 || exclusionOccurred) {
    const severity = points >= 20 ? "high" : points >= 10 ? "medium" : "low";
    let driver = "none (excluded verified pool)";
    if (points > 0) {
      if (hasObservedCreator && creatorObs === points) driver = "creator";
      else if (whaleObs === points) driver = top1Entry?.unresolved ? "largest authority (unresolved)" : "largest authority";
      else driver = "top-10 authorities";
    }
    const excludedPct = pctOfFloat(excludedPoolRaw, floatRaw);
    const parts = [
      `Float concentration (driver: ${driver}): largest authority ${top1Pct.toFixed(1)}% (whale ${whaleObs} pts), top-10 authorities ${top10Pct.toFixed(1)}% (top-10 ${top10Obs} pts)`,
      hasObservedCreator ? `, creator ${creatorPct.toFixed(1)}% (creator ${creatorObs} pts)` : "",
      ` of float (${pctOfFloat(floatRaw, supplyRaw).toFixed(1)}% of supply).`,
    ];
    if (exclusionOccurred) {
      parts.push(` Excluded locked verified pool balance: ${excludedPct.toFixed(1)}% of float.`);
    }
    if (top1Entry?.unresolved) {
      parts.push(" Largest holder authority is unresolved.");
    }
    if (tailIndeterminate) {
      parts.push(` Observed points act as a floor: unobserved tail (${unobservedPct.toFixed(1)}% of float) could raise a tier.`);
    }
    add("concentration", severity, points, parts.join(""));
  }

  return { concentrationIndeterminate: false, tailIndeterminate, creatorConflict };
}

function scoreLegacyConcentration(topHolderPct, top10HolderPct, add) {
  if (topHolderPct === null && top10HolderPct === null) {
    return { concentrationIndeterminate: true };
  }
  const whaleObs = whaleTier(topHolderPct);
  const top10Obs = top10Tier(top10HolderPct);
  const points = Math.max(whaleObs, top10Obs);
  if (points > 0) {
    const severity = points >= 20 ? "high" : points >= 10 ? "medium" : "low";
    const driver = whaleObs >= top10Obs ? "largest account" : "top-10 accounts";
    const topStr = topHolderPct === null ? "unknown" : `${topHolderPct.toFixed(1)}%`;
    const top10Str = top10HolderPct === null ? "unknown" : `${top10HolderPct.toFixed(1)}%`;
    add(
      "concentration",
      severity,
      points,
      `Legacy concentration (driver: ${driver}): largest account ${topStr} (${whaleObs} pts), top-10 accounts ${top10Str} (${top10Obs} pts).`,
    );
  }
  return { concentrationIndeterminate: false };
}

export function scoreMint(facts) {
  const flags = [];
  const gatesFired = [];
  let score = 0;
  const add = (key, severity, points, detail) => {
    score += points;
    flags.push({ key, severity, points, detail });
  };

  // LG-F3: normalise at the scorer boundary. An omitted (undefined)
  // authority means the same as null — unknown, not clean — matching
  // assessConfidence. Non-finite or out-of-range numeric facts are not
  // facts at all: they are treated as unknown (null) and no rule fires
  // on them, instead of silently scoring 0 or rendering as facts.
  const mintAuthorityActive = facts.mintAuthorityActive ?? null;
  const freezeAuthorityActive = facts.freezeAuthorityActive ?? null;
  const validPct = (v) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
  const topHolderPct = validPct(facts.topHolderPct);
  const top10HolderPct = validPct(facts.top10HolderPct);
  // LG2-P2: a holder count is a count — a non-integer (e.g. 24.5) is not
  // a fact and is normalised to unknown, like the LG-F3 pattern, so it
  // can never be rendered or scored as a number of token accounts.
  // (Pro note: the normalised value is retained for fact integrity;
  // §10.2 Class 3 means it is never scored in this frozen core.)
  const holderCount =
    typeof facts.holderCount === "number" && Number.isInteger(facts.holderCount) && facts.holderCount >= 0
      ? facts.holderCount
      : null;
  void holderCount;

  if (mintAuthorityActive === true) {
    // §10.2 Class 1 hard gate: +30 points REMOVED. Mechanically
    // decisive, not probabilistic — returns a BLOCK gate verdict.
    gatesFired.push("mintAuthorityActive");
    add("mint-authority", "gate", 0, "Mint authority is still active: new supply can be created at any time. Hard gate (LaunchGuard Pro §10.2 Class 1): this condition blocks regardless of score and carries no points.");
  } else if (mintAuthorityActive === null) {
    // Delta P-18: unknown never punishes — 0 points; the coverage gap is
    // carried by the data-confidence indicator (assessConfidence).
    add("mint-authority-unknown", "low", 0, "Mint authority status could not be read. Informational only: unknown is not scored; the gap is carried by the data-confidence indicator.");
  }

  if (freezeAuthorityActive === true) {
    // §10.2 Class 1 hard gate: +25 points REMOVED.
    gatesFired.push("freezeAuthorityActive");
    add("freeze-authority", "gate", 0, "Freeze authority is active: holder accounts can be frozen. Hard gate (LaunchGuard Pro §10.2 Class 1): this condition blocks regardless of score and carries no points.");
  } else if (freezeAuthorityActive === null) {
    add("freeze-authority-unknown", "low", 0, "Freeze authority status could not be read. Informational only: unknown is not scored; the gap is carried by the data-confidence indicator.");
  }

  const isFloatMode = Array.isArray(facts.holderClasses);
  const concStatus = isFloatMode
    ? scoreFloatConcentration(facts, add)
    : { ...scoreLegacyConcentration(topHolderPct, top10HolderPct, add), tailIndeterminate: false, creatorConflict: false };

  // Exit-depth component (both modes).
  let exitIndeterminate = false;
  if (facts.exitProbe && facts.exitProbe.complete === true && typeof facts.exitProbe.netOutUsd === "number" && Number.isFinite(facts.exitProbe.netOutUsd)) {
    if (facts.exitProbe.netOutUsd < EXIT_DEPTH_WEAK_THRESHOLD_USD) {
      add(
        "exit-depth-weak",
        "medium",
        10,
        `Verified $1,000 exit returns $${facts.exitProbe.netOutUsd.toFixed(2)} net (below $${EXIT_DEPTH_WEAK_THRESHOLD_USD} threshold).`,
      );
    }
  } else {
    exitIndeterminate = true;
    const skipLegacyFlag = !isFloatMode && facts.exitProbe == null;
    if (!skipLegacyFlag) {
      const reason = facts.exitProbe?.reason ?? "exit probe unavailable or incomplete";
      add("exit-depth-indeterminate", "low", 0, `Exit depth could not be completely verified (${reason}). Informational only (0 points).`);
    }
  }

  // §10.2 Class 3 — raw holder count DEMOTED to a fact only. The free
  // scorer's few-holders (+10) and few-holders-100 (+4) rules are
  // DELETED entirely: holderCount is reported as a fact by callers and
  // produces no flag and no points here, exact or floor alike.

  // --- Token-2022 extension rules -------------------------------------------
  // Facts come from the SAME getAccountInfo jsonParsed response (no extra
  // RPC call), extracted in solana.js. Classic Token-program mints cannot
  // have extensions and get NO extension flags. `hasConfidentialTransfer`
  // is extracted and shown in the facts/report but deliberately NOT scored:
  // confidential transfers are a privacy feature, not a rug signal.
  // (Unchanged in Pro per LAUNCHGUARD_PRO_PREP.md Addendum §A.4: the
  // extension itself earns zero risk points.)
  const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
  if (facts.extensions && typeof facts.extensions === "object") {
    const ext = facts.extensions;
    if (ext.hasPermanentDelegate) {
      // §10.2 Class 1 hard gate: +30 points REMOVED (free history:
      // Delta P-19 had set 25 -> 30).
      gatesFired.push("hasPermanentDelegate");
      add("permanent-delegate", "gate", 0, "A permanent delegate can move tokens out of any holder's account. Hard gate (LaunchGuard Pro §10.2 Class 1): this condition blocks regardless of score and carries no points.");
    }
    if (ext.defaultFrozen) {
      // §10.2 Class 1 hard gate: +25 points REMOVED (free history:
      // Delta P-19 had set 20 -> 25).
      gatesFired.push("defaultFrozen");
      add("default-frozen", "gate", 0, "New token accounts are frozen by default: holders cannot move their tokens unless they are thawed. Hard gate (LaunchGuard Pro §10.2 Class 1): this condition blocks regardless of score and carries no points.");
    }
    if (ext.nonTransferable) {
      // §10.2 Class 1 hard gate: +40 points REMOVED (free history:
      // Delta P-16 had set 15 -> 40).
      gatesFired.push("nonTransferable");
      add("non-transferable", "gate", 0, "Tokens are non-transferable: holders cannot sell or move them. Hard gate (LaunchGuard Pro §10.2 Class 1): this condition blocks regardless of score and carries no points.");
    }
    // Ambiguity A1 (§10.2 silence, coordinator-directed reading):
    // transfer-fee tiered points, transfer-fee-authority (+5) and
    // transfer-hook (+5) are named in no §10.2 class, so their free
    // scoring is KEPT UNCHANGED below.
    if (ext.hasTransferFee) {
      // The EFFECTIVE fee is selected by the current epoch in
      // extractExtensions (the newer schedule once its epoch arrives,
      // otherwise the older one); a differing newer fee whose epoch is
      // still ahead is only scheduled. A configured fee of exactly
      // 0 bps charges nothing, so it stays a visible fact
      // (hasTransferFee) but adds NO flag. When the fee size could not
      // be read at all (null), the flag still fires — unknown is not
      // the same as zero. LG-F6: a fee outside the valid basis-point
      // range (finite integer 0..10000) is not a fee fact either — it
      // is treated as unread (null), never rendered as a percentage.
      const rawBps = ext.effectiveFeeBasisPoints;
      const bps =
        typeof rawBps === "number" && Number.isInteger(rawBps) && rawBps >= 0 && rawBps <= 10000
          ? rawBps
          : null;
      const scheduledBps =
        typeof ext.scheduledFeeBasisPoints === "number" &&
        Number.isInteger(ext.scheduledFeeBasisPoints) &&
        ext.scheduledFeeBasisPoints >= 0 &&
        ext.scheduledFeeBasisPoints <= 10000
          ? ext.scheduledFeeBasisPoints
          : null;
      if (bps !== 0) {
        // Delta P-06: tiered scoring on the EFFECTIVE rate at the frozen
        // representative transfer of 1,000 UI tokens (see solana.js
        // REPRESENTATIVE_TRANSFER_UI): F(x)=min(ceil(x*b/10000), M).
        // GPT §1.4 tiers: <1% +2, 1-<5% +5, 5-<20% +10, 20-<50% +20,
        // >=50% +35. A fee whose size could not be read keeps the
        // historical flat +5 (unknown is not zero, and no tier can be
        // computed). Facts built without an effective-rate field fall
        // back to the configured bps as the rate.
        let points; let severity; let detail;
        if (bps === null) {
          points = 5; severity = "low";
          detail = "Transfers carry a transfer fee set in the mint (fee size could not be read).";
        } else {
          const rateBps =
            typeof ext.effectiveFeeRateBps === "number" && Number.isFinite(ext.effectiveFeeRateBps) && ext.effectiveFeeRateBps >= 0 && ext.effectiveFeeRateBps <= 10000
              ? ext.effectiveFeeRateBps
              : bps;
          if (rateBps < 100) { points = 2; severity = "low"; }
          else if (rateBps < 500) { points = 5; severity = "low"; }
          else if (rateBps < 2000) { points = 10; severity = "medium"; }
          else if (rateBps < 5000) { points = 20; severity = "medium"; }
          else { points = 35; severity = "high"; }
          detail = `Transfers carry a ${(bps / 100).toFixed(2)}% transfer fee (${bps} basis points) set in the mint.`;
          if (rateBps !== bps) {
            detail += ` After the per-transfer cap (maximum fee), the effective fee on a representative transfer of 1,000 tokens is ${(rateBps / 100).toFixed(2)}%.`;
          }
        }
        if (scheduledBps !== null) {
          detail += ` It is scheduled to change to ${(scheduledBps / 100).toFixed(2)}% at epoch ${ext.scheduledFeeEpoch}.`;
        }
        add("transfer-fee", severity, points, detail);
        // Delta P-06: +5 when the fee-config authority is still active
        // (the fee can be changed later), alongside a scored fee flag.
        if (typeof ext.transferFeeConfigAuthority === "string" && ext.transferFeeConfigAuthority.length > 0) {
          add("transfer-fee-authority", "low", 5, "The transfer fee can be changed later: the fee configuration authority is still active.");
        }
      }
      // Delta S-32: a differing scheduled fee is a distinct informational
      // flag (0 points — its points are an owner decision). Corrected
      // wording: the cap on a future fee is 100%, it takes effect from a
      // future epoch, and it is visible in advance in the schedule.
      if (scheduledBps !== null) {
        add("transfer-fee-mutable", "low", 0, `The transfer fee is scheduled to change to ${(scheduledBps / 100).toFixed(2)}% at epoch ${ext.scheduledFeeEpoch}. A fee authority can raise a transfer fee up to 100%; a scheduled change takes effect from a future epoch and is visible in advance in the mint's fee schedule, as this one is. Informational only (0 points).`);
      }
    }
    if (ext.hasTransferHook) {
      add("transfer-hook", "low", 5, "Transfers run custom program logic (transfer hook).");
    }
    // Ambiguity A3 (§10.2 silence, coordinator-directed reading): the
    // free scorer's paired-control-traps floor-at-60 flag is REMOVED.
    // Both of its components (permanent delegate, default-frozen) are
    // individually Class 1 hard gates now, so the floor is redundant
    // and no effect is lost: either gate already returns BLOCK.
    // Ambiguity A2 (§10.2 silence, coordinator-directed reading):
    // transfers-paused is treated as a Class 1 hard gate, replacing
    // the free scorer's floor-at-60 flag (Delta C-39/S-28). A token
    // whose transfers are currently paused cannot be sold at all right
    // now — mechanically decisive like non-transferable. Merely being
    // ABLE to pause (pausableAuthorityActive) stays a fact only.
    if (ext.transfersPaused) {
      gatesFired.push("transfersPaused");
      add("transfers-paused", "gate", 0, "Transfers are currently paused by the mint's pause authority: pausing blocks transfers, mints and burns, so this token cannot be sold at all right now. Hard gate (LaunchGuard Pro ambiguity A2, read from §10.2 Class 1): this condition blocks regardless of score and carries no points.");
    }
    // hasMintCloseAuthority is deliberately NOT scored: a mint can only
    // be closed when its supply is zero, so a close authority cannot
    // directly rug holders. It is surfaced as a fact only (facts table).
  } else if (facts.extensions === null && facts.programId === TOKEN_2022_PROGRAM_ID) {
    // Token-2022 mint whose account could not be parsed: the extension
    // risks above are unknown. This is a 0-point informational flag —
    // the same unparsed account already drives the mint/freeze
    // "unknown" flags, and the coverage gap is carried by the
    // data-confidence indicator (report.js assessConfidence), so scoring
    // it here too would charge one root cause three times.
    add("extensions-unknown", "low", 0, "This is a Token-2022 mint but its account could not be parsed, so its extensions could not be read and extension risks are unknown. Informational only: the coverage impact is carried by the data-confidence indicator, not the score.");
  }

  // --- Liquidity signal -------------------------------------------------------
  // Facts-first and deliberately weak: "not-detected" only means none of
  // the checked venues (Raydium AMM v4, Meteora DLMM, Meteora DAMM v2,
  // Meteora DAMM v1, Orca Whirlpool) had a pool for this mint in the
  // check's query shapes. The token may trade on another DEX, be
  // pre-launch, or sit in a pool layout the queries missed — none of
  // that is proof of a rug, so this is a 0-point informational flag.
  // "detected" and "unknown" add nothing (unknown must never punish a
  // mint for our own RPC failing).
  if (facts.liquidity && facts.liquidity.status === "not-detected") {
    add(
      "no-liquidity-detected",
      "low",
      0,
      "No pool was detected for this mint on the checked venues (Raydium AMM v4, Meteora DLMM, Meteora DAMM v2, Meteora DAMM v1, Orca Whirlpool). This is not proof of a rug: the token may trade on another DEX, be pre-launch, or use a pool the check cannot see.",
    );
  }

  const indeterminateReasons = [];
  if (concStatus.concentrationIndeterminate) indeterminateReasons.push("concentration");
  if (concStatus.tailIndeterminate) indeterminateReasons.push("concentration-tail");
  if (concStatus.creatorConflict) indeterminateReasons.push("creator");
  if (exitIndeterminate) indeterminateReasons.push("exit-depth");
  if (mintAuthorityActive === null || freezeAuthorityActive === null) indeterminateReasons.push("authority");
  if (flags.some((f) => f.key === "extensions-unknown")) indeterminateReasons.push("extensions");
  const determinate = indeterminateReasons.length === 0;

  score = Math.max(0, Math.min(100, score));
  // Delta C-33: the low band is LOWER OBSERVED RISK — the score reports
  // what was observed on-chain, not a guarantee of safety.
  const band = score >= 60 ? "HIGH RISK" : score >= 30 ? "CAUTION" : "LOWER OBSERVED RISK";
  // §10.2 Class 1 + ambiguity A4: the gate verdict is returned ALONGSIDE
  // the numeric score computed from the remaining weighted rules.
  const gate = gatesFired.length > 0 ? "BLOCK" : null;
  return { score, band, flags, gate, gatesFired, determinate, indeterminateReasons };
}

/** One-line human summary used in the UI and in the on-chain memo. */
export function summarize(mintAddress, result) {
  const top = result.flags.slice(0, 2).map((f) => f.key).join(",") || "no major flags";
  return `LaunchGuard ${mintAddress.slice(0, 8)}.. score=${result.score}/100 band=${result.band} flags=${top}`;
}
