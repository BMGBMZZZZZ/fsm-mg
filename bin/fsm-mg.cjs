#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { parseArgs } = require('node:util');
const { verifyModelIntegrity } = require('../engine/core/model_integrity.cjs');

const usage = 'node bin/fsm-mg.cjs <input.json> [--strict] [--output <file>]';

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      strict: { type: 'boolean' },
      output: { type: 'string' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (positionals.length !== 1 || values.output === '') throw Error(usage);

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
  if (result.status !== 'completed') process.exitCode = 2;
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
