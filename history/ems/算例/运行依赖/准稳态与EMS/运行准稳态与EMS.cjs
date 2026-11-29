'use strict';

const fs = require('node:fs');
const { runScenario } = require('../运行单岛状态机.cjs');
const { runAnnual } = require('../年度电力电量平衡/年度推演.cjs');
const { reviewProtection } = require('./定值区管理.cjs');

const hasEvidenceRef = row => typeof row.evidenceRef === 'string' && row.evidenceRef.trim();

function fieldScenario(scenario) {
  if (scenario.network && !hasEvidenceRef(scenario)) throw Error('现场初始网络断面缺少 evidenceRef');
  const config = { ...scenario.config, autoShedPermitted: false };
  delete config.startUnit;
  const events = scenario.events.map(frame => {
    const { actions, facts, reference, service, bsFeedback, transferEvidence, snapshots, recovery, powerFlowResult } = frame;
    const hasFeedback = actions?.length || facts || reference || service?.length ||
      bsFeedback || transferEvidence || snapshots?.length || recovery || powerFlowResult || frame.network !== undefined;
    if (hasFeedback && !hasEvidenceRef(frame)) {
      throw Error('现场事件缺少原始记录关联 evidenceRef：' + frame.id);
    }
    if (facts?.gridLost === true && transferEvidence && typeof facts.fastTransfer !== 'boolean') {
      // 现场重放缺少实际接管或未获供电的反馈时，按宿主的未决路径停止。
      const verifiedFrame = { ...frame };
      delete verifiedFrame.transferEvidence;
      return verifiedFrame;
    }
    return frame;
  });
  return { ...scenario, config, events };
}

function fieldEvidence(scenario) {
  return {
    initialRef: scenario.evidenceRef ?? null,
    events: scenario.events.filter(hasEvidenceRef).map(({ id, timeMin, evidenceRef }) => ({ id, timeMin, evidenceRef }))
  };
}

function runQsts(request) {
  const { evidenceMode, scenario, annual, protection } = request;
  if (!['simulation', 'field_replay'].includes(evidenceMode)) {
    throw Error('evidenceMode 须为 simulation 或 field_replay');
  }
  if (Boolean(scenario) === Boolean(annual)) throw Error('请提供一个 scenario 或 annual');
  const field = evidenceMode === 'field_replay';
  if (annual) {
    if (protection !== undefined) throw Error('装置切区核对请提交带断面和回执的 scenario');
    if (field && annual.dispatch !== 'replay') throw Error('现场年度输入须采用 replay');
    const input = field ? { ...annual, scenario: fieldScenario(annual.scenario) } : annual;
    const result = runAnnual(input);
    return { scale: 'QSTS', evidenceMode, status: result.summary.stop ? 'unresolved' : 'completed', annual: result,
      ...(field ? { fieldEvidence: fieldEvidence(input.scenario) } : {}) };
  }
  const input = field ? fieldScenario(scenario) : scenario;
  const result = runScenario(input);
  return {
    scale: 'QSTS', evidenceMode, status: result.status, scenario: result,
    ...(field ? { fieldEvidence: fieldEvidence(input) } : {}),
    protection: protection === undefined ? null : reviewProtection(result, protection)
  };
}

module.exports = { runQsts };

if (require.main === module) {
  try {
    const [, , input, output, ...extra] = process.argv;
    if (!input || extra.length) throw Error('用法：node 运行准稳态与EMS.cjs 输入.json [新结果.json]');
    const result = runQsts(JSON.parse(fs.readFileSync(input, 'utf8').replace(/^\uFEFF/, '')));
    const json = JSON.stringify(result, null, 2) + '\n';
    if (output) {
      fs.writeFileSync(output, json, { flag: 'wx' });
      console.log(result.status, output);
    } else {
      process.stdout.write(json);
    }
    if (result.status !== 'completed') process.exitCode = 2;
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
