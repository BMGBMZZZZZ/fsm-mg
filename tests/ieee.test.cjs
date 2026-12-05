'use strict';

// V1.9: checks and report aligned with IEEE Std 2030.7-2017, 2030.8-2018, 1547.4-2011 and 2030.9-2019.
// Every case is replayed with both SCXML executors. Hand calculations are given next to each expectation.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { runScenario, buildIeeeReport } = require('../engine/core/state_machine.cjs');
const { RULE_TO_IEEE } = require('../engine/core/ieee_report.cjs');

const rulesTable = JSON.parse(readFileSync(path.join(__dirname, '..', 'engine', 'model', 'transition_rules.json'), 'utf8'));
const example = name => JSON.parse(readFileSync(path.join(__dirname, '..', 'examples', name), 'utf8'));

function replay(input) {
  const compiled = runScenario(structuredClone(input), { strictScxml: false });
  const strict = runScenario(structuredClone(input), { strictScxml: true });
  assert.deepStrictEqual(strict, compiled);
  return compiled;
}
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, actual + ' ≠ ' + expected);
const codes = result => result.findings.map(row => row.code);
const modeChanges = result => result.transitions.filter(row => row.status === 'committed' && row.before.mode !== row.after.mode)
  .map(row => [row.rule, row.timeMin, row.before.mode, row.after.mode]);

// Grid-tied island: 1.1 MW of load (0.5 essential + 3 × 0.2 sheddable), ESS1 rated 3 MW / 2 MWh at SOC 0.8.
function gridTied() {
  return {
    islandId: 'T-IEEE', stepMin: 15, endMin: 30,
    init: { projectType: 'grid_tied', initialMode: 'G', approved: true },
    config: {
      reference: { kind: 'grid', id: 'PCC' },
      sources: [{ id: 'ESS1', kind: 'ess', online: true }],
      storage: [{ id: 'ESS1', baseMWh: 2, energyMWh: 1.6, minMWh: 0.1, maxMWh: 2,
        chargeEfficiency: 1, dischargeEfficiency: 1, dischargeMaxMW: 3, chargeMaxMW: 3 }],
      soc: { ids: ['ESS1'], bs: null, shed: 0.25, start: null, delta: 0.02 },
      units: [], switches: [{ id: 'PCC', closed: true }],
      loads: [{ id: 'CRIT', stage: 'never', served: true }, { id: 'S1', stage: 1, served: true },
        { id: 'S2', stage: 2, served: true }, { id: 'S3', stage: 3, served: true }],
      restMs: 0,
    },
    demandMW: { CRIT: 0.5, S1: 0.2, S2: 0.2, S3: 0.2 },
    supply: { balanceBy: 'grid' },
    events: [],
  };
}
const gridLoss = (timeMin, fastTransfer, extra = {}) => ({
  id: 'grid-loss', timeMin, facts: { gridLost: true, fastTransfer },
  actions: [{ rule: 'X01', id: 'PCC', token: 'pcc-trip', actual: true, reason: 'UTILITY', closed: false },
    ...(extra.actions ?? [])],
  ...(fastTransfer ? { reference: { kind: 'ess', id: 'ESS1' }, supply: { balanceBy: 'ESS1' } } : {}),
});
const resync = (timeMin, facts = {}) => ({
  id: 'resync', timeMin, facts: { resyncComplete: true, ...facts }, reference: { kind: 'grid', id: 'PCC' },
  supply: { balanceBy: 'grid' }, actions: [
    { rule: 'X04', id: 'PCC', token: 'pcc-ok', actual: true, reason: 'UTILITY' },
    { rule: 'X03', id: 'PCC', token: 'pcc-close', actual: true, approved: true, closed: true }],
});
const goodSync = { dVpct: 2, dfHz: 0.05, dPhiDeg: 5, phaseRotationOk: true, method: 'active' };

