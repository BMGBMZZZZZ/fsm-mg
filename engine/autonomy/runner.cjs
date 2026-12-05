// 自治闭环推演入口：源荷曲线 + 设备响应模型 + 规则型 EMS 驱动单岛状态机，逐区间核账并做自洽核验。
// 输入格式 fsm-mg/autonomous@1，见 docs/autonomy.md 第 3 节。
'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { runScenario } = require('../core/state_machine.cjs');
const { ProfileSet } = require('./profiles.cjs');
const { Plant } = require('./plant.cjs');
const { Ems } = require('./ems.cjs');
const { Audit } = require('./audit.cjs');
const { BalanceAccumulator, kpis } = require('./balance.cjs');

const FORMAT = 'fsm-mg/autonomous@1';
function fail(message, detail) { throw Object.assign(Error(message), {code:'AUTONOMOUS_INPUT_INVALID', detail}); }

class Controller {
  constructor(plant, ems, profiles) {
    this.plant = plant;
    this.ems = ems;
    this.profiles = profiles;
    this.view = null;
    this.issuedAt = null;
    this.issued = new Set();
  }
  // 同一时刻内容相同的物理反馈只发一次（被引擎拒绝时不重发，避免同刻循环）；内容不同的同设备反馈照常下发。
  dedupe(view, frame) {
    if (!frame?.actions) return frame;
    if (this.issuedAt !== view.timeMin) { this.issued = new Set(); this.issuedAt = view.timeMin; }
    frame.actions = frame.actions.filter(a => {
      const {token, ...content} = a;
      const key = JSON.stringify(content);
      if (this.issued.has(key)) return false;
      this.issued.add(key);
      return true;
    });
    if (!frame.actions.length) delete frame.actions;
    return Object.keys(frame).length ? frame : null;
  }
  beforeFrame(view, authored) {
    this.view = view;
    const p = this.profiles.at(view.timeMin);
    const frame = {};
    if (!isDeepStrictEqual(p.demandMW, view.demandMW)) frame.demandMW = p.demandMW;
    if (!isDeepStrictEqual(p.renewableAvailableMW, view.renewableAvailableMW)) frame.renewableAvailableMW = p.renewableAvailableMW;
    const physical = this.dedupe(view, this.plant.react(view, 'before'));
    if (physical) for (const [k, v] of Object.entries(physical)) {
      if (k === 'actions') frame.actions = [...(frame.actions ?? []), ...v];
      else frame[k] = v;
    }
    // EMS 的快速判定需要看到同刻作者事件与设备事实的合集。
    const combined = {...authored, ...frame, actions:[...(authored?.actions ?? []), ...(frame.actions ?? [])],
      facts:{...authored?.facts, ...frame.facts}};
    const fast = this.ems.beforeFrame(view, combined);
    for (const [k, v] of Object.entries(fast ?? {})) {
      if (k === 'actions') frame.actions = [...(frame.actions ?? []), ...v];
      else if (k === 'facts') frame.facts = {...frame.facts, ...v};
      else frame[k] = v;
    }
    return Object.keys(frame).length ? frame : null;
  }
  afterFrame(view) {
    this.view = view;
    const physical = this.dedupe(view, this.plant.react(view, 'after'));
    if (physical) return {frame:physical};
    return this.ems.afterFrame(view);
  }
  nextMin(now) {
    return Math.min(this.plant.nextMin(now, this.view), this.profiles.nextChange(now));
  }
}

