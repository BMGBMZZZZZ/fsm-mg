'use strict';

// Synthetic cases for rules that the three examples never commit, plus regressions for
// engine fixes. Every case is replayed with both SCXML executors.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { runScenario } = require('../engine/core/state_machine.cjs');

const rulesTable = JSON.parse(readFileSync(path.join(__dirname, '..', 'engine', 'model', 'transition_rules.json'), 'utf8'));
const example = name => JSON.parse(readFileSync(path.join(__dirname, '..', 'examples', name), 'utf8'));

function replay(input) {
  const compiled = runScenario(structuredClone(input), { strictScxml: false });
  const strict = runScenario(structuredClone(input), { strictScxml: true });
  assert.deepStrictEqual(strict, compiled);
  return compiled;
}
const round = x => Math.round(x * 1e6) / 1e6;
const committed = result => result.transitions.filter(row => row.status === 'committed');
const modeChanges = result => committed(result).filter(row => row.before.mode !== row.after.mode)
  .map(row => [row.rule, round(row.timeMin), row.before.mode, row.after.mode]);
const codes = result => result.findings.map(row => row.code);
const unit = (result, id) => result.final.units.find(row => row.id === id);

// ---- Synthetic islands -------------------------------------------------------------

// Grid-tied island: PCC closed, ESS1 idle while in G, DG1 off. One essential group and three shed stages.
function gridTied() {
  return {
    islandId: 'T-GRID', stepMin: 15, endMin: 30,
    init: { projectType: 'grid_tied', initialMode: 'G', approved: true },
    config: {
      reference: { kind: 'grid', id: 'PCC' },
      sources: [{ id: 'ESS1', kind: 'ess', online: true }],
      storage: [{ id: 'ESS1', baseMWh: 2, energyMWh: 1.6, minMWh: 0.1, maxMWh: 2,
        chargeEfficiency: 1, dischargeEfficiency: 1, dischargeMaxMW: 3, chargeMaxMW: 3 }],
      soc: { ids: ['ESS1'], bs: null, shed: 0.25, start: null, delta: 0.02 },
      units: [{ id: 'DG1', phase: 'OFF', minOffMs: 0, startMs: 60000, warmMs: 60000, minOnMs: 0,
        coolMs: 60000, retryMs: 120000, maxAttempts: 3 }],
      switches: [{ id: 'PCC', closed: true }, { id: 'TIE', closed: false }],
      loads: [{ id: 'CRIT', stage: 'never', served: true }, { id: 'S1', stage: 1, served: true },
        { id: 'S2', stage: 2, served: true }, { id: 'S3', stage: 3, served: true }],
      restMs: 0,
    },
    demandMW: { CRIT: 0.5, S1: 0.2, S2: 0.2, S3: 0.2 },
    supply: { balanceBy: 'grid' },
    events: [],
  };
}
function gridLoss(timeMin, fastTransfer) {
  return {
    id: 'grid-loss', timeMin, facts: { gridLost: true, ...(fastTransfer === undefined ? {} : { fastTransfer }) },
    actions: [{ rule: 'X01', id: 'PCC', token: 'pcc-trip', actual: true, reason: 'UTILITY', closed: false }],
    ...(fastTransfer ? { reference: { kind: 'ess', id: 'ESS1' }, supply: { balanceBy: 'ESS1' } } : {}),
  };
}
const capacityShed = token => ({ rule: 'L01', token, cause: 'capacity', approved: true, actual: true });

// Off-grid island on ESS1 only. A 0.6 MW net discharge from SOC 0.30 crosses
// SOC_shed = 0.25 at 5 min and SOC_bs = 0.20 at 10 min.
function offGrid() {
  return {
    islandId: 'T-OFF', stepMin: 15, endMin: 30,
    init: { projectType: 'off_grid', initialMode: 'I', approved: true },
    config: {
      reference: { kind: 'ess', id: 'ESS1' },
      sources: [{ id: 'ESS1', kind: 'ess', online: true }],
      storage: [{ id: 'ESS1', baseMWh: 1, energyMWh: 0.30, minMWh: 0.05, maxMWh: 1,
        chargeEfficiency: 1, dischargeEfficiency: 1, dischargeMaxMW: 2, chargeMaxMW: 2 }],
      soc: { ids: ['ESS1'], bs: 0.20, shed: 0.25, start: null, delta: 0.02 },
      units: [], switches: [],
      loads: [{ id: 'CRIT', stage: 'never', served: true }, { id: 'S1', stage: 1, served: true }],
      blackstart: { storageId: 'ESS1', budgetMWh: 0.1, requiredPvMW: 0.3, pvStableMin: 5,
        steps: [{ id: 'BS-1', dynamic_required: false, hold_s: 30, timeout_s: 120 }] },
    },
    demandMW: { CRIT: 0.4, S1: 0.2 },
    supply: { balanceBy: 'ESS1' },
    events: [],
  };
}

// Off-grid IEG: ESS1 is the reference and DG1 carries 0.2 MW of a 0.8 MW essential load.
function offGridWithGenset() {
  const input = offGrid();
  input.endMin = 20;
  input.config.units = [{ id: 'DG1', phase: 'ONLINE', minOffMs: 0, startMs: 60000, warmMs: 60000, minOnMs: 0,
    coolMs: 60000, retryMs: 120000, maxAttempts: 3 }];
  input.config.loads = [{ id: 'CRIT', stage: 'never', served: true }];
  input.demandMW = { CRIT: 0.8 };
  input.supply = { balanceBy: 'ESS1', unitMW: { DG1: 0.2 } };
  return input;
}

// ---- Scenario catalogue (also used by the coverage test) ------------------------------

