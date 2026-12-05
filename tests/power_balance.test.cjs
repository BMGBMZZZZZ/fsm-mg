'use strict';

// V1.15: island power balance. With config.powerBalance the engine derives load shedding on a deficit and,
// on a surplus, storage charging, genset minimum output, genset exit and curtailment, instead of stopping.
// Every case is replayed with both SCXML executors.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { runScenario } = require('../engine/core/state_machine.cjs');

function replay(input) {
  const compiled = runScenario(structuredClone(input), { strictScxml: false });
  const strict = runScenario(structuredClone(input), { strictScxml: true });
  assert.deepStrictEqual(strict, compiled);
  return compiled;
}
const near = (actual, expected, tol = 1e-9) => assert.ok(Math.abs(actual - expected) < tol, actual + ' ≠ ' + expected);
const round = x => Math.round(x * 1e4) / 1e4;
const rules = result => result.transitions.filter(row => row.status === 'committed').map(row => [row.rule, round(row.timeMin)]);
const codes = result => [...new Set(result.findings.map(row => row.code))];
const at = (result, timeMin) => result.intervals.find(row => row.startMin <= timeMin + 1e-9 && row.endMin > timeMin + 1e-9);
const storageMW = (result, timeMin, id = 'ESS1') => at(result, timeMin).storage.find(row => row.id === id).acMW;

// 1 MWh storage at 0.8 MWh, ±0.5 MW, 95% each way; CRIT 0.2 MW (never shed), S1 0.1 MW (stage 1); DG1 off.
function island(overrides = {}) {
  const input = { islandId: 'P', stepMin: 15, endMin: 120,
    init: { projectType: 'off_grid', initialMode: 'I', approved: true },
    config: { reference: { kind: 'ess', id: 'ESS1' },
      sources: [{ id: 'ESS1', kind: 'ess', online: true }, { id: 'PV1', kind: 'pv', online: true }],
      storage: [{ id: 'ESS1', baseMWh: 1, energyMWh: 0.8, minMWh: 0.05, maxMWh: 1, chargeEfficiency: 0.95,
        dischargeEfficiency: 0.95, dischargeMaxMW: 0.5, chargeMaxMW: 0.5 }],
      soc: { ids: ['ESS1'], bs: 0.2, shed: 0.25, start: null, delta: 0.02 },
      units: [{ id: 'DG1', phase: 'OFF', minOffMs: 0, startMs: 60000, warmMs: 60000, minOnMs: 0, coolMs: 60000 }],
      switches: [],
      loads: [{ id: 'CRIT', stage: 'never', served: true }, { id: 'S1', stage: 1, served: true }],
      blackstart: { genset: { unitId: 'DG1', steps: [{ id: 'B', dynamic_required: false, hold_s: 0, timeout_s: 60 }] } },
      powerBalance: {} },
    demandMW: { CRIT: 0.2, S1: 0.1 }, supply: { balanceBy: 'ESS1' }, events: [] };
  Object.assign(input.config, overrides.config);
  for (const key of ['demandMW', 'supply', 'unitRanges', 'endMin']) if (overrides[key] !== undefined) input[key] = overrides[key];
  return input;
}
const withGenset = (unitMW, extra = {}) => ({
  config: { units: [{ id: 'DG1', phase: 'ONLINE', minOffMs: 0, startMs: 60000, warmMs: 60000, minOnMs: 0, coolMs: 60000 }], ...extra },
  unitRanges: { DG1: { minMW: 0.1, maxMW: 0.5 } }, supply: { balanceBy: 'ESS1', pvMW: 0.6, unitMW: { DG1: unitMW } } });

test('without powerBalance a power deficit still stops the replay', () => {
  const input = island({ demandMW: { CRIT: 0.5, S1: 0.3 } });
  delete input.config.powerBalance;
  const result = replay(input);
  assert.deepEqual([result.status, result.throughMin, result.powerBalance], ['unresolved', 0, undefined]);
  const off = island({ demandMW: { CRIT: 0.5, S1: 0.3 }, config: { powerBalance: { enabled: false } } });
  assert.equal(replay(off).status, 'unresolved');
});

