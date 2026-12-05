// TR4 单岛规划推演。外部输入均为计算事实或反馈，时间与时长使用毫秒。
'use strict';
// 冻结来源：EMS调度参考包_20261120/算例/运行依赖/island-layers.cjs
// SHA-256: ea0e0cfeb302f21d5d898996a83bcfb76369e592e74535f45ed36324a0b4bb9f
// 扩展：F4 动态负荷分级、复载资格和经济减载守卫。保留实际供电事实和缺供原因。
// 2026-11 修订：L04 以“无剩余在供可切组”判定，不限 L3，见 docs/engine-review.md。
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'model', 'transition_rules.json'), 'utf8'));
const rules = new Map(catalog.transitions.map(row => [row.id, row]));
const live = unit => unit.phase === 'ONLINE' || unit.phase === 'UNLOADING';
const ok = (extra = {}) => ({ status: 'committed', changed: true, ...extra });
const stop = (reason, status = 'blocked') => ({ status, changed: false, reason });
const proof = (value, key) => value === true ? null : stop(key, value === false ? 'blocked' : 'unresolved');
const own = (value, key) => Object.hasOwn(value, key);
const millis = n => Number.isSafeInteger(n) && n >= 0;
const idOk = value => typeof value === 'string' && value.trim() !== '';
const phases = new Set(catalog.transitions.filter(r => r.layer === 'U').flatMap(r => [...r.from, ...r.to]));

function index(items, init) {
  const rows = new Map();
  for (const item of items ?? []) {
    if (!item || !idOk(item.id) || rows.has(item.id)) throw Error('设备或负荷标识为空或重复');
    rows.set(item.id, init(structuredClone(item)));
  }
  return rows;
}

class IslandLayers {
  constructor(config, mode, timeMs = 0) {
    if (!millis(timeMs)) throw Error('无效初始时刻');
    this.timeMs = timeMs;
    this.tokens = new Map();
    this.restMs = config.restMs;
    if (this.restMs !== undefined && !millis(this.restMs)) throw Error('恢复等待时间无效');
    this.units = index(config.units, row => {
      const phase = row.phase ?? 'OFF';
      if (!phases.has(phase)) throw Error('机组初始阶段无效 ' + row.id);
      for (const key of ['startMs','warmMs','coolMs','minOnMs','minOffMs','retryMs']) {
        if (own(row, key) && !millis(row[key])) throw Error('机组时长无效 ' + key);
      }
      for (const key of ['sinceMs','onSinceMs','offSinceMs']) {
        if (own(row, key) && (!Number.isSafeInteger(row[key]) || row[key] > timeMs)) throw Error('机组初始计时无效 ' + key);
      }
      if (own(row,'maxAttempts') && (!millis(row.maxAttempts) || row.maxAttempts === 0)) throw Error('机组最大尝试次数无效');
      if (own(row,'attempts') && !millis(row.attempts)) throw Error('机组启动次数无效');
      if (own(row,'retryDueMs') && row.retryDueMs !== null && !millis(row.retryDueMs)) throw Error('机组重试到期时刻无效');
      return {...row, phase, sinceMs: row.sinceMs ?? timeMs,
        attempts: row.attempts ?? 0, retryDueMs: row.retryDueMs ?? null,
        onSinceMs: row.onSinceMs ?? (live({phase}) ? row.sinceMs ?? timeMs : null),
        offSinceMs: row.offSinceMs ?? (phase === 'OFF' ? row.sinceMs ?? timeMs : null)};
    });
    this.loads = index(config.loads, row => {
      const stage = row.stage === 'never' ? 0 : row.stage;
      if (![0,1,2,3].includes(stage) || typeof row.served !== 'boolean') throw Error('负荷阶段或初始供电事实无效 ' + row.id);
      const reasons = row.reasons ?? (row.served ? [] : ['WAIT_RESTORE']);
      if (!Array.isArray(reasons) || !reasons.every(idOk) || row.served !== (reasons.length === 0)
          || (stage === 0 && reasons.includes('SHED'))) throw Error('负荷原因与供电事实不一致 ' + row.id);
      return {...row, stage, served: row.served, reasons: [...new Set(reasons)], eligibleSince: null};
    });
    this.switches = index(config.switches, row => {
      if (typeof row.closed !== 'boolean') throw Error('缺开关初始实际位置 ' + row.id);
      return row;
    });
    this.sources = index(config.sources, row => {
      if (!['ess','pv','wind','hydro'].includes(row.kind) || typeof row.online !== 'boolean')
        throw Error('电源种类或在线状态无效 ' + row.id);
      return row;
    });
    this.masks = new Map();
    for (const [id, reasons] of Object.entries(config.outages ?? {})) {
      if (!Array.isArray(reasons) || !reasons.every(idOk)) throw Error('无效的初始退出原因 ' + id);
      this.masks.set(id, new Set(reasons));
      const device = this.sources.get(id) ?? this.units.get(id);
      if (device && reasons.length) device.needsOnlineFeedback = true;
    }
    this.shedStep = this.restoreStep = this.safetyStep = this.lastShedSeq = null;
    this.setMode(mode, config.reference);
  }

