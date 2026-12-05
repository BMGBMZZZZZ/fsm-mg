// TR4 单岛规划推演入口。相对分钟，区间功率为 MW，直流储能为 MWh。
'use strict';
// 冻结来源：EMS调度参考包_20261120/算例/运行依赖/运行单岛状态机.cjs
// SHA-256: d2f85b79e93942ed87375fa93261f93ff1fb3aff4dee77856966c786cc2d3bb7
// 扩展：按计划更新储能效率、负荷等级及柴发许可，校验当次经济减载许可并保留实际反馈。
// 2026-11 修订：B 态 PCC 隔离、K11 黑启动源失效、M09/M10 同帧冲突、M07 等待原因、SOC 减载边沿留痕、
// 未决停算码、同帧复归次序。V1.3：瞬时 SOC 样本、SOC_isl、T_stab、黑启动时限。V1.4：调度逐次许可。
// V1.5：并网态黑启动预留、并网点交换功率限值、K16 门槛计算、黑启动重试、默认值留痕。
// V1.6：最大下网功率以报装容量（视在功率）为基数，按功率因数折算为有功。
// V1.7：解析边界吸附相邻自然边界；平衡储能到放电下限且无在线机组时派生 M05；恢复类事实可带有效期。
// V1.8：平衡储能到放电下限且有在线机组时，按简化 K14 自动派生 F03（由参考机组平衡）或 M05。
// V1.9：对照 IEEE Std 2030.7/2030.8/1547.4/2030.9 增加按配置开启的校核：再并网同期证据与非计划离网后的延长稳定时间、
// 孤网备用裕度、应急调度指令（EDO）预案、保护定值区留痕。未配置时结果不变。
// V1.10：柴发黑启动。blackstart.genset 给出黑启动机组与步序，M07 在储能与柴发两条路径中按次序选取已就绪的一条；
// 柴发路径以燃料可用时长代替 K16 的光伏接续窗口，M08 后参考源为该机组（IG）。
// V1.11：启用 F04（IE 中处于 READY 的机组合闸后直接接替参考）；机组燃料按油耗曲线逐区间核减，油尽时派生 U10；
// 机组低于最小稳定负荷（含空载）运行可设时限。
// V1.12：F09，孤网参考机组失去后由在线储能构网接管（宿主上报，或配置 essTakeover 后由引擎按稳态容量派生）；
// 多台机组可共用储油罐（config.fuelTanks）。
// V1.13：燃料改为储油罐与日用油箱两级；保护定值区可按在线源组合（IE、IEG、IG 等）给出，F09 后随之核对；
// essTakeover.reserveRatio 默认 0.2。
// V1.15：config.powerBalance，孤网功率缺额与盈余由引擎派生切负荷、机组退出、弃电和源间再分配。
// V1.18：机组在线且有余量时给平衡储能补电；按负荷自动增减机组台数。
// V1.17：宿主未给出力的在线机组按经济负载率带基荷；引擎派生的负荷恢复只等 T_rest。
// V1.16：机组退出加保护条件；负荷恢复与引擎请求起动的机组的并机步序由引擎派生；弃电按优先级。
// V1.14：输油泵电源可配置，默认独立电源（各运行方式下均可输油）；保护定值区可设为自动切区。
// 详见 docs/engine-review.md 与 docs/ieee-alignment.md。
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const modelDir = path.resolve(__dirname, '../model');
const { createModel, modelFile } = require('../model/scxml_model.cjs');
const { privateCursor, AppendOnlyTokens, savePlanningState, restorePlanningState } = require('./checkpoint.cjs');
const { IslandLayers } = require('./layers.cjs');
const { IslandLedger, storageEfficiencies } = require('./ledger.cjs');
const { summarizeLoadRestoration } = require('./load_restoration.cjs');
const { BlackstartSequence } = require('./blackstart.cjs');
const { assessTransfer } = require('./transfer.cjs');
const { applyUnitRanges } = require('./unit_range.cjs');
const { buildModeIndex } = require('./mode_index.cjs');
const {sourceKinds,checkPowerMap,pvResourceMW} = require('./renewables.cjs');
const {windowStepClock} = require('./step_clock.cjs');
const ieee = require('./ieee_checks.cjs');
const gensetFuel = require('./genset_fuel.cjs');

const eps = 1e-9;
const roundSoc = x => Math.round(x * 1e12) / 1e12;
function check(ok, message) { if (!ok) throw Error(message); }
function unresolved(code, message, detail = message) {
  return Object.assign(Error(message), {code,detail});
}
function finite(value, label, min = -Infinity) {
  check(Number.isFinite(value) && value >= min, label + ' 数值无效');
  return value;
}
function timeline(input) {
  const ids = new Map();
  for (const frame of input.events) {
    finite(frame.timeMin, '事件时刻', 0);
    check(frame.timeMin <= input.endMin && typeof frame.id === 'string' && frame.id.length, '事件标识或时刻无效');
    if (ids.has(frame.id)) check(isDeepStrictEqual(frame, ids.get(frame.id)), '同一事件 ID 的事实冲突 ' + frame.id);
    else ids.set(frame.id, frame);
  }
  const result = [...ids.values()].sort((a,b) => a.timeMin - b.timeMin);
  for (let i = 1; i < result.length; i++) check(result[i].timeMin - result[i-1].timeMin > eps,
    '同刻事实请合并到一个事件帧，保留各动作 token');
  return result;
}

function hasScheduledChange(frame) {
  return frame?.storageEfficiencies !== undefined || frame?.loadStages !== undefined;
}

