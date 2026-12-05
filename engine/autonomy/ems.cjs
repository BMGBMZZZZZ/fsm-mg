// 规则型 EMS：按断面实况给出命令与区间出力。功率 MW，电量 MWh，时间分钟。
// 调度次序（每个断面）：P3 快速接管与失电判定（beforeFrame）→ P4 容量校核、减载、启机 → P5 复电、并网、复载、停机 → P6 出力分配。
// 判据是工程上常用的简化规则，不含优化；各项阈值可配置，未配置时的取值列入 parameterDefaults。
'use strict';

const eps = 1e-9;
const tolMW = 1e-7;
const msOf = min => Math.round(min * 60000);
function fail(message, detail) { throw Object.assign(Error(message), {code:'EMS_CONFIG_INVALID', detail}); }
const sum = xs => xs.reduce((a, b) => a + b, 0);

class Ems {
  constructor(scenario, policy = {}, world = {}, plant, profiles, defaults) {
    const config = scenario.config;
    this.config = config;
    this.projectType = scenario.init.projectType;
    this.plant = plant;
    this.profiles = profiles;
    this.stepMin = scenario.stepMin;
    const soc = config.soc;
    this.soc = soc;
    this.pccId = plant.pccId;
    this.storageIds = policy.storagePriority ?? config.storage.map(s => s.id);
    if (new Set(this.storageIds).size !== config.storage.length || !config.storage.every(s => this.storageIds.includes(s.id)))
      fail('ems.storagePriority 须按优先级列出全部储能');
    this.storage = new Map(config.storage.map(s => [s.id, s]));
    this.referenceCandidates = soc.ids.filter(id => this.storage.has(id));
    const d = (key, value, unit, basis, note) => policy[key] ?? defaults('ems.' + key, value, unit, basis, note);
    const shedLevel = soc.shed, startLevel = soc.start ?? soc.shed + 0.15;
    this.reserveSoc = d('reserveSoc', soc.isl ?? startLevel, 'SOC', 'project_default',
      '并网态自发自用放电的下限（离网备用），取 soc.isl，未配置时取 soc.start');
    this.gridMode = d('gridMode', 'self_consumption', '', 'project_default', '并网态储能策略：self_consumption（绿电自用）、peak_shaving（削峰）、backup（只充不放）');
    if (!['self_consumption','peak_shaving','backup'].includes(this.gridMode)) fail('ems.gridMode 无效');
    this.peakShavingMW = policy.peakShavingMW ?? null;
    if (this.gridMode === 'peak_shaving' && !Number.isFinite(this.peakShavingMW)) fail('peak_shaving 须给出 ems.peakShavingMW');
    this.islandPrecharge = {leadMin:policy.plannedIslandPrecharge?.leadMin ?? 360,
      marginSoc:policy.plannedIslandPrecharge?.marginSoc ?? 0.1};
    this.gridCharge = {enabled:policy.gridCharge?.enabled ?? defaults('ems.gridCharge.enabled', true, '布尔', 'project_default',
      '并网态 SOC 低于离网备用时允许从公网充电'), targetSoc:policy.gridCharge?.targetSoc ?? this.reserveSoc,
      hours:policy.gridCharge?.hours ?? null};
    this.respectImportLimit = d('respectImportLimit', true, '布尔', 'project_default',
      '下网功率不超过并网点最大下网功率，不足部分依次由储能、并网柴发和减载承担');
    this.importLimitMW = policy.importLimitMW ?? null;
    this.exportLimitMW = policy.exportLimitMW ?? null;
    this.startSoc = d('startSoc', startLevel, 'SOC', 'project_default', '孤网态参考储能组 SOC 降至此值时启动柴发（K13）');
    this.stopSoc = d('stopSoc', Math.min(0.9, this.startSoc + 0.3), 'SOC', 'project_default', '孤网态 SOC 回升至此值且储能可独立带载时停柴发');
    this.f03Soc = d('f03Soc', shedLevel, 'SOC', 'project_default', '有在线柴发时 SOC 降至此值即把参考转给柴发（F03），保护储能');
    this.f05Soc = d('f05Soc', this.startSoc, 'SOC', 'project_default', 'IG 态 SOC 回升至此值时参考交还储能（F05）');
    this.restoreSocMargin = d('restoreSocMargin', 0.05, 'SOC', 'project_default', '孤网复载要求 SOC 高于 soc.shed + delta 的裕度');
    this.restoreReserveMW = d('restoreReserveMW', 0, 'MW', 'project_default', '复载后须保留的功率裕度');
    this.allowShed = policy.allowShed ?? true;
    this.takeoverReserveRatio = config.gensetTakeover?.reserveRatio ?? 0;
    this.blackstartWaitMin = d('blackstartWaitMin', 30, 'min', 'project_default', '并离网项目失电后等待公网复电的时长，超过后公网仍不可用即走黑启动');
    this.blackstartPrepMin = d('blackstartPrepMin', 5, 'min', 'typical_assumption',
      '失电后确认全黑、并网点与黑启动路径开关分闸（GB/T 47850-2026 第 7.1 条）所需的准备时长');
    this.k11ValidityMin = d('k11ValidityMin', 60, 'min', 'project_default', 'EMS 上报 K11 黑启动许可的有效期');
    this.retryResetMin = policy.blackstartManualResetMin ?? null;
    this.permitPolicy = {delayMin:policy.dispatchPermit?.delayMin ?? 0, validityMin:policy.dispatchPermit?.validityMin ?? 60};
    this.units = new Map();
    for (const u of config.units ?? []) {
      const p = policy.units?.[u.id] ?? {};
      const strategy = p.strategy ?? defaults('ems.units.' + u.id + '.strategy', 'LF', '', 'project_default', '柴发跟踪负荷（LF）；CC 为循环充电');
      if (!['LF','CC'].includes(strategy)) fail('ems.units.' + u.id + '.strategy 须为 LF 或 CC');
      this.units.set(u.id, {strategy, ccLoadRatio:p.ccLoadRatio ?? 0.8, allowGrid:p.allowGrid === true,
        maxAttempts:u.maxAttempts ?? null});
    }
    this.unitOrder = policy.unitPriority ?? [...this.units.keys()];
    this.plannedIslands = (world.plannedIslands ?? []).map(w => ({...w}));
    for (const w of this.plannedIslands) {
      if (!(typeof w.id === 'string' && Number.isFinite(w.startMin) && Number.isFinite(w.endMin) && w.endMin > w.startMin))
        fail('events.plannedIslands 记录无效', w);
      if (this.projectType !== 'grid_tied') fail('计划离网窗口仅适用于并离网项目');
    }
    // V1.9 计划停运：EMS 在 leadMin 内准备（起替代机组、停待检机组），到时给出许可；公网计划停电提前转计划离网。
    this.outagePrep = {leadMin:policy.plannedOutage?.leadMin ?? defaults('ems.plannedOutage.leadMin', 60, 'min', 'project_default',
      '计划停运开始前 EMS 准备替代电源或停待检机组的提前量'),
      gridLeadMin:policy.plannedOutage?.gridLeadMin ?? defaults('ems.plannedOutage.gridLeadMin', 15, 'min', 'project_default',
      '公网计划停电开始前提前计划离网的时间（M02），避免失网转换'),
      controlledMaxMin:policy.plannedOutage?.controlledMaxMin ?? defaults('ems.plannedOutage.controlledMaxMin', 60, 'min', 'project_default',
      '计划停运顺延到期后受控执行（切负荷、停机、交还参考）的最长时间，超过后按强迫停运执行')};
    for (const g of world.gridOutages ?? []) if (g?.planned === true && this.projectType === 'grid_tied') {
      this.plannedIslands.push({id:'PGO/' + g.id, startMin:Math.max(0, g.startMin - this.outagePrep.gridLeadMin), endMin:g.endMin, gridOutage:g.id});
    }
    this.outageLogged = new Set();
    this.outageControl = new Map();
    this.logLimit = policy.logLimit ?? 5000;
    this.decisions = [];
    this.counts = {};
    this.issued = new Map();
    this.issuedAt = null;
    this.tokenSeq = 0;
    this.permits = {};
    this.permitSeq = 0;
    this.dEnteredMin = null;
    this.islandDone = new Set();
    this.lastRestoreStep = null;
  }
  log(t, code, detail = {}) {
    this.counts[code] = (this.counts[code] ?? 0) + 1;
    if (this.decisions.length < this.logLimit) this.decisions.push({timeMin:t, code, ...detail});
  }
  // 同一时刻同一命令只下发一次，被引擎拒绝时不重发，避免同刻循环。
  once(t, key) {
    if (this.issuedAt !== t) { this.issued = new Map(); this.issuedAt = t; }
    if (this.issued.has(key)) return false;
    this.issued.set(key, true);
    return true;
  }
  token(tag) { return 'ems/' + tag + '/' + (this.tokenSeq++); }