// Off-grid island with ESS1 as the reference and DG1 online. Load 0.8 MW: DG1 0.5 MW, ESS1 0.3 MW.
function islandWithGenset() {
  return {
    islandId: 'T-IEEE-OFF', stepMin: 15, endMin: 30,
    init: { projectType: 'off_grid', initialMode: 'I', approved: true },
    config: {
      reference: { kind: 'ess', id: 'ESS1' },
      sources: [{ id: 'ESS1', kind: 'ess', online: true }],
      storage: [{ id: 'ESS1', baseMWh: 2, energyMWh: 1.6, minMWh: 0.1, maxMWh: 2,
        chargeEfficiency: 1, dischargeEfficiency: 1, dischargeMaxMW: 0.4, chargeMaxMW: 0.4 }],
      soc: { ids: ['ESS1'], bs: 0.20, shed: 0.25, start: null, delta: 0.02 },
      units: [{ id: 'DG1', phase: 'ONLINE', minOffMs: 0, startMs: 60000, warmMs: 60000, minOnMs: 0,
        coolMs: 60000, retryMs: 120000, maxAttempts: 3 }],
      switches: [], loads: [{ id: 'CRIT', stage: 'never', served: true }],
    },
    demandMW: { CRIT: 0.8 },
    supply: { balanceBy: 'ESS1', unitMW: { DG1: 0.5 } },
    unitRanges: { DG1: { minMW: 0.1, maxMW: 0.6 } },
    events: [],
  };
}

// ---- IEEE Std 2030.7-2017 Figure 4 mapping -------------------------------------------------

test('every M rule is mapped to an IEEE 2030.7 dispatch mode or marked as having no counterpart', () => {
  const mRules = rulesTable.transitions.filter(rule => rule.layer === 'M').map(rule => rule.id);
  assert.deepEqual(Object.keys(RULE_TO_IEEE).sort(), mRules.sort());
  assert.deepEqual(Object.keys(rulesTable.runtime.ieee_mapping.transitions).sort(), mRules);
  for (const id of mRules) {
    const expected = RULE_TO_IEEE[id].transition;
    const text = rulesTable.runtime.ieee_mapping.transitions[id];
    assert.ok(expected === null ? text.startsWith('无对应项') : text.startsWith(expected), id + ': ' + text);
  }
  assert.equal(rulesTable.version, '1.10');
});

// ---- Reconnection: IEEE Std 1547.4-2011 4.4.4, IEEE Std 2030.7-2017 7.2.4 -------------------

test('M04 needs synchronisation evidence within the configured limits', () => {
  const base = () => {
    const input = gridTied();
    input.config.reconnection = { syncLimits: { dVpct: 5, dfHz: 0.2, dPhiDeg: 15 } };
    return input;
  };
  let input = base();
  input.events = [gridLoss(2, true), resync(10, { syncCheck: goodSync })];
  let result = replay(input);
  assert.deepEqual(modeChanges(result), [['M01', 2, 'G', 'I'], ['M04', 10, 'I', 'G']]);
  const m04 = result.transitions.find(row => row.rule === 'M04');
  assert.equal(m04.reconnection.busState, 'live_live');
  assert.equal(m04.reconnection.method, 'active_synchronization');
  assert.deepEqual(m04.reconnection.syncLimits, { dVpct: 5, dfHz: 0.2, dPhiDeg: 15 });
  // The PCC outage is cleared in the reconnection frame itself, so the grid has been available for 0 min.
  assert.equal(m04.reconnection.timeToReconnectMin, 0);

  input = base();
  input.events = [gridLoss(2, true), resync(10)];
  result = replay(input);
  assert.deepEqual([result.status, result.stop.code, result.throughMin], ['unresolved', 'SYNC_CHECK_REQUIRED', 10]);
  assert.equal(result.final.mode, 'I');

  input = base();
  input.events = [gridLoss(2, true), resync(10, { syncCheck: { ...goodSync, dPhiDeg: -20 } })];
  result = replay(input);
  assert.equal(result.stop.code, 'SYNC_LIMITS_EXCEEDED');
  assert.deepEqual(result.stop.detail.exceeded, ['dPhiDeg']);

  input = base();
  input.events = [gridLoss(2, true), resync(10, { syncCheck: { ...goodSync, phaseRotationOk: false } })];
  assert.equal(replay(input).stop.code, 'SYNC_PHASE_ROTATION');

  // A value exactly on the limit passes.
  input = base();
  input.events = [gridLoss(2, true), resync(10, { syncCheck: { ...goodSync, dfHz: 0.2, method: 'passive' } })];
  result = replay(input);
  assert.equal(result.status, 'completed');
  assert.equal(result.transitions.find(row => row.rule === 'M04').reconnection.method, 'passive_synchronization');
});

