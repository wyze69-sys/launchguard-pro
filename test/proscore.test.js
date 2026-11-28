// Item 3 (OD-1) tests: proscore.js — the Pro-layer Class-2 weighting
// module above the frozen core. Offline; fixtures are built with the
// REAL frozen scoreMint and the REAL lp.js classifier so the shapes
// under test are the shapes production produces.
import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreMint } from '../src/lib/risk.js';
import { classifyLpEvidence, INCINERATOR_ADDRESS } from '../src/lib/venues/lp.js';
import { buildProAssessment, ProScoreInputError } from '../src/lib/scoring/proscore.js';

const WSOL = 'So11111111111111111111111111111111111111112';
const PLAIN_OWNER = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'; // on-curve wallet address used as a plain holder

function cleanCore() {
  return scoreMint({
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    topHolderPct: 5,
    top10HolderPct: 20,
    holderCount: 500,
    supplyUi: 1_000_000,
    liquidity: { status: 'detected' },
  });
}

function lpMajorityPlain() {
  return classifyLpEvidence({
    venue: 'raydium-amm-v4',
    pool: 'Pool111111111111111111111111111111111111111',
    lpMint: 'LpMint1111111111111111111111111111111111111',
    supplyRaw: 1000n,
    nowSeconds: 1_800_000_000,
    poolOrigin: 'direct-pool-creation',
    accounts: [{ address: 'AcctA11111111111111111111111111111111111111', owner: PLAIN_OWNER, amountRaw: 600n }],
    escrows: [],
  });
}

function lpMajorityBurned() {
  return classifyLpEvidence({
    venue: 'raydium-amm-v4',
    pool: 'Pool111111111111111111111111111111111111111',
    lpMint: 'LpMint1111111111111111111111111111111111111',
    supplyRaw: 1000n,
    nowSeconds: 1_800_000_000,
    poolOrigin: 'bonding-curve-graduation',
    accounts: [{ address: 'AcctB11111111111111111111111111111111111111', owner: INCINERATOR_ADDRESS, amountRaw: 700n }],
    escrows: [],
  });
}

// lp.js-shaped result with an active lock expiring within 30 days
// (the candidate shape is exactly what classifyLpEvidence emits).
function lpLockExpiring() {
  const base = lpMajorityBurned();
  return {
    ...base,
    riskReduction: null,
    signalCandidates: [
      {
        key: 'lp-lock-expiring-within-30-days',
        class: 2,
        indicativeWeight: 'medium',
        weightSource: 'PREP §1(a) indicative weighting: "lock expiring within 30 days → medium"',
        evidence: { escrow: 'Escrow111111111111111111111111111111111111', finalUnlockTime: 1_800_100_000, unlocksInSeconds: 100_000 },
      },
    ],
  };
}

test('proscore: majority plain wallet -> itemised HIGH contribution, core score untouched', () => {
  const core = cleanCore();
  const before = structuredClone(core);
  const { proAssessment } = buildProAssessment({ core, lpEvidence: lpMajorityPlain() });
  const c = proAssessment.contributions.find((x) => x.signal === 'lp-majority-single-plain-wallet');
  assert.equal(c.status, 'applied');
  assert.equal(c.weight, 'high');
  assert.equal(c.direction, 'increases-risk');
  assert.equal(c.numericEffect, 'none');
  assert.ok(c.source.includes('lp.js'));
  assert.equal(c.evidence.owner, PLAIN_OWNER);
  assert.equal(proAssessment.assessment.lpControlRisk, 'high');
  assert.equal(proAssessment.assessment.highestAppliedWeight, 'high');
  // Additive-only: the frozen core result is passed through unchanged.
  assert.equal(proAssessment.coreScoreUnchanged, true);
  assert.equal(proAssessment.scoreAdjustment, null);
  assert.equal(proAssessment.coreScore.score, before.score);
  assert.equal(proAssessment.coreScore.band, before.band);
  assert.deepEqual(core, before, 'input core object must not be mutated');
  assert.match(proAssessment.headline, /high-weight warning/);
});

