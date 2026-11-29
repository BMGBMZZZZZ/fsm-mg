'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function readJson(name) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, name), 'utf8').replace(/^\uFEFF/, ''));
}

function checkDependencies() {
  const manifest = readJson('运行依赖清单.json');
  for (const file of manifest.files) {
    const contents = fs.readFileSync(path.join(__dirname, '运行依赖', file.path));
    const current = createHash('sha256').update(contents).digest('hex');
    assert.equal(current, file.sha256, '包内运行依赖与登记字节不同：' + file.path);
  }
}

function runExample() {
  checkDependencies();
  const { runQsts } = require('./运行依赖/准稳态与EMS/运行准稳态与EMS.cjs');
  const request = readJson('输入.json');
  const { metadata, dispatchReference } = request;
  const result = runQsts(request);
  const replay = result.scenario;
  assert.equal(result.status, 'completed', '状态机在合成算例中途未决：' + JSON.stringify(replay.stop));
  assert.equal(replay.throughMin, request.scenario.endMin, '退出时刻和算例终点不一致');
  const changed = replay.transitions.filter(row => row.status === 'committed' && row.before.mode !== row.after.mode);
  assert.deepEqual(changed.map(row => [row.rule, row.timeMin, row.after.mode]), [
    ['M01', 4, 'I'], ['M04', 20.5, 'G']
  ]);
  assert.deepEqual(replay.transitions.filter(row => row.status === 'committed' && /^U\d{2}$/.test(row.rule))
    .map(row => row.rule), ['U01', 'U02', 'U03', 'U04', 'U05', 'U06', 'U07']);
  const pcc = dispatchReference.pcc;
  for (const row of replay.intervals) {
    assert.ok(row.gridMW >= -pcc.exportLimitMW - 1e-8 && row.gridMW <= pcc.importLimitMW + 1e-8,
      '合成轨迹超出 PCC 参考限额，分钟：' + row.startMin);
  }
  const relay = result.protection.devices[0];
  assert.deepEqual(relay.requests.map(row => [row.requestAtSec, row.effectiveAtSec, row.status]), [
    [243,247,'confirmed_on_time'], [1233,1237,'confirmed_on_time']
  ]);
  assert.deepEqual(relay.windows.map(row => row.observedDurationSec), [7,7]);
  return { request, result, metadata };
}

module.exports = { runExample };

if (require.main === module) {
  try {
    const [outputDirectory, ...extra] = process.argv.slice(2);
    assert.equal(extra.length, 0, '用法：node 算例/运行.cjs [新输出目录]');
    const output = runExample();
    const json = JSON.stringify(output, null, 2) + '\n';
    if (outputDirectory === undefined) process.stdout.write(json);
    else {
      fs.mkdirSync(outputDirectory);
      const file = path.join(outputDirectory, '算例结果.json');
      fs.writeFileSync(file, json, { flag:'wx' });
      console.log('合成算例完成：' + file);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