const scenarios = {
  plannedIslanding() {
    const input = gridTied();
    input.events.push({ id: 'plan-island', timeMin: 2, facts: { plannedIslandComplete: true },
      actions: [{ rule: 'X03', id: 'PCC', token: 'pcc-open', actual: true, approved: true, closed: false }],
      reference: { kind: 'ess', id: 'ESS1' }, supply: { balanceBy: 'ESS1' } });
    return input;
  },
  deadBusGridRestore() {
    const input = gridTied();
    input.events.push(gridLoss(2, false));
    input.events.push({ id: 'grid-back', timeMin: 6, facts: { deadBusGridComplete: true },
      reference: { kind: 'grid', id: 'PCC' }, service: ['CRIT'], supply: { balanceBy: 'grid' },
      actions: [{ rule: 'X04', id: 'PCC', token: 'pcc-ok', actual: true, reason: 'UTILITY' },
        { rule: 'X03', id: 'PCC', token: 'pcc-close', actual: true, approved: true, closed: true }] });
    input.events.push({ id: 'restore-s1', timeMin: 8,
      actions: [{ rule: 'L02', token: 'restore-s1', ids: ['S1'], approved: true, actual: true }] });
    return input;
  },
  exhaustedSheddingBlackout() {
    const input = gridTied();
    input.events.push(gridLoss(2, true));
    input.events.push({ id: 'deficit', timeMin: 5, actions: [capacityShed('c1'), capacityShed('c2'), capacityShed('c3'),
      { rule: 'L04', token: 'l04', approved: true, actual: true }] });
    return input;
  },
  physicalBlackout() {
    const input = gridTied();
    input.events.push(gridLoss(2, true));
    input.events.push({ id: 'ess-trip', timeMin: 5, facts: { physicalBlackout: true },
      actions: [{ rule: 'X01', id: 'ESS1', token: 'ess-trip', actual: true, reason: 'PCS_TRIP' }] });
    return input;
  },
  automaticTransfer() {
    const input = gridTied();
    input.events.push({ id: 'ats', timeMin: 3,
      actions: [{ rule: 'X02', id: 'TIE', token: 'ats', actual: true, approved: true, closed: true }] });
    return input;
  },
  restoreTimerReset() {
    // stepMin 5: the shed at 4 min locks restoration only for main step 0.
    const input = gridTied();
    input.stepMin = 5;
    input.endMin = 10;
    input.config.restMs = 60000;
    const restore = (id, timeMin) => ({ id, timeMin,
      actions: [{ rule: 'L02', token: id, ids: ['S1'], approved: true, actual: true }] });
    input.events.push(gridLoss(2, true));
    input.events.push({ id: 'shed', timeMin: 4, actions: [capacityShed('c1')] });
    input.events.push(restore('restore-a', 6));
    input.events.push({ id: 'reset', timeMin: 6.5, actions: [{ rule: 'L03', token: 'reset', ids: ['S1'], actual: true }] });
    input.events.push(restore('restore-b', 7));
    input.events.push(restore('restore-c', 8.5));
    return input;
  },
  gridParallelGenset() {
    const input = gridTied();
    const step = (rule, timeMin, extra = {}) => ({ id: rule, timeMin,
      actions: [{ rule, id: 'DG1', token: rule, approved: true, actual: true }], ...extra });
    input.events.push(step('U01', 1), step('U02', 2), step('U03', 3),
      step('U04', 4, { supply: { balanceBy: 'grid', unitMW: { DG1: 0.3 } } }),
      step('U05', 6), step('U06', 7, { supply: { balanceBy: 'grid' } }), step('U07', 8));
    return input;
  },
  controlledShutdown() {
    return offGrid();
  },
  restoreWindowBlackstart() {
    const input = offGrid();
    input.events.push({ id: 'k11', timeMin: 12, recovery: { k11Other: true, pvAvailableMW: 0.5 } });
    return input;
  },
  automaticSocShed() {
    const input = offGrid();
    input.config.autoShedPermitted = true;
    return input;
  },
  gensetTakeoverAndBack() {
    const input = offGridWithGenset();
    input.events.push({ id: 'f03', timeMin: 10, actions: [{ rule: 'F03', id: 'DG1', token: 'f03', actual: true, approved: true }],
      supply: { unitMW: { DG1: 0.8 }, storageMW: { ESS1: 0 } } });
    input.events.push({ id: 'f05', timeMin: 14, actions: [{ rule: 'F05', id: 'ESS1', token: 'f05', actual: true, approved: true }],
      supply: { balanceBy: 'ESS1', unitMW: { DG1: 1.0 } } });
    return input;
  },
  gensetTripAndRestart() {
    const input = offGridWithGenset();
    input.endMin = 7;
    input.events.push({ id: 'trip', timeMin: 2, actions: [{ rule: 'U10', id: 'DG1', token: 'trip', actual: true }],
      supply: { balanceBy: 'ESS1' } });
    input.events.push({ id: 'reset', timeMin: 5, actions: [{ rule: 'U09', id: 'DG1', token: 'reset', actual: true, approved: true }] });
    input.events.push({ id: 'restart', timeMin: 6, actions: [{ rule: 'U01', id: 'DG1', token: 'restart', actual: true, approved: true }] });
    input.events.push({ id: 'start-fail', timeMin: 6.5, actions: [{ rule: 'U08', id: 'DG1', token: 'start-fail', actual: true }] });
    return input;
  },
  lastGensetNormalStop() {
    const input = offGridWithGenset();
    input.endMin = 8;
    input.events.push({ id: 'unload', timeMin: 2, actions: [{ rule: 'U05', id: 'DG1', token: 'unload', actual: true, approved: true }] });
    input.events.push({ id: 'open', timeMin: 3, actions: [{ rule: 'U06', id: 'DG1', token: 'open', actual: true, approved: true }],
      supply: { balanceBy: 'ESS1' } });
    return input;
  },
  abortBlackstartToGrid() {
    const input = example('blackstart.json');
    input.config.allowAbortBlackstart = true;
    input.events = input.events.filter(event => event.timeMin <= 2.5);
    input.events.push({ id: 'abort-to-grid', timeMin: 2.8, facts: { abortAndGridComplete: true },
      reference: { kind: 'grid', id: 'PCC' }, supply: { balanceBy: 'grid' },
      actions: [{ rule: 'X04', id: 'PCC', token: 'pcc-release', actual: true, reason: 'BS-1SHARP-OUTAGE' },
        { rule: 'X03', id: 'PCC', token: 'pcc-close', actual: true, approved: true, closed: true }] });
    input.endMin = 4;
    return input;
  },
  // V1.11: F04, a READY genset closes and takes the reference directly (IE to IG).
  directGensetTakeover() {
    return example('genset-handover.json');
  },
  // V1.12: F09, storage takes the reference when both gensets on a shared tank run dry.
  storageTakeoverAfterReferenceLoss() {
    return example('shared-tank-takeover.json');
  },
  blackstartFailureAndRetry() {
    const input = example('blackstart.json');
    // The retry 0.5 min after the failure needs an explicit interval below the 10 min typical default.
    input.config.blackstart.retry = { minIntervalMin: 0.5, maxAttempts: 3 };
    const action = input.events.find(event => event.id === 'bs-1sharp/ess-voltage-action');
    action.bsFeedback = { stepId: 'BS-ESS-VOLTAGE', preconditions: true, actionFailed: true };
    input.events = input.events.filter(event => event.timeMin <= action.timeMin);
    input.events.push({ id: 'retry-permit', timeMin: 3,
      recovery: { k11Other: true, deadBusGridComplete: false, gridRestorePriority: false } });
    input.endMin = 3.5;
    return input;
  },
};

// ---- Island mode rules ------------------------------------------------------------------

test('M02 commits planned islanding only after the PCC actually opens', () => {
  const result = replay(scenarios.plannedIslanding());
  assert.deepEqual(modeChanges(result), [['M02', 2, 'G', 'I']]);
  assert.equal(result.final.F, 'IE');

  const closed = scenarios.plannedIslanding();
  closed.events[0].actions = [];
  const blocked = replay(closed);
  assert.equal(blocked.status, 'unresolved');
  assert.equal(blocked.stop.code, 'PCC_MODE_MISMATCH');
  assert.equal(blocked.final.mode, 'G');
});

test('M03 then M06 restores a dead bus from the grid and later groups follow L02', () => {
  const result = replay(scenarios.deadBusGridRestore());
  assert.deepEqual(modeChanges(result), [['M03', 2, 'G', 'D'], ['M06', 6, 'D', 'G']]);
  const restore = committed(result).find(row => row.rule === 'L02');
  assert.deepEqual([restore.timeMin, restore.ids], [8, ['S1']]);
  assert.deepEqual(result.final.loads.filter(g => g.served).map(g => g.id), ['CRIT', 'S1']);
});

test('M05 follows an independently confirmed physical blackout', () => {
  const result = replay(scenarios.physicalBlackout());
  assert.deepEqual(modeChanges(result), [['M01', 2, 'G', 'I'], ['M05', 5, 'I', 'D']]);
  assert.equal(result.controlledShutdown, false);
});

test('L04 requests M05 after all sheddable groups are cut', () => {
  const result = replay(scenarios.exhaustedSheddingBlackout());
  assert.deepEqual(committed(result).filter(row => row.timeMin === 5).map(row => row.rule),
    ['L01', 'L01', 'L01', 'L04', 'M05']);
  assert.deepEqual(modeChanges(result).at(-1), ['M05', 5, 'I', 'D']);
});

test('L04 is accepted when the project has fewer than three shed stages', () => {
  // Rule table from=L3 means "no sheddable group left". With two stages the deepest level is L2.
  const input = scenarios.exhaustedSheddingBlackout();
  input.config.loads = input.config.loads.filter(g => g.id !== 'S3');
  delete input.demandMW.S3;
  input.events[1].actions.splice(2, 1);
  const result = replay(input);
  assert.deepEqual(modeChanges(result).at(-1), ['M05', 5, 'I', 'D']);
  assert.ok(!codes(result).includes('L04_SOURCE_STATE_MISMATCH'));

  const early = scenarios.exhaustedSheddingBlackout();
  early.events[1].actions.splice(1, 2);
  const blocked = replay(early);
  assert.equal(blocked.final.mode, 'I');
  assert.ok(codes(blocked).includes('L04_SOURCE_STATE_MISMATCH'));
});

test('M11 shuts down at the armed SOC_bs crossing and records an unacted SOC_shed edge', () => {
  const result = replay(scenarios.controlledShutdown());
  assert.equal(result.status, 'completed');
  assert.deepEqual(modeChanges(result), [['M11', 10, 'I', 'D']]);
  assert.deepEqual(committed(result).find(row => row.rule === 'M11').reasonCodes, ['CONTROLLED_SHUTDOWN']);
  assert.equal(result.controlledShutdown, true);
  assert.deepEqual(result.socArmed, { bs: false, shed: false });
  const unacted = result.findings.find(row => row.code === 'SOC_SHED_EDGE_UNACTED');
  assert.equal(round(unacted.timeMin), 5);
  assertCloseMWh(result.energyMWh.ESS1, 0.20);
});

test('automatic SOC shedding cuts stage 1 at the SOC_shed crossing before M11', () => {
  const result = replay(scenarios.automaticSocShed());
  const shed = committed(result).find(row => row.rule === 'L01');
  assert.equal(round(shed.timeMin), 5);
  assert.equal(shed.action.cause, 'soc');
  assert.deepEqual(modeChanges(result), [['M11', 12.5, 'I', 'D']]);
  assert.ok(!codes(result).includes('SOC_SHED_EDGE_UNACTED'));
});

