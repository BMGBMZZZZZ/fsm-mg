'use strict';

const headers = [
  'island_id', 'bin_15min_start_sec', 'valid_from_sec', 'valid_to_sec', 'mode', 'topology_key',
  'equipment_type', 'equipment_id', 'equipment_state', 'parameter', 'value', 'unit',
  'source_class', 'source_ref', 'replay_use', 'field_status', 'note'
];
const binSec = 15 * 60;
const msToSec = ms => ms == null ? null : ms / 1000;
const minToSec = min => Number((min * 60).toFixed(9));

function intervalConstraints(request, interval, pccId) {
  const { config } = request.scenario;
  const { actual, mode } = interval;
  const constraints = [];

  function equipment(type, id, state) {
    return function add(parameter, value, unit, sourceRef, replayUse, note, derived = false) {
      const missing = value == null;
      constraints.push([
        type, id, state, parameter, missing ? null : value, unit,
        missing ? 'pending_field_confirmation' : derived ? 'synthetic_derived' : 'synthetic_input',
        sourceRef, missing ? 'unavailable' : replayUse,
        missing ? 'pending_field_confirmation' : 'synthetic_unconfirmed', note
      ]);
    };
  }

  if (pccId) {
    const position = actual.switches.find(row => row.id === pccId)?.closed;
    const add = equipment('pcc', pccId, position == null ? null : position ? 'closed' : 'open');
    const reference = request.dispatchReference?.pcc;
    for (const [parameter, key, description] of [
      ['import_max_mw', 'importLimitMW', '从电网购电的有功上限。'],
      ['export_max_mw', 'exportLimitMW', '向电网上网的有功上限，以正数表示。']
    ]) {
      if (mode !== 'G') {
        add(parameter, 0, 'MW', 'scenario.intervals[].mode', 'host_check',
          '模型约束非并网段的公网有功交换为零。', true);
      } else {
        add(parameter, reference?.id === pccId ? reference[key] : null, 'MW',
          'dispatchReference.pcc.' + key, 'reference_only',
          description + '调度参考边界，现场值取自签认的并网协议。');
      }
    }
  }

  for (const store of config.storage) {
    const online = actual.sources.find(row => row.id === store.id)?.online;
    const state = online == null ? null : online ? 'online' : 'offline';
    const add = equipment('storage', store.id, state);
    const path = 'scenario.config.storage[' + store.id + '].';
    for (const [parameter, key] of [['charge_max_mw', 'chargeMaxMW'], ['discharge_max_mw', 'dischargeMaxMW']]) {
      if (online === false || mode === 'D') {
        add(parameter, 0, 'MW', 'scenario.intervals[].actual.sources[].online / mode', 'host_check',
          '设备离线或全岛失电，本区间交流充放电能力为零。', true);
      } else {
        add(parameter, store[key], 'MW', path + key, 'host_check',
          '配置的交流有功上限，设备还须具备在线、能量和网络条件。');
      }
    }
    add('energy_base_mwh', store.baseMWh, 'MWh', path + 'baseMWh', 'host_check', 'SOC 的线性能量基准。');
    add('energy_min_mwh', store.minMWh, 'MWh', path + 'minMWh', 'host_check', '配置的储能能量下限。');
    add('energy_max_mwh', store.maxMWh, 'MWh', path + 'maxMWh', 'host_check', '配置的储能能量上限。');
    add('discharge_floor_mwh', interval.storage.find(row => row.id === store.id)?.dischargeFloorMWh, 'MWh',
      'scenario.intervals[].storage[].dischargeFloorMWh', 'host_check',
      '本段交流放电能量下限，包含模式与储备条件。', true);
    add('charge_efficiency', store.chargeEfficiency, 'ratio', path + 'chargeEfficiency', 'host_check',
      '交流充电至储能的能量效率。');
    add('discharge_efficiency', store.dischargeEfficiency, 'ratio', path + 'dischargeEfficiency', 'host_check',
      '储能至交流放电的能量效率。');
    add('pq_capability_curve', null, 'MW,Mvar', '待签认 PCS P/Q 能力曲线', null, '需分电压、SOC 和温度给定可用范围。');
    add('current_max_a', null, 'A', '待签认 PCS 限流曲线', null, '需明确连续、短时范围、时限及电流定义。');
  }

  const addSoc = equipment('island_policy', request.scenario.islandId, null);
  const soc = config.soc;
  addSoc('soc_shed_trigger', soc?.shed, 'ratio', 'scenario.config.soc.shed', 'conditional_guard',
    '参与设备 ' + (soc?.ids?.join('/') ?? '待确认') + ' 的孤网减载判据，动作另需启用和许可。');
  addSoc('soc_start_trigger', soc?.start, 'ratio', 'scenario.config.soc.start', 'conditional_guard',
    '孤网柴发启机触发线，另需指定机组并满足启机条件。');
  addSoc('soc_reset_delta', soc?.delta, 'ratio', 'scenario.config.soc.delta', 'conditional_guard',
    'SOC 回差，参与状态机资格复位。');
  addSoc('blackstart_reserve_soc', soc?.bs, 'ratio', 'scenario.config.soc.bs', 'conditional_guard',
    soc?.bs == null ? '算例未启用黑启动储备线，工程口径待签认。' : '孤网黑启动储备阈值，适用范围取决于储备资格。');
  addSoc('spinning_reserve_min_mw', null, 'MW', '待签认备用策略', null, '需与供电优先级、允许持续时间及转带条件配合。');

  for (const unit of config.units ?? []) {
    const state = actual.units.find(row => row.id === unit.id);
    const add = equipment('genset', unit.id, state?.phase);
    const range = interval.unitRanges?.[unit.id];
    for (const [parameter, key, note] of [
      ['p_min_mw', 'minMW', '本段已提供的可达有功下限。'],
      ['p_max_mw', 'maxMW', '本段已提供的可达有功上限。']
    ]) {
      const unavailable = state?.online === false || mode === 'D';
      add(parameter, unavailable ? 0 : range?.[key], 'MW',
        unavailable ? 'scenario.intervals[].actual.units[].online / mode' : 'scenario.intervals[].unitRanges[' + unit.id + '].' + key,
        'host_check', unavailable ? '模型当前区间缺带载资格或处于失电方式，交流出力为零。' : note, unavailable);
    }
    const unitPath = 'scenario.config.units[' + unit.id + '].';
    for (const [parameter, key, note] of [
      ['min_on_sec', 'minOnMs', '申请卸载前所需的最小并机时长。'],
      ['min_off_sec', 'minOffMs', '申请启机前所需的最小停机时长。'],
      ['start_delay_sec', 'startMs', '启机至启动反馈的最小时长。'],
      ['warmup_delay_sec', 'warmMs', '启动反馈至暖机完成的最小时长。'],
      ['cooldown_delay_sec', 'coolMs', '退出带载后，至冷却完成反馈的最小时长。']
    ]) {
      add(parameter, msToSec(unit[key]), 's', unitPath + key, 'conditional_guard', note);
    }
    add('ramp_up_mw_per_min', null, 'MW/min', '待签认机组调速和运行数据', null, '上爬坡可用能力。');
    add('ramp_down_mw_per_min', null, 'MW/min', '待签认机组调速和运行数据', null, '下爬坡可用能力。');
    add('fuel_available_l', null, 'L', '待签认油量及机组耗油曲线', null, '可用于该调度窗口的油量。');
  }

  for (const source of config.sources.filter(row => ['pv', 'wind', 'hydro'].includes(row.kind))) {
    const resource = interval.renewables?.[source.id];
    const online = resource?.online ?? actual.sources.find(row => row.id === source.id)?.online;
    const add = equipment('renewable', source.id, online == null ? null : online ? 'online' : 'offline');
    add('resource_available_mw', resource?.resourceMW, 'MW',
      'scenario.intervals[].renewables[' + source.id + '].resourceMW', 'host_check',
      '输入曲线的本段资源可用功率。');
    add('dispatch_max_mw', online === false || mode === 'D' ? 0 : resource?.resourceMW, 'MW',
      'scenario.intervals[].renewables[' + source.id + '].online / resourceMW', 'host_check',
      '在线时使用资源可用功率，离线或全岛失电时有功出力为零。', true);
  }

  for (const load of config.loads) {
    const served = actual.loads.find(row => row.id === load.id)?.served;
    const add = equipment('load', load.id, served == null ? null : served ? 'served' : 'unserved');
    const path = 'scenario.config.loads[' + load.id + '].';
    add('shed_stage', load.stage === 'never' ? 0 : load.stage, 'stage', path + 'stage', 'conditional_guard',
      '0 表示算例列为不可计划切除，其余值为可参与的减载级别。实际减载另需许可。');
    add('shed_budget_mwh', null, 'MWh', '待签认可中断负荷与累计限额', null, '需确定可切窗口、最大持续时长及累计电量约束。');
    add('restore_qualification_sec', msToSec(config.restMs), 's', 'scenario.config.restMs', 'conditional_guard',
      '复载前的连续资格保持时长。');
    add('restore_hold_min', load.restoreHoldMin, 'min', path + 'restoreHoldMin', 'conditional_guard',
      '申请复载时要求的后续持续供电证明时长。');
  }

  const addNetwork = equipment('network', interval.network?.sc?.topologyKey ?? request.scenario.islandId, null);
  addNetwork('bus_voltage_min_pu', null, 'p.u.', '待签认潮流模型和母线运行限值', null, '需按母线与方式补齐低限。');
  addNetwork('bus_voltage_max_pu', null, 'p.u.', '待签认潮流模型和母线运行限值', null, '需按母线与方式补齐高限。');
  addNetwork('branch_thermal_max_mva', null, 'MVA', '待签认支路和主变热稳限额', null, '需按设备、方式、持续时长及环境条件补齐。');
  addNetwork('relay_group_and_words', null, 'mapping', '待签认定值区与 51V/67 装置矩阵', null,
    '算例切区字段用于检查接口时序。现场按装置版本、适用拓扑与回执另行核定。');

  return constraints;
}