  // ---------- 断面量 ----------
  importLimit(view) {
    return this.importLimitMW ?? view.pccLimits?.maxImportMW ?? Infinity;
  }
  exportLimit(view) {
    return this.exportLimitMW ?? view.pccLimits?.maxExportMW ?? Infinity;
  }
  storages(view) {
    return this.storageIds.map(id => {
      const s = this.storage.get(id), src = view.actual.sources.find(x => x.id === id);
      const online = Boolean(src?.online) && ['G','I','B'].includes(view.mode);
      const E = view.energyMWh[id], floor = view.dischargeFloorMWh[id];
      const tolE = 1e-9 * Math.max(1, s.maxMWh);
      const eff = view.storageEfficiencies[id];
      return {id, s, online, E, floor, tolE, eff,
        dcap:online && E > floor + tolE ? s.dischargeMaxMW ?? 0 : 0,
        ccap:online && E < s.maxMWh - tolE ? s.chargeMaxMW ?? 0 : 0};
    });
  }
  groupSoc(view, rows) {
    const refs = rows.filter(r => this.referenceCandidates.includes(r.id) && r.online);
    return refs.length ? Math.min(...refs.map(r => r.E / r.s.baseMWh)) : null;
  }
  unitsOnline(view) {
    return view.actual.units.filter(u => u.online && this.plant.units.has(u.id)).map(u => {
      const r = view.unitRanges[u.id] ?? (u.phase === 'UNLOADING' ? {minMW:0, maxMW:0} : this.plant.range(u.id));
      if (u.phase === 'UNLOADING') return {id:u.id, phase:u.phase, min:0, hardMin:0, max:0, unit:u};
      // min 为运行最小出力（软约束），hardMin 为物理可达下限（硬约束）。
      return {id:u.id, phase:u.phase, min:Math.min(r.maxMW, Math.max(r.minMW, this.plant.operationalMinMW(u.id))), hardMin:r.minMW,
        max:r.maxMW, unit:u};
    });
  }
  loadMW(view, ids = null) {
    return sum(view.actual.loads.filter(g => ids ? ids.includes(g.id) : g.served).map(g => view.demandMW[g.id] ?? 0));
  }
  renewables(view) {
    const out = {};
    for (const [id, mw] of Object.entries(view.renewableAvailableMW ?? {})) {
      const src = view.actual.sources.find(x => x.id === id);
      out[id] = src?.online && ['G','I'].includes(view.mode) ? mw : 0;
    }
    return out;
  }
  aux(view, loadMW) {
    const p = this.profiles.at(view.timeMin);
    return {acAuxMW:p.acAuxMW, lossMW:this.profiles.lossRatio * loadMW};
  }
  // K14 简化：在线机组可达出力之和不小于所需出力 ×(1+备用率)。
  k14(view, requiredMW) {
    const units = this.unitsOnline(view).filter(u => u.phase === 'ONLINE');
    const cap = sum(units.map(u => u.max));
    return {ok:units.length > 0 && cap + eps >= requiredMW * (1 + this.takeoverReserveRatio), units, cap};
  }

  // ---------- P3：同帧快速判定（在引擎消费外部事件前补充） ----------
  beforeFrame(view, frame) {
    const t = view.timeMin;
    const out = {facts:{}, actions:[]};
    const actions = frame?.actions ?? [];
    const lost = new Set(actions.filter(a => a.rule === 'X01').map(a => a.id));
    if (view.mode === 'D' && this.dEnteredMin === null) this.dEnteredMin = view.lastModeTransition?.timeMin ?? t;
    if (view.mode !== 'D') this.dEnteredMin = null;
    if (view.mode === 'G' && frame?.facts?.gridLost === true && frame.facts.fastTransfer === undefined && !frame.transferEvidence) {
      Object.assign(out, this.transfer(view, lost));
      return out;
    }
    if (view.mode === 'I') {
      const ref = view.reference;
      const required = this.loadMW(view) + sum(Object.values(this.aux(view, this.loadMW(view)))) -
        sum(Object.values(this.renewables(view)).map(x => x));
      if (lost.has(ref.id)) {
        // 参考源退出：储能参考可由已带载柴发 F03 接替；柴发参考退出（IG→IE）首期不支持，按物理失电处理。
        const k14 = this.k14(view, Math.max(0, required));
        if (ref.kind === 'ess' && k14.ok) {
          const id = k14.units.reduce((a, b) => b.max > a.max ? b : a).id;
          out.actions.push({rule:'F03', id, actual:true, approved:true, token:this.token('f03-ref-lost/' + id)});
          this.log(t, 'REFERENCE_LOST_GENSET_TAKEOVER', {lost:ref.id, to:id});
        } else {
          out.facts.physicalBlackout = true;
          this.log(t, 'REFERENCE_LOST_BLACKOUT', {lost:ref.id, kind:ref.kind, k14:k14.cap});
        }
      } else if (view.F === 'IEG' && this.soc.bs !== null && view.socArmed.bs && view.soc !== null && view.soc <= this.soc.bs + 1e-9) {
        // 储备边沿：在线柴发能连续接管即 F03，否则明确 f03Ready=false，交由 M11 受控停机。
        const k14 = this.k14(view, Math.max(0, required));
        if (k14.ok) {
          const id = k14.units.reduce((a, b) => b.max > a.max ? b : a).id;
          out.actions.push({rule:'F03', id, actual:true, approved:true, token:this.token('f03-bs-edge/' + id)});
          this.log(t, 'BS_EDGE_GENSET_TAKEOVER', {to:id, soc:view.soc});
        } else out.facts.f03Ready = false;
      }
    }
    if (!out.actions.length) delete out.actions;
    if (!Object.keys(out.facts).length) delete out.facts;
    return out;
  }
  // 失网瞬间的即时保供（K01～K03 简化）：参考储能有效且有可用能量，本地可调出力不小于失网后所需；
  // 不足时按级次同帧减载，仍不足即判定不能即时保供（M03）。
  transfer(view, lost) {
    const t = view.timeMin;
    const rows = this.storages({...view, mode:'I', dischargeFloorMWh:Object.fromEntries(this.storageIds.map(id => {
      const s = this.storage.get(id);
      return [id, this.soc.bs !== null && this.soc.ids.includes(id) && view.reserveRelease !== true ? this.soc.bs * s.baseMWh : s.minMWh];
    }))}).filter(r => !lost.has(r.id));
    const ref = rows.filter(r => this.referenceCandidates.includes(r.id) && r.dcap > 0).sort((a, b) => (b.E - b.floor) - (a.E - a.floor))[0];
    const units = this.unitsOnline(view).filter(u => u.phase === 'ONLINE' && !lost.has(u.id));
    const re = sum(Object.entries(this.renewables({...view, mode:'I'})).filter(([id]) => !lost.has(id)).map(([, mw]) => mw));
    const capability = sum(rows.map(r => r.dcap)) + sum(units.map(u => u.max)) + re;
    const served = view.actual.loads.filter(g => g.served && !lost.has(g.id));
    const need = ids => { const l = this.loadMW(view, ids); return l + sum(Object.values(this.aux(view, l))); };
    let ids = served.map(g => g.id);
    const sheds = [];
    const reference = ref ? {kind:'ess', id:ref.id} : units.length ? {kind:'genset', id:units.reduce((a, b) => b.max > a.max ? b : a).id} : null;
    while (reference && need(ids) > capability + tolMW && this.allowShed) {
      const stages = served.filter(g => ids.includes(g.id) && g.stage > 0).map(g => g.stage);
      if (!stages.length) break;
      const stage = Math.min(...stages);
      const cut = served.filter(g => ids.includes(g.id) && g.stage === stage).map(g => g.id);
      sheds.push({rule:'L01', cause:'capacity', ids:cut, actual:true, approved:true, token:this.token('transfer-shed/' + stage)});
      ids = ids.filter(id => !cut.includes(id));
    }
    const ok = reference !== null && need(ids) <= capability + tolMW;
    if (ok && sheds.length) this.shedStep = view.step;
    this.log(t, ok ? 'GRID_LOSS_FAST_TRANSFER' : 'GRID_LOSS_NO_TRANSFER', {reference, capabilityMW:capability,
      requiredMW:need(ids), shedStages:sheds.map(a => a.ids)});
    if (!ok) return {facts:{fastTransfer:false}};
    return {facts:{fastTransfer:true}, reference, ...(sheds.length ? {actions:sheds} : {})};
  }