  setMode(mode, ref) {
    let next;
    if (mode === 'D' || mode === 'B') next = {kind: mode === 'D' ? 'none' : 'blackstart', id: null};
    else {
      next = ref ?? this.reference;
      const kinds = mode === 'G' ? ['grid'] : mode === 'I' ? ['ess','genset'] : [];
      if (!next || !kinds.includes(next.kind) || !idOk(next.id)) throw Error('主状态缺少匹配的实际参考源 ' + mode);
      if (next.kind === 'genset' && !this.online(next.id)) throw Error('参考机组未实际带载或当前退出 ' + next.id);
      if (next.kind === 'ess' && !this.referenceEssValid(next.id)) throw Error('参考储能未在线 ' + next.id);
      if (next.kind === 'grid' && !this.gridPathValid(next.id)) throw Error('公网参考路径已退出或开关已分闸 ' + next.id);
    }
    this.mode = mode;
    this.reference = {...next};
    if (mode === 'D') {
      for (const row of this.loads.values()) this.setServed(row.id, false, 'WAIT_RESTORE');
      for (const unit of this.units.values()) if (live(unit)) unit.needsOnlineFeedback = true;
    }
  }

  online(id) {
    const row = this.units.get(id);
    return Boolean(row && live(row) && !this.masked(id) && !row.needsOnlineFeedback);
  }
  onlineCount() { return [...this.units.keys()].filter(id => this.online(id)).length; }
  validEss(id) {
    const row = this.sources.get(id);
    return row?.kind === 'ess' && row.online && !this.masked(id) && !row.needsOnlineFeedback;
  }
  referenceEssValid(id) { return !this.masked(id) && (this.sources.size === 0 || this.validEss(id)); }
  gridPathValid(id) { return !this.masked(id) && (!this.switches.has(id) || this.switches.get(id).closed); }
  masked(id) { return Boolean(this.masks.get(id)?.size); }
  get F() {
    if (this.mode === 'B') return 'BS';
    if (this.mode === 'D') return 'NONE';
    if (this.mode === 'G') return this.gridPathValid(this.reference.id) ? (this.onlineCount() ? 'GG' : 'G0') : null;
    if (this.reference.kind === 'genset') return this.online(this.reference.id) ? 'IG' : null;
    if (!this.referenceEssValid(this.reference.id)) return null;
    return this.onlineCount() ? 'IEG' : 'IE';
  }
  get L() { return 'L' + Math.max(0,...[...this.loads.values()].filter(row => row.reasons.includes('SHED')).map(row => row.stage)); }

