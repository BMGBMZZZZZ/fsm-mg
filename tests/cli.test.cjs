'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const example = path.join(root, 'examples', 'grid-loss-bridge.json');

function run(...args) {
  const child = spawnSync(process.execPath, [path.join(root, 'bin', 'fsm-mg.cjs'), ...args], {
    encoding: 'utf8',
  });
  if (child.error) throw child.error;
  return child;
}

function tempDirectory(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fsm-mg-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('CLI returns replay JSON on stdout', () => {
  const child = run(example);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).throughMin, 15);
});

test('CLI writes strict replay to a new file and preserves an existing file', t => {
  const file = path.join(tempDirectory(t), 'result.json');
  const child = run(example, '--strict', '--output', file);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).final.mode, 'I');
  writeFileSync(file, 'existing content');
  assert.equal(run(example, '--output', file).status, 1);
  assert.equal(readFileSync(file, 'utf8'), 'existing content');
});

test('CLI distinguishes an unresolved event from a bad invocation', t => {
  const scenario = JSON.parse(readFileSync(example, 'utf8'));
  delete scenario.events[0].transferEvidence.checks.qCurrent;
  const input = path.join(tempDirectory(t), 'missing-evidence.json');
  writeFileSync(input, JSON.stringify(scenario));
  const child = run(input);
  assert.equal(child.status, 2, child.stderr);
  assert.equal(JSON.parse(child.stdout).stop.code, 'TRANSFER_CHECKS_INCOMPLETE');
  const invalid = run();
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /input\.json/);
});
