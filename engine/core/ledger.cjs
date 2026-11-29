'use strict';

// 冻结来源：EMS调度参考包_20261120/算例/运行依赖/island-ledger.cjs
// SHA-256: ce5f91a6c4aedd8a81d633d2d5c26940910a6806143ce12dce3699f22b1527d6
// 扩展：储能功率行可附本区间实际效率，能量积分与冻结物理边界采用同一系数。
// One island, one deterministic timeline. All powers are constant over [startMin, endMin).
const sources = { G: ['G0', 'GG'], I: ['IE', 'IEG', 'IG'], B: ['BS'], D: ['NONE'] };
const snapshotKinds = ['S_PRE', 'S_RAW', 'S_FAST', 'S_STEADY', 'S_BS'];

function energyBoundaryMin(startMin, energyMWh, rateMW, boundMWh) {
  return startMin + Math.max(0, (boundMWh - energyMWh) / rateMW) * 60;
}

function energyTolerance(startMin, endMin, rateMW, ...values) {
  const rounding = 16 * Number.EPSILON;
  const timeRounding = 4 * Number.EPSILON * Math.max(1, Math.abs(startMin), Math.abs(endMin));
  return rounding * Math.max(1, ...values.map(Math.abs)) + Math.abs(rateMW) * timeRounding / 60;
}

function energyAtEnd(startMin, endMin, start, rate, bound) {
  const end = start + rate * (endMin - startMin) / 60;
  return rate && Math.abs(end - bound) <= energyTolerance(startMin, endMin, rate, start, end, bound) ? bound : end;
}

function requireFact(ok, message, code = 'INVALID_LEDGER_INPUT') {
  if (!ok) throw Object.assign(new Error(message), { code });
}

function number(value, name, min = -Infinity) {
  requireFact(Number.isFinite(value) && value >= min, name + ' 超出取值范围');
  return value;
}

function storageEfficiencies(flow, device) {
  const overridden = Object.hasOwn(flow, 'chargeEfficiency') || Object.hasOwn(flow, 'dischargeEfficiency');
  const { chargeEfficiency, dischargeEfficiency } = overridden ? flow : device;
  if (overridden) requireFact(Object.hasOwn(flow, 'chargeEfficiency') && Object.hasOwn(flow, 'dischargeEfficiency') &&
    [chargeEfficiency, dischargeEfficiency].every(value => Number.isFinite(value) && value > 0 && value <= 1),
    flow.id + ' 区间须同时提供 (0,1] 的充放电效率');
  return { chargeEfficiency, dischargeEfficiency };
}

function checkMode(mode, sourceMode) {
  requireFact(Object.hasOwn(sources, mode) && sources[mode].includes(sourceMode),
    '主状态与电源组合不一致');
}

function indexRows(rows, name) {
  requireFact(Array.isArray(rows), name + ' 须为清单');
  const result = new Map();
  for (const row of rows) {
    requireFact(row && typeof row.id === 'string' && row.id.trim() && !result.has(row.id),
      name + ' ID 为空或重复');
    result.set(row.id, row);
  }
  return result;
}

function loadEnergy() {
  return { demandMWh: 0, servedMWh: 0, physicalENSMWh: 0, excludedENSMWh: 0, assessedENSMWh: 0 };
}

function accumulate(target, increment) {
  for (const [key, value] of Object.entries(increment)) target[key] += value;
}

class IslandLedger {
  constructor({ storage, balanceToleranceMW = 1e-8 }) {
    this.tolerance = number(balanceToleranceMW, 'balanceToleranceMW', 0);
    this.devices = indexRows(structuredClone(storage), '储能配置');
    for (const device of this.devices.values()) {
      const min = number(device.minMWh, 'minMWh', 0);
      const max = number(device.maxMWh, 'maxMWh', min);
      const auxMin = number(device.auxCutoffMWh ?? min, 'auxCutoffMWh', 0);
      requireFact(max > min && auxMin <= min, '储能运行区间无效');
      requireFact(number(device.energyMWh, 'energyMWh', auxMin) <= max, '储能初始能量越上限');
      for (const eff of [device.chargeEfficiency, device.dischargeEfficiency]) {
        requireFact(Number.isFinite(eff) && eff > 0 && eff <= 1, '须提供 (0,1] 的效率');
      }
    }
    this.timeMin = null;
    this.intervals = [];
    this.snapshots = [];
    this.modeHours = { G: 0, I: 0, B: 0, D: 0 };
    this.sourceModeHours = Object.fromEntries(Object.values(sources).flat().map(key => [key, 0]));
    this.loadTotals = new Map();
    this.totals = {
      gridMWh: 0, dieselMWh: 0, pvMWh: 0, storageDischargeMWh: 0, storageChargeMWh: 0,
      acAuxMWh: 0, dcAuxMWh: 0, lossMWh: 0, ...loadEnergy()
    };
  }

