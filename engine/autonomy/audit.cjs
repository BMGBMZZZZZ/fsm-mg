// 自洽核验：逐区间流式核对物理守恒与状态一致性，推演结束后与引擎总账、终态和转换记录对账。
// 每项给出检查数、最大误差与首批违例；任一项不通过即 status='failed'。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const rules = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'model', 'transition_rules.json'), 'utf8'));
const byId = new Map(rules.transitions.map(r => [r.id, r]));
const modeSources = {G:['G0','GG'], I:['IE','IEG','IG'], B:['BS'], D:['NONE']};

class Audit {
  constructor(scenario, {toleranceMW = 1e-6, toleranceMWh = 1e-6} = {}) {
    this.tolMW = toleranceMW;
    this.tolMWh = toleranceMWh;
    this.storage = new Map(scenario.config.storage.map(s => [s.id, s]));
    this.socIds = scenario.config.soc.ids;
    this.bs = scenario.config.soc.bs;
    this.initialEnergy = Object.fromEntries(scenario.config.storage.map(s => [s.id, s.energyMWh]));
    this.checks = new Map();
    this.prevEnd = 0;
    this.sums = {gridMWh:0, dieselMWh:0, pvMWh:0, windMWh:0, hydroMWh:0, storageDischargeMWh:0, storageChargeMWh:0,
      acAuxMWh:0, dcAuxMWh:0, lossMWh:0, demandMWh:0, servedMWh:0, physicalENSMWh:0};
    this.storageFlow = Object.fromEntries([...this.storage.keys()].map(id => [id, 0]));
    this.modeHours = {G:0, I:0, B:0, D:0};
    this.intervals = 0;
  }
  check(id, description, ok, error = 0, detail = null) {
    let c = this.checks.get(id);
    if (!c) this.checks.set(id, c = {id, description, count:0, failures:0, maxError:0, examples:[]});
    c.count++;
    if (Number.isFinite(error)) c.maxError = Math.max(c.maxError, Math.abs(error));
    if (!ok) {
      c.failures++;
      if (c.examples.length < 5) c.examples.push(detail);
    }
  }
  interval(row) {
    const h = row.durationHours, at = {startMin:row.startMin, endMin:row.endMin};
    this.intervals++;
    this.check('A01', '时间轴连续：区间首尾相接、正时长', Math.abs(row.startMin - this.prevEnd) < 1e-9 && h > 0,
      row.startMin - this.prevEnd, at);
    this.prevEnd = row.endMin;
    this.check('A02', '主状态与电源组合一致（G:G0/GG，I:IE/IEG/IG，B:BS，D:NONE）',
      modeSources[row.mode]?.includes(row.sourceMode), 0, {...at, mode:row.mode, sourceMode:row.sourceMode});
    const discharge = row.storage.reduce((a, s) => a + Math.max(0, s.acMW), 0);
    const charge = row.storage.reduce((a, s) => a + Math.max(0, -s.acMW), 0);
    const served = row.loads.reduce((a, g) => a + g.servedMW, 0);
    const demand = row.loads.reduce((a, g) => a + g.demandMW, 0);
    const gen = row.gridMW + (row.dieselMW ?? 0) + (row.pvMW ?? 0) + (row.windMW ?? 0) + (row.hydroMW ?? 0) + discharge;
    const use = charge + served + (row.acAuxMW ?? 0) + (row.lossMW ?? 0);
    this.check('A03', '交流有功平衡：公网+柴发+新能源+储能放电 = 负荷+储能充电+辅电+网损', Math.abs(gen - use) <= this.tolMW,
      gen - use, {...at, residualMW:gen - use});
    this.check('A04', '非并网态无公网交换；失电态无供电与储能交流出力',
      (row.mode === 'G' || row.gridMW === 0) && (row.mode !== 'D' || (served === 0 && discharge === 0 && charge === 0 && (row.pvMW ?? 0) === 0)),
      0, {...at, mode:row.mode, gridMW:row.gridMW, servedMW:served});
    this.check('A05', '机组出力与带载状态一致（G0/IE/NONE 无柴发出力）',
      !['G0','IE','NONE'].includes(row.sourceMode) || (row.dieselMW ?? 0) === 0,
      ['G0','IE','NONE'].includes(row.sourceMode) ? row.dieselMW ?? 0 : 0, at);
    let loadOk = true;
    for (const g of row.loads) if (!(g.servedMW >= -1e-12 && g.servedMW <= g.demandMW + 1e-12)) loadOk = false;
    this.check('A06', '各负荷组 0 ≤ 实供 ≤ 需求', loadOk, 0, at);
    for (const s of row.storage) {
      const dev = this.storage.get(s.id);
      const ce = s.chargeEfficiency ?? dev.chargeEfficiency, de = s.dischargeEfficiency ?? dev.dischargeEfficiency;
      const expected = (Math.max(0, -s.acMW) * ce - Math.max(0, s.acMW) / de - (s.dcAuxMW ?? 0)) * h;
      const actual = row.energyEndMWh[s.id] - row.energyStartMWh[s.id];
      this.check('A07', '储能能量守恒：ΔE = (P充·η充 − P放/η放 − 直流辅电)·Δt', Math.abs(expected - actual) <= this.tolMWh,
        expected - actual, {...at, id:s.id, expected, actual});
      const E = row.energyEndMWh[s.id], lo = dev.auxCutoffMWh ?? dev.minMWh;
      this.check('A08', '储能能量在 [辅电截止, maxMWh] 内', E >= lo - this.tolMWh && E <= dev.maxMWh + this.tolMWh, 0, {...at, id:s.id, E});
      if (s.acMW > 0 && s.dischargeFloorMWh !== undefined) {
        this.check('A09', '交流放电不低于有效放电下限（并网与孤网态含 SOC_bs 黑启动预留）',
          E >= s.dischargeFloorMWh - this.tolMWh, Math.min(0, E - s.dischargeFloorMWh), {...at, id:s.id, E, floor:s.dischargeFloorMWh, mode:row.mode});
      }
      this.storageFlow[s.id] += expected;
    }
    for (const [id, r] of Object.entries(row.renewables ?? {})) {
      this.check('A10', '新能源实发不超过在线可用功率，离线电源为零',
        r.actualMW <= (r.online ? r.resourceMW : 0) + 1e-7, Math.max(0, r.actualMW - (r.online ? r.resourceMW : 0)), {...at, id});
    }
    const sums = this.sums;
    sums.gridMWh += row.gridMW * h; sums.dieselMWh += (row.dieselMW ?? 0) * h; sums.pvMWh += (row.pvMW ?? 0) * h;
    sums.windMWh += (row.windMW ?? 0) * h; sums.hydroMWh += (row.hydroMW ?? 0) * h;
    sums.storageDischargeMWh += discharge * h; sums.storageChargeMWh += charge * h;
    sums.acAuxMWh += (row.acAuxMW ?? 0) * h; sums.lossMWh += (row.lossMW ?? 0) * h;
    sums.dcAuxMWh += row.storage.reduce((a, s) => a + (s.dcAuxMW ?? 0), 0) * h;
    sums.demandMWh += demand * h; sums.servedMWh += served * h; sums.physicalENSMWh += (demand - served) * h;
    this.modeHours[row.mode] += h;
  }
  finish(result) {
    const tot = result.totals;
    const scale = x => Math.max(1, Math.abs(x));
    for (const key of ['gridMWh','dieselMWh','pvMWh','storageDischargeMWh','storageChargeMWh','acAuxMWh','dcAuxMWh','lossMWh',
      'demandMWh','servedMWh','physicalENSMWh']) {
      const err = (tot[key] ?? 0) - this.sums[key];
      this.check('B01', '逐区间累计与引擎总账一致', Math.abs(err) <= 1e-9 * scale(tot[key] ?? 0) + 1e-9, err, {key, ledger:tot[key], sum:this.sums[key]});
    }
    for (const [id, e0] of Object.entries(this.initialEnergy)) {
      const err = result.energyMWh[id] - (e0 + this.storageFlow[id]);
      this.check('B02', '储能期末能量 = 期初 + Σ净充入（全时段守恒）', Math.abs(err) <= this.tolMWh * Math.max(1, this.intervals / 1000), err,
        {id, final:result.energyMWh[id], initial:e0, netMWh:this.storageFlow[id]});
    }
    const supply = this.sums.gridMWh + this.sums.dieselMWh + this.sums.pvMWh + this.sums.windMWh + this.sums.hydroMWh + this.sums.storageDischargeMWh;
    const use = this.sums.storageChargeMWh + this.sums.servedMWh + this.sums.acAuxMWh + this.sums.lossMWh;
    this.check('B03', '全时段电量平衡：供给侧合计 = 使用侧合计', Math.abs(supply - use) <= this.tolMWh * Math.max(1, this.intervals / 1000),
      supply - use, {supplyMWh:supply, useMWh:use});
    const hours = Object.values(result.modeHours).reduce((a, b) => a + b, 0);
    this.check('B04', '各主状态驻留小时之和 = 已核时长', Math.abs(hours - result.throughMin / 60) <= 1e-9 * scale(hours) &&
      Math.abs(this.prevEnd - result.throughMin) < 1e-9, hours - result.throughMin / 60, {hours, throughMin:result.throughMin});
    for (const [m, h] of Object.entries(result.modeHours)) {
      this.check('B05', '逐区间主状态小时与引擎统计一致', Math.abs(h - this.modeHours[m]) <= 1e-9 * scale(h), h - this.modeHours[m], {mode:m});
    }
    this.check('B06', '缺供电量 = 需求 − 实供', Math.abs(this.sums.physicalENSMWh - (this.sums.demandMWh - this.sums.servedMWh)) <= 1e-9 * scale(this.sums.demandMWh),
      this.sums.physicalENSMWh - (this.sums.demandMWh - this.sums.servedMWh));
    let lastMode = result.transitions.find(() => true)?.before?.mode ?? null;
    let previous = null;
    for (const t of result.transitions.filter(t => t.status === 'committed')) {
      // 同一帧内先退出旧参考（F 暂为空）、再由 F03/F05 接管，是引擎规定的同帧次序。
      const sameFrameNull = t.before.F === null && previous && previous.timeMin === t.timeMin && previous.eventId === t.eventId &&
        previous.after.F === null;
      previous = t;
      const r = byId.get(t.rule);
      if (r?.layer === 'M') {
        const ok = r.from.includes(t.before.mode) && r.to.includes(t.after.mode) && (lastMode === null || lastMode === t.before.mode);
        this.check('C01', '主模式转换符合规则表的起止状态且前后衔接', ok, 0, {timeMin:t.timeMin, rule:t.rule, before:t.before.mode, after:t.after.mode});
        lastMode = t.after.mode;
      } else if (r?.layer === 'F' && t.before.F !== t.after.F) {
        const ok = (r.from.includes(t.before.F) || sameFrameNull && ['F03','F05'].includes(t.rule)) &&
          (r.to.includes(t.after.F) || r.to.includes('$same'));
        this.check('C02', '电源组合转换符合规则表', ok, 0, {timeMin:t.timeMin, rule:t.rule, before:t.before.F, after:t.after.F});
      }
    }
    if (lastMode !== null) this.check('C03', '末次主模式转换与终态一致', lastMode === result.final.mode, 0, {last:lastMode, final:result.final.mode});
    const rows = [...this.checks.values()].sort((a, b) => a.id.localeCompare(b.id));
    return {status:rows.every(c => c.failures === 0) ? 'passed' : 'failed', intervals:this.intervals,
      toleranceMW:this.tolMW, toleranceMWh:this.tolMWh, checks:rows};
  }
}

module.exports = { Audit };
