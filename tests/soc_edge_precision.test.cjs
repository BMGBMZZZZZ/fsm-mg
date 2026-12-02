'use strict';

// 全年回放（时间轴数十万分钟）时，SOC 下穿 soc.start 的解析时刻因浮点舍入略高于阈值，
// 修复前启动令被推迟到下一个边界（本例推迟 11.4 min，到 SOC_shed 才启机）。

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { runScenario } = require('../engine/core/state_machine.cjs');

function lateLoss(lossMin) {
  const base = JSON.parse(readFileSync(path.join(__dirname, '..', 'examples', 'ems-day.json'), 'utf8'));
  const demandMW = { LOAD_CRIT: 0.8484, LOAD_FLEX: 0.4259 }, pv = { PV1: 0.026234999999999998 };
  const config = structuredClone(base.config);
  config.storage[0].energyMWh = 0.999999999;
  config.sources.find(s => s.id === 'PV1').online = true;
  return {
    islandId: base.islandId, stepMin: 60, endMin: lossMin + 60, init: base.init, config, demandMW,
    renewableAvailableMW: pv,
    supply: { balanceBy: 'grid', renewableMW: pv, storageMW: { ESS1: 0 }, unitMW: {} },
    events: [{
      id: 'LOSS', timeMin: lossMin, facts: { gridLost: true }, reference: { kind: 'ess', id: 'ESS1' },
      actions: [{ rule: 'X01', id: 'PCC', token: 'PCC-OPEN', reason: 'GRID_LOSS', closed: false, actual: true }],
      supply: { balanceBy: 'ESS1', renewableMW: pv, unitMW: {} },
      transferEvidence: {
        timeMin: lossMin, source: 'synthetic', validFromMin: lossMin, validUntilMin: lossMin, demandMW,
        acAuxMW: 0, lossMW: 0,
        sources: [{ id: 'ESS1', preMW: 0, minMW: -0.45, maxMW: 1.5 }, { id: 'PV1', preMW: pv.PV1, minMW: 0, maxMW: pv.PV1 }],
        checks: { pathApproved: true, localReference: true, qCurrent: true, response: true, bridge: true, steady: true, takeover: true },
      },
    }],
  };
}

for (const lossMin of [60, 291900, 524700]) {
  test(`SOC_start crossing requests the generator at the analytic time (grid loss at ${lossMin} min)`, () => {
    const result = runScenario(lateLoss(lossMin));
    const u01 = result.transitions.filter(row => row.rule === 'U01');
    assert.equal(u01.length, 1);
    assert.equal(u01[0].status, 'committed');
    // (0.999999999 − 0.5) MWh ÷ (1.248065 MW ÷ 0.95) = 22.835 min
    const expected = lossMin + 60 * (0.999999999 - 0.5) / ((0.8484 + 0.4259 - 0.026234999999999998) / 0.95);
    assert.ok(Math.abs(u01[0].timeMin - expected) < 1e-6, `U01 at ${u01[0].timeMin}, expected ${expected}`);
    assert.ok(!result.findings.some(row => row.code === 'UNIT_WRONG_PHASE'));
  });
}
