// V1.9：对照 IEEE Std 2030.7-2017、IEEE Std 2030.8-2018、IEEE Std 1547.4-2011、IEEE Std 2030.9-2019 增加的校核。
// 全部按配置开启，未配置时回放结果不变。这里只放不依赖回放器内部状态的纯函数，功率为 MW，时间为分钟。
'use strict';

const eps = 1e-9;
function check(ok, message) { if (!ok) throw Error(message); }
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const number = (value, label, min = 0) => {
  check(Number.isFinite(value) && value >= min, label + ' 数值无效');
  return value;
};

// ---- 再并网同期校核（IEEE Std 1547.4-2011 第 4.4.4 条，IEEE Std 2030.7-2017 第 7.2.4 条 a） -------
// 限值取自并网协议或项目采用的并网标准，引擎不设默认值。
function reconnectionPolicy(config, projectType, gridStableMin) {
  const r = config.reconnection;
  if (r === undefined) return null;
  check(plain(r), 'config.reconnection 须为对象');
  check(projectType === 'grid_tied', 'config.reconnection 仅适用于并离网项目');
  let syncLimits = null;
  if (r.syncLimits !== undefined) {
    check(plain(r.syncLimits), 'reconnection.syncLimits 须为对象');
    syncLimits = {
      dVpct: number(r.syncLimits.dVpct, 'reconnection.syncLimits.dVpct', eps),
      dfHz: number(r.syncLimits.dfHz, 'reconnection.syncLimits.dfHz', eps),
      dPhiDeg: number(r.syncLimits.dPhiDeg, 'reconnection.syncLimits.dPhiDeg', eps),
    };
  }
  check(r.requireSyncCheck === undefined || typeof r.requireSyncCheck === 'boolean', 'reconnection.requireSyncCheck 须为布尔值');
  const requireSyncCheck = r.requireSyncCheck ?? syncLimits !== null;
  check(!requireSyncCheck || syncLimits, 'reconnection.requireSyncCheck 需要 reconnection.syncLimits');
  let gridStableAfterUnplannedMin = null;
  if (r.gridStableAfterUnplannedMin !== undefined) {
    check(gridStableMin !== undefined, 'reconnection.gridStableAfterUnplannedMin 需要同时配置 gridStableMin');
    gridStableAfterUnplannedMin = number(r.gridStableAfterUnplannedMin, 'reconnection.gridStableAfterUnplannedMin');
    check(gridStableAfterUnplannedMin + eps >= gridStableMin,
      'reconnection.gridStableAfterUnplannedMin 不应短于 gridStableMin');
  }
  return {syncLimits, requireSyncCheck, gridStableAfterUnplannedMin};
}

// 返回 {ok:true, record} 或 {ok:false, code, message, detail}。偏差按绝对值与限值比较，限值本身算合格。
function assessSyncCheck(policy, syncCheck) {
  const limits = policy.syncLimits;
  if (syncCheck === undefined || syncCheck === null) {
    if (!policy.requireSyncCheck) return {ok:true, record:null};
    return {ok:false, code:'SYNC_CHECK_REQUIRED', message:'同期合闸缺少合闸瞬间的压差、频差、相角差与相序证据',
      detail:{limits, required:'facts.syncCheck = {dVpct, dfHz, dPhiDeg, phaseRotationOk, method?}'}};
  }
  check(plain(syncCheck) && ['dVpct','dfHz','dPhiDeg'].every(key => Number.isFinite(syncCheck[key])) &&
    typeof syncCheck.phaseRotationOk === 'boolean' &&
    (syncCheck.method === undefined || ['active','passive'].includes(syncCheck.method)), '同期校核记录无效');
  const record = {dVpct:syncCheck.dVpct, dfHz:syncCheck.dfHz, dPhiDeg:syncCheck.dPhiDeg,
    phaseRotationOk:syncCheck.phaseRotationOk, method:syncCheck.method ?? null};
  if (!syncCheck.phaseRotationOk) {
    return {ok:false, code:'SYNC_PHASE_ROTATION', message:'同期合闸时相序不一致', detail:{syncCheck:record}};
  }
  if (limits) {
    const exceeded = ['dVpct','dfHz','dPhiDeg'].filter(key => Math.abs(syncCheck[key]) > limits[key] + eps);
    if (exceeded.length) {
      return {ok:false, code:'SYNC_LIMITS_EXCEEDED', message:'同期合闸时的压差、频差或相角差超出限值',
        detail:{syncCheck:record, limits, exceeded}};
    }
  }
  return {ok:true, record};
}

