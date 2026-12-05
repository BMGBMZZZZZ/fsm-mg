// 设备与外部电网的确定性响应模型（合成反馈）。只产生“已实际发生”的反馈，命令由 EMS 下发。
// 机组：STARTING→WARMING→READY→ONLINE 按厂家时长自动推进；UNLOADING→COOLDOWN→OFF 同理；闭锁到期自动复归。
// 公网与元件退出按时间窗口生成 X01/X04；全岛失电时逆变器电源脱网、在运机组跳闸；带电后电源按延时重新并入。
// 黑启动步序按步骤表逐步给出动作完成与校核通过（可注入失败），校核结果属合成证据，工程上须以潮流与动态计算替换。
'use strict';

const sum = a => a.reduce((x, y) => x + y, 0);

const eps = 1e-9;
const msOf = min => Math.round(min * 60000);
function fail(message, detail) { throw Object.assign(Error(message), {code:'PLANT_CONFIG_INVALID', detail}); }
function windows(rows, label) {
  if (rows === undefined) return [];
  if (!Array.isArray(rows)) fail(label + ' 须为清单');
  const ids = new Set();
  return rows.map(w => {
    if (!w || typeof w.id !== 'string' || !w.id.trim() || ids.has(w.id) || !(Number.isFinite(w.startMin) && w.startMin >= 0) ||
        !(Number.isFinite(w.endMin) && w.endMin > w.startMin)) fail(label + ' 记录无效', w);
    ids.add(w.id);
    return {...w};
  });
}

