'use strict';

// V1.10: black start from a diesel genset. Every case is replayed with both SCXML executors.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { runScenario, buildIeeeReport } = require('../engine/core/state_machine.cjs');

const example = name => JSON.parse(readFileSync(path.join(__dirname, '..', 'examples', name), 'utf8'));
function replay(input) {
  const compiled = runScenario(structuredClone(input), { strictScxml: false });
  const strict = runScenario(structuredClone(input), { strictScxml: true });
  assert.deepStrictEqual(strict, compiled);
  return compiled;
}
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, actual + ' ≠ ' + expected);
const round = x => Math.round(x * 1e6) / 1e6;
const committed = result => result.transitions.filter(row => row.status === 'committed');
const modeChanges = result => committed(result).filter(row => row.before.mode !== row.after.mode)
  .map(row => [row.rule, round(row.timeMin), row.before.mode, row.after.mode]);
const codes = result => result.findings.map(row => row.code);
const waiting = result => result.findings.filter(row => row.code === 'BLACKSTART_WAITING').map(row => row.detail.reason);

const gensetSteps = () => [
  { id: 'BS-DG-START', dynamic_required: false, hold_s: 0, timeout_s: 300 },
  { id: 'BS-DG-BUS', dynamic_required: true, hold_s: 30, timeout_s: 120 },
  { id: 'BS-LOAD', dynamic_required: true, hold_s: 30, timeout_s: 120 }];
const unitAction = (rule, token) => ({ rule, id: 'DG1', token, actual: true, approved: true });

// Off-grid island on ESS1 only. A 0.6 MW discharge from SOC 0.30 reaches SOC_bs = 0.20 at 10 min (M11),
// after which only DG1 can black start the island.
function offGrid() {
  return {
    islandId: 'T-BSG', stepMin: 15, endMin: 30,
    init: { projectType: 'off_grid', initialMode: 'I', approved: true },
    config: {
      reference: { kind: 'ess', id: 'ESS1' },
      sources: [{ id: 'ESS1', kind: 'ess', online: true }],
      storage: [{ id: 'ESS1', baseMWh: 1, energyMWh: 0.30, minMWh: 0.05, maxMWh: 1,
        chargeEfficiency: 1, dischargeEfficiency: 1, dischargeMaxMW: 2, chargeMaxMW: 2 }],
      soc: { ids: ['ESS1'], bs: 0.20, shed: 0.25, start: null, delta: 0.02 },
      units: [{ id: 'DG1', phase: 'OFF', minOffMs: 0, startMs: 60000, warmMs: 60000, minOnMs: 0,
        coolMs: 60000, retryMs: 120000, maxAttempts: 3 }],
      switches: [],
      loads: [{ id: 'CRIT', stage: 'never', served: true }, { id: 'S1', stage: 1, served: true }],
      blackstart: { genset: { unitId: 'DG1', minFuelHours: 4, steps: gensetSteps() } },
    },
    demandMW: { CRIT: 0.4, S1: 0.2 },
    supply: { balanceBy: 'ESS1' },
    events: [],
  };
}
// Host sequence: permit at `at`, then start, warm-up, dead-bus closing, load pickup and the final check.
function sequence(at, recovery = { k11Genset: true, gensetFuelHours: 8 }, tag = '') {
  const events = [
    { id: 'permit', timeMin: at, recovery },
    { id: 'start', timeMin: at + 1, bsFeedback: { stepId: 'BS-DG-START', preconditions: true, actionComplete: true },
      actions: [unitAction('U01', 'u01')] },
    { id: 'warm', timeMin: at + 2, bsFeedback: { stepId: 'BS-DG-START', powerflow: true }, actions: [unitAction('U02', 'u02')] },
    { id: 'ready', timeMin: at + 3, bsFeedback: { stepId: 'BS-DG-BUS', preconditions: true }, actions: [unitAction('U03', 'u03')] },
    { id: 'close', timeMin: at + 3.5, bsFeedback: { stepId: 'BS-DG-BUS', actionComplete: true },
      actions: [unitAction('U04', 'u04')], supply: { balanceBy: 'DG1' } },
    { id: 'bus-ok', timeMin: at + 4, bsFeedback: { stepId: 'BS-DG-BUS', powerflow: true, dynamicPermit: true } },
    { id: 'load', timeMin: at + 4.5, bsFeedback: { stepId: 'BS-LOAD', preconditions: true, actionComplete: true }, service: ['CRIT'] },
    { id: 'done', timeMin: at + 5,
      bsFeedback: { stepId: 'BS-LOAD', powerflow: true, dynamicPermit: true, localReference: true, steadyCapacity: true },
      reference: { kind: 'genset', id: 'DG1' }, supply: { balanceBy: 'DG1' } },
  ];
  for (const event of events) {
    event.id += tag;
    for (const action of event.actions ?? []) action.token += tag;
  }
  return events;
}

