'use strict';

// V1.13: two-level fuel (storage tank and day tanks), setting groups keyed by source mode, default takeover margin.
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
const codes = result => result.findings.map(row => [row.code, round(row.timeMin)]);

test('the day-tank example: storage tank empties, day tanks carry on, then F09 and a setting group switch', () => {
  const result = replay(example('day-tank-endurance.json'));
  assert.equal(result.status, 'completed');
  assert.deepEqual(rules(result), [['U10', 60], ['F09', 60], ['U10', 75]]);
  assert.deepEqual(codes(result), [['FUEL_STORAGE_TANK_EMPTY', 30], ['GENSET_DAY_TANK_LOW', 45],
    ['REFERENCE_GENSET_LOST_STORAGE_TAKEOVER', 60], ['GENSET_FUEL_EXHAUSTED', 60], ['SETTING_GROUP_MISMATCH', 60],
    ['GENSET_FUEL_EXHAUSTED', 75]]);
  // 232 L/h empties the 116 L storage tank at 30 min; DG1 then has 70 L at 140 L/h (30 min), DG2 69 L at 92 L/h (45 min).
  assert.deepEqual(result.findings[0].detail.dayTanks.map(row => [row.unitId, row.usableL, row.hours]),
    [['DG1', 70, 0.5], ['DG2', 69, 0.75]]);
  const takeover = result.findings[2].detail;
  near(takeover.requiredMW, 0.4);
  assert.deepEqual([takeover.F, takeover.reserveRatio, takeover.requiredSettingGroup, takeover.activeSettingGroup,
    takeover.settingGroupSwitchRequired], ['IEG', 0.2, 'SG-ESS', 'SG-GENSET', true]);
  assert.deepEqual(result.settingGroups.episodes,
    [{ startMin: 60, endMin: 62, mode: 'I', sourceMode: 'IEG', required: 'SG-ESS', active: 'SG-GENSET' }]);
  near(result.fuel.units.DG1.consumedL, 140);
  near(result.fuel.units.DG2.consumedL, 92 * 1.25);
  // The refuel at 80 min is on a live bus, so both day tanks are topped up at once: 600 − 70 − 69 L stay in the tank.
  const tank = result.fuel.tanks.TANK1;
  near(tank.consumedL, 116);
  near(tank.transferredL, 139);
  near(tank.usableL, 461);
  assert.deepEqual([result.fuel.dayTanks.DG1.levelL, result.fuel.dayTanks.DG2.levelL], [80, 79]);
  near(result.totals.dieselMWh, 0.8 * 1 + 0.3 * 0.25);
  near(result.energyMWh.ESS1, 0.5 + 0.1 * 1 - 0.4 * 0.25 - 0.7 * 0.25);
  assert.equal(result.totals.physicalENSMWh, 0);
  assert.equal(result.final.F, 'IE');
});

test('a checkpoint resumes the day-tank example to the same result', () => {
  const input = example('day-tank-endurance.json');
  const times = [20, 40, 61, 78, 85];
  const { checkpoints, ...full } = runScenario(structuredClone(input), { checkpointTimes: times });
  for (const timeMin of times) {
    const { checkpoints: ignored, ...resumed } = runScenario(structuredClone(input), { resume: checkpoints.get(timeMin) });
    assert.deepStrictEqual(resumed, full);
  }
});

test('day tanks stay at their hold level while the storage tank has fuel', () => {
  const input = example('day-tank-endurance.json');
  input.config.fuelTanks[0].levelL = 1000;
  input.config.units[0].fuel.dayTank.levelL = 50;
  input.events = [];
  input.endMin = 30;
  const result = replay(input);
  assert.deepEqual(result.findings, []);
  // DG1 starts 30 L below its hold level and is topped up at once; consumption is then booked to the storage tank.
  assert.deepEqual(result.fuel.events, [{ timeMin: 0, kind: 'transfer', tankId: 'TANK1', unitId: 'DG1', litres: 30 }]);
  near(result.fuel.tanks.TANK1.levelL, 1000 - 30 - 232 * 0.5);
  assert.deepEqual([result.fuel.dayTanks.DG1.levelL, result.fuel.dayTanks.DG2.levelL], [80, 79]);
});

test('without a capable storage the reference genset running dry leaves the outcome open while DG2 is on line', () => {
  const input = example('day-tank-endurance.json');
  delete input.config.essTakeover;
  const result = replay(input);
  assert.equal(result.stop.code, 'GENSET_FUEL_EXHAUSTED_UNRESOLVED');
  assert.equal(result.throughMin, 60);
  assert.deepEqual(result.stop.detail.onlineGensets, ['DG2']);
});

