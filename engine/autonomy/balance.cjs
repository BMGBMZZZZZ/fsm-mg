// 长时间尺度电力电量平衡：逐区间按小时、日、月和全时段分摊累计（区间内功率恒定，跨界按时长比例拆分）。
// 电量 MWh，功率 MW，时间按日历（profiles.calendar.startDate，默认 2027-01-01，UTC 计）。
'use strict';

const fields = ['demandMWh','servedMWh','ensMWh','criticalENSMWh','assessedENSMWh','gridImportMWh','gridExportMWh','dieselMWh',
  'renewableAvailableMWh','renewableUsedMWh','renewableCurtailedMWh','renewableOfflineMWh','storageChargeMWh','storageDischargeMWh',
  'acAuxMWh','lossMWh'];
const modes = ['G','I','D','B'];

function bucket(key) {
  return {key, ...Object.fromEntries(fields.map(f => [f, 0])), hours:{G:0, I:0, D:0, B:0},
    peakDemandMW:0, peakImportMW:0, peakExportMW:0, peakDieselMW:0, minSoc:null, endSoc:null, lolHours:0, criticalLolHours:0};
}

class BalanceAccumulator {
  constructor(scenario, {startDate = '2027-01-01', keepHourly = true, unitMinMW = {}} = {}) {
    this.start = Date.parse(startDate + 'T00:00:00Z');
    if (Number.isNaN(this.start)) throw Error('日历起点无效 ' + startDate);
    this.startDate = startDate;
    this.critical = new Set(scenario.config.loads.filter(g => g.stage === 'never' || g.stage === 0).map(g => g.id));
    this.storage = new Map(scenario.config.storage.map(s => [s.id, s]));
    this.socIds = scenario.config.soc.ids;
    this.keepHourly = keepHourly;
    this.hourly = new Map();
    this.daily = new Map();
    this.monthly = new Map();
    this.total = bucket('total');
    this.unitHours = {};
    this.unitMWh = {};
    this.unitMinMW = unitMinMW;
    this.unitLowLoadHours = {};
  }
  keys(min) {
    const d = new Date(this.start + min * 60000).toISOString();
    return {hour:d.slice(0, 13), day:d.slice(0, 10), month:d.slice(0, 7)};
  }
  add(row) {
    // 按小时边界拆分，日、月边界必是小时边界。
    let t = row.startMin;
    while (t < row.endMin - 1e-9) {
      const next = Math.min(row.endMin, (Math.floor(t / 60 + 1e-12) + 1) * 60);
      this.addPart(row, t, next);
      t = next;
    }
  }
  addPart(row, a, b) {
    const h = (b - a) / 60;
    const k = this.keys(a);
    const targets = [this.total];
    for (const [map, key, keep] of [[this.hourly, k.hour, this.keepHourly], [this.daily, k.day, true], [this.monthly, k.month, true]]) {
      if (!keep) continue;
      if (!map.has(key)) map.set(key, bucket(key));
      targets.push(map.get(key));
    }
    let demand = 0, served = 0, critical = 0, assessed = 0;
    for (const g of row.loads) {
      demand += g.demandMW; served += g.servedMW;
      if (this.critical.has(g.id)) critical += g.demandMW - g.servedMW;
      if (!g.approvedOutage) assessed += g.demandMW - g.servedMW;
    }
    let reAvail = 0, reUsed = 0, reCurt = 0, reOff = 0;
    if (row.renewables) for (const r of Object.values(row.renewables)) {
      reAvail += r.resourceMW; reUsed += r.actualMW; reCurt += r.curtailedMW; reOff += r.offlineMW;
    } else { reUsed = row.pvMW ?? 0; reAvail = reUsed; }
    const charge = row.storage.reduce((x, s) => x + Math.max(0, -s.acMW), 0);
    const discharge = row.storage.reduce((x, s) => x + Math.max(0, s.acMW), 0);
    const refs = row.storage.filter(s => this.socIds.includes(s.id));
    const soc = refs.length ? Math.min(...refs.map(s => row.energyEndMWh[s.id] / this.storage.get(s.id).baseMWh)) : null;
    const ens = demand - served;
    for (const x of targets) {
      x.demandMWh += demand * h; x.servedMWh += served * h; x.ensMWh += ens * h; x.criticalENSMWh += critical * h;
      x.assessedENSMWh += assessed * h;
      x.gridImportMWh += Math.max(0, row.gridMW) * h; x.gridExportMWh += Math.max(0, -row.gridMW) * h;
      x.dieselMWh += (row.dieselMW ?? 0) * h;
      x.renewableAvailableMWh += reAvail * h; x.renewableUsedMWh += reUsed * h;
      x.renewableCurtailedMWh += reCurt * h; x.renewableOfflineMWh += reOff * h;
      x.storageChargeMWh += charge * h; x.storageDischargeMWh += discharge * h;
      x.acAuxMWh += (row.acAuxMW ?? 0) * h; x.lossMWh += (row.lossMW ?? 0) * h;
      x.hours[row.mode] += h;
      x.peakDemandMW = Math.max(x.peakDemandMW, demand);
      x.peakImportMW = Math.max(x.peakImportMW, Math.max(0, row.gridMW));
      x.peakExportMW = Math.max(x.peakExportMW, Math.max(0, -row.gridMW));
      x.peakDieselMW = Math.max(x.peakDieselMW, row.dieselMW ?? 0);
      if (ens > 1e-9) x.lolHours += h;
      if (critical > 1e-9) x.criticalLolHours += h;
      if (soc !== null) { x.minSoc = x.minSoc === null ? soc : Math.min(x.minSoc, soc); x.endSoc = soc; }
    }
    for (const [id, mw] of Object.entries(row.unitMW ?? {})) if (mw > 0) {
      this.unitHours[id] = (this.unitHours[id] ?? 0) + h;
      this.unitMWh[id] = (this.unitMWh[id] ?? 0) + mw * h;
      if (mw < (this.unitMinMW[id] ?? 0) - 1e-9) this.unitLowLoadHours[id] = (this.unitLowLoadHours[id] ?? 0) + h;
    }
  }
  tables() {
    const round = b => JSON.parse(JSON.stringify(b, (k, v) => typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v));
    return {calendar:{startDate:this.startDate, timezone:'UTC'},
      hourly:this.keepHourly ? [...this.hourly.values()].map(round) : null,
      daily:[...this.daily.values()].map(round), monthly:[...this.monthly.values()].map(round), total:round(this.total)};
  }
}