test('after M11 the black start waits for the K16 PV window and records why', () => {
  const result = replay(scenarios.restoreWindowBlackstart());
  assert.deepEqual(modeChanges(result), [['M11', 10, 'I', 'D'], ['M07', 17, 'D', 'B']]);
  const waiting = result.findings.filter(row => row.code === 'BLACKSTART_WAITING');
  assert.deepEqual(waiting.map(row => [row.timeMin, row.detail.reason, row.detail.windowDueMin]),
    [[12, 'K16_WINDOW_PENDING', 17]]);
});

test('M10 aborts black start when the grid has actually re-energised the bus', () => {
  const result = replay(scenarios.abortBlackstartToGrid());
  assert.deepEqual(modeChanges(result), [['M03', 1, 'G', 'D'], ['M07', 2, 'D', 'B'], ['M10', 2.8, 'B', 'G']]);
});

test('M09 returns to D and a retry needs a fresh K11 permit', () => {
  const result = replay(scenarios.blackstartFailureAndRetry());
  assert.deepEqual(modeChanges(result),
    [['M03', 1, 'G', 'D'], ['M07', 2, 'D', 'B'], ['M09', 2.5, 'B', 'D'], ['M07', 3, 'D', 'B']]);
  assert.equal(result.steps.find(row => row.phase === 'FAILED').reason, 'ACTION_FAILED');
});

// ---- Source, unit, topology and load layers ---------------------------------------------

test('F03 takes over at the SOC_bs crossing instead of M11, and F05 hands back to storage', () => {
  const result = replay(scenarios.gensetTakeoverAndBack());
  assert.deepEqual(committed(result).map(row => [row.rule, round(row.timeMin), row.after.F]),
    [['F03', 10, 'IG'], ['F05', 14, 'IEG']]);
  assert.equal(result.final.reference.id, 'ESS1');
  assert.deepEqual(modeChanges(result), []);
});

test('U10, U09, U01 and U08 follow the unit lifecycle after a trip', () => {
  const result = replay(scenarios.gensetTripAndRestart());
  assert.deepEqual(committed(result).map(row => [row.rule, row.timeMin, row.after.F]),
    [['U10', 2, 'IE'], ['U09', 5, 'IE'], ['U01', 6, 'IE'], ['U08', 6.5, 'IE']]);
  assert.equal(unit(result, 'DG1').phase, 'LOCKED');
  assert.equal(unit(result, 'DG1').attempts, 1);
});

test('a reset in the same frame as a new trip does not clear the new lock', () => {
  const input = offGridWithGenset();
  input.endMin = 4;
  input.events.push({ id: 'trip+reset', timeMin: 2, supply: { balanceBy: 'ESS1' }, actions: [
    { rule: 'U10', id: 'DG1', token: 'trip', actual: true },
    { rule: 'U09', id: 'DG1', token: 'reset', actual: true, approved: true, manualReset: true }] });
  const result = replay(input);
  assert.equal(unit(result, 'DG1').phase, 'LOCKED');
  const reset = result.transitions.find(row => row.rule === 'U09');
  assert.deepEqual([reset.status, reset.reason], ['blocked', 'UNIT_WRONG_PHASE']);

  // A repair (X04) and a reset in one frame still apply in that order.
  const repaired = offGridWithGenset();
  repaired.endMin = 6;
  repaired.events.push({ id: 'fault', timeMin: 2, supply: { balanceBy: 'ESS1' }, actions: [
    { rule: 'U10', id: 'DG1', token: 'trip', actual: true },
    { rule: 'X01', id: 'DG1', token: 'fault', actual: true, reason: 'FAULT' }] });
  repaired.events.push({ id: 'repair+reset', timeMin: 5, actions: [
    { rule: 'U09', id: 'DG1', token: 'reset', actual: true, approved: true, manualReset: true },
    { rule: 'X04', id: 'DG1', token: 'repair', actual: true, reason: 'FAULT' }] });
  const after = replay(repaired);
  assert.equal(unit(after, 'DG1').phase, 'OFF');
});

test('F02 is derived when the last genset opens after a normal stop', () => {
  const result = replay(scenarios.lastGensetNormalStop());
  assert.deepEqual(committed(result).map(row => [row.rule, row.timeMin, row.after.F]),
    [['U05', 2, 'IEG'], ['U06', 3, 'IE'], ['F02', 3, 'IE']]);
});

test('F06 and F07 follow a grid-parallel genset through U01 to U07', () => {
  const result = replay(scenarios.gridParallelGenset());
  assert.deepEqual(committed(result).map(row => row.rule),
    ['U01', 'U02', 'U03', 'U04', 'F06', 'U05', 'U06', 'F07', 'U07']);
  assert.equal(unit(result, 'DG1').phase, 'OFF');
  assert.equal(result.final.F, 'G0');
});

test('X02 records an automatic transfer switch closing', () => {
  const result = replay(scenarios.automaticTransfer());
  assert.deepEqual(committed(result).map(row => [row.rule, row.timeMin]), [['X02', 3]]);
  assert.equal(result.final.switches.find(sw => sw.id === 'TIE').closed, true);
});

test('L03 resets the restore hold so L02 waits a full restMs again', () => {
  const result = replay(scenarios.restoreTimerReset());
  assert.deepEqual(result.transitions.filter(row => /^L0[23]$/.test(row.rule))
    .map(row => [row.rule, row.timeMin, row.status, row.reason ?? null]), [
    ['L02', 6, 'blocked', 'RESTORE_TIMER_PENDING'],
    ['L03', 6.5, 'committed', null],
    ['L02', 7, 'blocked', 'RESTORE_TIMER_PENDING'],
    ['L02', 8.5, 'committed', null],
  ]);
  assert.equal(result.final.L, 'L0');
});

// ---- Regressions for engine fixes -------------------------------------------------------

test('black start is refused while the PCC is still closed', () => {
  const input = example('blackstart.json');
  input.events[0].actions = input.events[0].actions.filter(action => action.id !== 'PCC');
  const result = replay(input);
  assert.equal(result.status, 'unresolved');
  assert.equal(result.stop.code, 'PCC_MODE_MISMATCH');
  assert.equal(result.stop.detail.mode, 'B');
  assert.equal(result.throughMin, 2);
  assert.ok(!committed(result).some(row => row.rule === 'M07'));
  assert.ok(!result.intervals.some(row => row.mode === 'B'));
});

test('a masked black-start storage invalidates K11 until a fresh permit after repair', () => {
  const input = example('blackstart.json');
  const permit = input.events.find(event => event.id === 'bs-1sharp/entry-permit');
  permit.recovery.gridRestorePriority = true;
  input.events = input.events.filter(event => event.timeMin <= 2);
  input.events.push(
    { id: 'ess-fault', timeMin: 2.2, actions: [{ rule: 'X01', id: 'ESS1', token: 'ess-fault', actual: true, reason: 'PCS_FAULT' }] },
    { id: 'permit-while-masked', timeMin: 2.3, recovery: { k11Other: true, gridRestorePriority: false } },
    { id: 'ess-repair', timeMin: 3, actions: [{ rule: 'X04', id: 'ESS1', token: 'ess-repair', actual: true, reason: 'PCS_FAULT' }] },
    { id: 'fresh-permit', timeMin: 3.5, recovery: { k11Other: true } });
  input.endMin = 3.6;
  const result = replay(input);
  assert.deepEqual(modeChanges(result), [['M03', 1, 'G', 'D'], ['M07', 3.5, 'D', 'B']]);
  assert.deepEqual(result.findings.map(row => [row.code, row.timeMin]), [
    ['BLACKSTART_WAITING', 2], ['BLACKSTART_PERMIT_INVALIDATED', 2.2], ['BLACKSTART_PERMIT_INVALIDATED', 2.3]]);
  assert.equal(result.findings[0].detail.reason, 'GRID_RESTORE_PRIORITY');
});

test('a step check that arrives after the hold expiry is waited for', () => {
  const input = example('blackstart.json');
  input.events.find(event => event.id === 'bs-1sharp/ess-voltage-verification').timeMin = 3.2;
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.deepEqual(modeChanges(result).map(row => row[0]), ['M03', 'M07', 'M08', 'M04']);
  const atExpiry = result.steps.find(row => row.timeMin === 3);
  assert.deepEqual([atExpiry.phase, atExpiry.reason, atExpiry.bsStepQuality], ['CHECK', 'WAIT_CHECK', 'pending']);
  assert.equal(result.steps.find(row => row.completedStepId === 'BS-ESS-VOLTAGE').timeMin, 3.2);
});