  // 分级调整仅改变下一次减载、复载的资格。已因减载失供的必保负荷仍保留历史原因。
  setLoadStages(stages, ctx) {
    function invalid(message) {
      throw Object.assign(Error(message), {code: 'INVALID_LOAD_STAGE_CHANGE'});
    }
    if (!stages || ![Object.prototype, null].includes(Object.getPrototypeOf(stages))) invalid('分时负荷分级须为负荷到等级的映射');
    if (!millis(ctx?.timeMs) || ctx.timeMs < this.timeMs || ctx.mode !== this.mode) invalid('分时负荷分级上下文不一致');

    const changes = [];
    for (const id of Object.keys(stages).sort()) {
      const row = this.loads.get(id);
      const to = stages[id] === 'never' ? 0 : stages[id];
      if (!row || ![0, 1, 2, 3].includes(to)) invalid('分时负荷分级无效 ' + id);
      if (row.stage !== to) changes.push({id, from: row.stage, to});
    }
    if (!changes.length) return changes;

    const formerPriority = this.L;
    const affectedBatches = new Set();
    for (const {id, to} of changes) {
      const row = this.loads.get(id);
      row.stage = to;
      row.eligibleSince = null;
      if (row.restoreBatchId !== undefined) affectedBatches.add(row.restoreBatchId);
    }
    const priorityChanged = formerPriority !== this.L;
    for (const row of this.loads.values()) {
      if (affectedBatches.has(row.restoreBatchId) || (priorityChanged && row.reasons.includes('SHED'))) row.eligibleSince = null;
    }
    this.timeMs = ctx.timeMs;
    return changes;
  }

  // 仅解除本次已实际消失的原因；其他原因仍阻止受电。初始停电及全岛失电使用 WAIT_RESTORE。
  setServed(id, served, reason = 'WAIT_RESTORE') {
    const row = this.loads.get(id);
    if (!row || typeof served !== 'boolean' || !idOk(reason)) throw Error('供电反馈无效 ' + id);
    if (served && this.mode === 'D') throw Error('失电岛无法给负荷送电');
    const reasons = new Set(row.reasons);
    if (served) reasons.delete(reason);
    else { reasons.add(reason); row.eligibleSince = null; }
    row.reasons = [...reasons].sort();
    row.served = row.reasons.length === 0;
    return row.served;
  }
  snapshot() {
    const rows = map => [...map.values()].map(row => structuredClone(row));
    return {mode: this.mode, F: this.F, L: this.L, reference: {...this.reference},
      units: rows(this.units).map(row => ({...row, online:this.online(row.id)})),
      loads: rows(this.loads), switches: rows(this.switches),
      sources: rows(this.sources).map(row => ({...row, reportedOnline:row.online,
        online:row.online && !this.masked(row.id) && !row.needsOnlineFeedback})),
      outages: Object.fromEntries([...this.masks].map(([id,set]) => [id,[...set].sort()]))};
  }

  apply(event, ctx) {
    if (!event || !idOk(event.token)) throw Error('每个层事件须有唯一 token');
    const prior = this.tokens.get(event.token);
    if (prior) {
      if (!isDeepStrictEqual(prior, event)) throw Error('同一 token 绑定了不同事件 ' + event.token);
      return {rule:event.rule, ...stop('DUPLICATE_TOKEN','duplicate')};
    }
    if (!millis(ctx.timeMs) || ctx.timeMs < this.timeMs || !millis(ctx.step) || ctx.mode !== this.mode) throw Error('层事件上下文不一致');
    this.timeMs = ctx.timeMs;
    const row = rules.get(event.rule);
    let result;
    if (!row || row.layer === 'M') result = stop('UNKNOWN_LAYER_RULE','unresolved');
    else if (!row.phase1_enabled) result = stop('PHASE1_DISABLED');
    else if (row.layer === 'U') result = this.unitEvent(row,event,ctx);
    else if (row.layer === 'X') result = this.topologyEvent(event,ctx);
    else if (row.layer === 'L') result = this.loadEvent(event,ctx);
    else result = this.sourceEvent(event);
    if (result.status === 'committed' || result.status === 'boundary') this.tokens.set(event.token,structuredClone(event));
    return {rule:event.rule,...result};
  }