test('deficit: load above the discharge limit is shed by stage, without overload', () => {
  // 0.8 MW against 0.5 MW: deficit 0.3 MW, stage 1 (0.3 MW) is shed at once.
  const result = replay(island({ demandMW: { CRIT: 0.5, S1: 0.3 } }));
  assert.equal(result.status, 'completed');
  assert.deepEqual(rules(result).slice(0, 1), [['L01', 0]]);
  const [action] = result.powerBalance.actions;
  assert.deepEqual([action.type, action.shedIds, action.overloadPermitted], ['load_shed', ['S1'], false]);
  near(action.deficitMW, 0.3);
  near(action.shedMW, 0.3);
  near(storageMW(result, 0), 0.5);
  assert.ok(codes(result).includes('POWER_DEFICIT_LOAD_SHED'));
});

test('deficit: only as many stages as needed are shed', () => {
  const loads = [{ id: 'CRIT', stage: 'never', served: true }, { id: 'S1', stage: 1, served: true },
    { id: 'S2', stage: 2, served: true }, { id: 'S3', stage: 3, served: true }];
  // 0.3 + 0.1 + 0.15 + 0.1 = 0.65 MW; deficit 0.15 MW needs stages 1 and 2 (0.25 MW), stage 3 stays.
  const result = replay(island({ config: { loads }, demandMW: { CRIT: 0.3, S1: 0.1, S2: 0.15, S3: 0.1 }, endMin: 30 }));
  assert.deepEqual(rules(result).slice(0, 2), [['L01', 0], ['L01', 0]]);
  assert.deepEqual(result.powerBalance.actions[0].shedIds, ['S1', 'S2']);
  near(storageMW(result, 0), 0.4);
  assert.equal(result.final.loads.find(row => row.id === 'S3').served, true);
});

test('deficit: critical load above the limit ends in L04 and M05', () => {
  const result = replay(island({ demandMW: { CRIT: 0.6, S1: 0.1 } }));
  assert.deepEqual(rules(result), [['L01', 0], ['L04', 0], ['M05', 0]]);
  assert.equal(result.powerBalance.actions[0].type, 'blackout');
  assert.ok(codes(result).includes('POWER_DEFICIT_BLACKOUT'));
  assert.equal(result.final.mode, 'D');
});

test('deficit: the standby genset is requested after the shed, not before', () => {
  const input = island({ demandMW: { CRIT: 0.5, S1: 0.3 }, config: { startUnit: 'DG1', autoStartPermitted: true } });
  input.config.soc.start = 0.3;
  const result = replay(input);
  assert.deepEqual(rules(result).slice(0, 2), [['L01', 0], ['U01', 0]]);
});

test('surplus: a full storage leads to curtailment, and the curtailed energy is totalled', () => {
  // PV 0.6 MW, load 0.3 MW: charging 0.3 MW fills 0.2 MWh in 0.2 / (0.3 × 0.95) h = 42.105 min; then 0.3 MW is curtailed.
  const result = replay(island({ supply: { balanceBy: 'ESS1', pvMW: 0.6 } }));
  assert.equal(result.status, 'completed');
  const fullMin = 60 * 0.2 / (0.3 * 0.95);
  const [episode] = result.powerBalance.curtailmentEpisodes;
  near(episode.startMin, fullMin, 1e-6);
  assert.equal(episode.endMin, 120);
  near(result.powerBalance.curtailedMWh, 0.3 * (120 - fullMin) / 60, 1e-6);
  near(at(result, 60).pvMW, 0.3);
  near(storageMW(result, 60), 0);
  near(result.final.storage?.ESS1?.energyMWh ?? result.energyMWh.ESS1, 1, 1e-9);
  assert.deepEqual(rules(result), []);
});

test('surplus: with per-source resource curves the curtailment appears on each source', () => {
  const input = island({ supply: { balanceBy: 'ESS1', renewableMW: { PV1: 0.6 } } });
  input.renewableAvailableMW = { PV1: 0.6 };
  const result = replay(input);
  near(at(result, 60).renewables.PV1.curtailedMW, 0.3);
  near(result.powerBalance.curtailedBySourceMWh.PV1, result.powerBalance.curtailedMWh);
});

test('surplus: charging is limited to chargeMaxMW and the rest is curtailed', () => {
  // PV 1.0 MW, load 0.3 MW: 0.5 MW charges, 0.2 MW is curtailed; full after 0.2 / (0.5 × 0.95) h = 25.263 min, then 0.7 MW.
  const result = replay(island({ supply: { balanceBy: 'ESS1', pvMW: 1.0 } }));
  const fullMin = 60 * 0.2 / (0.5 * 0.95);
  near(storageMW(result, 0), -0.5);
  near(at(result, 0).pvMW, 0.8);
  near(at(result, 60).pvMW, 0.3);
  near(result.powerBalance.curtailedMWh, (0.2 * fullMin + 0.7 * (120 - fullMin)) / 60, 1e-6);
  assert.equal(result.powerBalance.curtailmentEpisodes.length, 1);
});