test('dead-bus energisation from the grid is recorded as an open transition and needs no synchronisation', () => {
  const input = gridTied();
  input.config.reconnection = { syncLimits: { dVpct: 5, dfHz: 0.2, dPhiDeg: 15 } };
  input.events = [gridLoss(2, false),
    { id: 'grid-back', timeMin: 6, facts: { deadBusGridComplete: true }, reference: { kind: 'grid', id: 'PCC' },
      service: ['CRIT'], supply: { balanceBy: 'grid' }, actions: [
        { rule: 'X04', id: 'PCC', token: 'pcc-ok', actual: true, reason: 'UTILITY' },
        { rule: 'X03', id: 'PCC', token: 'pcc-close', actual: true, approved: true, closed: true }] }];
  const result = replay(input);
  assert.deepEqual(modeChanges(result), [['M03', 2, 'G', 'D'], ['M06', 6, 'D', 'G']]);
  const m06 = result.transitions.find(row => row.rule === 'M06');
  assert.equal(m06.reconnection.busState, 'live_dead');
  assert.equal(m06.reconnection.method, 'open_transition');
  assert.equal(m06.reconnection.syncCheck, undefined);
});

test('after an unplanned islanding the longer stabilisation time applies; after a planned one the normal time', () => {
  const available = timeMin => ({ id: 'grid-ok', timeMin, facts: { gridAvailable: true },
    actions: [{ rule: 'X04', id: 'PCC', token: 'pcc-ok', actual: true, reason: 'UTILITY' }] });
  const close = timeMin => ({ id: 'resync', timeMin, facts: { resyncComplete: true }, reference: { kind: 'grid', id: 'PCC' },
    supply: { balanceBy: 'grid' }, actions: [{ rule: 'X03', id: 'PCC', token: 'pcc-close', actual: true, approved: true, closed: true }] });
  const base = () => {
    const input = gridTied();
    input.config.gridStableMin = 1;
    input.config.reconnection = { gridStableAfterUnplannedMin: 5 };
    return input;
  };
  // Unplanned: grid available again at 4 min, so the earliest reconnection is 4 + 5 = 9 min.
  let input = base();
  input.events = [gridLoss(2, true), available(4), close(7)];
  let result = replay(input);
  assert.equal(result.stop.code, 'GRID_STABLE_TIME_NOT_MET');
  assert.deepEqual([result.stop.detail.gridStableMin, result.stop.detail.earliestMin, result.stop.detail.basis],
    [5, 9, 'reconnection.gridStableAfterUnplannedMin']);
  input = base();
  input.events = [gridLoss(2, true), available(4), close(9)];
  result = replay(input);
  assert.equal(result.status, 'completed');
  const m04 = result.transitions.find(row => row.rule === 'M04');
  assert.deepEqual([m04.reconnection.gridAvailableSinceMin, m04.reconnection.timeToReconnectMin, m04.reconnection.gridStableRequiredMin],
    [4, 5, 5]);

  // Planned islanding: the PCC is opened without an outage, the grid side stays available and T_stab stays 1 min.
  input = base();
  input.events = [{ id: 'plan-island', timeMin: 2, facts: { plannedIslandComplete: true },
    actions: [{ rule: 'X03', id: 'PCC', token: 'pcc-open', actual: true, approved: true, closed: false }],
    reference: { kind: 'ess', id: 'ESS1' }, supply: { balanceBy: 'ESS1' } }, close(4)];
  result = replay(input);
  assert.deepEqual(modeChanges(result), [['M02', 2, 'G', 'I'], ['M04', 4, 'I', 'G']]);
  assert.equal(result.transitions.find(row => row.rule === 'M04').reconnection.gridStableRequiredMin, 1);

  const invalid = base();
  invalid.config.reconnection.gridStableAfterUnplannedMin = 0.5;
  assert.throws(() => runScenario(invalid), /不应短于 gridStableMin/);
});