  unitEvent(rule, e, ctx) {
    const unit = this.units.get(e.id);
    if (!unit) return stop('UNIT_UNKNOWN','unresolved');
    if (!rule.from.includes(unit.phase)) return stop('UNIT_WRONG_PHASE');
    const fact = proof(e.actual,'UNIT_FEEDBACK_REQUIRED');
    if (fact) return fact;
    if (!['U08','U10'].includes(e.rule)) {
      if (this.masked(e.id)) return stop('UNIT_OUTAGE_ACTIVE');
      const permitted = proof(e.approved,'UNIT_GUARDS_REQUIRED');
      if (permitted) return permitted;
    }
    const delays = {U01:['minOffMs','offSinceMs'], U02:['startMs','sinceMs'], U03:['warmMs','sinceMs'],
      U05:['minOnMs','onSinceMs'], U07:['coolMs','sinceMs']};
    if (delays[e.rule]) {
      const [delay, start] = delays[e.rule];
      if (!millis(unit[delay]) || !Number.isSafeInteger(unit[start])) return stop('UNIT_TIMING_UNKNOWN','unresolved');
      if (ctx.timeMs-unit[start] < unit[delay]) return stop('UNIT_TIMER_PENDING');
    }
    if (e.rule === 'U04' && this.mode === 'D') return stop('DEAD_BUS_REQUIRES_BLACKSTART');
    if (['U05','U06'].includes(e.rule) && this.mode === 'I' && this.reference.kind === 'genset' && this.reference.id === e.id) return stop('REFERENCE_TRANSFER_REQUIRED');
    if (e.rule === 'U01' && unit.maxAttempts != null && unit.attempts >= unit.maxAttempts) return stop('START_ATTEMPTS_EXHAUSTED');
    if (e.rule === 'U09' && e.manualReset !== true) {
      if (unit.retryDueMs == null) return stop('RETRY_TIME_UNKNOWN','unresolved');
      if (ctx.timeMs < unit.retryDueMs) return stop('RETRY_TIMER_PENDING');
      if (unit.maxAttempts != null && unit.attempts >= unit.maxAttempts) return stop('START_ATTEMPTS_EXHAUSTED');
    }
    if (['U08','U10'].includes(e.rule) && own(e,'retryDueMs') && (!millis(e.retryDueMs) || e.retryDueMs <= ctx.timeMs))
      return stop('INVALID_RETRY_TIME','unresolved');
    const from = this.F;
    const wasOnline = this.online(e.id);
    const wasRunning = live(unit);
    unit.phase = rule.to[0];
    unit.sinceMs = ctx.timeMs;
    if (e.rule === 'U01') unit.attempts++;
    if (e.rule === 'U04') { unit.onSinceMs = ctx.timeMs; unit.attempts = 0; unit.needsOnlineFeedback = false; }
    if (wasRunning && !live(unit)) unit.offSinceMs = ctx.timeMs;
    if (e.rule === 'U09' && unit.offSinceMs == null) unit.offSinceMs = ctx.timeMs;
    if (e.rule === 'U09') {
      unit.retryDueMs = null;
      if (e.manualReset === true) unit.attempts = 0;
    }
    if (e.rule === 'U08' || e.rule === 'U10') {
      unit.retryDueMs = e.retryDueMs ?? (unit.retryMs > 0 ? ctx.timeMs + unit.retryMs : null);
      this.lockRecovery(ctx.step);
    }
    const derived = { 'IE/IEG':'F01', 'IEG/IE':'F02', 'G0/GG':'F06', 'GG/G0':'F07' };
    // 强迫退出影响实际 F，但不报告普通获准停机 F02/F07。
    let sourceRule = null;
    if (wasOnline !== this.online(e.id)) {
      if (from === this.F) sourceRule = 'F08';
      else if (e.rule !== 'U10') sourceRule = derived[from+'/'+this.F] ?? null;
    }
    return ok({sourceRule});
  }
  sourceEvent(e) {
    if (!['F01','F03','F04','F05','F06','F08','F09'].includes(e.rule)) return stop('DERIVED_FROM_UNIT_FEEDBACK');
    const gate = proof(e.actual,'SOURCE_FEEDBACK_REQUIRED') || proof(e.approved,'SOURCE_GUARDS_REQUIRED');
    if (gate) return gate;
    // 退出掩码改变可用性，不能单凭检修结束推断并机或带载。
    // 保留原设备阶段时，只有新的合闸带载实况才允许再次计入。
    if (['F01','F06','F08'].includes(e.rule) && this.units.has(e.id)) {
      const unit = this.units.get(e.id);
      if (!live(unit) || !unit.needsOnlineFeedback || this.masked(e.id) || e.online !== true)
        return stop('UNIT_RECONFIRMATION_UNAVAILABLE');
      const required = this.F === 'IE' ? 'F01' : this.F === 'G0' ? 'F06' : 'F08';
      if (e.rule !== required || this.mode === 'D') return stop('UNIT_RECONFIRMATION_WRONG_MODE');
      unit.needsOnlineFeedback = false;
      unit.onSinceMs = this.timeMs;
      return ok();
    }
    if (e.rule === 'F01' || e.rule === 'F06') return stop('DERIVED_FROM_UNIT_FEEDBACK');
    if (e.rule === 'F08') {
      const source = this.sources.get(e.id);
      if (!source || typeof e.online !== 'boolean') return stop('SOURCE_STATE_UNKNOWN','unresolved');
      if (e.online && this.masked(e.id)) return stop('SOURCE_OUTAGE_ACTIVE');
      const changed = source.online !== e.online || source.needsOnlineFeedback === true;
      source.online = e.online;
      source.needsOnlineFeedback = false;
      return ok({changed});
    }
    if (this.mode !== 'I') return stop('SOURCE_WRONG_MODE');
    if (e.rule === 'F09') {
      // V1.12：参考机组已失去（跳闸、油尽或退出）时，在线储能无缝转为构网并接管参考。其余在线机组保留。
      if (this.reference.kind !== 'genset') return stop('F09_REQUIRES_GENSET_REFERENCE');
      if (this.online(this.reference.id)) return stop('REFERENCE_GENSET_STILL_ONLINE');
      if (!idOk(e.id) || this.masked(e.id) || (this.sources.size && !this.validEss(e.id))) return stop('REFERENCE_TRANSFER_UNAVAILABLE');
      this.setMode('I',{kind:'ess',id:e.id});
      return ok();
    }
    if (e.rule === 'F04') {
      // V1.11：IE 中已起动、暖机并处于同期待并（READY）的机组合闸后直接接替参考，不经 IEG。
      const unit = this.units.get(e.id);
      if (this.F !== 'IE') return stop('F04_REQUIRES_IE');
      if (!unit || unit.phase !== 'READY' || this.masked(e.id)) return stop('READY_GENSET_REQUIRED');
      unit.phase = 'ONLINE';
      unit.sinceMs = unit.onSinceMs = this.timeMs;
      unit.attempts = 0;
      unit.needsOnlineFeedback = false;
      this.setMode('I',{kind:'genset',id:e.id});
      return ok();
    }
    if (e.rule === 'F03') {
      if (this.reference.kind !== 'ess' || !this.online(e.id) || this.masked(e.id)) return stop('RUNNING_GENSET_REQUIRED');
      this.setMode('I',{kind:'genset',id:e.id});
    } else {
      if (this.F !== 'IG' || !idOk(e.id) || this.masked(e.id) || (this.sources.size && !this.validEss(e.id))) return stop('REFERENCE_TRANSFER_UNAVAILABLE');
      this.setMode('I',{kind:'ess',id:e.id});
    }
    return ok();
  }

