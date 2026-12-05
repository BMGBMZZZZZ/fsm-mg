#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { parseArgs } = require('node:util');
const { verifyModelIntegrity } = require('../engine/core/model_integrity.cjs');

const usage = [
  'node bin/fsm-mg.cjs <input.json> [--strict] [--output <file>]',
  '  输入为 fsm-mg/autonomous@1 时按自治闭环推演，另可用：',
  '  [--hourly-csv <file>] [--intervals] [--history compact|full]',
].join('\n');

function writeNew(file, text) {
  fs.writeFileSync(file, text, { flag: 'wx' });
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      strict: { type: 'boolean' },
      output: { type: 'string' },
      'hourly-csv': { type: 'string' },
      intervals: { type: 'boolean' },
      history: { type: 'string' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (positionals.length !== 1 || values.output === '') throw Error(usage);

  const integrity = verifyModelIntegrity();
  if (integrity.status !== 'passed') throw Error(integrity.problems.join('\n'));
  const input = JSON.parse(fs.readFileSync(positionals[0], 'utf8').replace(/^﻿/, ''));
  let result;
  if (input.format === 'fsm-mg/autonomous@1') {
    const { runAutonomous, hourlyCsv } = require('../engine/autonomy/runner.cjs');
    result = runAutonomous(input, { strictScxml: values.strict, intervals: values.intervals,
      history: values.history, hourly: true });
    if (values['hourly-csv']) writeNew(values['hourly-csv'], hourlyCsv(result));
  } else {
    if (values['hourly-csv'] || values.intervals || values.history) throw Error('--hourly-csv、--intervals、--history 仅用于自治闭环输入\n' + usage);
    const { runScenario } = require('../engine/core/state_machine.cjs');
    result = runScenario(input, { strictScxml: values.strict });
  }
  const json = JSON.stringify(result, null, 2) + '\n';
  if (values.output !== undefined) {
    writeNew(values.output, json);
  } else {
    process.stdout.write(json);
  }
  // 退出码：0 完成；2 未决停算（已核轨迹照常输出）；3 推演完成但自洽核验未通过；1 输入或读写错误。
  if (result.status === 'audit_failed') process.exitCode = 3;
  else if (result.status !== 'completed') process.exitCode = 2;
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
