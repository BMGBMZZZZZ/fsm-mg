'use strict';

// V1.11: F04 (direct genset takeover), genset fuel accounting and the low-load time limit.
// Every case is replayed with both SCXML executors.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { runScenario } = require('../engine/core/state_machine.cjs');
const { fuelRate, fuelHours, fuelModel } = require('../engine/core/genset_fuel.cjs');

const example = name => JSON.parse(readFileSync(path.join(__dirname, '..', 'examples', name), 'utf8'));
function replay(input) {
  const compiled = runScenario(structuredClone(input), { strictScxml: false });
  const strict = runScenario(structuredClone(input), { strictScxml: true });
  assert.deepStrictEqual(strict, compiled);
  return compiled;
}
const near = (actual, expected, tol = 1e-9) => assert.ok(Math.abs(actual - expected) < tol, actual + ' ≠ ' + expected);
const round = x => Math.round(x * 1e6) / 1e6;
const committed = result => result.transitions.filter(row => row.status === 'committed');
const rules = result => committed(result).map(row => [row.rule, round(row.timeMin)]);
const codes = result => result.findings.map(row => row.code);
const unitAction = (rule, token, extra = {}) => ({ rule, id: 'DG1', token, actual: true, approved: true, ...extra });
const curve = [{ mw: 0, lph: 20 }, { mw: 0.5, lph: 140 }, { mw: 1, lph: 260 }];

test('the fuel curve is interpolated, extrapolated past its last point and validated', () => {
  near(fuelRate(curve, 0), 20);
  near(fuelRate(curve, 0.25), 80);
  near(fuelRate(curve, 0.8), 212);
  near(fuelRate(curve, 1.2), 308);
  near(fuelRate([{ mw: 0, lph: 30 }], 0.7), 30);
  const model = fuelModel({ id: 'DG1', fuel: { tankL: 1000, levelL: 300, unusableL: 20, curve } });
  near(fuelHours(model, 300, 0.5), 2);
  assert.equal(fuelHours(model, 20, 0.5), 0);
  const bad = [
    { tankL: 1000, levelL: 1200, curve },
    { tankL: 1000, levelL: 300, unusableL: 1000, curve },
    { tankL: 1000, levelL: 300, curve: [{ mw: 0.2, lph: 50 }] },
    { tankL: 1000, levelL: 300, curve: [{ mw: 0, lph: 50 }, { mw: 0.5, lph: 40 }] },
    { tankL: 1000, levelL: 300, curve, lowHours: 0 },
  ];
  for (const fuel of bad) assert.throws(() => fuelModel({ id: 'DG1', fuel }), { code: 'UNIT_FUEL_INVALID' });
});

test('the handover example: F04, charging, F05, unloading and F02 with fuel and low-load records', () => {
  const result = replay(example('genset-handover.json'));
  assert.equal(result.status, 'completed');
  assert.deepEqual(rules(result), [['U01', 5], ['U02', 6], ['U03', 7], ['F04', 10], ['F05', 25], ['U05', 27], ['U06', 28],
    ['F02', 28], ['U07', 33]]);
  const takeover = committed(result).find(row => row.rule === 'F04');
  assert.deepEqual([takeover.before.F, takeover.after.F, takeover.after.reference], ['IE', 'IG', { kind: 'genset', id: 'DG1' }]);
  assert.deepEqual(result.findings, []);
  // Fuel: idle 6–10 min, 0.8 MW 10–25 min, 0.1 MW 25–27 min, no load 27–28 min, cooldown 28–33 min.
  const used = (20 * 4 + 212 * 15 + 44 * 2 + 20 * 1 + 20 * 5) / 60;
  near(used, 57.8);
  near(result.fuel.units.DG1.consumedL, used);
  near(result.fuel.tanks.DG1.levelL, 300 - used);
  assert.deepEqual([result.fuel.tanks.DG1.shared, result.fuel.tanks.DG1.unitIds, result.fuel.units.DG1.tankId], [false, ['DG1'], 'DG1']);
  near(result.fuel.units.DG1.runHours, 27 / 60);
  // Below the 0.3 MW minimum from 25 min until the breaker opens at 28 min, within the 10 min allowance.
  assert.deepEqual(result.unitLowLoad.episodes, [{ id: 'DG1', startMin: 25, endMin: 28, maxMin: 10, exceeded: false }]);
  near(result.totals.dieselMWh, (0.8 * 15 + 0.1 * 2) / 60);
  near(result.energyMWh.ESS1, 0.5 - 0.6 * 10 / 60 + 0.2 * 15 / 60 - 0.5 * 2 / 60 - 0.6 * 13 / 60);
  assert.equal(result.final.F, 'IE');
  assert.equal(result.final.units[0].phase, 'OFF');
});

