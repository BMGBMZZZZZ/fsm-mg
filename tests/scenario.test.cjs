'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { runScenario } = require('../engine/core/state_machine.cjs');

function readExample(name) {
  return JSON.parse(readFileSync(path.join(__dirname, '..', 'examples', name), 'utf8'));
}

function assertClose(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `expected ${expected}, received ${actual}`);
}

function committed(result) {
  return result.transitions.filter(row => row.status === 'committed');
}

for (const name of ['grid-loss-bridge.json', 'ems-day.json', 'blackstart.json']) {
  test(`${name} gives the same complete result with both SCXML executors`, () => {
    const compiled = runScenario(readExample(name), { strictScxml: false });
    const strict = runScenario(readExample(name), { strictScxml: true });
    assert.equal(compiled.status, 'completed');
    assert.deepStrictEqual(strict, compiled);
  });
}

test('storage bridges the loss of grid until the generator reports load', () => {
  const result = runScenario(readExample('grid-loss-bridge.json'));
  assert.equal(result.throughMin, 15);
  assert.equal(result.transferChecks[0].reason, 'TRANSFER_CONFIRMED');
  assert.equal(result.final.mode, 'I');
  assert.equal(result.final.reference.id, 'ESS1');
  assert.equal(result.final.units[0].phase, 'ONLINE');

  const starts = committed(result).filter(row => /^U\d{2}$/.test(row.rule));
  assert.deepEqual(starts.map(row => row.rule), ['U01', 'U02', 'U03', 'U04']);
  for (const [index, time] of [6, 8, 10, 12].entries()) {
    assertClose(starts[index].timeMin, time);
  }
  assertClose(result.totals.gridMWh, 0.08);
  assertClose(result.totals.storageDischargeMWh, 0.19);
  assertClose(result.totals.dieselMWh, 0.03);
  assertClose(result.totals.servedMWh, 0.30);
  assertClose(result.energyMWh.ESS1, 0.35);
  assert.equal(result.totals.physicalENSMWh, 0);
});

test('24-hour replay recovers grid supply and records balanced intervals', () => {
  const result = runScenario(readExample('ems-day.json'));
  assert.equal(result.throughMin, 1440);
  assert.equal(result.final.mode, 'G');
  assert.equal(result.final.reference.id, 'PCC');
  assert.equal(result.final.units[0].phase, 'OFF');
  const changes = committed(result).filter(row => row.before.mode !== row.after.mode);
  assert.deepEqual(changes.map(row => [row.rule, row.timeMin, row.before.mode, row.after.mode]), [
    ['M01', 4, 'G', 'I'],
    ['M04', 20.5, 'I', 'G'],
  ]);
  const phases = committed(result).filter(row => /^U\d{2}$/.test(row.rule));
  assert.deepEqual(phases.map(row => row.rule), ['U01', 'U02', 'U03', 'U04', 'U05', 'U06', 'U07']);
  assert.equal(result.intervals.length, 105);
  assertClose(result.modeHours.I, 0.275);
  assertClose(result.modeHours.G, 23.725);
  assertClose(result.totals.servedMWh, 28.8055);
  assert.equal(result.totals.physicalENSMWh, 0);
  assert.equal(result.networkCompliance.status, 'unverified');
  let previousEnd = 0;
  for (const row of result.intervals) {
    assert.equal(row.startMin, previousEnd);
    assert.ok(row.endMin > row.startMin);
    assertClose(row.residualMW, 0);
    previousEnd = row.endMin;
  }
  assert.equal(previousEnd, result.throughMin);
});

test('missing transfer evidence stops the replay at the last verified minute', () => {
  const input = readExample('grid-loss-bridge.json');
  delete input.events[0].transferEvidence.checks.qCurrent;
  const result = runScenario(input);
  assert.equal(result.status, 'unresolved');
  assert.equal(result.throughMin, 4);
  assert.equal(result.stop.code, 'TRANSFER_CHECKS_INCOMPLETE');
  assert.deepEqual(result.stop.detail, ['qCurrent']);
  assert.equal(result.stop.eventId, 'pcc-loss');
  assert.equal(result.intervals.at(-1).endMin, result.throughMin);
  assert.ok(!committed(result).some(row => row.rule === 'M01'));
});

test('an unapproved initial mode is rejected before the first interval', () => {
  const input = readExample('grid-loss-bridge.json');
  input.init.approved = false;
  assert.throws(() => runScenario(input), /INIT_REJECTED INIT_NOT_APPROVED/);
});

test('black start restores the dead bus in three verified steps', () => {
  const result = runScenario(readExample('blackstart.json'));
  assert.equal(result.status, 'completed');
  assert.equal(result.throughMin, 12);
  const changes = committed(result).filter(row => row.before.mode !== row.after.mode);
  assert.deepEqual(changes.map(row => [row.rule, row.timeMin, row.before.mode, row.after.mode]), [
    ['M03', 1, 'G', 'D'],
    ['M07', 2, 'D', 'B'],
    ['M08', 5.5, 'B', 'I'],
    ['M04', 11, 'I', 'G'],
  ]);
  assert.deepEqual(result.steps.filter(row => row.completedStepId).map(row => row.completedStepId), [
    'BS-ESS-VOLTAGE', 'BS-AUX-RESTORATION', 'BS-PV-TAKEOVER-ASSESSMENT',
  ]);
  assert.equal(result.steps.at(-1).bsStepQuality, 'validated');
  const starting = result.intervals.filter(row => row.mode === 'B');
  assert.equal(starting.length, 6);
  assert.ok(starting.every(row => row.sourceMode === 'BS' && row.gridMW === 0));
});

test('black start stops pending evidence when a required dynamic permit is absent', () => {
  const input = readExample('blackstart.json');
  const verification = input.events.find(event => event.bsFeedback?.stepId === 'BS-ESS-VOLTAGE'
    && event.bsFeedback.powerflow === true);
  delete verification.bsFeedback.dynamicPermit;
  const result = runScenario(input);
  assert.equal(result.status, 'unresolved');
  assert.equal(result.final.mode, 'B');
  assert.equal(result.throughMin, 3);
  assert.equal(result.stop.eventId, verification.id);
  assert.equal(result.stop.code, 'UNKNOWN_DYNAMIC_PERMIT');
});

test('an explicit failed final step returns the island to the dead state', () => {
  const input = readExample('blackstart.json');
  const lastStep = input.events.find(event => event.bsFeedback?.stepId === 'BS-PV-TAKEOVER-ASSESSMENT'
    && event.bsFeedback.powerflow === true);
  lastStep.bsFeedback.powerflow = false;
  input.events = input.events.filter(event => event.timeMin <= lastStep.timeMin);
  const result = runScenario(input);
  assert.equal(result.status, 'completed');
  assert.equal(result.final.mode, 'D');
  assert.equal(result.steps.at(-1).reason, 'STEP_POWERFLOW_FAILED');
  const shutdown = committed(result).find(row => row.rule === 'M09');
  assert.equal(shutdown.timeMin, 5.5);
});
