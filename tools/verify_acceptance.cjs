'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { runScenario } = require('../engine/core/state_machine.cjs');
const { verifyModelIntegrity } = require('../engine/core/model_integrity.cjs');

const root = path.resolve(__dirname, '..');
const receiptPath = 'history/current/receipt.json';
const readJson = file => JSON.parse(readFileSync(path.join(root, file), 'utf8'));
const examples = ['grid-loss-bridge', 'ems-day', 'blackstart'];

function buildReceipt() {
  const integrity = verifyModelIntegrity();
  assert.equal(integrity.status, 'passed', integrity.problems.join('\n'));
  const table = readJson('engine/model/transition_rules.json');
  const rules = new Map(table.transitions.map(rule => [
    rule.id, {
      id: rule.id,
      layer: rule.layer,
      enabled: rule.phase1_enabled,
      counts: Object.fromEntries(examples.map(name => [name, 0])),
    },
  ]));
  const cases = examples.map(name => {
    const input = 'examples/' + name + '.json';
    const result = runScenario(readJson(input), { strictScxml: false });
    const strict = runScenario(readJson(input), { strictScxml: true });
    assert.deepStrictEqual(strict, result, name + ': interpreter outputs differ');
    assert.equal(result.status, 'completed', name + ': replay incomplete');
    const committed = result.transitions.filter(row => row.status === 'committed');
    for (const { rule } of committed) {
      const record = rules.get(rule);
      assert.ok(record && record.enabled, name + ': unexpected committed rule ' + rule);
      record.counts[name]++;
    }
    return {
      name, input,
      status: result.status,
      interpretersMatch: true,
      throughMin: result.throughMin,
      finalMode: result.final.mode,
      intervals: result.intervals.length,
      committedTransitions: committed.length,
      modeChanges: committed.filter(row => row.before.mode !== row.after.mode)
        .map(row => ({ timeMin: row.timeMin, rule: row.rule, from: row.before.mode, to: row.after.mode })),
      servedMWh: result.totals.servedMWh,
      physicalENSMWh: result.totals.physicalENSMWh,
      networkCompliance: result.networkCompliance.status,
    };
  });
  const ruleCoverage = Array.from(rules.values(), rule => {
    const total = Object.values(rule.counts).reduce((sum, value) => sum + value, 0);
    let status = 'unobserved';
    if (!rule.enabled) status = 'disabled';
    else if (total > 0) status = 'observed';
    return { ...rule, total, status };
  });
  const totals = { observed: 0, unobserved: 0, disabled: 0 };
  for (const row of ruleCoverage) totals[row.status]++;
  return { schemaVersion: 1, ruleTableVersion: table.version, cases, totals, ruleCoverage };
}

try {
  const args = process.argv.slice(2);
  assert.ok(args.length === 0 || (args.length === 1 && args[0] === '--json'),
    'Usage: node tools/verify_acceptance.cjs [--json]');
  const actual = buildReceipt();
  if (args.length) {
    process.stdout.write(JSON.stringify(actual, null, 2) + '\n');
  } else {
    assert.deepStrictEqual(actual, readJson(receiptPath), 'Acceptance receipt has changed');
    console.log('Verified ' + receiptPath + ':', actual.cases.length, 'cases,', actual.totals);
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