test('surplus in IEG: the genset goes to minimum output, then leaves, then PV is curtailed', () => {
  // PV 0.6, load 0.3, DG1 scheduled at 0.3 (range 0.1–0.5): storage would charge 0.6 MW against a 0.5 MW limit.
  // Storage takes 0.5 MW and DG1 drops to 0.2 MW. Full at 0.2 / (0.5 × 0.95) h = 25.263 min: DG1 leaves (U05, U06, F02),
  // then 0.3 MW of PV is curtailed.
  const result = replay(island(withGenset(0.3)));
  assert.equal(result.status, 'completed');
  const fullMin = round(60 * 0.2 / (0.5 * 0.95));
  near(at(result, 0).unitMW.DG1, 0.2);
  near(storageMW(result, 0), -0.5);
  assert.deepEqual(rules(result).filter(([rule]) => rule !== 'F08'),
    [['U05', fullMin], ['U06', fullMin], ['F02', fullMin], ['U07', round(fullMin + 1)]]);
  assert.equal(result.final.F, 'IE');
  const exit = result.powerBalance.actions.find(row => row.type === 'genset_exit');
  assert.equal(exit.unitId, 'DG1');
  near(at(result, 60).pvMW, 0.3);
  near(result.powerBalance.curtailedMWh, 0.3 * (120 - 60 * 0.2 / (0.5 * 0.95)) / 60, 1e-6);
  assert.deepEqual(codes(result), ['POWER_BALANCE_REDISPATCH', 'POWER_SURPLUS_GENSET_EXIT', 'POWER_SURPLUS_CURTAILED']);
});

test('surplus in IEG with gensetExit off: the genset stays at minimum output', () => {
  const result = replay(island(withGenset(0.3, { powerBalance: { gensetExit: false } })));
  assert.deepEqual(rules(result), []);
  near(at(result, 60).unitMW.DG1, 0.1);
  near(at(result, 60).pvMW, 0.2);
});

test('surplus in IG: the reference genset is held at minimum output and does not leave', () => {
  const overrides = withGenset(0);
  overrides.config.reference = { kind: 'genset', id: 'DG1' };
  overrides.supply = { balanceBy: 'DG1', pvMW: 0.6 };
  const result = replay(island(overrides));
  assert.equal(result.status, 'completed');
  assert.deepEqual(rules(result), []);
  // Load 0.3 − PV 0.6 = −0.3: DG1 at 0.1 MW, storage charges 0.4 MW until full, then 0.4 MW of PV is curtailed.
  near(at(result, 0).unitMW.DG1, 0.1);
  near(storageMW(result, 0), -0.4);
  near(at(result, 90).pvMW, 0.2);
  assert.equal(result.final.F, 'IG');
});

test('surplus that renewables cannot cover stops with POWER_SURPLUS_UNRESOLVED', () => {
  const overrides = withGenset(0);
  overrides.config.reference = { kind: 'genset', id: 'DG1' };
  overrides.config.storage = [{ id: 'ESS1', baseMWh: 1, energyMWh: 1, minMWh: 0.05, maxMWh: 1, chargeEfficiency: 0.95,
    dischargeEfficiency: 0.95, dischargeMaxMW: 0.5, chargeMaxMW: 0.5 }];
  overrides.unitRanges = { DG1: { minMW: 0.4, maxMW: 0.5 } };
  overrides.supply = { balanceBy: 'DG1' };
  const result = replay(island(overrides));
  assert.deepEqual([result.status, result.stop.code], ['unresolved', 'POWER_SURPLUS_UNRESOLVED']);
  near(result.stop.detail.surplusMW, 0.1);
});

test('two storages share the load when the balancing one reaches its limit', () => {
  const second = { id: 'ESS2', baseMWh: 1, energyMWh: 0.8, minMWh: 0.05, maxMWh: 1, chargeEfficiency: 1,
    dischargeEfficiency: 1, dischargeMaxMW: 0.5, chargeMaxMW: 0.5 };
  const base = island({ demandMW: { CRIT: 0.5, S1: 0.3 }, endMin: 30 });
  base.config.storage.push(second);
  base.config.sources.push({ id: 'ESS2', kind: 'ess', online: true });
  const result = replay(base);
  assert.equal(result.status, 'completed');
  near(storageMW(result, 0, 'ESS1'), 0.5);
  near(storageMW(result, 0, 'ESS2'), 0.3);
  assert.deepEqual(rules(result), []);
  assert.deepEqual(result.powerBalance.redispatchEpisodes, [{ startMin: 0, endMin: 30 }]);
});