  // ---------- 调度许可（合成的调度机构：请求后按延时下达） ----------
  permit(view, rule) {
    if (this.config.dispatchPermitRequired !== true) return {ready:true, permit:undefined};
    const t = view.timeMin;
    let p = this.permits[rule];
    if (p && (p.validUntilMin < t - eps || view.usedDispatchPermits.includes(p.id))) p = null;
    if (!p) {
      p = this.permits[rule] = {id:'DP-' + rule + '-' + (++this.permitSeq), rule, grantedAtMin:t + this.permitPolicy.delayMin,
        validUntilMin:t + this.permitPolicy.delayMin + this.permitPolicy.validityMin};
      this.log(t, 'DISPATCH_PERMIT_REQUESTED', {rule, id:p.id, grantedAtMin:p.grantedAtMin});
    }
    if (p.grantedAtMin > t + eps) return {ready:false, wake:p.grantedAtMin};
    return {ready:true, permit:{...p}};
  }
  gridStableDue(view) {
    const g = view.gridAvailability;
    if (view.pccId === null || view.actual.outages[view.pccId]?.length || g.status !== 'available') return null;
    const stable = this.config.gridStableMin ?? 0;
    return g.sinceMin === null ? -Infinity : g.sinceMin + stable;
  }
  islandWindow(t) {
    return this.plannedIslands.find(w => w.startMin <= t + eps && t < w.endMin - eps) ?? null;
  }

  // ---------- V1.9 计划停运 ----------
  plannedOutagesSoon(view) {
    const t = view.timeMin;
    return this.plant.outages.filter(w => w.planned === true && !this.plant.emitted.has('out+' + w.id) &&
      w.startMin <= t + this.outagePrep.leadMin + eps && w.endMin > t + eps);
  }
  // 计划停运开始的阻碍；null 表示可以开始。excludeUnit 用于判断某台在线机组是否为准备所需。
  outageBlocker(w, view, excludeUnit = null) {
    const id = w.element;
    const unit = view.actual.units.find(u => u.id === id);
    // 柴发黑启动机组在失电恢复期间（D/B）不检修。
    const bsUnit = this.config.blackstart?.sourceKind === 'genset' && this.config.blackstart.unitId === id;
    if (unit && bsUnit && ['D','B'].includes(view.mode)) return 'BLACKSTART_SOURCE';
    if (unit) return ['OFF','LOCKED'].includes(unit.phase) ? null : 'UNIT_RUNNING';
    if (!this.storage.has(id)) return null;
    if (view.mode === 'B') return 'BLACKSTART_IN_PROGRESS';
    if (view.mode !== 'I') return null;
    const rows = this.storages(view).filter(r => r.id !== id);
    const online = this.unitsOnline(view).filter(u => u.phase === 'ONLINE' && u.id !== id && u.id !== excludeUnit);
    // 退出的是孤网参考储能时须有在线机组同帧接管参考（F03）。
    if (view.reference.kind === 'ess' && view.reference.id === id && !online.length) return 'NO_ALTERNATE_REFERENCE';
    const cap = sum(rows.map(r => r.dcap)) + sum(online.map(u => u.max));
    const peak = Math.max(this.forecastNetPeak(view, Math.min(w.endMin, view.timeMin + 60)).mw, 0);
    return cap < 1.1 * peak - tolMW ? 'POWER' : null;
  }
  // 顺延到期后的受控执行（v1.2）：EMS 先切负荷、停机或交还参考，条件满足后开始停运；
  // 已无可切负荷而储能停运仍缺替代参考或功率时接受停运（记 PLANNED_OUTAGE_ACCEPTED）；
  // 受控执行超过 controlledMaxMin 仍未就绪时按强迫停运执行（PLANNED_OUTAGE_FORCED，运行中的机组 U10）。
  plannedOutageClearance(w, view) {
    const t = view.timeMin, reason = this.outageBlocker(w, view);
    const ctl = this.outageControl.get(w.id);
    if (!reason || ctl?.accepted) {
      this.log(t, 'PLANNED_OUTAGE_START', {id:w.id, element:w.element, deferredMin:t - w.plannedStartMin,
        ...(ctl ? {controlled:true, ...(reason ? {residual:reason} : {})} : {})});
      this.outageControl.delete(w.id);
      return {ok:true};
    }
    const due = t + this.plant.plannedRetryMin > w.plannedStartMin + w.maxDeferMin + eps;
    // 黑启动相关原因不受到期约束：失电恢复期间不检修黑启动机组，也不在 B 态退出储能。
    if (due && !['BLACKSTART_IN_PROGRESS', 'BLACKSTART_SOURCE'].includes(reason)) {
      if (!ctl) {
        this.outageControl.set(w.id, {sinceMin:t, accepted:false});
        this.log(t, 'PLANNED_OUTAGE_CONTROLLED', {id:w.id, element:w.element, reason});
      } else if (t - ctl.sinceMin > this.outagePrep.controlledMaxMin + eps) {
        this.log(t, 'PLANNED_OUTAGE_FORCED', {id:w.id, element:w.element, reason, deferredMin:t - w.plannedStartMin});
        this.outageControl.delete(w.id);
        return {ok:false, forced:true, reason};
      }
    } else if (!this.outageLogged.has(w.id + '/' + reason)) {
      this.outageLogged.add(w.id + '/' + reason);
      this.log(t, 'PLANNED_OUTAGE_DEFERRED', {id:w.id, element:w.element, reason});
    }
    return {ok:false, reason};
  }

  controlledOutage(view, plan) {
    const t = view.timeMin;
    for (const [id, ctl] of this.outageControl) {
      const w = this.plant.outages.find(x => x.id === id);
      if (!w || this.plant.emitted.has('out+' + w.id) || ctl.accepted) continue;
      const reason = this.outageBlocker(w, view);
      if (!reason) continue;
      const online = this.unitsOnline(view).filter(u => u.phase === 'ONLINE');
      const unit = online.find(u => u.id === w.element);
      const isRef = unit && view.reference.kind === 'genset' && view.reference.id === unit.id;
      const others = sum(online.filter(u => u.id !== w.element).map(u => u.max));
      const essCap = sum(plan.rows.filter(r => r.id !== w.element).map(r => r.dcap));
      const peak = Math.max(0, plan.netMW, this.forecastNetPeak(view, Math.min(w.endMin, t + 60)).mw);
      const short = view.mode === 'I' && (reason === 'POWER' || reason === 'NO_ALTERNATE_REFERENCE' ||
        (unit && essCap + others < 1.1 * peak - tolMW));
      if (short) {
        const served = view.actual.loads.filter(g => g.served && g.stage > 0);
        if (served.length) {
          const stage = Math.min(...served.map(g => g.stage));
          if (!this.once(t, 'L01/' + stage)) return null;
          const ids = served.filter(g => g.stage === stage).map(g => g.id);
          this.log(t, 'PLANNED_OUTAGE_SHED', {id:w.id, ids, stage, reason});
          this.shedStep = view.step;
          return [{rule:'L01', cause:'capacity', ids, actual:true, approved:true, token:this.token('po-shed/' + stage)}];
        }
        if (!unit) {
          // 已无可切负荷：储能停运后由余下电源与 L04/M05 处理，记录接受。
          ctl.accepted = true;
          this.log(t, 'PLANNED_OUTAGE_ACCEPTED', {id:w.id, element:w.element, reason, peakMW:peak, capabilityMW:essCap + others});
          continue;
        }
      }
      if (!unit) continue;
      if (isRef) {
        const ref = plan.rows.find(r => this.referenceCandidates.includes(r.id) && r.online && r.dcap > 0);
        if (ref && this.once(t, 'F05')) {
          this.log(t, 'REFERENCE_TO_STORAGE', {to:ref.id, soc:plan.soc, cause:'PLANNED_OUTAGE'});
          return [{rule:'F05', id:ref.id, actual:true, approved:true, token:this.token('f05/' + ref.id)}];
        }
        continue;
      }
      if (short) continue;
      const dueMs = (unit.unit.onSinceMs ?? 0) + (unit.unit.minOnMs ?? 0);
      if (dueMs > msOf(t)) continue;
      if (this.once(t, 'U05/' + unit.id)) {
        this.log(t, 'UNIT_STOP', {id:unit.id, soc:plan.soc, mode:view.mode, reason:'PLANNED_OUTAGE'});
        return [{rule:'U05', id:unit.id, actual:true, approved:true, token:this.token('stop/' + unit.id)}];
      }
    }
    return null;
  }

