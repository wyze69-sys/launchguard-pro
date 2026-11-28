// proscore.js — LaunchGuard Pro layer (solve-and-enhance Item 3, OD-1):
// the Class-2 weighting module that sits ABOVE the frozen core.
//
// The frozen core (risk.js, FREEZE.md) returns { score, band, flags,
// gate, gatesFired } and cannot consume LP-evidence fields. This module
// consumes (a) that frozen output, (b) Step 5 lp.js Class-2 signal
// candidates + Class-3 facts, and (c) Step 4 depth/venues facts, and
// produces an ADDITIVE `proAssessment` section in which every Class-2
// contribution is ITEMISED: signal name, source, weight applied,
// direction, and the evidence it rests on.
//
// Weights come only from PREP §1(a)'s indicative weighting as recorded
// on the lp.js candidates, under §10.2's Class model:
//   - majority of LP in a single plain wallet -> high
//   - active lock expiring within 30 days -> medium
//   - majority incinerator-held or locked beyond 6 months -> risk
//     reduction expressed as absence-of-LP-flags plus a positive fact
//     row (additive-only scoring intact)
// §1(a)/§10.2 assign NO weight to pool origin, so it is carried as a
// fact-only contribution with weight null — never an invented number.
// Deployer-history, funding-cluster and first-slot signals (§10.2
// Class 2, Step 7 deep.js) appear as real itemised contributions when
// the caller supplies them, and as explicit not-available entries
// when they do not — never as fabricated contributions and never as
// silent zero-fills.
//
// Additive-only discipline: this module NEVER subtracts from, rewrites,
// or re-derives the frozen core's score/band/gate. It reports its own
// assessment alongside, and the core result is passed through by value.
// The gate contract v1 is untouched: this is a library module, not
// wired into gate output (see validation/solve-enhance/
// item3-contract-proposal.md).
//
// Boundary discipline: a missing signal produces an explicit
// "not available" contribution entry with NO numeric effect; malformed
// inputs fail typed (ProScoreInputError), never silently.
//
// Presentation: headline strings lead with the result and the benefit
// in plain language; limits and verification detail live in the
// itemised evidence entries below the headline.

export class ProScoreInputError extends TypeError {
  constructor(message) {
    super(`proscore: ${message}`);
    this.name = 'ProScoreInputError';
  }
}

function fail(message) {
  throw new ProScoreInputError(message);
}

// ---------------------------------------------------------------------------
// Input validation (typed failures, never silent)
// ---------------------------------------------------------------------------

function validateCore(core) {
  if (!core || typeof core !== 'object' || Array.isArray(core)) {
    fail('core result (scoreMint output) is required and must be an object');
  }
  if (typeof core.score !== 'number' || !Number.isFinite(core.score) || core.score < 0 || core.score > 100) {
    fail('core.score must be a finite number in [0, 100]');
  }
  if (typeof core.band !== 'string' || !core.band) fail('core.band must be a non-empty string');
  if (!Array.isArray(core.flags)) fail('core.flags must be an array');
  for (const f of core.flags) {
    if (!f || typeof f !== 'object' || Array.isArray(f) || typeof f.key !== 'string' || !f.key) {
      fail('every core flag must be an object carrying a string key (the scoreMint flag shape)');
    }
  }
  if (core.gate !== null && core.gate !== 'BLOCK') fail('core.gate must be "BLOCK" or null');
  if (!Array.isArray(core.gatesFired)) fail('core.gatesFired must be an array');
  for (const g of core.gatesFired) {
    if (typeof g !== 'string') fail('every core.gatesFired entry must be a string (the scoreMint gate-key shape)');
  }
  return core;
}