// ---- Island reserve: IEEE Std 1547.4-2011 4.4.3 ---------------------------------------------

test('island reserve is the upward headroom of the online sources', () => {
  // Headroom: DG1 0.6 − 0.5 = 0.1 MW, ESS1 0.4 − 0.3 = 0.1 MW, total 0.2 MW.
  let input = islandWithGenset();
  input.config.islandReserve = { minRatio: 0.2 };           // 0.2 × 0.8 = 0.16 MW ≤ 0.2 MW
  let result = replay(input);
  assert.equal(result.islandReserve.status, 'adequate');
  assert.deepEqual(result.islandReserve.episodes, []);

  input = islandWithGenset();
  input.config.islandReserve = { minMW: 0.25 };             // 0.25 − 0.2 = 0.05 MW short for 30 min
  result = replay(input);
  assert.equal(result.status, 'completed');
  assert.equal(result.islandReserve.status, 'shortfall');
  assert.equal(result.islandReserve.episodes.length, 1);
  const episode = result.islandReserve.episodes[0];
  assert.deepEqual([episode.startMin, episode.endMin, episode.basis], [0, 30, 'minMW']);
  near(episode.maxShortfallMW, 0.05);
  near(result.islandReserve.totals.shortfallMWh, 0.05 * 0.5);
  assert.equal(codes(result).filter(code => code === 'ISLAND_RESERVE_SHORTFALL').length, 1);

  // N-1: losing DG1 (0.5 MW) leaves only the 0.1 MW headroom of ESS1, 0.4 MW short.
  // Losing ESS1 (0.3 MW) leaves the 0.1 MW headroom of DG1, 0.2 MW short. DG1 is the governing contingency.
  input = islandWithGenset();
  input.config.islandReserve = { coverLargestUnit: true };
  result = replay(input);
  const n1 = result.islandReserve.episodes[0];
  assert.deepEqual([n1.basis, n1.contingencyId], ['coverLargestUnit', 'DG1']);
  near(n1.maxShortfallMW, 0.4);

  // A genset without a reachable range cannot be counted and is reported once.
  input = islandWithGenset();
  delete input.unitRanges;
  input.config.islandReserve = { minMW: 0.05 };
  result = replay(input);
  assert.equal(result.islandReserve.status, 'adequate');   // ESS1 alone still has 0.1 MW
  assert.equal(codes(result).filter(code => code === 'ISLAND_RESERVE_SOURCE_UNKNOWN').length, 1);

  assert.throws(() => runScenario({ ...islandWithGenset(), config: { ...islandWithGenset().config, islandReserve: {} } }),
    /至少给出/);
});

// ---- Emergency dispatch order: IEEE Std 2030.7-2017 6.1 -------------------------------------

