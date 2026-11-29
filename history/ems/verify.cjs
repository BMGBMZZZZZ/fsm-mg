'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const expected = require('./expected-output-sha256.json');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fsm-mg-ems-'));
const output = path.join(scratch, 'tables');
try {
  const run = spawnSync(process.execPath, [path.join(__dirname, '导出', '生成参考表.cjs'), output], {
    encoding: 'utf8',
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw Error(run.stderr || '历史导出器复跑失败');
  assert.deepEqual(fs.readdirSync(output).sort(), Object.keys(expected).sort());
  for (const [name, digest] of Object.entries(expected)) {
    const actual = createHash('sha256').update(fs.readFileSync(path.join(output, name))).digest('hex');
    assert.equal(actual, digest, name + ' 与历史 SHA-256 不符');
    console.log('OK', name, actual);
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