test('feedback for another step neither completes nor stalls the current step', () => {
  const input = example('blackstart.json');
  input.events.push({ id: 'repeat-step-1-check', timeMin: 3.2,
    bsFeedback: { stepId: 'BS-ESS-VOLTAGE', powerflow: true, dynamicPermit: true } });
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.findings.map(row => [row.code, row.timeMin, row.detail.stepId]),
    [['FEEDBACK_FOR_OTHER_STEP', 3.2, 'BS-AUX-RESTORATION']]);
  assert.equal(result.steps.find(row => row.completedStepId === 'BS-AUX-RESTORATION').timeMin, 4);
});

test('a step check sent before the hold expires is not used as evidence', () => {
  const input = example('blackstart.json');
  const check = input.events.find(event => event.id === 'bs-1sharp/ess-voltage-verification');
  input.events.push({ ...structuredClone(check), id: 'early-check', timeMin: 2.8 });
  check.timeMin = 3.2;
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.findings.map(row => [row.code, row.timeMin]), [['CHECK_BEFORE_HOLD_EXPIRY', 2.8]]);
  assert.equal(result.steps.find(row => row.completedStepId === 'BS-ESS-VOLTAGE').timeMin, 3.2);
});

test('a step check frame with a missing item still stops as unknown', () => {
  const input = example('blackstart.json');
  delete input.events.find(event => event.id === 'bs-1sharp/ess-voltage-verification').bsFeedback.dynamicPermit;
  const result = replay(input);
  assert.equal(result.stop.code, 'UNKNOWN_DYNAMIC_PERMIT');
  assert.equal(result.throughMin, 3);
});

test('V1.3: same-frame failure and grid restoration commit M10, or stop when abort is not permitted', () => {
  const input = scenarios.abortBlackstartToGrid();
  input.events.at(-1).bsFeedback = { stepId: 'BS-ESS-VOLTAGE', physicalFailure: true };
  const result = replay(input);
  assert.deepEqual(modeChanges(result).at(-1), ['M10', 2.8, 'B', 'G']);
  assert.ok(!committed(result).some(row => row.rule === 'M09'));

  input.config.allowAbortBlackstart = false;
  const refused = replay(input);
  assert.equal(refused.status, 'unresolved');
  assert.equal(refused.stop.code, 'BLACKSTART_EXIT_CONFLICT');
  assert.equal(refused.final.mode, 'B');
  assert.ok(!committed(refused).some(row => ['M09', 'M10'].includes(row.rule)));
});

test('unknown transfer outcomes stop with their own codes', () => {
  const grid = gridTied();
  grid.events.push(gridLoss(2));
  const lost = replay(grid);
  assert.deepEqual([lost.stop.code, lost.throughMin], ['GRID_LOSS_TRANSFER_UNRESOLVED', 2]);

  const genset = replay(offGridWithGenset());
  assert.equal(genset.stop.code, 'GENSET_TRANSFER_UNRESOLVED');
  assert.equal(round(genset.throughMin), 10);
  assert.deepEqual(genset.stop.detail.onlineGensets, ['DG1']);

  // The reference genset trips in IG with neither a storage takeover nor a blackout fact.
  const lostReference = scenarios.gensetTakeoverAndBack();
  lostReference.events[1] = { id: 'reference-trip', timeMin: 12, supply: { storageMW: { ESS1: 0 } },
    actions: [{ rule: 'U10', id: 'DG1', token: 'reference-trip', actual: true }] };
  const lost2 = replay(lostReference);
  assert.deepEqual([lost2.stop.code, lost2.throughMin, lost2.stop.detail.reference.id],
    ['REFERENCE_SOURCE_LOST', 12, 'DG1']);
});

// ---- V1.3 model decisions ---------------------------------------------------------------

// Grid-tied island with reserve protection: SOC_bs 0.20, SOC_shed 0.25. The grid trips at 2 min
// and storage takes over at the given initial energy (1 MWh base, so energy equals SOC).
function reserveProtected(energyMWh) {
  return {
    islandId: 'T-V13', stepMin: 15, endMin: 10,
    init: { projectType: 'grid_tied', initialMode: 'G', approved: true },
    config: {
      reference: { kind: 'grid', id: 'PCC' },
      sources: [{ id: 'ESS1', kind: 'ess', online: true }],
      storage: [{ id: 'ESS1', baseMWh: 1, energyMWh, minMWh: 0.05, maxMWh: 1,
        chargeEfficiency: 1, dischargeEfficiency: 1, dischargeMaxMW: 3, chargeMaxMW: 3 }],
      soc: { ids: ['ESS1'], bs: 0.20, shed: 0.25, start: null, delta: 0.02 },
      units: [{ id: 'DG1', phase: 'OFF', minOffMs: 0, startMs: 60000, warmMs: 60000, minOnMs: 0, coolMs: 60000 }],
      switches: [{ id: 'PCC', closed: true }],
      loads: [{ id: 'CRIT', stage: 'never', served: true }, { id: 'S1', stage: 1, served: true }],
    },
    demandMW: { CRIT: 0.5, S1: 0.2 },
    supply: { balanceBy: 'grid' },
    events: [gridLoss(2, true)],
  };
}

test('V1.3: islanding with SOC already below SOC_bs shuts down at the same instant', () => {
  const result = replay(reserveProtected(0.19));
  assert.equal(result.status, 'completed');
  assert.deepEqual(modeChanges(result), [['M01', 2, 'G', 'I'], ['M11', 2, 'I', 'D']]);
  const shutdown = committed(result).find(row => row.rule === 'M11');
  assert.equal(shutdown.eventId, 'soc-instant@2');
  assert.equal(result.controlledShutdown, true);
  assert.equal(result.modeHours.I, 0);
  assertCloseMWh(result.energyMWh.ESS1, 0.19);
});

test('V1.3: a loaded genset takes over at entry instead of M11, unless F03 is ruled out', () => {
  const takeover = reserveProtected(0.19);
  takeover.config.units[0].phase = 'ONLINE';
  takeover.supply = { balanceBy: 'grid', unitMW: { DG1: 0.2 } };
  takeover.events[0].actions.push({ rule: 'F03', id: 'DG1', token: 'f03', actual: true, approved: true });
  takeover.events[0].supply = { unitMW: { DG1: 0.7 }, storageMW: { ESS1: 0 } };
  const kept = replay(takeover);
  assert.deepEqual(modeChanges(kept), [['M01', 2, 'G', 'I']]);
  assert.equal(kept.final.F, 'IG');

  const noTakeover = reserveProtected(0.19);
  noTakeover.config.units[0].phase = 'ONLINE';
  noTakeover.events[0].facts.f03Ready = false;
  noTakeover.events[0].supply = { balanceBy: 'ESS1', unitMW: { DG1: 0.2 } };
  assert.deepEqual(modeChanges(replay(noTakeover)), [['M01', 2, 'G', 'I'], ['M11', 2, 'I', 'D']]);
});

test('V1.3: entering between SOC_bs and SOC_shed sheds at entry; below SOC_start requests a start', () => {
  const shedding = reserveProtected(0.22);
  shedding.config.autoShedPermitted = true;
  const shed = replay(shedding);
  const cut = committed(shed).find(row => row.rule === 'L01');
  assert.deepEqual([cut.timeMin, cut.action.cause, cut.ids], [2, 'soc', ['S1']]);
  assert.deepEqual(modeChanges(shed).at(-1), ['M11', 4.4, 'I', 'D']);

  const starting = reserveProtected(0.22);
  Object.assign(starting.config, { startUnit: 'DG1', autoStartPermitted: true });
  starting.config.soc.start = 0.5;
  const started = replay(starting);
  const start = committed(started).find(row => row.rule === 'U01');
  assert.deepEqual([start.timeMin, start.action.token], [2, 'soc-start-entry-1']);
  assert.deepEqual(started.findings.map(row => [row.code, row.timeMin]), [['SOC_SHED_EDGE_UNACTED', 2]]);
});

test('V1.3: every islanding from G re-arms the SOC latches', () => {
  // bs disabled; SOC 0.27 crosses SOC_shed 0.25 at 3 min, the grid returns at 4 min without
  // recharging, and the second islanding at 6 min starts at SOC 0.24 below the threshold.
  const input = reserveProtected(0.27);
  input.config.soc.bs = null;
  input.demandMW = { CRIT: 0.4, S1: 0.2 };
  input.events = [
    { ...gridLoss(1, true) },
    { id: 'resync', timeMin: 4, facts: { resyncComplete: true }, reference: { kind: 'grid', id: 'PCC' },
      supply: { balanceBy: 'grid' }, actions: [
        { rule: 'X04', id: 'PCC', token: 'pcc-ok', actual: true, reason: 'UTILITY' },
        { rule: 'X03', id: 'PCC', token: 'pcc-close', actual: true, approved: true, closed: true }] },
    { ...gridLoss(6, true), id: 'grid-loss-2',
      actions: [{ rule: 'X01', id: 'PCC', token: 'pcc-trip-2', actual: true, reason: 'UTILITY', closed: false }] },
  ];
  const result = replay(input);
  assert.deepEqual(modeChanges(result), [['M01', 1, 'G', 'I'], ['M04', 4, 'I', 'G'], ['M01', 6, 'G', 'I']]);
  assert.deepEqual(result.findings.map(row => [row.code, round(row.timeMin)]),
    [['SOC_SHED_EDGE_UNACTED', 3], ['SOC_SHED_EDGE_UNACTED', 6]]);
});