test('the EDO lists the load groups to shed for an unplanned islanding and is compared with the outcome', () => {
  const base = dischargeMaxMW => {
    const input = gridTied();
    input.config.storage[0].dischargeMaxMW = dischargeMaxMW;
    input.config.edo = { reserveRatio: 0 };
    return input;
  };
  // 3 MW of storage covers the 1.1 MW load: ride through.
  let input = base(3);
  input.events = [gridLoss(10, true)];
  let result = replay(input);
  assert.deepEqual(result.edo.episodes.map(e => [e.startMin, e.endMin, e.status, e.shedLoadIds]), [[0, 10, 'ride_through', []]]);
  near(result.edo.episodes[0].minMarginMW, 3 - 1.1);
  assert.deepEqual(result.edo.outcomes.map(o => [o.timeMin, o.rule, o.consistent]), [[10, 'M01', true]]);
  near(result.edo.totals.hours.ride_through, 10 / 60);

  // 0.8 MW of storage: shedding stage 1 leaves 0.9 MW, stage 2 leaves 0.7 MW ≤ 0.8 MW. Plan: shed S1 and S2.
  const shed = token => ({ rule: 'L01', token, cause: 'capacity', approved: true, actual: true });
  input = base(0.8);
  input.events = [gridLoss(10, true, { actions: [shed('cut-1'), shed('cut-2')] })];
  input.events[0].supply = { balanceBy: 'ESS1' };
  result = replay(input);
  assert.deepEqual(result.edo.episodes.map(e => [e.status, e.shedLoadIds, e.shedStages]), [['shed_required', ['S1', 'S2'], [1, 2]]]);
  near(result.edo.episodes[0].minMarginMW, 0.8 - 0.7);
  assert.equal(result.final.L, 'L2');
  assert.deepEqual(result.edo.outcomes[0].actual, { islanded: true, shedLoadIds: ['S1', 'S2'] });
  assert.equal(result.edo.outcomes[0].consistent, true);
  assert.ok(!codes(result).includes('EDO_OUTCOME_DIFFERS'));

  // Same plan, but all three stages are actually shed: the island forms, with more load lost than the plan asked for.
  input = base(0.8);
  input.events = [gridLoss(10, true, { actions: [shed('cut-1'), shed('cut-2'), shed('cut-3')] })];
  result = replay(input);
  assert.equal(result.edo.outcomes[0].consistent, false);
  assert.deepEqual(result.edo.outcomes[0].differences, ['SHED_GROUPS']);
  assert.ok(codes(result).includes('EDO_OUTCOME_DIFFERS'));

  // 0.4 MW of storage cannot carry the 0.5 MW essential load even after shedding everything.
  input = base(0.4);
  input.events = [gridLoss(10, false)];
  result = replay(input);
  assert.deepEqual(result.edo.episodes.map(e => [e.status, e.shedLoadIds]), [['insufficient', ['S1', 'S2', 'S3']]]);
  assert.equal(codes(result).filter(code => code === 'EDO_ISLANDING_NOT_SURVIVABLE').length, 1);
  assert.deepEqual(modeChanges(result), [['M03', 10, 'G', 'D']]);
  assert.equal(result.edo.outcomes[0].consistent, true);

  // The plan follows the load: at 5 min the essential load rises to 0.9 MW and the 0.8 MW storage no longer suffices.
  input = base(0.8);
  input.events = [{ id: 'load-step', timeMin: 5, demandMW: { CRIT: 0.9 } }];
  result = replay(input);
  assert.deepEqual(result.edo.episodes.map(e => [e.startMin, e.endMin, e.status]),
    [[0, 5, 'shed_required'], [5, 30, 'insufficient']]);

  // Storage out of service: no grid-forming source.
  input = base(3);
  input.config.sources[0].online = false;
  result = replay(input);
  assert.deepEqual(result.edo.episodes.map(e => e.status), ['no_reference']);
});

// ---- Protection setting groups: IEEE Std 2030.7-2017 7.2.2 c, 7.2.3 c, 7.2.4 b --------------

test('a setting group that lags behind the operating mode is recorded for as long as it lasts', () => {
  const input = gridTied();
  input.config.settingGroups = { required: { G: 'A', I: 'B' }, initial: 'A' };
  // Islanded at 2 min, the relays confirm group B at 3 min. Back on the grid at 10 min with group A confirmed in the same frame.
  input.events = [gridLoss(2, true), { id: 'group-b', timeMin: 3, facts: { settingGroup: 'B' } },
    resync(10, { settingGroup: 'A' })];
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.settingGroups.episodes, [{ startMin: 2, endMin: 3, mode: 'I', required: 'B', active: 'A' }]);
  near(result.settingGroups.totals.mismatchHours, 1 / 60);
  assert.equal(result.settingGroups.active, 'A');
  assert.equal(codes(result).filter(code => code === 'SETTING_GROUP_MISMATCH').length, 1);

  const consistent = gridTied();
  consistent.config.settingGroups = { required: { G: 'A', I: 'B' }, initial: 'A' };
  consistent.events = [{ ...gridLoss(2, true), facts: { gridLost: true, fastTransfer: true, settingGroup: 'B' } }];
  assert.equal(replay(consistent).settingGroups.status, 'consistent');

  const unconfigured = gridTied();
  unconfigured.events = [{ id: 'group-b', timeMin: 3, facts: { settingGroup: 'B' } }];
  const rejected = replay(unconfigured);
  assert.deepEqual([rejected.status, rejected.throughMin], ['unresolved', 3]);
  assert.match(rejected.stop.detail, /config\.settingGroups/);
});

