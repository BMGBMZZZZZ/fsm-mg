// V1.11：机组燃料核减与低负荷运行时限的纯函数，状态由 state_machine.cjs 持有。
// 燃料：油耗曲线为分段线性的 (出力 MW, 油耗 L/h)，首点须为 0 MW 的空载油耗；超出末点按末段外推。
// 可用油量 = 当前油量 − 不可用油量（unusableL，油箱死油与吸油口以下部分）。
'use strict';

function fail(message) { throw Object.assign(new Error(message), {code:'UNIT_FUEL_INVALID'}); }
const num = (value, min, label) => {
  if (!Number.isFinite(value) || value < min) fail(label + ' 数值无效');
  return value;
};

function fuelModel(row) {
  const fuel = row.fuel;
  if (fuel === undefined) return null;
  if (!fuel || typeof fuel !== 'object' || Array.isArray(fuel)) fail('机组燃料参数无效 ' + row.id);
  const tankL = num(fuel.tankL, Number.MIN_VALUE, row.id + ' fuel.tankL');
  const unusableL = num(fuel.unusableL ?? 0, 0, row.id + ' fuel.unusableL');
  const levelL = num(fuel.levelL, 0, row.id + ' fuel.levelL');
  if (unusableL >= tankL || levelL > tankL) fail(row.id + ' 油量须满足 unusableL < tankL 且 levelL ≤ tankL');
  if (!Array.isArray(fuel.curve) || !fuel.curve.length) fail(row.id + ' fuel.curve 须为非空数组');
  const curve = fuel.curve.map((point, i) => ({mw:num(point?.mw, 0, row.id + ' fuel.curve[' + i + '].mw'),
    lph:num(point?.lph, 0, row.id + ' fuel.curve[' + i + '].lph')}));
  if (curve[0].mw !== 0) fail(row.id + ' fuel.curve 首点须为 0 MW 的空载油耗');
  for (let i = 1; i < curve.length; i++) {
    if (!(curve[i].mw > curve[i-1].mw) || curve[i].lph < curve[i-1].lph) fail(row.id + ' fuel.curve 须按出力递增且油耗不减');
  }
  const lowHours = fuel.lowHours === undefined ? null : num(fuel.lowHours, Number.MIN_VALUE, row.id + ' fuel.lowHours');
  return {id:row.id, tankL, unusableL, levelL, curve, lowHours};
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

module.exports = { fuelModel, fuelRate, fuelHours, lowLoadLimit };