test('a checkpoint resumes with the same fuel and low-load state', () => {
  const input = example('genset-handover.json');
  const times = [8, 12, 26, 30];
  const { checkpoints, ...full } = runScenario(structuredClone(input), { checkpointTimes: times });
  for (const timeMin of times) {
    const { checkpoints: ignored, ...resumed } = runScenario(structuredClone(input), { resume: checkpoints.get(timeMin) });
    assert.deepStrictEqual(resumed, full);
  }
});

test('F04 needs a READY genset, source mode IE and a reachable range', () => {
  const cold = example('genset-handover.json');
  cold.events = cold.events.filter(event => event.timeMin >= 10 && event.timeMin < 25);
  cold.events[0].supply = { balanceBy: 'ESS1' };
  const blocked = replay(cold).transitions.find(row => row.rule === 'F04');
  assert.deepEqual([blocked.status, blocked.reason], ['blocked', 'READY_GENSET_REQUIRED']);

  const noRange = example('genset-handover.json');
  delete noRange.events.find(event => event.id === 'gh/direct-takeover').unitRanges;
  const stopped = replay(noRange);
  assert.equal(stopped.stop.code, 'F04_RANGE_REQUIRED');
  assert.equal(stopped.throughMin, 10);

  const small = example('genset-handover.json');
  small.events.find(event => event.id === 'gh/direct-takeover').unitRanges.DG1.maxMW = 0.7;
  const exceeded = replay(small);
  assert.equal(exceeded.stop.code, 'UNIT_REACHABLE_RANGE_EXCEEDED');
  assert.deepEqual(exceeded.stop.detail, { id: 'DG1', mw: 0.8, minMW: 0.3, maxMW: 0.7 });

  // Once the genset is on line the source mode is IG; a second F04 does not apply.
  const twice = example('genset-handover.json');
  twice.events = twice.events.filter(event => event.timeMin <= 10);
  twice.events.push({ id: 'again', timeMin: 12, actions: [unitAction('F04', 'again')], unitRanges: { DG1: { minMW: 0.3, maxMW: 1 } } });
  twice.endMin = 15;
  const second = replay(twice).transitions.find(row => row.token === 'again' || row.action?.token === 'again');
  assert.deepEqual([second.status, second.reason], ['blocked', 'F04_REQUIRES_IE']);
});

// Off-grid island, DG1 READY from the start. ESS1 at 0.6 MW reaches SOC_bs = 0.20 at exactly 10 min.
function atReserveEdge() {
  return {
    islandId: 'T-F04', stepMin: 15, endMin: 20,
    init: { projectType: 'off_grid', initialMode: 'I', approved: true },
    config: {
      reference: { kind: 'ess', id: 'ESS1' },
      sources: [{ id: 'ESS1', kind: 'ess', online: true }],
      storage: [{ id: 'ESS1', baseMWh: 1, energyMWh: 0.30, minMWh: 0.05, maxMWh: 1,
        chargeEfficiency: 1, dischargeEfficiency: 1, dischargeMaxMW: 2, chargeMaxMW: 2 }],
      soc: { ids: ['ESS1'], bs: 0.20, shed: 0.25, start: null, delta: 0.02 },
      units: [{ id: 'DG1', phase: 'READY', minOffMs: 0, startMs: 60000, warmMs: 60000, minOnMs: 0, coolMs: 60000 }],
      switches: [],
      loads: [{ id: 'CRIT', stage: 'never', served: true }, { id: 'S1', stage: 1, served: true }],
      blackstart: { genset: { unitId: 'DG1', steps: [{ id: 'BS-1', dynamic_required: false, hold_s: 30, timeout_s: 120 }] } },
    },
    demandMW: { CRIT: 0.4, S1: 0.2 },
    supply: { balanceBy: 'ESS1' },
    events: [],
  };
}