  // ---------- P4～P6 ----------
  afterFrame(view) {
    const t = view.timeMin;
    if (view.mode === 'D') return this.recover(view);
    if (view.mode === 'B') {
      // B 态由黑启动源平衡：储能黑启动为黑启动储能；柴发黑启动为黑启动机组（建压带载前无平衡源，交流辅电记 0）。
      const genset = this.config.blackstart.sourceKind === 'genset';
      const unitOnline = genset && this.unitsOnline(view).some(u => u.id === this.config.blackstart.unitId && u.phase === 'ONLINE');
      return {supply:{balanceBy:genset ? (unitOnline ? this.config.blackstart.unitId : null) : this.config.blackstart.storageId,
        storageMW:{}, unitMW:{}, renewableMW:Object.fromEntries(Object.keys(view.renewableAvailableMW ?? {}).map(id => [id, 0]))}};
    }
    const wake = [];
    // 模式命令：并网恢复、计划离网。
    const modeCmd = this.modeCommands(view, wake);
    if (modeCmd) return {frame:modeCmd};
    let plan = this.dispatch(view, wake);
    const commands = [];
    // 参考转移。
    const socNow = plan.soc;
    if (view.mode === 'I' && view.F === 'IEG' && socNow !== null && (socNow <= this.f03Soc + 1e-12 || plan.refAtFloor)) {
      const k14 = this.k14(view, Math.max(0, plan.netMW));
      if (k14.ok && this.once(t, 'F03')) {
        const id = k14.units.reduce((a, b) => b.max > a.max ? b : a).id;
        commands.push({rule:'F03', id, actual:true, approved:true, token:this.token('f03/' + id)});
        this.log(t, 'REFERENCE_TO_GENSET', {to:id, soc:socNow});
      }
    }
    if (view.mode === 'I' && view.F === 'IG' && socNow !== null && socNow >= this.f05Soc - 1e-12) {
      const ref = plan.rows.find(r => this.referenceCandidates.includes(r.id) && r.online && r.dcap > 0);
      if (ref && this.once(t, 'F05')) {
        commands.push({rule:'F05', id:ref.id, actual:true, approved:true, token:this.token('f05/' + ref.id)});
        this.log(t, 'REFERENCE_TO_STORAGE', {to:ref.id, soc:socNow});
      }
    }
    if (commands.length) return {frame:{actions:commands}};
    // P4：容量不足时减载；同帧已无可切组的孤网物理缺额走 L04（M05）。
    // 孤网中参考储能 SOC 已降到 soc.shed 及以下时，储能不再计作可持续容量：净负荷超过在线机组可达出力即每主步减一级，
    // 使在线机组满足 K14 后接管参考（F03），或在无机组时延缓到达 SOC_bs。
    const sustained = sum(this.unitsOnline(view).filter(u => u.phase === 'ONLINE').map(u => u.max));
    const energyShort = view.mode === 'I' && view.reference.kind === 'ess' && socNow !== null &&
      socNow <= this.soc.shed + 1e-12 && plan.netMW > sustained + tolMW && this.shedStep !== view.step;
    if (energyShort && this.allowShed && plan.deficitMW <= tolMW) {
      const served = view.actual.loads.filter(g => g.served && g.stage > 0);
      if (served.length && this.once(t, 'L01')) {
        const stage = Math.min(...served.map(g => g.stage));
        const ids = served.filter(g => g.stage === stage).map(g => g.id);
        this.log(t, 'ENERGY_SHED', {ids, stage, soc:socNow, netMW:plan.netMW, sustainedMW:sustained});
        this.shedStep = view.step;
        return {frame:{actions:[{rule:'L01', cause:'capacity', ids, actual:true, approved:true, token:this.token('energy-shed/' + stage)}]}};
      }
    }
    if (plan.deficitMW > tolMW && this.allowShed) {
      const served = view.actual.loads.filter(g => g.served && g.stage > 0);
      // 同一时刻切一级后仍有缺额则继续切下一级（每级只发一次，避免同刻往复）。
      const stage = served.length ? Math.min(...served.map(g => g.stage)) : null;
      if (served.length && this.once(t, 'L01/' + stage)) {
        const ids = served.filter(g => g.stage === stage).map(g => g.id);
        this.log(t, 'CAPACITY_SHED', {ids, stage, deficitMW:plan.deficitMW, mode:view.mode});
        this.shedStep = view.step;
        return {frame:{actions:[{rule:'L01', cause:'capacity', ids, actual:true, approved:true, token:this.token('shed/' + stage)}]}};
      }
      if (!served.length && view.mode === 'I' && this.once(t, 'L04')) {
        this.log(t, 'ESSENTIAL_LOAD_UNBALANCED', {deficitMW:plan.deficitMW});
        return {frame:{actions:[{rule:'L04', actual:true, approved:true, token:this.token('l04')}]}};
      }
    }
    // 机组启停（启动请求不增加当前容量）。
    const ctl = this.outageControl.size ? this.controlledOutage(view, plan) : null;
    if (ctl) return {frame:{actions:ctl}};
    const unitCmd = this.commitment(view, plan, wake);
    if (unitCmd) return {frame:{actions:[unitCmd]}};
    // P5：复载。
    const restore = this.restore(view, plan, wake);
    if (restore) return {frame:{actions:restore}};
    // P6：出力与下一控制断面。
    if (plan.deficitMW > tolMW) this.log(t, view.mode === 'G' ? 'IMPORT_LIMIT_EXCEEDED' : 'DEFICIT_UNRESOLVED', {deficitMW:plan.deficitMW});
    const due = [...wake, ...plan.wake].filter(x => Number.isFinite(x) && x > t + eps);
    return {supply:plan.supply, wakeMin:due.length ? Math.min(...due) : null};
  }

  modeCommands(view, wake) {
    const t = view.timeMin;
    if (this.projectType !== 'grid_tied') return null;
    const win = this.islandWindow(t);
    if (view.mode === 'G' && win && !this.islandDone.has(win.id)) {
      const rows = this.storages(view);
      const soc = this.groupSoc(view, rows);
      const need = this.soc.isl ?? this.soc.bs ?? 0;
      if (soc === null || soc + 1e-12 < need) {
        if (this.once(t, 'M02-defer')) this.log(t, 'PLANNED_ISLAND_DEFERRED', {window:win.id, soc, socIsl:need});
        return null;
      }
      const ref = rows.filter(r => this.referenceCandidates.includes(r.id) && r.dcap > 0).sort((a, b) => b.E - a.E)[0];
      if (!ref) return null;
      // 功率可行性：在线储能与在线机组的放电能力须覆盖离网后一小时内（或至窗口结束）净负荷峰值的 1.1 倍，否则推迟。
      const capability = sum(rows.map(r => r.dcap)) + sum(this.unitsOnline(view).filter(u => u.phase === 'ONLINE').map(u => u.max));
      const peak = Math.max(this.forecastNetPeak(view, Math.min(win.endMin, t + 60)).mw, 0);
      if (capability < 1.1 * peak - tolMW) {
        // V1.9 公网计划停电不可推迟：先按等级切可切负荷到离网能力以内再计划离网，不等失网后被动转换。
        if (win.gridOutage && this.allowShed) {
          const served = view.actual.loads.filter(g => g.served && g.stage > 0);
          const stage = served.length ? Math.min(...served.map(g => g.stage)) : null;
          if (served.length && this.once(t, 'L01/' + stage)) {
            const ids = served.filter(g => g.stage === stage).map(g => g.id);
            this.log(t, 'PLANNED_ISLAND_SHED', {window:win.id, ids, stage, capabilityMW:capability, peakMW:peak});
            this.shedStep = view.step;
            return {actions:[{rule:'L01', cause:'capacity', ids, actual:true, approved:true, token:this.token('pi-shed/' + stage)}]};
          }
        }
        if (this.once(t, 'M02-defer-power')) this.log(t, 'PLANNED_ISLAND_DEFERRED', {window:win.id, reason:'POWER', capabilityMW:capability, peakMW:peak});
        wake.push(this.profiles.nextChange(t));
        return null;
      }
      const p = this.permit(view, 'M02');
      if (!p.ready) { wake.push(p.wake); return null; }
      if (!this.once(t, 'M02')) return null;
      this.islandDone.add(win.id);
      this.log(t, 'PLANNED_ISLAND', {window:win.id, soc, reference:ref.id});
      return {facts:{plannedIslandComplete:true, ...(p.permit ? {dispatchPermit:p.permit} : {})}, reference:{kind:'ess', id:ref.id},
        actions:[{rule:'X03', id:this.pccId, closed:false, actual:true, approved:true, token:this.token('pcc-open')}]};
    }
    // 计划离网期间公网仍可用：储能降到启机阈值且在线机组带不起净负荷时提前结束离网，不走减载或受控停机。
    let abort = false;
    if (view.mode === 'I' && win && !win.gridOutage && this.islandDone.has(win.id)) {
      const soc = this.groupSoc(view, this.storages(view));
      const unitCap = sum(this.unitsOnline(view).filter(u => u.phase === 'ONLINE').map(u => u.max));
      const net = this.loadMW(view) * (1 + this.profiles.lossRatio) - sum(Object.values(this.renewables(view)));
      abort = soc !== null && soc <= this.startSoc + 1e-12 && net > unitCap + tolMW;
      if (abort && this.once(t, 'M02-abort')) this.log(t, 'PLANNED_ISLAND_ABORTED', {window:win.id, soc});
    }
    if (view.mode === 'I' && (!win || abort)) {
      const due = this.gridStableDue(view);
      if (due === null) return null;
      if (due > t + eps) { wake.push(due); return null; }
      const p = this.permit(view, 'M04');
      if (!p.ready) { wake.push(p.wake); return null; }
      if (!this.once(t, 'M04')) return null;
      this.log(t, 'RESYNC', {});
      return {facts:{resyncComplete:true, ...(p.permit ? {dispatchPermit:p.permit} : {})}, reference:{kind:'grid', id:this.pccId},
        actions:[{rule:'X03', id:this.pccId, closed:true, actual:true, approved:true,
          resyncPermits:{path:true, operation:true, grounding:true, sync:true}, token:this.token('pcc-close')}]};
    }
    return null;
  }