test('grid-tied: a full storage stops charging and the grid takes the difference', () => {
  const input = island({ supply: { balanceBy: 'grid', storageMW: { ESS1: -0.3 } } });
  input.init = { projectType: 'grid_tied', initialMode: 'G', approved: true };
  input.config.reference = { kind: 'grid', id: 'PCC' };
  input.config.switches = [{ id: 'PCC', closed: true }];
  input.config.soc.bs = null;
  delete input.config.blackstart;
  const result = replay(input);
  assert.equal(result.status, 'completed');
  near(at(result, 0).gridMW, 0.6);
  near(at(result, 60).gridMW, 0.3);
  near(storageMW(result, 60), 0);
});

test('a checkpoint taken during curtailment resumes to the same result', () => {
  const input = island({ supply: { balanceBy: 'ESS1', pvMW: 0.6 } });
  const { checkpoints, ...full } = runScenario(structuredClone(input), { checkpointTimes: [30, 60, 90] });
  for (const timeMin of [30, 60, 90]) {
    const { checkpoints: ignored, ...resumed } = runScenario(structuredClone(input), { resume: checkpoints.get(timeMin) });
    assert.deepStrictEqual(resumed, full);
  }
});

test('the AC balance closes in every interval of every derived dispatch', () => {
  for (const input of [island(withGenset(0.3)), island({ supply: { balanceBy: 'ESS1', pvMW: 1.0 } }),
    island({ demandMW: { CRIT: 0.5, S1: 0.3 } })]) {
    const result = replay(input);
    for (const row of result.intervals) {
      const storage = row.storage.reduce((sum, s) => sum + s.acMW, 0);
      const served = row.loads.reduce((sum, g) => sum + g.servedMW, 0);
      near(row.gridMW + row.dieselMW + row.pvMW + storage - served - row.acAuxMW - row.lossMW, 0);
    }
  }
});

test('the power-balance example: exit, curtailment, shed, genset restart and load restoration', () => {
  const input = JSON.parse(readFileSync(path.join(__dirname, '..', 'examples', 'island-power-balance.json'), 'utf8'));
  const result = replay(input);
  assert.equal(result.status, 'completed');
  const fullMin = round(60 * 0.2 / (0.5 * 0.95));
  assert.deepEqual(rules(result).filter(([rule]) => rule !== 'F08'),
    [['U05', fullMin], ['U06', fullMin], ['F02', fullMin], ['U07', round(fullMin + 1)], ['L01', 60], ['U01', 60], ['U02', 61],
      ['U03', 62], ['U04', 62], ['F01', 62], ['L02', 63]]);
  assert.deepEqual(result.powerBalance.actions.map(row => row.type), ['genset_exit', 'genset_off', 'load_shed', 'genset_started',
    'genset_ready', 'genset_online', 'load_restored']);
  // 0.3 MW curtailed from 25.263 min to 60 min.
  near(result.powerBalance.curtailedMWh, 0.3 * (60 - 60 * 0.2 / (0.5 * 0.95)) / 60, 1e-6);
  // S1 (0.3 MW) is out from 60 to 63 min: DG1 closes at 62 min and the 1 min T_rest follows.
  near(result.totals.physicalENSMWh, 0.3 * 3 / 60, 1e-9);
  // DG1 carries base load at 0.75 × 0.5 = 0.375 MW from 62 min.
  // Storage: 0.5 MW for 2 min, 0.125 MW for 1 min, 0.425 MW for 57 min, at 95%.
  near(result.energyMWh.ESS1, 1 - (0.5 * 2 + 0.125 * 1 + 0.425 * 57) / 60 / 0.95, 1e-6);
  near(result.totals.dieselMWh, (0.2 * 60 * 0.2 / (0.5 * 0.95) + 0.375 * 58) / 60, 1e-6);
});

// V1.16 ---------------------------------------------------------------------------------------------------------