test('F04 at the SOC_bs edge keeps the island up instead of M11', () => {
  const shutdown = replay(atReserveEdge());
  assert.deepEqual(rules(shutdown).filter(row => row[0].startsWith('M')), [['M11', 10]]);

  const input = atReserveEdge();
  input.events.push({ id: 'takeover', timeMin: 10, actions: [unitAction('F04', 'f04')],
    unitRanges: { DG1: { minMW: 0, maxMW: 1 } }, supply: { balanceBy: 'DG1', storageMW: { ESS1: 0 } } });
  const kept = replay(input);
  assert.equal(kept.status, 'completed');
  assert.deepEqual(rules(kept).filter(row => row[0] !== 'L01'), [['F04', 10]]);
  assert.equal(kept.final.mode, 'I');
  assert.equal(kept.final.F, 'IG');
  near(kept.energyMWh.ESS1, 0.2, 1e-6);
});

// Off-grid IG: DG1 is the reference and carries 0.5 MW (140 L/h). ESS1 is on line but idle.
function gensetReference(levelL, extra = {}) {
  return {
    islandId: 'T-FUEL', stepMin: 15, endMin: 60,
    init: { projectType: 'off_grid', initialMode: 'I', approved: true },
    config: {
      reference: { kind: 'genset', id: 'DG1' },
      sources: [{ id: 'ESS1', kind: 'ess', online: true }],
      storage: [{ id: 'ESS1', baseMWh: 1, energyMWh: 0.6, minMWh: 0.05, maxMWh: 1,
        chargeEfficiency: 1, dischargeEfficiency: 1, dischargeMaxMW: 2, chargeMaxMW: 2 }],
      soc: { ids: ['ESS1'], bs: 0.20, shed: 0.25, start: null, delta: 0.02 },
      units: [{ id: 'DG1', phase: 'ONLINE', minOffMs: 0, startMs: 60000, warmMs: 60000, minOnMs: 0, coolMs: 60000, retryMs: 120000,
        fuel: { tankL: 1000, levelL, unusableL: 20, curve, ...extra } }],
      switches: [],
      loads: [{ id: 'CRIT', stage: 'never', served: true }],
      blackstart: { genset: { unitId: 'DG1', minFuelHours: 1, steps: [{ id: 'BS-1', dynamic_required: false, hold_s: 0, timeout_s: 300 }] } },
    },
    unitRanges: { DG1: { minMW: 0, maxMW: 1 } },
    demandMW: { CRIT: 0.5 },
    supply: { balanceBy: 'DG1' },
    events: [],
  };
}

test('the reference genset running out of fuel trips and blacks out the island at the computed time', () => {
  // 70 L usable at 140 L/h lasts 30 min; the low-fuel mark (1 h) is already passed at the start.
  const result = replay(gensetReference(90, { lowHours: 1 }));
  assert.equal(result.status, 'completed');
  assert.deepEqual(rules(result), [['U10', 30], ['M05', 30]]);
  assert.deepEqual(codes(result), ['GENSET_FUEL_LOW', 'GENSET_FUEL_EXHAUSTED']);
  const out = result.findings[1];
  assert.deepEqual([out.timeMin, out.detail.unitIds, out.detail.outcome, out.detail.wasReference], [30, ['DG1'], 'M05', true]);
  near(result.fuel.tanks.DG1.levelL, 20);
  assert.equal(result.fuel.tanks.DG1.usableL, 0);
  near(result.fuel.units.DG1.consumedL, 70);
  near(result.totals.dieselMWh, 0.25);
  assert.equal(result.final.mode, 'D');
  assert.equal(result.final.units[0].phase, 'LOCKED');
  assert.deepEqual(result.fuel.events.map(row => [row.kind, row.timeMin]), [['low', 0], ['exhausted', 30]]);
});