  lockRecovery(step) {
    this.safetyStep = step;
    for (const row of this.loads.values()) row.eligibleSince = null;
  }
  topologyEvent(e,ctx) {
    const fact = proof(e.actual,'TOPOLOGY_FEEDBACK_REQUIRED');
    if (fact) return fact;
    if (!idOk(e.id)) return stop('ELEMENT_REQUIRED','unresolved');
    const sw = this.switches.get(e.id);
    if (['X02','X03'].includes(e.rule)) {
      if (!sw || typeof e.closed !== 'boolean') return stop('SWITCH_POSITION_UNKNOWN','unresolved');
      // X03 再同期开关闭合可提交逐项许可。已有宿主仍可使用已审的汇总许可。
      if (own(e,'resyncPermits')) {
        if (e.rule !== 'X03' || !e.closed || this.mode !== 'I') return stop('INVALID_RESYNC_SCOPE','unresolved');
        for (const [field,reason] of [['path','PATH_PERMISSION_REQUIRED'],['operation','SWITCH_PERMISSION_REQUIRED'],
          ['grounding','GROUNDING_PERMISSION_REQUIRED'],['sync','SYNC_PERMISSION_REQUIRED']]) {
          const gate = proof(e.resyncPermits?.[field],reason);
          if (gate) return gate;
        }
      }
      if (!own(e,'resyncPermits') || own(e,'approved')) {
        const gate = proof(e.approved,'SWITCH_PERMISSION_REQUIRED');
        if (gate) return gate;
      }
      if (e.closed && this.masked(e.id)) return stop('SWITCH_OUTAGE_ACTIVE');
      sw.closed = e.closed;
    } else {
      if (!idOk(e.reason)) return stop('OUTAGE_ID_REQUIRED','unresolved');
      if (own(e,'closed') && (!sw || typeof e.closed !== 'boolean')) return stop('INVALID_SWITCH_FEEDBACK','unresolved');
      const set = this.masks.get(e.id) ?? new Set();
      const load = this.loads.get(e.id);
      if (e.rule === 'X01') {
        set.add(e.reason);
        const source = this.sources.get(e.id) ?? this.units.get(e.id);
        if (source) source.needsOnlineFeedback = true;
        if (load) this.setServed(e.id,false,'OUTAGE/'+e.reason);
        if (sw && own(e,'closed')) sw.closed = e.closed;
        if (this.units.has(e.id) || this.sources.has(e.id)) this.lockRecovery(ctx.step);
      } else {
        if (own(e,'closed')) return stop('REPAIR_NEEDS_SEPARATE_SWITCH_FEEDBACK');
        if (!set.delete(e.reason)) return stop('OUTAGE_ID_NOT_ACTIVE');
        if (load) {
          this.setServed(e.id,false,'WAIT_RESTORE');
          load.reasons = load.reasons.filter(reason => reason !== 'OUTAGE/'+e.reason);
        }
      }
      this.masks.set(e.id,set);
    }
    return e.multiIsland === true ? {status:'boundary',changed:true,reason:'MULTI_ISLAND_BOUNDARY'} : ok();
  }