test('exit guard: the genset stays when the storage cannot carry the load for coverHours', () => {
  // Usable energy at full: (1 − 0.2) × 0.95 = 0.76 MWh; 0.3 MW × 3 h = 0.9 MWh is not covered, 2 h (0.6 MWh) is.
  const held = replay(island(withGenset(0.3, { powerBalance: { exitGuard: { coverHours: 3 } } })));
  assert.deepEqual(rules(held), []);
  near(at(held, 60).unitMW.DG1, 0.1);
  near(at(held, 60).pvMW, 0.2);
  const note = held.findings.filter(row => row.code === 'POWER_SURPLUS_GENSET_EXIT_HELD');
  assert.equal(note.length, 1);
  near(note[0].detail.guard.usableMWh, 0.76);
  near(note[0].detail.guard.needMWh, 0.9);
  const released = replay(island(withGenset(0.3)));
  assert.equal(released.powerBalance.exitGuard.coverHours, 2);
  assert.ok(released.parameterDefaults.some(row => row.parameter === 'powerBalance.exitGuard.coverHours' && row.value === 2));
  near(released.powerBalance.actions[0].guard.needMWh, 0.6);
});

test('exit guard: the genset stays when the load exceeds the storage power without renewables', () => {
  const overrides = withGenset(0.3);
  overrides.demandMW = { CRIT: 0.4, S1: 0.2 };
  overrides.supply.pvMW = 1.2;
  const result = replay(island(overrides));
  assert.deepEqual(rules(result), []);
  assert.equal(result.findings.find(row => row.code === 'POWER_SURPLUS_GENSET_EXIT_HELD').detail.guard.ok, false);
  // R = 0.6 − 1.2 = −0.6; lower limit −0.5 + 0.1 = −0.4: 0.2 MW is curtailed while the storage charges.
  near(at(result, 0).pvMW, 1.0);
});

test('exit guard: minSoc blocks the exit below the threshold', () => {
  const overrides = withGenset(0.3, { powerBalance: { exitGuard: { coverHours: 0, minSoc: 0.9 } } });
  overrides.supply.pvMW = 0.95;
  const result = replay(island(overrides));
  // Surplus from the start (storage limited to 0.5 MW); SOC 0.8 < 0.9 holds DG1. SOC reaches 0.9 at 12.6 min;
  // the guard is evaluated at interval boundaries, so DG1 leaves at the next one (15 min).
  const exit = result.powerBalance.actions.find(row => row.type === 'genset_exit');
  assert.equal(exit.timeMin, 15);
  assert.ok(exit.guard.soc >= 0.9);
});

test('curtailment follows curtailOrder, then the order of config.sources', () => {
  const build = order => {
    const input = island({ supply: { balanceBy: 'ESS1', renewableMW: { PV1: 0.4, WT1: 0.4 } }, endMin: 15,
      config: { powerBalance: order ? { curtailOrder: order } : {} } });
    input.config.sources.push({ id: 'WT1', kind: 'wind', online: true });
    input.config.storage[0].energyMWh = 1;
    input.renewableAvailableMW = { PV1: 0.4, WT1: 0.4 };
    return replay(input);
  };
  // Surplus 0.5 MW with a full storage.
  const cut = result => [round(at(result, 0).renewables.PV1.curtailedMW), round(at(result, 0).renewables.WT1.curtailedMW)];
  assert.deepEqual(cut(build(['wind'])), [0.1, 0.4]);
  assert.deepEqual(cut(build(['WT1', 'PV1'])), [0.1, 0.4]);
  assert.deepEqual(cut(build(null)), [0.4, 0.1]);
});

const restorable = (overrides = {}) => {
  const input = island({ demandMW: { CRIT: 0.5, S1: 0.3 }, endMin: 60, ...overrides });
  input.config.restMs = 60000;
  input.events = [{ id: 'light', timeMin: 30, demandMW: { CRIT: 0.3, S1: 0.1 } }];
  return input;
};

test('restoration: shed load returns after T_rest once the sources can carry it', () => {
  const result = replay(restorable());
  // Shed at 0; the load falls at 30 min; L02 starts the 1 min timer and commits at 31 min.
  assert.deepEqual(rules(result), [['L01', 0], ['L02', 31]]);
  assert.deepEqual(result.transitions.filter(row => row.rule === 'L02').map(row => [row.timeMin, row.status]),
    [[30, 'blocked'], [31, 'committed']]);
  near(result.totals.physicalENSMWh, (0.3 * 30 + 0.1 * 1) / 60);
  const zero = restorable();
  zero.config.restMs = 0;
  assert.deepEqual(rules(replay(zero)), [['L01', 0], ['L02', 30]]);
});

test('restoration: the timer is reset by L03 when the headroom is lost again', () => {
  const input = restorable();
  input.config.restMs = 600000;
  input.events.push({ id: 'heavy', timeMin: 35, demandMW: { CRIT: 0.5, S1: 0.3 } });
  const result = replay(input);
  assert.deepEqual(rules(result), [['L01', 0], ['L03', 35]]);
  assert.equal(result.final.loads.find(row => row.id === 'S1').served, false);
});

