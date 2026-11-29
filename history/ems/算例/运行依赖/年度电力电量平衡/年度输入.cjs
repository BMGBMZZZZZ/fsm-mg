'use strict';
const { isDeepStrictEqual: same } = require('node:util');
const { applyUnitRanges } = require('../island-unit-range.cjs');
const {sourceKinds,checkCurve,checkPowerMap,curveFields} = require('../island-renewables.cjs');

const yearMinutes = 8760 * 60;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}
function checkHeader(input) {
  requireValue(object(input) && Number.isInteger(input.year) && input.year >= 1900 && input.year <= 9999,
    'year 须为四位公历年份');
  requireValue(new Date(Date.UTC(input.year, 1, 29)).getUTCMonth() !== 1, '8760 基准要求非闰年');
  requireValue(typeof input.source === 'string' && input.source.trim(), '须说明数据来源 source');
  requireValue([60,15].includes(input.resolutionMin), 'resolutionMin 须为 60 或 15');
  requireValue(['replay','auto'].includes(input.dispatch), 'dispatch 须为 replay 或 auto');
  requireValue(object(input.scenario?.config) && Array.isArray(input.scenario.events), '缺少单岛配置或事件表');
  requireValue(input.units === undefined || input.units.power === 'MW' && input.units.energy === 'MWh'
    && input.units.time === 'min', '年度输入单位须为 MW、MWh、min');
  const offset = input.timezoneOffsetMinutes ?? 480;
  requireValue(Number.isInteger(offset) && Math.abs(offset) <= 14*60, '时区偏移无效');
}
function checkIds(values, list, label, signed = false) {
  requireValue(object(values), label+' 必须提供设备/负荷数值');
  for (const [id,value] of Object.entries(values)) {
    requireValue(list.has(id) && finite(value) && (signed || value >= 0), label+' 的 ID 或数值无效 '+id);
  }
}
function keysFor(config, field) {
  const ids = (config[field] ?? []).map(x => x.id);
  requireValue(ids.every(id => typeof id === 'string' && id.trim() && !['__proto__','constructor','prototype'].includes(id))
    && new Set(ids).size === ids.length, '设备或负荷 ID 无效或重复 '+field);
  return new Set(ids);
}
function setupIds(scenario) {
  const c = scenario.config;
  for (const field of ['sources','switches']) keysFor(c,field);
  return {loads:keysFor(c,'loads'), units:keysFor(c,'units'), stores:keysFor(c,'storage'), renewables:sourceKinds(c)};
}
function checkSupply(s, ids, label) {
  requireValue(object(s), label+' 出力配置无效');
  for (const key of ['pvMW','acAuxMW','lossMW','gridMW']) if (s[key] !== undefined) {
    requireValue(finite(s[key]) && (key === 'gridMW' || s[key] >= 0), label+' '+key+' 无效');
  }
  if (s.unitMW !== undefined) checkIds(s.unitMW,ids.units,label+' unitMW');
  if (s.renewableMW !== undefined) {
    requireValue(s.pvMW===undefined || s.pvMW===0,label+' 分源实际出力请使用 renewableMW');
    checkPowerMap(s.renewableMW,ids.renewables,label+' renewableMW');
  }
  if (s.storageMW !== undefined) checkIds(s.storageMW,ids.stores,label+' storageMW',true);
  if (s.dcAuxMW !== undefined) checkIds(s.dcAuxMW,ids.stores,label+' dcAuxMW');
  if (s.balanceBy != null) requireValue(s.balanceBy === 'grid' || ids.stores.has(s.balanceBy),label+' 平衡源不存在');
}
function normalizeRows(input, rows, step, start=0, end=yearMinutes, source=input.source) {
  const ids = setupIds(input.scenario);
  const jan = Date.UTC(input.year,0,1) - (input.timezoneOffsetMinutes ?? 480)*60000;
  requireValue(Array.isArray(rows) && rows.length === (end-start)/step,
    '曲线点数与覆盖范围不符，预期 '+((end-start)/step)+' 点');
  return rows.map((row,index) => {
    const expected = start+index*step;
    requireValue(object(row), '缺测记录 '+expected+' min');
    let t = row.timeMin;
    if (row.timestamp !== undefined) {
      requireValue(typeof row.timestamp === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(row.timestamp),
        'timestamp 须注明时区 '+expected+' min');
      const utcMin = (Date.parse(row.timestamp)-jan)/60000;
      requireValue(finite(utcMin) && (t === undefined || t === utcMin),'timestamp 与 timeMin 不一致 '+expected);
      t = utcMin;
    }
    requireValue(t === expected, '时标缺失、重复或乱序，预期 '+expected+' min');
    checkIds(row.demandMW,ids.loads,'t='+t+' demandMW');
    requireValue(Object.keys(row.demandMW).length === ids.loads.size, '分组需求缺测 t='+t);
    checkCurve({...row,timeMin:t},ids.renewables);
    requireValue((row.renewableAvailableMW!==undefined)===(rows[0].renewableAvailableMW!==undefined),
      '同一轨道须统一使用分源或聚合曲线 t='+t);
    if (row.supply !== undefined) checkSupply(row.supply,ids,'t='+t);
    if (row.unitRanges !== undefined) {
      requireValue(object(row.unitRanges),'unitRanges 无效 t='+t);
      applyUnitRanges(Object.create(null),[],row.unitRanges,id=>ids.units.has(id));
    }
    if (input.dispatch === 'replay') {
      const misplaced = ['acAuxMW','lossMW','dcAuxMW'].filter(k=>row[k] !== undefined);
      requireValue(!misplaced.length,'回放曲线 t='+t+' 的 '+misplaced.join('、')+' 须填写在 rows[].supply');
    }
    for (const k of ['acAuxMW','lossMW']) if (row[k] !== undefined)
      requireValue(finite(row[k]) && row[k] >= 0, k+' 无效 t='+t);
    if (row.dcAuxMW !== undefined) checkIds(row.dcAuxMW,ids.stores,'t='+t+' dcAuxMW');
    requireValue(typeof (row.source ?? source) === 'string' && (row.source ?? source).trim(),'行数据来源无效');
    return {...row,timeMin:t,source:row.source ?? source};
  });
}
function mergeFact(left,right,path) {
  if (left === undefined || same(left,right)) return right;
  if (object(left) && object(right) && path !== 'supply') {
    const out = {...left};
    for (const [k,v] of Object.entries(right)) {
      requireValue(!['__proto__','constructor','prototype'].includes(k),'无效的事件字段');
      out[k] = mergeFact(out[k],v,path+'.'+k);
    }
    return out;
  }
  throw new Error('同刻事实冲突 '+path+'，请核对源数据与事件');
}
function mergePhysical(frames) {
  if (frames.length === 1) return {...frames[0]};
  const id = frames.find(f=>f.powerFlowResult)?.id ?? frames[0].id;
  const merged = {id,timeMin:frames[0].timeMin};
  for (const f of frames) for (const [key,value] of Object.entries(f)) {
    if (['id','timeMin'].includes(key)) continue;
    if (['actions','snapshots','service'].includes(key)) {
      const list = merged[key] ??= [];
      requireValue(Array.isArray(value),'事件列表无效 '+key);
      for (const x of value) {
        const prior = list.find(old=>key==='actions' ? old.token===x.token : key==='snapshots' ? old.kind===x.kind : old===x);
        requireValue(prior===undefined || same(prior,x),'同刻动作或快照冲突 '+key);
        if (prior===undefined) list.push(x);
      }
    } else merged[key] = mergeFact(merged[key],value,key);
  }
  return merged;
}
function prepare(input, rows, step, end=yearMinutes, includeEnd=true) {
  const original = input.scenario, ids = setupIds(original);
  if (original.supply !== undefined) checkSupply(original.supply,ids,'初态');
  const byTime = new Map(), byId = new Map();
  for (const f of original.events) {
    requireValue(object(f) && finite(f.timeMin) && f.timeMin >= 0 && f.timeMin <= yearMinutes
      && typeof f.id==='string' && f.id.trim(),'事件标识或时标无效');
    const old = byId.get(f.id);
    if (old) { requireValue(same(old,f),'事件 ID 重复且事实冲突 '+f.id); continue; }
    byId.set(f.id,f);
    if (f.supply !== undefined) checkSupply(f.supply,ids,'事件 '+f.id);
    if (f.renewableAvailableMW !== undefined) {
      requireValue(rows[0].renewableAvailableMW !== undefined,'分源事件须使用分源可用曲线 '+f.id);
      checkPowerMap(f.renewableAvailableMW,ids.renewables,'事件 '+f.id+' renewableAvailableMW',true);
    }
    if (f.demandMW !== undefined) checkIds(f.demandMW,ids.loads,'事件 '+f.id);
    if (f.timeMin>end || !includeEnd && f.timeMin===end) continue;
    if (!byTime.has(f.timeMin)) byTime.set(f.timeMin,[]);
    byTime.get(f.timeMin).push(f);
  }
  const samples = new Map(rows.filter(r=>r.timeMin<end).map(r=>[r.timeMin,r]));
  const times = [...new Set([...byTime.keys(),...samples.keys()])].sort((a,b)=>a-b);
  const initialDemand = rows[0].demandMW;
  const initialSupply = rows[0].supply ?? original.supply ?? {};
  let demand = initialDemand, supply = initialSupply, priorPv;
  let priorCurve = rows[0];
  const events = [];
  let priorUnitRanges;
  for (const timeMin of times) {
    const physical = byTime.get(timeMin), row = samples.get(timeMin);
    let frame = physical ? mergePhysical(physical) : null;
    let curveId = 'annual-curve@'+timeMin;
    while (byId.has(curveId)) curveId += '-curve';
    const curveFrame = () => frame ??= {id:curveId,timeMin};
    if (row) {
      const curve = curveFields(row);
      if (frame?.renewableAvailableMW !== undefined) mergeFact(curve.renewableAvailableMW,frame.renewableAvailableMW,'renewableAvailableMW');
      if ((timeMin>0 && (!same(row.renewableAvailableMW,priorCurve.renewableAvailableMW) ||
        row.pvAvailableMW!==priorCurve.pvAvailableMW || row.pvAvailabilityBasis!==priorCurve.pvAvailabilityBasis)) || physical) {
        Object.assign(curveFrame(),curve);
      }
      priorCurve = row;
    }
    if (row?.pvAvailableMW !== undefined && priorPv !== row.pvAvailableMW && (timeMin > 0 || original.config.blackstart)) {
      curveFrame();
      if (original.config.blackstart) {
        frame.recovery = mergeFact(frame.recovery,{pvAvailableMW:row.pvAvailableMW},'recovery');
      }
    }
    if (row && frame?.demandMW) mergeFact(row.demandMW,frame.demandMW,'demandMW');
    if (row?.supply !== undefined && frame?.supply !== undefined) mergeFact(row.supply,frame.supply,'supply');
    const nextDemand = row?.demandMW ?? (frame?.demandMW ? {...demand,...frame.demandMW} : demand);
    if (row?.unitRanges !== undefined && (!same(row.unitRanges,priorUnitRanges) || frame?.actions?.length)) {
      curveFrame().unitRanges = mergeFact(frame.unitRanges,row.unitRanges,'unitRanges');
    }
    if (row?.unitRanges !== undefined) priorUnitRanges = row.unitRanges;
    if (frame?.facts?.gridLost && frame.transferEvidence) {
      const nextSupply = frame.supply ?? row?.supply ?? supply;
      frame.transferProfile = {source:priorCurve.source,pvAvailableMW:priorCurve.pvAvailableMW,
        renewableAvailableMW:frame.renewableAvailableMW ?? priorCurve.renewableAvailableMW,
        acAuxMW:nextSupply?.acAuxMW,lossMW:nextSupply?.lossMW};
    }
    if (!same(demand,nextDemand)) curveFrame().demandMW = nextDemand;
    const nextSupply = frame?.supply ?? row?.supply ?? supply;
    if (!same(supply,nextSupply)) curveFrame().supply = nextSupply;
    if (frame) events.push(frame);
    if (frame?.renewableAvailableMW !== undefined) priorCurve = {...priorCurve,renewableAvailableMW:frame.renewableAvailableMW};
    demand = nextDemand;
    supply = nextSupply;
    if (frame?.recovery?.pvAvailableMW !== undefined) priorPv = frame.recovery.pvAvailableMW;
    else if (row) priorPv = row.pvAvailableMW;
  }
  return {...original,...curveFields(rows[0]),stepMin:step,endMin:end,demandMW:initialDemand,supply:initialSupply,events};
}
module.exports = {yearMinutes,checkHeader,normalizeRows,prepare,requireValue};