function validateLpEvidence(lp) {
  if (lp === null || lp === undefined) return null;
  if (typeof lp !== 'object' || Array.isArray(lp)) fail('lpEvidence must be an object or null');
  if (lp.kind !== 'lp-evidence') fail('lpEvidence.kind must be "lp-evidence" (the lp.js result shape)');
  if (typeof lp.applicable !== 'boolean') fail('lpEvidence.applicable must be a boolean');
  if (lp.applicable) {
    if (!Array.isArray(lp.signalCandidates)) fail('lpEvidence.signalCandidates must be an array');
    if (!Array.isArray(lp.facts)) fail('lpEvidence.facts must be an array');
  }
  // Element validation applies whenever the arrays are present, on both
  // the applicable and the not-applicable path (both loops below iterate
  // lp.facts): a malformed element must fail typed, never crash untyped
  // or be silently mangled into the itemised facts.
  if (lp.signalCandidates !== undefined && lp.signalCandidates !== null) {
    if (!Array.isArray(lp.signalCandidates)) fail('lpEvidence.signalCandidates must be an array');
    for (const c of lp.signalCandidates) {
      if (!c || typeof c !== 'object' || Array.isArray(c) || typeof c.key !== 'string' || !c.key) fail('every lpEvidence signal candidate must carry a string key');
      if (c.indicativeWeight !== 'high' && c.indicativeWeight !== 'medium' && c.indicativeWeight !== null && c.indicativeWeight !== undefined) {
        fail(`signal candidate ${c.key} carries an indicativeWeight outside the §1(a) vocabulary (high | medium | null)`);
      }
      // Sub-object fields consumed by candidateContribution(): weightSource
      // is interpolated into the note, weightNote becomes the note, and
      // evidence is carried as the contribution evidence object.
      if (c.weightSource !== undefined && c.weightSource !== null && typeof c.weightSource !== 'string') {
        fail(`signal candidate ${c.key} weightSource must be a string or null (it is interpolated into the contribution note)`);
      }
      if (c.weightNote !== undefined && c.weightNote !== null && typeof c.weightNote !== 'string') {
        fail(`signal candidate ${c.key} weightNote must be a string or null (it becomes the contribution note)`);
      }
      if (c.evidence !== undefined && c.evidence !== null && (typeof c.evidence !== 'object' || Array.isArray(c.evidence))) {
        fail(`signal candidate ${c.key} evidence must be an object or null (the lp.js candidate evidence shape)`);
      }
    }
  }
  // Scalar/sub-object fields interpolated into prose or carried as figures
  // below: a malformed one must fail typed, never leak "undefined"/raw
  // values into a note, an evidence figure, or the headline.
  if (lp.reason !== undefined && lp.reason !== null && typeof lp.reason !== 'string') {
    fail('lpEvidence.reason must be a string or null (it is interpolated into the not-available reason)');
  }
  if (lp.venue !== undefined && lp.venue !== null && typeof lp.venue !== 'string') {
    fail('lpEvidence.venue must be a string or null (the lp.js venue shape)');
  }
  if (lp.poolOrigin !== undefined && lp.poolOrigin !== null) {
    if (typeof lp.poolOrigin !== 'object' || Array.isArray(lp.poolOrigin)) fail('lpEvidence.poolOrigin must be an object or null (the lp.js poolOrigin shape)');
    if (lp.poolOrigin.value !== undefined && lp.poolOrigin.value !== null && typeof lp.poolOrigin.value !== 'string') {
      fail('lpEvidence.poolOrigin.value must be a string or null (it is carried as the pool-origin evidence figure)');
    }
  }
  if (lp.riskReduction !== undefined && lp.riskReduction !== null) {
    const rr = lp.riskReduction;
    if (typeof rr !== 'object' || Array.isArray(rr)) fail('lpEvidence.riskReduction must be an object or null (the lp.js riskReduction shape)');
    if (rr.applies !== undefined && typeof rr.applies !== 'boolean') fail('lpEvidence.riskReduction.applies must be a boolean');
    if (rr.applies) {
      // combinedPercent is interpolated into the headline; the raw fields
      // and expression are carried as the contribution evidence figures.
      for (const field of ['incineratorRaw', 'longLockedRaw', 'combinedPercent', 'expression']) {
        if (typeof rr[field] !== 'string') fail(`lpEvidence.riskReduction.${field} must be a string when riskReduction applies (the lp.js riskReduction shape)`);
      }
    }
  }
  if (lp.withdrawalControl !== undefined && lp.withdrawalControl !== null) {
    if (typeof lp.withdrawalControl !== 'object' || Array.isArray(lp.withdrawalControl)) fail('lpEvidence.withdrawalControl must be an object or null (the lp.js withdrawalControl shape)');
    if (lp.withdrawalControl.assessment !== undefined && lp.withdrawalControl.assessment !== null && typeof lp.withdrawalControl.assessment !== 'string') {
      fail('lpEvidence.withdrawalControl.assessment must be a string or null (it is carried as contribution evidence)');
    }
  }
  if (lp.buckets !== undefined && lp.buckets !== null) {
    if (typeof lp.buckets !== 'object' || Array.isArray(lp.buckets)) fail('lpEvidence.buckets must be an object or null (the lp.js buckets shape)');
    for (const bucketName of ['incineratorHeld', 'locked', 'unclassified']) {
      const b = lp.buckets[bucketName];
      if (b === undefined || b === null) continue;
      if (typeof b !== 'object' || Array.isArray(b)) fail(`lpEvidence.buckets.${bucketName} must be an object or null (the lp.js bucket shape)`);
      if (b.percent !== undefined && b.percent !== null && typeof b.percent !== 'string') {
        fail(`lpEvidence.buckets.${bucketName}.percent must be a string or null (it is carried as contribution evidence)`);
      }
    }
    const locks = lp.buckets.locked?.locks;
    if (locks !== undefined && locks !== null && !Array.isArray(locks)) {
      fail('lpEvidence.buckets.locked.locks must be an array (its length is reported as the active-lock count)');
    }
  }
  if (lp.facts !== undefined && lp.facts !== null) {
    if (!Array.isArray(lp.facts)) fail('lpEvidence.facts must be an array');
    for (const f of lp.facts) {
      if (!f || typeof f !== 'object' || Array.isArray(f) || typeof f.key !== 'string' || !f.key || typeof f.text !== 'string') {
        fail('every lpEvidence fact must be an object carrying a string key and a string text (the lp.js fact shape)');
      }
    }
  }
  return lp;
}