test('V1.3: planned islanding requires SOC_isl above SOC_bs', () => {
  const planned = (energyMWh, soc) => {
    const input = scenarios.plannedIslanding();
    input.config.storage[0].energyMWh = energyMWh;
    input.config.storage[0].baseMWh = 2;
    Object.assign(input.config.soc, soc);
    return input;
  };
  assert.deepEqual(modeChanges(replay(planned(1.6, { bs: 0.20, isl: 0.5 }))), [['M02', 2, 'G', 'I']]);
  const low = replay(planned(0.8, { bs: 0.20, isl: 0.5 }));
  assert.deepEqual([low.stop.code, low.stop.detail.soc, low.final.mode], ['PLAN_ISLAND_SOC_INSUFFICIENT', 0.4, 'G']);
  assert.equal(replay(planned(1.6, { bs: 0.20 })).stop.code, 'SOC_ISL_REQUIRED');
  assert.deepEqual(modeChanges(replay(planned(1.6, { bs: null }))), [['M02', 2, 'G', 'I']]);
  assert.throws(() => runScenario(planned(1.6, { bs: 0.20, isl: 0.20 })), /soc\.isl/);
});

test('V1.3: M10 also outranks a validated last step reported in the same frame', () => {
  const input = example('blackstart.json');
  input.config.allowAbortBlackstart = true;
  const last = input.events.find(event => event.id === 'bs-1sharp/pv-pickup-verification');
  Object.assign(last, { facts: { abortAndGridComplete: true }, reference: { kind: 'grid', id: 'PCC' },
    supply: { balanceBy: 'grid', renewableMW: { PV1: 0.1 } }, actions: [
      { rule: 'X04', id: 'PCC', token: 'pcc-release', actual: true, reason: 'BS-1SHARP-OUTAGE' },
      { rule: 'X03', id: 'PCC', token: 'pcc-close', actual: true, approved: true, closed: true }] });
  input.events = input.events.filter(event => event.timeMin <= last.timeMin);
  input.endMin = 7;
  assert.deepEqual(modeChanges(replay(input)).at(-1), ['M10', 5.5, 'B', 'G']);
});

test('V1.3: black-start entry, check and total timeouts', () => {
  const entry = example('blackstart.json');
  entry.config.blackstart.steps[1].entry_timeout_s = 60;
  entry.events = entry.events.filter(event => event.timeMin <= 3);
  entry.endMin = 4.5;
  const late = replay(entry);
  assert.deepEqual(modeChanges(late).at(-1), ['M09', 4, 'B', 'D']);
  assert.equal(late.steps.at(-1).reason, 'ENTRY_TIMEOUT');

  const check = example('blackstart.json');
  check.config.blackstart.steps[0].check_timeout_s = 6;
  check.events.find(event => event.id === 'bs-1sharp/ess-voltage-verification').timeMin = 3.2;
  const unresolvedCheck = replay(check);
  assert.deepEqual([unresolvedCheck.stop.code, unresolvedCheck.throughMin, unresolvedCheck.final.mode],
    ['UNKNOWN_CHECK_TIMEOUT', 3.1, 'B']);

  const total = example('blackstart.json');
  total.config.blackstart.maxDurationMin = 3;
  total.events = total.events.filter(event => event.timeMin <= 4.5);
  total.endMin = 5.2;
  const capped = replay(total);
  assert.deepEqual(modeChanges(capped).at(-1), ['M09', 5, 'B', 'D']);
  assert.equal(capped.steps.at(-1).reason, 'BLACKSTART_TIMEOUT');

  // The last check arriving exactly at the deadline still completes the sequence.
  const onTime = example('blackstart.json');
  onTime.config.blackstart.maxDurationMin = 3.5;
  assert.deepEqual(modeChanges(replay(onTime)).map(row => row[0]), ['M03', 'M07', 'M08', 'M04']);
});

test('V1.3: closing the PCC requires the grid side to be available for gridStableMin', () => {
  const early = example('blackstart.json');
  early.config.gridStableMin = 5;
  const tooEarly = replay(early);
  assert.equal(tooEarly.stop.code, 'GRID_STABLE_TIME_NOT_MET');
  assert.deepEqual(tooEarly.stop.detail, { availableSinceMin: 11, gridStableMin: 5, earliestMin: 16 });

  const stable = example('blackstart.json');
  stable.config.gridStableMin = 5;
  const resync = stable.events.at(-1);
  stable.events.splice(-1, 0, { id: 'grid-available', timeMin: 6, actions: [resync.actions.shift()] });
  assert.deepEqual(modeChanges(replay(stable)).at(-1), ['M04', 11, 'I', 'G']);

  // M06 after a grid loss reported without a PCC outage needs an explicit availability time.
  const deadBus = gridTied();
  deadBus.config.gridStableMin = 2;
  deadBus.events = [
    { id: 'loss', timeMin: 1, facts: { gridLost: true, fastTransfer: false },
      actions: [{ rule: 'X03', id: 'PCC', token: 'pcc-open', actual: true, approved: true, closed: false }] },
    { id: 'restore', timeMin: 6, facts: { deadBusGridComplete: true }, reference: { kind: 'grid', id: 'PCC' },
      service: ['CRIT'], supply: { balanceBy: 'grid' },
      actions: [{ rule: 'X03', id: 'PCC', token: 'pcc-close', actual: true, approved: true, closed: true }] }];
  assert.equal(replay(deadBus).stop.code, 'GRID_STABLE_TIME_UNKNOWN');
  deadBus.events.splice(1, 0, { id: 'grid-back', timeMin: 3, facts: { gridAvailable: true } });
  assert.deepEqual(modeChanges(replay(deadBus)), [['M03', 1, 'G', 'D'], ['M06', 6, 'D', 'G']]);
});

test('V1.3: a checkpoint keeps the grid availability time for the T_stab check', () => {
  const input = example('blackstart.json');
  input.config.gridStableMin = 5;
  const resync = input.events.at(-1);
  input.events.splice(-1, 0, { id: 'grid-available', timeMin: 9, actions: [resync.actions.shift()] }, { id: 'marker', timeMin: 10 });
  const full = replay(input);
  assert.deepEqual([full.stop.code, full.stop.detail.availableSinceMin], ['GRID_STABLE_TIME_NOT_MET', 9]);
  const checkpoint = runScenario(structuredClone(input), { checkpointTimes: [10] }).checkpoints.get(10);
  assert.deepEqual(checkpoint.gridAvailability, { status: 'available', sinceMin: 9 });
  const { checkpoints, ...resumed } = runScenario(structuredClone(input), { resume: checkpoint });
  assert.equal(checkpoints, undefined);
  assert.deepStrictEqual(resumed, full);
});

test('V1.3: the SCXML treats an armed instant sample at or below a threshold as an edge', () => {
  const { createModel } = require('../engine/model/scxml_model.cjs');
  const sample = (socSeq, soc, extra = {}) => ({ socSeq, socPrev: soc, socNow: soc, socBs: 0.2, socShed: 0.25,
    deltaSoc: 0.02, netDischarge: true, instant: true, ...extra });
  for (const strict of [false, true]) {
    const islanded = createModel(strict);
    islanded.send('fsm.init', { projectType: 'off_grid', initialMode: 'I', approved: true });
    islanded.send('fsm.soc', sample(1, 0.19));
    assert.deepEqual([islanded.context.bsEdge, islanded.context.shedEdge, islanded.context.bsArmed], [true, true, false]);
    islanded.send('fsm.evaluate', { ready: { M11: true }, f03Ready: false, reserveRelease: false, socSeq: 1 });
    assert.equal(islanded.state, 'D');

    const invalid = createModel(strict);
    invalid.send('fsm.init', { projectType: 'off_grid', initialMode: 'I', approved: true });
    invalid.send('fsm.soc', sample(1, 0.19, { socNow: 0.18 }));
    assert.equal(invalid.context.socIssue, 'SOC_INSTANT_INVALID');

    // After a black start (M08) both latches stay disarmed until SOC recovers by the hysteresis.
    const recovered = createModel(strict);
    recovered.send('fsm.init', { projectType: 'off_grid', initialMode: 'D', approved: true });
    recovered.send('fsm.evaluate', { ready: { M07: true } });
    recovered.send('fsm.evaluate', { ready: { M08: true }, bsStepQuality: 'validated' });
    recovered.send('fsm.soc', sample(1, 0.19));
    assert.deepEqual([recovered.state, recovered.context.bsEdge, recovered.context.shedEdge], ['I', false, false]);
  }
});