test('proscore: lock expiring within 30 days -> itemised MEDIUM contribution', () => {
  const { proAssessment } = buildProAssessment({ core: cleanCore(), lpEvidence: lpLockExpiring() });
  const c = proAssessment.contributions.find((x) => x.signal === 'lp-lock-expiring-within-30-days');
  assert.equal(c.status, 'applied');
  assert.equal(c.weight, 'medium');
  assert.equal(c.evidence.escrow, 'Escrow111111111111111111111111111111111111');
  assert.equal(proAssessment.assessment.lpControlRisk, 'medium');
  assert.match(proAssessment.headline, /medium-weight warning/);
});

test('proscore: majority incinerator-held -> risk-reduction entry + positive fact, no points anywhere', () => {
  const { proAssessment } = buildProAssessment({ core: cleanCore(), lpEvidence: lpMajorityBurned() });
  const c = proAssessment.contributions.find((x) => x.signal === 'lp-majority-burned-or-long-locked');
  assert.equal(c.status, 'risk-reduction');
  assert.equal(c.direction, 'reduces-risk');
  assert.equal(c.weight, null, 'risk reduction carries no invented weight');
  assert.equal(c.evidence.expression, 'absence-of-lp-flags-plus-positive-fact');
  assert.ok(proAssessment.facts.some((f) => f.key === 'lp-majority-burned-or-long-locked'));
  assert.equal(proAssessment.assessment.riskReductionApplies, true);
  assert.match(proAssessment.headline, /strengthens this result/);
  for (const x of proAssessment.contributions) assert.equal(x.numericEffect, 'none');
});

test('proscore: pool origin direct creation -> fact-only contribution, weight stays null (none invented)', () => {
  const { proAssessment } = buildProAssessment({ core: cleanCore(), lpEvidence: lpMajorityPlain() });
  const c = proAssessment.contributions.find((x) => x.signal === 'pool-origin-direct-creation');
  assert.equal(c.status, 'fact-only');
  assert.equal(c.weight, null);
  assert.equal(c.evidence.poolOrigin, 'direct-pool-creation');
});

test('proscore: missing lpEvidence -> explicit not-available entries, no crash, no numeric effect', () => {
  const { proAssessment } = buildProAssessment({ core: cleanCore(), lpEvidence: null });
  const lpSignals = proAssessment.contributions.filter((c) => c.signal.startsWith('lp-') || c.signal === 'pool-origin');
  assert.equal(lpSignals.length, 4);
  for (const c of lpSignals) {
    assert.equal(c.status, 'not-available');
    assert.equal(c.weight, null);
    assert.equal(c.numericEffect, 'none');
    assert.match(c.note, /not available/i);
  }
  assert.equal(proAssessment.assessment.lpControlRisk, 'unknown');
  assert.equal(proAssessment.coreScore.score, cleanCore().score);
});

test('proscore: deployer-history and funding-cluster are not-available entries, never fabricated', () => {
  const { proAssessment } = buildProAssessment({ core: cleanCore(), lpEvidence: lpMajorityPlain() });
  for (const key of ['deployer-history', 'funding-linked-cluster-share']) {
    const c = proAssessment.contributions.find((x) => x.signal === key);
    assert.equal(c.status, 'not-available');
    assert.equal(c.evidence, null);
    assert.match(c.note, /not built yet/);
  }
});

test('proscore: non-applicable lpEvidence (concentrated venue) -> not-available LP entries with the venue reason', () => {
  const lp = classifyLpEvidence({
    venue: 'orca-whirlpool', pool: 'P', lpMint: 'L', supplyRaw: 1000n, nowSeconds: 1_800_000_000, accounts: [], escrows: [],
  });
  assert.equal(lp.applicable, false);
  const { proAssessment } = buildProAssessment({ core: cleanCore(), lpEvidence: lp });
  const c = proAssessment.contributions.find((x) => x.signal === 'lp-majority-single-plain-wallet');
  assert.equal(c.status, 'not-available');
  assert.match(c.note, /position-based liquidity/);
});