test('restoration: without restMs, or with autoRestore off, the load stays shed', () => {
  const noTimer = restorable();
  delete noTimer.config.restMs;
  const result = replay(noTimer);
  assert.deepEqual(rules(result), [['L01', 0]]);
  assert.equal(result.findings.filter(row => row.code === 'POWER_BALANCE_RESTORE_UNAVAILABLE').length, 1);
  const off = restorable();
  off.config.powerBalance = { autoRestore: false };
  assert.deepEqual(rules(replay(off)), [['L01', 0]]);
});

test('restoration: load shed on SOC is not restored while the SOC is still low', () => {
  const input = island();
  input.config.restMs = 0;
  input.config.autoShedPermitted = true;
  input.config.storage[0].energyMWh = 0.4;
  input.config.storage[0].dischargeEfficiency = 1;
  const result = replay(input);
  assert.deepEqual(rules(result), [['L01', 30], ['M11', 45]]);
});

test('sequence: a requested genset is started, warmed, closed, and the load comes back', () => {
  const input = island({ demandMW: { CRIT: 0.5, S1: 0.3 }, endMin: 30, unitRanges: { DG1: { minMW: 0.1, maxMW: 0.5 } },
    config: { startUnit: 'DG1', autoStartPermitted: true, restMs: 60000 } });
  input.config.soc.start = 0.3;
  const result = replay(input);
  assert.equal(result.status, 'completed');
  // V1.17: restoration waits only for T_rest (1 min) after the genset has closed at 2 min.
  assert.deepEqual(rules(result), [['L01', 0], ['U01', 0], ['U02', 1], ['U03', 2], ['U04', 2], ['F01', 2], ['L02', 3]]);
  // DG1 carries base load at 0.75 × 0.5 MW, the storage the remaining 0.425 MW.
  near(at(result, 20).unitMW.DG1, 0.375);
  near(storageMW(result, 20), 0.425);
  const manual = structuredClone(input);
  manual.config.powerBalance = { autoSequence: false };
  assert.deepEqual(rules(replay(manual)), [['L01', 0], ['U01', 0]]);
});

test('sequence: a checkpoint inside the start sequence resumes to the same result', () => {
  const input = island({ demandMW: { CRIT: 0.5, S1: 0.3 }, endMin: 30, unitRanges: { DG1: { minMW: 0.1, maxMW: 0.5 } },
    config: { startUnit: 'DG1', autoStartPermitted: true, restMs: 60000 } });
  input.config.soc.start = 0.3;
  const { checkpoints, ...full } = runScenario(structuredClone(input), { checkpointTimes: [1, 2, 3, 15] });
  for (const timeMin of [1, 2, 3, 15]) {
    const { checkpoints: ignored, ...resumed } = runScenario(structuredClone(input), { resume: checkpoints.get(timeMin) });
    assert.deepStrictEqual(resumed, full);
  }
});

// V1.17 ---------------------------------------------------------------------------------------------------------

const baseLoad = (demandMW, powerBalance = {}) => {
  const overrides = withGenset(0, { powerBalance });
  overrides.supply = { balanceBy: 'ESS1' };
  overrides.demandMW = demandMW;
  overrides.endMin = 15;
  return island(overrides);
};

test('base load: a genset without a host setpoint follows the load up to the economic ratio', () => {
  // DG1 0.1–0.5 MW, ratio 0.75 → 0.375 MW. Load 0.3 MW: DG1 carries it all, the storage idles.
  const light = replay(baseLoad({ CRIT: 0.2, S1: 0.1 }));
  near(at(light, 0).unitMW.DG1, 0.3);
  near(storageMW(light, 0), 0);
  // Load 0.6 MW: DG1 0.375 MW, storage 0.225 MW.
  const medium = replay(baseLoad({ CRIT: 0.4, S1: 0.2 }));
  near(at(medium, 0).unitMW.DG1, 0.375);
  near(storageMW(medium, 0), 0.225);
  // Load 0.95 MW: storage at its 0.5 MW limit, DG1 goes above the economic ratio to 0.45 MW; nothing is shed.
  const heavy = replay(baseLoad({ CRIT: 0.6, S1: 0.35 }));
  near(at(heavy, 0).unitMW.DG1, 0.45);
  near(storageMW(heavy, 0), 0.5);
  assert.deepEqual(rules(heavy), []);
  assert.ok(light.parameterDefaults.some(row => row.parameter === 'powerBalance.gensetLoadRatio' && row.value === 0.75));
});

