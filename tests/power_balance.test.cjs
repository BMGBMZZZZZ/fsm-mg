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
  assert.deepEqual(rules(result).filter(([rule]) => rule !== 'F08'), [['U05', fullMin], ['U06', fullMin], ['F02', fullMin]]);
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

test('the power-balance example: genset exit, curtailment, then a deficit shed', () => {
  const input = JSON.parse(readFileSync(path.join(__dirname, '..', 'examples', 'island-power-balance.json'), 'utf8'));
  const result = replay(input);
  assert.equal(result.status, 'completed');
  const fullMin = round(60 * 0.2 / (0.5 * 0.95));
  assert.deepEqual(rules(result).filter(([rule]) => rule !== 'F08'),
    [['U05', fullMin], ['U06', fullMin], ['F02', fullMin], ['L01', 60]]);
  assert.deepEqual(result.powerBalance.actions.map(row => row.type), ['genset_exit', 'load_shed']);
  // 0.3 MW curtailed from 25.263 min to 60 min.
  near(result.powerBalance.curtailedMWh, 0.3 * (60 - 60 * 0.2 / (0.5 * 0.95)) / 60, 1e-6);
  // After 60 min: 0.5 MW for 1 h at 95% from 1 MWh.
  near(result.energyMWh.ESS1, 1 - 0.5 / 0.95, 1e-6);
  near(result.totals.physicalENSMWh, 0.3, 1e-9);
});

test('the rule table lists V1.15 and its runtime note', () => {
  const table = JSON.parse(readFileSync(path.join(__dirname, '..', 'engine', 'model', 'transition_rules.json'), 'utf8'));
  assert.equal(table.version, '1.15');
  assert.ok(table.runtime.power_balance.includes('powerBalance'));
});