function constraintRows(request, result) {
  const scenario = request.scenario;
  const trace = result.scenario;
  if (request.evidenceMode !== 'simulation' || !scenario || !trace || !Number.isFinite(trace.throughMin)) {
    throw new Error('当前分时约束导出接收合成单岛算例及其 QSTS 回放轨迹');
  }
  const pccId = scenario.config.pccSwitchId ?? (scenario.config.reference?.kind === 'grid' ? scenario.config.reference.id : null);
  const rows = [];
  const cutoff = minToSec(trace.throughMin);
  for (const interval of trace.intervals) {
    const start = minToSec(interval.startMin);
    const end = Math.min(minToSec(interval.endMin), cutoff);
    const topologyKey = interval.network?.sc?.topologyKey ?? interval.network?.pf?.topologyKey ?? null;
    const constraints = intervalConstraints(request, interval, pccId);
    for (let cursor = start; cursor < end;) {
      const binStart = Math.floor(cursor / binSec) * binSec;
      const next = Math.min(end, binStart + binSec);
      for (const constraint of constraints) {
        rows.push([scenario.islandId, binStart, cursor, next, interval.mode, topologyKey, ...constraint]);
      }
      cursor = next;
    }
  }
  return { headers: [...headers], rows };
}

module.exports = { constraintRows };