test('a genset black start after a controlled shutdown ends with the genset as reference', () => {
  const input = offGrid();
  input.events = sequence(12);
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.deepEqual(modeChanges(result), [['M11', 10, 'I', 'D'], ['M07', 12, 'D', 'B'], ['M08', 17, 'B', 'I']]);
  const entry = committed(result).find(row => row.rule === 'M07');
  assert.deepEqual(entry.blackstartSource, { kind: 'genset', id: 'DG1' });
  assert.equal(result.final.F, 'IG');
  assert.deepEqual(result.final.reference, { kind: 'genset', id: 'DG1' });
  // DG1 carries CRIT (0.4 MW) from 16.5 min to 30 min; storage stays at the reserve.
  near(result.totals.dieselMWh, 0.4 * 13.5 / 60);
  near(result.energyMWh.ESS1, 0.2);
  assert.ok(!codes(result).includes('BLACKSTART_WAITING'));
  const report = buildIeeeReport(result);
  assert.deepEqual(report.transitionMetrics.outageEpisodes[0].blackstartSource, { kind: 'genset', id: 'DG1' });
  assert.equal(report.transitionMetrics.outageEpisodes[0].restoredBy, 'black_start');
});

test('fuel hours stand in for K16 on the genset path', () => {
  // Without minFuelHours the controlled shutdown still needs an explicit continuation fact.
  const noFuelRule = offGrid();
  delete noFuelRule.config.blackstart.genset.minFuelHours;
  noFuelRule.events = sequence(12, { k11Genset: true });
  const pending = replay(noFuelRule);
  assert.deepEqual(modeChanges(pending), [['M11', 10, 'I', 'D']]);
  assert.deepEqual(waiting(pending), ['K16_WINDOW_PENDING']);

  const attested = offGrid();
  delete attested.config.blackstart.genset.minFuelHours;
  attested.events = sequence(12, { k11Genset: true, dieselContinuation: true });
  assert.deepEqual(modeChanges(replay(attested)).map(row => row[0]), ['M11', 'M07', 'M08']);

  const unconfirmed = offGrid();
  unconfirmed.events = [{ id: 'permit', timeMin: 12, recovery: { k11Genset: true } }];
  assert.deepEqual(waiting(replay(unconfirmed)), ['GENSET_FUEL_UNCONFIRMED']);

  const short = offGrid();
  short.events = [{ id: 'permit', timeMin: 12, recovery: { k11Genset: true, gensetFuelHours: 3 } },
    { id: 'refuelled', timeMin: 20, recovery: { gensetFuelHours: 6 } }];
  const refuelled = replay(short);
  assert.deepEqual(waiting(refuelled), ['GENSET_FUEL_INSUFFICIENT']);
  const blocked = refuelled.findings.find(row => row.code === 'BLACKSTART_WAITING');
  assert.deepEqual([blocked.detail.unitId, blocked.detail.fuelHours, blocked.detail.minFuelHours], ['DG1', 3, 4]);
  assert.deepEqual(modeChanges(refuelled).at(-1), ['M07', 20, 'D', 'B']);
});