test('proscore: evaluated LP evidence with no signal -> evaluated-no-signal entries (distinct from not-available)', () => {
  const lp = classifyLpEvidence({
    venue: 'raydium-amm-v4', pool: 'P', lpMint: 'L', supplyRaw: 1000n, nowSeconds: 1_800_000_000,
    poolOrigin: 'unknown',
    accounts: [{ address: 'AcctC11111111111111111111111111111111111111', owner: PLAIN_OWNER, amountRaw: 100n }],
    escrows: [],
  });
  const { proAssessment } = buildProAssessment({ core: cleanCore(), lpEvidence: lp });
  const c = proAssessment.contributions.find((x) => x.signal === 'lp-majority-single-plain-wallet');
  assert.equal(c.status, 'evaluated-no-signal');
  assert.equal(proAssessment.assessment.lpControlRisk, 'none-observed');
  assert.match(proAssessment.headline, /no LP-control warning signals/);
});

test('proscore: venues depth facts ride along as Class-3 facts, never as weighted contributions', () => {
  const venues = {
    pools: [{
      venue: 'meteora-dbc', poolAddress: 'PoolX11111111111111111111111111111111111111',
      findings: { usableLiquidity: { depth: { depthUsd: 700, depthSol: 10, usdStatus: 'actual', label: 'bonding-curve exit depth: actual quote vault balance' } } },
    }],
  };
  const { proAssessment } = buildProAssessment({ core: cleanCore(), lpEvidence: null, venues });
  const f = proAssessment.facts.find((x) => x.key === 'pool-depth');
  assert.equal(f.class, 3);
  assert.equal(f.depthUsd, 700);
  assert.ok(!proAssessment.contributions.some((c) => c.signal === 'pool-depth'));
});

test('proscore: gated core passes through verbatim (BLOCK stays BLOCK, score stays the core score)', () => {
  const core = scoreMint({
    mintAuthorityActive: true, freezeAuthorityActive: false,
    topHolderPct: 60, top10HolderPct: 95, holderCount: 10, supplyUi: 1000,
    liquidity: { status: 'detected' },
  });
  assert.equal(core.gate, 'BLOCK');
  const { proAssessment } = buildProAssessment({ core, lpEvidence: lpMajorityPlain() });
  assert.equal(proAssessment.coreScore.gate, 'BLOCK');
  assert.deepEqual(proAssessment.coreScore.gatesFired, ['mintAuthorityActive']);
  assert.equal(proAssessment.coreScore.score, core.score);
});

test('proscore: malformed inputs fail typed (ProScoreInputError), never silently', () => {
  assert.throws(() => buildProAssessment(null), ProScoreInputError);
  assert.throws(() => buildProAssessment({}), ProScoreInputError);
  assert.throws(() => buildProAssessment({ core: { score: 'high', band: 'X', flags: [], gate: null, gatesFired: [] } }), ProScoreInputError);
  assert.throws(() => buildProAssessment({ core: { score: 10, band: 'X', flags: [], gate: 'MAYBE', gatesFired: [] } }), ProScoreInputError);
  assert.throws(() => buildProAssessment({ core: cleanCore(), lpEvidence: { kind: 'something-else' } }), ProScoreInputError);
  assert.throws(
    () => buildProAssessment({ core: cleanCore(), lpEvidence: { kind: 'lp-evidence', applicable: true, signalCandidates: [{ key: 'x', indicativeWeight: 'enormous' }], facts: [] } }),
    ProScoreInputError,
  );
  assert.throws(() => buildProAssessment({ core: cleanCore(), venues: { pools: 'nope' } }), ProScoreInputError);
});

test('proscore: deep-frozen inputs are not mutated', () => {
  const deepFreeze = (o) => { if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };
  const core = deepFreeze(cleanCore());
  const lp = deepFreeze(lpMajorityPlain());
  const { proAssessment } = buildProAssessment({ core, lpEvidence: lp });
  assert.equal(proAssessment.assessment.lpControlRisk, 'high');
});

// ---------------------------------------------------------------------------
// Repair L6 (deep-verify-full Lane 6) — L6-P1 + L6-P2 regression pins.
// Append-only: every test below FAILS on the pre-fix module and PASSES
// after the fix (proven by swapping the preserved pre-fix proscore.js).
// ---------------------------------------------------------------------------

const BAD_ELEMENTS = [null, undefined, 42, 'str', []];

