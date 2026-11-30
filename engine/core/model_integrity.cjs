'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const modelDir = path.resolve(__dirname, '../model');
const EXPECTED = {
  'TR4_V1_5.scxml': 'ea84c7cf9f1d226e9195b6ca6cdd6eea79c8f4b9594eaf26abbaa66a50aba757',
  'transition_rules.json': 'bd81863e6fa33a84736aca7a7e54a551a3f8b1a52294f7ef50e6884cb172d821',
  'TR4_V1_5.scxml.json': 'b8b383889776fe551e46c10fc23d5a60e7dca49ad02be4ae9cec85a7a3b91e77',
};

let verifiedOnce;

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function verifyModelIntegrity() {
  if (verifiedOnce) return verifiedOnce;
  const problems = [];
  const nodeMajor = Number(process.version.slice(1).split('.')[0]);
  if (nodeMajor < 22) problems.push('需要 Node.js 22 或更新版本。');
  const checked = [];
  for (const [name, expectedSha] of Object.entries(EXPECTED)) {
    const filePath = path.join(modelDir, name);
    try {
      const actual = sha256File(filePath);
      const matched = actual === expectedSha;
      if (!matched) problems.push(`模型校验失败：${name}`);
      checked.push({ file: name, matched, sha256: actual });
    } catch (error) {
      problems.push(`无法读取模型文件 ${name}: ${error.message}`);
      checked.push({ file: name, matched: false, error: error.message });
    }
  }
  const astPath = path.join(modelDir, 'TR4_V1_5.scxml.json');
  if (!fs.existsSync(astPath)) {
    problems.push('缺少预编译状态机 AST: TR4_V1_5.scxml.json');
    checked.push({ file: 'TR4_V1_5.scxml.json', matched: false });
  }
  verifiedOnce = {
    status: problems.length ? 'failed' : 'passed',
    checkedFiles: checked.length,
    matchedFiles: checked.filter(item => item.matched).length,
    problems,
    files: checked,
  };
  return verifiedOnce;
}

module.exports = { verifyModelIntegrity, sha256File, modelDir };