// ---- V1.4 dispatch permits (GB/T 33589-2026 §10.1.1, §10.2.1, §10.3.1) ---------------------

const permit = (id, rule, grantedAtMin, extra = {}) => ({ id, rule, grantedAtMin, ...extra });

test('V1.4: resynchronisation needs a dispatch permit for M04 that is granted and still valid', () => {
  const withPermit = dispatchPermit => {
    const input = example('blackstart.json');
    input.config.dispatchPermitRequired = true;
    const resync = input.events.at(-1);
    if (dispatchPermit) resync.facts.dispatchPermit = dispatchPermit;
    return replay(input);
  };
  const missing = withPermit(null);
  assert.deepEqual([missing.stop.code, missing.stop.detail.rule, missing.throughMin], ['DISPATCH_PERMIT_REQUIRED', 'M04', 11]);
  // M03, M07 and M08 before the resynchronisation need no permit.
  assert.deepEqual(modeChanges(missing).map(row => row[0]), ['M03', 'M07', 'M08']);

  const granted = withPermit(permit('DD-2026-11-30-01', 'M04', 10, { validUntilMin: 15 }));
  const resync = committed(granted).find(row => row.rule === 'M04');
  assert.deepEqual([resync.timeMin, resync.dispatchPermit.id], [11, 'DD-2026-11-30-01']);

  assert.equal(withPermit(permit('DD-1', 'M06', 10)).stop.code, 'DISPATCH_PERMIT_SCOPE_MISMATCH');
  assert.equal(withPermit(permit('DD-1', 'M04', 11.5)).stop.code, 'DISPATCH_PERMIT_NOT_YET_GRANTED');
  assert.equal(withPermit(permit('DD-1', 'M04', 9, { validUntilMin: 10.5 })).stop.code, 'DISPATCH_PERMIT_EXPIRED');
});

test('V1.4: each dispatch permit can be used only once', () => {
  const input = gridTied();
  input.config.dispatchPermitRequired = true;
  const resync = (timeMin, id, tag) => ({ id: 'resync-' + tag, timeMin, reference: { kind: 'grid', id: 'PCC' },
    supply: { balanceBy: 'grid' }, facts: { resyncComplete: true, dispatchPermit: permit(id, 'M04', timeMin) }, actions: [
      { rule: 'X04', id: 'PCC', token: 'pcc-ok-' + tag, actual: true, reason: 'UTILITY' },
      { rule: 'X03', id: 'PCC', token: 'pcc-close-' + tag, actual: true, approved: true, closed: true }] });
  input.events = [gridLoss(2, true), resync(4, 'DD-A', 'a'),
    { ...gridLoss(6, true), id: 'grid-loss-2',
      actions: [{ rule: 'X01', id: 'PCC', token: 'pcc-trip-2', actual: true, reason: 'UTILITY', closed: false }] },
    resync(8, 'DD-A', 'b')];
  const reused = replay(input);
  assert.deepEqual([reused.stop.code, reused.throughMin], ['DISPATCH_PERMIT_REUSED', 8]);
  assert.deepEqual(modeChanges(reused), [['M01', 2, 'G', 'I'], ['M04', 4, 'I', 'G'], ['M01', 6, 'G', 'I']]);

  input.events[3].facts.dispatchPermit.id = 'DD-B';
  assert.deepEqual(modeChanges(replay(input)).at(-1), ['M04', 8, 'I', 'G']);
});

test('V1.4: planned islanding, dead-bus restoration and black-start abort need their own permits; M01 does not', () => {
  const required = (input, rule, timeMin) => {
    input.config.dispatchPermitRequired = true;
    const blocked = replay(input);
    assert.deepEqual([blocked.stop.code, blocked.stop.detail.rule], ['DISPATCH_PERMIT_REQUIRED', rule]);
    const frame = input.events.find(event => event.timeMin === timeMin);
    frame.facts = { ...frame.facts, dispatchPermit: permit('DD-' + rule, rule, timeMin) };
    const done = replay(input);
    assert.equal(committed(done).find(row => row.rule === rule).dispatchPermit.rule, rule);
  };
  required(scenarios.plannedIslanding(), 'M02', 2);
  required(scenarios.deadBusGridRestore(), 'M06', 6);
  required(scenarios.abortBlackstartToGrid(), 'M10', 2.8);

  const unplanned = gridTied();
  unplanned.config.dispatchPermitRequired = true;
  unplanned.events.push(gridLoss(2, true));
  assert.deepEqual(modeChanges(replay(unplanned)), [['M01', 2, 'G', 'I']]);
  assert.throws(() => runScenario({ ...offGrid(), config: { ...offGrid().config, dispatchPermitRequired: true } }),
    /dispatchPermitRequired/);
});

// ---- V1.5 ----------------------------------------------------------------------------------

test('V1.5: the black-start reserve is also held while grid-connected (GB/T 47850-2026 §4.3)', () => {
  // SOC 0.25 with a scheduled 0.6 MW discharge reaches SOC_bs 0.20 at 5 min.
  const held = reserveProtected(0.25);
  held.endMin = 8;
  held.events = [];
  held.supply = { balanceBy: 'grid', storageMW: { ESS1: 0.6 } };
  const grid = replay(held);
  assert.equal(grid.status, 'completed');
  assert.deepEqual(grid.findings.map(row => [row.code, round(row.timeMin)]), [['BLACKSTART_RESERVE_HELD', 5]]);
  assertCloseMWh(grid.energyMWh.ESS1, 0.20);
  const last = grid.intervals.at(-1);
  assert.deepEqual([last.storage[0].acMW, last.storage[0].reserveHeldMW], [0, 0.6]);
  assertCloseMWh(last.gridMW, 0.7);

  // When the storage itself balances the island in G, the reserve cannot be handed to the grid.
  held.supply = { balanceBy: 'ESS1', gridMW: 0.1 };
  const floor = replay(held);
  assert.deepEqual([floor.stop.code, round(floor.throughMin)], ['BLACKSTART_RESERVE_FLOOR', 5]);

  const unprotected = example('blackstart.json');
  unprotected.config.soc.bs = null;
  assert.throws(() => runScenario(unprotected), /soc\.bs/);
});

test('V1.6: PCC exchange is checked against 20% of renewable capacity and 20% of contracted capacity', () => {
  const input = gridTied();
  input.config.pcc = { renewableInstalledMW: 2, contractedCapacityMVA: 1.1 };
  const imported = replay(input);
  assert.deepEqual(imported.pccExchange.limits.maxExportMW, 0.4);
  assertCloseMWh(imported.pccExchange.limits.maxImportMW, 0.22);
  assert.equal(imported.pccExchange.status, 'violated');
  assert.deepEqual(imported.pccExchange.episodes.map(row => [row.direction, row.startMin, row.endMin]), [['import', 0, 30]]);
  assertCloseMWh(imported.pccExchange.totals.importExcessMWh, 0.88 * 0.5);
  assert.deepEqual(codes(imported), ['PCC_IMPORT_LIMIT_EXCEEDED']);
  assert.deepEqual(imported.parameterDefaults.map(row => [row.parameter, row.value, row.basis]), [
    ['pcc.maxExportRatio', 0.2, 'project_default'], ['pcc.maxImportRatio', 0.2, 'project_default'],
    ['pcc.importPowerFactor', 1, 'typical_assumption'], ['pcc.islandPreadjustRatio', 0.05, 'standard']]);

  // The contracted capacity is apparent power: cos φ = 0.98 lowers the import limit by 2%.
  input.config.pcc = { renewableInstalledMW: 2, contractedCapacityMVA: 1.1, importPowerFactor: 0.98 };
  const converted = replay(input).pccExchange.limits;
  assertCloseMWh(converted.maxImportMW, 0.2 * 1.1 * 0.98);
  assert.deepEqual([converted.basis.contractedCapacityMVA, converted.basis.importPowerFactor], [1.1, 0.98]);
  input.config.pcc = { renewableInstalledMW: 2, loadCapacityMW: 1.1 };
  assert.throws(() => runScenario(input), /contractedCapacityMVA/);

  // Ratios are adjustable; an explicit limit replaces the ratio for that direction.
  input.config.pcc = { renewableInstalledMW: 2, contractedCapacityMVA: 1.1, maxImportRatio: 1 };
  assert.equal(replay(input).pccExchange.status, 'compliant');
  input.config.pcc = { renewableInstalledMW: 2, maxImportMW: 1.2 };
  assert.deepEqual(replay(input).parameterDefaults.map(row => row.parameter), ['pcc.maxExportRatio', 'pcc.islandPreadjustRatio']);

  // Storage discharging 1.6 MW into a 1.1 MW load exports 0.5 MW against a 0.4 MW limit.
  const exporting = gridTied();
  exporting.config.pcc = { renewableInstalledMW: 2, contractedCapacityMVA: 1.1, maxImportRatio: 1 };
  exporting.supply = { balanceBy: 'grid', storageMW: { ESS1: 1.6 } };
  exporting.endMin = 10;
  const exported = replay(exporting);
  assert.deepEqual(exported.pccExchange.episodes.map(row => [row.direction, round(row.maxExcessMW)]), [['export', 0.1]]);
});

