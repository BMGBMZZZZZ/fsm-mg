'use strict';

const fs = require('node:fs');
const bridge = require('../场景_失网柴发桥接.json');

// 每天前 12 小时 0.8 MW、后 12 小时 1.2 MW，每日需求恰为 24 MWh。
// 最后 15 分钟复用原桥接场景的全部动作与反馈；此前由公网供电，储能保持初值。
function makeBaseline(resolutionMin = 60) {
  if (![15, 60].includes(resolutionMin)) throw Error('分辨率须为 60 或 15 分钟');
  const endMin = 8760 * 60;
  const scenario = structuredClone(bridge);
  const offset = endMin - scenario.endMin;
  for (const event of scenario.events) event.timeMin += offset;
  scenario.title = '合成基准年：分时负荷与年末失网桥接';
  scenario.description = '2025 非闰年；第 0 分钟为 1 月 1 日 00:00。年末桥接使用 TR4 合成事件和反馈。';
  scenario.stepMin = resolutionMin;
  scenario.endMin = endMin;
  const rows = [];
  for (let timeMin = 0; timeMin < endMin; timeMin += resolutionMin) {
    const demandMW = {'矿山负荷': Math.floor(timeMin / 60) % 24 < 12 ? 0.8 : 1.2};
    rows.push({timeMin, demandMW, pvAvailableMW: 0});
  }
  scenario.demandMW = {...rows[0].demandMW};
  return {year: 2025, source: '合成假设', resolutionMin, dispatch: 'replay', scenario, rows};
}

// 日间光伏覆盖 0.8 MW 负荷，剩余 0.2 MW 先充电；电池满后按零反送限制弃光。
// 夜间 1.2 MW 负荷超过购电上限 0.04 MW，储能每天承担 12 × 0.04 MWh。
function makeDispatchYear(resolutionMin = 60) {
  const input = makeBaseline(resolutionMin);
  input.dispatch = 'auto';
  input.policy = {importLimitMW:1.16, exportLimitMW:0, reserveSOC:{ESS1:0.20}};
  input.scenario.title = '合成调度年：白天充电弃光、夜间储能削峰';
  input.scenario.description = '2025 非闰年；并网点限购 1.16 MW、零上网，逐日重复光伏与负荷曲线。';
  input.scenario.events = [];
  input.scenario.config.sources.push({id:'PV1',kind:'pv',online:true});
  input.scenario.config.storage[0].chargeMaxMW = 0.5;
  for (const row of input.rows) {
    row.pvAvailableMW = Math.floor(row.timeMin / 60) % 24 < 12 ? 1 : 0;
  }
  return input;
}

module.exports = {makeBaseline, makeDispatchYear};

if (require.main === module) {
  try {
    const [file, step = '60', mode = 'replay'] = process.argv.slice(2);
    if (!file || process.argv.length > 5 || !['replay','auto'].includes(mode)) {
      throw Error('用法：node 合成算例.cjs 新输入.json [60|15] [replay|auto]');
    }
    const input = mode === 'auto' ? makeDispatchYear(Number(step)) : makeBaseline(Number(step));
    fs.writeFileSync(file, JSON.stringify(input) + '\n', {flag:'wx'});
    console.log(input.year + ' 年 · ' + input.rows.length + ' 个时段 · ' + file);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