test('base load: gensetLoadRatio is configurable and a host setpoint is kept', () => {
  const half = replay(baseLoad({ CRIT: 0.4, S1: 0.2 }, { gensetLoadRatio: 0.5 }));
  near(at(half, 0).unitMW.DG1, 0.25);
  near(storageMW(half, 0), 0.35);
  const input = baseLoad({ CRIT: 0.4, S1: 0.2 });
  input.supply.unitMW = { DG1: 0.15 };
  const host = replay(input);
  near(at(host, 0).unitMW.DG1, 0.15);
  near(storageMW(host, 0), 0.45);
  assert.equal(host.powerBalance.redispatchEpisodes.length, 0);
  assert.throws(() => runScenario(baseLoad({ CRIT: 0.2, S1: 0.1 }, { gensetLoadRatio: 1.2 })), /gensetLoadRatio/);
});

test('base load: below the minimum output the genset stays at minimum and the storage absorbs the rest', () => {
  const result = replay(baseLoad({ CRIT: 0.05, S1: 0 }));
  near(at(result, 0).unitMW.DG1, 0.1);
  near(storageMW(result, 0), -0.05);
});

test('restoration is not held by the step lock: shed and restore can fall in the same step', () => {
  const input = restorable();
  input.events[0].timeMin = 5;
  const result = replay(input);
  // Shed at 0, load falls at 5 min, T_rest 1 min: restored at 6 min, all inside step 0.
  assert.deepEqual(rules(result), [['L01', 0], ['L02', 6]]);
  // A host L02 in the step of a shed is still locked.
  const host = island({ demandMW: { CRIT: 0.5, S1: 0.3 }, endMin: 15, config: { restMs: 0, powerBalance: { autoRestore: false } } });
  host.events = [{ id: 'light', timeMin: 5, demandMW: { CRIT: 0.3, S1: 0.1 },
    actions: [{ rule: 'L02', ids: ['S1'], actual: true, approved: true, token: 'r1' }] }];
  const locked = replay(host);
  assert.deepEqual(rules(locked), [['L01', 0]]);
  assert.ok(codes(locked).includes('RESTORE_LOCKED'));
});

// V1.18 ---------------------------------------------------------------------------------------------------------

test('genset charging: below the target SOC the genset stays at base load and charges the storage', () => {
  // SOC 0.79, target 0.8: DG1 at 0.375 MW against a 0.3 MW load charges 0.075 MW.
  // 0.01 MWh / (0.075 × 0.95) h = 8.421 min; then DG1 follows the load and the storage idles.
  const input = baseLoad({ CRIT: 0.2, S1: 0.1 });
  input.config.storage[0].energyMWh = 0.79;
  const result = replay(input);
  const dueMin = 60 * 0.01 / (0.075 * 0.95);
  near(at(result, 0).unitMW.DG1, 0.375);
  near(storageMW(result, 0), -0.075);
  near(at(result, 10).unitMW.DG1, 0.3);
  near(storageMW(result, 10), 0);
  near(result.energyMWh.ESS1, 0.8, 1e-9);
  near(result.powerBalance.gensetChargeMWh, 0.075 * dueMin / 60, 1e-9);
  assert.deepEqual(result.powerBalance.gensetChargeEpisodes.map(row => [row.startMin, round(row.endMin)]), [[0, round(dueMin)]]);
  assert.ok(codes(result).includes('POWER_BALANCE_GENSET_CHARGING'));
  assert.ok(result.parameterDefaults.some(row => row.parameter === 'powerBalance.gensetChargeSoc' && row.value === 0.8));
});

test('genset charging: the target is configurable, the charge limit holds, and it can be switched off', () => {
  const low = (powerBalance, demandMW = { CRIT: 0.2, S1: 0.1 }) => {
    const input = baseLoad(demandMW, powerBalance);
    input.config.storage[0].energyMWh = 0.5;
    input.config.storage[0].chargeMaxMW = 0.2;
    return replay(input);
  };
  near(storageMW(low({}), 0), -0.075);
  near(storageMW(low({ gensetChargeSoc: 0.5 }), 0), 0);
  near(storageMW(low({ gensetCharge: false }), 0), 0);
  // Load 0.05 MW: the 0.2 MW charge limit holds DG1 at 0.25 MW, below its base load.
  const light = low({}, { CRIT: 0.05, S1: 0 });
  near(storageMW(light, 0), -0.2);
  near(at(light, 0).unitMW.DG1, 0.25);
});