test('V1.5: planned islanding should first bring the PCC exchange within 5% (GB/T 33589-2026 §10.3.2)', () => {
  const input = scenarios.plannedIslanding();
  input.config.pcc = { renewableInstalledMW: 2, contractedCapacityMVA: 1.1, maxImportRatio: 1 };
  const abrupt = replay(input);
  const notice = abrupt.findings.find(row => row.code === 'PLAN_ISLAND_EXCHANGE_NOT_PREADJUSTED');
  assert.deepEqual([notice.timeMin, round(notice.detail.limitMW)], [2, 0.055]);
  assert.deepEqual(modeChanges(abrupt), [['M02', 2, 'G', 'I']]);

  input.events.unshift({ id: 'preadjust', timeMin: 1, supply: { balanceBy: 'grid', storageMW: { ESS1: 1.1 } } });
  assert.ok(!codes(replay(input)).includes('PLAN_ISLAND_EXCHANGE_NOT_PREADJUSTED'));
});

test('V1.5: K16 uses essential load plus minimum charging unless a fixed threshold is configured', () => {
  const computed = scenarios.restoreWindowBlackstart();
  delete computed.config.blackstart.requiredPvMW;
  const started = replay(computed);
  // 0.4 MW essential load + 0.1 MWh budget recharged in the typical 4 h = 0.425 MW, below the reported 0.5 MW.
  assert.deepEqual(modeChanges(started).at(-1), ['M07', 17, 'D', 'B']);
  const waiting = started.findings.find(row => row.code === 'BLACKSTART_WAITING');
  assert.deepEqual([waiting.detail.k16Basis, waiting.detail.essentialMW], ['computed', 0.4]);
  assertCloseMWh(waiting.detail.k16ThresholdMW, 0.425);
  assert.ok(started.parameterDefaults.some(row => row.parameter === 'blackstart.rechargeHours' && row.value === 4));

  computed.events[0].recovery.pvAvailableMW = 0.42;
  assert.equal(replay(computed).final.mode, 'D');

  // The configured 0.3 MW threshold is below the 0.4 MW essential load: K16 can pass while PV cannot carry the island.
  const configured = replay(scenarios.restoreWindowBlackstart());
  assert.deepEqual(configured.findings.filter(row => row.code === 'K16_THRESHOLD_BELOW_ESSENTIAL_LOAD')
    .map(row => [row.timeMin, row.detail.requiredPvMW, row.detail.essentialMW]), [[12, 0.3, 0.4]]);
});

test('V1.5: black-start retries wait for the minimum interval and stop at the attempt limit until reset', () => {
  const retry = example('blackstart.json');
  const action = retry.events.find(event => event.id === 'bs-1sharp/ess-voltage-action');
  action.bsFeedback = { stepId: 'BS-ESS-VOLTAGE', preconditions: true, actionFailed: true };
  retry.events = retry.events.filter(event => event.timeMin <= action.timeMin);
  retry.events.push({ id: 'retry-permit', timeMin: 3,
    recovery: { k11Other: true, deadBusGridComplete: false, gridRestorePriority: false } });
  retry.endMin = 13;
  // Typical default: 10 min after the failure at 2.5 min.
  const waited = replay(retry);
  assert.deepEqual(modeChanges(waited).slice(-2), [['M09', 2.5, 'B', 'D'], ['M07', 12.5, 'D', 'B']]);
  assert.deepEqual(waited.findings.filter(row => row.code === 'BLACKSTART_WAITING')
    .map(row => [row.timeMin, row.detail.reason, row.detail.retryDueMin]), [[3, 'RETRY_INTERVAL_PENDING', 12.5]]);

  retry.config.blackstart.retry = { minIntervalMin: 0.5, maxAttempts: 1 };
  const limited = replay(retry);
  assert.equal(limited.final.mode, 'D');
  assert.equal(limited.findings.find(row => row.code === 'BLACKSTART_WAITING').detail.reason, 'RETRY_LIMIT_REACHED');
  retry.events.push({ id: 'operator-reset', timeMin: 4,
    recovery: { blackstartRetryReset: true, k11Other: true, deadBusGridComplete: false, gridRestorePriority: false } });
  const reset = replay(retry);
  assert.deepEqual(modeChanges(reset).at(-1), ['M07', 4, 'D', 'B']);
  assert.ok(codes(reset).includes('BLACKSTART_RETRY_RESET'));
});

// ---- Coverage ---------------------------------------------------------------------------

// ---- V1.7 -----------------------------------------------------------------------------

test('V1.7: a SOC crossing that differs from the end time only by rounding ends exactly there', () => {
  // DG1 trips at 2 min; ESS1 then carries 0.8 MW and reaches SOC_bs at exactly 8 min, the end time.
  const input = offGridWithGenset();
  input.endMin = 8;
  input.config.loads = [{ id: 'CRIT', stage: 'never', served: true }];
  input.events.push({ id: 'trip', timeMin: 2, actions: [{ rule: 'U10', id: 'DG1', token: 'trip', actual: true }],
    supply: { balanceBy: 'ESS1' } });
  const result = replay(input);
  const m11 = committed(result).find(row => row.rule === 'M11');
  assert.equal(m11.timeMin, 8);
  assert.equal(result.intervals.at(-1).endMin, 8);
  assert.equal(result.intervals.at(-1).mode, 'I');
  assert.equal(result.modeHours.D, 0);
  assert.equal(result.totals.physicalENSMWh, 0);
});

// Off-grid island whose black-start reserve has been released against the independent diesel DG9.
function releasedReserve({ gensetOnline = false } = {}) {
  const input = offGrid();
  input.config.units = [{ id: 'DG9', phase: gensetOnline ? 'ONLINE' : 'OFF', minOffMs: 0, startMs: 60000, warmMs: 60000,
    minOnMs: 0, coolMs: 60000, retryMs: 120000, maxAttempts: 3 }];
  input.config.allowReserveRelease = true;
  input.config.independentDieselId = 'DG9';
  if (gensetOnline) input.supply = { balanceBy: 'ESS1', unitMW: { DG9: 0.1 } };
  input.events.push({ id: 'release', timeMin: 1, facts: { reserveRelease: true, independentDieselK11: true } });
  return input;
}

test('V1.7: a released reserve that runs down to minMWh ends in a derived physical blackout', () => {
  const result = replay(releasedReserve());
  assert.equal(result.status, 'completed');
  assert.deepEqual(modeChanges(result), [['M05', 25, 'I', 'D']]);
  const m05 = committed(result).find(row => row.rule === 'M05');
  assert.match(m05.eventId, /^storage-exhausted@/);
  const exhausted = result.findings.find(row => row.code === 'STORAGE_EXHAUSTED_BLACKOUT');
  assert.equal(exhausted.eventId, m05.eventId);
  assert.deepEqual([exhausted.detail.storageId, exhausted.detail.floorBasis, exhausted.detail.reserveRelease],
    ['ESS1', 'minMWh', true]);
  assertCloseMWh(exhausted.detail.floorMWh, 0.05);
  // 0.6 MW unserved from 25 to 30 min.
  assertCloseMWh(result.totals.physicalENSMWh, 0.05);
  assert.equal(result.final.mode, 'D');

  // An online genset without a reachable output range: V1.8 cannot judge the takeover, so the replay stops.
  const parallel = releasedReserve({ gensetOnline: true });
  parallel.endMin = 40;
  const stopped = replay(parallel);
  assert.equal(stopped.stop.code, 'STORAGE_EXHAUSTED_TRANSFER_UNRESOLVED');
  assert.equal(round(stopped.throughMin), 30);
  assert.deepEqual(stopped.stop.detail.onlineUnits, ['DG9']);
});