  recover(view) {
    const t = view.timeMin, wake = [];
    const supply = {};
    if (this.projectType === 'grid_tied') {
      const due = this.gridStableDue(view);
      if (due !== null && due <= t + eps) {
        const p = this.permit(view, 'M06');
        if (p.ready && this.once(t, 'M06')) {
          this.log(t, 'DEAD_BUS_GRID_RESTORE', {});
          return {frame:{facts:{deadBusGridComplete:true, ...(p.permit ? {dispatchPermit:p.permit} : {})},
            reference:{kind:'grid', id:this.pccId}, supply:{balanceBy:'grid'},
            actions:[{rule:'X03', id:this.pccId, closed:true, actual:true, approved:true, token:this.token('pcc-dead-bus')}]}};
        }
        if (!p.ready) wake.push(p.wake);
      } else if (due !== null) wake.push(due);
    }
    const bs = view.blackstart;
    if (bs && this.config.blackstart) {
      const entered = this.dEnteredMin ?? t;
      const gridWaitDue = entered + (this.projectType === 'grid_tied' ? Math.max(this.blackstartWaitMin, this.blackstartPrepMin) : this.blackstartPrepMin);
      const retryDue = bs.lastFailureMin === null ? -Infinity : bs.lastFailureMin + bs.retry.minIntervalMin;
      if (bs.attempts >= bs.retry.maxAttempts && this.retryResetMin !== null && bs.lastFailureMin !== null) {
        const reset = bs.lastFailureMin + this.retryResetMin;
        if (reset <= t + eps && this.once(t, 'bs-reset')) {
          this.log(t, 'BLACKSTART_RETRY_RESET', {attempts:bs.attempts});
          return {frame:{recovery:{blackstartRetryReset:true}}};
        }
        wake.push(reset);
      }
      // 受控停机后须 K16 接续窗口成立才可能进入 B；窗口未成立时不上报，避免许可反复过期。
      const k16Pending = view.controlledShutdown && !bs.k16;
      // 黑启动储能处于退出中时不是合格黑启动源（K11），修复后再上报。
      const sourceOut = Boolean(view.actual.outages[bs.sourceId]?.length);
      // M08 后孤网能否维持：黑启动储能高于孤网放电下限（含 SOC_bs 预留），或在线新能源足以供交流辅电并留出最小充电功率。
      // 两者都不满足时 M08 后会立即失衡再失电，此时不发起黑启动，等曲线下一分段（如日出）再判。
      const sustain = this.blackstartSustainable(view);
      if (!sustain.ok) {
        if (this.once(this.dEnteredMin ?? t, 'bs-unsustainable')) this.log(t, 'BLACKSTART_NOT_SUSTAINABLE', sustain);
        wake.push(this.profiles.nextChange(t));
      }
      const ready = !sourceOut && bs.energyOK && sustain.ok && bs.attempts < bs.retry.maxAttempts && retryDue <= t + eps && gridWaitDue <= t + eps && !k16Pending;
      if (k16Pending && bs.pvSinceMin !== null) wake.push(bs.pvSinceMin + this.config.blackstart.pvStableMin);
      // 柴发黑启动源闭锁时，到复归时刻再判。
      if (bs.sourceKind === 'genset' && !bs.energyOK) {
        const u = view.actual.units.find(x => x.id === bs.sourceId);
        if (u?.retryDueMs != null) wake.push(u.retryDueMs / 60000 + 1e-6);
      }
      if (ready && view.recovery.k11Other !== true && this.once(t, 'K11')) {
        this.log(t, 'BLACKSTART_REQUESTED', {attempt:bs.attempts + 1, k16:bs.k16, controlledShutdown:view.controlledShutdown});
        return {frame:{recovery:{k11Other:true, validUntilMin:t + this.k11ValidityMin,
          ...(this.projectType === 'grid_tied' ? {deadBusGridComplete:false, gridRestorePriority:false} : {})}}};
      }
      for (const due of [gridWaitDue, retryDue]) if (due > t + eps) wake.push(due);
      // 只在源状态由可用变为不可用时记一条，避免每次唤醒重复记录。
      if (!bs.energyOK && this.bsSourceWasOK !== false) {
        this.log(t, bs.sourceKind === 'genset' ? 'BLACKSTART_UNIT_UNAVAILABLE' : 'BLACKSTART_ENERGY_INSUFFICIENT',
          {sourceId:bs.sourceId});
      }
      this.bsSourceWasOK = bs.energyOK;
    }
    const due = wake.filter(x => Number.isFinite(x) && x > t + eps);
    return {supply, wakeMin:due.length ? Math.min(...due) : null};
  }

  blackstartSustainable(view) {
    // 柴发黑启动：M08 后由机组带载（燃料按充足计），可持续判据只用于储能黑启动。
    if (this.config.blackstart.sourceKind === 'genset') return {ok:true, source:'genset'};
    const id = this.config.blackstart.storageId, s = this.storage.get(id);
    const floorI = Math.max(s.auxCutoffMWh ?? s.minMWh ?? 0, this.soc.bs != null ? this.soc.bs * s.baseMWh : 0);
    const essOk = view.energyMWh[id] > floorI + 0.01 * s.baseMWh;
    const re = this.profiles.minRenewableSum(view.timeMin, view.timeMin + this.plant.bsSustainMin, rid => !view.actual.outages[rid]?.length);
    const need = this.profiles.at(view.timeMin).acAuxMW + (this.config.blackstart.minChargeMW ?? 0);
    return {ok:essOk || 0.8 * re >= need - tolMW, essOk, energyMWh:view.energyMWh[id], floorMWh:floorI, renewableMW:re, needMW:need};
  }