const twoUnits = (demandMW, powerBalance = { gensetCharge: false }) => {
  const unit = (id, phase) => ({ id, phase, minOffMs: 0, startMs: 60000, warmMs: 60000, minOnMs: 0, coolMs: 60000 });
  const input = island({ demandMW, endMin: 30, supply: { balanceBy: 'ESS1' },
    unitRanges: { DG1: { minMW: 0.1, maxMW: 0.5 }, DG2: { minMW: 0.1, maxMW: 0.5 } },
    config: { units: [unit('DG1', 'ONLINE'), unit('DG2', 'OFF')], autoStartPermitted: true, powerBalance } });
  return input;
};
const unitRules = result => rules(result).filter(([rule]) => rule.startsWith('U'));

test('commitment: a second genset is added when the load exceeds the base load of the running one', () => {
  // Load 0.6 MW > 0.375 MW: DG2 is started at once and closes at 2 min; the storage bridges 0.225 MW meanwhile.
  const result = replay(twoUnits({ CRIT: 0.4, S1: 0.2 }));
  assert.equal(result.status, 'completed');
  assert.deepEqual(unitRules(result), [['U01', 0], ['U02', 1], ['U03', 2], ['U04', 2]]);
  near(storageMW(result, 1), 0.225);
  near(at(result, 5).unitMW.DG1, 0.375);
  near(at(result, 5).unitMW.DG2, 0.225);
  near(storageMW(result, 5), 0);
  assert.deepEqual(result.powerBalance.actions.map(row => row.type), ['genset_add', 'genset_started', 'genset_ready', 'genset_online']);
  // Load 0.3 MW stays within DG1's base load: nothing is started.
  assert.deepEqual(unitRules(replay(twoUnits({ CRIT: 0.2, S1: 0.1 }))), []);
  assert.deepEqual(unitRules(replay(twoUnits({ CRIT: 0.4, S1: 0.2 }, { gensetCharge: false, gensetCommit: false }))), []);
});

test('commitment: a genset is removed with hysteresis when the load falls', () => {
  const build = (lightMW, extra = {}) => {
    const input = twoUnits({ CRIT: 0.4, S1: 0.2 }, { gensetCharge: false, ...extra });
    input.events = [{ id: 'light', timeMin: 20, demandMW: { CRIT: lightMW, S1: 0 } }];
    return replay(input);
  };
  // 0.25 MW ≤ 0.8 × 0.375 = 0.3 MW: DG2 (last in the start order) leaves at 20 min and has cooled down at 21 min.
  const removed = build(0.25);
  assert.deepEqual(unitRules(removed).slice(4), [['U05', 20], ['U06', 20], ['U07', 21]]);
  near(at(removed, 25).unitMW.DG1, 0.25);
  assert.equal(removed.powerBalance.actions.find(row => row.type === 'genset_remove').unitId, 'DG2');
  // 0.32 MW is inside DG1's base load but above the 0.3 MW stop threshold: both stay.
  const kept = build(0.32);
  assert.deepEqual(unitRules(kept).slice(4), []);
  near(at(kept, 25).unitMW.DG1 + at(kept, 25).unitMW.DG2, 0.32);
  assert.deepEqual(unitRules(build(0.32, { gensetStopRatio: 0.9 })).slice(4), [['U05', 20], ['U06', 20], ['U07', 21]]);
});

test('commitment: gensetOrder sets the start order, and a checkpoint resumes to the same result', () => {
  const input = twoUnits({ CRIT: 0.4, S1: 0.2 }, { gensetCharge: false, gensetOrder: ['DG2', 'DG1'] });
  input.config.units[0].phase = 'OFF';
  input.config.units[1].phase = 'ONLINE';
  const result = replay(input);
  assert.equal(result.powerBalance.actions[0].unitId, 'DG1');
  const { checkpoints, ...full } = runScenario(structuredClone(input), { checkpointTimes: [1, 2, 15] });
  for (const timeMin of [1, 2, 15]) {
    const { checkpoints: ignored, ...resumed } = runScenario(structuredClone(input), { resume: checkpoints.get(timeMin) });
    assert.deepStrictEqual(resumed, full);
  }
});

test('the rule table lists V1.15 and its runtime note', () => {
  const table = JSON.parse(readFileSync(path.join(__dirname, '..', 'engine', 'model', 'transition_rules.json'), 'utf8'));
  assert.equal(table.version, '1.18');
  assert.ok(table.runtime.power_balance.includes('powerBalance'));
});
