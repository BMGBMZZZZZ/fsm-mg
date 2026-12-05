// 设备与外部电网的确定性响应模型（合成反馈）。只产生“已实际发生”的反馈，命令由 EMS 下发。
// 机组：STARTING→WARMING→READY→ONLINE 按厂家时长自动推进；UNLOADING→COOLDOWN→OFF 同理；闭锁到期自动复归。
// 公网与元件退出按时间窗口生成 X01/X04；全岛失电时逆变器电源脱网、在运机组跳闸；带电后电源按延时重新并入。
// 黑启动步序按步骤表逐步给出动作完成与校核通过（可注入失败），校核结果属合成证据，工程上须以潮流与动态计算替换。
'use strict';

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
    this.bsFailAttempts = new Set(spec.blackstart?.failAttempts ?? []);
    this.bsStepActions = spec.blackstart?.stepActions ?? {};
    this.gridOutages = windows(world.gridOutages, 'events.gridOutages');
    this.outages = windows(world.outages, 'events.outages');
    if (this.gridOutages.length && !this.pccId) fail('公网停电窗口需要可识别的 PCC 开关');
    for (const o of this.outages) {
      if (typeof o.element !== 'string' || !o.element.trim()) fail('events.outages 须给出退出元件 element', o);
      if (o.element === this.pccId) fail('PCC 的退出请写入 events.gridOutages');
    }
    this.emitted = new Set();
    this.bs = {key:null, actioned:new Set(), lastCheckMin:-Infinity, checked:new Set()};
    this.tokens = 0;
  }
  token(tag) { return 'plant/' + tag + '/' + (this.tokens++); }
  range(id) {
    const u = this.units.get(id);
    return {minMW:u.ratedMW * u.minLoadRatio, maxMW:u.ratedMW};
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
    if (this.bs.key !== attempt) this.bs = {key:attempt, actioned:new Set(), lastCheckMin:-Infinity, checked:new Set()};
    const steps = this.blackstart.steps;
    const index = steps.findIndex(s => s.id === status.stepId);
    const step = steps[index], final = index === steps.length - 1;
    const now = view.timeMin;
    if (status.phase === 'WAIT' && !this.bs.actioned.has(step.id) && now + eps >= this.bs.lastCheckMin + this.bsGapMin) {
      this.bs.actioned.add(step.id);
      const custom = this.bsStepActions[step.id];
      const masked = id => Boolean(view.actual.outages[id]?.length);
      const online = custom?.online ?? (index === 0 ? [this.blackstart.storageId] :
        final ? view.actual.sources.filter(s => s.id !== this.blackstart.storageId).map(s => s.id) : []);
      const service = custom?.service ?? (final ? view.actual.loads.filter(g => g.stage === 0 && !g.served &&
        g.reasons.every(r => r === 'WAIT_RESTORE')).map(g => g.id) : []);
      const actions = online.filter(id => !masked(id) && !view.actual.sources.find(s => s.id === id)?.online)
        .map(id => ({rule:'F08', id, online:true, actual:true, approved:true, token:this.token('bs-online/' + attempt + '/' + id)}));
      return {bsFeedback:{stepId:step.id, preconditions:true, actionComplete:true}, ...(actions.length ? {actions} : {}),
        ...(service.length ? {service} : {}), source_class:'synthetic_feedback'};
    }
    if (status.phase === 'CHECK' && status.reason === 'WAIT_CHECK' && !this.bs.checked.has(step.id)) {
      this.bs.checked.add(step.id);
      this.bs.lastCheckMin = now;
      const failed = final && this.bsFailAttempts.has(attempt);
      return {bsFeedback:{stepId:step.id, powerflow:!failed, ...(step.dynamic_required ? {dynamicPermit:true} : {}),
        ...(final ? {localReference:true, steadyCapacity:true} : {})},
        ...(final && !failed ? {reference:{kind:'ess', id:this.blackstart.storageId}} : {}), source_class:'synthetic_feedback'};
    }
    return {};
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
      }
    }
    return next;
  }
  windowsAt(t) {
    return {gridOut:this.gridOutages.find(w => w.startMin <= t + eps && t < w.endMin - eps) ?? null};
  }
}

module.exports = { Plant };