  // 出力分配。返回 supply、缺额 deficitMW（并网态为超过下网限值的部分）与唤醒时刻。
  dispatch(view, wake) {
    const t = view.timeMin, mode = view.mode;
    const rows = this.storages(view);
    const re = this.renewables(view);
    const reMW = sum(Object.values(re));
    const loadMW = this.loadMW(view);
    const aux = this.aux(view, loadMW);
    const net = loadMW + aux.acAuxMW + aux.lossMW - reMW;
    const units = this.unitsOnline(view);
    const unitMW = Object.fromEntries(units.map(u => [u.id, 0]));
    const ess = Object.fromEntries(rows.map(r => [r.id, 0]));
    const soc = this.groupSoc(view, rows);
    let curtail = 0, deficit = 0, r;
    const planWake = [];
    const crossing = (row, mw, targetE) => {
      // mw>0 放电、<0 充电；返回到达目标能量的时刻。
      if (Math.abs(mw) < tolMW) return null;
      const rate = mw > 0 ? -(mw / row.eff.dischargeEfficiency) : -mw * row.eff.chargeEfficiency;
      const dt = 60 * (targetE - row.E) / rate;
      return dt > eps ? t + dt : null;
    };
    if (mode === 'G') {
      const imp = this.importLimit(view), exp = this.exportLimit(view);
      for (const u of units) {
        const p = this.units.get(u.id);
        unitMW[u.id] = p?.allowGrid && p.strategy === 'CC' ? Math.max(u.min, Math.min(u.max, p.ccLoadRatio * u.max)) : u.min;
      }
      r = net - sum(Object.values(unitMW));
      const upcoming = this.plannedIslands.find(w => !this.islandDone.has(w.id) && w.startMin > t + eps && w.startMin <= t + this.stepMin + eps);
      // 计划离网前一主步把交换功率调到零附近（GB/T 33589-2026 第 10.3.2 条“宜”）。
      for (const row of rows) {
        if (r < 0) { const c = Math.min(-r, row.ccap); ess[row.id] = -c; r += c; continue; }
        const islandSoonD = this.plannedIslands.some(w => !this.islandDone.has(w.id) && w.endMin > t + eps && w.startMin <= t + this.islandPrecharge.leadMin + eps);
        const keepSoc = islandSoonD && !upcoming ? Math.max(this.reserveSoc, (this.soc.isl ?? 0) + this.islandPrecharge.marginSoc) : upcoming ? 0 : this.reserveSoc;
        const reserveE = Math.max(row.floor, keepSoc * row.s.baseMWh);
        const canDischarge = row.dcap > 0 && row.E > reserveE + row.tolE && (this.gridMode !== 'backup' || upcoming);
        if (r > 0 && canDischarge) {
          const want = this.gridMode === 'peak_shaving' && !upcoming ? Math.max(0, r - this.peakShavingMW) : r;
          const d = Math.min(want, row.dcap);
          if (d > tolMW) {
            ess[row.id] = d; r -= d;
            const due = crossing(row, d, reserveE);
            if (due) planWake.push(due);
          }
        }
      }
      // 并网充电至离网备用 SOC（可限时段）。
      const hour = (t % 1440) / 60;
      const inHours = !this.gridCharge.hours || this.gridCharge.hours.some(([a, b]) => a <= b ? hour >= a && hour < b : hour >= a || hour < b);
      // 计划离网前 leadMin 内把充电目标提到 SOC_isl + 裕度（不受充电时段限制）。
      const islandSoon = this.plannedIslands.some(w => !this.islandDone.has(w.id) && w.endMin > t + eps && w.startMin <= t + this.islandPrecharge.leadMin + eps);
      const targetSoc = islandSoon ? Math.max(this.gridCharge.targetSoc, (this.soc.isl ?? 0) + this.islandPrecharge.marginSoc) : this.gridCharge.targetSoc;
      if ((this.gridCharge.enabled && inHours) || islandSoon) for (const row of rows) {
        const targetE = Math.min(row.s.maxMWh, targetSoc * row.s.baseMWh);
        if (ess[row.id] > 0 || row.E >= targetE - row.tolE) continue;
        const room = Math.max(0, (this.respectImportLimit ? imp : Infinity) - Math.max(0, r));
        const c = Math.min(row.ccap + ess[row.id], room);
        if (c > tolMW) {
          ess[row.id] -= c; r += c;
          const due = crossing(row, ess[row.id], targetE);
          if (due) planWake.push(due);
        }
      }
      if (this.respectImportLimit && r > imp + tolMW) {
        let extra = r - imp;
        for (const u of units) {
          const p = this.units.get(u.id);
          if (!p?.allowGrid) continue;
          const up = Math.min(extra, u.max - unitMW[u.id]);
          unitMW[u.id] += up; extra -= up;
        }
        for (const row of rows) {
          if (extra <= tolMW) break;
          const more = Math.min(extra, Math.max(0, row.dcap - Math.max(0, ess[row.id])));
          if (ess[row.id] < 0) { const back = Math.min(extra, -ess[row.id]); ess[row.id] += back; extra -= back; continue; }
          ess[row.id] += more; extra -= more;
        }
        deficit = Math.max(0, extra);
        r = imp + deficit;
      }
      if (r < -exp - tolMW) {
        curtail = Math.min(reMW, -exp - r);
        r += curtail;
      }
      const supply = this.supply('grid', re, reMW, curtail, ess, unitMW, aux);
      return {supply, deficitMW:deficit, netMW:net, rows, soc, wake:planWake, refAtFloor:false};
    }
    // 孤网
    const refId = view.reference.id;
    if (view.reference.kind === 'ess') {
      const ref = rows.find(x => x.id === refId);
      const active = units.filter(u => u.phase === 'ONLINE');
      const minSum = sum(active.map(u => u.min)), maxSum = sum(active.map(u => u.max));
      const cc = active.some(u => this.units.get(u.id)?.strategy === 'CC') && soc !== null && soc < this.stopSoc;
      const ccTarget = sum(active.map(u => this.units.get(u.id)?.strategy === 'CC' ? this.units.get(u.id).ccLoadRatio * u.max : u.min));
      let total = active.length ? Math.max(minSum, Math.min(maxSum, cc ? Math.max(net, ccTarget) : net)) : 0;
      const chargeCap = sum(rows.map(x => x.ccap)), dischargeCap = sum(rows.map(x => x.dcap));
      // 储能吸收不了的多余出力先降机组到运行最小、再弃新能源，仍多余则机组降到运行最小以下（低载，计入指标）。
      if (net - total < -chargeCap) total = Math.max(minSum, net + chargeCap);
      r = net - total;
      if (r < -chargeCap) { curtail = Math.min(reMW, -chargeCap - r); r += curtail; }
      if (r < -chargeCap - tolMW) {
        const hardMinSum = sum(active.map(u => u.hardMin));
        total = Math.max(hardMinSum, total - (-chargeCap - r));
        r = net + curtail - total;
      }
      this.shareUnits(active, total, unitMW);
      if (r > dischargeCap + tolMW) { deficit = r - dischargeCap; r = dischargeCap; }
      // 参考储能承担余量，其他储能按优先级分担（放电按能力，充电按能力）。
      let rest = r;
      for (const row of [ref, ...rows.filter(x => x.id !== refId)]) {
        if (!row) continue;
        const v = rest > 0 ? Math.min(rest, row.dcap) : -Math.min(-rest, row.ccap);
        ess[row.id] = v; rest -= v;
      }
      if (Math.abs(rest) > tolMW) deficit += Math.max(0, rest);
      for (const row of rows) for (const target of [this.stopSoc, this.f03Soc, this.soc.shed + this.soc.delta + this.restoreSocMargin, this.f05Soc, this.startSoc]) {
        if (!this.referenceCandidates.includes(row.id)) continue;
        const due = crossing(row, ess[row.id], target * row.s.baseMWh);
        if (due) planWake.push(due);
      }
      const supply = this.supply(refId, re, reMW, curtail, ess, unitMW, aux);
      return {supply, deficitMW:deficit, netMW:net, rows, soc, wake:planWake, refAtFloor:Boolean(ref && ref.dcap === 0 && net > total + tolMW)};
    }
    // IG：柴发参考，储能（跟网）按需充电或补足。
    const active = units.filter(u => u.phase === 'ONLINE');
    const minSum = sum(active.map(u => u.min)), maxSum = sum(active.map(u => u.max));
    let charge = 0;
    for (const row of rows) {
      const c = Math.min(row.ccap, Math.max(0, maxSum - net - charge));
      if (c > tolMW) { ess[row.id] = -c; charge += c; }
    }
    let total = net + charge;
    if (total < minSum) {
      // 机组已在最小出力，多余部分再给储能充电，仍多则弃新能源。
      let extra = minSum - total;
      for (const row of rows) { const c = Math.min(extra, row.ccap + ess[row.id]); ess[row.id] -= c; extra -= c; }
      curtail = Math.min(reMW, extra);
      extra -= curtail;
      // 仍多余：参考机组降到运行最小以下（低载），不得低于物理下限。
      total = Math.max(sum(active.map(u => u.hardMin)), minSum - Math.max(0, extra));
    } else if (total > maxSum) {
      let short = total - maxSum;
      for (const row of rows) { const d = Math.min(short, row.dcap); if (d > 0) { ess[row.id] += d; short -= d; } }
      deficit = Math.max(0, short);
      total = maxSum;
    }
    this.shareUnits(active, total, unitMW);
    for (const row of rows) if (this.referenceCandidates.includes(row.id)) {
      const due = crossing(row, ess[row.id], this.f05Soc * row.s.baseMWh);
      if (due) planWake.push(due);
    }
    const supply = this.supply(refId, re, reMW, curtail, ess, unitMW, aux);
    return {supply, deficitMW:deficit, netMW:net, rows, soc, wake:planWake, refAtFloor:false};
  }
  shareUnits(active, total, unitMW) {
    // 先各自取最小出力，再按可调余量比例分配。
    const minSum = sum(active.map(u => u.min)), room = sum(active.map(u => u.max - u.min));
    if (total < minSum) {
      // 低于运行最小之和：按运行最小出力比例分摊（各机组不低于物理下限）。
      for (const u of active) unitMW[u.id] = minSum > 0 ? Math.max(u.hardMin ?? 0, u.min * total / minSum) : 0;
      return;
    }
    for (const u of active) unitMW[u.id] = u.min + (room > 0 ? (u.max - u.min) * Math.max(0, total - minSum) / room : 0);
  }
  supply(balanceBy, re, reMW, curtail, ess, unitMW, aux) {
    const scale = reMW > 0 ? (reMW - curtail) / reMW : 0;
    return {balanceBy, renewableMW:Object.fromEntries(Object.entries(re).map(([id, mw]) => [id, mw * scale])),
      storageMW:ess, unitMW:Object.fromEntries(Object.entries(unitMW).filter(([, mw]) => mw > 0)),
      acAuxMW:aux.acAuxMW, lossMW:aux.lossMW};
  }