test('the low-fuel mark is recorded when it is crossed and re-armed by refuelling', () => {
  // 210 L usable: 1 h remains (140 L) after 30 min. 300 L added at 40 min, crossed again later.
  const input = gensetReference(230, { lowHours: 1 });
  input.endMin = 120;
  input.events.push({ id: 'refuel', timeMin: 40, fuel: { DG1: { addL: 100 } } });
  const result = replay(input);
  assert.equal(result.status, 'completed');
  const low = result.findings.filter(row => row.code === 'GENSET_FUEL_LOW');
  // After the refuel: 210 − 140×40/60 + 100 = 216.67 L usable; 140 L is reached 32.86 min later.
  assert.deepEqual(low.map(row => round(row.timeMin)), [30, round(40 + (216.6666666667 - 140) / 140 * 60)]);
  near(result.fuel.tanks.DG1.refuelledL, 100);
  near(result.fuel.units.DG1.consumedL, 140 * 2);
  assert.deepEqual(rules(result), []);

  const overfill = gensetReference(230);
  overfill.events.push({ id: 'refuel', timeMin: 10, fuel: { DG1: { addL: 900 } } });
  assert.equal(replay(overfill).status, 'unresolved');
  const measured = gensetReference(230);
  measured.endMin = 20;
  measured.events.push({ id: 'dip', timeMin: 10, fuel: { DG1: { levelL: 200 } } });
  const dipped = replay(measured);
  near(dipped.fuel.tanks.DG1.levelL, 200 - 140 * 10 / 60);
  // The book value at 10 min was 206.67 L; the 6.67 L difference is booked to the tank, not to the genset.
  near(dipped.fuel.tanks.DG1.consumedL, 30 + 140 * 10 / 60);
  near(dipped.fuel.units.DG1.consumedL, 140 * 20 / 60);
});

test('a non-reference genset running out of fuel only trips; another on-line genset leaves the outcome open', () => {
  const ieg = gensetReference(90);
  ieg.config.reference = { kind: 'ess', id: 'ESS1' };
  ieg.supply = { balanceBy: 'ESS1', unitMW: { DG1: 0.5 } };
  const result = replay(ieg);
  assert.equal(result.status, 'completed');
  assert.deepEqual(rules(result).filter(row => row[0] !== 'L01').slice(0, 1), [['U10', 30]]);
  assert.equal(result.findings.find(row => row.code === 'GENSET_FUEL_EXHAUSTED').detail.outcome, 'U10');
  assert.equal(result.final.mode, 'I');
  assert.equal(result.final.F, 'IE');
  // ESS1 carries the 0.5 MW from 30 min on.
  near(result.energyMWh.ESS1, 0.6 - 0.5 * 30 / 60);

  const two = gensetReference(90);
  two.config.units.push({ id: 'DG2', phase: 'ONLINE', minOffMs: 0, startMs: 60000, warmMs: 60000, minOnMs: 0, coolMs: 60000 });
  two.unitRanges.DG2 = { minMW: 0, maxMW: 1 };
  const open = replay(two);
  assert.equal(open.stop.code, 'GENSET_FUEL_EXHAUSTED_UNRESOLVED');
  assert.equal(open.throughMin, 30);
  assert.deepEqual(open.stop.detail.onlineGensets, ['DG2']);
});