function validateDeepSignals(deep) {
  if (deep === null || deep === undefined) return null;
  if (typeof deep !== 'object' || Array.isArray(deep)) fail('deepSignals must be an object or null');
  for (const [field, kind] of [
    ['fundingCluster', 'shared-funding-report'],
    ['creatorFacts', 'creator-facts'],
    ['firstSlot', 'first-slot-concentration'],
  ]) {
    const v = deep[field];
    if (v === null || v === undefined) continue;
    if (typeof v !== 'object' || Array.isArray(v)) fail(`deepSignals.${field} must be an object or null`);
    if (v.kind !== undefined && v.kind !== kind) fail(`deepSignals.${field}.kind must be "${kind}" (the deep.js result shape)`);
    const cand = v.signalCandidate;
    if ((cand === undefined || cand === null) && v.status === 'not-available') {
      if (typeof v.reason !== 'string' || !v.reason.trim()) {
        fail(`deepSignals.${field}.reason must be a non-empty string when status is "not-available" (it becomes the not-available note)`);
      }
    } else {
      if (!cand || typeof cand !== 'object' || Array.isArray(cand)) fail(`deepSignals.${field} must carry a signalCandidate (deep.js result shape)`);
      if (cand.weight !== 'high' && cand.weight !== 'medium' && cand.weight !== null && cand.weight !== undefined) {
        fail(`deepSignals.${field} signal candidate carries a weight outside the §1(a) vocabulary (high | medium | null)`);
      }
      if (cand.evidence !== undefined && cand.evidence !== null && (typeof cand.evidence !== 'object' || Array.isArray(cand.evidence))) {
        fail(`deepSignals.${field} signal candidate evidence must be an object or null (it is spread into the contribution evidence)`);
      }
      // Sub-object fields consumed by deepContribution(): weightNote is
      // interpolated into the note, reason becomes the note, and coverage
      // is carried into the contribution evidence.
      if (cand.weightNote !== undefined && cand.weightNote !== null && typeof cand.weightNote !== 'string') {
        fail(`deepSignals.${field} signal candidate weightNote must be a string or null (it is interpolated into the contribution note)`);
      }
      if (v.reason !== undefined && v.reason !== null && typeof v.reason !== 'string') {
        fail(`deepSignals.${field}.reason must be a string or null (it becomes the not-available note)`);
      }
    }
    if (v.coverage !== undefined && v.coverage !== null && (typeof v.coverage !== 'object' || Array.isArray(v.coverage))) {
      fail(`deepSignals.${field}.coverage must be an object or null (it is carried into the contribution evidence)`);
    }
    if (field === 'fundingCluster' && v.groups !== undefined && v.groups !== null) {
      if (!Array.isArray(v.groups)) fail('deepSignals.fundingCluster.groups must be an array');
      for (const g of v.groups) {
        if (!g || typeof g !== 'object' || Array.isArray(g)) {
          fail('every deepSignals.fundingCluster group must be an object (the deep.js shared-funding group shape)');
        }
        // sharePct, funder and ownersFunded are interpolated into the
        // shared-funding fact prose: validate their types, never let a
        // missing/wrong-typed field leak "undefined" into the text.
        // sharePct may be null (deep.js pctOf returns null when supply
        // is unknown; the prose then says "an unknown share").
        if (typeof g.funder !== 'string' || !g.funder) {
          fail('every deepSignals.fundingCluster group must carry a non-empty string funder (the deep.js shared-funding group shape)');
        }
        if (typeof g.ownersFunded !== 'number' || !Number.isFinite(g.ownersFunded)) {
          fail('every deepSignals.fundingCluster group must carry a finite number ownersFunded (the deep.js shared-funding group shape)');
        }
        if (g.sharePct !== null && (typeof g.sharePct !== 'number' || !Number.isFinite(g.sharePct))) {
          fail('every deepSignals.fundingCluster group sharePct must be a finite number or null (the deep.js shared-funding group shape)');
        }
      }
    }
    if (field === 'creatorFacts' && v.observedLaunches !== undefined && v.observedLaunches !== null) {
      // observedLaunches.summary becomes a fact row's text verbatim.
      if (typeof v.observedLaunches !== 'object' || Array.isArray(v.observedLaunches) || typeof v.observedLaunches.summary !== 'string') {
        fail('deepSignals.creatorFacts.observedLaunches must be an object carrying a string summary (the deep.js creator-facts shape)');
      }
    }
  }
  return deep;
}