  commitment(view, plan, wake) {
    const t = view.timeMin, nowMs = msOf(t);
    const units = view.actual.units.filter(u => this.units.has(u.id));
    const pending = units.filter(u => ['STARTING','WARMING','READY'].includes(u.phase));
    const online = this.unitsOnline(view).filter(u => u.phase === 'ONLINE');
    const soc = plan.soc;
    let reason = null;
    if (view.mode === 'I') {
      const capability = sum(plan.rows.map(r => r.dcap)) + sum(online.map(u => u.max));
      if (plan.deficitMW > tolMW || plan.netMW > capability - tolMW) reason = 'CAPACITY';
      else if (soc !== null && soc <= this.startSoc + 1e-12 && view.F !== 'IG') reason = 'SOC_START';
      else if (soc !== null && view.reference.kind === 'ess') {
        // 按当前净放电速率预计 SOC 到 soc.shed 的时间短于启动、暖机和同期时长时提前启动。
        const ref = plan.rows.find(r => r.id === view.reference.id);
        const mw = plan.supply.storageMW[view.reference.id] ?? 0;
        if (ref && mw > tolMW) {
          const minutes = 60 * (ref.E - this.soc.shed * ref.s.baseMWh) / (mw / ref.eff.dischargeEfficiency);
          const lead = Math.min(...units.filter(u => u.phase === 'OFF').map(u => {
            const p = this.plant.units.get(u.id);
            return (p.timing.startMs + p.timing.warmMs + p.syncMs) / 60000;
          }), Infinity);
          if (Number.isFinite(lead) && minutes <= lead + this.stepMin) reason = 'SOC_FORECAST';
          else if (Number.isFinite(lead) && minutes > lead + this.stepMin) wake.push(t + minutes - lead - this.stepMin);
        }
      }
      // 前瞻：按曲线预测启动链时长加一个主步内的净负荷峰值，超过储能与在线机组能力的 90% 时提前启机。
      if (!reason) {
        const lead = Math.min(...units.filter(u => u.phase === 'OFF').map(u => {
          const p = this.plant.units.get(u.id);
          return (p.timing.startMs + p.timing.warmMs + p.syncMs) / 60000;
        }), Infinity);
        if (Number.isFinite(lead)) {
          const peak = this.forecastNetPeak(view, t + lead + this.stepMin);
          const capability = sum(plan.rows.map(r => r.dcap)) + sum(online.map(u => u.max));
          if (peak.mw > 0.9 * capability + tolMW) reason = 'CAPACITY_FORECAST';
          else if (peak.nextMin !== null) wake.push(peak.nextMin);
        }
      }
      // 有负荷组因容量或能量被切除、等待复载，而现有能力不足以复载时启机。
      if (!reason && this.allowShed) {
        const waitingMW = sum(view.actual.loads.filter(g => !g.served && g.reasons.length &&
          g.reasons.every(r => ['SHED','WAIT_RESTORE'].includes(r))).map(g => view.demandMW[g.id] ?? 0));
        const essCapNow = soc !== null && soc > this.soc.shed + this.soc.delta + this.restoreSocMargin ? sum(plan.rows.map(r => r.dcap)) : 0;
        if (waitingMW > tolMW && plan.netMW + waitingMW * (1 + this.profiles.lossRatio) > essCapNow + sum(online.map(u => u.max)) + tolMW)
          reason = 'RESTORE_CAPACITY';
      }
    } else if (view.mode === 'G' && plan.deficitMW > tolMW && units.some(u => this.units.get(u.id).allowGrid)) reason = 'IMPORT_LIMIT';
    // V1.9 计划停运准备：孤网中储能待检而缺替代参考或功率，或在线待检机组停下后带不起负荷时，提前起替代机组。
    const soon = this.plannedOutagesSoon(view);
    const soonIds = new Set(soon.map(w => w.element));
    for (const w of this.plant.outages) if (w.planned === true && !this.plant.emitted.has('out+' + w.id)) {
      const prepAt = w.startMin - this.outagePrep.leadMin;
      if (prepAt > t + eps) wake.push(prepAt);
    }
    if (!reason && view.mode === 'I') {
      for (const w of soon) {
        const b = this.outageBlocker(w, view);
        const unitNeeded = b === 'UNIT_RUNNING' && online.some(u => u.id === w.element) &&
          sum(plan.rows.map(r => r.dcap)) + sum(online.filter(u => u.id !== w.element).map(u => u.max)) <
            1.1 * Math.max(0, this.forecastNetPeak(view, Math.min(w.endMin, t + 60)).mw) - tolMW;
        if (b === 'NO_ALTERNATE_REFERENCE' || b === 'POWER' || unitNeeded) { reason = 'PLANNED_OUTAGE_PREP'; break; }
      }
    }
    if (reason && !pending.length) {
      const candidate = this.unitOrder.map(id => units.find(u => u.id === id)).find(u => u && u.phase === 'OFF' &&
        !view.actual.outages[u.id]?.length && !soonIds.has(u.id) && (view.mode === 'I' || this.units.get(u.id).allowGrid) &&
        (u.maxAttempts == null || u.attempts < u.maxAttempts));
      if (candidate) {
        const readyMs = (candidate.offSinceMs ?? -Infinity) + (candidate.minOffMs ?? 0);
        if (readyMs > nowMs) wake.push(readyMs / 60000);
        else if (this.once(t, 'U01/' + candidate.id)) {
          this.log(t, 'UNIT_START', {id:candidate.id, reason, soc});
          return {rule:'U01', id:candidate.id, actual:true, approved:true, token:this.token('start/' + candidate.id)};
        }
      }
      return null;
    }
    // 停机：孤网中 SOC 回升且储能能独立带载；并网态不允许并网运行的机组。
    for (const u of [...online].sort((a, b) => a.max - b.max || a.id.localeCompare(b.id))) {
      const p = this.units.get(u.id);
      const isRef = view.reference.kind === 'genset' && view.reference.id === u.id;
      if (isRef) continue;
      // 计划储能停运的准备机组：停下后停运许可不再成立的不停。
      if (!soonIds.has(u.id) && soon.some(w => this.storage.has(w.element) && this.outageBlocker(w, view, u.id) !== null &&
        this.outageBlocker(w, view) === null)) continue;
      let stop = false;
      // 待检机组：并网态直接停；孤网中其余储能与机组能带 1.1 倍净负荷峰值时停。
      if (soonIds.has(u.id)) {
        const w = soon.find(x => x.element === u.id);
        const others = sum(online.filter(o => o.id !== u.id).map(o => o.max));
        const essOk = soc !== null && soc > this.soc.shed + this.soc.delta;
        const peak = Math.max(plan.netMW, this.forecastNetPeak(view, Math.min(w.endMin, t + 60)).mw);
        if (view.mode !== 'I' || (essOk ? sum(plan.rows.map(r => r.dcap)) : 0) + others >= 1.1 * Math.max(0, peak) - tolMW) stop = true;
      }
      if (view.mode === 'G' && !p.allowGrid) stop = true;
      if (view.mode === 'I' && soc !== null && soc >= this.stopSoc - 1e-12) {
        const essCap = sum(plan.rows.map(r => r.dcap));
        const others = sum(online.filter(o => o.id !== u.id).map(o => o.max));
        // 与前瞻启机同一判据（启动链时长 + 一个主步内的净负荷峰值），避免停了又启。
        const p = this.plant.units.get(u.id);
        const lead = (p.timing.startMs + p.timing.warmMs + p.syncMs) / 60000;
        const peak = Math.max(plan.netMW, this.forecastNetPeak(view, t + lead + this.stepMin).mw);
        if (peak <= 0.9 * (essCap + others)) stop = true;
      }
      if (view.mode === 'G' && p.allowGrid && plan.deficitMW <= tolMW && soc !== null && soc >= this.stopSoc - 1e-12) stop = true;
      // 孤网多机低载：净负荷低于在线机组运行最小之和，且其余机组（及 SOC 充裕时的储能）足以承担 1.2 倍净负荷时停一台。
      if (view.mode === 'I' && online.length > 1 && plan.netMW < sum(online.map(o => o.min)) - tolMW) {
        const others = sum(online.filter(o => o.id !== u.id).map(o => o.max));
        const essCap = view.F !== 'IG' && soc !== null && soc >= this.startSoc + 0.1 ? 0.9 * sum(plan.rows.map(r => r.dcap)) : 0;
        if (others + essCap >= 1.2 * Math.max(0, plan.netMW)) stop = true;
      }
      if (!stop) continue;
      const dueMs = (u.unit.onSinceMs ?? 0) + (u.unit.minOnMs ?? 0);
      if (dueMs > nowMs) { wake.push(dueMs / 60000); continue; }
      if (this.once(t, 'U05/' + u.id)) {
        this.log(t, 'UNIT_STOP', {id:u.id, soc, mode:view.mode});
        return {rule:'U05', id:u.id, actual:true, approved:true, token:this.token('stop/' + u.id)};
      }
    }
    return null;
  }

