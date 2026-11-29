'use strict';

const { isDeepStrictEqual } = require('node:util');
const { runScenario } = require('../运行单岛状态机.cjs');
const { energyBoundaryMin, energyAtEnd } = require('../island-ledger.cjs');
const {sourceKinds,checkCurve,checkPowerMap,sumMW,curveFields,pvResourceMW} = require('../island-renewables.cjs');

const EPS = 1e-9;
const own = (obj, key) => Object.hasOwn(obj, key);
function assert(ok, text) { if (!ok) throw Error(text); }
function nonnegative(n, key) {
  assert(Number.isFinite(n) && n >= 0, key + ' 必须是非负有限数');
  return n;
}
function validate(s, rows, p, renewables) {
  for (const k of ['importLimitMW','exportLimitMW']) nonnegative(p[k], k);
  for (const k of ['allowShed','allowRestore']) {
    if (own(p,k)) assert(typeof p[k] === 'boolean', k + ' 需要布尔许可');
  }
  if (p.allowRestore) nonnegative(s.config.restMs,'config.restMs');
  const ids = new Set(s.config.loads.map(g=>g.id));
  const stores = new Map(s.config.storage.map(x=>[x.id,x]));
  if (p.storagePriority !== undefined) {
    assert(Array.isArray(p.storagePriority) && p.storagePriority.length===stores.size &&
      new Set(p.storagePriority).size===stores.size && p.storagePriority.every(id=>stores.has(id)),
      'storagePriority 须按充放优先级列出所有储能 ID');
  }
  if (p.restoreReserveMW !== undefined) nonnegative(p.restoreReserveMW,'restoreReserveMW');
  assert(rows.length && rows[0].timeMin === 0,'自动调度需要从第 0 分钟开始的源荷数据');
  for (let i=0; i<rows.length; i++) {
    const r=rows[i];
    assert(Number.isFinite(r.timeMin) && r.timeMin >= 0 &&
      (!i || rows[i-1].timeMin < r.timeMin),'源荷时刻无效或重复');
    assert(r.demandMW && Object.keys(r.demandMW).length===ids.size,'自动调度每行需要完整分组负荷');
    for (const [id,n] of Object.entries(r.demandMW)) {
      assert(ids.has(id),'未知负荷 '+id);
      nonnegative(n,id);
    }
    checkCurve(r,renewables);
    assert((r.renewableAvailableMW!==undefined)===(rows[0].renewableAvailableMW!==undefined),
      '自动调度须统一使用分源或聚合曲线');
    for (const key of ['acAuxMW','lossMW']) if (r[key] != null) nonnegative(r[key],key);
    for (const [id,n] of Object.entries(r.dcAuxMW ?? {})) {
      assert(stores.has(id),'未知直流辅电设备 '+id);
      nonnegative(n,id+'.dcAuxMW');
    }
  }
  for (const [id,ratio] of Object.entries(p.reserveSOC ?? {})) {
    const store=stores.get(id);
    assert(store && Number.isFinite(ratio) && ratio >= 0 && ratio*store.baseMWh <= store.maxMWh,
      '储能预留越界 '+id);
  }
  for (const store of stores.values()) {
    for (const key of ['chargeMaxMW','dischargeMaxMW']) {
      if (store[key] != null) nonnegative(store[key],store.id+'.'+key);
    }
  }
  for (const [id,u] of Object.entries(p.units ?? {})) {
    assert(s.config.units?.some(x=>x.id===id),'未知调度机组 '+id);
    assert(['CC','LF'].includes(u.strategy),'机组需指定 LF 或 CC '+id);
    nonnegative(u.maxMW,id+'.maxMW');
    if (u.startupLeadMin !== undefined) nonnegative(u.startupLeadMin,id+'.startupLeadMin');
    assert(nonnegative(u.minMW ?? 0,id+'.minMW')<=u.maxMW,'机组最小出力超过上限 '+id);
    if (own(u,'allowGrid')) assert(typeof u.allowGrid==='boolean','并网柴发许可需布尔值 '+id);
    if (u.strategy==='CC') assert(Number.isFinite(u.targetMW) && u.targetMW >= (u.minMW ?? 0)
      && u.targetMW <= u.maxMW,'CC 需要限值内的目标功率 '+id);
  }
}