test('a locked-out or withdrawn genset is not a black start source', () => {
  const locked = offGrid();
  locked.events = [
    { id: 'start', timeMin: 2, actions: [unitAction('U01', 'u01')] },
    { id: 'fail', timeMin: 3, actions: [{ rule: 'U08', id: 'DG1', token: 'u08', actual: true }] },
    { id: 'permit', timeMin: 12, recovery: { k11Genset: true, gensetFuelHours: 8 } }];
  locked.config.units[0].maxAttempts = 1;
  const result = replay(locked);
  assert.deepEqual(modeChanges(result), [['M11', 10, 'I', 'D']]);
  assert.equal(waiting(result).length, 1);
  assert.match(waiting(result)[0], /^GENSET_(STATE_UNCONFIRMED|START_ATTEMPTS_EXHAUSTED)$/);

  const withdrawn = offGrid();
  withdrawn.config.outages = { DG1: ['MAINTENANCE'] };
  withdrawn.events = [{ id: 'permit', timeMin: 12, recovery: { k11Genset: true, gensetFuelHours: 8 } }];
  const masked = replay(withdrawn);
  assert.deepEqual(modeChanges(masked), [['M11', 10, 'I', 'D']]);
  const invalid = masked.findings.find(row => row.code === 'BLACKSTART_PERMIT_INVALIDATED');
  assert.deepEqual(invalid.detail, { unitId: 'DG1', outages: ['MAINTENANCE'] });
});

test('a failed genset step returns to D and the permit must be reported again', () => {
  const input = offGrid();
  input.config.blackstart.retry = { minIntervalMin: 1, maxAttempts: 2 };
  input.events = [
    { id: 'permit', timeMin: 12, recovery: { k11Genset: true, gensetFuelHours: 8 } },
    { id: 'start', timeMin: 13, bsFeedback: { stepId: 'BS-DG-START', preconditions: true, actionFailed: true } },
    ...sequence(18, undefined, '-2')];
  const result = replay(input);
  assert.deepEqual(modeChanges(result), [['M11', 10, 'I', 'D'], ['M07', 12, 'D', 'B'], ['M09', 13, 'B', 'D'],
    ['M07', 18, 'D', 'B'], ['M08', 23, 'B', 'I']]);
  const report = buildIeeeReport(result);
  assert.equal(report.transitionMetrics.outageEpisodes[0].blackstartAttempts, 2);
});

test('the final step must hand the island to the black start genset', () => {
  const input = offGrid();
  input.events = sequence(12);
  input.events.at(-1).reference = { kind: 'ess', id: 'ESS1' };
  const result = replay(input);
  assert.equal(result.status, 'unresolved');
  assert.equal(result.stop.code, 'BLACKSTART_REFERENCE_MISMATCH');
  assert.equal(round(result.throughMin), 17);
});

test('a load step above the genset limit is recorded, not blocked', () => {
  const input = offGrid();
  input.config.blackstart.genset.maxLoadStepMW = 0.3;
  input.events = sequence(12);
  const result = replay(input);
  assert.equal(result.status, 'completed');
  const exceeded = result.findings.filter(row => row.code === 'BLACKSTART_LOAD_STEP_EXCEEDED');
  assert.equal(exceeded.length, 1);
  assert.deepEqual(exceeded[0].detail, { unitId: 'DG1', stepId: 'BS-LOAD', loadIds: ['CRIT'], stepMW: 0.4, maxLoadStepMW: 0.3 });
  input.config.blackstart.genset.maxLoadStepMW = 0.4;
  assert.ok(!codes(replay(input)).includes('BLACKSTART_LOAD_STEP_EXCEEDED'));
});

// Both sources configured: storage first by default.
function bothSources() {
  const input = offGrid();
  Object.assign(input.config.blackstart, { storageId: 'ESS1', budgetMWh: 0.1, requiredPvMW: 0.3, pvStableMin: 5,
    steps: [{ id: 'BS-ESS', dynamic_required: false, hold_s: 30, timeout_s: 120 }] });
  return input;
}