// ---- 孤网备用裕度（IEEE Std 1547.4-2011 第 4.4.3 条，IEEE Std 2030.7-2017 附录 B.4.3.3 e） -----------
function islandReservePolicy(config) {
  const r = config.islandReserve;
  if (r === undefined) return null;
  check(plain(r), 'config.islandReserve 须为对象');
  check(r.coverLargestUnit === undefined || typeof r.coverLargestUnit === 'boolean', 'islandReserve.coverLargestUnit 须为布尔值');
  const policy = {
    minMW: r.minMW === undefined ? 0 : number(r.minMW, 'islandReserve.minMW'),
    minRatio: r.minRatio === undefined ? 0 : number(r.minRatio, 'islandReserve.minRatio'),
    coverLargestUnit: r.coverLargestUnit === true,
  };
  check(policy.minMW > 0 || policy.minRatio > 0 || policy.coverLargestUnit,
    'config.islandReserve 至少给出 minMW、minRatio 或 coverLargestUnit 之一');
  return policy;
}

// 各在线电源的上调裕度。机组取本断面可达上限减当前出力；储能取放电功率上限减当前交流出力，已到放电下限时为 0。
// 缺可达范围的机组、缺放电功率上限的储能无法计入，列入 unknown。
function upwardHeadroom(flows, context) {
  const rows = [], unknown = [];
  for (const id of context.onlineUnits) {
    const range = flows.unitRanges[id];
    if (!range) { unknown.push(id); continue; }
    const outputMW = flows.unitMW[id] ?? 0;
    rows.push({id, kind:'genset', outputMW, headroomMW:Math.max(0, range.maxMW - outputMW)});
  }
  for (const row of flows.storage) {
    if (!context.validEss(row.id)) continue;
    const limit = context.storageLimit(row.id);
    if (limit.dischargeMaxMW === undefined) { unknown.push(row.id); continue; }
    const hasEnergy = context.energy(row.id) > row.dischargeFloorMWh + eps;
    rows.push({id:row.id, kind:'ess', outputMW:row.acMW,
      headroomMW:hasEnergy ? Math.max(0, limit.dischargeMaxMW - row.acMW) : 0});
  }
  return {rows, unknown};
}

// 只核稳态功率备用，不核能量可持续时间，也不核突加负荷或失去一台电源后的频率、电压暂态。
function assessIslandReserve(policy, flows, context) {
  const {rows, unknown} = upwardHeadroom(flows, context);
  const servedMW = flows.loads.reduce((sum, g) => sum + g.servedMW, 0);
  const availableMW = rows.reduce((sum, row) => sum + row.headroomMW, 0);
  let requiredMW = Math.max(policy.minMW, policy.minRatio * servedMW), basis = policy.minMW >= policy.minRatio * servedMW ? 'minMW' : 'minRatio';
  let shortfallMW = requiredMW - availableMW, contingencyId = null;
  if (policy.coverLargestUnit) {
    // 失去任一在线电源后，其余电源的上调裕度须不小于该电源的当前出力。取缺额最大的一台。
    for (const row of rows.filter(row => row.outputMW > 0)) {
      const gap = row.outputMW - (availableMW - row.headroomMW);
      if (gap > shortfallMW) { shortfallMW = gap; requiredMW = row.outputMW; basis = 'coverLargestUnit'; contingencyId = row.id; }
    }
  }
  return {requiredMW, availableMW:contingencyId === null ? availableMW :
    availableMW - rows.find(row => row.id === contingencyId).headroomMW,
    shortfallMW:Math.max(0, shortfallMW), basis, contingencyId, servedMW, unknown};
}

// ---- 应急调度指令 EDO（IEEE Std 2030.7-2017 第 6.1、7.2.3 条，IEEE Std 1547.4-2011 第 4.4.1、4.4.2 条） -----
function edoPolicy(config, projectType) {
  const e = config.edo;
  if (e === undefined) return null;
  check(plain(e), 'config.edo 须为对象');
  check(projectType === 'grid_tied', 'config.edo 仅适用于并离网项目');
  check(e.enabled === undefined || typeof e.enabled === 'boolean', 'edo.enabled 须为布尔值');
  check(e.renewables === undefined || ['none','actual'].includes(e.renewables), 'edo.renewables 须为 none 或 actual');
  if (e.enabled === false) return null;
  return {reserveRatio: e.reserveRatio === undefined ? 0 : number(e.reserveRatio, 'edo.reserveRatio'),
    renewables: e.renewables ?? 'none'};
}