// Same single-genset blackout, with the pump either on the island bus or on an independent supply.
function singleGensetBlackout(transferSupply) {
  const input = example('day-tank-endurance.json');
  delete input.config.essTakeover;
  delete input.config.settingGroups;
  input.config.units.pop();
  delete input.unitRanges.DG2;
  if (transferSupply) input.config.fuelTanks[0].transferSupply = transferSupply;
  input.demandMW = { CRIT: 0.4, S1: 0 };
  input.supply = { balanceBy: 'DG1', storageMW: { ESS1: -0.1 } };
  input.endMin = 100;
  input.events = [
    { id: 'reset', timeMin: 84, actions: [{ rule: 'U09', id: 'DG1', token: 'u09', actual: true, approved: true, manualReset: true }] },
    { id: 'permit', timeMin: 85, recovery: { k11Genset: true }, supply: { balanceBy: 'ESS1' } },
    { id: 'refuel-storage', timeMin: 88, fuel: { TANK1: { addL: 500 } } },
  ];
  return input;
}

test('V1.14: with an independent pump supply (default) refuelling the storage tank is enough for black start', () => {
  const result = replay(singleGensetBlackout());
  assert.equal(result.status, 'completed');
  // The day tank is topped up in D as soon as the storage tank is refilled at 88 min.
  assert.deepEqual(rules(result).filter(row => row[0] === 'M07'), [['M07', 88]]);
  assert.deepEqual(result.fuel.events.filter(row => row.kind === 'transfer').map(row => [row.timeMin, row.litres]), [[88, 70]]);
  const bad = singleGensetBlackout('battery');
  assert.throws(() => runScenario(bad), { code: 'UNIT_FUEL_INVALID' });
});

test('V1.14: setting groups that switch automatically follow the source mode and list each switch', () => {
  const input = example('day-tank-endurance.json');
  input.config.settingGroups.autoSwitch = true;
  input.events = input.events.filter(event => event.id !== 'daytank/setting-group');
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.ok(!result.findings.some(row => row.code === 'SETTING_GROUP_MISMATCH'));
  assert.deepEqual(result.settingGroups.episodes, []);
  assert.deepEqual(result.settingGroups.switches,
    [{ timeMin: 60, mode: 'I', sourceMode: 'IEG', from: 'SG-GENSET', to: 'SG-ESS' }]);
  assert.equal(result.settingGroups.active, 'SG-ESS');
  const takeover = result.findings.find(row => row.code === 'REFERENCE_GENSET_LOST_STORAGE_TAKEOVER').detail;
  assert.deepEqual([takeover.requiredSettingGroup, takeover.autoSwitch], ['SG-ESS', true]);
});

test('with the pump on the island bus a dead bus stops the transfer: black start needs fuel in the day tank itself', () => {
  // DG1 alone: 0.5 MW (140 L/h). Storage tank dry at 116/140 h = 49.71 min, day tank 30 min later, then M05.
  const input = singleGensetBlackout('bus');
  const dry = 116 / 140 * 60 + 30;
  input.events.push({ id: 'refuel-day-tank', timeMin: 90, fuel: { DG1: { addL: 20 } } });
  const result = replay(input);
  assert.equal(result.status, 'completed');
  assert.deepEqual(rules(result).filter(row => row[0] !== 'U09'), [['U10', round(dry)], ['M05', round(dry)], ['M07', 90]]);
  const waiting = result.findings.filter(row => row.code === 'BLACKSTART_WAITING');
  // One record: still insufficient after the storage tank alone is refilled at 88 min.
  assert.equal(waiting.length, 1);
  assert.deepEqual([waiting[0].detail.reason, waiting[0].detail.fuelHours, waiting[0].detail.fuelDayTankUsableL],
    ['GENSET_FUEL_INSUFFICIENT', 0, 0]);
  // No transfer happens in D or B.
  assert.ok(!result.fuel.events.some(row => row.kind === 'transfer'));
  near(result.fuel.dayTanks.DG1.refuelledL, 20);
  near(result.fuel.tanks.TANK1.usableL, 500);
});

test('setting groups keyed by source mode take precedence over those keyed by operating mode', () => {
  const input = example('genset-handover.json');
  input.config.settingGroups = { initial: 'SG-ESS', required: { I: 'SG-ESS', IG: 'SG-GENSET' } };
  input.events.find(event => event.id === 'gh/ess-grid-forming').facts = { settingGroup: 'SG-ESS' };
  const result = replay(input);
  assert.equal(result.status, 'completed');
  // IG from the F04 at 10 min to the F05 at 25 min needs SG-GENSET, which was never selected; IE and IEG fall back to I.
  assert.deepEqual(result.settingGroups.episodes,
    [{ startMin: 10, endMin: 25, mode: 'I', sourceMode: 'IG', required: 'SG-GENSET', active: 'SG-ESS' }]);
  const bad = example('genset-handover.json');
  bad.config.settingGroups = { required: { IX: 'SG' } };
  assert.throws(() => runScenario(bad), /settingGroups/);
});

test('day tank configuration errors are rejected', () => {
  const cases = [
    input => { delete input.config.units[0].fuel.tank; },
    input => { input.config.units[0].fuel.dayTank.holdL = 5; },
    input => { input.config.units[0].fuel.dayTank.holdL = 500; },
    input => { input.config.units[0].fuel.dayTank.levelL = 500; },
  ];
  for (const mutate of cases) {
    const input = example('day-tank-endurance.json');
    mutate(input);
    assert.throws(() => runScenario(input), { code: 'UNIT_FUEL_INVALID' });
  }
});