// ---- Report: IEEE Std 2030.8-2018 tables 1–5 and Annex C, IEEE Std 2030.9-2019 13.2.1 --------

test('the IEEE report of the black-start example gives modes, durations, reliability and data collection', () => {
  const result = replay(example('blackstart.json'));
  const report = buildIeeeReport(result);
  assert.deepEqual(report.dispatchModes.segments.map(s => [s.ieeeMode, s.startMin, s.endMin]),
    [['SS1', 0, 1], ['DE_ENERGIZED', 1, 2], ['T4', 2, 5.5], ['SS2', 5.5, 11], ['SS1', 11, 12]]);
  assert.deepEqual(report.dispatchModes.transitions.map(t => [t.rule, t.ieeeTransition, t.outcome]),
    [['M03', 'T1', 'island_not_formed'], ['M07', 'T4', 'black_start_started'],
      ['M08', 'T4', 'black_start_completed'], ['M04', 'T3', 'reconnected']]);
  // Outage 1 → 5.5 min, of which 3.5 min in the black-start sequence. Island 5.5 → 11 min.
  assert.deepEqual(report.transitionMetrics.outageEpisodes, [{ startMin: 1, entryRule: 'M03', blackstartAttempts: 1,
    blackstartMin: 3.5, endMin: 5.5, exitRule: 'M08', durationMin: 4.5, restoredBy: 'black_start' }]);
  assert.deepEqual(report.transitionMetrics.islandEpisodes.map(e => [e.entry, e.startMin, e.endMin, e.durationMin]),
    [['black_start', 5.5, 11, 5.5]]);
  // AUX-LOAD is without supply from 1 to 3.5 min: 2.5 min, shorter than the 5 min threshold, so it is momentary.
  const r = report.reliability;
  assert.deepEqual([r.SAIFI, r.SAIDI_min, r.ASAI, r.momentaryInterruptions], [0, 0, 1, 1]);
  near(r.MAIDI_min, 2.5);
  near(r.servedRatio, 0.03166666666666667 / 0.04);
  // With a zero threshold the same interruption is sustained: SAIFI = 1, SAIDI = 2.5 min, ASAI = 1 − 2.5/12.
  const all = buildIeeeReport(result, { sustainedMin: 0 }).reliability;
  assert.deepEqual([all.SAIFI, all.CAIDI_min], [1, 2.5]);
  near(all.ASAI, 1 - 2.5 / 12);
  assert.deepEqual(report.dataCollection.events.map(e => [e.timeMin, e.type]),
    [[1, 'faulted_circuit'], [1, 'unplanned_islanding'], [2, 'black_start'], [11, 'synchronizing_event']]);
  assert.deepEqual(report.dataCollection.events[2].required, { SOE: true, OSC: true, CDC: true });
  assert.deepEqual(report.dataCollection.events[0].required, { SOE: true, OSC: true, CDC: false });
  const coverage = report.scenarioCoverage;
  assert.equal(coverage.table4_blackStart.completed, 1);
  assert.equal(coverage.table5_reconnection.liveLive, 1);
  assert.equal(coverage.table3_plannedIslanding.exercised, false);
  // The report never changes the replay result.
  assert.deepStrictEqual(replay(example('blackstart.json')), result);
});