test('proscore [L6-P1]: malformed lpEvidence.facts ELEMENTS fail typed (applicable path)', () => {
  for (const bad of BAD_ELEMENTS) {
    assert.throws(
      () => buildProAssessment({ core: cleanCore(), lpEvidence: { kind: 'lp-evidence', applicable: true, signalCandidates: [], facts: [bad] } }),
      ProScoreInputError,
      `facts element ${String(bad)} must fail typed`,
    );
  }
  // The exact Lane 6 repro: a bare TypeError is NOT a ProScoreInputError.
  try {
    buildProAssessment({ core: cleanCore(), lpEvidence: { kind: 'lp-evidence', applicable: true, signalCandidates: [], facts: [null] } });
    assert.fail('facts [null] must throw');
  } catch (e) {
    assert.ok(e instanceof ProScoreInputError, `expected ProScoreInputError, got ${e.constructor.name}: ${e.message}`);
    assert.equal(e.name, 'ProScoreInputError');
  }
});

test('proscore [L6-P1]: malformed lpEvidence.facts fail typed on the NOT-applicable path too', () => {
  for (const bad of BAD_ELEMENTS) {
    assert.throws(
      () => buildProAssessment({ core: cleanCore(), lpEvidence: { kind: 'lp-evidence', applicable: false, facts: [bad] } }),
      ProScoreInputError,
      `non-applicable facts element ${String(bad)} must fail typed`,
    );
  }
  for (const badContainer of [42, 'str', {}]) {
    assert.throws(
      () => buildProAssessment({ core: cleanCore(), lpEvidence: { kind: 'lp-evidence', applicable: false, facts: badContainer } }),
      ProScoreInputError,
      'non-applicable facts container must be an array',
    );
  }
});

test('proscore [L6-P1]: malformed core.flags / core.gatesFired ELEMENTS fail typed (no silent mangling)', () => {
  const base = { score: 10, band: 'LOWER OBSERVED RISK', flags: [], gate: null, gatesFired: [] };
  for (const bad of BAD_ELEMENTS) {
    assert.throws(() => buildProAssessment({ core: { ...base, flags: [bad] } }), ProScoreInputError, `flags element ${String(bad)}`);
  }
  for (const bad of [null, undefined, 42, {}, []]) {
    assert.throws(() => buildProAssessment({ core: { ...base, gatesFired: [bad] } }), ProScoreInputError, `gatesFired element ${String(bad)}`);
  }
  // The L6-P4 mangling repro shape must never reach the output.
  assert.throws(() => buildProAssessment({ core: { ...base, flags: [null, 'str', 42] } }), ProScoreInputError);
});

test('proscore [L6-P1]: malformed deepSignals.fundingCluster.groups fail typed', () => {
  const mk = (groups) => () => buildProAssessment({
    core: cleanCore(),
    deepSignals: { fundingCluster: { kind: 'shared-funding-report', groups, signalCandidate: { weight: null, status: 'observed', evidence: {} } } },
  });
  for (const bad of BAD_ELEMENTS) assert.throws(mk([bad]), ProScoreInputError, `groups element ${String(bad)}`);
  assert.throws(mk('str'), ProScoreInputError, 'groups container must be an array');
  assert.throws(mk(42), ProScoreInputError, 'groups container must be an array');
});

test('proscore [L6-P1]: deep signalCandidate array / string evidence fail typed (no spread mangling)', () => {
  assert.throws(
    () => buildProAssessment({ core: cleanCore(), deepSignals: { creatorFacts: { kind: 'creator-facts', signalCandidate: [] } } }),
    ProScoreInputError,
  );
  assert.throws(
    () => buildProAssessment({ core: cleanCore(), deepSignals: { creatorFacts: { kind: 'creator-facts', signalCandidate: { weight: null, status: 'observed', evidence: 'hello' } } } }),
    ProScoreInputError,
  );
  assert.throws(
    () => buildProAssessment({ core: cleanCore(), deepSignals: { creatorFacts: { kind: 'creator-facts', signalCandidate: { weight: null, status: 'observed', evidence: [] } } } }),
    ProScoreInputError,
  );
});