// 只分配已在运设备。容量缺失的充/放方向可用量取零，由审批范围内的其他源承担。
function allocate(s, policy, actual, energy, row, aux, released, unitRanges, extraLoadMW=0) {
  const {mode}=actual;
  const storageMW={}, unitMW={};
  const dead=mode==='D', grid=mode==='G';
  const onlineIds=new Set(actual.sources.filter(x=>!dead && x.online).map(x=>x.id));
  const native=row.renewableAvailableMW;
  const available=native && Object.fromEntries(Object.entries(native).map(([id,mw])=>[id,onlineIds.has(id)?mw:0]));
  const renewableAvailable=available ? sumMW(available) :
    (actual.sources.some(x=>x.kind==='pv' && onlineIds.has(x.id)) ? row.pvAvailableMW : 0);
  let renewableOutput=renewableAvailable;
  const acAuxMW=dead ? 0 : aux.acAuxMW, lossMW=dead ? 0 : aux.lossMW;
  let residual=actual.loads.reduce((sum,g)=>sum+(g.served?row.demandMW[g.id]:0),extraLoadMW+acAuxMW+lossMW)-renewableOutput;
  let gridMW=0;
  const dispatchUnits=[];
  for (const unit of actual.units) {
    const settings=policy.units?.[unit.id];
    if (!unit.online || !settings || dead || (grid && settings.allowGrid!==true)) continue;
    const range=unitRanges[unit.id];
    if (unit.phase==='UNLOADING' && !range) return {issue:{code:'UNIT_REACHABLE_RANGE_REQUIRED',id:unit.id,phase:unit.phase}};
    const min=unit.phase==='UNLOADING' ? range.minMW : Math.max(settings.minMW ?? 0,range?.minMW ?? 0);
    const max=Math.min(settings.maxMW,range?.maxMW ?? Infinity);
    if (min>max) return {issue:{code:'UNIT_REACHABLE_RANGE_CONFLICT',id:unit.id,minMW:min,maxMW:max}};
    unitMW[unit.id]=settings.strategy==='CC' ? Math.min(max,Math.max(min,settings.targetMW)) : min;
    residual-=unitMW[unit.id];
    dispatchUnits.push([unit.id,{...settings,minMW:min,maxMW:max}]);
  }
  const inventory=s.config.storage;
  const configured=policy.storagePriority?.map(id=>inventory.find(store=>store.id===id)) ?? inventory;
  const storages=configured.map(store=>{
    const online=!dead && actual.sources.some(x=>x.kind==='ess' && x.id===store.id && x.online);
    const bsFloor=mode==='I' && !released && s.config.soc.ids.includes(store.id) ?
      (s.config.soc.bs ?? 0)*store.baseMWh : 0;
    const floor=Math.max(store.minMWh,bsFloor,(released?0:(policy.reserveSOC?.[store.id] ?? 0))*store.baseMWh);
    const auxCutoff=store.auxCutoffMWh ?? store.minMWh;
    const rounding=16*Number.EPSILON*Math.max(1,store.maxMWh);
    const dc=energy[store.id] <= auxCutoff+rounding ? 0 : (aux.dcAuxMW[store.id] ?? 0);
    const atFull=energy[store.id] >= store.maxMWh-rounding;
    return {store,floor,dc,auxCutoff,
      supply:online && energy[store.id]>floor+rounding ? (store.dischargeMaxMW ?? 0) : 0,
      accept:online ? Math.min(store.chargeMaxMW ?? 0,atFull ? dc/store.chargeEfficiency : Infinity) : 0};
  });
  function allocateFollower() {
    for (const [id,settings] of dispatchUnits) {
      if (settings.strategy!=='LF') continue;
      const more=Math.min(Math.max(0,residual),settings.maxMW-unitMW[id]);
      unitMW[id]+=more;
      residual-=more;
    }
  }
  if (grid) {
    gridMW=Math.min(Math.max(0,residual),policy.importLimitMW);
    residual-=gridMW;
  } else allocateFollower();
  for (const {store,supply,accept} of storages) {
    const mw=residual>0 ? Math.min(residual,supply) : -Math.min(-residual,accept);
    storageMW[store.id]=mw;
    residual-=mw;
  }
  if (grid) {
    allocateFollower();
    const exported=Math.min(policy.exportLimitMW,Math.max(0,-residual));
    gridMW-=exported;
    residual+=exported;
  }
  if (residual<0) {
    const curtail=Math.min(renewableOutput,-residual);
    renewableOutput-=curtail;
    residual+=curtail;
  }
  // 循环充电的目标可下调至机组最小出力，仍过剩时报告真实不可行。
  if (residual<0) for (const [id,settings] of dispatchUnits) {
    const down=Math.min(-residual,unitMW[id]-(settings.minMW ?? 0));
    unitMW[id]-=down;
    residual+=down;
  }
  const renewableSupply=available ? {renewableMW:Object.fromEntries(Object.entries(available).map(([id,mw])=>
    [id,renewableAvailable ? mw*(renewableOutput/renewableAvailable) : 0]))} : {pvMW:renewableOutput};
  return {supply:{gridMW,...renewableSupply,storageMW,unitMW,acAuxMW,lossMW,dcAuxMW:aux.dcAuxMW},residual,storages};
}