function deepContribution(signal, source, deepResult, notAvailableReason) {
  if (!deepResult) return notAvailable(signal, source, notAvailableReason);
  const cand = deepResult.signalCandidate;
  if (!cand && deepResult.status === NOT_AVAILABLE) {
    return notAvailable(signal, source, deepResult.reason);
  }
  const weight = cand.weight ?? null;
  const truncated = Boolean(deepResult.coverage?.truncated || deepResult.coverage?.truncatedOwners);
  return {
    signal,
    source,
    status: cand.status === 'not-available' ? NOT_AVAILABLE : weight !== null ? 'applied' : 'fact-only',
    weight,
    direction: weight !== null ? 'increases-risk' : 'none',
    numericEffect: 'none',
    evidence: {
      ...(cand.evidence ?? {}),
      coverage: deepResult.coverage ?? null,
      truncated,
    },
    note:
      cand.status === 'not-available'
        ? (deepResult.reason ?? 'This deep signal could not be evaluated for this mint. Recorded as not available; it contributes nothing.')
        : truncated
          ? weight === null
            ? `${cand.weightNote ?? ''} Coverage is truncated: this fact-only signal carries no numeric/level weight and applies only within the walked history coverage.`.trim()
            : `${cand.weightNote ?? ''} Coverage is truncated: this signal is carried with its coverage rather than omitted, per §10.2 — a cluster or history computed from truncated history weighs less via confidence, never silently at full strength.`.trim()
          : (cand.weightNote ?? 'Deep signal evaluated; carried with its coverage attached (§10.2).'),
  };
}