  // 复载：按等级由高到低（必保、三级、二级、一级），一主步一批；孤网要求 SOC 裕度与功率裕度，保持期内按曲线预测校核。
  restore(view, plan, wake) {
    const t = view.timeMin;
    if (plan.deficitMW > tolMW || this.shedStep === view.step || this.lastRestoreStep === view.step) return null;
    // 本主步内发生过安全类事件（减载、机组跳闸或闭锁、电源退出），引擎锁定复载到下一主步。
    if (view.restoreLocked) {
      if (view.actual.loads.some(g => !g.served)) wake.push(this.nextStepMin(view));
      return null;
    }
    const waiting = view.actual.loads.filter(g => !g.served && g.reasons.every(r => ['SHED','WAIT_RESTORE'].includes(r)) &&
      !(g.stage > 0 && g.reasons.includes('SHED') && 'L' + g.stage !== view.L));
    if (!waiting.length) return null;
    const rank = g => g.stage === 0 ? -10 : -g.stage;
    waiting.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
    const first = waiting[0];
    const group = first.restoreBatchId === undefined ? [first] :
      view.actual.loads.filter(g => !g.served && g.restoreBatchId === first.restoreBatchId);
    const ids = group.map(g => g.id);
    const holdMin = Math.max(0, ...group.map(g => g.restoreHoldMin ?? 0));
    const cold = sum(group.map(g => g.coldLoadMW ?? 0));
    const ok = this.restoreFeasible(view, plan, ids, cold, holdMin);
    const timing = group.some(g => g.eligibleSince != null);
    if (!ok.feasible) {
      if (timing && this.once(t, 'L03')) {
        this.log(t, 'RESTORE_RESET', {ids, reason:ok.reason});
        return [{rule:'L03', ids, actual:true, token:this.token('restore-reset')}];
      }
      return null;
    }
    const restMs = this.config.restMs ?? 0;
    if (timing) {
      const due = (Math.max(...group.map(g => g.eligibleSince)) + restMs) / 60000;
      if (due > t + eps) { wake.push(due); return null; }
    }
    if (!this.once(t, 'L02')) return null;
    if (!timing && restMs > 0) {
      this.log(t, 'RESTORE_ARMED', {ids, dueMin:t + restMs / 60000});
      wake.push(t + restMs / 60000);
    } else {
      this.log(t, 'RESTORE', {ids});
      this.lastRestoreStep = view.step;
    }
    return [{rule:'L02', ids, actual:true, approved:true, token:this.token('restore'),
      restoreEvidence:{confirmed:true, holdMin, qCurrent:true, basis:'ems_profile_forecast'}}];
  }
  nextStepMin(view) { return (view.step + 1) * this.stepMin; }
  // 预测 (t, until] 内已带负荷的净负荷峰值（按曲线分段；新能源只计在线电源）。nextMin 为预测窗口之后的下一个分段点，用于唤醒。
  forecastNetPeak(view, until) {
    const served = view.actual.loads.filter(g => g.served).map(g => g.id);
    let mw = -Infinity, tt = view.timeMin;
    for (let k = 0; k < 10000 && tt < until - eps; k++, tt = this.profiles.nextChange(tt)) {
      const p = this.profiles.at(tt);
      const load = sum(served.map(id => p.demandMW[id] ?? 0));
      const re = sum(Object.entries(p.renewableAvailableMW).map(([id, x]) => view.actual.sources.find(s => s.id === id)?.online ? x : 0));
      mw = Math.max(mw, load * (1 + this.profiles.lossRatio) + p.acAuxMW - re);
    }
    return {mw, nextMin:tt >= until - eps ? this.profiles.nextChange(view.timeMin) : null};
  }
  restoreFeasible(view, plan, ids, coldMW, holdMin) {
    const t = view.timeMin;
    const units = this.unitsOnline(view).filter(u => u.phase === 'ONLINE');
    const unitCap = sum(units.map(u => u.max));
    const essCap = sum(plan.rows.map(r => r.dcap));
    const imp = view.mode === 'G' && this.respectImportLimit ? this.importLimit(view) : Infinity;
    // 公网计划停电前的离网准备期内不在并网态复载（复载后又须为离网切除）。
    const win = view.mode === 'G' ? this.islandWindow(t) : null;
    if (win?.gridOutage && !this.islandDone.has(win.id)) return {feasible:false, reason:'PLANNED_ISLAND_PENDING'};
    // 计划停运受控执行期间不复载。
    if (this.outageControl.size) return {feasible:false, reason:'PLANNED_OUTAGE_CONTROLLED'};
    if (view.mode === 'I' && plan.soc !== null && plan.soc < this.soc.shed + this.soc.delta + this.restoreSocMargin - 1e-12)
      return {feasible:false, reason:'SOC_MARGIN'};
    // 储能已低于启机阈值时，复载后的净负荷须能由在线机组持续承担，避免复载—再减载往复。
    if (view.mode === 'I' && plan.soc !== null && plan.soc < this.startSoc - 1e-12) {
      const after = plan.netMW + sum(ids.map(id => view.demandMW[id] ?? 0)) * (1 + this.profiles.lossRatio) + coldMW;
      if (after > unitCap + tolMW) return {feasible:false, reason:'ENERGY_SUSTAINABILITY'};
    }
    const served = view.actual.loads.filter(g => g.served).map(g => g.id);
    for (let k = 0, tt = t; tt <= t + holdMin + eps; k++, tt = this.profiles.nextChange(tt)) {
      const p = this.profiles.at(tt);
      const load = sum([...served, ...ids].map(id => p.demandMW[id] ?? 0)) + (k === 0 ? coldMW : 0);
      const re = sum(Object.entries(p.renewableAvailableMW).map(([id, mw]) =>
        view.actual.sources.find(s => s.id === id)?.online ? mw : 0));
      const need = load * (1 + this.profiles.lossRatio) + p.acAuxMW - re + this.restoreReserveMW;
      const cap = view.mode === 'G' ? imp + essCap + sum(units.filter(u => this.units.get(u.id).allowGrid).map(u => u.max)) : essCap + unitCap;
      if (need > cap + tolMW) return {feasible:false, reason:'POWER_MARGIN', timeMin:tt};
      if (holdMin === 0) break;
    }
    return {feasible:true};
  }
}

module.exports = { Ems };
