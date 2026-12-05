#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { parseArgs } = require('node:util');
const { verifyModelIntegrity } = require('../engine/core/model_integrity.cjs');

const usage = 'node bin/fsm-mg.cjs <input.json> [--strict] [--output <file>] [--ieee-report <file>]';

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      strict: { type: 'boolean' },
      output: { type: 'string' },
      'ieee-report': { type: 'string' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (positionals.length !== 1 || values.output === '' || values['ieee-report'] === '') throw Error(usage);

  const integrity = verifyModelIntegrity();
  if (integrity.status !== 'passed') throw Error(integrity.problems.join('\n'));
  const { runScenario } = require('../engine/core/state_machine.cjs');
  const input = JSON.parse(fs.readFileSync(positionals[0], 'utf8').replace(/^\uFEFF/, ''));
  const result = runScenario(input, { strictScxml: values.strict });
  const json = JSON.stringify(result, null, 2) + '\n';
  if (values.output !== undefined) {
    fs.writeFileSync(values.output, json, { flag: 'wx' });
  } else {
    process.stdout.write(json);
  }
  if (values['ieee-report'] !== undefined) {
    // 按 IEEE Std 2030.7/2030.8/2030.9/1547.4 的口径整理同一次回放的结果，另存一个文件。用户数取自 config.loads[].customers。
    const { buildIeeeReport } = require('../engine/core/ieee_report.cjs');
    const customers = Object.fromEntries((input.config?.loads ?? []).filter(g => g.customers !== undefined).map(g => [g.id, g.customers]));
    const report = buildIeeeReport(result, { customers, sustainedMin: input.config?.reliability?.sustainedMin });
    fs.writeFileSync(values['ieee-report'], JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  }
  if (result.status !== 'completed') process.exitCode = 2;
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