test('black start fuel hours come from the fuel model when one is configured', () => {
  // After the blackout at 30 min the tank holds no usable fuel: 0 h against the 1 h minimum.
  const input = gensetReference(90);
  input.endMin = 50;
  input.events.push({ id: 'reset', timeMin: 34, actions: [unitAction('U09', 'u09', { manualReset: true })] });
  // The balance source is handed to ESS1 until the genset breaker closes again.
  input.events.push({ id: 'permit', timeMin: 35, recovery: { k11Genset: true }, supply: { balanceBy: 'ESS1' } });
  input.events.push({ id: 'refuel', timeMin: 40, fuel: { DG1: { addL: 139 } } });
  input.events.push({ id: 'refuel-more', timeMin: 42, fuel: { DG1: { addL: 1 } } });
  const result = replay(input);
  assert.equal(result.status, 'completed');
  const waiting = result.findings.filter(row => row.code === 'BLACKSTART_WAITING');
  assert.deepEqual(waiting.map(row => row.detail.reason), ['GENSET_FUEL_INSUFFICIENT']);
  assert.deepEqual([waiting[0].detail.fuelHours, waiting[0].detail.fuelLevelL, waiting[0].detail.fuelBasisMW], [0, 20, 0.5]);
  // 139 L at 140 L/h is still short of 1 h; 140 L is exactly enough.
  assert.deepEqual(rules(result).filter(row => row[0] === 'M07'), [['M07', 42]]);

  const basis = gensetReference(90);
  basis.endMin = 50;
  basis.config.blackstart.genset.fuelBasisMW = 0.25;
  basis.events.push({ id: 'reset', timeMin: 34, actions: [unitAction('U09', 'u09', { manualReset: true })] });
  basis.events.push({ id: 'permit', timeMin: 35, recovery: { k11Genset: true }, supply: { balanceBy: 'ESS1' } });
  basis.events.push({ id: 'refuel', timeMin: 40, fuel: { DG1: { addL: 80 } } });
  // 80 L at the 0.25 MW basis (80 L/h) is exactly 1 h.
  assert.deepEqual(rules(replay(basis)).filter(row => row[0] === 'M07'), [['M07', 40]]);

  const conflict = gensetReference(90);
  conflict.endMin = 50;
  conflict.events.push({ id: 'permit', timeMin: 35, recovery: { k11Genset: true, gensetFuelHours: 8 } });
  assert.equal(replay(conflict).stop.code, 'GENSET_FUEL_SOURCE_CONFLICT');

  const noModel = gensetReference(90);
  delete noModel.config.units[0].fuel;
  noModel.config.blackstart.genset.fuelBasisMW = 0.25;
  assert.throws(() => runScenario(noModel), /fuelBasisMW/);
});

test('no-load running during a genset black start is allowed for lowLoad.maxMin and recorded beyond it', () => {
  const input = example('blackstart-genset.json');
  const close = input.events.find(event => event.id === 'bsg/dead-bus-close');
  close.unitRanges = { DG1: { minMW: 0.2, maxMW: 1 } };
  // Without the allowance a genset below its minimum stops the replay, as before.
  assert.equal(replay(input).stop.code, 'UNIT_REACHABLE_RANGE_EXCEEDED');

  input.config.units[0].lowLoad = { maxMin: 2 };
  const allowed = replay(input);
  assert.equal(allowed.status, 'completed');
  assert.deepEqual(allowed.findings, []);
  // No load from closing at 5 min until CRIT (0.4 MW) is picked up at 6 min.
  assert.deepEqual(allowed.unitLowLoad.episodes, [{ id: 'DG1', startMin: 5, endMin: 6, maxMin: 2, exceeded: false }]);

  input.config.units[0].lowLoad = { maxMin: 0.4 };
  const late = replay(input);
  assert.equal(late.status, 'completed');
  const finding = late.findings.find(row => row.code === 'UNIT_LOW_LOAD_DURATION_EXCEEDED');
  near(finding.timeMin, 5.4);
  assert.deepEqual(finding.detail, { id: 'DG1', sinceMin: 5, maxMin: 0.4, mw: 0, minMW: 0.2 });
  assert.deepEqual(late.unitLowLoad.episodes, [{ id: 'DG1', startMin: 5, endMin: 6, maxMin: 0.4, exceeded: true }]);

  input.config.units[0].lowLoad = { maxMin: 0 };
  assert.throws(() => runScenario(input), { code: 'UNIT_FUEL_INVALID' });
});