test('with both sources the first ready one in sourcePriority is used', () => {
  // After M11 storage holds 0.15 MWh above its floor, enough for the 0.1 MWh budget, but K16 has no PV window:
  // only the genset satisfies K16 through its fuel.
  const k16 = bothSources();
  k16.events = sequence(12, { k11Other: true, k11Genset: true, gensetFuelHours: 8 });
  const viaGenset = replay(k16);
  assert.deepEqual(committed(viaGenset).find(row => row.rule === 'M07').blackstartSource, { kind: 'genset', id: 'DG1' });
  assert.equal(viaGenset.final.F, 'IG');

  // With a continuation fact both satisfy K16 and storage, first in the default order, is chosen.
  const essFirst = bothSources();
  essFirst.events = [{ id: 'permit', timeMin: 12,
    recovery: { k11Other: true, k11Genset: true, gensetFuelHours: 8, dieselContinuation: true } }];
  assert.deepEqual(committed(replay(essFirst)).find(row => row.rule === 'M07').blackstartSource, { kind: 'ess', id: 'ESS1' });

  const gensetFirst = bothSources();
  gensetFirst.config.blackstart.sourcePriority = ['genset', 'ess'];
  gensetFirst.events = essFirst.events;
  assert.deepEqual(committed(replay(gensetFirst)).find(row => row.rule === 'M07').blackstartSource, { kind: 'genset', id: 'DG1' });

  // Storage below its black start budget: the genset is used and the shortfall is still recorded.
  const lowReserve = bothSources();
  lowReserve.config.blackstart.budgetMWh = 0.2;
  lowReserve.events = essFirst.events;
  const fallback = replay(lowReserve);
  assert.deepEqual(committed(fallback).find(row => row.rule === 'M07').blackstartSource, { kind: 'genset', id: 'DG1' });
  assert.ok(codes(fallback).includes('BLACKSTART_RESERVE_INSUFFICIENT'));
});

test('configuration errors are rejected before the replay starts', () => {
  const cases = [
    [input => { input.config.blackstart.genset.unitId = 'DG9'; }, /unitId 未配置/],
    [input => { input.config.blackstart.genset.minFuelHours = 0; }, /minFuelHours/],
    [input => { input.config.blackstart.sourcePriority = ['ess']; }, /sourcePriority/],
    [input => { input.config.blackstart.budgetMWh = 0.1; }, /须同时配置 blackstart.storageId/],
    [input => { input.config.blackstart = {}; }, /storageId.*genset/],
    [input => { input.config.blackstart.genset.steps = []; }, /./],
  ];
  for (const [mutate, pattern] of cases) {
    const input = offGrid();
    mutate(input);
    assert.throws(() => runScenario(input), pattern);
  }
});

test('the genset example restores the island and reconnects', () => {
  const result = replay(example('blackstart-genset.json'));
  assert.equal(result.status, 'completed');
  assert.deepEqual(modeChanges(result), [['M03', 1, 'G', 'D'], ['M07', 2, 'D', 'B'], ['M08', 7, 'B', 'I'], ['M04', 20, 'I', 'G']]);
  assert.deepEqual(result.findings, []);
  // Diesel: CRIT 0.4 MW over 6–9 min, 0.7 MW over 9–20 min, 0.2 MW in parallel over 20–25 min.
  near(result.totals.dieselMWh, (0.4 * 3 + 0.7 * 11 + 0.2 * 5) / 60);
  near(result.totals.gridMWh, (0.7 * 1 + 0.5 * 5) / 60);
  // Not served: CRIT over 1–6 min and S1 over 1–9 min.
  near(result.totals.physicalENSMWh, (0.4 * 5 + 0.3 * 8) / 60);
  const report = buildIeeeReport(result, { customers: { CRIT: 10, S1: 40 } });
  assert.deepEqual(report.transitionMetrics.outageEpisodes, [{ startMin: 1, entryRule: 'M03', blackstartAttempts: 1,
    blackstartMin: 5, blackstartSource: { kind: 'genset', id: 'DG1' }, endMin: 7, exitRule: 'M08', durationMin: 6,
    restoredBy: 'black_start' }]);
  // CRIT is out for exactly 5 min, which is not longer than sustainedMin = 5 and counts as momentary.
  near(report.reliability.SAIDI_min, 40 * 8 / 50);
  near(report.reliability.MAIDI_min, (10 * 5 + 40 * 8) / 50);
});

// The example gives DG1 a reachable range before its breaker closes; U04 clears it. A resume must not bring it back.
test('a checkpoint taken inside the genset sequence resumes to the same result', () => {
  const input = example('blackstart-genset.json');
  assert.deepEqual(input.unitRanges, { DG1: { minMW: 0, maxMW: 1 } });
  const { checkpoints, ...full } = runScenario(structuredClone(input), { checkpointTimes: [1.5, 4, 6.5, 12] });
  for (const timeMin of [1.5, 4, 6.5, 12]) {
    const { checkpoints: ignored, ...resumed } = runScenario(structuredClone(input), { resume: checkpoints.get(timeMin) });
    assert.deepStrictEqual(resumed, full);
  }
});
