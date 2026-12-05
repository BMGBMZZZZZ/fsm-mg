'use strict';

// V1.12: F09 (storage takes the reference after the reference genset is lost) and shared fuel tanks.
// Every case is replayed with both SCXML executors.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { runScenario } = require('../engine/core/state_machine.cjs');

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
const rules = result => committed(result).filter(row => row.rule !== 'F08').map(row => [row.rule, round(row.timeMin)]);
const codes = result => result.findings.map(row => row.code);
const trip = (id, timeMin) => ({ id: 'trip-' + id, timeMin, actions: [{ rule: 'U10', id, token: 'trip-' + id, actual: true }] });

test('the shared-tank example: low mark, both gensets trip together and storage takes over by F09', () => {
  const result = replay(example('shared-tank-takeover.json'));
  assert.equal(result.status, 'completed');
  assert.deepEqual(rules(result), [['U10', 30], ['U10', 30], ['F09', 30]]);
  const takeover = committed(result).find(row => row.rule === 'F09');
  assert.deepEqual([takeover.after.F, takeover.after.reference, takeover.eventId],
    ['IE', { kind: 'ess', id: 'ESS1' }, 'fuel-exhausted@30/TANK1']);
  assert.deepEqual(codes(result), ['GENSET_FUEL_LOW', 'REFERENCE_GENSET_LOST_STORAGE_TAKEOVER', 'GENSET_FUEL_EXHAUSTED']);
  // DG1 0.5 MW (140 L/h) and DG2 0.3 MW (92 L/h) draw 232 L/h from 116 L usable: 0.25 h left at 15 min, empty at 30 min.
  assert.deepEqual(result.findings.map(row => row.timeMin), [15, 30, 30]);
  const plan = result.findings[1].detail;
  near(plan.requiredMW, 0.7);
  assert.deepEqual([plan.storageId, plan.lostUnitIds, plan.storageMWBefore, plan.reserveRatio, plan.F],
    ['ESS1', ['DG1', 'DG2'], -0.1, 0.2, 'IE']);
  // V1.13: the margin is the project default and is listed as such.
  assert.ok(result.parameterDefaults.some(row => row.parameter === 'essTakeover.reserveRatio' && row.value === 0.2));
  const tank = result.fuel.tanks.TANK1;
  assert.deepEqual([tank.shared, tank.unitIds], [true, ['DG1', 'DG2']]);
  near(tank.consumedL, 116);
  near(tank.levelL, 540);
  near(result.fuel.units.DG1.consumedL, 70);
  near(result.fuel.units.DG2.consumedL, 46);
  near(result.totals.dieselMWh, 0.8 * 0.5);
  // ESS1 charges 0.1 MW for 30 min, then carries 0.7 MW for 15 min.
  near(result.energyMWh.ESS1, 0.5 + 0.05 - 0.175);
  assert.equal(result.totals.physicalENSMWh, 0);
  assert.deepEqual(result.final.units.map(row => row.phase), ['LOCKED', 'LOCKED']);
});

test('a checkpoint resumes the shared-tank example to the same result', () => {
  const input = example('shared-tank-takeover.json');
  const times = [10, 20, 35, 42];
  const { checkpoints, ...full } = runScenario(structuredClone(input), { checkpointTimes: times });
  for (const timeMin of times) {
    const { checkpoints: ignored, ...resumed } = runScenario(structuredClone(input), { resume: checkpoints.get(timeMin) });
    assert.deepStrictEqual(resumed, full);
  }
});

// Off-grid IG without fuel models: DG1 is the reference at 0.5 MW, ESS1 on line and idle.
function gensetReference(essTakeover) {
  return {
    islandId: 'T-F09', stepMin: 15, endMin: 30,
    init: { projectType: 'off_grid', initialMode: 'I', approved: true },
    config: {
      reference: { kind: 'genset', id: 'DG1' },
      sources: [{ id: 'ESS1', kind: 'ess', online: true }],
      storage: [{ id: 'ESS1', baseMWh: 1, energyMWh: 0.6, minMWh: 0.05, maxMWh: 1,
        chargeEfficiency: 1, dischargeEfficiency: 1, dischargeMaxMW: 0.6, chargeMaxMW: 1 }],
      soc: { ids: ['ESS1'], bs: 0.20, shed: 0.25, start: null, delta: 0.02 },
      units: [{ id: 'DG1', phase: 'ONLINE', minOffMs: 0, startMs: 60000, warmMs: 60000, minOnMs: 0, coolMs: 60000, retryMs: 120000 }],
      switches: [],
      loads: [{ id: 'CRIT', stage: 'never', served: true }],
      blackstart: { genset: { unitId: 'DG1', steps: [{ id: 'BS-1', dynamic_required: false, hold_s: 0, timeout_s: 300 }] } },
      ...(essTakeover ? { essTakeover } : {}),
    },
    unitRanges: { DG1: { minMW: 0, maxMW: 1 } },
    demandMW: { CRIT: 0.5 },
    supply: { balanceBy: 'DG1' },
    events: [],
  };
}

