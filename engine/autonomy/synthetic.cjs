// 可复现的合成源荷曲线（工程假设，不是实测或典型气象年数据）。
// 光伏：太阳赤纬 + 时角的余弦天顶角近似，乘以按日一阶自回归的晴空指数；负荷：日形状 × 周系数 × 季节系数 × 乘性噪声。
'use strict';

function fail(message) { throw Object.assign(Error(message), {code:'PROFILE_INVALID'}); }
// mulberry32：32 位种子的确定性伪随机数，同一种子在各平台得到同一序列。
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function normal(next) {
  const u = Math.max(next(), 1e-12), v = next();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const shapes = {
  // 连续生产（通风、排水、数据中心 IT）：日内近似平稳。
  flat: h => 0.97 + 0.03 * Math.cos(2 * Math.PI * (h - 15) / 24),
  // 两班制生产：白班高、夜间低。
  day: h => 0.45 + 0.55 * Math.exp(-(((h - 13) / 5) ** 2)),
  // 办公与生活：早晚双峰。
  office: h => 0.35 + 0.45 * Math.exp(-(((h - 10.5) / 2.5) ** 2)) + 0.4 * Math.exp(-(((h - 19.5) / 2) ** 2)),
};

function synthesize(spec, {endMin, stepMin}) {
  if (!(Number.isFinite(stepMin) && stepMin > 0)) fail('合成曲线须给出 profiles.stepMin');
  const seed = Number.isInteger(spec.seed) ? spec.seed : fail('synthetic.seed 须为整数');
  const start = new Date((spec.startDate ?? '2027-01-01') + 'T00:00:00Z');
  if (Number.isNaN(start.getTime())) fail('synthetic.startDate 无效');
  const lat = (spec.latitudeDeg ?? 35) * Math.PI / 180;
  const n = Math.ceil(endMin / stepMin - 1e-9);
  const days = Math.ceil(n * stepMin / 1440) + 1;
  // 逐日晴空指数（一阶自回归），与负荷噪声分别取独立子种子，增加光伏不改变负荷序列。
  const sky = spec.clearness ?? {};
  const mean = sky.mean ?? 0.68, sd = sky.sd ?? 0.2, rho = sky.rho ?? 0.55;
  const skyNext = rng(seed ^ 0x51a7e);
  const clear = [];
  let z = 0;
  for (let d = 0; d < days; d++) {
    z = rho * z + Math.sqrt(1 - rho * rho) * normal(skyNext);
    clear.push(clamp(mean + sd * z, 0.08, 1));
  }
  const dayInfo = d => {
    const date = new Date(start.getTime() + d * 86400000);
    const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1);
    return {doy:Math.floor((date.getTime() - yearStart) / 86400000) + 1, weekday:date.getUTCDay()};
  };
  const renewableAvailableMW = {};
  for (const [id, pv] of Object.entries(spec.pv ?? {})) {
    const acMW = pv.acMW, pr = pv.performanceRatio ?? 0.85;
    if (!(Number.isFinite(acMW) && acMW >= 0)) fail('synthetic.pv.' + id + '.acMW 须为非负数（交流侧额定功率）');
    const dcRatio = pv.dcAcRatio ?? 1.2;
    renewableAvailableMW[id] = Array.from({length:n}, (_, k) => {
      const tMid = (k + 0.5) * stepMin, d = Math.floor(tMid / 1440), h = (tMid % 1440) / 60;
      const {doy} = dayInfo(d);
      const decl = 23.45 * Math.PI / 180 * Math.sin(2 * Math.PI * (284 + doy) / 365);
      const omega = (h - 12) * 15 * Math.PI / 180;
      const cosZ = Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(omega);
      if (cosZ <= 0) return 0;
      // 直流侧按容配比折算，交流侧按额定功率限幅。
      const p = acMW * dcRatio * pr * Math.pow(cosZ, 1.15) * clear[d];
      return Math.round(Math.min(acMW, p) * 1e6) / 1e6;
    });
  }
  const demandMW = {};
  let salt = 1;
  for (const [id, load] of Object.entries(spec.loads ?? {})) {
    const shape = shapes[load.shape ?? 'flat'] ?? fail('synthetic.loads.' + id + '.shape 须为 flat、day 或 office');
    const peak = load.peakMW;
    if (!(Number.isFinite(peak) && peak >= 0)) fail('synthetic.loads.' + id + '.peakMW 须为非负数');
    const weekend = load.weekendRatio ?? 1, season = load.seasonalAmplitude ?? 0, noise = load.noise ?? 0;
    const next = rng(seed ^ (0x9e3779b1 * salt++));
    let e = 0;
    demandMW[id] = Array.from({length:n}, (_, k) => {
      const tMid = (k + 0.5) * stepMin, d = Math.floor(tMid / 1440), h = (tMid % 1440) / 60;
      const {doy, weekday} = dayInfo(d);
      e = 0.7 * e + Math.sqrt(1 - 0.49) * normal(next);
      const value = peak * shape(h) * ([0, 6].includes(weekday) ? weekend : 1) *
        (1 + season * Math.cos(2 * Math.PI * (doy - 200) / 365)) * (1 + noise * e);
      return Math.round(clamp(value, 0, peak * (1 + season) * (1 + 3 * noise)) * 1e6) / 1e6;
    });
  }
  return {demandMW, renewableAvailableMW,
    calendar:{startDate:start.toISOString().slice(0, 10), basis:'synthetic', seed}};
}

module.exports = { synthesize, rng };