function validateVenues(venues) {
  if (venues === null || venues === undefined) return null;
  if (typeof venues !== 'object' || Array.isArray(venues)) fail('venues must be an object or null');
  if (venues.pools !== undefined && !Array.isArray(venues.pools)) fail('venues.pools must be an array');
  // Pool elements without a depth sub-object are skipped by the depth
  // loop (audited in repair L6, unchanged). A pool that DOES carry a
  // depth has its fields copied into a pool-depth fact row and its
  // label/venue/poolAddress interpolated into the row text, so the
  // depth sub-object's field types are validated here: a malformed
  // depth must fail typed, never emit a null-filled or raw-typed row.
  for (const pool of venues.pools ?? []) {
    if (!pool || typeof pool !== 'object' || Array.isArray(pool)) continue;
    const findings = pool.findings;
    if (findings !== undefined && findings !== null && (typeof findings !== 'object' || Array.isArray(findings))) {
      fail('every venues pool findings must be an object or null (the venues.js pool shape)');
    }
    const usable = findings?.usableLiquidity;
    if (usable !== undefined && usable !== null && (typeof usable !== 'object' || Array.isArray(usable))) {
      fail('every venues pool findings.usableLiquidity must be an object or null (the venues.js pool shape)');
    }
    const depth = usable?.depth;
    if (depth === undefined || depth === null) continue;
    if (typeof depth !== 'object' || Array.isArray(depth)) {
      fail('every venues pool depth must be an object or null (the depth.js depth shape)');
    }
    // R-2b (pass 2): the four fields the pool-depth row consumes must be
    // PRESENT when a depth object is present. depth.js emits all four on
    // every return path (values legitimately null when USD is unknown),
    // so an absent field is malformed input, never a producer shape —
    // the sibling sites (funding group, riskReduction) already throw on
    // missing fields. Without this, a present-but-empty/partial depth
    // passed the !== undefined type checks below and the builder
    // null-filled the row, asserting nothing while looking like data.
    for (const field of ['depthUsd', 'depthSol', 'usdStatus', 'label']) {
      if (depth[field] === undefined) {
        fail(`every venues pool depth.${field} must be present (finite number or null for depthUsd/depthSol, string or null for usdStatus/label; the depth.js depth shape emits all four fields, values null when unknown)`);
      }
    }
    for (const field of ['depthUsd', 'depthSol']) {
      if (depth[field] !== undefined && depth[field] !== null && (typeof depth[field] !== 'number' || !Number.isFinite(depth[field]))) {
        fail(`every venues pool depth.${field} must be a finite number or null (the depth.js depth shape)`);
      }
    }
    for (const field of ['usdStatus', 'label']) {
      if (depth[field] !== undefined && depth[field] !== null && typeof depth[field] !== 'string') {
        fail(`every venues pool depth.${field} must be a string or null (the depth.js depth shape)`);
      }
    }
    if (pool.venue !== undefined && pool.venue !== null && typeof pool.venue !== 'string') {
      fail('every venues pool with a depth must carry a string venue or null (it is interpolated into the depth fact text)');
    }
    if (pool.poolAddress !== undefined && pool.poolAddress !== null && typeof pool.poolAddress !== 'string') {
      fail('every venues pool with a depth must carry a string poolAddress or null (it is interpolated into the depth fact text)');
    }
  }
  return venues;
}

// ---------------------------------------------------------------------------
// Contribution builders
// ---------------------------------------------------------------------------

const NOT_AVAILABLE = 'not-available';

function notAvailable(signal, source, reason) {
  return {
    signal,
    source,
    status: NOT_AVAILABLE,
    weight: null,
    direction: 'none',
    numericEffect: 'none',
    evidence: null,
    note: reason,
  };
}