// 全时段指标。定义见 docs/autonomy.md 第 5 节；比例为 0～1。
function kpis(result, acc, {scenario, plant, ems}) {
  const T = acc.total;
  const div = (a, b) => b > 1e-12 ? a / b : null;
  const committed = result.transitions.filter(t => t.status === 'committed');
  const count = rule => committed.filter(t => t.rule === rule).length;
  const usable = scenario.config.storage.reduce((x, s) => x + (s.maxMWh - s.minMWh), 0);
  const deltaE = scenario.config.storage.reduce((x, s) => x + result.energyMWh[s.id] - s.energyMWh, 0);
  const fuel = {};
  for (const [id, p] of plant.units) {
    const f = scenario.fuel?.[id] ?? null;
    if (f && acc.unitHours[id] !== undefined) fuel[id] = (f.noLoadLphPerMW * p.ratedMW * acc.unitHours[id] + f.loadLphPerMW * acc.unitMWh[id]);
  }
  // RESTORE_TIMER_PENDING 是首次复载请求启动 K10 计时的正常回执，单列为 restoreTimerArmed，不计作拒绝。
  const blocked = {};
  let armed = 0;
  for (const t of result.transitions) if (t.status && t.status !== 'committed' && t.status !== 'duplicate') {
    if (t.rule === 'L02' && t.reason === 'RESTORE_TIMER_PENDING') { armed++; continue; }
    const key = t.rule + ':' + (t.reason ?? t.status);
    blocked[key] = (blocked[key] ?? 0) + 1;
  }
  const demandSide = T.servedMWh + T.acAuxMWh + T.lossMWh;
  return {
    horizonHours:result.throughMin / 60,
    energy:{demandMWh:T.demandMWh, servedMWh:T.servedMWh, ensMWh:T.ensMWh, assessedENSMWh:T.assessedENSMWh,
      criticalENSMWh:T.criticalENSMWh, acAuxMWh:T.acAuxMWh, lossMWh:T.lossMWh},
    reliability:{lpsp:div(T.ensMWh, T.demandMWh), energyAvailability:div(T.servedMWh, T.demandMWh),
      lolh:T.lolHours, criticalLolh:T.criticalLolHours, blackouts:committed.filter(t => /^M\d\d$/.test(t.rule) && t.after.mode === 'D').length,
      deadHours:T.hours.D + T.hours.B},
    renewable:{availableMWh:T.renewableAvailableMWh, usedMWh:T.renewableUsedMWh, curtailedMWh:T.renewableCurtailedMWh,
      offlineMWh:T.renewableOfflineMWh, curtailmentRate:div(T.renewableCurtailedMWh, T.renewableAvailableMWh),
      utilization:div(T.renewableUsedMWh, T.renewableAvailableMWh),
      supplyShare:div(T.renewableUsedMWh, T.renewableUsedMWh + T.dieselMWh + T.gridImportMWh)},
    grid:{importMWh:T.gridImportMWh, exportMWh:T.gridExportMWh, peakImportMW:T.peakImportMW, peakExportMW:T.peakExportMW,
      selfSufficiency:div(demandSide - T.gridImportMWh, demandSide),
      pccViolationHours:result.pccExchange?.totals.violationHours ?? null},
    storage:{chargeMWh:T.storageChargeMWh, dischargeMWh:T.storageDischargeMWh, deltaEnergyMWh:deltaE,
      conversionLossMWh:T.storageChargeMWh - T.storageDischargeMWh - deltaE - (result.totals.dcAuxMWh ?? 0),
      equivalentFullCycles:div(T.storageDischargeMWh, usable), minSoc:T.minSoc, endSoc:T.endSoc},
    diesel:{energyMWh:T.dieselMWh, loadedHours:acc.unitHours, lowLoadHours:acc.unitLowLoadHours, starts:Object.fromEntries([...plant.units.keys()].map(id =>
      [id, committed.filter(t => t.rule === 'U01' && t.action?.id === id).length])), fuelLitres:Object.keys(fuel).length ? fuel : null},
    modes:{hours:T.hours, transitions:Object.fromEntries(['M01','M02','M03','M04','M05','M06','M07','M08','M09','M10','M11']
      .map(r => [r, count(r)]).filter(([, n]) => n))},
    control:{emsDecisions:ems.counts, engineRejected:blocked, restoreTimerArmed:armed},
  };
}

module.exports = { BalanceAccumulator, kpis, fields, modes };