// 以物理状态改变为边界向原入口查询：普通曲线行和公网上下限变化只做一次线性扫描。
// 最终的连续推演和每个已结算区间，均由原入口按同一设备反馈/许可逐段复核。
function runAutomatic(scenario, rows, policy) {
  const renewableKinds=sourceKinds(scenario.config), decisions=[];
  validate(scenario,rows,policy,renewableKinds);
  const s={...scenario,...curveFields(rows[0])};
  const byTime=new Map();
  const auxiliaryPlans=new Map();
  const frameIds=new Set();
  for (const raw of s.events) {
    assert(!byTime.has(raw.timeMin) && !frameIds.has(raw.id),'须先合并同刻数据并去除重复事件');
    frameIds.add(raw.id);
    const {supply,...rest}=raw;
    byTime.set(raw.timeMin,structuredClone(rest));
    if (supply) auxiliaryPlans.set(raw.timeMin,{acAuxMW:supply.acAuxMW ?? 0,
      lossMW:supply.lossMW ?? 0,dcAuxMW:{...supply.dcAuxMW}});
  }
  const physicalKeys=['facts','actions','transferEvidence','reference','bsFeedback','service','powerFlowResult','network','unitRanges'];
  const physics=new Set([...byTime].filter(([,f])=>physicalKeys.some(k=>f[k]!=null)).map(([t])=>t));
  function frame(t) {
    if (!byTime.has(t)) {
      let id='dispatch@'+t;
      while (frameIds.has(id)) id+='-';
      frameIds.add(id);
      byTime.set(t,{id,timeMin:t});
    }
    return byTime.get(t);
  }
  function decision(t,code,detail) { decisions.push({timeMin:t,eventId:byTime.get(t)?.id ?? null,code,detail}); }
  function atTime(endMin) {
    const events=[...byTime.values()].filter(f=>f.timeMin<=endMin).sort((a,b)=>a.timeMin-b.timeMin);
    return runScenario({...s,endMin,events},{initialFrameOnly:endMin===0});
  }
  function done(r) {
    r.dispatchDecisions=decisions.filter(d=>d.timeMin<=r.throughMin+EPS);
    return r;
  }
  function stop(t,code,detail,prefix) {
    const r=prefix ?? atTime(t);
    if (r.status!=='completed') return done(r);
    const eventId=frame(t).id;
    decision(t,code,detail);
    r.status='unresolved';
    r.stop={islandId:s.islandId,timeMin:t,eventId,code,detail};
    r.findings.push(r.stop);
    return done(r);
  }
  const rowAt=new Map(rows.map(r=>[r.timeMin,r]));
  const rowIndex=new Map(rows.map((r,i)=>[r.timeMin,i]));
  const physicalTimes=[...physics].sort((a,b)=>a-b);
  const auxTimes=[...auxiliaryPlans.keys()].sort((a,b)=>a-b);
  function forecastFailure(currentRow,at,until,actual,energy,aux,unitRanges,released,extraLoad) {
    const projected={...energy}, loads={...aux};
    let sample=currentRow, index=rowIndex.get(currentRow.timeMin)+1, time=at;
    let auxIndex=auxTimes.findIndex(point=>point>at);
    if (auxIndex<0) auxIndex=auxTimes.length;
    do {
      if (auxTimes[auxIndex]===time) Object.assign(loads,auxiliaryPlans.get(auxTimes[auxIndex++]));
      if (rows[index]?.timeMin === time) {
        sample=rows[index++];
        for (const key of ['acAuxMW','lossMW','dcAuxMW']) if (sample[key] != null) loads[key]=sample[key];
      }
      const trial=allocate(s,policy,actual,projected,sample,loads,released,unitRanges,extraLoad(sample));
      if (trial.issue || Math.abs(trial.residual)>EPS)
        return {failedAtMin:time,residualMW:trial.residual ?? null,issue:trial.issue};
      if (until===at) break;

      let next=Math.min(until,rows[index]?.timeMin ?? Infinity,auxTimes[auxIndex] ?? Infinity);
      const rates=[];
      for (const {store,floor,dc,auxCutoff} of trial.storages) {
        const ac=trial.supply.storageMW[store.id];
        const rate=(ac>=0 ? -ac/store.dischargeEfficiency : -ac*store.chargeEfficiency)-dc;
        if (!rate) continue;
        const bound=rate>0 ? store.maxMWh : ac>0 ? floor : auxCutoff;
        const edge=energyBoundaryMin(time,projected[store.id],rate,bound);
        if (edge>time) next=Math.min(next,edge);
        rates.push({id:store.id,rate,bound});
      }
      if (next<=time) return {failedAtMin:time,issue:{code:'FORECAST_BOUNDARY'}};
      const atSample=Math.min(rows[index]?.timeMin ?? Infinity,auxTimes[auxIndex] ?? Infinity);
      if (Number.isFinite(atSample) && Math.abs(atSample-next)<=4*Number.EPSILON*Math.max(1,Math.abs(next))) next=atSample;
      for (const {id,rate,bound} of rates) projected[id]=energyAtEnd(time,next,projected[id],rate,bound);
      time=next;
    } while (time<until);
    return null;
  }
  function restoreProof(groups,batch,currentRow,at,actual,energy,aux,unitRanges,released) {
    const holdMin=Math.max(0,...groups.map(g=>g.restoreHoldMin ?? 0));
    const reserveMW=policy.restoreReserveMW ?? 0;
    const coldLoadMW=groups.reduce((sum,g)=>sum+(g.coldLoadMW ?? 0),0);
    const qCurrent=groups.every(g=>g.restoreNeedsQ !== true || currentRow.restoreQ?.[g.id] === true);
    const result={holdMin,reserveMW,coldLoadMW,qCurrent,batch,ids:groups.map(g=>g.id)};
    const reject=(reason,extra={})=>({...result,confirmed:false,reason,...extra});
    if (!qCurrent) return reject('RESTORE_Q_EVIDENCE_REQUIRED');
    const until=at+holdMin;
    if (until>s.endMin+EPS) return reject('RESTORE_FORECAST_INCOMPLETE');
    if (holdMin && physicalTimes.some(time=>time>at && time<until))
      return reject('RESTORE_FORECAST_TOPOLOGY_CHANGE');

    const failure=forecastFailure(currentRow,at,until,actual,energy,aux,unitRanges,released,
      sample=>groups.reduce((sum,g)=>sum+sample.demandMW[g.id],0)+coldLoadMW+reserveMW);
    if (failure) return reject(failure.failedAtMin===at ? 'RESTORE_POWER_INSUFFICIENT' :
      'RESTORE_ENERGY_OR_POWER_INSUFFICIENT',failure);
    return {...result,confirmed:true,throughMin:until};
  }
  const times=[...new Set([...byTime.keys(),...rowAt.keys(),s.endMin])].filter(t=>t<=s.endMin).sort((a,b)=>a-b);
  let i=0,t=0,row=rows[0],actual,energy,probeNeeded=true,previousSupply,unitRanges={},previousRangeSample;
  let previousDemand=s.demandMW;
  let bsDue=Infinity,pvSince=null,release=false,restoreDue=Infinity;
  let recovery={};
  let lastCurtail=null;
  const aux={acAuxMW:s.supply?.acAuxMW ?? 0,lossMW:s.supply?.lossMW ?? 0,dcAuxMW:s.supply?.dcAuxMW ?? {}};
  let lastRestoreStep=null, reservedStartId=null;
  if (s.config.storage.length>1) decision(0,'STORAGE_DISPATCH_PRIORITY',
    {ids:policy.storagePriority ?? s.config.storage.map(store=>store.id),basis:policy.storagePriority ? 'configured' : 'legacy_device_order'});
  while (t<s.endMin) {
    while (i<times.length && times[i]<=t) i++;
    const external=byTime.get(t);
    if (auxiliaryPlans.has(t)) Object.assign(aux,auxiliaryPlans.get(t));
    if (rowAt.has(t)) {
      const update=rowAt.get(t);
      const demandMW={...update.demandMW,...external?.demandMW};
      if (external?.renewableAvailableMW !== undefined) {
        assert(isDeepStrictEqual(external.renewableAvailableMW,update.renewableAvailableMW),'同刻分源曲线冲突 t='+t);
      }
      if (external || !isDeepStrictEqual(row.renewableAvailableMW,update.renewableAvailableMW) ||
          row.pvAvailableMW!==update.pvAvailableMW || row.pvAvailabilityBasis!==update.pvAvailabilityBasis) {
        Object.assign(frame(t),curveFields(update));
      }
      row={...update,demandMW};
      if (!isDeepStrictEqual(previousDemand,demandMW)) frame(t).demandMW=demandMW;
      for (const k of ['acAuxMW','lossMW','dcAuxMW']) if (update[k]!=null) aux[k]=update[k];
      if (update.unitRanges !== undefined && (!isDeepStrictEqual(previousRangeSample,update.unitRanges) || external?.actions?.length)) {
        const f=frame(t);
        f.unitRanges={...f.unitRanges,...update.unitRanges};
        physics.add(t);
      }
      if (update.unitRanges !== undefined) previousRangeSample=update.unitRanges;
    }
    if (!rowAt.has(t) && external?.renewableAvailableMW !== undefined) {
      assert(row.renewableAvailableMW!==undefined,'分源事件须使用分源可用曲线');
      checkPowerMap(external.renewableAvailableMW,renewableKinds,'事件 '+external.id+' renewableAvailableMW',true);
      row={...row,renewableAvailableMW:external.renewableAvailableMW};
    }
    if (external?.demandMW) row={...row,demandMW:{...row.demandMW,...external.demandMW}};
    previousDemand=row.demandMW;
    if (external?.recovery) Object.assign(recovery,external.recovery);
    if (external?.facts?.gridLost && external.transferEvidence) {
      external.transferProfile={...external.transferProfile,source:row.source ?? external.transferProfile?.source,
        pvAvailableMW:row.pvAvailableMW,renewableAvailableMW:external.renewableAvailableMW ?? row.renewableAvailableMW,
        acAuxMW:aux.acAuxMW,lossMW:aux.lossMW};
    }
    const oldMode=actual?.mode;
    let prefix;
    const recoveryDecision=actual?.mode==='D' && external?.recovery &&
      Object.keys(external.recovery).some(k=>k!=='pvAvailableMW');
    if (probeNeeded || physics.has(t) || recoveryDecision) {
      prefix=atTime(t);
      if (prefix.status!=='completed') return done(prefix);
      actual=prefix.final;
      energy={...prefix.energyMWh};
      release=prefix.reserveRelease===true;
      const currentRanges=prefix.unitRanges ?? {};
      if (!isDeepStrictEqual(unitRanges,currentRanges)) decision(t,'UNIT_REACHABLE_RANGE_UPDATED',currentRanges);
      unitRanges=currentRanges;
      if (actual.mode==='D' && oldMode!=='D') { pvSince=null; recovery={...external?.recovery}; }
      const step=prefix.steps.at(-1);
      bsDue=actual.mode==='B' && step?.nextDue_s!=null && step.nextDue_s/60>t+EPS ? step.nextDue_s/60 : Infinity;
    }
    if (s.config.blackstart && actual.mode==='D') {
      if (row.renewableAvailableMW===undefined && (oldMode!=='D' || rowAt.has(t)) && external?.recovery?.pvAvailableMW===undefined &&
          row.pvAvailableMW!==recovery.pvAvailableMW) {
        const f=frame(t);
        f.recovery={...f.recovery,pvAvailableMW:row.pvAvailableMW};
        recovery.pvAvailableMW=row.pvAvailableMW;
      }
      const availablePV=row.renewableAvailableMW===undefined ? recovery.pvAvailableMW : pvResourceMW(row,renewableKinds,id=>
        actual.outages[id]?.length || actual.sources.find(src=>src.id===id)?.needsOnlineFeedback);
      if (availablePV>=s.config.blackstart.requiredPvMW) pvSince ??=t;
      else pvSince=null;
      const due=pvSince===null ? Infinity : pvSince+s.config.blackstart.pvStableMin;
      if (due>t+EPS) bsDue=Math.min(bsDue,due);
    }
    let plan=allocate(s,policy,actual,energy,row,aux,release,unitRanges);
    if (plan.issue) return stop(t,plan.issue.code,plan.issue,prefix);
    const normal=['G','I'].includes(actual.mode);
    let cut=false;
    const startId=s.config.startUnit;
    const startUnit=actual.units.find(u=>u.id===startId);
    const unitPermit=policy.units?.[startId];
    if (plan.residual>EPS && normal && startUnit?.phase==='OFF' && s.config.autoStartPermitted===true &&
        unitPermit && (actual.mode==='I' || unitPermit.allowGrid===true)) {
      const f=frame(t);
      (f.actions??=[]).push({rule:'U01',id:startId,token:'annual-start@'+t+'/'+startId,approved:true,actual:true});
      prefix=atTime(t);
      if (prefix.status!=='completed') return done(prefix);
      actual=prefix.final;
      energy={...prefix.energyMWh};
      const state=actual.units.find(u=>u.id===startId);
      decision(t,'CAPACITY_START_REQUEST',{id:startId,phase:state.phase,shortageMW:plan.residual});
      plan=allocate(s,policy,actual,energy,row,aux,release,unitRanges);
    }
    if (plan.residual>EPS && normal && policy.allowShed===true) {
      const stages=[...new Set(actual.loads.filter(g=>g.served && g.stage>0).map(g=>g.stage))].sort((a,b)=>a-b);
      for (const stage of stages) {
        const targets=actual.loads.filter(g=>g.served && g.stage===stage);
        const f=frame(t);
        const ids=targets.map(g=>g.id);
        (f.actions??=[]).push({rule:'L01',cause:'capacity',token:'annual-capacity@'+t+'/'+stage,ids,actual:true,approved:true});
        decision(t,'CAPACITY_SHED',{ids,stage,shortageMW:plan.residual});
        cut=true;
        prefix=atTime(t);
        if (prefix.status!=='completed') return done(prefix);
        actual=prefix.final;
        energy={...prefix.energyMWh};
        plan=allocate(s,policy,actual,energy,row,aux,release,unitRanges);
        if (plan.residual<=EPS) break;
      }
    }
    const currentStep=Math.floor((t+EPS)/s.stepMin);
    const waiting=actual.loads.filter(g=>!g.served && g.reasons.every(x=>['WAIT_RESTORE','SHED'].includes(x))
      && (!g.reasons.includes('SHED') || 'L'+g.stage===actual.L))
      .sort((a,b)=>(a.stage===0?-10:-a.stage)-(b.stage===0?-10:-b.stage) || a.id.localeCompare(b.id));
    restoreDue=Infinity;
    if (policy.allowRestore && normal && !cut && waiting.length && currentStep!==lastRestoreStep) {
      const group=waiting[0];
      const batch=group.restoreBatchId;
      const groups=batch === undefined ? [group] : actual.loads.filter(g=>!g.served && g.restoreBatchId===batch);
      const ids=groups.map(g=>g.id);
      const proof=groups.every(g=>waiting.includes(g)) ?
        restoreProof(groups,batch ?? null,row,t,actual,energy,aux,unitRanges,release) :
        {confirmed:false,reason:'RESTORE_BATCH_NOT_READY',batch,ids};
      const eligible=proof.confirmed;
      if (eligible || groups.some(g=>g.eligibleSince!=null)) {
        const f=frame(t);
        (f.actions??=[]).push({rule:eligible?'L02':'L03',token:'annual-restore@'+t+'/'+(batch ?? group.id),
          ids,actual:true,approved:eligible,restoreEvidence:proof});
        prefix=atTime(t);
        if (prefix.status!=='completed') return done(prefix);
        actual=prefix.final;
        energy={...prefix.energyMWh};
        const restored=actual.loads.filter(g=>ids.includes(g.id));
        if (restored.every(g=>g.served)) {
          decision(t,'LOAD_RESTORED',{ids,batch:batch ?? null,basis:batch === undefined ? 'default_single_group' : 'configured',proof});
          lastRestoreStep=currentStep;
        } else if (restored.every(g=>g.eligibleSince!=null)) {
          const due=(Math.max(...restored.map(g=>g.eligibleSince))+s.config.restMs)/60000;
          if (due>t+EPS) restoreDue=due;
        }
        plan=allocate(s,policy,actual,energy,row,aux,release,unitRanges);
      } else if ((group.restoreHoldMin || group.coldLoadMW || group.restoreNeedsQ || batch) &&
          (rowAt.has(t) || cut || physics.has(t))) {
        decision(t,'RESTORE_ELIGIBILITY_BLOCKED',proof);
      }
    }
    if (plan.issue) return stop(t,plan.issue.code,plan.issue,prefix);
    if (Math.abs(plan.residual)>EPS) {
      return stop(t,plan.residual<0?'MINIMUM_GENERATION_SURPLUS':
        (actual.mode==='G'?'PCC_DISPATCH_INFEASIBLE':'LOCAL_SUPPLY_INFEASIBLE'),
        {residualMW:plan.residual,mode:actual.mode,served:actual.loads.filter(g=>g.served).map(g=>g.id),
          awaitingLoadFeedback:actual.units.filter(u=>['STARTING','WARMING','READY'].includes(u.phase)).map(u=>u.id)},prefix);
    }
    if (!isDeepStrictEqual(plan.supply,previousSupply)) {
      frame(t).supply=plan.supply;
      previousSupply=plan.supply;
    }
    if (row.renewableAvailableMW !== undefined) {
      const unused=Object.entries(row.renewableAvailableMW).filter(([id,mw])=>mw-plan.supply.renewableMW[id]>EPS)
        .map(([id,resourceMW])=>({id,kind:renewableKinds.get(id),resourceMW,actualMW:plan.supply.renewableMW[id],
          reason:actual.mode==='D'?'ISLAND_DEENERGIZED':actual.sources.some(x=>x.id===id && x.online)?
            'ABSORPTION_AND_EXPORT_LIMIT':'SOURCE_OFFLINE'}));
      if (unused.length && (!isDeepStrictEqual(unused,lastCurtail) || physics.has(t))) {
        const curtailedOnline=unused.some(x=>x.reason==='ABSORPTION_AND_EXPORT_LIMIT');
        decision(t,'RENEWABLE_NOT_FULLY_USED',{sources:unused,
          storageAbsorptionLimited:curtailedOnline && plan.storages.some(({store,accept})=>
            (store.chargeMaxMW ?? 0)>0 && -plan.supply.storageMW[store.id]>=accept-EPS),
          pccExportLimited:curtailedOnline && actual.mode==='G' && -plan.supply.gridMW>=policy.exportLimitMW-EPS});
      }
      lastCurtail=unused;
    } else {
      const curtailed=row.pvAvailableMW-plan.supply.pvMW;
      if (curtailed>EPS && (curtailed!==lastCurtail || physics.has(t))) {
        decision(t,'PV_CURTAILED',{availableMW:row.pvAvailableMW,actualMW:plan.supply.pvMW,
          reason:actual.mode==='D' || !actual.sources.some(x=>x.kind==='pv' && x.online)?'PV_OFFLINE':'ABSORPTION_AND_EXPORT_LIMIT'});
      }
      lastCurtail=curtailed;
    }
    let startDue=Infinity;
    if (startUnit?.phase!=='OFF') reservedStartId=null;
    if (normal && startUnit?.phase==='OFF' && reservedStartId!==startId && s.config.autoStartPermitted===true &&
        unitPermit?.startupLeadMin>0 && (actual.mode==='I' || unitPermit.allowGrid===true)) {
      const device=s.config.units.find(u=>u.id===startId);
      const lead=Math.max(unitPermit.startupLeadMin,((device.startMs ?? 0)+(device.warmMs ?? 0))/60000);
      const until=Math.min(s.endMin,physicalTimes.find(time=>time>t) ?? Infinity,t+s.stepMin+lead);
      const short=forecastFailure(row,t,until,actual,energy,aux,unitRanges,release,()=>0);
      if (short?.residualMW>EPS && short.failedAtMin>t) {
        const due=short.failedAtMin-lead;
        if (due>t+EPS) startDue=due;
        else {
          decision(t,'CAPACITY_START_RESERVATION',{id:startId,bridgeThroughMin:short.failedAtMin,
            leadMin:lead,shortageMW:short.residualMW,required:'启动、暖机和实际并机反馈'});
          reservedStartId=startId;
        }
      }
    }
    let next=Math.min(times[i] ?? s.endMin,(currentStep+1)*s.stepMin,bsDue,restoreDue,startDue);
    let probeAt=bsDue;
    const rates={};
    for (const {store,floor,dc,auxCutoff} of plan.storages) {
      const ac=plan.supply.storageMW[store.id];
      const rate=(ac>=0 ? -ac/store.dischargeEfficiency : -ac*store.chargeEfficiency)-dc;
      if (!rate) continue;
      const bound=rate>0 ? store.maxMWh : ac>0 ? floor : auxCutoff;
      rates[store.id]={rate,bound};
      const when=e=>energyBoundaryMin(t,energy[store.id],rate,e);
      const boundAt=when(bound);
      if (boundAt>t+EPS) next=Math.min(next,boundAt);
      if (actual.mode==='I' && rate<0 && ac>0 && s.config.soc.ids.includes(store.id)) {
        const soc=s.config.soc;
        for (const threshold of [soc.start,soc.shed,soc.bs]) {
          if (threshold==null) continue;
          const due=when(threshold*store.baseMWh);
          if (due>t+EPS) { next=Math.min(next,due); probeAt=Math.min(probeAt,due); }
        }
      }
    }
    const externalTime=times[i];
    const timeRounding=4*Number.EPSILON*Math.max(1,Math.abs(t),Math.abs(next));
    if (externalTime !== undefined && Math.abs(next-externalTime)<=timeRounding) next=externalTime;
    assert(next>t,'自动调度时间未推进');
    for (const [id,{rate,bound}] of Object.entries(rates)) energy[id]=energyAtEnd(t,next,energy[id],rate,bound);
    probeNeeded=Math.abs(next-probeAt)<=EPS;
    t=next;
  }
  return done(atTime(s.endMin));
}

module.exports={runAutomatic};
