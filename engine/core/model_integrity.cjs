'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const modelDir = path.resolve(__dirname, '../model');
const EXPECTED = {
  'TR4_V1_14.scxml': '1557c79047b1afe27698ef2da689abda3190f9f9417ebce9e89a6f8ec41274ac',
  'transition_rules.json': '36f090c487644b0c59b292d1469e4fd69eff803f349592d80211be63b95574ed',
  'TR4_V1_14.scxml.json': 'e10cbc9a4c779bf782c50079f28dcd174b6c12a2799664a20a4439dfa56a42f6',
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
  const astPath = path.join(modelDir, 'TR4_V1_14.scxml.json');
  if (!fs.existsSync(astPath)) {
    problems.push('缺少预编译状态机 AST: TR4_V1_14.scxml.json');
    checked.push({ file: 'TR4_V1_14.scxml.json', matched: false });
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
