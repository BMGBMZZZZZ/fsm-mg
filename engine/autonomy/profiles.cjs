// 长时间尺度源荷曲线：分段常值（区间 [k·stepMin, (k+1)·stepMin) 取第 k 个值），单位 MW、分钟。
'use strict';
const { synthesize } = require('./synthetic.cjs');

const eps = 1e-9;
function fail(message, detail) {
  throw Object.assign(Error(message), {code:'PROFILE_INVALID', detail});
}
function series(value, label, length, cyclic) {
  if (typeof value === 'number') {
    if (!(Number.isFinite(value) && value >= 0)) fail(label + ' 须为非负有限数');
    return {constant:value};
  }
  if (!Array.isArray(value) || !value.length) fail(label + ' 须为非负数或非空数组');
  value.forEach((x, i) => { if (!(Number.isFinite(x) && x >= 0)) fail(label + '[' + i + '] 须为非负有限数'); });
  if (!cyclic && length !== null && value.length < length) fail(label + ' 长度不足以覆盖推演时长', {have:value.length, need:length});
  return {values:value};
}

class ProfileSet {
  // spec: {stepMin, cyclic, demandMW, renewableAvailableMW, acAuxMW, lossRatio, synthetic}
  constructor(spec, {endMin, loadIds, renewableIds}) {
    if (!spec || typeof spec !== 'object') fail('缺少 profiles');
    const generated = spec.synthetic ? synthesize(spec.synthetic, {endMin, stepMin:spec.stepMin}) : {};
    this.stepMin = spec.stepMin;
    if (!(Number.isFinite(this.stepMin) && this.stepMin > 0)) fail('profiles.stepMin 须为正数（分钟）');
    this.cyclic = spec.cyclic === true;
    this.length = Math.ceil(endMin / this.stepMin - eps);
    const demand = {...generated.demandMW, ...spec.demandMW};
    const renewables = {...generated.renewableAvailableMW, ...spec.renewableAvailableMW};
    for (const id of loadIds) if (demand[id] === undefined) fail('缺少负荷组曲线 ' + id);
    for (const id of Object.keys(demand)) if (!loadIds.includes(id)) fail('曲线中的负荷组不在配置中 ' + id);
    for (const id of renewableIds) if (renewables[id] === undefined) fail('缺少新能源可用功率曲线 ' + id);
    for (const id of Object.keys(renewables)) if (!renewableIds.includes(id)) fail('曲线中的新能源不在配置中 ' + id);
    this.demand = Object.fromEntries(loadIds.map(id => [id, series(demand[id], 'demandMW.' + id, this.length, this.cyclic)]));
    this.renewables = Object.fromEntries(renewableIds.map(id => [id, series(renewables[id], 'renewableAvailableMW.' + id, this.length, this.cyclic)]));
    this.acAux = series(spec.acAuxMW ?? 0, 'acAuxMW', this.length, this.cyclic);
    this.lossRatio = spec.lossRatio ?? 0;
    if (!(Number.isFinite(this.lossRatio) && this.lossRatio >= 0 && this.lossRatio < 0.5)) fail('profiles.lossRatio 须在 [0,0.5) 内');
    this.calendar = generated.calendar ?? spec.calendar ?? null;
    this.basis = spec.synthetic ? 'synthetic' : spec.basis ?? 'provided';
  }
  index(t) { return Math.floor((t + eps) / this.stepMin); }
  value(s, k) {
    if (s.constant !== undefined) return s.constant;
    return s.values[this.cyclic ? k % s.values.length : Math.min(k, s.values.length - 1)];
  }
  at(t) {
    const k = this.index(t);
    const map = rows => Object.fromEntries(Object.entries(rows).map(([id, s]) => [id, this.value(s, k)]));
    return {demandMW:map(this.demand), renewableAvailableMW:map(this.renewables), acAuxMW:this.value(this.acAux, k)};
  }
  // [t, until) 内各分段新能源可用功率之和（只计 include(id) 为真的电源）的最小值，MW。
  minRenewableSum(t, until, include = () => true) {
    let min = Infinity;
    for (let tt = t, k = 0; k < 100000 && (k === 0 || tt < until - eps); k++, tt = this.nextChange(tt)) {
      const p = this.at(tt);
      min = Math.min(min, Object.entries(p.renewableAvailableMW).reduce((a, [id, mw]) => a + (include(id) ? mw : 0), 0));
    }
    return min;
  }
  // 下一个曲线分段点（严格大于 t）。
  nextChange(t) { return (this.index(t) + 1) * this.stepMin; }
}

module.exports = { ProfileSet };