test('V1.7: without black-start reserve protection the exhausted balancing storage also ends in M05', () => {
  const input = gridTied();
  input.endMin = 120;
  input.config.autoShedPermitted = true;
  input.events.push(gridLoss(2, true));
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.deepEqual(modeChanges(result), [['M01', 2, 'G', 'I'], ['M05', 88.666667, 'I', 'D']]);
  const exhausted = result.findings.find(row => row.code === 'STORAGE_EXHAUSTED_BLACKOUT');
  assert.deepEqual([exhausted.detail.floorBasis, exhausted.detail.reserveRelease], ['minMWh', false]);
});

test('V1.7: recovery facts expire after validUntilMin and must be reported again', () => {
  const withValidity = (validUntilMin, again = false) => {
    const input = offGrid();
    input.events.push({ id: 'k11', timeMin: 12, recovery: { k11Other: true, pvAvailableMW: 0.5, validUntilMin } });
    if (again) input.events.push({ id: 'k11-again', timeMin: 20, recovery: { k11Other: true, pvAvailableMW: 0.5 } });
    return input;
  };
  // validUntilMin itself is still valid: the K16 window ends at 17 min.
  const onTime = replay(withValidity(17));
  assert.deepEqual(modeChanges(onTime), [['M11', 10, 'I', 'D'], ['M07', 17, 'D', 'B']]);
  assert.equal(codes(onTime).includes('RECOVERY_FACT_EXPIRED'), false);

  const expired = replay(withValidity(15));
  assert.deepEqual(modeChanges(expired), [['M11', 10, 'I', 'D']]);
  const row = expired.findings.find(x => x.code === 'RECOVERY_FACT_EXPIRED');
  assert.equal(row.timeMin, 17);
  assert.deepEqual(row.detail.expired, [{ key: 'k11Other', validUntilMin: 15 }, { key: 'pvAvailableMW', validUntilMin: 15 }]);

  const input = withValidity(15, true);
  const full = replay(input);
  assert.deepEqual(modeChanges(full), [['M11', 10, 'I', 'D'], ['M07', 25, 'D', 'B']]);
  const checkpoint = runScenario(structuredClone(input), { checkpointTimes: [15] }).checkpoints.get(15);
  assert.deepEqual(checkpoint.recoveryValidUntil, { k11Other: 15, pvAvailableMW: 15 });
  const { checkpoints, ...resumed } = runScenario(structuredClone(input), { resume: checkpoint });
  assert.deepStrictEqual(resumed, full);

  const stale = replay(withValidity(10));
  assert.equal(stale.status, 'unresolved');
  assert.match(stale.stop.detail, /validUntilMin/);
});

// ---- V1.8 -----------------------------------------------------------------------------

// DG9 carries 0.1 MW of the 0.6 MW load; ESS1 reaches minMWh at 30 min. Demand rises to 0.65 MW at 40 min.
function exhaustedWithGenset(range, gensetTakeover) {
  const input = releasedReserve({ gensetOnline: true });
  input.endMin = 45;
  if (range) input.unitRanges = { DG9: range };
  if (gensetTakeover) input.config.gensetTakeover = gensetTakeover;
  input.events.push({ id: 'demand-up', timeMin: 40, demandMW: { CRIT: 0.45 } });
  return input;
}

test('V1.8: an online genset with enough reachable output takes over when the balancing storage is exhausted', () => {
  const input = exhaustedWithGenset({ minMW: 0, maxMW: 1 });
  const result = replay(input);
  assert.equal(result.status, 'completed');
  const f03 = committed(result).filter(row => row.rule === 'F03');
  assert.deepEqual(f03.map(row => [round(row.timeMin), row.eventId, row.after.F]), [[30, 'storage-exhausted@30', 'IG']]);
  assert.deepEqual(modeChanges(result), []);
  assert.equal(result.final.reference.id, 'DG9');
  const takeover = result.findings.find(row => row.code === 'STORAGE_EXHAUSTED_GENSET_TAKEOVER');
  assert.deepEqual([takeover.detail.reference, takeover.detail.capacityMW, round(takeover.detail.requiredMW)], ['DG9', 1, 0.6]);
  // The reference genset balances the later load change; ESS1 no longer discharges.
  const last = result.intervals.at(-1);
  assert.deepEqual([last.sourceMode, round(last.unitMW.DG9), last.storage[0].acMW], ['IG', 0.65, 0]);
  assert.equal(result.totals.physicalENSMWh, 0);
  assert.deepEqual(result.parameterDefaults.filter(row => row.parameter.startsWith('gensetTakeover.'))
    .map(row => [row.parameter, row.value]), [['gensetTakeover.enabled', true], ['gensetTakeover.reserveRatio', 0]]);
  const checkpoint = runScenario(structuredClone(input), { checkpointTimes: [40] }).checkpoints.get(40);
  const { checkpoints, ...resumed } = runScenario(structuredClone(input), { resume: checkpoint });
  assert.deepStrictEqual(resumed, result);
});

test('V1.8: insufficient reachable output ends in M05; a missing range or a disabled rule still stops', () => {
  const short = replay(exhaustedWithGenset({ minMW: 0, maxMW: 0.5 }));
  assert.deepEqual(modeChanges(short), [['M05', 30, 'I', 'D']]);
  const blackout = short.findings.find(row => row.code === 'STORAGE_EXHAUSTED_BLACKOUT');
  assert.deepEqual([blackout.detail.reason, blackout.detail.capacityMW], ['UNIT_CAPACITY_INSUFFICIENT', 0.5]);

  // A 20% reserve margin: 0.65 MW < 1.2 × 0.6 MW.
  const margin = replay(exhaustedWithGenset({ minMW: 0, maxMW: 0.65 }, { reserveRatio: 0.2 }));
  assert.deepEqual(modeChanges(margin), [['M05', 30, 'I', 'D']]);
  assert.deepEqual(margin.parameterDefaults.filter(row => row.parameter.startsWith('gensetTakeover.')).map(row => row.parameter),
    ['gensetTakeover.enabled']);

  const unknown = replay(exhaustedWithGenset(null));
  assert.equal(unknown.stop.code, 'STORAGE_EXHAUSTED_TRANSFER_UNRESOLVED');
  assert.deepEqual(unknown.stop.detail.missingUnitRanges, ['DG9']);
  assert.equal(unknown.parameterDefaults.some(row => row.parameter.startsWith('gensetTakeover.')), false);

  const disabled = replay(exhaustedWithGenset({ minMW: 0, maxMW: 1 }, { enabled: false }));
  assert.equal(disabled.stop.code, 'STORAGE_EXHAUSTED_TRANSFER_UNRESOLVED');
  assert.equal(disabled.stop.detail.takeoverRule, 'disabled');
});

test('V1.8: with several gensets the largest takes the reference and load changes are shared within ranges', () => {
  const input = releasedReserve({ gensetOnline: true });
  input.endMin = 50;
  const dg = id => ({ ...input.config.units[0], id });
  input.config.units = [dg('DG1'), dg('DG9')];
  input.supply = { balanceBy: 'ESS1', unitMW: { DG1: 0.05, DG9: 0.05 } };
  input.unitRanges = { DG1: { minMW: 0.05, maxMW: 0.4 }, DG9: { minMW: 0.05, maxMW: 0.5 } };
  input.events.push({ id: 'up', timeMin: 40, demandMW: { CRIT: 0.45 } }, { id: 'down', timeMin: 45, demandMW: { CRIT: 0.1, S1: 0 } });
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.equal(result.final.reference.id, 'DG9');
  const shares = result.intervals.filter(row => row.startMin >= 30)
    .map(row => [row.startMin, round(row.unitMW.DG1), round(row.unitMW.DG9)]);
  // 30 min: DG9 fills to 0.5 MW, DG1 takes the rest; 40 min: DG9 is at its limit, so DG1 takes +0.05 MW;
  // 45 min: both come down to their minimum output.
  assert.deepEqual(shares, [[30, 0.1, 0.5], [40, 0.15, 0.5], [45, 0.05, 0.05]]);
});

test('examples and synthetic cases commit every rule enabled in phase 1', () => {
  const seen = new Set();
  const inputs = [...['grid-loss-bridge.json', 'ems-day.json', 'blackstart.json'].map(example),
    ...Object.values(scenarios).map(build => build())];
  for (const input of inputs) {
    for (const row of committed(runScenario(input))) seen.add(row.rule);
  }
  const enabled = rulesTable.transitions.filter(rule => rule.phase1_enabled).map(rule => rule.id);
  assert.deepEqual(enabled.filter(id => !seen.has(id)), []);
  assert.equal(enabled.length, 38);
});

function assertCloseMWh(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `expected ${expected}, received ${actual}`);
}
