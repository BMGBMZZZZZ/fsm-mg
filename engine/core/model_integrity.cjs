'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const modelDir = path.resolve(__dirname, '../model');
const EXPECTED = {
  'TR4_V1_10.scxml': '1c174e471c8da190da692047bbbfa6b6d0d98a506ac62a8271a4e0b678865f72',
  'transition_rules.json': '1f626bd3b007393d854590af7830e37e53e1fc3abf80f9c94dc00464d7811c3c',
  'TR4_V1_10.scxml.json': 'd989b56357b63efae157a7e870de6e8e07a41eea528ed40c77abbca6fdcb8e27',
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
  const astPath = path.join(modelDir, 'TR4_V1_10.scxml.json');
  if (!fs.existsSync(astPath)) {
    problems.push('缺少预编译状态机 AST: TR4_V1_10.scxml.json');
    checked.push({ file: 'TR4_V1_10.scxml.json', matched: false });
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