  snapshot({ timeMin, kind, mode, sourceMode, network, ...context }, returnReceipt = true) {
    number(timeMin, 'timeMin');
    requireFact(this.timeMin === null || this.timeMin === timeMin, '快照时间与当前能量断面不符');
    requireFact(snapshotKinds.includes(kind), '未知的快照类型');
    checkMode(mode, sourceMode);
    requireFact(network == null || (typeof network === 'object' && !Array.isArray(network)), 'network 须为对象');
    const record = structuredClone({
      ...context, timeMin, kind, mode, sourceMode, durationHours: 0,
      energyMWh: this.energy(), network: network ?? null,
      networkProvided: network != null, eventDerived: ['S_RAW', 'S_FAST', 'S_BS'].includes(kind)
    });
    this.snapshots.push(record);
    this.timeMin = timeMin;
    if (returnReceipt) return structuredClone(record);
  }

  energy(id) {
    if (id !== undefined) {
      requireFact(this.devices.has(id), '储能 ID 不存在 ' + id);
      return this.devices.get(id).energyMWh;
    }
    return Object.fromEntries(Array.from(this.devices, ([id, device]) => [id, device.energyMWh]));
  }

  append(input, returnReceipt = true) {
    const { startMin, endMin, mode, sourceMode } = input;
    if (input.quality !== undefined) {
      requireFact(input.quality === 'validated', '未决或暂定区间不能计入账本', 'UNRESOLVED_INTERVAL');
    }
    number(startMin, 'startMin');
    number(endMin, 'endMin');
    const hours = (endMin - startMin) / 60;
    requireFact(hours > 0 && Number.isFinite(hours), '区间须有正时长');
    requireFact(this.timeMin === null || this.timeMin === startMin, '区间断续或重复');
    checkMode(mode, sourceMode);
    const grid = number(input.gridMW ?? 0, 'gridMW');
    const diesel = number(input.dieselMW ?? 0, 'dieselMW', 0);
    const pv = number(input.pvMW ?? 0, 'pvMW', 0);
    const wind = number(input.windMW ?? 0, 'windMW', 0);
    const hydro = number(input.hydroMW ?? 0, 'hydroMW', 0);
    const acAux = number(input.acAuxMW ?? 0, 'acAuxMW', 0);
    const loss = number(input.lossMW ?? 0, 'lossMW', 0);
    requireFact(mode === 'G' || grid === 0, '非并网态不得有公网功率');
    requireFact(!['NONE', 'G0', 'IE'].includes(sourceMode) || diesel === 0, '机组未带载却计入出力');
    const flows = indexRows(input.storage, '储能功率');
    requireFact(flows.size === this.devices.size, '各储能均需给出本区间功率');
    let discharge = 0, charge = 0, dcAux = 0, boundary = null;
    const nextEnergy = new Map();
    for (const [id, device] of this.devices) {
      requireFact(flows.has(id), '储能功率缺项 ' + id);
      const flow = flows.get(id);
      const ac = number(flow.acMW, id + '.acMW');
      const aux = number(flow.dcAuxMW ?? 0, id + '.dcAuxMW', 0);
      requireFact(mode !== 'D' || ac === 0, '失电岛储能仍有交流出力');
      const auxCutoff = number(flow.auxCutoffMWh ?? device.auxCutoffMWh ?? device.minMWh, 'auxCutoffMWh', 0);
      requireFact(auxCutoff <= device.minMWh && auxCutoff >= (device.auxCutoffMWh ?? 0), '辅电截止越界');
      const floor = number(flow.dischargeFloorMWh ?? device.minMWh, 'dischargeFloorMWh', device.minMWh);
      requireFact(floor <= device.maxMWh, '交流放电下限越界');
      const dischargeMW = Math.max(ac, 0), chargeMW = Math.max(-ac, 0);
      const { chargeEfficiency, dischargeEfficiency } = storageEfficiencies(flow, device);
      const rate = chargeMW * chargeEfficiency - dischargeMW / dischargeEfficiency - aux;
      const start = device.energyMWh;
      const bound = rate > 0 ? device.maxMWh : ac > 0 ? floor : auxCutoff;
      const end = energyAtEnd(startMin, endMin, start, rate, bound);
      number(end, '区间末能量');
      if ((rate < 0 && end < bound) || (rate > 0 && end > bound)) {
        const timeMin = energyBoundaryMin(startMin, start, rate, bound);
        if (!boundary || timeMin < boundary.timeMin) boundary = { id, timeMin, limitMWh: bound };
      }
      nextEnergy.set(id, end);
      discharge += dischargeMW;
      charge += chargeMW;
      dcAux += aux;
    }
    if (boundary) {
      throw Object.assign(new Error('区间越过能量边界，需在边界切段'), { code: 'ENERGY_BOUNDARY', ...boundary });
    }

    const loads = indexRows(input.loads, '负荷');
    if (this.intervals.length) {
      requireFact(loads.size === this.loadTotals.size && [...this.loadTotals.keys()].every(id => loads.has(id)),
        '同一岛分支的原始需求组须连续留账');
    }
    let served = 0;
    const increments = new Map();
    for (const [id, load] of loads) {
      const demand = number(load.demandMW, id + '.demandMW', 0);
      const actual = number(load.servedMW, id + '.servedMW', 0);
      requireFact(actual <= demand, '实际供电超过原始需求，另列冷负荷增量');
      requireFact(load.approvedOutage == null || typeof load.approvedOutage === 'boolean',
        'approvedOutage 须为布尔值');
      const ens = (demand - actual) * hours;
      const excluded = load.approvedOutage === true ? ens : 0;
      increments.set(id, { demandMWh: demand * hours, servedMWh: actual * hours,
        physicalENSMWh: ens, excludedENSMWh: excluded, assessedENSMWh: ens - excluded });
      served += actual;
    }
    requireFact(mode !== 'D' || (served === 0 && acAux === 0 && pv === 0 && wind === 0 && hydro === 0 && loss === 0),
      '失电岛仍有交流供电');
    const residualMW = grid + diesel + pv + wind + hydro + discharge - charge - served - acAux - loss;
    requireFact(Math.abs(residualMW) <= this.tolerance, '交流有功平衡残差 ' + residualMW + ' MW', 'AC_IMBALANCE');

    // Construct the complete record before committing any energy, counters or time.
    const row = structuredClone({ ...input, durationHours: hours, residualMW,
      energyStartMWh: this.energy(), energyEndMWh: Object.fromEntries(nextEnergy) });
    for (const [id, value] of nextEnergy) this.devices.get(id).energyMWh = value;
    for (const [id, delta] of increments) {
      if (!this.loadTotals.has(id)) this.loadTotals.set(id, loadEnergy());
      accumulate(this.loadTotals.get(id), delta);
      accumulate(this.totals, delta);
    }
    accumulate(this.totals, { gridMWh: grid * hours, dieselMWh: diesel * hours, pvMWh: pv * hours,
      storageDischargeMWh: discharge * hours, storageChargeMWh: charge * hours,
      acAuxMWh: acAux * hours, dcAuxMWh: dcAux * hours, lossMWh: loss * hours });
    if (input.windMW !== undefined || input.hydroMW !== undefined) {
      this.totals.windMWh = (this.totals.windMWh ?? 0) + wind * hours;
      this.totals.hydroMWh = (this.totals.hydroMWh ?? 0) + hydro * hours;
    }
    this.modeHours[mode] += hours;
    this.sourceModeHours[sourceMode] += hours;
    this.intervals.push(row);
    this.timeMin = endMin;
    if (returnReceipt) return structuredClone(row);
  }

  result(shareHistory = false) {
    const values = {
      intervals: this.intervals, snapshots: this.snapshots, energyMWh: this.energy(),
      totals: this.totals, loadTotals: Object.fromEntries(this.loadTotals),
      modeHours: this.modeHours, sourceModeHours: this.sourceModeHours
    };
    return shareHistory ? values : structuredClone(values);
  }
}

module.exports = { IslandLedger, energyBoundaryMin, energyAtEnd, storageEfficiencies };