  loadEvent(e,ctx) {
    if (e.rule === 'L03') {
      const rows = this.loadBatch(e.ids);
      if (!rows) return stop('INVALID_LOAD_BATCH','unresolved');
      const gate = proof(e.actual,'RESTORE_RESET_FACT_REQUIRED');
      if (gate) return gate;
      for (const group of rows) group.eligibleSince = null;
      return ok();
    }
    if (!['G','I'].includes(this.mode)) return stop('ORDINARY_LOAD_ACTION_UNAVAILABLE');
    const candidates = [...this.loads.values()].filter(row => row.stage > 0 && row.served);
    if (e.rule === 'L04') {
      // 规则表 from=L3 指“已用尽允许切除的组”。项目只配一、二级可切负荷，或深级组因故障／待复电
      // 已不在供时，最深可达级低于 L3；以无剩余在供可切组判定，避免物理缺额被静默忽略。
      if (this.mode !== 'I' || candidates.length) return stop('L04_SOURCE_STATE_MISMATCH');
      const gate = proof(e.actual,'PHYSICAL_DEFICIT_UNCONFIRMED') || proof(e.approved,'NO_FEASIBLE_TRANSFER_UNCONFIRMED');
      return gate || ok({changed:false,request:'M05'});
    }
    if (e.rule === 'L01') {
      const gate = proof(e.approved,'SHED_GUARDS_REQUIRED') || proof(e.actual,'SHED_FEEDBACK_REQUIRED');
      if (gate) return gate;
      if (e.cause === 'soc') {
        if (this.mode !== 'I' || this.onlineCount() > 0 || this.shedStep === ctx.step || ctx.shedEdge !== true ||
            !millis(ctx.socSeq) || ctx.socSeq === this.lastShedSeq || e.socSeq !== ctx.socSeq) return stop('NO_FRESH_SHED_EDGE');
      } else if (e.cause === 'economic') {
        if (this.mode !== 'G' || ctx.economicShedPermitted !== true) return stop('ECONOMIC_SHED_NOT_PERMITTED');
        const plan = e.economicEvidence;
        if (!Number.isSafeInteger(plan?.restoreByMs) || plan.restoreByMs <= ctx.timeMs ||
            !Array.isArray(e.ids) || !e.ids.length || e.source_class !== 'synthetic_feedback') return stop('ECONOMIC_SHED_EVIDENCE_REQUIRED');
      } else if (e.cause !== 'capacity') return stop('SHED_CAUSE_REQUIRED','unresolved');
      if (!candidates.length) return stop('NO_SHEDDABLE_GROUP');
      const stage = Math.min(...candidates.map(row => row.stage));
      const targets = candidates.filter(row => row.stage === stage);
      if (own(e,'ids') && (!Array.isArray(e.ids) || !isDeepStrictEqual(targets.map(row => row.id).sort(), [...e.ids].sort()))) return stop('SHED_BATCH_MISMATCH');
      for (const group of targets) this.setServed(group.id,false,'SHED');
      if (e.cause === 'soc') { this.shedStep = ctx.step; this.lastShedSeq = ctx.socSeq; }
      this.lockRecovery(ctx.step);
      return ok({ids:targets.map(row => row.id)});
    }
    const groups = this.loadBatch(e.ids);
    if (!groups || groups.some(row => row.served)) return stop('INVALID_RESTORE_BATCH');
    const gate = proof(e.approved,'RESTORE_GUARDS_REQUIRED');
    if (gate || (this.safetyStep === ctx.step && ctx.stepLockWaived !== true) || groups.some(row => this.masked(row.id))) {
      for (const row of groups) row.eligibleSince = null;
      return gate || stop('RESTORE_LOCKED');
    }
    // V1.17：回放引擎派生的恢复（config.powerBalance）只等 T_rest，不受当步锁限制。
    if (this.restoreStep === ctx.step && ctx.stepLockWaived !== true) return stop('ALREADY_RESTORED_THIS_STEP');
    if (groups.some(row => row.reasons.some(reason => !['SHED','WAIT_RESTORE'].includes(reason)))) return stop('LOAD_OUTAGE_ACTIVE');
    if (groups.some(row => row.stage > 0 && row.reasons.includes('SHED') && 'L'+row.stage !== this.L)) return stop('RESTORE_STAGE_ORDER');
    if (!millis(this.restMs)) return stop('RESTORE_DELAY_UNKNOWN','unresolved');
    for (const row of groups) if (row.eligibleSince == null) row.eligibleSince = ctx.timeMs;
    if (groups.some(row => ctx.timeMs-row.eligibleSince < this.restMs)) return stop('RESTORE_TIMER_PENDING');
    const fact = proof(e.actual,'RESTORE_FEEDBACK_REQUIRED');
    if (fact) return fact;
    for (const row of groups) {
      this.setServed(row.id,true,'WAIT_RESTORE');
      this.setServed(row.id,true,'SHED');
      row.eligibleSince = null;
    }
    this.restoreStep = ctx.step;
    return ok({ids:[...e.ids]});
  }
  loadBatch(ids) {
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || ids.some(id => !this.loads.has(id))) return null;
    return ids.map(id => this.loads.get(id));
  }
}
module.exports = { IslandLayers };