function candidateContribution(candidate, source) {
  const weight = candidate.indicativeWeight ?? null;
  return {
    signal: candidate.key,
    source,
    status: weight === null ? 'fact-only' : 'applied',
    weight,
    direction: weight === null ? 'none' : 'increases-risk',
    numericEffect: 'none', // additive-only: contributions never move the frozen core score
    evidence: candidate.evidence ?? null,
    note:
      weight === null
        ? (candidate.weightNote ??
          '§10.2 names this a Class-2 signal input but §1(a) assigns it no weight; carried as a fact, no weight invented.')
        : `Weight from ${candidate.weightSource ?? 'PREP §1(a) indicative weighting, recorded on the lp.js signal candidate'}.`,
  };
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

/**
 * Build the additive Pro assessment.
 *
 * @param {object} input
 * @param {object} input.core        frozen scoreMint result { score, band, flags, gate, gatesFired }
 * @param {object|null} [input.lpEvidence]  lp.js result (classifyLpEvidence / fetchLpEvidence), or null
 * @param {object|null} [input.venues]      scanVenues result (or { pools: [...] }), or null
 * @returns {{ proAssessment: object }}
 */
export function buildProAssessment(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('an input object { core, lpEvidence?, venues? } is required');
  }
  const core = validateCore(input.core);
  const lp = validateLpEvidence(input.lpEvidence ?? null);
  const venues = validateVenues(input.venues ?? null);
  const deep = validateDeepSignals(input.deepSignals ?? null);

  const contributions = [];
  const facts = [];

  // --- LP-control / pool-origin Class-2 signals (Step 5 lp.js) -----------
  const lpSource = 'step5 lp.js (§1(a) indicative weighting, §10.2 Class 2)';
  if (lp === null) {
    contributions.push(
      notAvailable('lp-majority-single-plain-wallet', lpSource, 'LP evidence was not supplied for this mint, so this signal could not be evaluated. Recorded as not available; it contributes nothing and hides nothing.'),
      notAvailable('lp-lock-expiring-within-30-days', lpSource, 'LP evidence was not supplied for this mint, so this signal could not be evaluated. Recorded as not available; it contributes nothing and hides nothing.'),
      notAvailable('lp-majority-burned-or-long-locked', lpSource, 'LP evidence was not supplied for this mint, so the risk-reduction check could not be evaluated. Recorded as not available.'),
      notAvailable('pool-origin', lpSource, 'LP evidence was not supplied for this mint, so pool origin is not available.'),
    );
  } else if (!lp.applicable) {
    const reason = `LP burn/lock analysis is ${lp.reason ?? 'not applicable for this venue'}, so LP-control signals are not available for this pool. Recorded as not available; no LP percentage is reported.`;
    contributions.push(
      notAvailable('lp-majority-single-plain-wallet', lpSource, reason),
      notAvailable('lp-lock-expiring-within-30-days', lpSource, reason),
      notAvailable('lp-majority-burned-or-long-locked', lpSource, reason),
    );
    contributions.push({
      signal: 'pool-origin',
      source: lpSource,
      status: 'fact-only',
      weight: null,
      direction: 'none',
      numericEffect: 'none',
      evidence: { poolOrigin: lp.poolOrigin?.value ?? 'unknown', venue: lp.venue ?? null },
      note: 'Pool origin is a first-class Class-2 signal input (§10.2); §1(a) assigns it no weight, so it is carried as a fact.',
    });
    for (const f of lp.facts ?? []) facts.push({ key: f.key, class: 3, text: f.text, source: lpSource });
  } else {
    const byKey = new Map(lp.signalCandidates.map((c) => [c.key, c]));

    // Majority of LP in a single plain wallet -> high (§1(a)).
    const majority = byKey.get('lp-majority-single-plain-wallet');
    contributions.push(
      majority
        ? candidateContribution(majority, lpSource)
        : {
            signal: 'lp-majority-single-plain-wallet',
            source: lpSource,
            status: 'evaluated-no-signal',
            weight: null,
            direction: 'none',
            numericEffect: 'none',
            evidence: { withdrawalControl: lp.withdrawalControl?.assessment ?? null },
            note: 'LP evidence was evaluated and no single plain wallet holds a majority of LP supply, so the §1(a) high-weight signal does not fire.',
          },
    );

    // Active lock expiring within 30 days -> medium (§1(a)).
    const expiring = byKey.get('lp-lock-expiring-within-30-days');
    contributions.push(
      expiring
        ? candidateContribution(expiring, lpSource)
        : {
            signal: 'lp-lock-expiring-within-30-days',
            source: lpSource,
            status: 'evaluated-no-signal',
            weight: null,
            direction: 'none',
            numericEffect: 'none',
            evidence: { activeLocks: (lp.buckets?.locked?.locks ?? []).length },
            note: 'LP evidence was evaluated and no active lock expires within 30 days, so the §1(a) medium-weight signal does not fire.',
          },
    );

    // Majority incinerator-held or locked beyond 6 months -> risk
    // reduction as absence-of-LP-flags plus a positive fact row (§1(a)).
    if (lp.riskReduction?.applies) {
      contributions.push({
        signal: 'lp-majority-burned-or-long-locked',
        source: lpSource,
        status: 'risk-reduction',
        weight: null,
        direction: 'reduces-risk',
        numericEffect: 'none',
        evidence: {
          incineratorRaw: lp.riskReduction.incineratorRaw,
          longLockedRaw: lp.riskReduction.longLockedRaw,
          combinedPercent: lp.riskReduction.combinedPercent,
          expression: lp.riskReduction.expression,
        },
        note: 'Risk reduction is expressed as the absence of LP flags plus the positive fact row below (§1(a)); additive-only scoring stays intact and no points are subtracted anywhere.',
      });
    } else {
      contributions.push({
        signal: 'lp-majority-burned-or-long-locked',
        source: lpSource,
        status: 'evaluated-no-signal',
        weight: null,
        direction: 'none',
        numericEffect: 'none',
        evidence: {
          incineratorPercent: lp.buckets?.incineratorHeld?.percent ?? null,
          lockedPercent: lp.buckets?.locked?.percent ?? null,
        },
        note: 'LP evidence was evaluated and the majority of LP supply is neither incinerator-held nor locked beyond 6 months, so no risk-reduction row applies.',
      });
    }

    // Pool origin: Class-2 input, no §1(a) weight (weight stays null).
    const originCandidate = byKey.get('pool-origin-direct-creation');
    if (originCandidate) {
      contributions.push(candidateContribution(originCandidate, lpSource));
    } else {
      contributions.push({
        signal: 'pool-origin',
        source: lpSource,
        status: 'fact-only',
        weight: null,
        direction: 'none',
        numericEffect: 'none',
        evidence: { poolOrigin: lp.poolOrigin?.value ?? 'unknown' },
        note: 'Pool origin is a first-class Class-2 signal input (§10.2); §1(a) assigns it no weight, so it is carried as a fact.',
      });
    }

    for (const f of lp.facts ?? []) facts.push({ key: f.key, class: 3, text: f.text, source: lpSource });
  }

  // --- §10.2 Class-2 deep signals (Step 7: U4 deployer history, U3
  // funding clusters, U6 first-slot concentration). When the deep
  // signals are supplied they replace the not-available entries with
  // real itemised contributions in the same shape/status vocabulary;
  // when they are absent the not-available entries stay — never a
  // silent zero-fill, never a crash.
  contributions.push(
    deepContribution(
      'deployer-history',
      'step7 deep.js U4 creator facts (§10.2 Class 2, strongest published signal)',
      deep?.creatorFacts ?? null,
      'Deployer-history evidence is not built yet for this mint: no deep scan supplied it. Recorded as not available rather than fabricated; it contributes nothing.',
    ),
    deepContribution(
      'funding-linked-cluster-share',
      'step7 deep.js U3 shared-funding report (§10.2 Class 2)',
      deep?.fundingCluster ?? null,
      'Funding-cluster evidence is not built yet for this mint: no deep scan supplied it. Recorded as not available rather than fabricated; it contributes nothing.',
    ),
    deepContribution(
      'first-slot-buyer-concentration',
      'step7 deep.js U6 first-slot concentration (§9 U6, pump.fun only)',
      deep?.firstSlot ?? null,
      'First-slot concentration evidence was not supplied for this mint (run a deep scan to build it). Recorded as not available rather than fabricated; it contributes nothing.',
    ),
  );
  // Deep-signal fact rows ride in facts (Class 3 surface for the
  // itemised evidence beneath the contributions).
  if (deep?.fundingCluster?.groups?.length) {
    for (const g of deep.fundingCluster.groups) {
      const scopeClause = g.truncated
        ? ' Walk coverage was truncated, so this reflects the earliest funder observed within the walked window only (not verified as true earliest).'
        : '';
      facts.push({
        key: 'shared-funding-group',
        class: 3,
        text: `Owners of ${g.sharePct ?? 'an unknown share'}% of supply share earliest observed funder ${g.funder} (funded ${g.ownersFunded} of the top-holder owners). Shared funding is evidence of a relationship, not proof of coordination.${scopeClause}`,
        source: 'step7 deep.js U3 shared-funding report',
      });
    }
  }
  if (deep?.creatorFacts?.applicable && deep.creatorFacts.observedLaunches) {
    facts.push({
      key: 'creator-observed-launches',
      class: 3,
      text: deep.creatorFacts.observedLaunches.summary,
      source: 'step7 deep.js U4 creator facts',
    });
  }

  // --- Step 4 depth/venues facts (Class 3: facts only, never weighted) --
  const depthFacts = [];
  if (venues !== null) {
    for (const pool of venues.pools ?? []) {
      const depth = pool?.findings?.usableLiquidity?.depth;
      if (!depth) continue;
      depthFacts.push({
        key: 'pool-depth',
        class: 3,
        venue: pool.venue ?? null,
        pool: pool.poolAddress ?? null,
        depthUsd: depth.depthUsd ?? null,
        depthSol: depth.depthSol ?? null,
        usdStatus: depth.usdStatus ?? null,
        label: depth.label ?? null,
        text: `Depth (${pool.venue ?? 'unknown venue'} pool ${pool.poolAddress ?? 'unknown'}): ${depth.label ?? 'no depth label recorded'}.`,
        source: 'step4 venues.js/depth.js (§10.2 Class 3 fact)',
      });
    }
  }
  facts.push(...depthFacts);

  // --- Assessment + headline (result/benefit first) ----------------------
  const applied = contributions.filter((c) => c.status === 'applied');
  const lpApplied = applied.filter((c) => c.source === lpSource);
  const deepApplied = applied.filter((c) => c.source !== lpSource);
  const maxWeightOf = (list) => (
    list.some((c) => c.weight === 'high')
      ? 'high'
      : list.some((c) => c.weight === 'medium')
        ? 'medium'
        : null
  );
  const highestWeight = maxWeightOf(applied);
  const lpHighestWeight = maxWeightOf(lpApplied);
  const deepHighestWeight = maxWeightOf(deepApplied);
  const riskReduction = contributions.find((c) => c.status === 'risk-reduction') ?? null;
  const notAvailableCount = contributions.filter((c) => c.status === NOT_AVAILABLE).length;

  let headline;
  if (lpHighestWeight === 'high') {
    headline =
      'Pro LP-control check found a high-weight warning the core score does not price in: one plain wallet holds the majority of this pool\u2019s LP and can pull its liquidity at will.';
  } else if (lpHighestWeight === 'medium') {
    headline =
      'Pro LP-control check found a medium-weight warning the core score does not price in: an LP lock on this pool expires within 30 days.';
  } else if (deepHighestWeight) {
    const weightedSignals = deepApplied
      .filter((c) => c.weight === deepHighestWeight)
      .map((c) => c.signal)
      .join(', ');
    headline =
      `Pro deep-signal check found a ${deepHighestWeight}-weight warning (${weightedSignals}) on top of the core score; itemised signal coverage is listed below.`;
  } else if (riskReduction) {
    const hasLongLocks = (() => {
      try {
        return BigInt(riskReduction.evidence.longLockedRaw ?? '0') > 0n;
      } catch {
        return false;
      }
    })();
    headline = hasLongLocks
      ? `Pro LP-control check strengthens this result: ${riskReduction.evidence.combinedPercent}% of LP supply is incinerator-held or locked beyond 6 months, so no single party can pull the majority of this pool\u2019s liquidity while these locks remain active.`
      : `Pro LP-control check strengthens this result: ${riskReduction.evidence.combinedPercent}% of LP supply is incinerator-held (irrecoverable), so no single party can pull the majority of this pool\u2019s liquidity.`;
  } else if (lp !== null && lp.applicable) {
    const unclassPctStr = lp.buckets?.unclassified?.percent ?? null;
    const unclassNum = unclassPctStr === null ? null : Number(unclassPctStr);
    if (unclassNum !== null && Number.isFinite(unclassNum) && unclassNum === 0) {
      headline =
        'Pro LP-control check adds full LP coverage on top of the core score: no LP-control warning signals found in the evidence evaluated.';
    } else if (unclassNum !== null && Number.isFinite(unclassNum) && unclassNum > 0) {
      const classifiedPct = Math.max(0, 100 - unclassNum).toFixed(2);
      headline =
        `Pro LP-control check evaluated ${classifiedPct}% classified LP supply (${unclassPctStr}% unclassified): no LP-control warning signals found in the classified portion; the unclassified share is unverified.`;
    } else {
      headline =
        'Pro LP-control check found no LP-control warning signals in the evidence evaluated (unclassified LP share not reported).';
    }
  } else {
    headline =
      'Pro assessment adds the itemised Class-2 signal coverage on top of the core score; each signal\u2019s availability is listed entry by entry below.';
  }

  return {
    proAssessment: {
      kind: 'pro-assessment',
      version: 1,
      headline,
      coreScore: {
        score: core.score,
        band: core.band,
        gate: core.gate,
        gatesFired: [...core.gatesFired],
        flags: core.flags.map((f) => ({ ...f })),
      },
      coreScoreUnchanged: true,
      scoreAdjustment: null,
      assessment: {
        lpControlRisk: lpHighestWeight ?? (riskReduction ? 'reduced' : lp !== null && lp.applicable ? 'none-observed' : 'unknown'),
        highestAppliedWeight: highestWeight,
        riskReductionApplies: Boolean(riskReduction),
        appliedContributionCount: applied.length,
        notAvailableCount,
      },
      contributions,
      facts,
    },
  };
}