test('proscore [L6-P2]: pool-origin candidate contribution is fact-only with direction "none"', () => {
  const { proAssessment } = buildProAssessment({
    core: cleanCore(),
    lpEvidence: { kind: 'lp-evidence', applicable: true, signalCandidates: [{ key: 'pool-origin-direct-creation', indicativeWeight: null, evidence: { origin: 'direct' } }], facts: [] },
  });
  const c = proAssessment.contributions.find((x) => x.signal === 'pool-origin-direct-creation');
  assert.equal(c.status, 'fact-only');
  assert.equal(c.weight, null);
  assert.equal(c.direction, 'none', 'a fact-only (weight null) entry must not assert a risk direction');
  assert.equal(c.numericEffect, 'none');
});

test('proscore [L6-P2]: pool-origin via the REAL lp.js classifier also carries direction "none"', () => {
  const { proAssessment } = buildProAssessment({ core: cleanCore(), lpEvidence: lpMajorityPlain() });
  const c = proAssessment.contributions.find((x) => x.signal === 'pool-origin-direct-creation');
  assert.equal(c.status, 'fact-only');
  assert.equal(c.weight, null);
  assert.equal(c.direction, 'none');
});

test('proscore [L6-P2]: direction/weight consistency sweep across every contribution constructor', () => {
  const scenarios = [
    { core: cleanCore() },
    { core: cleanCore(), lpEvidence: null },
    { core: cleanCore(), lpEvidence: lpMajorityPlain() },
    { core: cleanCore(), lpEvidence: lpMajorityBurned() },
    { core: cleanCore(), lpEvidence: lpLockExpiring() },
    {
      core: cleanCore(),
      deepSignals: {
        fundingCluster: { kind: 'shared-funding-report', groups: [{ funder: 'Funder1111111111111111111111111111111111111', ownersFunded: 3, sharePct: 34 }], coverage: { truncated: false }, signalCandidate: { weight: null, status: 'observed', evidence: {} } },
        creatorFacts: { kind: 'creator-facts', applicable: true, observedLaunches: { count: 1, summary: '1 observed launch' }, coverage: { truncated: false }, signalCandidate: { weight: 'high', status: 'observed', evidence: {} } },
        firstSlot: { kind: 'first-slot-concentration', applicable: true, coverage: { truncated: false }, signalCandidate: { weight: null, status: 'not-available', evidence: {} } },
      },
    },
  ];
  for (const input of scenarios) {
    const { proAssessment } = buildProAssessment(input);
    for (const c of proAssessment.contributions) {
      // "increases-risk" is asserted ONLY by an applied, weighted entry.
      assert.equal(
        c.direction === 'increases-risk',
        c.weight !== null && c.status === 'applied',
        `${c.signal}: direction ${c.direction} vs weight ${c.weight} / status ${c.status}`,
      );
      // A fact-only entry never asserts a risk direction.
      if (c.status === 'fact-only') assert.equal(c.direction, 'none', `${c.signal} fact-only direction`);
      // The one deliberate weight-null directional entry is risk-reduction
      // (§1(a) expression, status "risk-reduction", direction "reduces-risk").
      if (c.weight === null && c.direction !== 'none') {
        assert.equal(c.status, 'risk-reduction', `${c.signal}: weight-null direction ${c.direction}`);
        assert.equal(c.direction, 'reduces-risk', `${c.signal}: weight-null direction ${c.direction}`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Repair L6-fieldvalidation (re-verifier residuals R-1/R-2/R-3): sub-object
// FIELD validation. The L6 repair validated array ELEMENTS; these pins cover
// the fields inside sub-objects whose values are interpolated into prose,
// headlines, or copied into output rows/figures. Every malformed shape must
// throw ProScoreInputError — never leak "undefined"/NaN into output.
// ---------------------------------------------------------------------------

const plainCoreFV = () => ({ score: 10, band: 'LOWER OBSERVED RISK', flags: [], gate: null, gatesFired: [] });
const lpAppFV = (over = {}) => ({ kind: 'lp-evidence', applicable: true, signalCandidates: [], facts: [], ...over });
const lpNAFV = (over = {}) => ({ kind: 'lp-evidence', applicable: false, signalCandidates: [], facts: [], ...over });
const deepFCFV = (over = {}) => ({ fundingCluster: { kind: 'shared-funding-report', signalCandidate: { weight: null, status: 'observed', evidence: {} }, ...over } });
const poolFV = (depth) => ({ venue: 'v', poolAddress: 'P', findings: { usableLiquidity: { depth } } });

test('proscore FV R-3: riskReduction {applies:true} with missing/wrong-typed fields fails typed (no "undefined%" headline)', () => {
  for (const rr of [
    { applies: true },
    { applies: true, incineratorRaw: '700', longLockedRaw: '0', combinedPercent: 42, expression: 'x' },
    { applies: true, incineratorRaw: '700', longLockedRaw: '0', combinedPercent: '70.00' },
    { applies: 'yes', incineratorRaw: '700', longLockedRaw: '0', combinedPercent: '70.00', expression: 'x' },
    'str',
    42,
  ]) {
    assert.throws(() => buildProAssessment({ core: plainCoreFV(), lpEvidence: lpAppFV({ riskReduction: rr }) }), ProScoreInputError, JSON.stringify(rr));
  }
  // Valid producer shape still returns, headline carries the real percent.
  const { proAssessment } = buildProAssessment({
    core: plainCoreFV(),
    lpEvidence: lpAppFV({ riskReduction: { applies: true, incineratorRaw: '700', longLockedRaw: '0', combinedPercent: '70.00', expression: 'absence-of-lp-flags-plus-positive-fact' } }),
  });
  assert.match(proAssessment.headline, /70\.00% of LP supply/);
  assert.ok(!proAssessment.headline.includes('undefined'));
});

test('proscore FV R-1: funding-cluster group fields are type-validated (no "undefined" in fact prose)', () => {
  for (const g of [
    {},
    { sharePct: 'x', funder: 42, ownersFunded: 'y' },
    { sharePct: NaN, funder: 'Funder1', ownersFunded: 2 },
    { sharePct: 34, funder: 'Funder1' },
    { sharePct: 34, ownersFunded: 3 },
    { funder: 'Funder1', ownersFunded: 3 },
  ]) {
    assert.throws(() => buildProAssessment({ core: plainCoreFV(), deepSignals: deepFCFV({ groups: [g] }) }), ProScoreInputError, JSON.stringify(g));
  }
  // Valid controls: numeric sharePct, and null sharePct (deep.js pctOf null
  // shape -> prose says "an unknown share", never "undefined").
  for (const g of [{ sharePct: 34, funder: 'Funder1', ownersFunded: 3 }, { sharePct: null, funder: 'Funder1', ownersFunded: 2 }]) {
    const { proAssessment } = buildProAssessment({ core: plainCoreFV(), deepSignals: deepFCFV({ groups: [g] }) });
    const fact = proAssessment.facts.find((f) => f.key === 'shared-funding-group');
    assert.ok(fact && !fact.text.includes('undefined') && !fact.text.includes('NaN'), fact?.text);
  }
});

test('proscore FV R-2: venues depth sub-object fields are type-validated (no null-filled depth row)', () => {
  for (const pool of [
    poolFV('str'),
    poolFV(42),
    poolFV([]),
    poolFV({ depthUsd: 'x', label: 42 }),
    poolFV({ depthUsd: NaN, depthSol: 1, usdStatus: 'actual', label: 'L' }),
    poolFV({ depthUsd: 5, depthSol: 1, usdStatus: 42, label: 'L' }),
    { venue: 42, poolAddress: 'P', findings: { usableLiquidity: { depth: { depthUsd: 5, label: 'L' } } } },
    { venue: 'v', poolAddress: 'P', findings: 'str' },
  ]) {
    assert.throws(() => buildProAssessment({ core: plainCoreFV(), venues: { pools: [pool] } }), ProScoreInputError, JSON.stringify(pool));
  }
  // Valid controls: full figure row, and the all-null no-figure depth shape.
  const { proAssessment } = buildProAssessment({
    core: plainCoreFV(),
    venues: { pools: [poolFV({ depthUsd: 700, depthSol: 10, usdStatus: 'actual', label: 'L' }), poolFV({ depthUsd: null, depthSol: null, usdStatus: 'unknown', label: 'no figure' }), null, 'str', 42] },
  });
  assert.equal(proAssessment.facts.filter((f) => f.key === 'pool-depth').length, 2);
});

test('proscore FV sibling: creatorFacts.observedLaunches.summary must be a string (it becomes fact text)', () => {
  const mk = (observedLaunches) => ({
    core: plainCoreFV(),
    deepSignals: { creatorFacts: { kind: 'creator-facts', applicable: true, observedLaunches, signalCandidate: { weight: null, status: 'observed', evidence: {} } } },
  });
  for (const bad of [{ summary: 42 }, 'str', {}, { count: 2 }]) {
    assert.throws(() => buildProAssessment(mk(bad)), ProScoreInputError, JSON.stringify(bad));
  }
  const { proAssessment } = buildProAssessment(mk({ count: 2, summary: '2 observed launches' }));
  assert.ok(proAssessment.facts.some((f) => f.key === 'creator-observed-launches' && f.text === '2 observed launches'));
});

test('proscore FV sibling: lp candidate weightSource/weightNote/evidence field types', () => {
  for (const c of [
    { key: 'lp-majority-single-plain-wallet', indicativeWeight: 'high', weightSource: 42, evidence: {} },
    { key: 'pool-origin-direct-creation', indicativeWeight: null, weightNote: 42, evidence: {} },
    { key: 'lp-majority-single-plain-wallet', indicativeWeight: 'high', evidence: 'str' },
    { key: 'lp-majority-single-plain-wallet', indicativeWeight: 'high', evidence: 42 },
  ]) {
    assert.throws(() => buildProAssessment({ core: plainCoreFV(), lpEvidence: lpAppFV({ signalCandidates: [c] }) }), ProScoreInputError, JSON.stringify(c));
  }
});

test('proscore FV sibling: deep candidate weightNote, result reason and coverage field types (all three deep fields)', () => {
  for (const [field, kind] of [['fundingCluster', 'shared-funding-report'], ['creatorFacts', 'creator-facts'], ['firstSlot', 'first-slot-concentration']]) {
    const mk = (over, cand = {}) => ({ core: plainCoreFV(), deepSignals: { [field]: { kind, signalCandidate: { weight: null, status: 'observed', evidence: {}, ...cand }, ...over } } });
    assert.throws(() => buildProAssessment(mk({}, { weightNote: 42 })), ProScoreInputError, `${field} weightNote`);
    assert.throws(() => buildProAssessment(mk({ reason: 42 }, { status: 'not-available' })), ProScoreInputError, `${field} reason`);
    assert.throws(() => buildProAssessment(mk({ coverage: 'str' })), ProScoreInputError, `${field} coverage`);
  }
});

test('proscore FV sibling: lp reason/venue/poolOrigin/withdrawalControl/buckets field types', () => {
  for (const over of [
    { reason: 42 },
    { venue: 42 },
    { poolOrigin: { value: 42 } },
    { poolOrigin: 'direct-pool-creation' },
  ]) {
    assert.throws(() => buildProAssessment({ core: plainCoreFV(), lpEvidence: lpNAFV(over) }), ProScoreInputError, JSON.stringify(over));
  }
  for (const over of [
    { withdrawalControl: 'str' },
    { withdrawalControl: { assessment: 42 } },
    { buckets: 'str' },
    { buckets: { incineratorHeld: { percent: '10.00' }, locked: { percent: 42, locks: [] } } },
    { buckets: { locked: { locks: 'str' } } },
  ]) {
    assert.throws(() => buildProAssessment({ core: plainCoreFV(), lpEvidence: lpAppFV(over) }), ProScoreInputError, JSON.stringify(over));
  }
});

test('proscore FV sweep: no output string anywhere contains "undefined" or "NaN" for the malformed-input family', () => {
  const malformed = [
    { core: plainCoreFV(), lpEvidence: lpAppFV({ riskReduction: { applies: true } }) },
    { core: plainCoreFV(), deepSignals: deepFCFV({ groups: [{}] }) },
    { core: plainCoreFV(), venues: { pools: [poolFV('str')] } },
    { core: plainCoreFV(), venues: { pools: [poolFV({ depthUsd: 'x', label: 42 })] } },
    { core: plainCoreFV(), deepSignals: { creatorFacts: { kind: 'creator-facts', applicable: true, observedLaunches: { summary: 42 }, signalCandidate: { weight: null, status: 'observed', evidence: {} } } } },
    { core: plainCoreFV(), lpEvidence: lpNAFV({ reason: 42 }) },
    { core: plainCoreFV(), lpEvidence: lpAppFV({ buckets: { locked: { locks: 'str' } } }) },
  ];
  const walk = (v, path) => {
    if (typeof v === 'string') {
      assert.ok(!v.includes('undefined') && !v.includes('NaN'), `${path}: leaked string ${JSON.stringify(v)}`);
    } else if (typeof v === 'number') {
      assert.ok(Number.isFinite(v), `${path}: non-finite number in output`);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
    }
  };
  for (const input of malformed) {
    let out;
    try {
      out = buildProAssessment(input);
    } catch (e) {
      assert.ok(e instanceof ProScoreInputError, `expected typed error, got ${e}`);
      continue;
    }
    walk(out.proAssessment, 'proAssessment');
  }
});

// ---------------------------------------------------------------------------
// Repair L6-FV pass 2 (residual R-2b): a PRESENT depth object must carry all
// four fields the pool-depth row consumes (depthUsd, depthSol, usdStatus,
// label). depth.js emits all four on every return path — values may be null
// (honest unknown), but never absent. An absent field previously passed the
// !== undefined type checks and the builder emitted a null-filled row.
// ---------------------------------------------------------------------------

test('proscore FV pass2 R-2b: depth {} (present but empty) fails typed', () => {
  assert.throws(
    () => buildProAssessment({ core: plainCoreFV(), venues: { pools: [poolFV({})] } }),
    ProScoreInputError,
  );
});

test('proscore FV pass2 R-2b: partial depth objects {depthUsd:5} and {label:"L"} fail typed', () => {
  for (const depth of [{ depthUsd: 5 }, { label: 'L' }]) {
    assert.throws(
      () => buildProAssessment({ core: plainCoreFV(), venues: { pools: [poolFV(depth)] } }),
      ProScoreInputError,
      JSON.stringify(depth),
    );
  }
});

test('proscore FV pass2 R-2b: each single-field-missing depth variant fails typed', () => {
  const full = { depthUsd: 5, depthSol: 1, usdStatus: 'actual', label: 'L' };
  for (const missing of ['depthUsd', 'depthSol', 'usdStatus', 'label']) {
    const depth = { ...full };
    delete depth[missing];
    assert.throws(
      () => buildProAssessment({ core: plainCoreFV(), venues: { pools: [poolFV(depth)] } }),
      ProScoreInputError,
      `missing ${missing}`,
    );
    // An explicit undefined is absent under the module's own discipline.
    assert.throws(
      () => buildProAssessment({ core: plainCoreFV(), venues: { pools: [poolFV({ ...full, [missing]: undefined })] } }),
      ProScoreInputError,
      `explicit undefined ${missing}`,
    );
  }
});

test('proscore FV pass2 R-2b control: present-with-nulls depth still produces the honest row; depth-less pools still skip', () => {
  // depth.js unknown-USD / no-figure shapes: all four fields present, the
  // unknown values null. Presence with null must stay valid.
  const { proAssessment } = buildProAssessment({
    core: plainCoreFV(),
    venues: {
      pools: [
        poolFV({ depthUsd: null, depthSol: null, usdStatus: 'unknown', label: 'SOL price unavailable from every source: depth reported in SOL units, USD unknown' }),
        poolFV({ depthUsd: null, depthSol: null, usdStatus: null, label: null }),
        { venue: 'v', poolAddress: 'P', findings: { usableLiquidity: {} } },
        { venue: 'v', poolAddress: 'P' },
      ],
    },
  });
  const rows = proAssessment.facts.filter((f) => f.key === 'pool-depth');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].depthUsd, null);
  assert.equal(rows[0].usdStatus, 'unknown');
  assert.match(rows[0].text, /USD unknown/);
  assert.equal(rows[1].label, null);
  assert.match(rows[1].text, /no depth label recorded/);
});
