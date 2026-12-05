'use strict';

// 自治闭环推演：验算案例、典型工况的转换时序、长时间尺度核账与自洽核验、确定性与输入校验。
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runAutonomous } = require('../');
const { Audit } = require('../engine/autonomy/audit.cjs');
const { runScenario } = require('../engine/core/state_machine.cjs');

const root = path.join(__dirname, '..');
const load = name => JSON.parse(readFileSync(path.join(root, 'examples', name + '.json'), 'utf8'));
const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b}`);
const committed = (r, rule) => r.engine.transitions.filter(t => t.rule === rule && t.status === 'committed');

test('验算案例：SOC 预测提前启机，时刻与电量可手算', () => {
  const r = runAutonomous(load('auto-verify-2h'), {intervals:true});
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  // t_shed = 60·(1.2−0.5)·0.95/1.0 = 39.9 min；提前量 = 启动 2 + 暖机 3 + 同期 1 + 主步 15 = 21 min。
  close(committed(r, 'U01')[0].timeMin, 18.9, 1e-9);
  close(committed(r, 'U02')[0].timeMin, 20.9, 1e-9);
  close(committed(r, 'U03')[0].timeMin, 23.9, 1e-9);
  close(committed(r, 'U04')[0].timeMin, 24.9, 1e-9);
  assert.equal(committed(r, 'F01').length, 1);
  // 储能放电 24.9/60 MWh，能量 1.2 − 0.415/0.95；柴发跟踪 1.0 MW 至 120 min。
  close(r.kpi.storage.dischargeMWh, 0.415);
  close(r.engine.energyMWh.ESS1, 1.2 - 0.415 / 0.95);
  close(r.kpi.diesel.energyMWh, 1.585);
  assert.equal(r.kpi.energy.ensMWh, 0);
  // 储能交流出力在柴发并机后为零。
  assert.ok(r.intervals.filter(i => i.startMin >= 24.9 - 1e-9).every(i => i.storage[0].acMW === 0 && i.dieselMW === 1));
});

test('并离网冬季工况：失网接管、调度许可、M03 失电、黑启动与再并网的时序', () => {
  const r = runAutonomous(load('auto-grid-tied-stress'));
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  const seq = r.engine.transitions.filter(t => /^M\d\d$/.test(t.rule)).map(t => [t.rule, t.timeMin]);
  // 2880 min 公网恢复 → T_stab 5 min → 申请许可 → 延时 10 min 下达后合闸。
  assert.deepEqual(seq.map(([rule]) => rule), ['M01','M04','M03','M07','M08','M04']);
  assert.equal(seq[0][1], 1080);
  close(seq[1][1], 2880 + 5 + 10);
  assert.equal(seq[2][1], 3600);
  // 储能退出（3590～3700）期间不是合格黑启动源，修复后才进入 B。
  close(seq[3][1], 3700);
  close(seq[5][1], 3900 + 5 + 10);
  const permits = committed(r, 'M04').map(t => t.dispatchPermit);
  assert.ok(permits.every(p => p && p.rule === 'M04' && p.grantedAtMin <= p.validUntilMin));
  assert.notEqual(permits[0].id, permits[1].id);
  // 长停电期间柴发启动、并机与参考交接。
  assert.ok(committed(r, 'F03').length >= 1 && committed(r, 'F05').length >= 1);
  assert.equal(r.kpi.control.engineRejected && Object.keys(r.kpi.control.engineRejected).length, 0);
  assert.equal(r.final.mode, 'G');
});

test('纯离网月度工况：受控停机、注入黑启动失败后重试、每次失电均恢复', () => {
  const r = runAutonomous(load('auto-off-grid-month'));
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  const m = r.engine.transitions.filter(t => /^M\d\d$/.test(t.rule));
  assert.ok(committed(r, 'M11').length >= 1);
  const failures = committed(r, 'M09');
  assert.ok(failures.length >= 1);
  for (const f of failures) {
    const retry = m.find(t => t.rule === 'M07' && t.timeMin > f.timeMin);
    assert.ok(retry && retry.timeMin - f.timeMin >= 10 - 1e-9, 'M09 后须间隔 10 min 再试');
  }
  // 每次进入 D 都以 M08 回到 I。
  assert.equal(committed(r, 'M08').length, committed(r, 'M11').length + committed(r, 'M05').length);
  assert.equal(r.final.mode, 'I');
  // D 态必保负荷必然缺供；黑启动后储能在 SOC_bs 附近时必保负荷要等新能源能带时才复电，故孤网段也可有缺供。
  assert.ok(r.kpi.reliability.criticalLolh >= r.kpi.modes.hours.D - 1e-6);
});

test('全年 8760 h：闭环完成，自洽核验通过，月度与全时段电量对账', () => {
  const r = runAutonomous(load('auto-grid-tied-year'), {hourly:false});
  assert.equal(r.status, 'completed');
  assert.equal(r.throughMin, 525600);
  assert.equal(r.audit.status, 'passed');
  assert.equal(r.balance.monthly.length, 12);
  assert.equal(r.balance.hourly, null);
  for (const key of ['demandMWh','servedMWh','ensMWh','gridImportMWh','dieselMWh','renewableUsedMWh','storageChargeMWh']) {
    const sum = r.balance.monthly.reduce((a, m) => a + m[key], 0);
    close(sum, r.balance.total[key], 1e-4);
  }
  close(r.kpi.horizonHours, 8760);
  assert.equal(r.kpi.energy.criticalENSMWh, 0);
  assert.equal(r.kpi.reliability.blackouts, 0);
  assert.deepEqual(r.kpi.modes.transitions, {M01:2, M02:1, M04:3});
  const closure = r.audit.checks.find(c => c.id === 'B03');
  assert.ok(closure.maxError < 1e-6);
});

test('确定性：同一输入两次推演及严格执行器的结果摘要一致', () => {
  const spec = load('auto-grid-tied-stress');
  const a = runAutonomous(spec), b = runAutonomous(spec), c = runAutonomous(spec, {strictScxml:true});
  assert.equal(a.digest, b.digest);
  const strip = r => { const {runtimeMs, digest, engine:{control, ...e}, ...x} = r; return JSON.stringify({x, e}); };
  assert.equal(strip(a), strip(c));
});

test('精简留档只去掉重复实况，核账结果与完整留档相同', () => {
  const spec = load('auto-off-grid-month');
  const full = runAutonomous(spec, {history:'full'}), compact = runAutonomous(spec);
  assert.ok(compact.engine.snapshotCount < full.engine.snapshotCount);
  assert.equal(compact.engine.modeIndex.status, 'skipped');
  assert.deepEqual(compact.kpi, full.kpi);
  assert.deepEqual(compact.balance.total, full.balance.total);
});

test('自洽核验能查出被篡改的区间', () => {
  const spec = load('auto-verify-2h');
  const r = runAutonomous(spec, {intervals:true});
  const scenario = structuredClone(spec.scenario);
  const audit = new Audit(scenario);
  r.intervals.forEach((row, k) => {
    const copy = structuredClone(row);
    if (k === 3) copy.energyEndMWh.ESS1 += 0.01;
    if (k === 5) copy.loads[0].servedMW += 0.2;
    audit.interval(copy);
  });
  const out = audit.finish({...r.engine, intervals:r.intervals});
  assert.equal(out.status, 'failed');
  const failed = out.checks.filter(c => c.failures).map(c => c.id);
  assert.ok(failed.includes('A07') && failed.includes('A03') && failed.includes('A06'));
});

test('同刻作者事件与设备事实冲突时停算，不静默覆盖', () => {
  const spec = load('auto-grid-tied-stress');
  spec.scenario.events = [{id:'host-1080', timeMin:1080, facts:{gridLost:false}}];
  const r = runAutonomous(spec);
  assert.equal(r.status, 'unresolved');
  assert.equal(r.stop.code, 'CONTROL_FRAME_CONFLICT');
  assert.equal(r.stop.timeMin, 1080);
  assert.equal(r.throughMin, 1080);
});

test('孤网参考储能故障退出时由在线柴发同帧接管（F03），修复后交还（F05）', () => {
  const spec = load('auto-verify-2h');
  spec.events = {outages:[{id:'ESS-OUT', element:'ESS1', startMin:30, endMin:60}]};
  const r = runAutonomous(spec);
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  assert.equal(committed(r, 'F03')[0].timeMin, 30);
  assert.ok(committed(r, 'F05')[0].timeMin > 60);
  assert.equal(r.kpi.energy.ensMWh, 0);
});

test('输入校验：曲线缺组、作者事件改写曲线、机组缺厂家时长', () => {
  const a = load('auto-verify-2h');
  delete a.profiles.demandMW.FLEX;
  assert.throws(() => runAutonomous(a), {code:'PROFILE_INVALID'});
  const b = load('auto-verify-2h');
  b.scenario.events = [{id:'x', timeMin:10, demandMW:{CRIT:1}}];
  assert.throws(() => runAutonomous(b), {code:'AUTONOMOUS_INPUT_INVALID'});
  const c = load('auto-verify-2h');
  delete c.scenario.config.units[0].warmMs;
  assert.throws(() => runAutonomous(c), {code:'PLANT_CONFIG_INVALID'});
});

test('未传控制器时引擎不接受控制器专用的组合', () => {
  const s = JSON.parse(readFileSync(path.join(root, 'examples', 'grid-loss-bridge.json'), 'utf8'));
  assert.throws(() => runScenario(s, {controller:{beforeFrame() {}, afterFrame() {}}, checkpointTimes:[1]}), /闭环控制不与检查点/);
  assert.throws(() => runScenario(s, {history:'brief'}), /options.history/);
});

test('CLI 识别自治闭环输入并输出逐时 CSV', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fsm-mg-auto-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const out = path.join(dir, 'r.json'), csv = path.join(dir, 'h.csv');
  const child = spawnSync(process.execPath, [path.join(root, 'bin', 'fsm-mg.cjs'), path.join(root, 'examples', 'auto-verify-2h.json'),
    '--output', out, '--hourly-csv', csv], {encoding:'utf8'});
  assert.equal(child.status, 0, child.stderr);
  const r = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(r.format, 'fsm-mg/autonomous-result@1');
  const lines = readFileSync(csv, 'utf8').trim().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^hour,demandMWh,servedMWh/);
});

// ---------- 闭环稳健性回归（随机压力测试 tools/fuzz_autonomy.cjs 发现的问题） ----------

const offGridBase = () => {
  const s = load('auto-verify-2h');
  s.scenario.config.storage[0] = {...s.scenario.config.storage[0], baseMWh:4, energyMWh:2, minMWh:0.2, maxMWh:3.8, dischargeMaxMW:0.9};
  s.scenario.config.blackstart.budgetMWh = 0.3;
  return s;
};
const decisions = (r, code) => r.ems.decisions.filter(d => d.code === code);

test('黑启动末步只带储能带得动的必保负荷；其余负荷由启机后复载（RESTORE_CAPACITY）', () => {
  const s = offGridBase();
  s.scenario.endMin = 240;
  s.profiles.demandMW = {CRIT:1.2, FLEX:0};
  s.scenario.config.loads = [{id:'CRIT', stage:0, served:true}, {id:'FLEX', stage:1, served:true}];
  s.plant.units.DG1.ratedMW = 2;
  const r = runAutonomous(s);
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  // 初始必保负荷 1.2 MW 超过储能 0.9 MW，t=0 即失电；黑启动后空母线 M08，随后为复载启机。
  assert.deepEqual(r.kpi.modes.transitions, {M05:1, M07:1, M08:1});
  assert.equal(decisions(r, 'UNIT_START')[0].reason, 'RESTORE_CAPACITY');
  assert.ok(committed(r, 'L02').some(t => t.action.ids.includes('CRIT')));
  assert.equal(r.final.mode, 'I');
});

test('柴发最小负载率是运行约束：负荷低于最小出力时低载运行并计入低载小时，不停算', () => {
  const s = load('auto-verify-2h');
  s.profiles.demandMW = {CRIT:0.2, FLEX:0.1};
  s.scenario.config.storage[0].energyMWh = 0.7;
  s.events = {outages:[{id:'ESS-OUT', element:'ESS1', startMin:30, endMin:60}]};
  const r = runAutonomous(s);
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  // IG 态 30～60 min 参考柴发带 0.3 MW×(1+网损)，低于 0.45 MW 运行最小出力。
  close(r.kpi.diesel.lowLoadHours.DG1, 0.5, 1e-9);
  assert.equal(r.kpi.energy.ensMWh, 0);
});

test('同一次推演中多次黑启动：每次过程独立给出步骤反馈', () => {
  const s = offGridBase();
  s.scenario.endMin = 180;
  s.scenario.config.units = []; s.plant.units = {}; s.ems.units = {};
  s.profiles.demandMW = {CRIT:0.3, FLEX:0.2};
  s.events = {outages:[{id:'E1', element:'ESS1', startMin:10, endMin:20}, {id:'E2', element:'ESS1', startMin:80, endMin:90}]};
  const r = runAutonomous(s);
  assert.equal(r.status, 'completed');
  assert.deepEqual(r.kpi.modes.transitions, {M05:2, M07:2, M08:2});
  assert.deepEqual(committed(r, 'M07').map(t => t.timeMin), [20, 90]);
  assert.equal(r.final.mode, 'I');
});

test('计划离网：功率不足时推迟；离网中储能降到启机阈值且无机组时提前再并网，不走受控停机', () => {
  const a = load('auto-grid-tied-stress');
  a.scenario.config.units = []; a.plant.units = {}; a.ems.units = {};
  a.events = {plannedIslands:[{id:'PI', startMin:600, endMin:900}]};
  a.scenario.config.storage[0].dischargeMaxMW = 0.5;
  const ra = runAutonomous(a);
  assert.equal(ra.status, 'completed');
  assert.equal(committed(ra, 'M02').length, 0);
  assert.ok(decisions(ra, 'PLANNED_ISLAND_DEFERRED').every(d => d.reason === 'POWER'));

  const b = load('auto-grid-tied-stress');
  b.scenario.config.units = []; b.plant.units = {}; b.ems.units = {};
  b.events = {plannedIslands:[{id:'PI', startMin:600, endMin:3000}]};
  const rb = runAutonomous(b);
  assert.equal(rb.status, 'completed');
  assert.deepEqual(rb.kpi.modes.transitions, {M02:1, M04:1});
  assert.ok(decisions(rb, 'PLANNED_ISLAND_ABORTED').length >= 1);
  assert.equal(rb.kpi.energy.ensMWh, 0);
});

// ---------- V1.9 柴发黑启动 ----------

const gensetBs = failures => {
  const s = offGridBase();
  s.scenario.endMin = 240;
  s.profiles.demandMW = {CRIT:0.3, FLEX:0.2};
  s.scenario.config.blackstart = {sourceKind:'genset', unitId:'DG1', retry:{minIntervalMin:10, maxAttempts:3},
    steps:[{id:'DG-VOLT', dynamic_required:true, hold_s:30, timeout_s:900},
           {id:'PICKUP', dynamic_required:true, hold_s:60, timeout_s:180}]};
  // 储能 10～200 min 退出：储能黑启动不可用，只能靠柴发。
  s.events = {outages:[{id:'E1', element:'ESS1', startMin:10, endMin:200}]};
  if (failures) s.plant.units.DG1.startFailures = failures;
  return s;
};

test('柴发黑启动：储能退出时由 DG1 起机同步后作孤网参考（M08，F=IG），储能恢复后交还', () => {
  const r = runAutonomous(gensetBs());
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  assert.deepEqual(r.kpi.modes.transitions, {M05:1, M07:1, M08:1});
  const m07 = committed(r, 'M07')[0], m08 = committed(r, 'M08')[0];
  // B 态内完成 U01→U04；U04 早于 M08。
  for (const rule of ['U01', 'U02', 'U03', 'U04']) {
    const u = committed(r, rule).find(t => t.timeMin >= m07.timeMin && t.timeMin <= m08.timeMin);
    assert.ok(u, rule + ' 须在 M07～M08 之间');
  }
  assert.ok(committed(r, 'F05').some(t => t.timeMin >= 200 - 1e-9));
  assert.equal(r.final.mode, 'I');
});

test('柴发黑启动：起机失败（U08）记 M09，按重试间隔再试并成功', () => {
  const r = runAutonomous(gensetBs([1]));
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  assert.deepEqual(r.kpi.modes.transitions, {M05:1, M07:2, M08:1, M09:1});
  const [f] = committed(r, 'M09'), retry = committed(r, 'M07')[1];
  assert.ok(retry.timeMin - f.timeMin >= 10 - 1e-9);
  assert.equal(r.final.mode, 'I');
});

test('柴发黑启动：重试次数用尽后停在 D，不循环；不可用只记一条', () => {
  const r = runAutonomous(gensetBs([1, 2, 3, 4, 5]));
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  assert.deepEqual(r.kpi.modes.transitions, {M05:1, M07:3, M09:3});
  assert.equal(r.final.mode, 'D');
  assert.ok(decisions(r, 'BLACKSTART_UNIT_UNAVAILABLE').length <= 3);
});

test('柴发黑启动机组的计划检修在失电恢复期间（D/B）顺延，不打断黑启动', () => {
  const s = gensetBs();
  s.events.outages.push({id:'MNT', element:'DG1', startMin:12, endMin:40, planned:true});
  const r = runAutonomous(s);
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  assert.deepEqual(r.kpi.control.engineRejected, {});
  assert.deepEqual(r.kpi.modes.transitions, {M05:1, M07:1, M08:1});
  assert.equal(decisions(r, 'PLANNED_OUTAGE_DEFERRED')[0].reason, 'BLACKSTART_SOURCE');
});

test('柴发黑启动示例（离网月度变体）闭环完成且核验通过', () => {
  const r = runAutonomous(load('auto-off-grid-genset-bs'), {hourly:false});
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  assert.equal(committed(r, 'M08').length, committed(r, 'M11').length + committed(r, 'M05').length);
});

// ---------- V1.9 计划停运与强迫停运区分；严格下网限值 ----------

const islandEssOutage = planned => {
  const s = offGridBase();
  s.scenario.config.storage[0].energyMWh = 3.2;
  s.scenario.endMin = 240;
  s.profiles.demandMW = {CRIT:0.3, FLEX:0.2};
  s.events = {outages:[{id:'MNT', element:'ESS1', startMin:90, endMin:150, planned}]};
  return s;
};

test('计划停运（孤网参考储能检修）：提前起柴发，到时 F03 同帧接管不失电；同一窗口按强迫停运则 M05 失电', () => {
  const p = runAutonomous(islandEssOutage(true));
  assert.equal(p.status, 'completed');
  assert.equal(p.audit.status, 'passed');
  assert.deepEqual(p.kpi.modes.transitions, {});
  assert.equal(decisions(p, 'UNIT_START')[0].reason, 'PLANNED_OUTAGE_PREP');
  assert.ok(decisions(p, 'UNIT_START')[0].timeMin >= 90 - 60 - 1e-9, '准备不早于提前量');
  assert.equal(decisions(p, 'PLANNED_OUTAGE_START')[0].timeMin, 90);
  assert.ok(committed(p, 'F03').some(t => t.timeMin === 90));
  assert.equal(p.kpi.energy.ensMWh, 0);
  const f = runAutonomous(islandEssOutage(false));
  assert.equal(f.audit.status, 'passed');
  assert.equal(committed(f, 'M05')[0].timeMin, 90);
  assert.ok(f.kpi.energy.ensMWh > 0);
});

test('计划停运（在用柴发检修）：无替代电源时顺延，到期后受控执行（先切负荷再卸载停机），不跳闸', () => {
  const s = load('auto-verify-2h');
  s.scenario.config.storage[0] = {...s.scenario.config.storage[0], baseMWh:4, energyMWh:3.2, minMWh:0.2, maxMWh:3.8, dischargeMaxMW:0.9};
  s.scenario.endMin = 300;
  s.profiles.demandMW = {CRIT:0.6, FLEX:0.6};
  s.scenario.config.units[0] = {...s.scenario.config.units[0], phase:'ONLINE', onSinceMs:-3600000};
  s.events = {outages:[{id:'MNT', element:'DG1', startMin:90, endMin:150, planned:true, maxDeferMin:60}]};
  const r = runAutonomous(s);
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  assert.equal(decisions(r, 'PLANNED_OUTAGE_DEFERRED')[0].reason, 'UNIT_RUNNING');
  assert.equal(decisions(r, 'PLANNED_OUTAGE_DEFERRED').length, 1, '同一原因只记一次');
  assert.equal(decisions(r, 'PLANNED_OUTAGE_CONTROLLED')[0].timeMin, 150);
  assert.equal(decisions(r, 'PLANNED_OUTAGE_FORCED').length, 0);
  assert.equal(committed(r, 'U10').length, 0, '受控执行不跳闸');
  // 150 先切二级负荷再 U05，卸载、冷却到 OFF 后于下一次再判（160）开始停运，检修时长 60 min 不变。
  assert.deepEqual(committed(r, 'L01').map(t => t.timeMin), [150]);
  assert.deepEqual(committed(r, 'U05').map(t => t.timeMin), [150]);
  assert.deepEqual(r.engine.transitions.filter(t => ['X01','X04'].includes(t.rule) && t.status === 'committed').map(t => [t.rule, t.timeMin]),
    [['X01', 160], ['X04', 220]]);
});

test('计划停运（孤网参考储能，无机组）：到期后切除全部可切负荷再停运，必保负荷失电记为接受', () => {
  const s = islandEssOutage(true);
  s.scenario.config.units = []; s.plant.units = {}; s.ems.units = {};
  s.events.outages[0].maxDeferMin = 30;
  const r = runAutonomous(s);
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  assert.equal(decisions(r, 'PLANNED_OUTAGE_DEFERRED')[0].reason, 'NO_ALTERNATE_REFERENCE');
  assert.equal(decisions(r, 'PLANNED_OUTAGE_CONTROLLED')[0].timeMin, 120);
  assert.ok(committed(r, 'L01').some(t => t.action.ids.includes('FLEX') && t.timeMin === 120));
  assert.equal(decisions(r, 'PLANNED_OUTAGE_ACCEPTED').length, 1);
  // 停运时只剩必保负荷，M05 失电。
  const m05 = committed(r, 'M05')[0];
  assert.ok(m05 && m05.timeMin >= 120);
  assert.deepEqual(r.kpi.control.engineRejected, {});
});

test('并网态下网超限可动用离网备用（reserveSoc），只保留黑启动预留 SOC_bs', () => {
  const s = load('auto-grid-tied-stress');
  s.ems = {...s.ems, importLimitMW:0.5};
  const r = runAutonomous(s, {hourly:false, intervals:true});
  const base = s.scenario.config.storage[0].baseMWh, E0 = s.scenario.config.storage[0].energyMWh;
  assert.ok(E0 / base < s.scenario.config.soc.isl, '初始 SOC 已低于离网备用');
  // 初始即在 SOC_isl 以下仍放电保下网限值，直到黑启动预留下限。
  assert.ok(r.intervals[0].mode === 'G' && r.intervals[0].storage[0].acMW > 0);
  close(r.intervals[0].gridMW, 0.5, 1e-6);
  const firstOver = r.intervals.find(x => x.mode === 'G' && x.gridMW > 0.5 + 1e-3);
  close(firstOver.storage[0].dischargeFloorMWh, s.scenario.config.soc.bs * base, 1e-9);
});

test('公网计划停电：提前切可切负荷后计划离网（M02），不经失网转换', () => {
  const s = load('auto-grid-tied-stress');
  s.events.gridOutages = s.events.gridOutages.filter(g => g.id === 'LONG').map(g => ({...g, planned:true}));
  const r = runAutonomous(s, {hourly:false});
  assert.equal(r.status, 'completed');
  assert.equal(r.audit.status, 'passed');
  assert.equal(committed(r, 'M02').length, 1);
  assert.equal(committed(r, 'M01').length, 0);
  assert.ok(committed(r, 'M02')[0].timeMin < 1080);
  assert.ok(decisions(r, 'PLANNED_ISLAND_SHED').length >= 1);
  assert.equal(decisions(r, 'PLANNED_ISLAND_ABORTED').length, 0, '公网停电期间不提前结束离网');
});

test('严格下网限值：超限时可切负荷全部切除，仅不可切负荷可越限；放宽后不切', () => {
  const stage = s => new Map(s.scenario.config.loads.map(g => [g.id, g.stage]));
  for (const respect of [true, false]) {
    const s = load('auto-grid-tied-stress');
    s.ems = {...s.ems, importLimitMW:0.5, respectImportLimit:respect};
    const r = runAutonomous(s, {hourly:false, intervals:true});
    assert.equal(r.status, 'completed');
    assert.equal(r.audit.status, 'passed');
    const st = stage(s);
    const over = r.intervals.filter(x => x.mode === 'G' && x.gridMW > 0.5 + 1e-3);
    assert.ok(over.length > 0);
    const sheddableServed = over.filter(x => x.loads.some(g => typeof st.get(g.id) === 'number' && st.get(g.id) > 0 && g.servedMW > 1e-6));
    if (respect) assert.equal(sheddableServed.length, 0);
    else assert.ok(sheddableServed.length > 0);
  }
});

test('随机工况冒烟：闭环完成、核验通过、无守卫拒绝与恢复后立即失电', () => {
  const { generate, classify } = require('../tools/fuzz_autonomy.cjs');
  for (let seed = 1; seed <= 12; seed++) {
    const res = classify(generate(seed, {days:3}));
    assert.equal(res.kind, 'ok', `seed ${seed}: ${res.key} ${String(JSON.stringify(res.detail)).slice(0, 300)}`);
  }
});