test('reliability indices weight load groups by their customers', () => {
  // S1 is shed at 2 min for the rest of the 30 min run (28 min); CRIT stays supplied.
  const input = gridTied();
  input.events = [{ id: 'cut', timeMin: 2, actions: [{ rule: 'L01', token: 'cut', cause: 'capacity', approved: true, actual: true }] }];
  const result = replay(input);
  const report = buildIeeeReport(result, { customers: { CRIT: 10, S1: 30, S2: 5, S3: 5 } });
  const r = report.reliability;
  // N_T = 50. SAIFI = 30/50 = 0.6; SAIDI = 30 × 28 / 50 = 16.8 min; CAIDI = 28 min; ASAI = 1 − 840/(50 × 30) = 0.44.
  near(r.SAIFI, 0.6);
  near(r.SAIDI_min, 16.8);
  near(r.CAIDI_min, 28);
  near(r.ASAI, 0.44);
  const s1 = r.loadPoints.find(p => p.id === 'S1');
  assert.deepEqual([s1.sustainedInterruptions, s1.interruptions[0].reasons, s1.interruptions[0].ongoing], [1, ['SHED'], true]);
  near(s1.interruptions[0].unservedMWh, 0.2 * 28 / 60);
  assert.equal(report.scenarioCoverage.table1_steadyStateGridConnected.loadActions, true);
});

test('the IEEE example exercises every V1.9 check and stays reproducible', () => {
  const input = example('ieee-islanding-cycle.json');
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.deepEqual(modeChanges(result), [['M01', 20, 'G', 'I'], ['M04', 50, 'I', 'G']]);
  assert.deepEqual(result.edo.episodes.map(e => [e.startMin, e.endMin, e.status, e.shedLoadIds]),
    [[0, 20, 'shed_required', ['FLEX']], [50, 55, 'ride_through', []], [55, 60, 'shed_required', ['FLEX']]]);
  assert.equal(result.edo.outcomes[0].consistent, true);
  assert.deepEqual(result.settingGroups.episodes.map(e => [e.startMin, e.endMin]), [[20, 21]]);
  assert.deepEqual(result.islandReserve.episodes.map(e => [e.startMin, e.endMin, e.basis]), [[20, 35, 'minRatio']]);
  const m04 = result.transitions.find(row => row.rule === 'M04');
  assert.deepEqual([m04.reconnection.busState, m04.reconnection.timeToReconnectMin, m04.reconnection.gridStableRequiredMin],
    ['live_live', 10, 5]);
  const customers = Object.fromEntries(input.config.loads.map(g => [g.id, g.customers]));
  const r = buildIeeeReport(result, { customers }).reliability;
  // FLEX (40 of 50 customers) is shed from 20 to 55 min: SAIFI = 40/50, SAIDI = 40 × 35 / 50 = 28 min.
  near(r.SAIFI, 0.8);
  near(r.SAIDI_min, 28);
});

test('a checkpoint taken mid-run resumes to the same V1.9 records', () => {
  const input = example('ieee-islanding-cycle.json');
  const { checkpoints, ...full } = runScenario(structuredClone(input), { checkpointTimes: [30, 52] });
  for (const timeMin of [30, 52]) {
    const { checkpoints: ignored, ...resumed } = runScenario(structuredClone(input), { resume: checkpoints.get(timeMin) });
    assert.deepStrictEqual(resumed, full);
  }
});

test('the command line writes the IEEE report next to the replay result', () => {
  const { spawnSync } = require('node:child_process');
  const { mkdtempSync, rmSync } = require('node:fs');
  const os = require('node:os');
  const root = path.join(__dirname, '..');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fsm-mg-ieee-'));
  try {
    const report = path.join(dir, 'ieee.json');
    const run = spawnSync(process.execPath, [path.join(root, 'bin', 'fsm-mg.cjs'),
      path.join(root, 'examples', 'ieee-islanding-cycle.json'), '--ieee-report', report], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(readFileSync(report, 'utf8'));
    near(parsed.reliability.SAIDI_min, 28);
    assert.equal(parsed.reliability.customersServed, 50);
    assert.deepEqual(parsed.dispatchModes.hours, { SS1: 0.5, SS2: 0.5, T4: 0, DE_ENERGIZED: 0 });
    assert.equal(JSON.parse(run.stdout).status, 'completed');
    // An existing report file is never overwritten.
    const again = spawnSync(process.execPath, [path.join(root, 'bin', 'fsm-mg.cjs'),
      path.join(root, 'examples', 'ieee-islanding-cycle.json'), '--ieee-report', report], { encoding: 'utf8' });
    assert.equal(again.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
