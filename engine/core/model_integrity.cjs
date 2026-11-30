'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const modelDir = path.resolve(__dirname, '../model');
const EXPECTED = {
  'TR4_V1_3.scxml': 'ad81921e7f7547915d5c26879229ffaeb25b6e0cdbc824b31bd1b2a5546d189d',
  'transition_rules.json': '24ada3f2d3197b82dd2a550511fdb5818336cc9aa9f5403f785d0e40dc5b3f0c',
  'TR4_V1_3.scxml.json': 'eb4464c772ab6ca7fabea4e424d1df13bfd353bc6531b6565bb0c8d97e5e68ac',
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
  const astPath = path.join(modelDir, 'TR4_V1_3.scxml.json');
  if (!fs.existsSync(astPath)) {
    problems.push('缺少预编译状态机 AST: TR4_V1_3.scxml.json');
    checked.push({ file: 'TR4_V1_3.scxml.json', matched: false });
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
