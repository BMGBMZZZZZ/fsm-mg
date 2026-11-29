'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const {runScenario} = require('../运行单岛状态机.cjs');
const {IslandLedger} = require('../island-ledger.cjs');
const {yearMinutes,checkHeader,normalizeRows,prepare,requireValue} = require('./年度输入.cjs');
const {summarize} = require('./年度核账.cjs');
const {sourceKinds,pvResourceMW} = require('../island-renewables.cjs');

const comparedEnergy = ['demandMWh','servedMWh','importMWh','exportMWh','pvAvailableMWh','pvMWh',
  'curtailedMWh','storageChargeMWh','storageDischargeMWh','dieselMWh','criticalENSMWh','physicalENSMWh','assessedENSMWh'];

function physicalBounds(result, rows, policy, tolerance) {
  let i=0;
  for (const r of result.intervals) {
    while (i+1<rows.length && rows[i+1].timeMin<=r.startMin) i++;
    if (r.gridMW> (policy?.importLimitMW ?? Infinity)+tolerance || -r.gridMW> (policy?.exportLimitMW ?? Infinity)+tolerance)
      return {timeMin:r.startMin,code:'PCC_LIMIT_EXCEEDED',detail:{gridMW:r.gridMW,importLimitMW:policy.importLimitMW,exportLimitMW:policy.exportLimitMW}};
    do {
      if (rows[i].pvAvailableMW!==undefined && r.pvMW>rows[i].pvAvailableMW+tolerance)
        return {timeMin:Math.max(r.startMin,rows[i].timeMin),code:'PV_AVAILABILITY_EXCEEDED',detail:{pvMW:r.pvMW,availableMW:rows[i].pvAvailableMW}};
      if (i+1===rows.length || rows[i+1].timeMin>=r.endMin) break;
      i++;
    } while (i<rows.length);
  }
  return null;
}
function stateAtStart(scenario,result,start) {
  if (start===0) return {initial:scenario.init,config:scenario.config};
  const row = result.intervals.findLast(r=>r.endMin===start);
  if (!row) return null;
  return {actual:row.actual,energyMWh:row.energyEndMWh,
    lastTransition:result.transitions.findLast(t=>t.timeMin<start && t.rule.startsWith('M'))?.rule ?? null,
    blackstart:result.steps.findLast(t=>t.timeMin<start) ?? null};
}
function stateAtEnd(result) {
  return {atMin:result.throughMin,status:result.status,actual:result.final,stop:result.stop ?? null,
    energyMWh:result.energyMWh,socArmed:result.socArmed,controlledShutdown:result.controlledShutdown,
    blackstart:result.final?.mode==='B' ? result.steps.at(-1) ?? null : null};
}
function runRange(input, rows, options) {
  const {start=0,end=yearMinutes,step=input.resolutionMin,detail=step,window=false} = options;
  const scenario = prepare(input,rows,step,end,!window);
  for (const key of ['importLimitMW','exportLimitMW']) if (input.policy?.[key]!==undefined) {
    requireValue(Number.isFinite(input.policy[key]) && input.policy[key]>=0,'无效的并网点限额 '+key);
  }
  const run = (s,curves) => input.dispatch==='auto' ?
    require('./自动调度.cjs').runAutomatic(s,curves,input.policy) : runScenario(s);
  function stopBefore(violation) {
    const t = violation.timeMin;
    const prefix=t===0 ? {...new IslandLedger(scenario.config).result(),throughMin:0,transitions:[],steps:[],
      findings:[],final:null,transferChecks:[]} :
      run({...scenario,endMin:t,events:scenario.events.filter(e=>e.timeMin<t)},rows.filter(r=>r.timeMin<t));
    if (prefix.throughMin>=t && !prefix.stop) {
      prefix.stop={...violation,islandId:scenario.islandId,eventId:violation.eventId ?? null};
      prefix.findings.push(prefix.stop);
    }
    prefix.status='unresolved';
    return prefix;
  }
  let result=run(scenario,rows);
  const violation=physicalBounds(result,rows,input.policy,scenario.config.balanceToleranceMW ?? 1e-8);
  if (violation) result=stopBefore(violation);
  const inputEvents = [...new Map(input.scenario.events.filter(e=>!window || e.timeMin<end).map(e=>[e.id,e])).values()];
  const report=summarize({scenario,result,rows,year:input.year,source:options.source ?? input.source,startMin:start,endMin:end,
    detailMinutes:detail,inputEvents,dispatchLog:result.dispatchDecisions ?? []});
  Object.assign(report.summary,{dispatch:input.dispatch,islandId:scenario.islandId,mainStepMin:step,inputResolutionMin:detail,
    timezoneOffsetMinutes:input.timezoneOffsetMinutes ?? 480});
  return {report,initial:stateAtStart(scenario,result,start),tail:stateAtEnd(result)};
}
function runAnnual(input) {
  checkHeader(input);
  const rows = normalizeRows(input,input.rows,input.resolutionMin);
  return runRange(input,rows,{}).report;
}
function differences(a,b,path='',out={}) {
  if (same(a,b) || (typeof a==='number' && typeof b==='number' && Math.abs(a-b)<1e-9)) return out;
  if (a && b && typeof a==='object' && typeof b==='object') {
    for (const k of new Set([...Object.keys(a),...Object.keys(b)])) differences(a[k],b[k],path?path+'.'+k:k,out);
  } else out[path]={baseline:a ?? null,refined:b ?? null};
  return out;
}
function comparison(base,fine,baseRows,fineRows,start,end,local,kinds) {
  const native = baseRows[0].renewableAvailableMW !== undefined;
  const comparedFields = native ? [...comparedEnergy,'renewableAvailableMWh','renewableMWh','renewableOfflineMWh',
    'renewableCurtailedMWh','windMWh','hydroMWh'] : comparedEnergy;
  const inputEnergy=[], hourly=[];
  let fineIndex=0;
  for (const [i,hour] of base.report.hourly.entries()) {
    const other=fine.report.hourly[i];
    const row=baseRows[hour.startMin/60];
    const quarters=fineRows.slice(fineIndex,fineIndex+4);
    fineIndex+=4;
    const groups=Object.keys(row.demandMW);
    const loadDifferenceMWh=Object.fromEntries(groups.map(id=>[id,quarters.reduce((sum,r)=>sum+r.demandMW[id]/4,0)-row.demandMW[id]]));
    const renewableDifferenceMWh = native ? Object.fromEntries([...kinds.keys()].map(id => [id,
      quarters.reduce((sum,r)=>sum+r.renewableAvailableMW[id]/4,0)-row.renewableAvailableMW[id]])) : null;
    inputEnergy.push({startMin:hour.startMin,loadDifferenceMWh,
      pvDifferenceMWh:quarters.reduce((sum,r)=>sum+pvResourceMW(r,kinds)/4,0)-pvResourceMW(row,kinds),
      ...(native ? {renewableDifferenceMWh} : {}),
      baselineSource:row.source,refinedSources:[...new Set(quarters.map(r=>r.source))]});
    const bothFull = hour.status==='verified' && other.status==='verified';
    const delta=Object.fromEntries(comparedFields.map(k=>[k,bothFull? other[k]-hour[k] : null]));
    hourly.push({startMin:hour.startMin,endMin:hour.endMin,baselineStatus:hour.status,refinedStatus:other.status,
      deltaMWh:delta,baselineMinSOC:hour.minSOC,refinedMinSOC:other.minSOC});
  }
  const operations = report => report.events.filter(e=>e.kind==='transition')
    .map(e=>({timeMin:e.timeMin,rule:e.rule,status:e.status,eventId:e.eventId}));
  const initialStateEqual = base.initial && fine.initial ? same(base.initial,fine.initial) : null;
  if (local && initialStateEqual===false) throw Error('窗口起点的历史状态不一致');
  return {kind:local?'window':'annual',startMin:start,endMin:end,initialStateEqual,
    tailDifferences:differences(base.tail,fine.tail),hourly,inputEnergy,
    operations:{baseline:operations(base.report),refined:operations(fine.report)},
    ruleCadence:local?'两轨主步均为 60 分钟，细曲线每 15 分钟更新。':'主步分别为 60 和 15 分钟，减载与复载限次随主步变化。'};
}
function reviewWindow(input, window) {
  checkHeader(input);
  requireValue(input.resolutionMin===60,'窗口的基准须为小时数据');
  const {startMin:start,endMin:end}=window;
  requireValue(Number.isInteger(start) && Number.isInteger(end) && start>=0 && end<=yearMinutes &&
    start<end && start%60===0 && end%60===0,'窗口须按整小时起止');
  const baselineRows=normalizeRows(input,input.rows,60);
  const source=window.source ?? input.source;
  const fineRows=normalizeRows(input,window.rows,15,start,end,source).map(r=>{
    const parent=baselineRows[Math.floor(r.timeMin/60)];
    requireValue((parent.renewableAvailableMW!==undefined)===(r.renewableAvailableMW!==undefined),
      '窗口两轨须统一使用分源或聚合曲线');
    // 小时计划在整点生效。步中设备反馈可以更新出力，后续细点只叠加显式给出的计划。
    const merged={...parent,...r};
    if (r.timeMin%60!==0 && r.supply===undefined) delete merged.supply;
    return merged;
  });
  const prefix=baselineRows.slice(0,start/60);
  // 原有入口的检查点包含完整历史。两轨各自连续重放共同前缀，避免逐主步复制全年账本。
  const options={start,end,step:60,window:true};
  const base=runRange(input,baselineRows.slice(0,end/60),options);
  const fine=runRange(input,[...prefix,...fineRows],{...options,detail:15,source});
  return {baseline:base.report,refined:fine.report,comparison:comparison(base,fine,baselineRows,fineRows,start,end,true,sourceKinds(input.scenario.config))};
}
function compareAnnual(input, other) {
  checkHeader(input); checkHeader(other);
  requireValue(input.resolutionMin===60 && other.resolutionMin===15,'年度对照须依次提供小时和 15 分钟输入');
  const context=x=>[x.year,x.timezoneOffsetMinutes??480,x.dispatch,x.policy,x.scenario.islandId,x.scenario.init,
    x.scenario.config,x.scenario.supply,x.scenario.network,x.scenario.events];
  requireValue(same(context(input),context(other)), '年度对照须使用同一初态、设备、策略、事件及时间基准');
  const baseRows=normalizeRows(input,input.rows,60), fineRows=normalizeRows(other,other.rows,15);
  requireValue((baseRows[0].renewableAvailableMW!==undefined)===(fineRows[0].renewableAvailableMW!==undefined),
    '年度两轨须统一使用分源或聚合曲线');
  const base=runRange(input,baseRows,{}), fine=runRange(other,fineRows,{});
  return {baseline:base.report,refined:fine.report,comparison:comparison(base,fine,baseRows,fineRows,0,yearMinutes,false,sourceKinds(input.scenario.config))};
}
module.exports={runAnnual,reviewWindow,compareAnnual};
if (require.main===module) require('./结果导出.cjs').main(module.exports);
