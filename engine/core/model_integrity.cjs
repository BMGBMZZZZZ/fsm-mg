'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const modelDir = path.resolve(__dirname, '../model');
const EXPECTED = {
  'TR4_V1_4.scxml': 'b03429d2219b96d1ad78b045dddd900c069d70eac313f8ea8176c78bf3b7a6c4',
  'transition_rules.json': '8cdadc6a7b0f47ab2f2bc7556b38144e96f82122dbd12f6116dec3d324d9bb87',
  'TR4_V1_4.scxml.json': '1fd90e18ea478dceb46d07476c490dc5bd4713a83dffe8456b119cf5006481a1',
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
  const astPath = path.join(modelDir, 'TR4_V1_4.scxml.json');
  if (!fs.existsSync(astPath)) {
    problems.push('缺少预编译状态机 AST: TR4_V1_4.scxml.json');
    checked.push({ file: 'TR4_V1_4.scxml.json', matched: false });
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