class Plant {
  constructor(scenario, spec = {}, world = {}, defaults) {
    const config = scenario.config;
    this.pccId = config.pccSwitchId ?? (config.reference?.kind === 'grid' ? config.reference.id : null);
    this.config = config;
    this.blackstart = config.blackstart ?? null;
    this.storage = new Map((config.storage ?? []).map(x => [x.id, x]));
    this.profiles = null;
    this.units = new Map();
    for (const u of config.units ?? []) {
      const p = spec.units?.[u.id];
      if (!p) fail('plant.units 缺少机组参数 ' + u.id);
      if (!(Number.isFinite(p.ratedMW) && p.ratedMW > 0)) fail('plant.units.' + u.id + '.ratedMW 须为正数（MW）');
      for (const key of ['startMs','warmMs','coolMs','minOnMs','minOffMs']) {
        if (!(Number.isSafeInteger(u[key]) && u[key] >= 0)) fail('config.units.' + u.id + '.' + key + ' 须为非负整数毫秒（闭环推演需要厂家时长）');
      }
      const minLoadRatio = p.minLoadRatio ?? defaults('plant.units.' + u.id + '.minLoadRatio', 0.3, '额定功率的比例', 'typical_assumption',
        '柴发长期低载运行易积碳，最小负载率按 30% 取典型值');
      const syncMs = p.syncMs ?? defaults('plant.units.' + u.id + '.syncMs', 60000, 'ms', 'typical_assumption', '就绪到同期合闸带载的时长');
      const unloadMs = p.unloadMs ?? defaults('plant.units.' + u.id + '.unloadMs', 60000, 'ms', 'typical_assumption', '卸载到分闸的时长');
      const retryMs = u.retryMs ?? p.retryMs ?? defaults('plant.units.' + u.id + '.retryMs', 600000, 'ms', 'typical_assumption',
        '启动失败或跳闸闭锁后到允许复归的时长');
      this.units.set(u.id, {ratedMW:p.ratedMW, minLoadRatio, syncMs, unloadMs, retryMs,
        startFailures:new Set(p.startFailures ?? []), timing:u});
    }
    this.reconnectMin = spec.sourceReconnectMin ?? defaults('plant.sourceReconnectMin', 5, 'min', 'typical_assumption',
      '失电后恢复带电时逆变器电源重新并入的延时；IEEE 1547-2018 的 enter service 延时默认 300 s（原文未在本次核对），国内按并网协议');
    this.bsGapMin = (spec.blackstart?.stepGapS ?? 10) / 60;
    this.bsSustainMin = spec.blackstart?.sustainMin ?? (this.blackstart ? defaults('plant.blackstart.sustainMin', 60, 'min', 'project_default',
      '黑启动首批带载与 EMS 发起黑启动时，新能源按此时长内的最小可用功率计') : 60);
    this.bsFailAttempts = new Set(spec.blackstart?.failAttempts ?? []);
    this.bsStepActions = spec.blackstart?.stepActions ?? {};
    this.gridOutages = windows(world.gridOutages, 'events.gridOutages');
    this.outages = windows(world.outages, 'events.outages');
    if (this.gridOutages.length && !this.pccId) fail('公网停电窗口需要可识别的 PCC 开关');
    // V1.9 计划停运（planned:true）：EMS 提前准备，未就绪时由本层顺延；未标注者按强迫停运即时执行。
    this.plannedRetryMin = spec.plannedOutageRetryMin ?? 5;
    for (const o of this.outages) {
      if (typeof o.element !== 'string' || !o.element.trim()) fail('events.outages 须给出退出元件 element', o);
      if (o.element === this.pccId) fail('PCC 的退出请写入 events.gridOutages');
      if ('planned' in o && typeof o.planned !== 'boolean') fail('events.outages.planned 须为布尔', o);
      if (o.planned === true) {
        o.plannedStartMin = o.startMin;
        o.maxDeferMin = o.maxDeferMin ?? 240;
        if (!(Number.isFinite(o.maxDeferMin) && o.maxDeferMin >= 0)) fail('events.outages.maxDeferMin 须为非负分钟数', o);
      }
    }
    for (const o of this.gridOutages) if ('planned' in o && typeof o.planned !== 'boolean') fail('events.gridOutages.planned 须为布尔', o);
    this.emitted = new Set();
    this.bs = {key:null, actioned:new Set(), lastCheckMin:-Infinity, checked:new Set()};
    this.tokens = 0;
  }
  token(tag) { return 'plant/' + tag + '/' + (this.tokens++); }
  // 物理可达范围：柴发可在 0～额定之间运行（低于最小负载率只是不宜长期运行，属运行约束而非物理边界）。
  range(id) {
    const u = this.units.get(id);
    return {minMW:0, maxMW:u.ratedMW};
  }
  // 运行最小出力（EMS 尽量不低于此值，低于时计入低载小时）。
  operationalMinMW(id) {
    const u = this.units.get(id);
    return u.ratedMW * u.minLoadRatio;
  }
  // 下一次设备反馈的到期时刻（分钟）。
  unitDue(u, view) {
    const p = this.units.get(u.id);
    if (!p) return null;
    const t = p.timing;
    if (u.phase === 'STARTING') return (u.sinceMs + t.startMs) / 60000;
    if (u.phase === 'WARMING') return (u.sinceMs + t.warmMs) / 60000;
    if (u.phase === 'READY') return ['G','I'].includes(view.mode) ? (u.sinceMs + p.syncMs) / 60000 : null;
    if (u.phase === 'UNLOADING') return (u.sinceMs + p.unloadMs) / 60000;
    if (u.phase === 'COOLDOWN') return (u.sinceMs + t.coolMs) / 60000;
    if (u.phase === 'LOCKED' && u.retryDueMs != null && !view.actual.outages[u.id]?.length) return u.retryDueMs / 60000;
    return null;
  }
  energizedSince(view) {
    return view.lastModeTransition && ['G','I'].includes(view.lastModeTransition.after?.mode) ? view.lastModeTransition.timeMin : 0;
  }
  // 当前时刻已到期的物理反馈（不含 EMS 命令）。phase='before' 时另含外部窗口事件。
  react(view, phase) {
    const now = view.timeMin, nowMs = msOf(now), actions = [], frame = {};
    const facts = {};
    if (phase === 'before') {
      for (const w of this.gridOutages) {
        if (Math.abs(w.startMin - now) < eps && !this.emitted.has('grid+' + w.id)) {
          this.emitted.add('grid+' + w.id);
          actions.push({rule:'X01', id:this.pccId, reason:'GRID_OUTAGE/' + w.id, closed:false, actual:true, token:this.token('grid-loss/' + w.id)});
          if (view.mode === 'G') facts.gridLost = true;
        }
        if (Math.abs(w.endMin - now) < eps && !this.emitted.has('grid-' + w.id) && this.emitted.has('grid+' + w.id)) {
          this.emitted.add('grid-' + w.id);
          actions.push({rule:'X04', id:this.pccId, reason:'GRID_OUTAGE/' + w.id, actual:true, token:this.token('grid-back/' + w.id)});
        }
      }
      for (const w of this.outages) {
        const isSwitch = view.actual.switches.some(s => s.id === w.element);
        if (Math.abs(w.startMin - now) < eps && !this.emitted.has('out+' + w.id)) {
          // V1.9 计划停运：到时向 EMS 取许可；未就绪则整窗顺延（检修时长不变），超过最长推迟时间后强制执行。
          if (w.planned === true && this.clearance) {
            const c = this.clearance(w, view);
            if (!c.ok && now + this.plannedRetryMin <= w.plannedStartMin + w.maxDeferMin + eps) {
              const dur = w.endMin - w.startMin;
              w.startMin = now + this.plannedRetryMin;
              w.endMin = w.startMin + dur;
              continue;
            }
          }
          this.emitted.add('out+' + w.id);
          actions.push({rule:'X01', id:w.element, reason:'OUTAGE/' + w.id, actual:true,
            ...(isSwitch ? {closed:false} : {}), token:this.token('outage/' + w.id)});
          // 运行中的机组退出即跳闸闭锁，退出结束后方可复归。
          const unit = view.actual.units.find(u => u.id === w.element);
          if (unit && !['OFF','LOCKED'].includes(unit.phase)) {
            actions.push({rule:'U10', id:unit.id, actual:true, retryDueMs:msOf(w.endMin), token:this.token('outage-trip/' + unit.id)});
          }
        }
        if (Math.abs(w.endMin - now) < eps && !this.emitted.has('out-' + w.id) && this.emitted.has('out+' + w.id)) {
          this.emitted.add('out-' + w.id);
          actions.push({rule:'X04', id:w.element, reason:'OUTAGE/' + w.id, actual:true,
            token:this.token('repair/' + w.id)});
        }
      }
    }
    const masked = id => Boolean(view.actual.outages[id]?.length);
    const unitRanges = {};
    if (phase === 'before' && now === 0) {
      for (const u of view.actual.units) if (u.online && this.units.has(u.id) && !view.unitRanges[u.id]) unitRanges[u.id] = this.range(u.id);
    }
    if (view.mode === 'D') {
      // 全岛失电：逆变器电源低压脱网，带载机组跳闸闭锁（重试到期后复归）。
      for (const s of view.actual.sources) if (s.reportedOnline) {
        actions.push({rule:'F08', id:s.id, online:false, actual:true, approved:true, token:this.token('dead-bus-trip/' + s.id)});
      }
      for (const u of view.actual.units) if (['ONLINE','UNLOADING'].includes(u.phase) && this.units.has(u.id)) {
        actions.push({rule:'U10', id:u.id, actual:true, retryDueMs:nowMs + this.units.get(u.id).retryMs, token:this.token('dead-bus-trip/' + u.id)});
      }
    }
    if (['G','I'].includes(view.mode)) {
      // 带电后电源按延时重新并入；修复后仍在运行的机组须重新确认带载（F01/F06/F08）。
      const since = this.energizedSince(view);
      if (now + eps >= since + this.reconnectMin) {
        for (const s of view.actual.sources) if (!s.online && !masked(s.id) && !(view.mode === 'I' && s.kind === 'ess' && view.reference.id === s.id)) {
          actions.push({rule:'F08', id:s.id, online:true, actual:true, approved:true, token:this.token('reconnect/' + s.id)});
        }
      }
      for (const u of view.actual.units) if (['ONLINE','UNLOADING'].includes(u.phase) && u.needsOnlineFeedback && !masked(u.id)) {
        const rule = view.F === 'IE' ? 'F01' : view.F === 'G0' ? 'F06' : 'F08';
        actions.push({rule, id:u.id, online:true, actual:true, approved:true, token:this.token('reconfirm/' + u.id)});
      }
    }
    for (const u of view.actual.units) {
      const due = this.unitDue(u, view);
      if (due === null || due > now + eps || masked(u.id) && u.phase !== 'LOCKED') continue;
      const p = this.units.get(u.id);
      if (u.phase === 'STARTING') {
        if (p.startFailures.has(u.attempts)) {
          actions.push({rule:'U08', id:u.id, actual:true, retryDueMs:nowMs + p.retryMs, token:this.token('start-fail/' + u.id)});
        } else actions.push({rule:'U02', id:u.id, actual:true, approved:true, token:this.token('started/' + u.id)});
      } else if (u.phase === 'WARMING') actions.push({rule:'U03', id:u.id, actual:true, approved:true, token:this.token('warm/' + u.id)});
      else if (u.phase === 'READY') {
        actions.push({rule:'U04', id:u.id, actual:true, approved:true, token:this.token('sync/' + u.id)});
        unitRanges[u.id] = this.range(u.id);
      } else if (u.phase === 'UNLOADING') actions.push({rule:'U06', id:u.id, actual:true, approved:true, token:this.token('open/' + u.id)});
      else if (u.phase === 'COOLDOWN') actions.push({rule:'U07', id:u.id, actual:true, approved:true, token:this.token('stopped/' + u.id)});
      else if (u.phase === 'LOCKED') actions.push({rule:'U09', id:u.id, actual:true, approved:true, token:this.token('reset/' + u.id)});
    }
    if (view.mode === 'B' && this.blackstart) Object.assign(frame, this.blackstartFeedback(view, actions));
    if (actions.length) frame.actions = [...actions, ...(frame.actions ?? [])];
    if (Object.keys(facts).length) frame.facts = facts;
    if (Object.keys(unitRanges).length) frame.unitRanges = unitRanges;
    return Object.keys(frame).length ? frame : null;
  }
  blackstartFeedback(view, sideActions) {
    const status = view.blackstart.status;
    if (!status || sideActions.length) return {};
    const attempt = view.blackstart.attempts;
    // 同一次推演可多次黑启动（每次成功后尝试次数复位），以“进入 B 的时刻 + 尝试次数”区分各次过程。
    const key = attempt + '@' + (view.lastModeTransition?.timeMin ?? view.timeMin);
    if (this.bs.key !== key) this.bs = {key, actioned:new Set(), lastCheckMin:-Infinity, checked:new Set()};
    const steps = this.blackstart.steps;
    const index = steps.findIndex(s => s.id === status.stepId);
    const step = steps[index], final = index === steps.length - 1;
    const now = view.timeMin;
    const genset = this.blackstart.sourceKind === 'genset';
    const bsUnitId = genset ? this.blackstart.unitId : null;
    // 柴发黑启动首步：确认自启动电源后发启动令（进入 EXECUTE），机组按厂家时长启动、暖机，READY 后合闸空母线建压（U04），
    // 建压完成才回传动作完成；启动失败（U08）回传动作失败，按 M09 退出。
    if (genset && index === 0 && ['WAIT','EXECUTE'].includes(status.phase) && !this.bs.actioned.has(step.id)) {
      const u = view.actual.units.find(x => x.id === bsUnitId);
      const p = this.units.get(bsUnitId);
      if (status.phase === 'WAIT') {
        if (this.bs.started || view.actual.outages[u.id]?.length) return {};
        const readyMs = (u.offSinceMs ?? -Infinity) + (u.minOffMs ?? 0);
        if (u.phase === 'OFF' && readyMs > msOf(now) + 1) return {};
        this.bs.started = true;
        const start = u.phase === 'OFF' ? [{rule:'U01', id:u.id, actual:true, approved:true, token:this.token('bs-start/' + attempt)}] : [];
        return {bsFeedback:{stepId:step.id, preconditions:true}, ...(start.length ? {actions:start} : {}), source_class:'synthetic_feedback'};
      }
      if (u.phase === 'LOCKED' || u.phase === 'OFF' && this.bs.started) {
        this.bs.actioned.add(step.id);
        return {bsFeedback:{stepId:step.id, actionFailed:true}, source_class:'synthetic_feedback'};
      }
      if (u.phase === 'READY' && msOf(now) + 1 >= u.sinceMs + p.syncMs) {
        return {actions:[{rule:'U04', id:u.id, actual:true, approved:true, token:this.token('bs-energize/' + attempt)}],
          unitRanges:{[u.id]:this.range(u.id)}};
      }
      if (u.phase !== 'ONLINE' || u.needsOnlineFeedback) return {};
    }
    const waitingAction = genset && index === 0 ? status.phase === 'EXECUTE' : status.phase === 'WAIT';
    if (waitingAction && !this.bs.actioned.has(step.id) && now + eps >= this.bs.lastCheckMin + this.bsGapMin) {
      this.bs.actioned.add(step.id);
      const custom = this.bsStepActions[step.id];
      const masked = id => Boolean(view.actual.outages[id]?.length);
      // 首步投入黑启动储能，末步投入其余电源；单步黑启动两者同步完成。
      const online = custom?.online ?? [...(index === 0 && !genset ? [this.blackstart.storageId] : []),
        ...(final ? view.actual.sources.filter(s => s.id !== this.blackstart.storageId).map(s => s.id) : [])];
      const service = custom?.service ?? (final ? this.blackstartPickup(view) : []);
      const actions = online.filter(id => !masked(id) && !view.actual.sources.find(s => s.id === id)?.online)
        .map(id => ({rule:'F08', id, online:true, actual:true, approved:true, token:this.token('bs-online/' + attempt + '/' + id)}));
      return {bsFeedback:{stepId:step.id, ...(genset && index === 0 ? {} : {preconditions:true}), actionComplete:true}, ...(actions.length ? {actions} : {}),
        ...(service.length ? {service} : {}), source_class:'synthetic_feedback'};
    }
    if (status.phase === 'CHECK' && status.reason === 'WAIT_CHECK' && !this.bs.checked.has(step.id)) {
      this.bs.checked.add(step.id);
      this.bs.lastCheckMin = now;
      const failed = final && this.bsFailAttempts.has(attempt);
      return {bsFeedback:{stepId:step.id, powerflow:!failed, ...(step.dynamic_required ? {dynamicPermit:true} : {}),
        ...(final ? {localReference:true, steadyCapacity:true} : {})},
        ...(final && !failed ? {reference:genset ? {kind:'genset', id:bsUnitId} : {kind:'ess', id:this.blackstart.storageId}} : {}),
        source_class:'synthetic_feedback'};
    }
    return {};
  }
  // 黑启动末步首批带载：0 级（必保）负荷组按需求从小到大选取，合计（含网损、交流辅电）不超过黑启动储能放电能力的 90%。
  // 必保负荷整体超过储能能力时只带其中能带的组，其余待在线机组并入后由 EMS 复载。
  blackstartPickup(view) {
    if (this.blackstart.sourceKind === 'genset') {
      // 柴发黑启动：首批负荷不超过黑启动机组额定的 90%（扣交流辅电与网损），M08 后机组为参考（IG）。
      const p = this.profiles?.at(view.timeMin), loss = this.profiles?.lossRatio ?? 0;
      let room = 0.9 * this.units.get(this.blackstart.unitId).ratedMW - (p?.acAuxMW ?? 0);
      const out = [];
      for (const g of view.actual.loads.filter(g => g.stage === 0 && !g.served && g.reasons.every(r => r === 'WAIT_RESTORE'))
        .sort((a, b) => (view.demandMW[a.id] ?? 0) - (view.demandMW[b.id] ?? 0) || a.id.localeCompare(b.id))) {
        const need = (view.demandMW[g.id] ?? 0) * (1 + loss);
        if (need <= room + 1e-9) { out.push(g.id); room -= need; }
      }
      return out;
    }
    const id = this.blackstart.storageId, s = this.storage.get(id);
    const p = this.profiles?.at(view.timeMin);
    const loss = this.profiles?.lossRatio ?? 0;
    // M08 后储能按孤网放电下限（含 SOC_bs 预留）运行：储能能量已在下限附近时只能由在线新能源带载并留出充电余量。
    const soc = this.config.soc ?? {};
    const floorI = Math.max(s?.auxCutoffMWh ?? s?.minMWh ?? 0, soc.bs != null ? soc.bs * s.baseMWh : 0);
    const essOk = view.energyMWh[id] > floorI + 0.01 * (s?.baseMWh ?? 0);
    // 新能源按未来 sustainMin 内的最小可用功率计（风光骤降时首批负荷仍可维持）。
    const usable = rid => !view.actual.outages[rid]?.length;
    const re = this.profiles ? this.profiles.minRenewableSum(view.timeMin, view.timeMin + this.bsSustainMin, usable) :
      sum(Object.entries(view.renewableAvailableMW ?? {}).filter(([rid]) => usable(rid)).map(([, mw]) => mw));
    const chargeMargin = essOk ? 0 : this.blackstart.minChargeMW ?? 0;
    // B 态只由黑启动储能供电；M08 后孤网由储能（放电下限以上）与新能源共同供电，两者都须满足。
    const bCap = 0.9 * (s?.dischargeMaxMW ?? 0);
    const iCap = (essOk ? bCap : 0) + 0.8 * re - chargeMargin;
    let room = Math.min(bCap, iCap) - (p?.acAuxMW ?? 0);
    const out = [];
    const candidates = view.actual.loads.filter(g => g.stage === 0 && !g.served && g.reasons.every(r => r === 'WAIT_RESTORE'))
      .sort((a, b) => (view.demandMW[a.id] ?? 0) - (view.demandMW[b.id] ?? 0) || a.id.localeCompare(b.id));
    for (const g of candidates) {
      const need = (view.demandMW[g.id] ?? 0) * (1 + loss);
      if (need <= room + 1e-9) { out.push(g.id); room -= need; }
    }
    return out;
  }
  nextMin(now, view) {
    let next = Infinity;
    for (const w of [...this.gridOutages, ...this.outages]) for (const t of [w.startMin, w.endMin]) if (t > now + eps) next = Math.min(next, t);
    if (view) {
      for (const u of view.actual.units) {
        const due = this.unitDue(u, view);
        if (due !== null && due > now + eps) next = Math.min(next, due);
      }
      if (['G','I'].includes(view.mode) && view.actual.sources.some(s => !s.online && !view.actual.outages[s.id]?.length)) {
        const due = this.energizedSince(view) + this.reconnectMin;
        if (due > now + eps) next = Math.min(next, due);
      }
      if (view.mode === 'B') {
        const due = this.bs.lastCheckMin + this.bsGapMin;
        if (due > now + eps) next = Math.min(next, due);
        const u = this.blackstart?.sourceKind === 'genset' ? view.actual.units.find(x => x.id === this.blackstart.unitId) : null;
        if (u?.phase === 'OFF' && !this.bs.started) {
          const ready = ((u.offSinceMs ?? -Infinity) + (u.minOffMs ?? 0)) / 60000;
          if (ready > now + eps) next = Math.min(next, ready);
        }
        if (u?.phase === 'READY') {
          const sync = (u.sinceMs + this.units.get(u.id).syncMs) / 60000;
          if (sync > now + eps) next = Math.min(next, sync);
        }
      }
    }
    return next;
  }
  windowsAt(t) {
    return {gridOut:this.gridOutages.find(w => w.startMin <= t + eps && t < w.endMin - eps) ?? null};
  }
}

module.exports = { Plant };