function prepare(spec) {
  if (!spec || spec.format !== FORMAT) fail('输入须为 ' + FORMAT + ' 格式');
  const scenario = structuredClone(spec.scenario);
  if (!scenario?.config) fail('缺少 scenario.config');
  const parameterDefaults = [];
  const defaults = (parameter, value, unit, basis, note) => {
    parameterDefaults.push({parameter, value, unit, basis, note});
    return value;
  };
  const config = scenario.config;
  if (config.restMs === undefined) config.restMs = defaults('scenario.config.restMs', 300000, 'ms', 'typical_assumption',
    '负荷组复载前供电条件须连续满足的时长（K10 T_rest）');
  if (config.autoShedPermitted === undefined) config.autoShedPermitted = defaults('scenario.config.autoShedPermitted', true, '布尔',
    'project_default', '孤网无在线机组时 SOC_shed 下穿自动减一级（L01 soc 分支）');
  for (const key of ['demandMW','renewableAvailableMW','pvAvailability','supply']) {
    if (scenario[key] !== undefined && key !== 'supply') fail('闭环推演的初始 ' + key + ' 由 profiles 第 0 段给出，请勿在 scenario 中重复给出');
  }
  const loadIds = config.loads.map(g => g.id);
  const renewableIds = config.sources.filter(s => ['pv','wind','hydro'].includes(s.kind)).map(s => s.id);
  const profiles = new ProfileSet(spec.profiles, {endMin:scenario.endMin, loadIds, renewableIds});
  const p0 = profiles.at(0);
  scenario.demandMW = p0.demandMW;
  scenario.renewableAvailableMW = p0.renewableAvailableMW;
  scenario.supply ??= {balanceBy:config.reference?.kind === 'grid' ? 'grid' : config.reference?.kind === 'ess' ? config.reference.id : null};
  scenario.events ??= [];
  for (const e of scenario.events) {
    if (e.demandMW !== undefined || e.renewableAvailableMW !== undefined || e.supply !== undefined)
      fail('闭环推演中作者事件不得给出 demandMW、renewableAvailableMW 或 supply（由曲线和 EMS 给出）', {id:e.id});
  }
  const plant = new Plant(scenario, spec.plant, spec.events, defaults);
  plant.profiles = profiles;
  const ems = new Ems(scenario, spec.ems, spec.events, plant, profiles, defaults);
  plant.clearance = (w, view) => ems.plannedOutageClearance(w, view);
  return {scenario, profiles, plant, ems, parameterDefaults};
}

function runAutonomous(spec, options = {}) {
  const started = Date.now();
  const {scenario, profiles, plant, ems, parameterDefaults} = prepare(spec);
  const controller = new Controller(plant, ems, profiles);
  const acc = new BalanceAccumulator(scenario, {startDate:profiles.calendar?.startDate ?? spec.calendar?.startDate ?? '2027-01-01',
    keepHourly:options.hourly !== false, unitMinMW:Object.fromEntries([...plant.units.keys()].map(id => [id, plant.operationalMinMW(id)]))});
  const audit = new Audit(scenario, options.audit);
  const result = runScenario(scenario, {controller, history:options.history ?? 'compact', strictScxml:options.strictScxml,
    onLedgerInterval:row => { acc.add(row); audit.interval(row); }});
  const auditResult = audit.finish(result);
  const balance = acc.tables();
  const indicators = kpis(result, acc, {scenario:{...scenario, fuel:spec.fuel}, plant, ems});
  const {intervals, snapshots, ...engine} = result;
  const out = {
    format:'fsm-mg/autonomous-result@1', islandId:scenario.islandId,
    status:result.status === 'completed' && auditResult.status === 'passed' ? 'completed' : result.status === 'completed' ? 'audit_failed' : result.status,
    throughMin:result.throughMin, endMin:scenario.endMin, stop:result.stop, final:result.final,
    kpi:indicators, audit:auditResult, balance,
    ems:{decisionCounts:ems.counts, decisions:ems.decisions, truncated:Object.values(ems.counts).reduce((a, b) => a + b, 0) > ems.decisions.length},
    parameterDefaults:[...parameterDefaults, ...(result.parameterDefaults ?? [])],
    profiles:{basis:profiles.basis, stepMin:profiles.stepMin, calendar:profiles.calendar},
    engine:{...engine, parameterDefaults:undefined, intervalCount:intervals.length, snapshotCount:snapshots.length},
    ...(options.intervals ? {intervals, snapshots} : {}),
    runtimeMs:Date.now() - started,
  };
  out.digest = digest(out);
  return out;
}

// 结果摘要的 SHA-256（不含运行耗时），用于判定两次推演是否逐项一致。
function digest(out) {
  const {runtimeMs, digest:_, ...rest} = out;
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

function hourlyCsv(out) {
  const rows = out.balance.hourly ?? [];
  const cols = ['demandMWh','servedMWh','ensMWh','gridImportMWh','gridExportMWh','dieselMWh','renewableAvailableMWh',
    'renewableUsedMWh','renewableCurtailedMWh','storageChargeMWh','storageDischargeMWh','acAuxMWh','lossMWh'];
  const lines = ['hour,' + cols.join(',') + ',hoursG,hoursI,hoursD,hoursB,endSoc'];
  for (const r of rows) lines.push([r.key, ...cols.map(c => r[c]), r.hours.G, r.hours.I, r.hours.D, r.hours.B, r.endSoc ?? ''].join(','));
  return lines.join('\n') + '\n';
}

module.exports = { runAutonomous, prepare, hourlyCsv, FORMAT };