test('a reference genset trip is taken over by storage when essTakeover is configured', () => {
  const unconfigured = gensetReference();
  unconfigured.events.push(trip('DG1', 10));
  assert.equal(replay(unconfigured).stop.code, 'REFERENCE_SOURCE_LOST');

  const input = gensetReference({});
  input.events.push(trip('DG1', 10));
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.deepEqual(rules(result), [['U10', 10], ['F09', 10]]);
  assert.equal(result.final.F, 'IE');
  near(result.energyMWh.ESS1, 0.6 - 0.5 * 20 / 60);
  assert.equal(result.totals.physicalENSMWh, 0);
  const derived = committed(result).find(row => row.rule === 'F09');
  assert.equal(derived.action.token.startsWith('reference-lost-f09-'), true);
});

test('storage that cannot carry the lost output does not take over', () => {
  // The default margin is 0.2: 0.5 MW × 1.2 just fits the 0.6 MW limit (previous test); 0.5 MW × 1.25 does not.
  const margin = gensetReference({ reserveRatio: 0.25 });
  margin.events.push(trip('DG1', 10));
  const short = replay(margin);
  assert.equal(short.stop.code, 'REFERENCE_SOURCE_LOST');
  assert.deepEqual(short.stop.detail.essTakeover.tried, [{ storageId: 'ESS1', reason: 'POWER_INSUFFICIENT', requiredMW: 0.5 }]);

  // Storage already at the SOC_bs floor.
  const empty = gensetReference({});
  empty.config.storage[0].energyMWh = 0.2;
  empty.events.push(trip('DG1', 10));
  assert.equal(replay(empty).stop.detail.essTakeover.tried[0].reason, 'ENERGY_AT_FLOOR');

  // Storage off line.
  const offline = gensetReference({});
  offline.config.sources[0].online = false;
  offline.events.push(trip('DG1', 10));
  assert.equal(replay(offline).stop.detail.essTakeover.tried[0].reason, 'NOT_ONLINE');
});

test('the host may report F09 itself; it is refused while the reference genset is still on line', () => {
  const input = gensetReference();
  input.events.push({ id: 'trip', timeMin: 10, supply: { balanceBy: 'ESS1' },
    actions: [{ rule: 'U10', id: 'DG1', token: 'trip', actual: true },
      { rule: 'F09', id: 'ESS1', token: 'f09', actual: true, approved: true }] });
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.deepEqual(rules(result), [['U10', 10], ['F09', 10]]);
  assert.ok(!codes(result).includes('REFERENCE_GENSET_LOST_STORAGE_TAKEOVER'));

  const early = gensetReference();
  early.events.push({ id: 'early', timeMin: 10, actions: [{ rule: 'F09', id: 'ESS1', token: 'f09', actual: true, approved: true }] });
  const blocked = replay(early).transitions.find(row => row.rule === 'F09');
  assert.deepEqual([blocked.status, blocked.reason], ['blocked', 'REFERENCE_GENSET_STILL_ONLINE']);
});

test('with another genset still on line the takeover ends in IEG', () => {
  const input = gensetReference({});
  input.config.units.push({ id: 'DG2', phase: 'ONLINE', minOffMs: 0, startMs: 60000, warmMs: 60000, minOnMs: 0, coolMs: 60000 });
  input.unitRanges.DG2 = { minMW: 0, maxMW: 1 };
  input.supply = { balanceBy: 'DG1', unitMW: { DG2: 0.2 } };
  input.events.push(trip('DG1', 10));
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.equal(result.final.F, 'IEG');
  // DG1 carried 0.3 MW; ESS1 picks that up while DG2 stays at 0.2 MW.
  near(result.energyMWh.ESS1, 0.6 - 0.3 * 20 / 60);
  near(result.totals.dieselMWh, (0.5 * 10 + 0.2 * 20) / 60);
});

