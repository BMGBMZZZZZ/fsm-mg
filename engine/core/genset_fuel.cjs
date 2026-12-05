// V1.11：机组燃料核减与低负荷运行时限的纯函数，状态由 state_machine.cjs 持有。
// 燃料：油耗曲线为分段线性的 (出力 MW, 油耗 L/h)，首点须为 0 MW 的空载油耗；超出末点按末段外推。
// 可用油量 = 当前油量 − 不可用油量（unusableL，油箱死油与吸油口以下部分）。
'use strict';

function fail(message) { throw Object.assign(new Error(message), {code:'UNIT_FUEL_INVALID'}); }
const num = (value, min, label) => {
  if (!Number.isFinite(value) || value < min) fail(label + ' 数值无效');
  return value;
};

function tankModel(row, label) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) fail('燃料参数无效 ' + label);
  const tankL = num(row.tankL, Number.MIN_VALUE, label + ' tankL');
  const unusableL = num(row.unusableL ?? 0, 0, label + ' unusableL');
  const levelL = num(row.levelL, 0, label + ' levelL');
  if (unusableL >= tankL || levelL > tankL) fail(label + ' 油量须满足 unusableL < tankL 且 levelL ≤ tankL');
  const lowHours = row.lowHours === undefined ? null : num(row.lowHours, Number.MIN_VALUE, label + ' lowHours');
  return {tankL, unusableL, levelL, lowHours};
}
function fuelCurve(curve, label) {
  if (!Array.isArray(curve) || !curve.length) fail(label + ' fuel.curve 须为非空数组');
  const rows = curve.map((point, i) => ({mw:num(point?.mw, 0, label + ' fuel.curve[' + i + '].mw'),
    lph:num(point?.lph, 0, label + ' fuel.curve[' + i + '].lph')}));
  if (rows[0].mw !== 0) fail(label + ' fuel.curve 首点须为 0 MW 的空载油耗');
  for (let i = 1; i < rows.length; i++) {
    if (!(rows[i].mw > rows[i-1].mw) || rows[i].lph < rows[i-1].lph) fail(label + ' fuel.curve 须按出力递增且油耗不减');
  }
  return rows;
}
// 单机自带油箱：fuel 同时给出油箱参数与油耗曲线，油箱编号取机组编号。
function fuelModel(row) {
  const fuel = row.fuel;
  if (fuel === undefined) return null;
  if (!fuel || typeof fuel !== 'object' || Array.isArray(fuel)) fail('机组燃料参数无效 ' + row.id);
  return {id:row.id, ...tankModel(fuel, row.id + ' fuel'), curve:fuelCurve(fuel.curve, row.id)};
}
// V1.12：油箱与机组的对应。config.fuelTanks 为共用储油罐，机组以 fuel.tank 指向；未指向的机组自带油箱。
function fuelSystem(config) {
  const tanks = new Map(), units = new Map();
  const shared = config.fuelTanks ?? [];
  if (!Array.isArray(shared)) fail('config.fuelTanks 须为数组');
  for (const row of shared) {
    if (typeof row?.id !== 'string' || !row.id || tanks.has(row.id)) fail('储油罐编号无效或重复 ' + row?.id);
    // V1.14：输油泵电源。independent（默认）为不间断电源或应急段供电，各运行方式下均可输油；bus 为取自本岛母线，失电时停止。
    const transferSupply = row.transferSupply ?? 'independent';
    if (!['independent','bus'].includes(transferSupply)) fail('储油罐 ' + row.id + ' transferSupply 须为 independent 或 bus');
    tanks.set(row.id, {id:row.id, shared:true, ...tankModel(row, '储油罐 ' + row.id), transferSupply, unitIds:[]});
  }
  for (const row of config.units ?? []) {
    const fuel = row.fuel;
    if (fuel === undefined) continue;
    if (!fuel || typeof fuel !== 'object' || Array.isArray(fuel)) fail('机组燃料参数无效 ' + row.id);
    if (fuel.tank !== undefined) {
      const tank = tanks.get(fuel.tank);
      if (!tank || !tank.shared) fail(row.id + ' fuel.tank 指向的储油罐未在 config.fuelTanks 中配置');
      for (const key of ['tankL','levelL','unusableL','lowHours']) {
        if (fuel[key] !== undefined) fail(row.id + ' 使用共用储油罐时 fuel.' + key + ' 须在 config.fuelTanks 中给出');
      }
      tank.unitIds.push(row.id);
      // V1.13：日用油箱。机组从日用油箱取油，储油罐有油且母线带电时由输油泵把日用油箱补到 holdL。
      let dayTank = null;
      if (fuel.dayTank !== undefined) {
        const model = tankModel(fuel.dayTank, row.id + ' fuel.dayTank');
        const holdL = fuel.dayTank.holdL === undefined ? model.tankL : num(fuel.dayTank.holdL, 0, row.id + ' fuel.dayTank.holdL');
        if (!(holdL > model.unusableL) || holdL > model.tankL) fail(row.id + ' fuel.dayTank.holdL 须大于 unusableL 且不超过 tankL');
        dayTank = {...model, holdL};
      }
      units.set(row.id, {tankId:tank.id, curve:fuelCurve(fuel.curve, row.id), dayTank});
    } else {
      if (fuel.dayTank !== undefined) fail(row.id + ' fuel.dayTank 须与共用储油罐 fuel.tank 一起配置');
      if (tanks.has(row.id)) fail('机组自带油箱与储油罐编号重复 ' + row.id);
      const model = fuelModel(row);
      tanks.set(row.id, {id:row.id, shared:false, tankL:model.tankL, unusableL:model.unusableL, levelL:model.levelL,
        lowHours:model.lowHours, unitIds:[row.id]});
      units.set(row.id, {tankId:row.id, curve:model.curve, dayTank:null});
    }
  }
  for (const tank of tanks.values()) if (!tank.unitIds.length) fail('储油罐未被任何机组使用 ' + tank.id);
  return {tanks, units};
}

// 出力 mw 时的油耗（L/h）。
function fuelRate(curve, mw) {
  if (curve.length === 1 || mw <= 0) return curve[0].lph;
  let i = 1;
  while (i < curve.length - 1 && mw > curve[i].mw) i++;
  const a = curve[i-1], b = curve[i];
  return Math.max(0, a.lph + (b.lph - a.lph) * (mw - a.mw) / (b.mw - a.mw));
}

// 按出力 mw 持续运行，可用油量可支撑的小时数。
function fuelHours(model, levelL, mw) {
  const rate = fuelRate(model.curve, mw);
  const usable = Math.max(0, levelL - model.unusableL);
  return rate > 0 ? usable / rate : usable > 0 ? Infinity : 0;
}

function lowLoadLimit(row) {
  if (row.lowLoad === undefined) return null;
  const maxMin = row.lowLoad?.maxMin;
  if (!Number.isFinite(maxMin) || maxMin <= 0) fail(row.id + ' lowLoad.maxMin 须为正数（分钟）');
  return {maxMin};
}

module.exports = { fuelModel, fuelSystem, fuelRate, fuelHours, lowLoadLimit };