// 按并网态本区间的实况预先算出“此刻非计划离网”时的处置：能否由本地电源接续，须同时切除哪些负荷组。
// 构网电源为有效储能（能量高于放电下限）或有可达范围的在线机组；新能源默认不计入（renewables='none'），
// 因为扰动中可能脱网。只核稳态功率，不核切换瞬间的暂态与保护动作。
function assessEdo(policy, flows, context) {
  const sources = [], unknown = [];
  for (const id of context.onlineUnits) {
    const range = flows.unitRanges[id];
    if (!range) unknown.push(id);
    else sources.push({id, kind:'genset', capacityMW:range.maxMW});
  }
  for (const row of flows.storage) {
    if (!context.validEss(row.id)) continue;
    const limit = context.storageLimit(row.id);
    if (limit.dischargeMaxMW === undefined) { unknown.push(row.id); continue; }
    if (context.energy(row.id) > row.dischargeFloorMWh + eps) sources.push({id:row.id, kind:'ess', capacityMW:limit.dischargeMaxMW});
  }
  const formingMW = sources.reduce((sum, s) => sum + s.capacityMW, 0);
  const renewableMW = policy.renewables === 'actual' ? flows.pvMW + (flows.windMW ?? 0) + (flows.hydroMW ?? 0) : 0;
  const capacityMW = formingMW + renewableMW;
  const fixedMW = flows.acAuxMW + flows.lossMW;
  let loadMW = flows.loads.reduce((sum, g) => sum + g.servedMW, fixedMW);
  const preEventLoadMW = loadMW;
  const need = () => loadMW * (1 + policy.reserveRatio);
  const shedLoadIds = [], shedStages = [];
  if (sources.length) {
    for (const stage of [1,2,3]) {
      if (capacityMW + eps >= need()) break;
      const groups = flows.loads.filter(g => context.loadStage(g.id) === stage && g.servedMW > 0);
      if (!groups.length) continue;
      shedStages.push(stage);
      for (const g of groups) { shedLoadIds.push(g.id); loadMW -= g.servedMW; }
    }
  }
  const status = !sources.length ? 'no_reference' : capacityMW + eps < need() ? 'insufficient' :
    shedLoadIds.length ? 'shed_required' : 'ride_through';
  return {status, shedLoadIds:shedLoadIds.sort(), shedStages, capacityMW, formingSourceIds:sources.map(s => s.id).sort(),
    preEventLoadMW, postShedLoadMW:loadMW, marginMW:capacityMW - need(), unknown};
}

// ---- 保护定值区（IEEE Std 2030.7-2017 第 7.2.2 c、7.2.3 c、7.2.4 b 条，IEEE Std 1547.4-2011 第 4.4.3、6.7 条） ------
function settingGroupPolicy(config) {
  const s = config.settingGroups;
  if (s === undefined) return null;
  check(plain(s) && plain(s.required), 'config.settingGroups.required 须为运行方式到定值区的映射');
  const modes = Object.keys(s.required);
  // V1.13：键可为运行方式（G、I、B、D），也可为在线源组合（G0、GG、IE、IEG、IG）；后者优先。
  check(modes.length && modes.every(mode => ['G','I','B','D','G0','GG','IE','IEG','IG'].includes(mode) &&
    typeof s.required[mode] === 'string' && s.required[mode].trim()), 'settingGroups.required 的运行方式或定值区无效');
  check(s.initial === undefined || typeof s.initial === 'string' && s.initial.trim(), 'settingGroups.initial 无效');
  // V1.14：autoSwitch 为真时，保护装置随运行方式自动切区，回放按要求的定值区更新并记录每次切换。
  check(s.autoSwitch === undefined || typeof s.autoSwitch === 'boolean', 'settingGroups.autoSwitch 须为布尔值');
  return {required:{...s.required}, initial:s.initial ?? null, autoSwitch:s.autoSwitch === true};
}

// 相邻且关键字段相同的区间合并为一个时段。
function extendEpisode(episodes, interval, key, fields, merge) {
  const last = episodes.at(-1);
  if (last && last.key === key && Math.abs(last.endMin - interval.startMin) < eps) {
    last.endMin = interval.endMin;
    merge?.(last);
    return false;
  }
  episodes.push({key, startMin:interval.startMin, endMin:interval.endMin, ...fields});
  return true;
}
const withoutKey = episodes => episodes.map(({key, ...rest}) => rest);

module.exports = {reconnectionPolicy, assessSyncCheck, islandReservePolicy, assessIslandReserve,
  edoPolicy, assessEdo, settingGroupPolicy, extendEpisode, withoutKey};