const curve = [{ mw: 0, lph: 20 }, { mw: 0.5, lph: 140 }, { mw: 1, lph: 260 }];

test('a dry shared tank without a capable storage blacks the island out; refuelling is by tank', () => {
  const input = example('shared-tank-takeover.json');
  delete input.config.essTakeover;
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.deepEqual(rules(result), [['U10', 30], ['U10', 30], ['M05', 30]]);
  assert.equal(result.findings.find(row => row.code === 'GENSET_FUEL_EXHAUSTED').detail.outcome, 'M05');

  const byUnit = example('shared-tank-takeover.json');
  byUnit.events[0].fuel = { DG1: { addL: 100 } };
  const refused = replay(byUnit);
  assert.equal(refused.status, 'unresolved');
  assert.match(refused.stop.detail, /TANK1/);
});

test('one genset on a shared tank and one with its own tank are booked separately', () => {
  const input = example('shared-tank-takeover.json');
  input.config.units[1].fuel = { tankL: 500, levelL: 500, curve };
  input.endMin = 40;
  input.events = [];
  const result = replay(input);
  // TANK1 now feeds DG1 only: 116 L at 140 L/h lasts 49.7 min, beyond the 40 min replay.
  assert.deepEqual(rules(result), []);
  near(result.fuel.tanks.TANK1.consumedL, 140 * 40 / 60);
  near(result.fuel.tanks.DG2.consumedL, 92 * 40 / 60);
  assert.deepEqual(result.fuel.tanks.TANK1.unitIds, ['DG1']);
});

test('black start fuel hours on a shared tank count the other gensets drawing from it', () => {
  // Both gensets tripped when the tank ran dry, so nothing else draws from it while DG1 waits (otherUnitsLph = 0).
  const input = example('shared-tank-takeover.json');
  delete input.config.essTakeover;
  delete input.config.fuelTanks[0].lowHours;
  input.endMin = 50;
  input.events = [
    { id: 'reset', timeMin: 34, actions: [{ rule: 'U09', id: 'DG1', token: 'u09', actual: true, approved: true, manualReset: true }] },
    { id: 'permit', timeMin: 35, recovery: { k11Genset: true }, supply: { balanceBy: 'ESS1' } },
    // Basis: CRIT 0.4 MW → 116 L/h. 115 L gives 0.99 h, 116 L exactly 1 h.
    { id: 'refuel', timeMin: 40, fuel: { TANK1: { addL: 115 } } },
    { id: 'refuel-more', timeMin: 42, fuel: { TANK1: { addL: 1 } } },
  ];
  const result = replay(input);
  assert.equal(result.status, 'completed');
  const waiting = result.findings.find(row => row.code === 'BLACKSTART_WAITING');
  assert.deepEqual([waiting.detail.reason, waiting.detail.fuelTankId, waiting.detail.fuelBasisMW, waiting.detail.otherUnitsLph],
    ['GENSET_FUEL_INSUFFICIENT', 'TANK1', 0.4, 0]);
  assert.deepEqual(rules(result).filter(row => row[0] === 'M07'), [['M07', 42]]);
});

test('fuel tank and takeover configuration errors are rejected', () => {
  const cases = [
    [input => { input.config.units[0].fuel.tank = 'TANK9'; }, { code: 'UNIT_FUEL_INVALID' }],
    [input => { input.config.units[0].fuel.levelL = 10; }, { code: 'UNIT_FUEL_INVALID' }],
    [input => { input.config.fuelTanks.push({ id: 'TANK1', tankL: 10, levelL: 1 }); }, { code: 'UNIT_FUEL_INVALID' }],
    [input => { input.config.fuelTanks.push({ id: 'SPARE', tankL: 10, levelL: 1 }); }, { code: 'UNIT_FUEL_INVALID' }],
    [input => { input.config.essTakeover = { storageIds: ['ESS9'] }; }, /storageIds/],
    [input => { input.config.essTakeover = { reserveRatio: -1 }; }, /reserveRatio/],
  ];
  for (const [mutate, expected] of cases) {
    const input = example('shared-tank-takeover.json');
    mutate(input);
    assert.throws(() => runScenario(input), expected);
  }
});