function runScenario(input, options = {}) {
  const gensetStartGuard = options.gensetStartGuard;
  const captureBoundary = options.captureBoundary === true;
  const windowMainStep = options.windowMainStep;
  const ensSlackMode = options.ensSlackMode === true;
  const planning = options[privateCursor];
  if (gensetStartGuard) check(typeof gensetStartGuard === 'function' && typeof gensetStartGuard.fingerprint === 'string' &&
    gensetStartGuard.fingerprint.length, '柴发启动许可需要可核的计划指纹');
  const { init, config, endMin, stepMin, islandId } = input;
  const selectiveClock = windowMainStep ? windowStepClock(stepMin, windowMainStep, eps) : null;
  const initialFrameOnly = options.initialFrameOnly === true;
  finite(endMin, 'endMin', initialFrameOnly ? 0 : eps);
  check(!initialFrameOnly || endMin === 0,'初态探针只接受第零分钟');
  finite(stepMin, 'stepMin', eps);
  check(typeof islandId === 'string' && islandId.trim(), '缺少岛 ID');
  const events = timeline(input);
  const model = createModel(options.strictScxml);
  // 已划定的纯离网单岛：每个已配置电源都确认未送电时，无论内部开关如何连接都没有带电路径。
  // 缺少源反馈、存在在供负荷或有其他参考线索时，仍走原来的初态审核。
  let initialFacts = init;
  if (init?.projectType === 'off_grid' && init.initialMode === undefined &&
      config.reference?.kind === 'none' && config.reference.id === null &&
      Array.isArray(config.sources) && config.sources.length && config.sources.every(s => s.online === false) &&
      config.storage?.every(s => config.sources.some(src => src.kind === 'ess' && src.id === s.id)) &&
      (config.units ?? []).every(u => ['OFF','STARTING','WARMING','READY','COOLDOWN','LOCKED'].includes(u.phase)) &&
      config.loads?.every(g => g.served === false)) {
    initialFacts = {...init, initialMode:'D'};
  }
  model.send('fsm.init', initialFacts);
  check(model.state !== 'INIT_REJECTED', 'INIT_REJECTED ' + model.context.initError);
  const layers = new IslandLayers(config, model.state);
  if (planning) layers.tokens = new AppendOnlyTokens();
  const renewableKinds = sourceKinds(config);
  let renewableAvailableMW = input.renewableAvailableMW;
  let pvAvailability = input.pvAvailability;
  if (renewableAvailableMW !== undefined)
    checkPowerMap(renewableAvailableMW,renewableKinds,'renewableAvailableMW',true);
  const onlinePv = () => [...layers.sources.values()].filter(s => s.kind==='pv' && s.online &&
    !s.needsOnlineFeedback && !layers.masked(s.id)).map(s => s.id);
  const pccId = config.pccSwitchId ?? (config.reference?.kind === 'grid' && layers.switches.has(config.reference.id)
    ? config.reference.id : [...layers.switches.keys()].find(id => /^pcc$/i.test(id)));
  const pccIsolationIds = config.pccIsolationSwitchIds ?? [];
  if (config.pccSwitchId !== undefined) check(layers.switches.has(pccId),'指定的 PCC 开关不在实际拓扑中');
  check(Array.isArray(pccIsolationIds) && pccIsolationIds.every(id => id !== pccId && layers.switches.has(id)) &&
    (!pccIsolationIds.length || pccId !== undefined),'PCC 串联隔离开关配置无效');
  const approvals = config.approvedOutages;
  if (approvals !== undefined) {
    check(Array.isArray(approvals), 'approvedOutages 须为清单');
    const ids = new Set();
    for (const approval of approvals) {
      check(typeof approval?.id === 'string' && approval.id.trim() && !ids.has(approval.id) &&
        Array.isArray(approval.loadIds) && approval.loadIds.length > 0 &&
        approval.loadIds.every(id => layers.loads.has(id)) &&
        Number.isFinite(approval.startMin) && approval.startMin >= 0 &&
        Number.isFinite(approval.endMin) && approval.endMin > approval.startMin &&
        (approval.allowFaultOverlap === undefined || typeof approval.allowFaultOverlap === 'boolean') &&
        (approval.maskReason === undefined || typeof approval.maskReason === 'string' && approval.maskReason.trim()),
      '负荷免责批准记录无效');
      ids.add(approval.id);
    }
  }
  const approvalTimes = [...new Set((approvals ?? []).flatMap(a => [a.startMin,a.endMin]))].sort((a,b)=>a-b);
  const unitRanges = Object.create(null);
  applyUnitRanges(unitRanges,[],input.unitRanges,id=>layers.units.has(id));
  const stores = config.storage;
  const storageById = new Map(stores.map(store => [store.id, store]));
  let activeEfficiencies = new Map();
  let efficiencyChanges = [], loadStageChanges = [];
  const hasLoadPF = [...layers.loads.values()].some(g => g.powerFactor !== undefined);
  for (const g of layers.loads.values()) {
    if (g.restoreHoldMin !== undefined) finite(g.restoreHoldMin,'restoreHoldMin '+g.id,0);
    if (g.coldLoadMW !== undefined) finite(g.coldLoadMW,'coldLoadMW '+g.id,0);
    if (g.restoreBatchId !== undefined) check(typeof g.restoreBatchId === 'string' && g.restoreBatchId.trim(),
      '复载批次编号无效 '+g.id);
    if (g.restoreNeedsQ !== undefined) check(typeof g.restoreNeedsQ === 'boolean','复载无功校核要求无效 '+g.id);
    if (g.powerFactor !== undefined) check(Number.isFinite(g.powerFactor) && g.powerFactor > 0 && g.powerFactor <= 1,
      '负荷功率因数须在 (0,1] 内 ' + g.id);
  }
  const policy = config.soc;
  for (const key of ['delta','shed']) finite(policy[key], 'soc.'+key, eps);
  if (policy.bs !== null) finite(policy.bs,'soc.bs',eps);
  if (policy.start != null) finite(policy.start,'soc.start',eps);
  if (policy.isl != null) finite(policy.isl,'soc.isl',eps);
  if (config.startUnit) check(policy.start != null && layers.units.has(config.startUnit),
    '自动启机需有效启动阈值和机组 ID');
  const refStores = policy.ids.map(id => stores.find(s => s.id === id));
  check(refStores.length && refStores.every(Boolean) && new Set(policy.ids).size === policy.ids.length, 'SOC 参与单元无效');
  for (const s of stores) {
    if (Object.hasOwn(s,'E_us') && s.baseMWh == null)
      throw Object.assign(Error('DATA_ENERGY_BASIS：' + s.id + ' 仅有 E_us，须提供已核实的 SOC 能量基准'), {code:'DATA_ENERGY_BASIS'});
    finite(s.baseMWh, '线性 SOC 基准 ' + s.id, eps);
    check(s.baseMWh >= s.maxMWh, 'SOC 基准小于最大能量');
  }
  const ledger = new IslandLedger(config);
  for (const s of refStores) {
    const lo = s.minMWh / s.baseMWh, hi = s.maxMWh / s.baseMWh;
    check(policy.shed > lo && policy.delta > 0 && policy.shed + policy.delta <= hi + eps, 'SOC 减载或回差超界');
    check(policy.bs === null ? init.projectType === 'grid_tied' :
      policy.bs > lo && policy.bs < policy.shed, '黑启动预留阈值无效');
    if (policy.start != null) check(policy.start > policy.shed && policy.start < hi, '柴发启动阈值无效');
    // V1.3：K15 的 SOC_isl 须高于 SOC_bs；桥接能量裕度由项目按 SOC_isl ≥ SOC_bs + E_bridge/E_base 取值。
    if (policy.isl != null) check(policy.isl > lo && policy.isl <= hi + eps && (policy.bs === null || policy.isl > policy.bs),
      '计划离网 SOC 阈值 soc.isl 无效');
  }
  // V1.5：未配置时采用的默认取值逐项列入 result.parameterDefaults，区分标准值、项目默认值与典型值（工程假设）。
  const parameterDefaults = [];
  const defaulted = (parameter, value, unit, basis, note) => {
    parameterDefaults.push({parameter, value, unit, basis, note});
    return value;
  };
  const bs = config.blackstart;
  const blackstartOptions = () => ({maxDuration_s: bs.maxDurationMin == null ? null : bs.maxDurationMin * 60});
  let retryPolicy = null, k16RechargeHours = null;
  // V1.10：黑启动电源可为储能（bs.storageId）、柴发（bs.genset）或二者并存。
  const bsEss = Boolean(bs) && bs.storageId !== undefined;
  const bsGenset = bs?.genset ?? null;
  let bsSourceOrder = [];
  if (bs) {
    check(bsEss || bsGenset, '黑启动须配置储能（blackstart.storageId）或柴发（blackstart.genset）');
    bsSourceOrder = bs.sourcePriority ?? [...(bsEss ? ['ess'] : []), ...(bsGenset ? ['genset'] : [])];
    check(Array.isArray(bsSourceOrder) && bsSourceOrder.length && new Set(bsSourceOrder).size === bsSourceOrder.length &&
      bsSourceOrder.every(kind => kind === 'ess' && bsEss || kind === 'genset' && bsGenset),
      'blackstart.sourcePriority 须由已配置的 ess、genset 组成且不重复');
  }
  if (bsGenset) {
    check(typeof bsGenset === 'object' && !Array.isArray(bsGenset) && layers.units.has(bsGenset.unitId), '黑启动机组 blackstart.genset.unitId 未配置');
    if (bsGenset.minFuelHours !== undefined) finite(bsGenset.minFuelHours, 'blackstart.genset.minFuelHours', eps);
    if (bsGenset.maxLoadStepMW !== undefined) finite(bsGenset.maxLoadStepMW, 'blackstart.genset.maxLoadStepMW', eps);
    new BlackstartSequence(bsGenset.steps, 0, blackstartOptions());
  }
  if (bs && !bsEss) {
    for (const key of ['budgetMWh','pvStableMin','requiredPvMW','minChargeMW','rechargeHours','steps']) {
      check(bs[key] === undefined, 'blackstart.' + key + ' 属储能黑启动参数，须同时配置 blackstart.storageId');
    }
  }
  if (bsEss) {
    check(stores.some(s => s.id === bs.storageId), '黑启动储能未配置');
    // GB/T 47850-2026 第 4.3 条：正常运行期间黑启动电源应预留黑启动所需能量。
    check(policy.bs !== null, '配置黑启动的项目须设置 soc.bs，以在正常运行期间预留黑启动能量（GB/T 47850-2026 第 4.3 条）');
    finite(bs.budgetMWh, '黑启动能量预算', 0);
    finite(bs.pvStableMin, '光伏窗口时长', 0);
    // K16 门槛：给出 requiredPvMW 时按定值；否则按“必保负荷 + 最小充电功率”计算。
    if (bs.requiredPvMW !== undefined) finite(bs.requiredPvMW, '接续光伏门槛', eps);
    if (bs.minChargeMW !== undefined) finite(bs.minChargeMW, 'blackstart.minChargeMW', 0);
    if (bs.rechargeHours !== undefined) finite(bs.rechargeHours, 'blackstart.rechargeHours', eps);
    if (bs.requiredPvMW === undefined && bs.minChargeMW === undefined) {
      k16RechargeHours = bs.rechargeHours ?? defaulted('blackstart.rechargeHours', 4, 'h', 'typical_assumption',
        'K16 最小充电功率按黑启动能量预算在该时长内充回计算');
    }
    new BlackstartSequence(bs.steps, 0, blackstartOptions()); // 进入场景前检查步骤表。
  }
  if (bs) {
    if (bs.maxDurationMin != null) finite(bs.maxDurationMin, '黑启动总时长上限 maxDurationMin', eps);
    const retry = bs.retry ?? {};
    check(retry && typeof retry === 'object' && !Array.isArray(retry), 'blackstart.retry 须为对象');
    retryPolicy = {
      minIntervalMin: retry.minIntervalMin ?? defaulted('blackstart.retry.minIntervalMin', 10, 'min', 'typical_assumption',
        'M09 后再次 M07 的最小间隔'),
      maxAttempts: retry.maxAttempts ?? defaulted('blackstart.retry.maxAttempts', 3, '次', 'typical_assumption',
        '同一次停电内的黑启动尝试上限，超过后须人工复位'),
    };
    finite(retryPolicy.minIntervalMin, 'blackstart.retry.minIntervalMin', 0);
    check(Number.isInteger(retryPolicy.maxAttempts) && retryPolicy.maxAttempts >= 1, 'blackstart.retry.maxAttempts 须为正整数');
  }
  // V1.8：平衡储能到放电下限且有在线机组时的自动接管，即简化的 K14：只核在线机组本断面可达出力之和，不核突加负荷的动态过程。
  const takeoverConfig = config.gensetTakeover ?? {};
  check(takeoverConfig && typeof takeoverConfig === 'object' && !Array.isArray(takeoverConfig), 'config.gensetTakeover 须为对象');
  check(takeoverConfig.enabled === undefined || typeof takeoverConfig.enabled === 'boolean', 'gensetTakeover.enabled 须为布尔值');
  if (takeoverConfig.reserveRatio !== undefined) finite(takeoverConfig.reserveRatio, 'gensetTakeover.reserveRatio', 0);
  const takeoverPolicy = {enabled:takeoverConfig.enabled ?? true, reserveRatio:takeoverConfig.reserveRatio ?? 0};
  // 默认值只在规则实际用到时列入 parameterDefaults（结果汇总时补记），以免无关算例的结果变化。
  const recordTakeoverDefaults = () => {
    if (takeoverConfig.enabled === undefined) defaulted('gensetTakeover.enabled', true, '布尔', 'project_default',
      '用户确认的简化规则：平衡储能到放电下限时，在线机组本断面可达出力之和不小于所需出力即自动接管（F03），否则按物理失电（M05）；不核突加负荷的动态过程');
    if (takeoverConfig.reserveRatio === undefined) defaulted('gensetTakeover.reserveRatio', 0, '所需出力的比例', 'project_default',
      '接管时要求的旋转备用裕度');
  };
  // V1.5：并网点交换有功限值（GB/T 33589-2026 第 3.4、3.5、5.1、10.1.4、10.3.2 条）。
  // V1.6：最大下网功率以报装容量为基数；报装容量为视在功率，按功率因数折算为有功。
  let pccLimits = null;
  if (config.pcc !== undefined) {
    const p = config.pcc;
    check(p && typeof p === 'object' && !Array.isArray(p), 'config.pcc 须为对象');
    check(init.projectType === 'grid_tied', 'config.pcc 仅适用于并离网项目');
    check(p.loadCapacityMW === undefined, 'pcc.loadCapacityMW 已改为 pcc.contractedCapacityMVA（报装容量，MVA）');
    const ratioOf = (key, unit) => {
      const ratio = p[key] ?? defaulted('pcc.' + key, 0.2, unit, 'project_default', '项目确定的默认比例，可调整');
      return finite(ratio, 'pcc.' + key, 0);
    };
    const exportLimit = p.maxExportMW !== undefined ? {mw: finite(p.maxExportMW, 'pcc.maxExportMW', 0), ratio: null} : (() => {
      // V1.7：新能源装机容量按供电协议或接入批复中的交流侧额定功率（MW）计，不用光伏直流侧峰值功率（MWp）。
      const ratio = ratioOf('maxExportRatio', '新能源装机容量（交流侧额定功率）的比例');
      return {mw: ratio * finite(p.renewableInstalledMW, 'pcc.renewableInstalledMW（交流侧额定功率，MW）', 0), ratio};
    })();
    const importLimit = p.maxImportMW !== undefined ? {mw: finite(p.maxImportMW, 'pcc.maxImportMW', 0), ratio: null, powerFactor: null} : (() => {
      const ratio = ratioOf('maxImportRatio', '报装容量的比例');
      const capacityMVA = finite(p.contractedCapacityMVA, 'pcc.contractedCapacityMVA', 0);
      const powerFactor = p.importPowerFactor ?? defaulted('pcc.importPowerFactor', 1, 'cosφ', 'typical_assumption',
        '报装容量为视在功率，按此功率因数折算为有功；GB/T 33589-2026 第 6.1 条要求并网点功率因数在 0.98（超前）～0.98（滞后）范围内可调，取 1 与取 0.98 相差 2%');
      check(Number.isFinite(powerFactor) && powerFactor > 0 && powerFactor <= 1, 'pcc.importPowerFactor 须在 (0,1] 内');
      return {mw: ratio * capacityMVA * powerFactor, ratio, powerFactor};
    })();
    const islandPreadjustRatio = p.islandPreadjustRatio ?? defaulted('pcc.islandPreadjustRatio', 0.05, '最大交换功率的比例',
      'standard', 'GB/T 33589-2026 第 10.3.2 条');
    finite(islandPreadjustRatio, 'pcc.islandPreadjustRatio', 0);
    pccLimits = {maxExportMW: exportLimit.mw, maxImportMW: importLimit.mw, islandPreadjustRatio,
      basis: {renewableInstalledMW: p.renewableInstalledMW ?? null, maxExportRatio: exportLimit.ratio,
        contractedCapacityMVA: p.contractedCapacityMVA ?? null, maxImportRatio: importLimit.ratio,
        importPowerFactor: importLimit.powerFactor}};
  }
  // V1.3 K05：T_stab 由项目参数给出，仅核对本侧合上 PCC 的情形。
  const gridStableMin = config.gridStableMin;
  if (gridStableMin !== undefined) {
    finite(gridStableMin, 'gridStableMin', 0);
    check(init.projectType === 'grid_tied' && pccId !== undefined, 'gridStableMin 仅适用于可识别 PCC 的并离网项目');
  }
  // V1.4：10(6)kV～35kV 微电网的计划离网与转并网须经调度逐次许可（GB/T 33589-2026 第 10.1.1、10.2.1、10.3.1 条）。
  const dispatchPermitRequired = config.dispatchPermitRequired === true;
  check(config.dispatchPermitRequired === undefined || typeof config.dispatchPermitRequired === 'boolean',
    'dispatchPermitRequired 须为布尔值');
  if (dispatchPermitRequired) check(init.projectType === 'grid_tied', 'dispatchPermitRequired 仅适用于并离网项目');
  // V1.9：IEEE 对标校核，全部按配置开启。
  const reconnPolicy = ieee.reconnectionPolicy(config, init.projectType, gridStableMin);
  const reservePolicy = ieee.islandReservePolicy(config);
  const edoPolicy = ieee.edoPolicy(config, init.projectType);
  const settingPolicy = ieee.settingGroupPolicy(config);
  let reserveEpisodes = [], reserveUnknown = null, edoEpisodes = [], edoOutcomes = [], lastEdo = null;
  let activeSettingGroup = settingPolicy?.initial ?? null, settingEpisodes = [], settingSwitches = [];
  let transitions = [], findings = [], steps = [], transferChecks = [];
  let supply = structuredClone(input.supply);
  let demand = { ...input.demandMW };
  let network = input.network ?? null;
  let recovery = {}, pvSince = null, sequence = null, bsStatus = null;
  // V1.10：本次黑启动选用的电源，'ess' 或 'genset'；不在 B 中时为 null。
  let bsSource = null;
  // V1.11：机组燃料与低负荷时限。V1.12：油量按油箱记账，多台机组可共用储油罐。
  // fuelState.tanks 记各油箱油量与累计量，fuelState.units 记各机组耗油量与运行小时；lowLoadState 记当前低负荷时段。
  const {tanks:fuelTanks, units:fuelModels} = gensetFuel.fuelSystem(config);
  const lowLoadLimits = new Map();
  for (const row of config.units ?? []) {
    const limit = gensetFuel.lowLoadLimit(row);
    if (limit) lowLoadLimits.set(row.id, limit);
  }
  let fuelState = {tanks:Object.fromEntries([...fuelTanks].map(([id,t]) =>
      [id,{initialL:t.levelL,levelL:t.levelL,consumedL:0,refuelledL:0,low:false}])),
    units:Object.fromEntries([...fuelModels.keys()].map(id => [id,{consumedL:0,runHours:0}])),
    dayTanks:Object.fromEntries([...fuelModels].filter(([,m]) => m.dayTank).map(([id,m]) =>
      [id,{initialL:m.dayTank.levelL,levelL:m.dayTank.levelL,receivedL:0,refuelledL:0,low:false}]))};
  const hasDayTanks = Object.keys(fuelState.dayTanks).length > 0;
  for (const [id,t] of fuelTanks) if (t.unitIds.some(u => fuelModels.get(u).dayTank)) { fuelState.tanks[id].transferredL = 0; fuelState.tanks[id].empty = false; }
  let essTakeoverUsed = false;
  // V1.15（用户确认）：孤网功率越限时由引擎派生动作。缺额先切负荷（L01 capacity，切尽仍不足则 L04、M05），不允许短时过载；
  // 盈余先由储能吸收、机组降到最小出力，再让非参考机组退出（U05、U06），最后弃电。连续量逐区间重算，不改宿主给定值。
  if (config.powerBalance !== undefined) {
    check(typeof config.powerBalance === 'object' && config.powerBalance !== null && !Array.isArray(config.powerBalance), 'config.powerBalance 须为对象');
    for (const key of ['enabled','gensetExit','autoRestore','autoSequence','gensetCharge','gensetCommit'])
      check(config.powerBalance[key] === undefined || typeof config.powerBalance[key] === 'boolean', 'powerBalance.' + key + ' 须为布尔值');
    const guard = config.powerBalance.exitGuard;
    check(guard === undefined || typeof guard === 'object' && guard !== null && !Array.isArray(guard), 'powerBalance.exitGuard 须为对象');
    if (guard?.coverHours !== undefined) finite(guard.coverHours, 'powerBalance.exitGuard.coverHours', 0);
    if (guard?.minSoc !== undefined) check(finite(guard.minSoc, 'powerBalance.exitGuard.minSoc', 0) <= 1, 'powerBalance.exitGuard.minSoc 须在 0～1 之间');
    if (config.powerBalance.gensetLoadRatio !== undefined)
      check(finite(config.powerBalance.gensetLoadRatio, 'powerBalance.gensetLoadRatio', 0) <= 1 && config.powerBalance.gensetLoadRatio > 0,
        'powerBalance.gensetLoadRatio 须大于 0 且不大于 1');
    for (const key of ['gensetChargeSoc','gensetStopRatio']) if (config.powerBalance[key] !== undefined)
      check(finite(config.powerBalance[key], 'powerBalance.' + key, 0) <= 1 && config.powerBalance[key] > 0, 'powerBalance.' + key + ' 须大于 0 且不大于 1');
    const unitOrder = config.powerBalance.gensetOrder;
    check(unitOrder === undefined || Array.isArray(unitOrder) && new Set(unitOrder).size === unitOrder.length &&
      unitOrder.every(id => (config.units ?? []).some(u => u.id === id)), 'powerBalance.gensetOrder 须为不重复的已配置机组编号');
    const order = config.powerBalance.curtailOrder;
    check(order === undefined || Array.isArray(order) && order.every(x => typeof x === 'string') && new Set(order).size === order.length,
      'powerBalance.curtailOrder 须为不重复的新能源编号或类型（pv、wind、hydro）');
  }
  // V1.16（用户确认）：机组退出加保护条件；切负荷后的负荷恢复（L02）与引擎请求起动的机组的 U02～U04 由引擎派生；弃电按优先级。
  const powerBalance = config.powerBalance === undefined || config.powerBalance.enabled === false ? null :
    {gensetExit:config.powerBalance.gensetExit !== false,autoRestore:config.powerBalance.autoRestore !== false,
      autoSequence:config.powerBalance.autoSequence !== false,curtailOrder:config.powerBalance.curtailOrder ?? [],
      exitGuard:{minSoc:config.powerBalance.exitGuard?.minSoc ?? null,
        coverHours:config.powerBalance.exitGuard?.coverHours ?? (config.powerBalance.gensetExit === false ? null :
          defaulted('powerBalance.exitGuard.coverHours', 2, 'h', '项目默认值（用户确认），可按项目调整',
            '机组因盈余退出前，储能可用电量须能在无新能源时带当前负荷的小时数'))},
      // V1.17（用户确认）：宿主未给出力的在线机组优先带基荷，带到经济负载率为止，储能留作调节。
      gensetLoadRatio:config.powerBalance.gensetLoadRatio ?? (!(config.units ?? []).length ? null :
        defaulted('powerBalance.gensetLoadRatio', 0.75, '比例', '典型值（用户确认），可按机组油耗曲线调整',
          '宿主未给出力的在线机组带基荷的上限，按可达上限 maxMW 的比例')),
      // V1.18（用户确认）：机组在线且有余量时给储能补电；按负荷自动增减机组台数。
      gensetChargeSoc:config.powerBalance.gensetCharge === false || !(config.units ?? []).length ? null :
        config.powerBalance.gensetChargeSoc ?? defaulted('powerBalance.gensetChargeSoc', 0.8, '比例', '典型假设，无标准依据，待用户确认',
          '机组给平衡储能补电的目标 SOC，到达后机组改为跟随负荷'),
      gensetCommit:config.powerBalance.gensetCommit !== false && (config.units ?? []).length > 1,
      gensetOrder:config.powerBalance.gensetOrder ?? null,
      gensetStopRatio:config.powerBalance.gensetCommit === false || (config.units ?? []).length < 2 ? null :
        config.powerBalance.gensetStopRatio ?? defaulted('powerBalance.gensetStopRatio', 0.8, '比例', '典型假设，无标准依据，待用户确认',
          '减机判据：所需出力不大于其余机组基荷上限之和的该比例时退出一台')};
  let waiveStepLock = false;
  let balanceProbe = false, balanceInfo = null;
  let balanceState = {actions:[],curtailedMWh:0,curtailedBySourceMWh:{},curtailmentEpisodes:[],redispatchEpisodes:[],
    autoUnits:[],knownRanges:{},noted:[],restorePending:null,exitHeld:false,gensetChargeMWh:0,gensetChargeEpisodes:[]};
  let fuelEvents = [], lowLoadState = {}, lowLoadEpisodes = [];
  // V1.12：参考机组失去后的储能接管（F09）。未配置时引擎不派生，仍可由宿主上报 F09。
  const essTakeover = config.essTakeover === undefined || config.essTakeover.enabled === false ? null :
    {storageIds:config.essTakeover.storageIds ?? stores.map(s => s.id), reserveRatio:config.essTakeover.reserveRatio ?? 0.2};
  if (config.essTakeover !== undefined) {
    check(typeof config.essTakeover === 'object' && config.essTakeover !== null && !Array.isArray(config.essTakeover), 'config.essTakeover 须为对象');
    if (config.essTakeover.enabled !== undefined) check(typeof config.essTakeover.enabled === 'boolean', 'essTakeover.enabled 须为布尔值');
    if (config.essTakeover.reserveRatio !== undefined) finite(config.essTakeover.reserveRatio, 'essTakeover.reserveRatio', 0);
    if (config.essTakeover.storageIds !== undefined) {
      check(Array.isArray(config.essTakeover.storageIds) && config.essTakeover.storageIds.length &&
        config.essTakeover.storageIds.every(id => stores.some(s => s.id === id)), 'essTakeover.storageIds 须为已配置的储能');
    }
  }
  if (bsGenset?.fuelBasisMW !== undefined) {
    check(fuelModels.has(bsGenset.unitId), 'blackstart.genset.fuelBasisMW 须同时配置该机组的 fuel');
    finite(bsGenset.fuelBasisMW, 'blackstart.genset.fuelBasisMW', 0);
  }
  // V1.7：宿主恢复类事实（K11、复电优先级等）的有效期，键为 recovery 字段名，值为 validUntilMin。
  let recoveryValidUntil = {};
  // V1.8：本次运行是否按自动接管规则作出过判定。
  let takeoverRuleUsed = false;
  // 公网侧可用状态：初始未退出的 PCC 视为外侧已长期稳定（sinceMin=null）；unavailable 表示退出中或起算时刻未知。
  let gridAvailability = pccId !== undefined && layers.masked(pccId) ? {status:'unavailable'} : {status:'available',sinceMin:null};
  let usedDispatchPermits = [];
  // V1.5：同一次停电内的黑启动尝试次数、最近一次失败时刻，以及并网点交换功率越限时段。
  let bsAttempts = 0, lastBsFailureMin = null, pccEpisodes = [];
  const initialReserveEvidence = () => config.allowReserveRelease === true ?
    {status:'unknown',reason:'K11_NOT_PROVIDED'} : {status:'disabled',reason:'RESERVE_RELEASE_DISABLED'};
  let reserveEvidence = initialReserveEvidence(), lastReserveEvidence = null;
  let seq = 0, now = 0, cursor = 0, sample = null;
  let pendingGensetStart = null;
  let status = 'completed', parent = 'INIT', verifiedMin = 0;
  let stop = null;
  let verifiedPowerFlowPoints = [];
  let endCheckpoint;
  // 保存的是事件消费前的断面；恢复时完整替换旧后缀，动作 token 和账本均随检查点恢复。
  const checkpointTimes = [...new Set(options.checkpointTimes ?? [])].sort((a,b) => a-b);
  for (const t of checkpointTimes) check(Number.isFinite(t) && t >= 0 && t <= endMin, '检查点时刻越界');
  const checkpoints = new Map();
  const fingerprint = t => {
    const {createHash} = require('node:crypto');
    const hash = createHash('sha256').update(JSON.stringify({
      islandId, init, config, stepMin, supply:input.supply, demandMW:input.demandMW,
      renewableAvailableMW:input.renewableAvailableMW,pvAvailability:input.pvAvailability,
      network:input.network, unitRanges:input.unitRanges, events:events.filter(e => e.timeMin < t),
      ...(gensetStartGuard ? {gensetStartGuard:gensetStartGuard.fingerprint} : {}),
      ...(windowMainStep ? {windowMainStep} : {}),
      ...(ensSlackMode ? {ensSlackMode} : {})
    }));
    const sources = [__filename, require.resolve('./layers.cjs'), require.resolve('./ledger.cjs')];
    for (const name of [sources[0], require.resolve('../model/scxml_model.cjs'), modelFile, sources[1], sources[2],
      require.resolve('./blackstart.cjs'), require.resolve('./transfer.cjs'), require.resolve('./unit_range.cjs'),
      require.resolve('./renewables.cjs'), require.resolve('./ieee_checks.cjs'),
      require.resolve('./genset_fuel.cjs'), path.join(modelDir, 'transition_rules.json')]) {
      hash.update(fs.readFileSync(name));
    }
    return hash.digest('hex');
  };
  function saveCheckpoint(privateState = false) {
    const context = Object.fromEntries(Object.entries(model.context).filter(([,v]) => typeof v !== 'function'));
    const snapshot = {mode:model.state,context,layers,ledger,sequence,
      now,verifiedMin,seq,cursor,sample,bsStatus,parent,recovery,pvSince,reserveEvidence,lastReserveEvidence,supply,demand,network,
      verifiedPowerFlowPoints,gridAvailability,usedDispatchPermits,bsAttempts,lastBsFailureMin,pccEpisodes,
      renewableAvailableMW,pvAvailability,transitions,findings,steps,transferChecks,unitRanges,
      ...(Object.keys(recoveryValidUntil).length ? {recoveryValidUntil} : {}),
      ...(takeoverRuleUsed ? {takeoverRuleUsed} : {}),
      ...(bsGenset ? {bsSource} : {}),
      ...(fuelModels.size ? {fuelState,fuelEvents} : {}),
      ...(essTakeoverUsed ? {essTakeoverUsed} : {}),
      ...(powerBalance ? {balanceState} : {}),
      ...(lowLoadLimits.size ? {lowLoadState,lowLoadEpisodes} : {}),
      ...(reservePolicy ? {reserveEpisodes,reserveUnknown} : {}),
      ...(edoPolicy ? {edoEpisodes,edoOutcomes,lastEdo} : {}),
      ...(settingPolicy ? {activeSettingGroup,settingEpisodes} : {}),
      ...(settingPolicy?.autoSwitch ? {settingSwitches} : {}),
      ...(pendingGensetStart ? {pendingGensetStart} : {}),
      ...(activeEfficiencies.size ? {activeEfficiencies} : {}),
      ...(efficiencyChanges.length ? {efficiencyChanges} : {}),
      ...(loadStageChanges.length ? {loadStageChanges} : {})};
    return privateState ? savePlanningState(snapshot) : structuredClone({fingerprint:fingerprint(now), ...snapshot});
  }
  if (planning?.saved || options.resume) {
    const s = planning ? restorePlanningState(planning.saved) : structuredClone(options.resume);
    if (!planning) check(!s.afterAdvance && Number.isFinite(s.now) && s.now <= endMin && s.fingerprint === fingerprint(s.now) &&
      s.cursor === events.filter(e=>e.timeMin < s.now).length,'检查点版本、初态或历史事件不匹配');
    model.state = s.mode;
    Object.assign(model.context,s.context);
    Object.assign(layers,s.layers);
    Object.assign(ledger,s.ledger);
    // V1.10：先清空再恢复。否则初始 unitRanges 中已被 U04、U05、U06、U10 清除的机组会在恢复时被带回。
    for (const id of Object.keys(unitRanges)) delete unitRanges[id];
    Object.assign(unitRanges,s.unitRanges);
    activeEfficiencies = s.activeEfficiencies ?? activeEfficiencies;
    efficiencyChanges = s.efficiencyChanges ?? efficiencyChanges;
    loadStageChanges = s.loadStageChanges ?? loadStageChanges;
    pendingGensetStart = s.pendingGensetStart ?? null;
    recoveryValidUntil = s.recoveryValidUntil ?? {};
    takeoverRuleUsed = s.takeoverRuleUsed ?? false;
    if (bsGenset) bsSource = s.bsSource ?? null;
    if (fuelModels.size) { fuelState = s.fuelState; fuelEvents = s.fuelEvents; }
    essTakeoverUsed = s.essTakeoverUsed ?? false;
    if (powerBalance) balanceState = s.balanceState;
    if (lowLoadLimits.size) { lowLoadState = s.lowLoadState; lowLoadEpisodes = s.lowLoadEpisodes; }
    if (reservePolicy) ({reserveEpisodes,reserveUnknown} = s);
    if (edoPolicy) ({edoEpisodes,edoOutcomes,lastEdo} = s);
    if (settingPolicy) ({activeSettingGroup,settingEpisodes} = s);
    if (settingPolicy?.autoSwitch) settingSwitches = s.settingSwitches;
    ({renewableAvailableMW,pvAvailability} = s);
    sequence = s.sequence && Object.assign(Object.create(BlackstartSequence.prototype),s.sequence);
    ({now,verifiedMin,seq,cursor,sample,bsStatus,parent,recovery,pvSince,reserveEvidence,lastReserveEvidence,supply,demand,network,
      verifiedPowerFlowPoints,gridAvailability,usedDispatchPermits,bsAttempts,lastBsFailureMin,pccEpisodes} = s);
    ({transitions,findings,steps,transferChecks} = s);
  }
  const activeStores = () => refStores.filter(s => layers.validEss(s.id));
  const soc = group => group.length ? roundSoc(Math.min(...group.map(s => ledger.energy(s.id) / s.baseMWh))) : null;
  const step = () => selectiveClock?.(now).index ?? Math.floor((now + eps) / stepMin);
  const finding = (code, detail) => findings.push({ islandId, timeMin:now, eventId:parent, code, detail });
  const record = (rule, before, after, extra = {}) => transitions.push({
    islandId, timeMin:now, eventId:parent, rule, before, after, ...extra
  });
  const summary = () => ({ mode:layers.mode, F:layers.F, L:layers.L, reference:{...layers.reference} });
  const reserveRelease = () => reserveEvidence.status === 'unknown' ? null : reserveEvidence.status === 'approved';
  function pccClosed() {
    return pccId === undefined ? null : layers.switches.get(pccId).closed &&
      pccIsolationIds.every(id => layers.switches.get(id).closed);
  }
  // B 与 I 一样只能由本地源建压：PCC 合位时黑启动会向公网侧反送电。
  function checkIslandPcc(planned = false, mode = 'I') {
    const actual = pccClosed();
    if (actual === true || (planned && actual === null)) {
      const detail = {mode,pccId:pccId ?? null,pccClosed:actual,expectedClosed:false,
        isolationSwitches:pccIsolationIds.map(id => ({id,closed:layers.switches.get(id).closed}))};
      throw unresolved(actual === null ? 'PCC_POSITION_REQUIRED' : 'PCC_MODE_MISMATCH',
        mode === 'B' ? '黑启动缺少与公网隔离的 PCC 实际分闸断面' : '缺少与孤网模式一致的 PCC 实际隔离断面',detail);
    }
  }
  function checkGrid(ref) {
    const sw = layers.switches.get(ref?.id);
    if (ref?.kind === 'grid' && ref.id === pccId && pccClosed() === false) {
      throw unresolved('PCC_MODE_MISMATCH','公网模式缺少实际连通的 PCC 路径',
        {mode:'G',pccId,pccClosed:false,expectedClosed:true});
    }
    check(ref?.kind === 'grid' && (!sw || sw.closed) && !layers.masked(ref.id),
      '公网参考与实际开关位置或退出记录不符');
  }
  // V1.3 K05：本帧由本侧合上 PCC 并转 G 时，公网侧须已连续可用 T_stab。公网经已合 PCC 直接复电不核对。
  function checkGridStable(pccClosedAtStart) {
    if (gridStableMin === undefined || pccClosedAtStart !== false || pccClosed() !== true) return;
    if (gridAvailability.status !== 'available') {
      throw unresolved('GRID_STABLE_TIME_UNKNOWN','合上 PCC 前缺少公网侧恢复可用的起算时刻',
        {gridStableMin,required:'X04 解除 PCC 全部退出原因，或 facts.gridAvailable=true'});
    }
    const since = gridAvailability.sinceMin;
    const requiredMin = requiredGridStableMin();
    if (since !== null && now - since + eps < requiredMin) {
      throw unresolved('GRID_STABLE_TIME_NOT_MET','公网侧连续可用时长未达 T_stab',
        {availableSinceMin:since,gridStableMin:requiredMin,earliestMin:since + requiredMin,
          ...(requiredMin !== gridStableMin ? {basis:'reconnection.gridStableAfterUnplannedMin'} : {})});
    }
  }
  // V1.9：IEEE Std 1547.4-2011 第 4.4.4 条：由非计划事件引起的解列，再并网前的等待时间可以延长。
  // 最近一次离开 G 为 M01 或 M03 时取 gridStableAfterUnplannedMin。
  function requiredGridStableMin() {
    const extended = reconnPolicy?.gridStableAfterUnplannedMin;
    if (extended == null) return gridStableMin;
    const lastExit = transitions.findLast(t => t.status === 'committed' && ['M01','M02','M03'].includes(t.rule));
    return lastExit && lastExit.rule !== 'M02' ? extended : gridStableMin;
  }
  // V1.9：转 G 的并网方式留痕。M04 为带电母线之间的同期并列（live/live），须有同期证据；
  // M06、M10 为公网向失电母线送电（live/dead），属断电切换，不需要同期。
  function reconnectionRecord(fromMode, f) {
    if (!reconnPolicy) return null;
    const since = gridAvailability.status === 'available' ? gridAvailability.sinceMin : null;
    const common = {gridAvailableSinceMin:since, timeToReconnectMin:since === null ? null : now - since,
      ...(gridStableMin === undefined ? {} : {gridStableRequiredMin:requiredGridStableMin()})};
    if (fromMode !== 'I') return {busState:'live_dead',method:'open_transition',...common};
    const sync = ieee.assessSyncCheck(reconnPolicy, f.syncCheck);
    if (!sync.ok) throw unresolved(sync.code,sync.message,sync.detail);
    return {busState:'live_live',method:sync.record?.method === 'passive' ? 'passive_synchronization' :
      sync.record?.method === 'active' ? 'active_synchronization' : 'synchronization',
      ...(sync.record ? {syncCheck:sync.record,syncLimits:reconnPolicy.syncLimits} : {}),...common};
  }
  const ieeeContext = () => ({
    onlineUnits:[...layers.units.keys()].filter(id => layers.online(id) && !layers.masked(id)).sort((a,b) => a.localeCompare(b,'en')),
    validEss:id => layers.validEss(id), storageLimit:id => storageById.get(id), energy:id => ledger.energy(id),
    loadStage:id => layers.loads.get(id)?.stage});
  // V1.9：逐区间核对。孤网态核备用裕度，并网态更新 EDO 预案，各运行方式核对保护定值区；均只留痕、不停算。
  function checkIeeeInterval(flows, interval) {
    if (reservePolicy && flows.mode === 'I') {
      const r = ieee.assessIslandReserve(reservePolicy, flows, ieeeContext());
      const unknownKey = r.unknown.join(',');
      if (r.unknown.length && unknownKey !== reserveUnknown) {
        finding('ISLAND_RESERVE_SOURCE_UNKNOWN',{sourceIds:r.unknown,required:'机组 unitRanges 或储能 dischargeMaxMW'});
      }
      reserveUnknown = unknownKey;
      if (r.shortfallMW > (config.balanceToleranceMW ?? 1e-8)) {
        const created = ieee.extendEpisode(reserveEpisodes, interval, r.basis + '|' + (r.contingencyId ?? ''),
          {basis:r.basis,contingencyId:r.contingencyId,requiredMW:r.requiredMW,availableMW:r.availableMW,
            maxShortfallMW:r.shortfallMW,shortfallMWh:r.shortfallMW * interval.durationHours},
          last => { last.maxShortfallMW = Math.max(last.maxShortfallMW, r.shortfallMW);
            last.requiredMW = Math.max(last.requiredMW, r.requiredMW); last.availableMW = Math.min(last.availableMW, r.availableMW);
            last.shortfallMWh += r.shortfallMW * interval.durationHours; });
        if (created) finding('ISLAND_RESERVE_SHORTFALL',{requiredMW:r.requiredMW,availableMW:r.availableMW,
          shortfallMW:r.shortfallMW,basis:r.basis,contingencyId:r.contingencyId});
      }
    }
    if (edoPolicy && flows.mode === 'G') {
      const e = ieee.assessEdo(edoPolicy, flows, ieeeContext());
      lastEdo = {...e,asOfMin:interval.startMin};
      const created = ieee.extendEpisode(edoEpisodes, interval, e.status + '|' + e.shedLoadIds.join(','),
        {status:e.status,shedLoadIds:e.shedLoadIds,shedStages:e.shedStages,formingSourceIds:e.formingSourceIds,
          minCapacityMW:e.capacityMW,maxLoadMW:e.preEventLoadMW,minMarginMW:e.marginMW},
        last => { last.minCapacityMW = Math.min(last.minCapacityMW, e.capacityMW);
          last.maxLoadMW = Math.max(last.maxLoadMW, e.preEventLoadMW); last.minMarginMW = Math.min(last.minMarginMW, e.marginMW); });
      if (created && ['insufficient','no_reference'].includes(e.status)) {
        finding('EDO_ISLANDING_NOT_SURVIVABLE',{status:e.status,capacityMW:e.capacityMW,loadMW:e.preEventLoadMW,
          postShedLoadMW:e.postShedLoadMW,shedLoadIds:e.shedLoadIds,...(e.unknown.length ? {unknown:e.unknown} : {})});
      }
    }
    if (settingPolicy) {
      // V1.13：按在线源组合（如 IE、IG）给出的定值区优先于按运行方式给出的。
      const byF = settingPolicy.required[flows.sourceMode] !== undefined;
      const required = byF ? settingPolicy.required[flows.sourceMode] : settingPolicy.required[flows.mode];
      const scope = byF ? {mode:flows.mode,sourceMode:flows.sourceMode} : {mode:flows.mode};
      if (required !== undefined && activeSettingGroup !== required && settingPolicy.autoSwitch) {
        settingSwitches.push({timeMin:interval.startMin,...scope,from:activeSettingGroup,to:required});
        activeSettingGroup = required;
      }
      if (required !== undefined && activeSettingGroup !== required) {
        const created = ieee.extendEpisode(settingEpisodes, interval,
          (byF ? flows.sourceMode : flows.mode) + '|' + required + '|' + activeSettingGroup,
          {...scope,required,active:activeSettingGroup});
        if (created) finding('SETTING_GROUP_MISMATCH',{...scope,required,active:activeSettingGroup,
          required_fact:'facts.settingGroup'});
      }
    }
  }
  // V1.7：recovery.validUntilMin 适用于同帧上报的各项事实；不带时为长期有效，直至被新值覆盖或进入 D 时清空。
  function applyRecovery(incoming, replace = false) {
    const {validUntilMin, ...facts} = incoming ?? {};
    if (validUntilMin !== undefined) {
      check(Number.isFinite(validUntilMin) && validUntilMin + eps >= now, 'recovery.validUntilMin 须为不早于本帧时刻的分钟数');
    }
    if (facts.pvAvailableMW !== undefined) finite(facts.pvAvailableMW,'可用光伏功率',0);
    if (replace) { recovery = {}; recoveryValidUntil = {}; }
    Object.assign(recovery,facts);
    for (const key of Object.keys(facts)) {
      if (validUntilMin === undefined) delete recoveryValidUntil[key];
      else recoveryValidUntil[key] = validUntilMin;
    }
  }
  // 引擎改写某项事实（如 K11 作废）时，该项不再沿用宿主给出的有效期。
  function overrideRecovery(key, value) {
    recovery[key] = value;
    delete recoveryValidUntil[key];
  }
  function expireRecovery() {
    const expired = Object.entries(recoveryValidUntil).filter(([,until]) => until + eps < now)
      .sort(([left],[right]) => left.localeCompare(right,'en'));
    if (!expired.length) return;
    for (const [key] of expired) { delete recovery[key]; delete recoveryValidUntil[key]; }
    finding('RECOVERY_FACT_EXPIRED',{expired:expired.map(([key,validUntilMin]) => ({key,validUntilMin}))});
  }
  // V1.4 调度逐次许可：许可须适用于本次提交的转换、已经下达且未过期，同一许可只能使用一次。
  function checkDispatchPermit(rule, f) {
    if (!dispatchPermitRequired) return null;
    const permit = f.dispatchPermit;
    if (permit === undefined || permit === null) {
      throw unresolved('DISPATCH_PERMIT_REQUIRED','10(6)kV～35kV 微电网的该项转换须经电力调度机构许可',
        {rule,required:'facts.dispatchPermit = {id, rule, grantedAtMin, validUntilMin?}'});
    }
    check(typeof permit === 'object' && !Array.isArray(permit) && typeof permit.id === 'string' && permit.id.trim() &&
      ['M02','M04','M06','M10'].includes(permit.rule) && Number.isFinite(permit.grantedAtMin) && permit.grantedAtMin >= 0 &&
      (permit.validUntilMin === undefined || Number.isFinite(permit.validUntilMin) && permit.validUntilMin >= permit.grantedAtMin),
      '调度许可记录无效');
    const detail = {rule,permit};
    if (permit.rule !== rule) throw unresolved('DISPATCH_PERMIT_SCOPE_MISMATCH','调度许可不适用于本次转换',detail);
    if (permit.grantedAtMin > now + eps) throw unresolved('DISPATCH_PERMIT_NOT_YET_GRANTED','操作时调度许可尚未下达',detail);
    if (permit.validUntilMin !== undefined && permit.validUntilMin + eps < now) {
      throw unresolved('DISPATCH_PERMIT_EXPIRED','调度许可已过期',detail);
    }
    if (usedDispatchPermits.includes(permit.id)) throw unresolved('DISPATCH_PERMIT_REUSED','逐次许可不能重复使用',detail);
    return structuredClone(permit);
  }
  // 本次进入 D 以来（含初始 D）的留痕，用于按停电过程去重。
  const enteredDMin = () => transitions.findLast(t => t.status === 'committed' && /^M\d\d$/.test(t.rule) &&
    t.after.mode === 'D')?.timeMin ?? -Infinity;
  const findingsSinceD = code => findings.filter(x => x.code === code && x.timeMin >= enteredDMin());
  // V1.5 K16：光伏可用功率连续 T_pv_stable 不低于“必保负荷 + 最小充电功率”。必保负荷取 stage 为 never 的组的当前需求。
  function k16Threshold() {
    const essentialMW = [...layers.loads.values()].filter(g => g.stage === 0).reduce((sum, g) => sum + (demand[g.id] ?? 0), 0);
    if (bs.requiredPvMW !== undefined) return {mw:bs.requiredPvMW, basis:'configured', essentialMW};
    const store = storageById.get(bs.storageId);
    const chargeEfficiency = activeEfficiencies.get(store.id)?.chargeEfficiency ?? store.chargeEfficiency;
    const minChargeMW = bs.minChargeMW ?? bs.budgetMWh / (chargeEfficiency * k16RechargeHours);
    return {mw:essentialMW + minChargeMW, basis:'computed', essentialMW, minChargeMW};
  }
  // V1.5：并网态逐区间核对交换有功；相邻同向越限区间合并为一个时段，只在时段开始时留痕。
  function checkPccExchange(interval) {
    const tolerance = config.balanceToleranceMW ?? 1e-8;
    for (const [direction, mw, limitMW] of [['import', Math.max(0, interval.gridMW), pccLimits.maxImportMW],
      ['export', Math.max(0, -interval.gridMW), pccLimits.maxExportMW]]) {
      if (mw <= limitMW + tolerance) continue;
      const excessMW = mw - limitMW, last = pccEpisodes.at(-1);
      if (last?.direction === direction && Math.abs(last.endMin - interval.startMin) < eps) {
        last.endMin = interval.endMin;
        last.maxExcessMW = Math.max(last.maxExcessMW, excessMW);
        last.excessMWh += excessMW * interval.durationHours;
      } else {
        pccEpisodes.push({direction, startMin:interval.startMin, endMin:interval.endMin, limitMW,
          maxExcessMW:excessMW, excessMWh:excessMW * interval.durationHours});
        finding(direction === 'import' ? 'PCC_IMPORT_LIMIT_EXCEEDED' : 'PCC_EXPORT_LIMIT_EXCEEDED',
          {gridMW:interval.gridMW, limitMW, excessMW});
      }
    }
  }
  // V1.3 瞬时样本：已武装门闩在阈值处或以下，且 SOC 最低的参考储能须交流放电时，同刻另判一次。
  // 入孤网时已低于阈值、参考组成员变化等情形不存在“从上方穿越”，只能在区间开始前判定。
  function instantSocSample(flows) {
    if (model.state !== 'I') return null;
    const group = activeStores(), level = soc(group);
    if (level === null) return null;
    const {bsArmed, shedArmed} = model.context;
    if (!((policy.bs !== null && bsArmed && level <= policy.bs) || (shedArmed && level <= policy.shed))) return null;
    const ac = id => flows.storage.find(row => row.id === id)?.acMW ?? 0;
    const lowest = group.filter(s => roundSoc(ledger.energy(s.id) / s.baseMWh) === level);
    const netAC = group.reduce((sum, s) => sum + ac(s.id), 0);
    return netAC > 0 && lowest.some(s => ac(s.id) > 0) ? {socPrev:level, socNow:level, netDischarge:true, instant:true} : null;
  }
  // V1.7：孤网中平衡储能已在有效放电下限（获准放宽后为 minMWh，否则为 SOC_bs 或 minMWh），本区间仍须放电。
  function exhaustedBalance(flows) {
    if (flows.mode !== 'I' || supply.balanceBy == null || supply.balanceBy === 'grid') return null;
    const row = flows.storage.find(s => s.id === supply.balanceBy);
    if (!row || !(row.acMW > 0)) return null;
    // 与账本一致：按当前放电速率到下限不足 eps 分钟，即视为已到下限（账本会在本时刻报 ENERGY_BOUNDARY）。
    const {dischargeEfficiency} = storageEfficiencies(row,storageById.get(row.id));
    const drop = row.acMW/dischargeEfficiency + row.dcAuxMW;
    if (60*(ledger.energy(row.id)-row.dischargeFloorMWh)/drop > eps) return null;
    return {storageId:row.id,energyMWh:ledger.energy(row.id),floorMWh:row.dischargeFloorMWh,requiredMW:row.acMW,
      floorBasis:row.dischargeFloorMWh > storageById.get(row.id).minMWh ? 'SOC_bs' : 'minMWh',
      reserveRelease:reserveRelease()};
  }
  // V1.8：储能停止交流输出后，在线机组须承担的出力为其当前出力加该储能原放电功率。
  // 可达出力取 unitRanges 的 maxMW；任一在线机组缺可达范围即判定未知。
  function unitTakeover(flows, exhausted) {
    const onlineUnits = [...layers.units.keys()].filter(id => layers.online(id)).sort((a,b) => a.localeCompare(b,'en'));
    const outputMW = Object.fromEntries(onlineUnits.map(id => [id, flows.unitMW[id] ?? 0]));
    const requiredMW = onlineUnits.reduce((sum,id) => sum + outputMW[id], exhausted.requiredMW);
    const detail = {onlineUnits,requiredMW,reserveRatio:takeoverPolicy.reserveRatio};
    if (!takeoverPolicy.enabled) return {status:'disabled',detail};
    const missingUnitRanges = onlineUnits.filter(id => !unitRanges[id]);
    if (missingUnitRanges.length) return {status:'unknown',detail:{...detail,missingUnitRanges}};
    const capacityMW = onlineUnits.reduce((sum,id) => sum + unitRanges[id].maxMW, 0);
    if (capacityMW + eps < requiredMW * (1 + takeoverPolicy.reserveRatio)) {
      return {status:'insufficient',detail:{...detail,capacityMW}};
    }
    // 参考机组：已是机组参考时沿用，否则取可达出力最大者（相同时按编号）。此后由参考机组平衡。
    const reference = layers.reference.kind === 'genset' ? layers.reference.id :
      onlineUnits.reduce((best,id) => unitRanges[id].maxMW > unitRanges[best].maxMW ? id : best);
    const unitMW = shareUnitChange({...flows.unitMW,...outputMW}, exhausted.requiredMW, reference);
    return {status:'takeover',reference,unitMW,detail:{...detail,capacityMW,reference,unitMW}};
  }
  // V1.8：机组出力变化先由参考机组承担，再按可调余量从大到小分给其他有可达范围的在线机组，
  // 各机组不越出本断面可达范围；仍有余量时计入参考机组，由可达范围核对报出。
  function shareUnitChange(unitMW, deltaMW, reference) {
    const result = {...unitMW};
    const sign = Math.sign(deltaMW);
    const room = id => !unitRanges[id] ? (id === reference ? Infinity : 0) :
      Math.max(0, sign >= 0 ? unitRanges[id].maxMW - (result[id] ?? 0) : (result[id] ?? 0) - unitRanges[id].minMW);
    const others = [...layers.units.keys()].filter(id => id !== reference && layers.online(id) && unitRanges[id])
      .sort((a,b) => room(b) - room(a) || a.localeCompare(b,'en'));
    let remaining = Math.abs(deltaMW);
    for (const id of [reference, ...others]) {
      const take = Math.min(remaining, room(id));
      if (take > 0) result[id] = (result[id] ?? 0) + sign * take;
      remaining -= take;
    }
    if (remaining > 0) result[reference] = (result[reference] ?? 0) + sign * remaining;
    return result;
  }
  const snap = (kind, fields = {}) => ledger.snapshot({
    timeMin:now, kind, mode:layers.mode, sourceMode:layers.F, islandId, eventId:parent,
    actual:layers.snapshot(), network, ...fields
  }, false);
  function loadInjection(g, currentDemand = demand, ensSlackMW = 0) {
    const demandMW = finite(currentDemand[g.id],g.id,0);
    check(!ensSlackMW || g.served && ensSlackMW <= demandMW, '缺供松弛批次的负荷分配无效 ' + g.id);
    const approvalIds = approvals?.filter(a=>now >= a.startMin && now < a.endMin && a.loadIds.includes(g.id) &&
      layers.masks.get(g.id)?.has(a.maskReason ?? a.id) &&
      (a.allowFaultOverlap || !layers.masks.get(g.id).has('FAULT'))).map(a=>a.id);
    const row = {id:g.id,reasons:ensSlackMW ? [...g.reasons,'ENS_SLACK'] : [...g.reasons],demandMW,servedMW:g.served ? demandMW - ensSlackMW : 0,
      approvedOutage:ensSlackMW ? false : approvalIds === undefined ? g.approvedOutage ?? false : approvalIds.length > 0,
      ...(approvalIds?.length && !ensSlackMW ? {approvalIds} : {}),
      ...(ensSlackMW ? {ensSlackMW} : {})};
    if (g.powerFactor !== undefined) {
      // 正号为感性负荷吸收；有功和无功共享同一实际送电状态。
      row.demandMvar = demandMW * Math.tan(Math.acos(g.powerFactor));
      row.servedMvar = ensSlackMW ? row.servedMW * Math.tan(Math.acos(g.powerFactor)) : g.served ? row.demandMvar : 0;
    }
    return row;
  }
  function applyLayer(action, currentDemand = demand) {
    const before = summary();
    const context = {timeMs:Math.round(now*60000),step:step(),mode:layers.mode,stepLockWaived:waiveStepLock,
      economicShedPermitted:action.rule==='L01' && action.cause==='economic' && options.economicShedGuard?.(action,now)===true,
      socSeq:seq,shedEdge:sample !== null && model.context.socSampleValid && model.context.shedEdge};
    let startGuard;
    if (gensetStartGuard && action.rule === 'U01' && action.approved === true && action.actual === true) {
      const unit = layers.units.get(action.id);
      if (unit?.phase === 'OFF' && !layers.masked(unit.id) && Number.isSafeInteger(unit.minOffMs) && unit.minOffMs >= 0 &&
          Number.isSafeInteger(unit.offSinceMs) && context.timeMs - unit.offSinceMs >= unit.minOffMs &&
          (unit.maxAttempts == null || unit.attempts < unit.maxAttempts)) {
        startGuard = gensetStartGuard({action, timeMin:now, actual:layers.snapshot(), transitions,
          intervals:ledger.intervals, throughMin:verifiedMin});
        if (startGuard !== undefined) {
          check(typeof startGuard.permitted === 'boolean' && Array.isArray(startGuard.decisions), '柴发启动许可结果无效');
          if (!startGuard.permitted) action = {...action, approved:false};
        }
      }
    }
    if (action.rule === 'L02' && action.approved === true && Array.isArray(action.ids)) {
      const groups=action.ids.map(id=>layers.loads.get(id)).filter(Boolean);
      const configured=groups.filter(g=>g.restoreHoldMin > 0 || g.coldLoadMW > 0 || g.restoreNeedsQ === true);
      if (configured.length) {
        const evidence=action.restoreEvidence;
        const requiredHold=Math.max(...configured.map(g=>g.restoreHoldMin ?? 0));
        check(evidence?.confirmed === true && Number.isFinite(evidence.holdMin) && evidence.holdMin >= requiredHold &&
          (!configured.some(g=>g.restoreNeedsQ === true) || evidence.qCurrent === true),
        'RESTORE_HOLD_EVIDENCE_REQUIRED');
      }
      const configuredBatch=groups[0]?.restoreBatchId;
      if (groups.some(g=>g.restoreBatchId !== undefined)) {
        check(configuredBatch && groups.every(g=>g.restoreBatchId === configuredBatch) &&
          [...layers.loads.values()].filter(g=>!g.served && g.restoreBatchId === configuredBatch)
            .every(g=>action.ids.includes(g.id)), 'RESTORE_BATCH_MISMATCH');
      }
    }
    const res = layers.apply(action, context);
    if (res.status === 'duplicate') return res;
    const cutLoads = hasLoadPF && action.rule === 'L01' && res.status === 'committed' ?
      {loadInjections:[...layers.loads.values()].map(g => loadInjection(g,currentDemand))} : {};
    record(action.rule,before,summary(),{action, ...res,...cutLoads,...(startGuard ? {gensetStartGuard:startGuard} : {})});
    if (res.sourceRule) record(res.sourceRule,before,summary(),{token:action.token,status:'committed'});
    if (res.status !== 'committed') finding(res.reason,action.token);
    if (res.status === 'boundary' || res.status === 'unresolved')
      throw unresolved(res.reason,res.reason,action.token);
    return startGuard ? {...res,gensetStartGuard:startGuard} : res;
  }
  function requestSocStart(token, unitId = config.startUnit) {
    const action = {rule:'U01',id:unitId,actual:true,approved:config.autoStartPermitted,token};
    const outcome = applyLayer(action);
    // V1.16：引擎请求起动的机组，其后的 U02～U04 由引擎按计时派生。
    if (powerBalance?.autoSequence && outcome.status === 'committed' && !balanceState.autoUnits.includes(action.id))
      balanceState.autoUnits.push(action.id);
    const retryTime = outcome.gensetStartGuard?.nextRetryMin;
    if (outcome.status === 'blocked' && Number.isFinite(retryTime) && retryTime > now+eps) {
      pendingGensetStart = {id:action.id,timeMin:retryTime};
    }
  }
  function injections() {
    const state = layers.snapshot(), dead = state.mode === 'D';
    if (!dead) for (const id of Object.keys(supply.storageMW ?? {}))
      check(stores.some(s=>s.id === id), '未知储能注入 ' + id);
    for (const id of Object.keys(supply.dcAuxMW ?? {}))
      check(stores.some(s=>s.id === id), '未知直流辅电设备 ' + id);
    const slack = ensSlackMode && state.mode==='I' ? supply.ensSlackMW : undefined;
    const loads = state.loads.map(g => loadInjection(g,demand,slack?.[g.id]));
    let units = dead ? {} : {...supply.unitMW};
    let dieselMW = 0;
    for (const [id, p] of Object.entries(units)) {
      finite(p,id,0);
      check(layers.units.has(id) && (!p || layers.online(id) && !layers.masked(id)), '机组无实际带载反馈 ' + id);
      dieselMW += p;
    }
    // 可达范围在平衡之后核对，以覆盖 V1.8 由参考机组承担平衡的情形。
    const checkUnitRanges = () => {
      if (!dead) for (const [id,range] of Object.entries(unitRanges)) {
        if (!layers.online(id) || layers.masked(id)) continue;
        const mw = units[id] ?? 0;
        // V1.11：配置 lowLoad 的机组允许低于可达下限（含空载）运行，时长另由 trackLowLoad 核对。
        if ((mw < range.minMW - eps && !lowLoadLimits.has(id)) || mw > range.maxMW + eps) {
          throw Object.assign(Error('柴发实发超出本断面可达范围 ' + id),
            {code:'UNIT_REACHABLE_RANGE_EXCEEDED',detail:{id,mw,...range}});
        }
      }
    };
    let gridMW = dead ? 0 : finite(supply.gridMW ?? 0,'公网');
    let pvMW = dead ? 0 : finite(supply.pvMW ?? 0,'光伏',0);
    let windMW = 0, hydroMW = 0;
    const renewableMW = supply.renewableMW;
    let renewables;
    if (renewableAvailableMW !== undefined || renewableMW !== undefined) {
      check(renewableAvailableMW !== undefined,'分源实际出力须配套提供分源可用功率');
      check(supply.pvMW === undefined || supply.pvMW === 0,'分源出力请使用 supply.renewableMW');
      if (renewableMW !== undefined) checkPowerMap(renewableMW,renewableKinds,'supply.renewableMW');
      renewables = Object.fromEntries(Object.entries(renewableAvailableMW).map(([id,resourceMW]) => {
        const kind = renewableKinds.get(id);
        const source = state.sources.find(s => s.id===id);
        const online = !dead && source.online;
        const actualMW = dead || !renewableMW || !Object.hasOwn(renewableMW,id) ? 0 : renewableMW[id];
        if (online ? actualMW>resourceMW+(config.balanceToleranceMW ?? 1e-8) : actualMW>0) {
          throw Object.assign(Error('分源实际出力超过在线可用功率 '+id),
            {code:'RENEWABLE_AVAILABILITY_EXCEEDED'});
        }
        if (kind==='pv') pvMW += actualMW;
        else if (kind==='wind') windMW += actualMW;
        else hydroMW += actualMW;
        return [id,{kind,resourceMW,actualMW,online,resourceUnavailable:resourceMW===0,offlineMW:online ? 0 : resourceMW,
          curtailedMW:online ? Math.max(0,resourceMW-actualMW) : 0}];
      }));
    }
    if (pvMW) check(state.sources.some(s => s.kind === 'pv' && s.online && !layers.masked(s.id)), '光伏出力缺在线源');
    const acAuxMW = dead ? 0 : finite(supply.acAuxMW ?? 0,'交流辅电',0);
    const lossMW = dead ? 0 : finite(supply.lossMW ?? 0,'网损',0);
    const storage = stores.map(s => {
      const cutoff = s.auxCutoffMWh ?? s.minMWh;
      const requested = finite(supply.dcAuxMW?.[s.id] ?? 0,'直流辅电',0);
      if (requested && config.requireExplicitAuxCutoff === true && s.auxCutoffMWh === undefined) {
        throw Object.assign(Error('直流辅电缺设备截止值 '+s.id),{code:'DC_AUX_CUTOFF_EVIDENCE_REQUIRED',detail:{storageId:s.id}});
      }
      const cutoffReached = ledger.energy(s.id) <= cutoff + 16 * Number.EPSILON * Math.max(1,cutoff);
      if (cutoffReached && requested > 0) {
        const previous = ledger.intervals.at(-1)?.storage.find(flow=>flow.id === s.id);
        if (!previous?.dcAuxRequestedMW || previous.dcAuxMW > 0) {
          finding('DC_AUX_CUTOFF',{storageId:s.id,requestedMW:requested,thresholdMWh:cutoff,
            cutoffSource:s.auxCutoffMWh === undefined ? 'legacy_ac_floor' : 'device_setting',
            action:'disconnect',required:'核对 UPS 转供和黑启动资格'});
        }
      }
      return {id:s.id, acMW:dead ? 0 : finite(supply.storageMW?.[s.id] ?? 0,s.id),
        dcAuxRequestedMW:requested,dcAuxMW:cutoffReached ? 0 : requested,
        // V1.5：并网态同样保留黑启动预留（GB/T 47850-2026 第 4.3 条）；孤网态已获储备放宽时按 minMWh。
        dischargeFloorMWh: policy.bs !== null && policy.ids.includes(s.id) &&
          (state.mode === 'G' || state.mode === 'I' && reserveRelease() !== true) ? policy.bs * s.baseMWh : s.minMWh,
        ...activeEfficiencies.get(s.id)};
    });
    // 并网态到预留下限后停止计划放电，差额按 balanceBy 由公网平衡；不由公网平衡时在账本处停算。
    if (state.mode === 'G') for (const row of storage) {
      const device = storageById.get(row.id);
      if (row.acMW > 0 && row.dischargeFloorMWh > device.minMWh &&
          ledger.energy(row.id) <= row.dischargeFloorMWh * (1 + 1e-12)) {
        const previous = ledger.intervals.at(-1)?.storage.find(flow => flow.id === row.id);
        if (!(previous?.reserveHeldMW > 0)) {
          finding('BLACKSTART_RESERVE_HELD',{storageId:row.id,heldMW:row.acMW,floorMWh:row.dischargeFloorMWh,
            balancedBy:supply.balanceBy ?? null});
        }
        row.reserveHeldMW = row.acMW;
        row.acMW = 0;
      }
    }
    const residual = loads.reduce((sum,g)=>sum+g.servedMW,acAuxMW+lossMW) - gridMW - pvMW - windMW - hydroMW - dieselMW -
      storage.reduce((sum,s)=>sum+s.acMW,0);
    if (!dead && supply.balanceBy != null) {
      if (supply.balanceBy === 'grid') gridMW += residual;
      else if (layers.units.has(supply.balanceBy)) {
        // V1.8：孤网中由参考机组承担平衡（如储能耗尽后的自动接管），出力仍受本断面可达范围约束。
        const id = supply.balanceBy;
        // V1.10：柴发黑启动步序中，已并机的黑启动机组同样可作平衡源。
        check(state.mode === 'I' && state.reference.kind === 'genset' && state.reference.id === id ||
          state.mode === 'B' && bsSource === 'genset' && bsGenset.unitId === id && layers.online(id),
          '平衡机组须为孤网的参考机组 ' + id);
        units = shareUnitChange(units, residual, id);
        if (!balanceProbe) for (const [unitId, mw] of Object.entries(units)) {
          check(mw >= -eps, '平衡后机组出力为负，须削减新能源或改由储能吸收 ' + unitId);
        }
        dieselMW += residual;
      } else {
        const s = storage.find(s => s.id === supply.balanceBy);
        check(s, '缺少平衡储能 ' + supply.balanceBy);
        s.acMW += residual;
      }
    }
    if (!balanceProbe) checkUnitRanges();
    for (const s of storage) {
      if (s.acMW) check(layers.validEss(s.id),'储能交流出力缺有效在线反馈 ' + s.id);
      const limit = stores.find(row => row.id === s.id);
      if (balanceProbe) continue;
      if (limit.dischargeMaxMW !== undefined) check(s.acMW <= limit.dischargeMaxMW + eps, '储能放电功率越界 ' + s.id);
      if (limit.chargeMaxMW !== undefined) check(-s.acMW <= limit.chargeMaxMW + eps, '储能充电功率越界 ' + s.id);
    }
    check(state.F, '实际参考源失效，等待接管或失电结论');
    if (state.mode === 'I' && state.reference.kind === 'genset')
      check(layers.online(state.reference.id) && !layers.masked(state.reference.id),'参考机组未有效带载');
    return {mode:state.mode,sourceMode:state.F,loads,gridMW,dieselMW,pvMW,acAuxMW,lossMW,storage,
      ...(slack ? {ensLossReductionMW:supply.ensLossReductionMW,ensAuxUnservedMW:supply.ensAuxUnservedMW} : {}),
      ...(renewables ? {windMW,hydroMW,renewables,
        renewableMW:Object.fromEntries(Object.entries(renewables).map(([id,x])=>[id,x.actualMW]))} : {}),
      network,actual:state,unitMW:units,unitRanges:{...unitRanges},step:step(),islandId,eventId:parent,quality:'validated'};
  }
  // V1.15：孤网功率平衡的派生动作。先不带越限核对算一遍断面；宿主给定的分配可行时原样返回。
  // 可控源为储能（[-充电上限, 放电上限]，充满时充电上限取 0）与在线机组（[minMW, maxMW]）。
  // 所需出力 R 高于上限之和为缺额，低于下限之和为盈余；其间由平衡源、其他储能、机组依次分担。
  function balancePlan(probe) {
    const bal = supply.balanceBy, tiny = 1e-9;
    const items = [];
    for (const row of probe.storage) {
      const dev = storageById.get(row.id), valid = layers.validEss(row.id), e = ledger.energy(row.id);
      const full = e >= dev.maxMWh - tiny, empty = row.id !== bal && e <= row.dischargeFloorMWh + tiny;
      items.push({id:row.id,kind:'ess',v:row.acMW,lo:!valid ? row.acMW : full ? 0 : -(dev.chargeMaxMW ?? Infinity),
        hi:!valid ? row.acMW : empty ? 0 : dev.dischargeMaxMW ?? Infinity,softLo:null});
    }
    for (const id of layers.units.keys()) {
      if (!layers.online(id) || layers.masked(id)) continue;
      const v = probe.unitMW[id] ?? 0, range = unitRanges[id];
      // V1.17：宿主未给出力（supply.unitMW 无此键）且可达范围已知的非平衡机组，由引擎按基荷分配。
      const auto = Boolean(range) && id !== bal && powerBalance.gensetLoadRatio !== null && !Object.hasOwn(supply.unitMW ?? {}, id);
      items.push({id,kind:'genset',v,lo:range ? range.minMW : id === bal ? 0 : v,hi:range ? range.maxMW : id === bal ? Infinity : v,
        softLo:range && lowLoadLimits.has(id) ? 0 : null,
        ...(auto ? {auto,baseMW:Math.max(range.minMW, powerBalance.gensetLoadRatio * range.maxMW)} : {})});
    }
    const sum = key => items.reduce((total,x) => total + x[key], 0);
    return {items,requiredMW:sum('v'),lowerMW:sum('lo'),upperMW:sum('hi'),
      violated:items.some(x => x.auto || x.v > x.hi + eps || x.v < (x.softLo ?? x.lo) - eps)};
  }
  const balanceNote = (code, key, detail) => {
    if (balanceState.noted.includes(code + '/' + key)) return;
    balanceState.noted.push(code + '/' + key);
    finding(code, detail);
  };
  // V1.16：引擎请求起动的机组按起动、暖机时长派生 U02、U03，READY 后以最近一次已知的可达范围派生 U04（并机，IE 中派生 F01）。
  function autoSequenceStep() {
    const ms = Math.round(now*60000);
    for (const id of [...balanceState.autoUnits]) {
      const unit = layers.units.get(id);
      if (!['STARTING','WARMING','READY','COOLDOWN'].includes(unit.phase)) {
        balanceState.autoUnits = balanceState.autoUnits.filter(x => x !== id);
        continue;
      }
      if (layers.masked(id)) continue;
      const due = key => Number.isSafeInteger(unit[key]) && ms - unit.sinceMs >= unit[key];
      const rule = unit.phase === 'STARTING' ? (due('startMs') ? 'U02' : null) : unit.phase === 'WARMING' ? (due('warmMs') ? 'U03' : null) :
        unit.phase === 'COOLDOWN' ? (due('coolMs') ? 'U07' : null) : 'U04';
      if (!rule) continue;
      const range = balanceState.knownRanges[id];
      if (rule === 'U04' && !range) {
        balanceNote('POWER_BALANCE_UNIT_RANGE_UNKNOWN', id, {unitId:id,required:'unitRanges'});
        continue;
      }
      seq++;
      sample = null;
      advance({id:'power-balance-' + rule + '@' + now + '/' + id, timeMin:now,
        actions:[{rule,id,actual:true,approved:true,token:'power-balance-' + seq + '-' + rule + '-' + id}],
        ...(rule === 'U04' ? {unitRanges:{[id]:range}} : {})});
      balanceState.actions.push({timeMin:now,type:{U02:'genset_started',U03:'genset_ready',U04:'genset_online',U07:'genset_off'}[rule],unitId:id});
      return true;
    }
    return false;
  }
  // 可起动的下一台机组：已停稳、未闭锁、满足最小停机时间与起动次数。次序取 gensetOrder，否则 startUnit 在前、其余按配置次序。
  // V1.18：已有引擎所起机组尚在起动过程中时不再起下一台。needRange 为真时要求可达范围已知（增机）。
  const startOrder = () => powerBalance.gensetOrder ?? [...new Set([...(config.startUnit ? [config.startUnit] : []), ...layers.units.keys()])];
  const nextStartUnit = (needRange = false) => {
    if (config.autoStartPermitted !== true) return null;
    if (balanceState.autoUnits.some(id => ['STARTING','WARMING','READY'].includes(layers.units.get(id).phase))) return null;
    const usable = id => {
      const unit = layers.units.get(id);
      return unit.phase === 'OFF' && !layers.masked(id) && Number.isSafeInteger(unit.minOffMs) &&
        Number.isSafeInteger(unit.offSinceMs) && Math.round(now*60000) - unit.offSinceMs >= unit.minOffMs &&
        (unit.maxAttempts == null || unit.attempts < unit.maxAttempts) && (!needRange || Boolean(balanceState.knownRanges[id]));
    };
    const pool = powerBalance.gensetCommit || !config.startUnit ? startOrder() : [config.startUnit];
    return pool.find(usable) ?? null;
  };
  // 令一台非参考机组退出：U05、U06 各占一帧，并移除其宿主出力键；冷却后的 U07 由 autoSequence 派生。
  function takeOffline(id, label) {
    const act = rule => ({rule,id,actual:true,approved:true,token:label + '-' + (seq+1) + '-' + rule + '-' + id});
    seq++;
    sample = null;
    advance({id:label + '-unload@' + now + '/' + id, timeMin:now, actions:[act('U05')],
      supply:{...supply,unitMW:Object.fromEntries(Object.entries(supply.unitMW ?? {}).filter(([unitId]) => unitId !== id))}});
    seq++;
    advance({id:label + '-open@' + now + '/' + id, timeMin:now, actions:[act('U06')]});
    if (powerBalance.autoSequence && !balanceState.autoUnits.includes(id)) balanceState.autoUnits.push(id);
  }
  // V1.18：按负荷增减机组台数，只在已有机组在线时评估（首台起动仍由 SOC 起机或功率缺额触发，末台退出仍由盈余退出与其保护条件决定）。
  // 增机：R 大于在线机组基荷上限之和。减机：退出起动次序最靠后的一台后，R 不大于其余机组基荷上限之和 × gensetStopRatio。
  function commitStep(plan) {
    const online = plan.items.filter(x => x.kind === 'genset');
    if (!online.length || online.some(x => !unitRanges[x.id])) return false;
    const base = x => Math.max(x.lo, powerBalance.gensetLoadRatio * x.hi);
    const baseMW = online.reduce((total,x) => total + base(x), 0);
    const detail = {requiredMW:plan.requiredMW,baseMW,onlineUnits:online.map(x => x.id)};
    if (plan.requiredMW > baseMW + eps) {
      const id = nextStartUnit(true);
      if (!id) return false;
      requestSocStart('power-commit-start-' + seq, id);
      if (layers.units.get(id).phase !== 'STARTING') return false;
      finding('POWER_BALANCE_GENSET_ADDED',{...detail,unitId:id});
      balanceState.actions.push({timeMin:now,type:'genset_add',...detail,unitId:id});
      return false;
    }
    const order = startOrder();
    const stoppable = online.filter(x => {
      const unit = layers.units.get(x.id);
      return x.auto && unit.phase === 'ONLINE' && !(layers.reference.kind === 'genset' && layers.reference.id === x.id) &&
        Number.isSafeInteger(unit.onSinceMs) && Math.round(now*60000) - unit.onSinceMs >= unit.minOnMs;
    }).sort((a,b) => order.indexOf(b.id) - order.indexOf(a.id));
    const stop = stoppable[0];
    if (!stop || online.length < 2) return false;
    const restMW = baseMW - base(stop);
    if (plan.requiredMW > powerBalance.gensetStopRatio * restMW + eps) return false;
    takeOffline(stop.id, 'power-commit');
    finding('POWER_BALANCE_GENSET_REMOVED',{...detail,unitId:stop.id,remainingBaseMW:restMW,stopRatio:powerBalance.gensetStopRatio});
    balanceState.actions.push({timeMin:now,type:'genset_remove',...detail,unitId:stop.id});
    return true;
  }
  // V1.16：负荷恢复。最深已切级的各组恢复后所需出力仍不超过可控源上限之和、无在线机组时参考储能 SOC 不低于 SOC_shed + ΔSOC，
  // 即派生 L02；T_rest 计时由首次 L02 起算，到期再次派生；其间条件失效派生 L03 复位。
  function autoRestoreStep(plan) {
    const pending = balanceState.restorePending;
    const shed = [...layers.loads.values()].filter(g => !g.served && g.stage > 0 && g.reasons.includes('SHED') && 'L' + g.stage === layers.L);
    const hostOnly = g => g.restoreHoldMin > 0 || g.coldLoadMW > 0 || g.restoreNeedsQ === true || g.restoreBatchId !== undefined;
    const eligible = shed.length > 0 && shed.every(g => g.reasons.every(r => ['SHED','WAIT_RESTORE'].includes(r)) && !layers.masked(g.id) && !hostOnly(g));
    const ids = shed.map(g => g.id).sort();
    const restoreMW = ids.reduce((total,id) => total + (demand[id] ?? 0), 0);
    const group = activeStores();
    const socOK = layers.onlineCount() > 0 || !group.length || soc(group) >= policy.shed + policy.delta;
    const ok = eligible && socOK && plan.requiredMW + restoreMW <= plan.upperMW + eps;
    const act = (rule, list) => ({rule,ids:list,actual:true,approved:true,token:'power-restore-' + seq + '-' + rule});
    if (pending && (!ok || pending.ids.join() !== ids.join())) {
      seq++;
      sample = null;
      advance({id:'power-restore-reset@' + now, timeMin:now, actions:[act('L03', pending.ids)]});
      balanceState.restorePending = null;
      return true;
    }
    // 有负荷因容量不足而未能恢复、备用机组已停稳时，补发起动请求（切负荷时机组尚在冷却的情形）。
    const startId = eligible && socOK && !ok ? nextStartUnit() : null;
    if (startId) requestSocStart('power-restore-start-' + seq, startId);
    if (!ok) return false;
    if (!Number.isSafeInteger(layers.restMs)) {
      balanceNote('POWER_BALANCE_RESTORE_UNAVAILABLE', 'restMs', {required:'config.restMs',ids});
      return false;
    }
    if (pending && now < pending.dueMin - eps) return false;
    seq++;
    sample = null;
    // V1.17（用户确认）：引擎派生的恢复只等 T_rest，不受“当步已减载或已恢复”的限制。
    waiveStepLock = true;
    try { advance({id:'power-restore@' + now, timeMin:now, actions:[act('L02', ids)]}); } finally { waiveStepLock = false; }
    if (!ids.every(id => layers.loads.get(id).served)) {
      balanceState.restorePending = {ids,dueMin:now + (pending ? Math.max(layers.restMs/60000, stepMin) : layers.restMs/60000)};
      return false;
    }
    balanceState.restorePending = null;
    const detail = {ids,restoredMW:restoreMW,requiredMW:plan.requiredMW + restoreMW,upperMW:Number.isFinite(plan.upperMW) ? plan.upperMW : null};
    finding('POWER_BALANCE_LOAD_RESTORED',detail);
    balanceState.actions.push({timeMin:now,type:'load_restored',...detail});
    return true;
  }
  // 派生动作引入的时间边界：机组起动与暖机到期、负荷恢复计时到期。
  function balanceDue(flows) {
    if (layers.mode !== 'I') return Infinity;
    // V1.18：机组补电到目标 SOC 的时刻。
    if (balanceInfo?.gensetCharge) {
      const {storageId,targetMWh} = balanceInfo.gensetCharge;
      const row = flows.storage.find(x => x.id === storageId);
      const rate = -row.acMW * storageEfficiencies(row,storageById.get(storageId)).chargeEfficiency - row.dcAuxMW;
      const due = rate > 0 ? now + 60 * (targetMWh - ledger.energy(storageId)) / rate : Infinity;
      if (due > now + eps) return Math.min(due, balanceDue0());
    }
    return balanceDue0();
  }
  function balanceDue0() {
    const dues = balanceState.autoUnits.map(id => layers.units.get(id)).map(unit =>
      unit.phase === 'STARTING' ? (unit.sinceMs + unit.startMs)/60000 : unit.phase === 'WARMING' ? (unit.sinceMs + unit.warmMs)/60000 :
        unit.phase === 'COOLDOWN' ? (unit.sinceMs + unit.coolMs)/60000 : NaN);
    if (balanceState.restorePending) dues.push(balanceState.restorePending.dueMin);
    return Math.min(Infinity, ...dues.filter(t => t > now + eps));
  }
  // 并网态由公网平衡：储能计划充放电越过功率上限、充满后仍充电或到下限后仍放电时，限到范围内，差额由公网承担。
  function gridClampedFlows() {
    let probe;
    balanceProbe = true;
    try { probe = injections(); } finally { balanceProbe = false; }
    const plan = balancePlan(probe);
    const changes = (plan?.items ?? []).filter(x => x.kind === 'ess')
      .map(x => ({id:x.id,fromMW:x.v,toMW:Math.min(x.hi, Math.max(x.lo, x.v))})).filter(x => Math.abs(x.toMW - x.fromMW) > eps);
    if (!changes.length) return injections();
    const saved = supply;
    supply = {...supply,storageMW:{...supply.storageMW,...Object.fromEntries(changes.map(x => [x.id,x.toMW]))}};
    try {
      const flows = injections();
      balanceInfo = {requiredMW:plan.requiredMW,lowerMW:plan.lowerMW,upperMW:Number.isFinite(plan.upperMW) ? plan.upperMW : null,
        balanceBy:'grid',curtailed:null,changes};
      return flows;
    } finally { supply = saved; }
  }
  function balancedFlows() {
    balanceInfo = null;
    if (!powerBalance) return injections();
    for (let guard = 0; guard < 6 + 2 * (layers.loads.size + layers.units.size); guard++) {
      if (layers.mode === 'G' && supply.balanceBy === 'grid') return gridClampedFlows();
      if (layers.mode !== 'I' || supply.balanceBy == null || supply.balanceBy === 'grid') {
        if (layers.mode !== 'I') balanceState.restorePending = null;
        return injections();
      }
      for (const [id,range] of Object.entries(unitRanges)) balanceState.knownRanges[id] = {...range};
      if (powerBalance.autoSequence && autoSequenceStep()) continue;
      let probe;
      balanceProbe = true;
      try { probe = injections(); } finally { balanceProbe = false; }
      const plan = balancePlan(probe);
      if (powerBalance.autoRestore && !(plan.requiredMW > plan.upperMW + eps) && autoRestoreStep(plan)) continue;
      if (powerBalance.gensetCommit && !(plan.requiredMW > plan.upperMW + eps) && commitStep(plan)) continue;
      if (!plan.violated) {
        balanceState.exitHeld = false;
        return injections();
      }
      const {items,requiredMW,lowerMW,upperMW} = plan;
      const base = {requiredMW,lowerMW,upperMW:Number.isFinite(upperMW) ? upperMW : null,balanceBy:supply.balanceBy};
      if (requiredMW > upperMW + eps) {
        // 缺额：按级切负荷到可控源上限以内；切尽仍不足即 L04，由其请求 M05。
        const deficitMW = requiredMW - upperMW;
        const served = [...layers.loads.values()].filter(g => g.stage > 0 && g.served);
        const stages = [...new Set(served.map(g => g.stage))].sort((a,b) => a-b);
        const actions = [], shedIds = [];
        let shedMW = 0;
        for (const stage of stages) {
          if (shedMW >= deficitMW - eps) break;
          const ids = served.filter(g => g.stage === stage).map(g => g.id);
          shedMW += ids.reduce((total,id) => total + probe.loads.find(row => row.id === id).servedMW, 0);
          shedIds.push(...ids);
          actions.push({rule:'L01',cause:'capacity',ids,approved:true,actual:true,token:'power-deficit-' + (seq+1) + '-L' + stage});
        }
        const blackout = shedMW < deficitMW - eps;
        if (blackout) actions.push({rule:'L04',approved:true,actual:true,token:'power-deficit-' + (seq+1) + '-L04'});
        seq++;
        sample = null;
        advance({id:'power-deficit@' + now, timeMin:now, actions});
        const detail = {...base,deficitMW,shedIds,shedMW,overloadPermitted:false};
        finding(blackout ? 'POWER_DEFICIT_BLACKOUT' : 'POWER_DEFICIT_LOAD_SHED',detail);
        balanceState.actions.push({timeMin:now,type:blackout ? 'blackout' : 'load_shed',...detail});
        // 切负荷之后再请求备用机组起动（用户确认的次序），沿用 SOC 起机的许可与重试。
        const startId = layers.mode === 'I' ? nextStartUnit() : null;
        if (startId) requestSocStart('power-deficit-start-' + seq, startId);
        continue;
      }
      let targetMW = requiredMW, curtailed = null;
      const overlay = {};
      if (requiredMW < lowerMW - eps) {
        const surplusMW = lowerMW - requiredMW;
        // 盈余：储能与机组下限已计入 lowerMW。先让非参考机组退出（须满足最小运行时间，且退出后不致缺额），再弃电。
        // V1.16 退出保护：无新能源时，其余可控源须带得动当前负荷，且储能可用电量够 coverHours 小时；可另设 SOC 下限。
        const loadMW = probe.loads.reduce((total,g) => total + g.servedMW, probe.acAuxMW + probe.lossMW);
        const essMW = items.filter(x => x.kind === 'ess').reduce((total,x) => total + x.hi, 0);
        const usableMWh = probe.storage.filter(row => layers.validEss(row.id)).reduce((total,row) =>
          total + Math.max(0, ledger.energy(row.id) - row.dischargeFloorMWh) * storageEfficiencies(row,storageById.get(row.id)).dischargeEfficiency, 0);
        const guard = powerBalance.exitGuard, socNow = soc(activeStores());
        const guardFor = x => {
          const otherMW = items.filter(y => y.kind === 'genset' && y.id !== x.id).reduce((total,y) => total + y.hi, 0);
          const needMWh = Math.max(0, loadMW - otherMW) * (guard.coverHours ?? 0);
          return {loadMW,capacityMW:Number.isFinite(essMW + otherMW) ? essMW + otherMW : null,usableMWh,needMWh,coverHours:guard.coverHours,
            minSoc:guard.minSoc,soc:socNow,
            ok:loadMW <= essMW + otherMW + eps && usableMWh + eps >= needMWh && (guard.minSoc === null || socNow === null || socNow >= guard.minSoc)};
        };
        const candidates = !powerBalance.gensetExit ? [] : items.filter(x => {
          const unit = layers.units.get(x.id);
          return x.kind === 'genset' && x.lo > eps && unit.phase === 'ONLINE' && unitRanges[x.id] &&
            !(layers.reference.kind === 'genset' && layers.reference.id === x.id) && x.id !== supply.balanceBy &&
            Number.isSafeInteger(unit.onSinceMs) && Math.round(now*60000) - unit.onSinceMs >= unit.minOnMs &&
            requiredMW <= upperMW - x.hi + eps;
        }).sort((a,b) => b.lo - a.lo || a.id.localeCompare(b.id,'en'));
        const exit = candidates.find(x => guardFor(x).ok);
        if (!exit && candidates.length && !balanceState.exitHeld) {
          balanceState.exitHeld = true;
          finding('POWER_SURPLUS_GENSET_EXIT_HELD',{...base,surplusMW,unitIds:candidates.map(x => x.id),guard:guardFor(candidates[0])});
        }
        if (exit) {
          balanceState.exitHeld = false;
          takeOffline(exit.id, 'power-surplus');
          const detail = {...base,surplusMW,unitId:exit.id,minMW:exit.lo,maxMW:exit.hi,guard:guardFor(exit)};
          finding('POWER_SURPLUS_GENSET_EXIT',detail);
          balanceState.actions.push({timeMin:now,type:'genset_exit',...detail});
          continue;
        }
        // V1.16：按优先级弃电。curtailOrder 中靠前者先弃（可写编号或类型），未列出的按 config.sources 的次序排在其后。
        const sourceIndex = id => config.sources.findIndex(row => row.id === id);
        const priority = id => {
          const listed = powerBalance.curtailOrder.findIndex(x => x === id || x === renewableKinds.get(id));
          return listed >= 0 ? listed : powerBalance.curtailOrder.length + sourceIndex(id);
        };
        const sources = probe.renewables ? Object.entries(probe.renewables).filter(([,x]) => x.actualMW > 0).map(([id,x]) => [id,x.actualMW])
          .sort((a,b) => priority(a[0]) - priority(b[0])) : probe.pvMW > 0 ? [['pv',probe.pvMW]] : [];
        const availableMW = sources.reduce((total,[,mw]) => total + mw, 0);
        if (surplusMW > availableMW + eps) {
          throw unresolved('POWER_SURPLUS_UNRESOLVED','孤网功率盈余不能由储能充电、机组降出力或退出、弃电消除',
            {...base,surplusMW,renewableMW:availableMW});
        }
        let left = surplusMW;
        curtailed = {};
        for (const [id,mw] of sources) {
          const cut = Math.min(left, mw);
          if (cut > 0) curtailed[id] = cut;
          left -= cut;
        }
        if (probe.renewables) overlay.renewableMW = {...supply.renewableMW,...Object.fromEntries(sources.map(([id,mw]) => [id,mw - (curtailed[id] ?? 0)]))};
        else overlay.pvMW = probe.pvMW - (curtailed.pv ?? 0);
        targetMW = lowerMW;
      }
      // 分担：各源先取宿主给定值并限在范围内（平衡源从 0 起，未给出力的机组从下限起）。
      // 差额为正时先由未给出力的机组带到经济负载率，再依次由平衡源、其他储能、参考机组、其他机组承担；为负时按后一次序下调。
      const clamp = (x, v) => Math.min(x.hi, Math.max(x.lo, v));
      const output = new Map(items.map(x => [x.id, clamp(x, x.id === supply.balanceBy || x.auto ? 0 : x.v)]));
      // V1.18 补电：平衡储能 SOC 低于 gensetChargeSoc 时，未给出力的机组保持在基荷上限，富余部分给平衡储能充电（不超过其充电上限）。
      const balancer = items.find(x => x.id === supply.balanceBy && x.kind === 'ess');
      const balancerDevice = balancer ? storageById.get(balancer.id) : null;
      const chargeTargetMWh = balancerDevice && powerBalance.gensetChargeSoc !== null && layers.validEss(balancer.id) ?
        powerBalance.gensetChargeSoc * balancerDevice.baseMWh : null;
      const charging = chargeTargetMWh !== null && ledger.energy(balancer.id) < chargeTargetMWh - 1e-9 && items.some(x => x.auto);
      const preload = () => {
        let rest = targetMW - [...output.values()].reduce((total,mw) => total + mw, 0) + (charging ? Math.max(0, -balancer.lo) : 0);
        for (const x of items.filter(x => x.auto).sort((a,b) => a.id.localeCompare(b.id,'en'))) {
          const take = Math.max(0, Math.min(rest, x.baseMW - output.get(x.id)));
          output.set(x.id, output.get(x.id) + take);
          rest -= take;
        }
      };
      preload();
      const rank = x => x.id === supply.balanceBy ? 0 : x.kind === 'ess' ? 1 :
        layers.reference.kind === 'genset' && layers.reference.id === x.id ? 2 : 3;
      const order = [...items].sort((a,b) => rank(a) - rank(b) || a.id.localeCompare(b.id,'en'));
      let rest = targetMW - [...output.values()].reduce((total,mw) => total + mw, 0);
      for (const x of order) {
        const take = rest > 0 ? Math.min(rest, x.hi - output.get(x.id)) : -Math.min(-rest, output.get(x.id) - x.lo);
        output.set(x.id, output.get(x.id) + take);
        rest -= take;
      }
      overlay.storageMW = {...supply.storageMW,...Object.fromEntries(items.filter(x => x.kind === 'ess').map(x => [x.id,output.get(x.id)]))};
      overlay.unitMW = {...supply.unitMW,...Object.fromEntries(items.filter(x => x.kind === 'genset').map(x => [x.id,output.get(x.id)]))};
      const changes = items.filter(x => x.id !== supply.balanceBy && Math.abs(output.get(x.id) - x.v) > eps).map(x => ({id:x.id,fromMW:x.v,toMW:output.get(x.id)}));
      const saved = supply;
      supply = {...supply,...overlay};
      try {
        const flows = injections();
        const chargeMW = charging ? Math.max(0, -output.get(balancer.id)) : 0;
        balanceInfo = {...base,curtailed,changes,
          ...(chargeMW > eps ? {gensetCharge:{storageId:balancer.id,chargeMW,targetMWh:chargeTargetMWh}} : {})};
        return flows;
      } finally { supply = saved; }
    }
    throw unresolved('POWER_BALANCE_UNRESOLVED','孤网功率平衡的派生动作未收敛');
  }
  // 弃电与再分配按连续时段汇总，时段开始时留痕。
  function trackBalance(startMin, end) {
    const hours = (end - startMin) / 60;
    const extend = (list, code, detail, energyMWh, mw) => {
      const last = list.at(-1);
      if (last && Math.abs(last.endMin - startMin) < eps) {
        last.endMin = end;
        if (energyMWh !== null) { last.energyMWh += energyMWh; last.maxMW = Math.max(last.maxMW, mw); }
      } else {
        list.push({startMin,endMin:end,...(energyMWh !== null ? {energyMWh,maxMW:mw} : {})});
        finding(code,detail);
      }
    };
    if (balanceInfo?.curtailed) {
      const mw = Object.values(balanceInfo.curtailed).reduce((total,x) => total + x, 0);
      for (const [id,x] of Object.entries(balanceInfo.curtailed))
        balanceState.curtailedBySourceMWh[id] = (balanceState.curtailedBySourceMWh[id] ?? 0) + x * hours;
      balanceState.curtailedMWh += mw * hours;
      const {changes, gensetCharge, ...detail} = balanceInfo;
      extend(balanceState.curtailmentEpisodes,'POWER_SURPLUS_CURTAILED',{...detail,curtailedMW:mw},mw * hours,mw);
    }
    if (balanceInfo?.changes.length) {
      const {curtailed, gensetCharge, ...detail} = balanceInfo;
      extend(balanceState.redispatchEpisodes,'POWER_BALANCE_REDISPATCH',detail,null,null);
    }
    if (balanceInfo?.gensetCharge) {
      const {chargeMW} = balanceInfo.gensetCharge;
      balanceState.gensetChargeMWh += chargeMW * hours;
      extend(balanceState.gensetChargeEpisodes,'POWER_BALANCE_GENSET_CHARGING',{...balanceInfo.gensetCharge,chargeToSoc:powerBalance.gensetChargeSoc},chargeMW * hours,chargeMW);
    }
  }
  // V1.11：机组当前是否耗油及其出力。暖机、同期待并、冷却按空载油耗；并网或带载按实发出力；
  // 启动中不计；失电后尚未重新确认在线的机组不计。
  function fuelBurn(id, unitMW) {
    const unit = layers.units.get(id);
    if (['WARMING','READY','COOLDOWN'].includes(unit.phase)) return {mw:0};
    if (['ONLINE','UNLOADING'].includes(unit.phase) && !unit.needsOnlineFeedback) return {mw:layers.online(id) ? unitMW?.[id] ?? 0 : 0};
    return null;
  }
  // V1.13：储油罐向日用油箱输油的条件：输油泵有电且储油罐有可用油量。V1.14：输油泵为独立电源（默认）时各运行方式下均有电，
  // 取自本岛母线时只在 G、I 下有电。
  // 条件成立时日用油箱保持在 holdL，机组耗油等效为从储油罐取用；不成立时机组只消耗日用油箱。
  const tankUsable = id => fuelState.tanks[id].levelL - fuelTanks.get(id).unusableL;
  const dayUsable = id => fuelState.dayTanks[id].levelL - fuelModels.get(id).dayTank.unusableL;
  const transferActive = tankId => (fuelTanks.get(tankId).transferSupply === 'independent' || ['G','I'].includes(layers.mode)) &&
    tankUsable(tankId) > fuelSnap;
  const drawsFromTank = id => !fuelModels.get(id).dayTank || transferActive(fuelModels.get(id).tankId);
  // 某油箱上正在耗油的机组；lph 为其中直接取自该油箱的合计油耗（L/h）。
  function tankBurn(tank, unitMW) {
    const burning = [];
    for (const id of tank.unitIds) {
      const burn = fuelBurn(id, unitMW);
      if (burn) burning.push({id,mw:burn.mw,lph:gensetFuel.fuelRate(fuelModels.get(id).curve, burn.mw),fromTank:drawsFromTank(id)});
    }
    return {burning,lph:burning.reduce((sum,row) => sum + (row.fromTank ? row.lph : 0), 0)};
  }
  const fuelSnap = 1e-9;
  function fuelBoundary(flows) {
    let due = Infinity;
    const until = (usable, rate, lowHours) => {
      if (!(rate > 0) || usable <= fuelSnap) return;
      for (const target of [0, ...(lowHours === null ? [] : [rate * lowHours])]) {
        const t = now + (usable - target) / rate * 60;
        if (t > now + eps) due = Math.min(due, t);
      }
    };
    for (const [id,tank] of fuelTanks) {
      const {burning,lph} = tankBurn(tank, flows.unitMW);
      until(tankUsable(id), lph, tank.lowHours);
      for (const row of burning) if (!row.fromTank) until(dayUsable(row.id), row.lph, fuelModels.get(row.id).dayTank.lowHours);
    }
    for (const [id,limit] of lowLoadLimits) {
      const st = lowLoadState[id];
      if (st && !st.exceeded && st.startMin + limit.maxMin > now + eps) due = Math.min(due, st.startMin + limit.maxMin);
    }
    return due;
  }
  function burnFuel(interval) {
    for (const [id,tank] of fuelTanks) {
      const st = fuelState.tanks[id];
      for (const row of tankBurn(tank, interval.unitMW).burning) {
        const used = row.lph * interval.durationHours;
        fuelState.units[row.id].consumedL += used; fuelState.units[row.id].runHours += interval.durationHours;
        if (row.fromTank) { st.levelL -= used; st.consumedL += used; continue; }
        const day = fuelState.dayTanks[row.id], floor = fuelModels.get(row.id).dayTank.unusableL;
        day.levelL -= used;
        if (Math.abs(day.levelL - floor) <= fuelSnap) day.levelL = floor;
        if (day.levelL < floor) {
          throw unresolved('GENSET_FUEL_OVERDRAWN','日用油箱可用油量已为负，区间未在油尽时刻截断',{unitId:row.id,levelL:day.levelL,unusableL:floor});
        }
      }
      if (Math.abs(st.levelL - tank.unusableL) <= fuelSnap) st.levelL = tank.unusableL;
      if (st.levelL < tank.unusableL) {
        throw unresolved('GENSET_FUEL_OVERDRAWN','可用油量已为负，区间未在油尽时刻截断',{tankId:id,levelL:st.levelL,unusableL:tank.unusableL});
      }
    }
  }
  // V1.13：输油条件成立时把低于 holdL 的日用油箱补到 holdL，储油罐不足时按机组配置次序补到用尽为止。不计输油泵流量与补油时间。
  function transferFuel() {
    for (const [id,m] of fuelModels) {
      if (!m.dayTank || !transferActive(m.tankId)) continue;
      const day = fuelState.dayTanks[id], st = fuelState.tanks[m.tankId];
      const moved = Math.min(m.dayTank.holdL - day.levelL, tankUsable(m.tankId));
      if (!(moved > fuelSnap)) continue;
      st.levelL -= moved; st.transferredL += moved;
      if (Math.abs(st.levelL - fuelTanks.get(m.tankId).unusableL) <= fuelSnap) st.levelL = fuelTanks.get(m.tankId).unusableL;
      day.levelL += moved; day.receivedL += moved;
      fuelEvents.push({timeMin:now,kind:'transfer',tankId:m.tankId,unitId:id,litres:moved});
    }
  }
  // 油量低于 lowHours（按当前合计油耗折算）时留痕一次，回到阈值以上后重新武装。储油罐用尽而日用油箱仍在供油时另留痕一次。
  function checkFuelLow(flows) {
    for (const [id,tank] of fuelTanks) {
      const {burning,lph} = tankBurn(tank, flows.unitMW), st = fuelState.tanks[id];
      const usable = Math.max(0, tankUsable(id));
      if (tank.lowHours !== null) {
        const drawing = burning.filter(row => row.fromTank);
        const hours = usable <= fuelSnap && burning.length ? 0 : !drawing.length ? Infinity : lph > 0 ? usable / lph : Infinity;
        const low = hours <= tank.lowHours + 1e-9;
        if (low && !st.low) {
          const detail = {tankId:id,unitIds:burning.map(row => row.id),levelL:st.levelL,usableL:usable,hours,lowHours:tank.lowHours,rateLph:lph};
          fuelEvents.push({timeMin:now,kind:'low',...detail});
          finding('GENSET_FUEL_LOW',detail);
        }
        st.low = low;
      }
      const onDayTanks = burning.filter(row => !row.fromTank);
      if (st.empty !== undefined) {
        const empty = usable <= fuelSnap;
        if (empty && !st.empty && onDayTanks.length) {
          const detail = {tankId:id,dayTanks:onDayTanks.map(row => ({unitId:row.id,usableL:Math.max(0,dayUsable(row.id)),rateLph:row.lph,
            hours:row.lph > 0 ? Math.max(0,dayUsable(row.id)) / row.lph : null}))};
          fuelEvents.push({timeMin:now,kind:'storage_empty',...detail});
          finding('FUEL_STORAGE_TANK_EMPTY',detail);
          st.empty = true;
        } else if (!empty) st.empty = false;
      }
      for (const row of onDayTanks) {
        const model = fuelModels.get(row.id).dayTank, day = fuelState.dayTanks[row.id];
        if (model.lowHours === null) continue;
        const left = Math.max(0, dayUsable(row.id)), hours = row.lph > 0 ? left / row.lph : Infinity;
        const low = hours <= model.lowHours + 1e-9;
        if (low && !day.low) {
          const detail = {unitId:row.id,tankId:id,levelL:day.levelL,usableL:left,hours,lowHours:model.lowHours,rateLph:row.lph};
          fuelEvents.push({timeMin:now,kind:'day_tank_low',...detail});
          finding('GENSET_DAY_TANK_LOW',detail);
        }
        day.low = low;
      }
      for (const row of burning) if (row.fromTank && fuelState.dayTanks[row.id]) fuelState.dayTanks[row.id].low = false;
    }
  }
  function applyRefuel(update) {
    check(update && typeof update === 'object' && !Array.isArray(update), '事件帧的 fuel 须为按油箱编号给出的映射');
    for (const [id,row] of Object.entries(update)) {
      // 储油罐与自带油箱按油箱编号；配置了日用油箱的机组，按机组编号即指其日用油箱。
      const dayModel = fuelModels.get(id)?.dayTank ?? null;
      const tank = dayModel ? null : fuelTanks.get(id);
      check(dayModel || tank, fuelModels.has(id) ? '机组 ' + id + ' 使用共用储油罐，加油须按储油罐编号 ' + fuelModels.get(id).tankId + ' 上报' :
        '未配置的油箱不能加油 ' + id);
      check(row && (row.addL === undefined) !== (row.levelL === undefined), '加油须给出 addL 或 levelL 之一 ' + id);
      const st = dayModel ? fuelState.dayTanks[id] : fuelState.tanks[id];
      const next = row.addL !== undefined ? st.levelL + finite(row.addL, id + ' fuel.addL', 0) : finite(row.levelL, id + ' fuel.levelL', 0);
      check(next <= (dayModel ?? tank).tankL + fuelSnap, '加油后油量超过油箱容积 ' + id);
      // levelL 为实测油位：高于账面值的部分计入加油量，低于账面值的部分计入耗油量（不分摊到机组）。
      if (next >= st.levelL) st.refuelledL += next - st.levelL;
      else if (dayModel) st.receivedL -= st.levelL - next; else st.consumedL += st.levelL - next;
      fuelEvents.push({timeMin:now,...(dayModel ? {unitId:id,dayTank:true} : {tankId:id}),
        kind:row.addL !== undefined ? 'refuel' : 'measured',fromL:st.levelL,toL:next});
      st.levelL = next;
    }
  }
  // V1.12：参考机组失去后，在线储能能否按稳态容量接管。所需出力 = 失去机组在上一区间的出力 + 该储能上一区间的交流出力；
  // 条件：放电功率上限不小于所需出力 ×（1 + reserveRatio），且能量高于有效放电下限。
  function essTakeoverPlan(lostIds) {
    if (!essTakeover) return null;
    essTakeoverUsed = true;
    const last = ledger.intervals.at(-1);
    if (!last || Math.abs(last.endMin - now) > eps) return {status:'unknown',detail:{reason:'NO_PRIOR_INTERVAL'}};
    const lostMW = lostIds.reduce((sum,id) => sum + (last.unitMW?.[id] ?? 0), 0);
    const tried = [];
    for (const id of essTakeover.storageIds) {
      const store = storageById.get(id), row = last.storage.find(x => x.id === id);
      if (!layers.referenceEssValid(id) || !row) { tried.push({storageId:id,reason:'NOT_ONLINE'}); continue; }
      const requiredMW = Math.max(0, lostMW + row.acMW);
      const floorMWh = row.dischargeFloorMWh ?? store.minMWh, energyMWh = ledger.energy(id);
      const detail = {storageId:id,lostUnitIds:lostIds,lostMW,storageMWBefore:row.acMW,requiredMW,dischargeMaxMW:store.dischargeMaxMW ?? null,
        reserveRatio:essTakeover.reserveRatio,energyMWh,floorMWh};
      if (!Number.isFinite(store.dischargeMaxMW)) { tried.push({storageId:id,reason:'DISCHARGE_LIMIT_UNKNOWN'}); continue; }
      if (store.dischargeMaxMW + eps < requiredMW * (1 + essTakeover.reserveRatio)) { tried.push({storageId:id,reason:'POWER_INSUFFICIENT',requiredMW}); continue; }
      if (!(energyMWh - floorMWh > 1e-9)) { tried.push({storageId:id,reason:'ENERGY_AT_FLOOR',energyMWh,floorMWh}); continue; }
      return {status:'takeover',storageId:id,detail};
    }
    return {status:tried.some(x => x.reason === 'DISCHARGE_LIMIT_UNKNOWN') ? 'unknown' : 'insufficient',detail:{lostUnitIds:lostIds,lostMW,tried}};
  }
  // 油尽：某油箱可用油量为零时，该油箱上正在耗油的机组一并派生 U10。其中含孤网参考机组时：配置 essTakeover 且储能可接管，
  // 由本帧稍后的 F09 接管；否则无其他在线机组按物理失电派生 M05，仍有其他在线机组则后续结论未知，停算。
  // 黑启动步序中的黑启动机组油尽，停算。
  function fuelExhausted() {
    // 断油的来源：储油罐（或自带油箱）用尽时其上没有日用油箱的在运机组；日用油箱用尽且得不到补油的在运机组。
    const dry = [];
    for (const [tankId,tank] of fuelTanks) {
      const burning = tankBurn(tank).burning;
      const direct = burning.filter(row => !fuelModels.get(row.id).dayTank).map(row => row.id);
      if (direct.length && tankUsable(tankId) <= fuelSnap) dry.push({source:tankId,unitIds:direct,levelL:fuelState.tanks[tankId].levelL,unusableL:tank.unusableL});
      for (const row of burning) {
        if (fuelModels.get(row.id).dayTank && !row.fromTank && dayUsable(row.id) <= fuelSnap) {
          dry.push({source:row.id + '/dayTank',unitIds:[row.id],levelL:fuelState.dayTanks[row.id].levelL,
            unusableL:fuelModels.get(row.id).dayTank.unusableL,storageTankId:tankId});
        }
      }
    }
    if (!dry.length) return false;
    const tripping = dry.flatMap(row => row.unitIds);
    const wasReference = layers.mode === 'I' && layers.reference.kind === 'genset' && tripping.includes(layers.reference.id);
    const others = [...layers.units.keys()].filter(other => !tripping.includes(other) && layers.online(other));
    const detail = {tankId:dry[0].source,unitIds:tripping,levelL:dry[0].levelL,unusableL:dry[0].unusableL,
      ...(dry.length > 1 || dry[0].storageTankId ? {sources:dry} : {}),mode:layers.mode,F:layers.F,wasReference};
    if (layers.mode === 'B' && bsSource === 'genset' && tripping.includes(bsGenset.unitId)) {
      throw unresolved('BLACKSTART_FUEL_EXHAUSTED','黑启动机组在步序中油尽，须由宿主按步序失败上报',detail);
    }
    const plan = wasReference ? essTakeoverPlan(tripping.filter(id => layers.online(id))) : null;
    const blackout = wasReference && plan?.status !== 'takeover';
    if (blackout && others.length) {
      throw unresolved('GENSET_FUEL_EXHAUSTED_UNRESOLVED','参考机组油尽，其余在线机组能否接管未知',
        {...detail,onlineGensets:others,...(plan ? {essTakeover:plan.detail} : {}),
          required:['F03/F05/F09 实际接管','facts.physicalBlackout']});
    }
    const unitMW = {...supply.unitMW};
    for (const id of tripping) delete unitMW[id];
    seq++;
    sample = null;
    for (const row of dry) fuelEvents.push({timeMin:now,kind:'exhausted',tankId:row.source,unitIds:row.unitIds,levelL:row.levelL});
    advance({id:'fuel-exhausted@' + now + '/' + dry.map(row => row.source).join('+'), timeMin:now,
      actions:tripping.map(id => ({rule:'U10',id,token:'fuel-exhausted-' + id + '-' + seq,actual:true})),
      ...(blackout ? {facts:{physicalBlackout:true}} : {}),supply:{...supply,unitMW}});
    finding('GENSET_FUEL_EXHAUSTED',{...detail,outcome:blackout ? 'M05' : wasReference ? 'F09' : 'U10'});
    return true;
  }
  // 低负荷时限：在线机组出力低于本断面可达下限（含空载）时计时，持续达到 lowLoad.maxMin 仍未回到下限以上即留痕。
  function trackLowLoad(flows) {
    for (const [id,limit] of lowLoadLimits) {
      const range = unitRanges[id];
      const below = layers.mode !== 'D' && layers.online(id) && range && (flows.unitMW[id] ?? 0) < range.minMW - eps;
      const st = lowLoadState[id];
      if (!below) {
        if (st) { lowLoadEpisodes.push({id,startMin:st.startMin,endMin:now,maxMin:limit.maxMin,exceeded:st.exceeded}); delete lowLoadState[id]; }
        continue;
      }
      if (!st) lowLoadState[id] = {startMin:now,exceeded:false};
      else if (!st.exceeded && now - st.startMin + eps >= limit.maxMin) {
        st.exceeded = true;
        finding('UNIT_LOW_LOAD_DURATION_EXCEEDED',{id,sinceMin:st.startMin,maxMin:limit.maxMin,mw:flows.unitMW[id] ?? 0,minMW:range.minMW});
      }
    }
  }
  const essK16 = () => recovery.dieselContinuation === true || (pvSince !== null && now-pvSince+eps >= bs.pvStableMin);
  // V1.10：各黑启动电源的就绪情况。储能路径沿用原判据：宿主 K11（recovery.k11Other）、黑启动能量预算、未退出。
  // 柴发路径：宿主 K11（recovery.k11Genset，含自启动电源、燃料与冷却、无闭锁）、机组未退出且处于可启动阶段、
  // 配置 minFuelHours 时燃料可用时长达标。柴发的 K16 以燃料可用时长代替光伏接续窗口。
  function bsCandidates() {
    return bsSourceOrder.map(kind => {
      if (kind === 'ess') {
        const s = storageById.get(bs.storageId);
        const energyOK = ledger.energy(s.id)-s.minMWh + eps >= bs.budgetMWh;
        const reported = recovery.k11Other === true;
        return {kind,id:s.id,reported,ready:reported && energyOK && !layers.masked(s.id),k16:essK16(),
          issue:energyOK ? null : 'BLACKSTART_RESERVE_INSUFFICIENT'};
      }
      const unit = layers.units.get(bsGenset.unitId);
      const reported = recovery.k11Genset === true;
      // V1.11：机组配置了燃料模型时，燃料可用时长由引擎按账面油量和 fuelBasisMW（缺省取当前必保负荷）折算。
      const fuelMeter = fuelModels.get(unit.id);
      if (fuelMeter && recovery.gensetFuelHours !== undefined) {
        throw unresolved('GENSET_FUEL_SOURCE_CONFLICT','机组已配置燃料模型，燃料可用时长由引擎折算，不接受 recovery.gensetFuelHours',
          {unitId:unit.id,reported:recovery.gensetFuelHours});
      }
      const fuelBasisMW = !fuelMeter ? null : bsGenset.fuelBasisMW ??
        [...layers.loads.values()].filter(g => g.stage === 0).reduce((sum, g) => sum + (demand[g.id] ?? 0), 0);
      // V1.12：共用储油罐时，分母另加同罐其他机组当前的油耗。
      const fuelTank = fuelMeter ? fuelTanks.get(fuelMeter.tankId) : null;
      const otherLph = !fuelTank ? 0 : tankBurn(fuelTank, supply.unitMW).burning.filter(row => row.id !== unit.id)
        .reduce((sum,row) => sum + row.lph, 0);
      const fuelLph = !fuelMeter ? null : gensetFuel.fuelRate(fuelMeter.curve, fuelBasisMW) + otherLph;
      // V1.13：有日用油箱时，可用油量 = 日用油箱 + 储油罐（黑启动成功、母线带电后恢复输油）；日用油箱本身无油则机组不能起动。
      const fuelDayL = fuelMeter?.dayTank ? Math.max(0, dayUsable(unit.id)) : null;
      const fuelUsableL = !fuelMeter ? null : Math.max(0, tankUsable(fuelTank.id)) + (fuelDayL ?? 0);
      const fuelHours = !fuelMeter ? recovery.gensetFuelHours : fuelDayL !== null && fuelDayL <= fuelSnap ? 0 :
        fuelLph > 0 ? fuelUsableL / fuelLph : fuelUsableL > 0 ? Infinity : 0;
      if (fuelHours !== undefined) finite(fuelHours === Infinity ? Number.MAX_VALUE : fuelHours,'recovery.gensetFuelHours',0);
      const fuelRequired = bsGenset.minFuelHours !== undefined;
      const fuelOK = fuelRequired ? fuelHours !== undefined && fuelHours + eps >= bsGenset.minFuelHours : true;
      const phaseOK = ['OFF','STARTING','WARMING','READY'].includes(unit.phase);
      const issue = layers.masked(unit.id) ? 'GENSET_OUTAGE_ACTIVE' : !phaseOK ? 'GENSET_STATE_UNCONFIRMED' :
        unit.phase === 'OFF' && unit.maxAttempts != null && unit.attempts >= unit.maxAttempts ? 'GENSET_START_ATTEMPTS_EXHAUSTED' :
        fuelRequired && fuelHours === undefined ? 'GENSET_FUEL_UNCONFIRMED' : !fuelOK ? 'GENSET_FUEL_INSUFFICIENT' : null;
      return {kind,id:unit.id,reported,ready:reported && issue === null,
        k16:(fuelRequired && fuelOK) || recovery.dieselContinuation === true,issue,
        detail:{unitPhase:unit.phase,fuelHours:fuelHours ?? null,minFuelHours:bsGenset.minFuelHours ?? null,
          ...(fuelMeter ? {fuelLevelL:fuelState.tanks[fuelTank.id].levelL,fuelBasisMW,
            ...(fuelTank.shared ? {fuelTankId:fuelTank.id,otherUnitsLph:otherLph} : {}),
            ...(fuelDayL !== null ? {fuelDayTankUsableL:fuelDayL} : {})} : {})}};
    });
  }
  function pvWindow() {
    const eligiblePV = renewableAvailableMW === undefined ? recovery.pvAvailableMW :
      pvResourceMW({renewableAvailableMW},renewableKinds,id =>
        layers.masked(id) || layers.sources.get(id)?.needsOnlineFeedback);
    if (!bsEss || layers.mode !== 'D' || !(eligiblePV >= k16Threshold().mw)) pvSince = null;
    else if (pvSince === null) pvSince = now;
  }
  function updateReserveEvidence(f, lostCandidates) {
    if (config.allowReserveRelease !== true) return;
    const {reserveRelease:requested, independentDieselK11:k11, independentDieselId,
      independentDieselPathIds = [], independentDieselStartEnergy} = f;
    for (const value of [requested,k11])
      check([true,false,null,undefined,'unknown'].includes(value),'储备放宽或 K11 事实无效');
    const eligible = id => layers.units.has(id) && !layers.masked(id) && layers.units.get(id).phase !== 'LOCKED';
    const candidate = independentDieselId ?? config.independentDieselId;
    if (requested === false || k11 === false) {
      reserveEvidence = {status:'denied',reason:requested === false ? 'RESERVE_RELEASE_DENIED' : 'K11_DENIED',timeMin:now,eventId:parent};
      return;
    }
    if (requested === true && k11 === true) {
      const candidates = candidate === undefined ? [...layers.units.keys()].filter(eligible) : [candidate];
      if (candidates.length !== 1 || !eligible(candidates[0]) || lostCandidates.has(candidates[0])) {
        reserveEvidence = {status:'unknown',reason:'K11_CANDIDATE_UNCONFIRMED',candidateIds:candidates,timeMin:now,eventId:parent};
        return;
      }
      check(Array.isArray(independentDieselPathIds) && independentDieselPathIds.every(id=>layers.switches.has(id)),
        'K11 路径须关联实际开关');
      if (independentDieselStartEnergy !== undefined) {
        const {storageId,minMWh} = independentDieselStartEnergy ?? {};
        check(Number.isFinite(minMWh) && stores.some(s => s.id === storageId && minMWh > 0 && minMWh <= s.maxMWh),
          'K11 启动储能或最小能量无效');
      }
      reserveEvidence = {status:'approved',candidateId:candidates[0],timeMin:now,eventId:parent,
        paths:independentDieselPathIds.map(id=>({id,closed:layers.switches.get(id).closed})),
        startEnergy:independentDieselStartEnergy};
    } else if (requested !== undefined || k11 !== undefined) {
      reserveEvidence = {status:'unknown',reason:'K11_NOT_PROVIDED',timeMin:now,eventId:parent};
    }
    if (reserveEvidence.status !== 'approved') return;
    const {candidateId,paths,startEnergy} = reserveEvidence;
    const reason = !eligible(candidateId) || lostCandidates.has(candidateId) ? 'K11_CANDIDATE_NO_LONGER_AVAILABLE' :
      paths.some(({id,closed})=>layers.masked(id) || layers.switches.get(id).closed !== closed) ? 'K11_PATH_CHANGED' :
      startEnergy && ledger.energy(startEnergy.storageId) <= startEnergy.minMWh + 1e-13 ? 'K11_START_ENERGY_UNCONFIRMED' : null;
    if (reason) {
      reserveEvidence = {status:'unknown',reason,candidateId,timeMin:now,eventId:parent};
      finding('RESERVE_RELEASE_REVIEW_REQUIRED',reserveEvidence);
    }
  }
  function applyScheduledSettings(frame) {
    const context = {islandId,timeMin:now,eventId:parent,source_class:frame.source_class ?? 'synthetic_derived'};
    const efficiencies = frame.storageEfficiencies;
    const updates = [];
    if (efficiencies !== undefined) {
      if (!efficiencies || typeof efficiencies !== 'object' || Array.isArray(efficiencies)) {
        throw unresolved('INVALID_STORAGE_EFFICIENCY_CHANGE','充放电效率设置须为按设备标识组织的对象');
      }
      for (const [id, values] of Object.entries(efficiencies).sort(([left],[right])=>left.localeCompare(right,'en'))) {
        const store = storageById.get(id);
        const chargeEfficiency = values?.chargeEfficiency;
        const dischargeEfficiency = values?.dischargeEfficiency;
        if (!store || ![chargeEfficiency,dischargeEfficiency].every(value => Number.isFinite(value) && value > 0 && value <= 1)) {
          throw unresolved('INVALID_STORAGE_EFFICIENCY_CHANGE','储能设备或充放电效率设置无效',{storageId:id});
        }
        updates.push({id,chargeEfficiency,dischargeEfficiency});
      }
    }
    if (frame.loadStages !== undefined) {
      const changes = layers.setLoadStages(frame.loadStages, {timeMs:Math.round(now*60000),mode:layers.mode});
      if (changes.length) loadStageChanges.push({...context,changes});
    }
    for (const {id,...values} of updates) {
      const before = activeEfficiencies.get(id) ?? storageEfficiencies({},storageById.get(id));
      activeEfficiencies.set(id,values);
      if (!isDeepStrictEqual(before,values)) efficiencyChanges.push({...context,storageId:id,before,after:values});
    }
  }
  function advance(frame) {
    parent = frame?.id ?? 'timer@' + now;
    const oldPvAvailability = pvAvailability;
    const oldOnlinePv = pvAvailability ? onlinePv() : null;
    if (frame?.renewableAvailableMW !== undefined) {
      checkPowerMap(frame.renewableAvailableMW,renewableKinds,'renewableAvailableMW',true);
      renewableAvailableMW = frame.renewableAvailableMW;
    }
    if (frame?.pvAvailability !== undefined) pvAvailability = frame.pvAvailability;
    if (frame?.fuel !== undefined) { applyRefuel(frame.fuel); if (hasDayTanks) transferFuel(); }
    const f = frame?.facts ?? {};
    const before = summary();
    const hadNetwork = network != null;
    // K05 T_stab：记录帧前 PCC 位置与退出状态，用于识别本帧本侧合闸和外侧恢复可用的起算时刻。
    const pccClosedAtStart = pccClosed(), pccMaskedAtStart = pccId !== undefined && layers.masked(pccId);
    if (f.gridAvailable !== undefined) check(typeof f.gridAvailable === 'boolean', 'facts.gridAvailable 须为布尔值');
    // V1.9：装置回传的当前保护定值区（切区收讫）。
    if (f.settingGroup !== undefined) {
      check(settingPolicy && typeof f.settingGroup === 'string' && f.settingGroup.trim(),
        'facts.settingGroup 须为定值区名称，并需配置 config.settingGroups');
      activeSettingGroup = f.settingGroup;
    }
    if (frame) snap('S_PRE');
    if (frame?.network !== undefined) network = frame.network;
    if (frame?.powerFlowResult !== undefined) {
      const pf = frame.powerFlowResult;
      if (!(pf && pf.islandId === islandId && pf.timeMin === now && pf.eventId === parent &&
        (pf.stepId ?? null) === (frame.bsFeedback?.stepId ?? null))) {
        throw unresolved('POWERFLOW_SECTION_MISMATCH','潮流回传的岛、时刻、事件或步号不匹配',
          {expected:{islandId,timeMin:now,eventId:parent,stepId:frame.bsFeedback?.stepId ?? null},
            reported:{islandId:pf?.islandId,timeMin:pf?.timeMin,eventId:pf?.eventId,stepId:pf?.stepId ?? null}});
      }
      check(typeof pf.converged === 'boolean' && typeof pf.solver === 'string' && pf.solver.trim() &&
        Number.isInteger(pf.iterations) && pf.iterations > 0 && Array.isArray(pf.violations),
        '潮流回传缺少求解状态、迭代次数或限值校核');
      if (pf.converged) {
        for (const v of pf.violations) {
          check(typeof v?.element === 'string' && ['voltage_pu','loading_pct'].includes(v.quantity) &&
            Number.isFinite(v.value) && Number.isFinite(v.limit), '潮流越限记录无效');
        }
        verifiedPowerFlowPoints.push({timeMin:now,eventId:parent,stepId:pf.stepId ?? null,solver:pf.solver});
        for (const v of pf.violations) finding('NETWORK_LIMIT_VIOLATION',{...v,solver:pf.solver,stepId:pf.stepId ?? null});
      } else {
        const detail = {solver:pf.solver,iterations:pf.iterations,stepId:pf.stepId ?? null};
        if (!frame.bsFeedback) throw unresolved('POWERFLOW_NOT_CONVERGED','普通运行点潮流未收敛',detail);
        finding('POWERFLOW_NOT_CONVERGED',detail);
      }
      if (frame.bsFeedback) {
        const powerflow = frame.bsFeedback.powerflow === false ? false :
          (pf.converged ? pf.violations.length === 0 : null);
        frame = {...frame,bsFeedback:{...frame.bsFeedback,powerflow}};
      }
    }
    if (frame?.recovery) applyRecovery(frame.recovery);
    // 恢复类事实只在 D 中使用，进入 D 时整体替换，因此只在 D 中核对时效。
    if (model.state === 'D') expireRecovery();
    // The incoming interval already closed at this time. Record S_PRE first,
    // then apply settings before the same-time load action guards run.
    if (hasScheduledChange(frame)) applyScheduledSettings(frame);
    if (sample && model.state === 'I') {
      model.send('fsm.soc',{socSeq:seq,...sample,socBs:policy.bs,socShed:policy.shed,deltaSoc:policy.delta});
      check(model.context.socSampleValid, model.context.socIssue);
    }
    const actions = frame?.actions ?? [];
    // P1：同刻修复／复归先于新故障处理，使新故障保留。U09 排在 X04 之后，以便同帧先解除掩码再复归。
    const rank = id => id === 'X04' ? 0 : id === 'U09' ? 0.5 : ['X01','U10','U08'].includes(id) ? 1 :
      id.startsWith('X') || (id.startsWith('U') && !['U01','U05'].includes(id)) || id === 'F08' ? 2 : 3;
    const sorted = [...actions].sort((a,b)=>rank(a.rule)-rank(b.rule) ||
      (rank(a.rule) !== 3 ? (a.id ?? '').localeCompare(b.id ?? '') || a.rule.localeCompare(b.rule) : 0));
    const intermediate = frame?.snapshots ?? [];
    // 原始快照截在退出已生效、同刻并机和快控尚未生效的位置。
    const onlineTrips = new Set(actions.filter(a => a.rule === 'U10' && layers.online(a.id)).map(a => a.id));
    const trippedUnitIds = [];
    const lostReserveCandidates = new Set();
    for (const a of sorted.filter(a => rank(a.rule) <= 1)) {
      const res = applyLayer(a);
      if (a.rule === 'U10' && res.status === 'committed' && onlineTrips.has(a.id)) trippedUnitIds.push(a.id);
      if (['U08','U10'].includes(a.rule) && res.status === 'committed') lostReserveCandidates.add(a.id);
    }
    if (trippedUnitIds.length && ['G','I'].includes(before.mode) && (hadNetwork || network) &&
        !intermediate.some(s => s.kind === 'S_RAW')) {
      // 不用事件末网络或未确认的机端开关位置补原始断面。缺口单列，稳态区间照常核账。
      const sources = Array.isArray(network?.sc?.sources) ? network.sc.sources : [];
      const mappedBreakers = sources.filter(s => s && trippedUnitIds.includes(s.id) && s.breakerId);
      const unknownBreaker = mappedBreakers.some(s => layers.switches.get(s.breakerId)?.closed !== false);
      // F08 退出和 U06 分闸可能是第二个独立退出，也可能是后续控制；普通同刻反馈未标阶段。
      const stagedExit = actions.some(a => a.rule.startsWith('X') || a.rule === 'U06' ||
        (a.rule === 'F08' && a.online === false));
      if (!layers.F || !network || frame.network !== undefined || stagedExit || unknownBreaker) {
        finding('TRIP_RAW_EVIDENCE_REQUIRED',{trippedUnitIds,required:'snapshots.S_RAW.actual/network'});
      } else {
        snap('S_RAW',{trippedUnitIds,preControlSupply:structuredClone(supply)});
      }
    }
    for (const a of sorted.filter(a => rank(a.rule) === 2)) {
      const res = applyLayer(a);
      if (a.rule === 'U06' && res.status === 'committed') lostReserveCandidates.add(a.id);
    }
    if (pccId !== undefined) {
      if (layers.masked(pccId) || f.gridLost === true) gridAvailability = {status:'unavailable'};
      else if (gridAvailability.status !== 'available' && (pccMaskedAtStart || f.gridAvailable === true))
        gridAvailability = {status:'available',sinceMin:now};
    }
    // K11 含“合格黑启动源”。黑启动储能处于故障／检修退出时，先前或同帧上报的许可均无效，修复后须重新上报。
    if (bsEss && model.state === 'D' && layers.masked(bs.storageId) && recovery.k11Other === true) {
      overrideRecovery('k11Other',false);
      finding('BLACKSTART_PERMIT_INVALIDATED',{storageId:bs.storageId,outages:[...layers.masks.get(bs.storageId)].sort()});
    }
    // V1.10：黑启动机组处于故障或检修退出时，已上报的柴发 K11 同样失效。
    if (bsGenset && model.state === 'D' && layers.masked(bsGenset.unitId) && recovery.k11Genset === true) {
      overrideRecovery('k11Genset',false);
      finding('BLACKSTART_PERMIT_INVALIDATED',{unitId:bsGenset.unitId,outages:[...layers.masks.get(bsGenset.unitId)].sort()});
    }
    if (pvAvailability) {
      const present = onlinePv();
      const pvCount = [...renewableKinds.values()].filter(k=>k==='pv').length;
      const partial = present.length>0 && present.length<pvCount;
      const changed = oldOnlinePv && !isDeepStrictEqual(oldOnlinePv,present);
      const fresh = pvAvailability.timeMin===now && (pvAvailability.basis==='online' ||
        pvAvailability.mw===0 || pvAvailability.mw!==oldPvAvailability?.mw);
      const aggregateNeedsRefresh = pvAvailability.basis!=='resource' && pvCount>1 && present.length>0 && changed && !fresh;
      if (aggregateNeedsRefresh || partial && pvAvailability.basis==='resource' && pvAvailability.mw>0) {
        throw Object.assign(Error('光伏在线集合变化或资源总量包含离线设备，请核对该时刻在线总量或提供分源曲线'),
          {code:'PV_AGGREGATE_OUTAGE_REVIEW_REQUIRED',detail:{previousOnlinePvIds:oldOnlinePv,onlinePvIds:present,
            lastSampleMin:pvAvailability.timeMin,availableMW:pvAvailability.mw,basis:pvAvailability.basis ?? 'online'}});
      }
    }
    const previouslyReleased = reserveRelease() === true;
    updateReserveEvidence(f,lostReserveCandidates);
    if (frame?.unitRanges || actions.some(a=>['U04','U05','U06','U10'].includes(a.rule))) {
      const committed = transitions.filter(t=>t.timeMin === now && t.eventId === parent &&
        t.status === 'committed').map(t=>t.action).filter(Boolean);
      applyUnitRanges(unitRanges,committed,frame?.unitRanges,id=>layers.units.has(id));
    }
    for (const obs of intermediate) {
      check(['S_RAW','S_FAST'].includes(obs.kind) && obs.actual && obs.mode && obs.sourceMode,
        '瞬间及快切后快照须提供该阶段的实况');
      snap(obs.kind,{actual:obs.actual,mode:obs.mode,sourceMode:obs.sourceMode,network:obs.network ?? null});
    }
    let m05 = f.physicalBlackout === true;
    const capacityActions = sorted.filter(a => a.rule === 'L01' && a.cause === 'capacity');
    // 同刻反馈的数组顺序不代表工艺次序。按当前在供组逐级补切；
    // 显式指明目标的反馈优先，未指定组的反馈可匹配剩余的下一阶段。
    function applyCapacityCuts() {
      const pending = [...capacityActions].sort((a,b)=>a.token.localeCompare(b.token));
      while (pending.length) {
        const served = [...layers.loads.values()].filter(g=>g.served && g.stage > 0);
        const stage = Math.min(...served.map(g=>g.stage));
        let index = pending.findIndex(a=>Array.isArray(a.ids) && a.ids.length &&
          a.ids.every(id=>layers.loads.get(id)?.stage === stage));
        if (index < 0) index = pending.findIndex(a=>!a.ids);
        applyLayer(pending.splice(Math.max(index,0),1)[0],frame?.demandMW ? {...demand,...frame.demandMW} : demand);
      }
    }
    if (sorted.some(a => a.rule === 'L04') && !m05) {
      applyCapacityCuts();
      for (const a of sorted.filter(a => a.rule === 'L04')) if (applyLayer(a).request === 'M05') m05 = true;
    }
    const islandMode = model.state;
    const ready = {};
    let bsSelection = null;
    if (islandMode === 'G' && f.plannedIslandComplete === true && f.gridLost !== true && f.plannedIslandDenied !== true) {
      // V1.3 方案 A：K15 含 SOC≥SOC_isl；启用黑启动预留时 SOC_isl 须高于 SOC_bs 加桥接能量。
      const islandSoc = soc(activeStores());
      if (policy.isl == null) {
        if (policy.bs !== null) throw unresolved('SOC_ISL_REQUIRED','启用黑启动预留的项目须配置 soc.isl 才能核对计划离网',
          {socBs:policy.bs});
      } else if (islandSoc === null) {
        throw unresolved('PLAN_ISLAND_SOC_UNKNOWN','计划离网时参考储能组 SOC 不可得',{socIsl:policy.isl});
      } else if (islandSoc < policy.isl) {
        throw unresolved('PLAN_ISLAND_SOC_INSUFFICIENT','计划离网时参考储能组最小 SOC 低于 SOC_isl',
          {soc:islandSoc,socIsl:policy.isl,socBs:policy.bs});
      }
    }
    if (islandMode === 'G' && f.plannedIslandDenied === true) {
      if (f.plannedIslandComplete === true && f.gridLost !== true) {
        throw Object.assign(Error('同帧计划离网既被拒绝又已完成'), {code:'PLAN_EVIDENCE_CONFLICT'});
      }
      finding('PLAN_BLOCKED','已确认计划离网被阻塞，实际失网另行判定');
    }
    if (islandMode === 'G' && f.gridLost === true) {
      let transfer = f.fastTransfer;
      if (frame.transferEvidence) {
        const evidence=frame.transferEvidence;
        const profile = {renewableAvailableMW,pvAvailableMW:pvAvailability?.mw,...frame.transferProfile,
          timeMin:now,demandMW:{...demand,...frame.demandMW},
          acAuxMW:frame.transferProfile?.acAuxMW ?? frame.supply?.acAuxMW,
          lossMW:frame.transferProfile?.lossMW ?? frame.supply?.lossMW,
          unitRanges,storageLimits:Object.fromEntries(stores.map(s=>[s.id,s]))};
        const result = assessTransfer(evidence,layers.snapshot(),profile,ledger.intervals.at(-1));
        transferChecks.push({timeMin:now,eventId:parent,...result,
          evidence:{timeMin:evidence.timeMin ?? now,source:evidence.source ?? null,
            validFromMin:evidence.validFromMin ?? now,validUntilMin:evidence.validUntilMin ?? now,
            association:evidence.timeMin === undefined ? 'event_frame' : 'timestamped'}});
        if (result.status === 'supplied_with_violation') finding('TRANSFER_PERMISSION_VIOLATION',result.reason);
        if (result.status === 'supplied_permission_unknown') finding('TRANSFER_PERMISSION_UNKNOWN',result.reason);
        if (result.feasible === null) {
          throw Object.assign(Error('失网接管断面未决'),{code:result.reason,detail:result.detail ?? result.status});
        }
        if (transfer != null && transfer !== result.feasible) {
          throw Object.assign(Error('接管输入与计算证据冲突'),{code:'CONFLICTING_TRANSFER_FACTS'});
        }
        transfer = result.feasible;
      }
      if (typeof transfer !== 'boolean') {
        throw unresolved('GRID_LOSS_TRANSFER_UNRESOLVED','失网后能否即时保供未知，缺 fastTransfer 或 transferEvidence',
          {fastTransfer:f.fastTransfer ?? null,transferEvidence:frame.transferEvidence !== undefined});
      }
      ready.M01 = transfer;
      ready.M03 = !transfer;
    }
    ready.M02 = f.plannedIslandComplete;
    ready.M04 = f.resyncComplete;
    ready.M05 = m05;
    ready.M06 = f.deadBusGridComplete ?? recovery.deadBusGridComplete;
    ready.M10 = f.abortAndGridComplete;
    if (bs && islandMode === 'D') {
      // V1.5：运行人员复位后，清除本次停电内的黑启动尝试计数与重试间隔。
      if (recovery.blackstartRetryReset === true) {
        finding('BLACKSTART_RETRY_RESET',{attempts:bsAttempts,lastFailureMin:lastBsFailureMin});
        bsAttempts = 0;
        lastBsFailureMin = null;
        overrideRecovery('blackstartRetryReset',false);
      }
      pvWindow();
      // V1.5：M09 的“经有时间间隔的重试许可”——失败后须满足最小间隔，且同一次停电内尝试次数不超过上限。
      const retryDueMin = lastBsFailureMin === null ? null : lastBsFailureMin + retryPolicy.minIntervalMin;
      const retryOK = (retryDueMin === null || now + eps >= retryDueMin) && bsAttempts < retryPolicy.maxAttempts;
      const candidates = bsCandidates();
      // V1.10：按 sourcePriority 选取已就绪的黑启动电源；受控停机后须同时满足该电源的 K16。
      const usable = candidates.filter(c => c.ready && retryOK);
      const chosen = usable.find(c => !model.context.controlledShutdown || c.k16) ?? usable[0] ?? null;
      bsSelection = chosen;
      ready.M07 = chosen !== null;
      if (bsEss) {
        const s = storageById.get(bs.storageId);
        const energyOK = ledger.energy(s.id)-s.minMWh + eps >= bs.budgetMWh;
        if (model.context.controlledShutdown) {
          const threshold = k16Threshold();
          if (threshold.basis === 'configured' && threshold.mw + eps < threshold.essentialMW &&
              !findingsSinceD('K16_THRESHOLD_BELOW_ESSENTIAL_LOAD').length) {
            finding('K16_THRESHOLD_BELOW_ESSENTIAL_LOAD',{requiredPvMW:threshold.mw,essentialMW:threshold.essentialMW});
          }
        }
        if (recovery.k11Other && !energyOK && !findings.some(x => x.code === 'BLACKSTART_RESERVE_INSUFFICIENT'))
          finding('BLACKSTART_RESERVE_INSUFFICIENT',{availableMWh:ledger.energy(s.id)-s.minMWh,budgetMWh:bs.budgetMWh});
      }
    }
    const k16 = bsSelection ? bsSelection.k16 : essK16();
    if (frame?.bsFeedback) check(sequence && layers.mode === 'B','当前无活动黑启动步骤');
    if (sequence && (frame?.bsFeedback || bsStatus?.nextDue_s != null && now*60+eps >= bsStatus.nextDue_s)) {
      const previous = sequence.result();
      bsStatus = sequence.update(now*60, frame?.bsFeedback ?? {});
      steps.push({timeMin:now,...bsStatus});
      Object.assign(ready, bsStatus.ready);
      if (bsStatus.bsStepQuality === 'unresolved') finding(bsStatus.reason,bsStatus.stepId);
      if (bsStatus.notice) finding(bsStatus.notice,{stepId:bsStatus.stepId,feedbackStepId:frame?.bsFeedback?.stepId ?? null});
      if (frame?.service?.length) {
        check(previous.stepId === frame.bsFeedback?.stepId && ['WAIT','EXECUTE'].includes(previous.phase) &&
          frame.bsFeedback.actionComplete === true && (bsStatus.completedStepId === previous.stepId ||
          ['HOLD','CHECK'].includes(bsStatus.phase) || bsStatus.phase === 'FAILED' && bsStatus.reason.endsWith('_FAILED') &&
          !['SOURCE_OR_AUX_FAILED','ACTION_FAILED'].includes(bsStatus.reason)), '缺少本步实际送电反馈');
        for (const id of frame.service) layers.setServed(id,true,'WAIT_RESTORE');
        // V1.10：柴发黑启动分批带载，单批投入的负荷超过机组允许的突加负荷时留痕（只核稳态值，不核频率、电压暂态）。
        if (bsSource === 'genset' && bsGenset.maxLoadStepMW !== undefined) {
          const current = frame.demandMW ? {...demand,...frame.demandMW} : demand;
          const stepMW = frame.service.reduce((sum,id) => sum + (current[id] ?? 0),0);
          if (stepMW > bsGenset.maxLoadStepMW + eps) {
            finding('BLACKSTART_LOAD_STEP_EXCEEDED',{unitId:bsGenset.unitId,stepId:frame.bsFeedback.stepId,loadIds:[...frame.service],
              stepMW,maxLoadStepMW:bsGenset.maxLoadStepMW});
          }
        }
      }
    }
    const bsEdge = sample && model.context.bsEdge && islandMode === 'I';
    // V1.11：F04 与 F03 同为机组接替参考。F04 的机组此刻处于 READY，合闸与接替在本帧稍后一并提交。
    const f03 = actions.find(a => a.rule === 'F03' || a.rule === 'F04');
    const canTransfer = f03?.actual === true && f03.approved === true && !layers.masked(f03.id) &&
      (f03.rule === 'F03' ? layers.online(f03.id) : layers.F === 'IE' && layers.units.get(f03.id)?.phase === 'READY');
    const f03Ready = canTransfer || layers.F === 'IG' || (layers.onlineCount() ? f.f03Ready : false);
    const released = reserveRelease();
    const currentSoc = soc(activeStores());
    const protectedSocReached = previouslyReleased && islandMode === 'I' && policy.bs !== null && currentSoc !== null && currentSoc <= policy.bs;
    if ((bsEdge || protectedSocReached) && !m05 && ready.M04 !== true && released === null && !canTransfer && layers.F !== 'IG') {
      throw unresolved('RESERVE_RELEASE_UNRESOLVED','独立柴发 K11 储备放宽资格待核',
        {...reserveEvidence,required:['reserveRelease','independentDieselK11']});
    }
    if (bsEdge && !m05 && ready.M04 !== true && released === false &&
        !(f03Ready === false || canTransfer || layers.F === 'IG')) {
      throw unresolved('GENSET_TRANSFER_UNRESOLVED','储备边沿处在线柴发能否按 F03 连续接管未知',
        {f03Ready:f03Ready ?? null,onlineGensets:[...layers.units.keys()].filter(id => layers.online(id))});
    }
    ready.M11 = Boolean(bsEdge);
    const guard = {ready, socSeq:seq, f03Ready, reserveRelease:released, k16,
      gridRestorePriority:f.gridRestorePriority ?? recovery.gridRestorePriority,
      abortBlackstartAllowed:config.allowAbortBlackstart === true,bsStepQuality:bsStatus?.bsStepQuality};
    if (islandMode === 'B' && ready.M09 === true && ready.M10 === true &&
        !(model.context.projectType === 'grid_tied' && config.allowAbortBlackstart === true)) {
      // V1.3 中可提交的 M10 优先于 M09。项目不允许中止时 M10 不能提交，转入 D 会把带电母线记为失电。
      throw unresolved('BLACKSTART_EXIT_CONFLICT','同一帧既确认黑启动失败又确认已由公网复电，请按实际先后拆分事件',
        {stepId:bsStatus?.stepId ?? null,reason:bsStatus?.reason ?? null});
    }
    let dispatchPermit = null, reconnection = null;
    model.send('fsm.evaluate',guard,target => {
      if (target === 'G') {
        checkGrid(frame?.reference);
        checkGridStable(pccClosedAtStart);
        reconnection = reconnectionRecord(islandMode, f);
      }
      if (target === 'I') checkIslandPcc(islandMode === 'G' && f.gridLost !== true && ready.M02 === true);
      // V1.10：柴发黑启动完成后由该机组提供参考（IG）；储能须经 F05 另行转为构网。
      if (target === 'I' && islandMode === 'B' && bsSource === 'genset' &&
          !(frame?.reference?.kind === 'genset' && frame.reference.id === bsGenset.unitId)) {
        throw unresolved('BLACKSTART_REFERENCE_MISMATCH','柴发黑启动的末步须以该机组为孤网参考',
          {required:{kind:'genset',id:bsGenset.unitId},reported:frame?.reference ?? null});
      }
      if (target === 'B') checkIslandPcc(false,'B');
      // G→I 中 M01 在 SCXML 中先于 M02；只有计划离网（M02）与各条转并网路径需要调度许可。
      const permitRule = target === 'G' ? {I:'M04',D:'M06',B:'M10'}[islandMode] :
        target === 'I' && islandMode === 'G' && ready.M01 !== true ? 'M02' : null;
      if (permitRule) dispatchPermit = checkDispatchPermit(permitRule, f);
      layers.setMode(target,frame?.reference);
    });
    const modeChanged = islandMode !== model.state;
    if (modeChanged) {
      const transition = model.context.lastTransition;
      if (dispatchPermit) usedDispatchPermits.push(dispatchPermit.id);
      record(transition,before,summary(),{status:'committed',guards:guard,
        ...(dispatchPermit ? {dispatchPermit} : {}),
        ...(reconnection ? {reconnection} : {}),
        ...(transition === 'M07' && bsGenset ? {blackstartSource:{kind:bsSelection.kind,id:bsSelection.id}} : {}),
        ...(transition === 'M11' ? {reasonCodes:['CONTROLLED_SHUTDOWN']} : {})});
      if (model.state === 'B') {
        bsSource = bsSelection.kind;
        sequence = new BlackstartSequence(bsSource === 'genset' ? bsGenset.steps : bs.steps,now*60,blackstartOptions());
        bsStatus = sequence.result();
      } else { sequence = null; bsStatus = null; bsSource = null; }
      if (model.state !== 'I') {
        if (islandMode === 'I') lastReserveEvidence = reserveEvidence;
        reserveEvidence = initialReserveEvidence();
      }
      if (model.state === 'D') {
        applyRecovery(frame?.recovery,true);
        // 每次黑启动失败后都需重报重试许可。
        if (islandMode === 'B') {
          overrideRecovery('k11Other',false);
          if (bsGenset) overrideRecovery('k11Genset',false);
        }
      }
      // V1.5：黑启动尝试计数按“同一次停电”统计；由 G/I 新失电或恢复带电时清零。
      if (model.state === 'B') bsAttempts++;
      if (model.state === 'D' && islandMode === 'B') lastBsFailureMin = now;
      if (model.state === 'D' && ['G','I'].includes(islandMode) || ['G','I'].includes(model.state) && ['D','B'].includes(islandMode)) {
        bsAttempts = 0;
        lastBsFailureMin = null;
      }
      // V1.5：GB/T 33589-2026 第 10.3.2 条，转离网前宜先将交换有功降至最大交换功率的 5% 以内（“宜”，只留痕）。
      const lastInterval = ledger.intervals.at(-1);
      if (transition === 'M02' && pccLimits && lastInterval?.mode === 'G') {
        const limitMW = pccLimits.islandPreadjustRatio * Math.max(pccLimits.maxExportMW, pccLimits.maxImportMW);
        if (Math.abs(lastInterval.gridMW) > limitMW + (config.balanceToleranceMW ?? 1e-8)) {
          finding('PLAN_ISLAND_EXCHANGE_NOT_PREADJUSTED',{gridMW:lastInterval.gridMW,limitMW,
            ratio:pccLimits.islandPreadjustRatio});
        }
      }
      pvWindow();
    }
    // M07 on_fail：保持 D 时记录原因。仅在宿主已上报 K11、本次仍未进入 B 且原因变化时留痕。
    const reportedSources = bs && islandMode === 'D' && model.state === 'D' ? bsCandidates().filter(c => c.reported) : [];
    if (reportedSources.length) {
      const gridRestorePriority = f.gridRestorePriority ?? recovery.gridRestorePriority;
      const retryDueMin = lastBsFailureMin === null ? null : lastBsFailureMin + retryPolicy.minIntervalMin;
      // 已上报的电源都不可用时，按次序给出第一条的原因；有可用电源时再看重试、复电优先与 K16。
      const available = reportedSources.filter(c => c.ready);
      const sourceIssue = available.length ? null : reportedSources.find(c => c.issue)?.issue ?? null;
      const k16Pending = model.context.controlledShutdown && !available.some(c => c.k16);
      const reason = sourceIssue ? sourceIssue :
        bsAttempts >= retryPolicy.maxAttempts ? 'RETRY_LIMIT_REACHED' :
        retryDueMin !== null && now + eps < retryDueMin ? 'RETRY_INTERVAL_PENDING' :
        model.context.projectType === 'grid_tied' && !(ready.M06 === false && gridRestorePriority === false) ? 'GRID_RESTORE_PRIORITY' :
        k16Pending ? 'K16_WINDOW_PENDING' : null;
      const last = findingsSinceD('BLACKSTART_WAITING').at(-1);
      if (reason && last?.detail.reason !== reason) {
        const threshold = reason === 'K16_WINDOW_PENDING' && bsEss ? k16Threshold() : null;
        const gensetState = reportedSources.find(c => c.kind === 'genset');
        finding('BLACKSTART_WAITING',{reason,
          ...(reason.startsWith('GENSET_') || reason === 'K16_WINDOW_PENDING' && gensetState ?
            {unitId:gensetState.id,...gensetState.detail} : {}),
          ...(reason === 'RETRY_LIMIT_REACHED' ? {attempts:bsAttempts,maxAttempts:retryPolicy.maxAttempts,
            required:'recovery.blackstartRetryReset'} : {}),
          ...(reason === 'RETRY_INTERVAL_PENDING' ? {retryDueMin} : {}),
          ...(reason === 'GRID_RESTORE_PRIORITY' ? {M06:ready.M06 ?? null,gridRestorePriority:gridRestorePriority ?? null} : {}),
          ...(threshold ? {pvSinceMin:pvSince,windowDueMin:pvSince === null ? null : pvSince+bs.pvStableMin,
            dieselContinuation:recovery.dieselContinuation ?? null,k16ThresholdMW:threshold.mw,k16Basis:threshold.basis,
            essentialMW:threshold.essentialMW} : {})});
      }
    }
    if (!sorted.some(a=>a.rule === 'L04')) applyCapacityCuts();
    for (const a of sorted.filter(a => rank(a.rule) === 3 && a.rule !== 'L04' && !capacityActions.includes(a))) {
      if (a.rule === 'L01' && a.cause === 'soc' && a.socSeq === undefined) applyLayer({...a,socSeq:seq});
      else {
        // V1.11 K14（简化）：F04 提交帧须给出该机组的可达范围；接替后的稳态出力由断面平衡后的范围核对把关。
        if (a.rule === 'F04' && a.actual === true && a.approved === true && !Object.hasOwn(frame?.unitRanges ?? {},a.id)) {
          throw unresolved('F04_RANGE_REQUIRED','F04 提交帧须给出接替机组的可达出力范围',{id:a.id,required:'unitRanges'});
        }
        const outcome=applyLayer(a);
        if (a.rule === 'U05' && outcome.status === 'committed' && !Object.hasOwn(frame?.unitRanges ?? {},a.id))
          applyUnitRanges(unitRanges,[a],null,id=>layers.units.has(id));
      }
    }
    // V1.9：非计划离网时，把失网前最后一个并网区间算出的 EDO 预案与本帧的实际结果对照（IEEE Std 2030.7-2017 第 6.1 条）。
    if (edoPolicy && islandMode === 'G' && f.gridLost === true && modeChanged && lastEdo) {
      const rule = model.context.lastTransition;
      const actualShed = transitions.filter(t => t.timeMin === now && t.eventId === parent && t.rule === 'L01' &&
        t.status === 'committed').flatMap(t => t.ids ?? []).sort();
      const survivable = ['ride_through','shed_required'].includes(lastEdo.status);
      const differences = [...(survivable !== (rule === 'M01') ? ['TRANSFER_RESULT'] : []),
        ...(rule === 'M01' && survivable && !isDeepStrictEqual(actualShed,lastEdo.shedLoadIds) ? ['SHED_GROUPS'] : [])];
      const outcome = {timeMin:now,eventId:parent,rule,planned:lastEdo,actual:{islanded:rule === 'M01',shedLoadIds:actualShed},
        consistent:differences.length === 0,differences};
      edoOutcomes.push(outcome);
      if (differences.length) finding('EDO_OUTCOME_DIFFERS',{rule,differences,plannedStatus:lastEdo.status,
        plannedShedLoadIds:lastEdo.shedLoadIds,actualShedLoadIds:actualShed});
    }
    if (modeChanged && islandMode === 'G') lastEdo = null;
    const socShedDue = sample && model.state === 'I' && model.context.shedEdge &&
      !layers.onlineCount() && !actions.some(a => a.rule === 'L01') &&
      [...layers.loads.values()].some(g=>g.stage > 0 && g.served);
    if (socShedDue && config.autoShedPermitted === true) {
      applyLayer({rule:'L01',actual:true,approved:true,cause:'soc',token:'soc-shed-'+seq,socSeq:seq});
    } else if (socShedDue && layers.shedStep !== step()) {
      // 下穿时刻由能量积分得出，宿主通常无法预先在该时刻放置 L01；未处置的边沿不再复用，须留痕。
      finding('SOC_SHED_EDGE_UNACTED',{socSeq:seq,soc:sample.socNow,threshold:policy.shed,
        required:'config.autoShedPermitted 或该时刻的 L01(cause=soc)'});
    }
    let triedPendingStart = false;
    if (pendingGensetStart) {
      const currentSoc = soc(activeStores());
      if (layers.mode !== 'I' || layers.onlineCount() !== 0 || layers.units.get(pendingGensetStart.id)?.phase !== 'OFF' ||
          currentSoc === null || currentSoc > policy.start) {
        pendingGensetStart = null;
      } else if (pendingGensetStart.timeMin <= now+eps) {
        pendingGensetStart = null;
        triedPendingStart = true;
        requestSocStart('soc-start-guard-retry-'+seq);
      }
    }
    // V1.3：由 G 入孤网时 SOC 已在 SOC_start 处或以下，同样按 K13 申请启机，不等待不存在的下穿。
    const enteredBelowStart = modeChanged && islandMode === 'G' && model.state === 'I' && policy.start != null &&
      (soc(activeStores()) ?? Infinity) <= policy.start;
    if (!options.suppressSocStart && !triedPendingStart && config.startUnit && enteredBelowStart &&
        layers.onlineCount() === 0) {
      requestSocStart('soc-start-entry-'+seq);
    } else if (!options.suppressSocStart && !triedPendingStart && config.startUnit && sample && sample.socPrev > policy.start && sample.socNow <= policy.start &&
        layers.mode === 'I' && layers.onlineCount() === 0) {
      requestSocStart('soc-start-'+seq);
    }
    if (frame?.service?.length && islandMode === 'B') check(frame.bsFeedback,'缺少本步实际送电反馈');
    if (frame?.service?.length && islandMode !== 'B') {
      check(modeChanged && model.context.lastTransition === 'M06', '缺少直接复电的实际送电依据');
      for (const g of frame.service) layers.setServed(g,true,'WAIT_RESTORE');
    }
    if (frame?.supply) supply = structuredClone(frame.supply);
    if (frame?.demandMW) Object.assign(demand,frame.demandMW);
    if (layers.mode === 'I') checkIslandPcc();
    if (layers.mode === 'B') checkIslandPcc(false,'B');
    if (layers.mode === 'G') checkGrid(layers.reference);
    // V1.12：参考机组失去且宿主未给出接管或失电结论时，配置 essTakeover 的项目按稳态容量派生 F09，由储能构网接管。
    let essPlan = null;
    if (layers.mode === 'I' && !layers.F && layers.reference.kind === 'genset' && essTakeover) {
      const lostId = layers.reference.id;
      const last = ledger.intervals.at(-1);
      const lostIds = [...layers.units.keys()].filter(id => !layers.online(id) && (last?.unitMW?.[id] ?? 0) > 0 || id === lostId);
      essPlan = essTakeoverPlan([...new Set(lostIds)]);
      if (essPlan.status === 'takeover') {
        applyLayer({rule:'F09',id:essPlan.storageId,token:'reference-lost-f09-' + seq,actual:true,approved:true});
        const unitMW = {...supply.unitMW}, storageMW = {...supply.storageMW};
        for (const id of lostIds) delete unitMW[id];
        delete storageMW[essPlan.storageId];
        supply = {...supply,unitMW,storageMW,balanceBy:essPlan.storageId};
        // V1.13：参考由机组变为储能后短路容量下降，配置了定值区的项目在此给出接管后要求的定值区。
        const requiredGroup = settingPolicy ? settingPolicy.required[layers.F] ?? settingPolicy.required.I : undefined;
        finding('REFERENCE_GENSET_LOST_STORAGE_TAKEOVER',{reference:{kind:'genset',id:lostId},...essPlan.detail,F:layers.F,
          ...(requiredGroup !== undefined ? {requiredSettingGroup:requiredGroup,activeSettingGroup,
            settingGroupSwitchRequired:activeSettingGroup !== requiredGroup,
            ...(settingPolicy.autoSwitch ? {autoSwitch:true} : {})} : {})});
      }
    }
    // 孤网参考源跳闸或退出后，若本帧既无 F03/F05/F09 接管也无 M05 失电事实，稳态断面无法成立。
    if (layers.mode === 'I' && !layers.F) {
      throw unresolved('REFERENCE_SOURCE_LOST','孤网参考源已失效，缺少接管或物理失电结论',
        {reference:{...layers.reference},required:['F03/F04/F05/F09 实际接管','facts.physicalBlackout'],
          ...(essPlan ? {essTakeover:essPlan.detail} : {})});
    }
    if (frame || modeChanged) {
      const fields = hasLoadPF ? {loadInjections:[...layers.loads.values()].map(g => loadInjection(g))} : {};
      snap(islandMode === 'B' || model.state === 'B' ? 'S_BS' : 'S_STEADY',fields);
    }
    if (bsStatus?.bsStepQuality === 'unresolved') throw unresolved(bsStatus.reason,bsStatus.reason,bsStatus.stepId);
    if (layers.mode === 'I') check(layers.F, '缺少有效的本地参考源');
    if (layers.mode === 'I' && f.reserveAdequate === false) {
      finding('DEGRADED_RESERVE','有效孤网参考仍在，备用容量低于要求');
    }
  }
  // 本区间若止于某个 SOC 阈值的解析时刻，记下该阈值。时间轴很长时 now+minutes 的舍入会让区间末 SOC
  // 与阈值差约 1e-12，取整后可能仍在阈值之上，下穿边沿要拖到下一个边界才出现。采样时把这种差值吸附到阈值。
  let socTarget = null, carriedSoc = null;
  const socSnapTol = 1e-9;
  function nextTime(flows) {
    let end = Math.min(endMin,events[cursor]?.timeMin ?? Infinity,selectiveClock?.(now).nextMin ?? (step()+1)*stepMin,
      approvalTimes.find(t=>t > now) ?? Infinity,pendingGensetStart?.timeMin ?? Infinity);
    const windowDue = pvSince === null ? null : pvSince + bs.pvStableMin;
    const retryDue = layers.mode === 'D' && lastBsFailureMin !== null ? lastBsFailureMin + retryPolicy.minIntervalMin : null;
    for (const due of [windowDue,retryDue,bsStatus?.nextDue_s == null ? null : bsStatus.nextDue_s/60]) {
      if (due != null && due > now+eps) end = Math.min(end,due);
    }
    // V1.7：以上为自然边界（整步、事件、终点与各计时到期），以下为能量积分得出的解析边界。
    const natural = end;
    socTarget = null;
    if (layers.mode === 'I') for (const s of activeStores()) {
      const flow = flows.storage.find(row=>row.id === s.id);
      const {chargeEfficiency,dischargeEfficiency} = storageEfficiencies(flow,s);
      const drop = flow.acMW >= 0 ? flow.acMW/dischargeEfficiency + flow.dcAuxMW :
        flow.acMW*chargeEfficiency + flow.dcAuxMW;
      if (!drop) continue;
      const targets = drop > 0 ? [policy.start,policy.shed,policy.bs] :
        [policy.shed+policy.delta,policy.bs === null ? null : policy.bs+policy.delta];
      for (const t of targets) if (t != null) {
        const minutes = 60*(ledger.energy(s.id)-t*s.baseMWh)/drop;
        if (minutes > eps && now+minutes < end) { end = now+minutes; socTarget = {endMin:end,soc:t}; }
      }
    }
    if (reserveEvidence.status === 'approved' && reserveEvidence.startEnergy) {
      const {storageId,minMWh} = reserveEvidence.startEnergy;
      const s = stores.find(row => row.id === storageId);
      const flow = flows.storage.find(row => row.id === storageId);
      const {chargeEfficiency,dischargeEfficiency} = storageEfficiencies(flow,s);
      const drop = flow.acMW >= 0 ? flow.acMW/dischargeEfficiency + flow.dcAuxMW :
        flow.acMW*chargeEfficiency + flow.dcAuxMW;
      const minutes = 60*(ledger.energy(storageId)-minMWh)/drop;
      if (drop > 0 && minutes > eps) end = Math.min(end,now+minutes);
    }
    // V1.7：解析边界与相邻自然边界只差浮点舍入（不足 eps）时取自然边界，
    // 避免 7.9999999999999964 一类的转换时刻、退化区间和缺供量的数值残差。
    if (natural - end < eps) end = natural;
    const external = events[cursor]?.timeMin;
    return external !== undefined && Math.abs(end-external) < eps ? external : end;
  }
  // A probe can end mid-interval. In that case keep the preceding natural boundary.
  const saveAt = planning && Math.max(planning.saved?.now ?? 0, events.at(-1)?.timeMin ?? 0,
    Math.floor(endMin / stepMin) * stepMin);
  try {
    while (true) {
      // 仅观察自然边界，不能为了保存检查点而新增 SOC 样本、改写启机 token。
      // 请求落在区间中间时保留其前一自然断面；注入新事件的分支从那里前推到精确时刻。
      let checkpoint;
      if (checkpointTimes.some(t=>t >= now)) checkpoint = saveCheckpoint();
      if (checkpointTimes.includes(now)) checkpoints.set(now,checkpoint);
      if (captureBoundary && now === endMin) endCheckpoint = checkpoint ?? saveCheckpoint();
      if (planning && now === saveAt) planning.saved = saveCheckpoint(true);
      const frame = events[cursor]?.timeMin === now ? events[cursor++] : null;
      advance(frame);
      if (now >= endMin) break;
      if (hasDayTanks) transferFuel();
      if (fuelModels.size) while (fuelExhausted());
      let flows = balancedFlows();
      const instant = instantSocSample(flows);
      if (instant) {
        // V1.3：同一时刻另占新帧号送瞬时样本，使入孤网后的 M11、F03 判定或 SOC 减载在区间积分前完成。
        seq++;
        sample = instant;
        const f03Ready = frame?.facts?.f03Ready;
        advance({id:'soc-instant@' + now, timeMin:now, ...(f03Ready === undefined ? {} : {facts:{f03Ready}})});
        flows = balancedFlows();
      }
      // V1.7：平衡储能到放电下限后停止交流输出（soc_policy.enforcement）。无在线机组可接管即物理失电，
      // 同一时刻另占新帧号派生 M05 转入 D 继续核账；有在线机组时接管结论未知，停算待宿主给出 F03 或失电事实。
      // V1.8：有在线机组时按简化 K14 自动判定：可达出力之和足够即 F03 接管并由参考机组平衡，不足即 M05；
      // 规则关闭或缺可达范围时仍停算。
      const exhausted = exhaustedBalance(flows);
      if (exhausted) {
        const takeover = layers.onlineCount() ? unitTakeover(flows, exhausted) : null;
        if (takeover && ['disabled','unknown'].includes(takeover.status)) {
          throw unresolved('STORAGE_EXHAUSTED_TRANSFER_UNRESOLVED','平衡储能已到放电下限，在线机组能否接管未知',
            {...exhausted,...takeover.detail,takeoverRule:takeover.status === 'disabled' ? 'disabled' : 'enabled',
              required:[...(takeover.status === 'unknown' ? ['unitRanges'] : []),'F03 实际接管','facts.physicalBlackout']});
        }
        if (takeover) takeoverRuleUsed = true;
        seq++;
        sample = null;
        const eventId = 'storage-exhausted@' + now;
        if (takeover?.status === 'takeover') {
          const f03 = layers.reference.kind === 'genset' ? [] :
            [{rule:'F03',id:takeover.reference,token:'storage-exhausted-f03-' + seq,actual:true,approved:true}];
          advance({id:eventId, timeMin:now, ...(f03.length ? {actions:f03} : {}),
            supply:{...supply,storageMW:{...supply.storageMW,[exhausted.storageId]:0},unitMW:takeover.unitMW,
              balanceBy:takeover.reference}});
          finding('STORAGE_EXHAUSTED_GENSET_TAKEOVER',{...exhausted,...takeover.detail});
        } else {
          advance({id:eventId, timeMin:now, facts:{physicalBlackout:true}});
          finding('STORAGE_EXHAUSTED_BLACKOUT',{...exhausted,
            reason:takeover ? 'UNIT_CAPACITY_INSUFFICIENT' : 'NO_ONLINE_UNIT',...takeover?.detail});
        }
        flows = balancedFlows();
      }
      const group = activeStores();
      const prev = carriedSoc && carriedSoc.ids === group.map(s=>s.id).join('|') ? carriedSoc.soc : soc(group);
      carriedSoc = null;
      const groupEnergy = () => group.reduce((sum,s)=>sum+ledger.energy(s.id),0);
      const startEnergy = groupEnergy();
      if (lowLoadLimits.size) trackLowLoad(flows);
      if (fuelModels.size) checkFuelLow(flows);
      let end = nextTime(flows);
      if (fuelModels.size || lowLoadLimits.size) end = Math.min(end, fuelBoundary(flows));
      if (powerBalance) end = Math.min(end, balanceDue(flows));
      check(end > now,'同刻事件未收敛');
      try { ledger.append({...flows,startMin:now,endMin:end}, false); }
      catch (err) {
        // V1.5：并网态预留已到下限、而平衡源仍是该储能时，不能由公网补足，按预留下限停算。
        if (err.code === 'ENERGY_BOUNDARY' && err.timeMin <= now+eps && flows.mode === 'G' &&
            flows.storage.find(row => row.id === err.id)?.dischargeFloorMWh === err.limitMWh &&
            err.limitMWh > storageById.get(err.id).minMWh) {
          throw unresolved('BLACKSTART_RESERVE_FLOOR','并网态黑启动预留已到下限，平衡源仍为该储能',
            {storageId:err.id,floorMWh:err.limitMWh,balanceBy:supply.balanceBy ?? null});
        }
        if (err.code !== 'ENERGY_BOUNDARY' || err.timeMin <= now+eps || err.timeMin >= end) throw err;
        end = err.timeMin;
        ledger.append({...flows,startMin:now,endMin:end}, false);
      }
      if (fuelModels.size) burnFuel(ledger.intervals.at(-1));
      if (powerBalance) trackBalance(now, end);
      if (pccLimits && flows.mode === 'G') checkPccExchange(ledger.intervals.at(-1));
      if (reservePolicy || edoPolicy || settingPolicy) checkIeeeInterval(flows, ledger.intervals.at(-1));
      let current = soc(group);
      if (socTarget && socTarget.endMin === end && current !== null && current !== socTarget.soc &&
          Math.abs(current-socTarget.soc) <= socSnapTol) {
        current = socTarget.soc;
        carriedSoc = {ids:group.map(s=>s.id).join('|'),soc:current};
      }
      if (checkpoint && checkpointTimes.some(t=>t > now && t < end)) checkpoints.set(now,checkpoint);
      const netAC = flows.storage.reduce((sum,s)=> sum + (group.some(g=>g.id === s.id) ? s.acMW : 0),0);
      sample = model.state === 'I' && group.length ? {socPrev:prev,socNow:current,
        netDischarge:netAC > 0 && current < prev && groupEnergy() < startEnergy} : null;
      now = verifiedMin = end;
      seq++;
      options.onLedgerInterval?.(ledger.intervals.at(-1));
    }
  } catch (err) {
    status = 'unresolved';
    const code = err.code ?? 'SCENARIO_UNRESOLVED';
    const detail = err.detail ?? err.message;
    stop = {islandId,timeMin:now,eventId:parent,code,detail};
    const last = findings.at(-1);
    if (!(last?.timeMin === now && last.eventId === parent && last.code === code)) finding(code,detail);
  }
  if (takeoverRuleUsed) recordTakeoverDefaults();
  if (essTakeoverUsed && config.essTakeover.reserveRatio === undefined) defaulted('essTakeover.reserveRatio', 0.2, '所需出力的比例', 'project_default',
    '用户确认的项目默认值：参考机组失去后储能接管（F09）时，放电功率上限相对所需出力的裕度');
  const violations = findings.filter(row => row.code === 'NETWORK_LIMIT_VIOLATION');
  const networkCompliance = {status:violations.length ? 'violated' : verifiedPowerFlowPoints.length ? 'compliant' : 'unverified',
    scope:'verified_powerflow_points',points:verifiedPowerFlowPoints,violations};
  const result = {islandId,status,throughMin:verifiedMin,final:layers.snapshot(),controlledShutdown:model.context.controlledShutdown,
    reserveRelease:layers.mode === 'I' ? reserveRelease() : false,
    reserveEvidence:layers.mode === 'I' ? reserveEvidence : lastReserveEvidence ?? reserveEvidence,stop,networkCompliance,unitRanges:{...unitRanges},
    socArmed:{bs:model.context.bsArmed,shed:model.context.shedArmed},transitions,steps,transferChecks,findings,
    ...(pccLimits ? {pccExchange:{status:pccEpisodes.length ? 'violated' : 'compliant',
      limits:{maxExportMW:pccLimits.maxExportMW,maxImportMW:pccLimits.maxImportMW,islandPreadjustRatio:pccLimits.islandPreadjustRatio,
        basis:pccLimits.basis},
      episodes:pccEpisodes,
      totals:{violationHours:pccEpisodes.reduce((sum,e)=>sum+(e.endMin-e.startMin)/60,0),
        importExcessMWh:pccEpisodes.filter(e=>e.direction === 'import').reduce((sum,e)=>sum+e.excessMWh,0),
        exportExcessMWh:pccEpisodes.filter(e=>e.direction === 'export').reduce((sum,e)=>sum+e.excessMWh,0)}}} : {}),
    ...(reservePolicy ? {islandReserve:{status:reserveEpisodes.length ? 'shortfall' : 'adequate',policy:reservePolicy,
      episodes:ieee.withoutKey(reserveEpisodes),
      totals:{shortfallHours:reserveEpisodes.reduce((sum,e)=>sum+(e.endMin-e.startMin)/60,0),
        shortfallMWh:reserveEpisodes.reduce((sum,e)=>sum+e.shortfallMWh,0)}}} : {}),
    ...(edoPolicy ? {edo:{policy:edoPolicy,episodes:ieee.withoutKey(edoEpisodes),outcomes:edoOutcomes,
      totals:{hours:Object.fromEntries(['ride_through','shed_required','insufficient','no_reference'].map(statusName =>
        [statusName,edoEpisodes.filter(e=>e.status === statusName).reduce((sum,e)=>sum+(e.endMin-e.startMin)/60,0)]))}}} : {}),
    ...(settingPolicy ? {settingGroups:{status:settingEpisodes.length ? 'mismatch' : 'consistent',required:settingPolicy.required,
      active:activeSettingGroup,episodes:ieee.withoutKey(settingEpisodes),
      ...(settingPolicy.autoSwitch ? {autoSwitch:true,switches:settingSwitches} : {}),
      totals:{mismatchHours:settingEpisodes.reduce((sum,e)=>sum+(e.endMin-e.startMin)/60,0)}}} : {}),
    ...(fuelModels.size ? {fuel:{
      tanks:Object.fromEntries([...fuelTanks].map(([id,t]) => {
        const {low, empty, ...st} = fuelState.tanks[id];
        return [id,{shared:t.shared,unitIds:[...t.unitIds],tankL:t.tankL,unusableL:t.unusableL,...st,usableL:Math.max(0,st.levelL-t.unusableL)}];
      })),
      units:Object.fromEntries([...fuelModels].map(([id,m]) => [id,{tankId:m.tankId,...fuelState.units[id]}])),
      ...(hasDayTanks ? {dayTanks:Object.fromEntries(Object.entries(fuelState.dayTanks).map(([id,{low, ...st}]) => {
        const m = fuelModels.get(id).dayTank;
        return [id,{storageTankId:fuelModels.get(id).tankId,tankL:m.tankL,unusableL:m.unusableL,holdL:m.holdL,...st,usableL:Math.max(0,st.levelL-m.unusableL)}];
      }))} : {}),
      events:fuelEvents}} : {}),
    ...(powerBalance ? {powerBalance:{enabled:true,...powerBalance,actions:balanceState.actions,curtailedMWh:balanceState.curtailedMWh,
      curtailedBySourceMWh:balanceState.curtailedBySourceMWh,curtailmentEpisodes:balanceState.curtailmentEpisodes,
      redispatchEpisodes:balanceState.redispatchEpisodes,gensetChargeMWh:balanceState.gensetChargeMWh,
      gensetChargeEpisodes:balanceState.gensetChargeEpisodes}} : {}),
    ...(lowLoadLimits.size ? {unitLowLoad:{episodes:[...lowLoadEpisodes,
      ...Object.entries(lowLoadState).map(([id,st]) => ({id,startMin:st.startMin,endMin:null,
        maxMin:lowLoadLimits.get(id).maxMin,exceeded:st.exceeded}))]}} : {}),
    ...(parameterDefaults.length ? {parameterDefaults} : {}),
    ...(activeEfficiencies.size ? {storageEfficiencies:Object.fromEntries(activeEfficiencies)} : {}),
    ...(efficiencyChanges.length ? {storageEfficiencyChanges:efficiencyChanges} : {}),
    ...(loadStageChanges.length ? {loadStageChanges} : {}),...ledger.result(!!planning)};
  if (!planning) finalizeIndexes(result);
  if (checkpointTimes.length) result.checkpoints = checkpoints;
  if (endCheckpoint) result.endCheckpoint = endCheckpoint;
  if (options.captureTail) {
    result.tail = {...saveCheckpoint(), reserveRelease:result.reserveRelease,afterAdvance:true,pendingEvents:structuredClone(events.slice(cursor))};
  }
  return result;
}

function finalizeIndexes(result) {
  result.loadRestoration = summarizeLoadRestoration(result.transitions);
  result.modeIndex = buildModeIndex(result);
  for (const f of result.findings.filter(f => f.code === 'TRIP_RAW_EVIDENCE_REQUIRED')) {
    result.modeIndex.missing.push({type:'sc',timeMin:f.timeMin,kind:'S_RAW',eventId:f.eventId,fields:[f.detail.required]});
  }
}

module.exports = { runScenario, finalizeIndexes,
  buildIeeeReport: (...args) => require('./ieee_report.cjs').buildIeeeReport(...args) };
if (require.main === module) {
  try {
    const [, , file, output] = process.argv;
    check(file,'用法：node 运行单岛状态机.cjs 场景.json [新结果.json]');
    const result = runScenario(JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')));
    const json = JSON.stringify(result,null,2)+'\n';
    if (output) { fs.writeFileSync(output,json,{flag:'wx'}); console.log(result.status,result.throughMin+' min',output); }
    else process.stdout.write(json);
    if (result.status !== 'completed') process.exitCode = 2;
  } catch (err) { console.error(err.message); process.exitCode = 1; }
}
