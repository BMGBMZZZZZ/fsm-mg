'use strict';
const {sourceKinds} = require('../island-renewables.cjs');
const {summarizeLoadRestoration} = require('../island-load-restoration.cjs');

// Calendar labels are civil times in the input year. timeMin is authoritative.
const modes = ['G', 'I', 'B', 'D'];
const loadFields = ['demandMWh', 'servedMWh', 'physicalENSMWh', 'excludedENSMWh', 'assessedENSMWh'];
const energyFields = [...loadFields, 'criticalENSMWh', 'importMWh', 'exportMWh', 'pvAvailableMWh',
  'pvMWh', 'curtailedMWh', 'storageChargeMWh', 'storageDischargeMWh', 'dieselMWh', 'acAuxMWh', 'dcAuxMWh', 'lossMWh'];
const renewableTotals = ['renewableAvailableMWh','renewableMWh','renewableOfflineMWh','renewableCurtailedMWh','windMWh','hydroMWh'];
const renewableFields = ['resourceMWh','actualMWh','offlineMWh','curtailedMWh'];
const dictionary = (keys, value) => Object.fromEntries(keys.map(key => [key, value]));
const minuteTolerance = 1e-7;

function near(actual, expected, label, absolute = 1e-8) {
  const scale = Math.max(Math.abs(actual), Math.abs(expected));
  if (!Number.isFinite(actual) || !Number.isFinite(expected) || Math.abs(actual - expected) > absolute + 1e-12 * scale) {
    throw Error('年度核账失败：' + label + '，实际 ' + actual + '，预期 ' + expected);
  }
}

function stamp(year, minutes) {
  return new Date(Date.UTC(year, 0, 1) + Math.round(minutes * 60000)).toISOString().slice(0, 19);
}

function emptyBucket(year, startMin, endMin, loadIds, renewableKinds) {
  const generation = renewableKinds && { ...dictionary(renewableTotals,0),
    renewables:Object.fromEntries([...renewableKinds].map(([id,kind]) => [id,{kind,...dictionary(renewableFields,0)}])) };
  return {timestamp:stamp(year, startMin), startMin, endMin, verifiedMinutes:0, sources:new Set(),
    ...dictionary(energyFields, 0), ...generation, modeMinutes:dictionary(modes, 0),
    loads:Object.fromEntries(loadIds.map(id => [id, dictionary(loadFields, 0)])),
    storageStartMWh:null, storageEndMWh:null, storageStartSOC:null, storageEndSOC:null, minSOC:null};
}

function finish(bucket) {
  const length = bucket.endMin - bucket.startMin;
  bucket.sources = [...bucket.sources];
  bucket.status = 'verified';
  if (!bucket.verifiedMinutes) {
    bucket.status = 'unverified';
    for (const key of energyFields) bucket[key] = null;
    if (bucket.renewables) {
      for (const key of renewableTotals) bucket[key] = null;
      for (const source of Object.values(bucket.renewables)) for (const key of renewableFields) source[key] = null;
    }
    for (const key of modes) bucket.modeMinutes[key] = null;
    for (const values of Object.values(bucket.loads)) for (const key of loadFields) values[key] = null;
  } else if (bucket.verifiedMinutes < length - minuteTolerance) bucket.status = 'partial';
  return bucket;
}

function addMinimum(bucket, point) {
  if (point && (!bucket.minSOC || point.value < bucket.minSOC.value ||
    (point.value === bucket.minSOC.value && point.timeMin < bucket.minSOC.timeMin))) bucket.minSOC = point;
}

function mergeBucket(bucket, part) {
  if (!part.verifiedMinutes) return;
  if (!bucket.verifiedMinutes) {
    bucket.storageStartMWh = part.storageStartMWh;
    bucket.storageStartSOC = part.storageStartSOC;
  }
  bucket.storageEndMWh = part.storageEndMWh;
  bucket.storageEndSOC = part.storageEndSOC;
  addMinimum(bucket, part.minSOC);
  bucket.verifiedMinutes += part.verifiedMinutes;
  for (const source of part.sources) bucket.sources.add(source);
  for (const key of energyFields) bucket[key] += part[key];
  if (bucket.renewables) {
    for (const key of renewableTotals) bucket[key] += part[key];
    for (const [id,values] of Object.entries(part.renewables)) {
      for (const key of renewableFields) bucket.renewables[id][key] += values[key];
    }
  }
  for (const key of modes) bucket.modeMinutes[key] += part.modeMinutes[key];
  for (const [id, values] of Object.entries(part.loads)) {
    for (const key of loadFields) bucket.loads[id][key] += values[key];
  }
}

function integrate(bucket, row, available, start, end, devices, critical) {
  const hours = (end - start) / 60;
  const initial = !bucket.verifiedMinutes;
  bucket.verifiedMinutes += end - start;
  bucket.modeMinutes[row.mode] += end - start;
  bucket.importMWh += Math.max(0, row.gridMW) * hours;
  bucket.exportMWh += Math.max(0, -row.gridMW) * hours;
  bucket.pvAvailableMWh += available * hours;
  bucket.pvMWh += row.pvMW * hours;
  bucket.curtailedMWh += Math.max(0, available - row.pvMW) * hours;
  if (row.renewables) {
    bucket.windMWh += row.windMW * hours;
    bucket.hydroMWh += row.hydroMW * hours;
    for (const [id,source] of Object.entries(row.renewables)) {
      const {resourceMW,actualMW,offlineMW,curtailedMW} = source;
      const entry = bucket.renewables[id];
      const [resource,actual,offline,curtailed] = [resourceMW,actualMW,offlineMW,curtailedMW].map(mw=>mw*hours);
      entry.resourceMWh += resource;
      entry.actualMWh += actual;
      entry.offlineMWh += offline;
      entry.curtailedMWh += curtailed;
      bucket.renewableAvailableMWh += resource;
      bucket.renewableMWh += actual;
      bucket.renewableOfflineMWh += offline;
      bucket.renewableCurtailedMWh += curtailed;
    }
  }
  for (const key of ['diesel','acAux','loss']) bucket[key+'MWh'] += row[key+'MW'] * hours;
  for (const load of row.loads) {
    const demand = load.demandMW * hours, served = load.servedMW * hours;
    const deficit = (load.demandMW - load.servedMW) * hours;
    const excluded = load.approvedOutage ? deficit : 0;
    const increments = [demand, served, deficit, excluded, deficit-excluded];
    const group = bucket.loads[load.id];
    for (let i = 0; i < loadFields.length; i++) {
      bucket[loadFields[i]] += increments[i];
      group[loadFields[i]] += increments[i];
    }
    if (critical.has(load.id)) bucket.criticalENSMWh += deficit;
  }
  const energyStart = [], energyEnd = [], socStart = [], socEnd = [];
  for (const flow of row.storage) {
    const device = devices.get(flow.id);
    const discharge = Math.max(0, flow.acMW), charge = Math.max(0, -flow.acMW);
    const dcAux = flow.dcAuxMW ?? 0;
    bucket.storageChargeMWh += charge * hours;
    bucket.storageDischargeMWh += discharge * hours;
    bucket.dcAuxMWh += dcAux * hours;
    const rate = charge * device.chargeEfficiency - discharge / device.dischargeEfficiency - dcAux;
    const initialEnergy=row.energyStartMWh[flow.id];
    const from = initialEnergy + rate * (start - row.startMin) / 60;
    const to = end === row.endMin ? row.energyEndMWh[flow.id] : initialEnergy + rate * (end - row.startMin) / 60;
    if (initial) {
      energyStart.push([flow.id,from]);
      socStart.push([flow.id,from/device.baseMWh]);
    }
    energyEnd.push([flow.id,to]);
    socEnd.push([flow.id,to/device.baseMWh]);
    addMinimum(bucket, {storageId:flow.id, timeMin:to < from ? end : start, value:Math.min(from,to) / device.baseMWh});
  }
  if (initial) {
    bucket.storageStartMWh = Object.fromEntries(energyStart);
    bucket.storageStartSOC = Object.fromEntries(socStart);
  }
  bucket.storageEndMWh = Object.fromEntries(energyEnd);
  bucket.storageEndSOC = Object.fromEntries(socEnd);
}

function eventDetails({result, scenario, dispatchLog, inputEvents, startMin, endMin}) {
  const events = [];
  const through = Math.min(endMin, result.throughMin);
  const append = (kind, records) => {
    for (const item of records ?? []) {
      if (item.timeMin >= startMin && item.timeMin <= through) events.push({...item, kind});
    }
  };
  // Annual curve-only frames are already represented in the balance tables.
  const curveOnly = new Set(['id', 'timeMin', 'demandMW', 'supply', 'source','renewableAvailableMW','pvAvailability']);
  append('input', inputEvents ?? scenario.events.filter(item => Object.keys(item).some(k => !curveOnly.has(k))));
  append('transition', result.transitions);
  append('blackstart', result.steps);
  append('transfer', result.transferChecks);
  append('dispatch', dispatchLog);
  append('finding', result.findings);
  events.sort((a,b) => a.timeMin-b.timeMin);
  const intervals = result.intervals;
  let cursor = 0;
  function supply(row) {
    if (!row) return null;
    return {mode:row.mode, sourceMode:row.sourceMode, reference:row.actual.reference,
      onlineSources:row.actual.sources.filter(s=>s.online).map(s=>s.id),
      gridMW:row.gridMW, pvMW:row.pvMW, unitMW:row.unitMW,
      ...(row.renewables ? {windMW:row.windMW,hydroMW:row.hydroMW,renewables:row.renewables} : {}),
      storageMW:Object.fromEntries(row.storage.map(s => [s.id,s.acMW])),
      servedLoads:row.actual.loads.filter(g => g.served).map(g => g.id)};
  }
  for (const event of events) {
    while (cursor < intervals.length && intervals[cursor].endMin <= event.timeMin) cursor++;
    const after = intervals[cursor];
    const before = after && after.startMin < event.timeMin ? after : intervals[cursor-1];
    event.supplyBefore = supply(before);
    event.supplyAfter = supply(after);
    event.affectedLoads = null;
    if (event.supplyBefore && event.supplyAfter) {
      const prior = new Set(event.supplyBefore.servedLoads), next = new Set(event.supplyAfter.servedLoads);
      event.affectedLoads = [...new Set([...prior,...next])].filter(id => prior.has(id) !== next.has(id));
    }
  }
  return events;
}

function summarize({scenario, result, rows, year, startMin=0, endMin=scenario.endMin,
  detailMinutes=60, source=null, dispatchLog=[], inputEvents}) {
  if (![15,60].includes(detailMinutes) || !Number.isInteger(year) || !(startMin >= 0 && endMin > startMin && endMin <= scenario.endMin)) {
    throw Error('年度核账的年份、统计窗口或明细间隔无效');
  }
  const loads = scenario.config.loads.map(g => g.id);
  const critical = new Set(scenario.config.loads.filter(g => [0,'never'].includes(g.stage)).map(g => g.id));
  const devices = new Map(scenario.config.storage.map(s => [s.id,s]));
  const renewableKinds = rows[0]?.renewableAvailableMW === undefined ? null : sourceKinds(scenario.config);
  function bins(width) {
    const values = [];
    for (let t = Math.floor(startMin/width)*width; t < endMin; t += width) {
      values.push(emptyBucket(year, Math.max(startMin,t), Math.min(endMin,t+width), loads, renewableKinds));
    }
    return values;
  }
  const detail = bins(detailMinutes);
  const hourly = detailMinutes === 60 ? detail : bins(60);
  const total = emptyBucket(year,startMin,endMin,loads,renewableKinds);
  const tolerance = scenario.config.balanceToleranceMW ?? 1e-8;
  const energy = Object.fromEntries([...devices].map(([id,s])=>[id,s.energyMWh]));
  const projected = {...energy};
  const storageAudit = Object.fromEntries([...devices.keys()].map(id=>[id,{
    chargeMWh:0, dischargeMWh:0, dcAuxMWh:0
  }]));
  const outageExclusions=new Map();
  let verifiedEnd = 0, maxResidualMW = 0, inputIndex = 0, binIndex = 0, segments = 0;
  for (const row of result.intervals) {
    near(row.startMin, verifiedEnd, '区间连续性', minuteTolerance);
    near(row.durationHours, (row.endMin-row.startMin)/60, '有效时长');
    if (row.endMin <= row.startMin || row.quality !== 'validated') throw Error('年度台账含无效区间');
    verifiedEnd = row.endMin;
    const clippedStart=Math.max(startMin,row.startMin), clippedEnd=Math.min(endMin,row.endMin);
    const windowHours = Math.max(0,clippedEnd-clippedStart)/60;
    if (windowHours) for (const load of row.loads) {
      if (!load.approvalIds?.length || load.demandMW <= load.servedMW) continue;
      const key=JSON.stringify([load.id,load.approvalIds,load.reasons]);
      const segments=outageExclusions.get(key) ?? [];
      const last=segments.at(-1);
      const excludedMWh=(load.demandMW-load.servedMW)*windowHours;
      if (last?.endMin===clippedStart) {
        last.endMin=clippedEnd;
        last.excludedMWh+=excludedMWh;
      } else {
        segments.push({loadId:load.id,approvalIds:load.approvalIds,reasons:load.reasons,
          startMin:clippedStart,endMin:clippedEnd,excludedMWh});
        outageExclusions.set(key,segments);
      }
    }
    let batteryMW = 0;
    for (const flow of row.storage) {
      const d = devices.get(flow.id);
      near(row.energyStartMWh[flow.id], energy[flow.id], flow.id+' 期初能量');
      const rate = Math.max(0,-flow.acMW)*d.chargeEfficiency - Math.max(0,flow.acMW)/d.dischargeEfficiency - (flow.dcAuxMW ?? 0);
      projected[flow.id] += rate * row.durationHours;
      energy[flow.id] = row.energyEndMWh[flow.id];
      near(energy[flow.id], projected[flow.id], flow.id+' 储能端点');
      const check = storageAudit[flow.id];
      check.chargeMWh += Math.max(-flow.acMW,0) * windowHours;
      check.dischargeMWh += Math.max(flow.acMW,0) * windowHours;
      check.dcAuxMWh += (flow.dcAuxMW ?? 0) * windowHours;
      batteryMW += flow.acMW;
    }
    const servedMW = row.loads.reduce((v,g)=>v+g.servedMW,0);
    const residual = row.gridMW + row.pvMW + (row.windMW ?? 0) + (row.hydroMW ?? 0) + row.dieselMW + batteryMW
      - servedMW - row.lossMW - row.acAuxMW;
    if (!Number.isFinite(residual) || Math.abs(residual) > tolerance) throw Error('区间交流功率不平衡，时刻 '+row.startMin);
    let renewablePV;
    if (renewableKinds) {
      const byKind = {pv:0,wind:0,hydro:0};
      renewablePV = 0;
      for (const [id,kind] of renewableKinds) {
        const r = row.renewables?.[id];
        if (r?.kind !== kind) throw Error('缺少区间分源核账 '+id+'，时刻 '+row.startMin);
        near(r.resourceMW,r.actualMW+r.offlineMW+r.curtailedMW,id+' 分源电力闭合',tolerance);
        byKind[kind] += r.actualMW;
        if (kind==='pv') renewablePV += r.resourceMW;
      }
      for (const kind of Object.keys(byKind)) near(row[kind+'MW'],byKind[kind],kind+' 实发合计',tolerance);
    }
    let from = Math.max(startMin, row.startMin);
    const limit = Math.min(endMin,row.endMin);
    if (from < limit) { segments++; maxResidualMW = Math.max(maxResidualMW,Math.abs(residual)); }
    while (from < limit) {
      while (inputIndex+1 < rows.length && rows[inputIndex+1].timeMin <= from) inputIndex++;
      while (detail[binIndex].endMin <= from) binIndex++;
      const profile = rows[inputIndex], nextChange = rows[inputIndex+1]?.timeMin ?? Infinity;
      const available = renewablePV ?? profile?.pvAvailableMW;
      if (!profile || profile.timeMin > from || !(Number.isFinite(available) && available >= 0)) {
        throw Error('缺少时刻 '+from+' 的光伏可用功率');
      }
      if (row.pvMW > available + tolerance) throw Error('实发超过光伏可用功率，时刻 '+from);
      const until = Math.min(limit, detail[binIndex].endMin, nextChange);
      integrate(detail[binIndex],row,available,from,until,devices,critical);
      if (profile.source ?? source) detail[binIndex].sources.add(profile.source ?? source);
      from = until;
    }
  }
  near(verifiedEnd, result.throughMin, '已验证截止时刻', minuteTolerance);
  for (const [id,e] of Object.entries(energy)) near(result.energyMWh[id], e, id+' 总账期末能量');
  if (detail !== hourly) {
    let h = 0;
    for (const part of detail) {
      while (hourly[h].endMin <= part.startMin) h++;
      mergeBucket(hourly[h],part);
    }
  }
  for (const hour of hourly) {
    near(Object.values(hour.modeMinutes).reduce((a,b)=>a+b,0),hour.verifiedMinutes,'小时驻留分钟',minuteTolerance);
    mergeBucket(total, hour);
  }
  const throughMin = Math.min(result.throughMin, endMin);
  near(total.verifiedMinutes, Math.max(0, throughMin-startMin), '统计窗口有效时长', minuteTolerance);
  const fullLedger = startMin === 0 && endMin >= result.throughMin;
  if (fullLedger) {
    for (const key of [...loadFields, 'storageChargeMWh','storageDischargeMWh','pvMWh','dieselMWh','acAuxMWh','dcAuxMWh','lossMWh']) {
      near(total[key],result.totals[key],key);
    }
    if (renewableKinds) for (const key of ['windMWh','hydroMWh']) near(total[key],result.totals[key] ?? 0,key);
    near(total.importMWh - total.exportMWh,result.totals.gridMWh,'公网净交换');
    for (const m of modes) near(total.modeMinutes[m]/60,result.modeHours[m],m+' 驻留小时');
  }
  for (const b of detail) finish(b);
  if (detail !== hourly) for (const b of hourly) finish(b);
  finish(total);
  for (const [id,device] of devices) {
    if (!total.verifiedMinutes) { storageAudit[id] = null; continue; }
    const check = storageAudit[id];
    check.startMWh = total.storageStartMWh[id];
    check.actualEndMWh = total.storageEndMWh[id];
    check.calculatedEndMWh = check.startMWh + check.chargeMWh * device.chargeEfficiency
      - check.dischargeMWh / device.dischargeEfficiency - check.dcAuxMWh;
    check.residualMWh = check.actualEndMWh - check.calculatedEndMWh;
    // Separate annual sums may cancel; allow rounding proportional to total throughput.
    const rounding = 1e-8 + 1e-12 * (check.chargeMWh + check.dischargeMWh + check.dcAuxMWh);
    near(check.actualEndMWh,check.calculatedEndMWh,id+' 时窗储能收支',rounding);
  }
  const complete = result.status === 'completed' || result.throughMin > endMin;
  const withinWindow = point=>point.timeMin>=startMin && point.timeMin<=throughMin;
  const networkPoints=(result.networkCompliance?.points ?? []).filter(withinWindow);
  const networkViolations=(result.networkCompliance?.violations ?? []).filter(withinWindow);
  const networkCompliance={scope:'verified_powerflow_points',points:networkPoints,violations:networkViolations,
    status:networkViolations.length?'violated':networkPoints.length?'compliant':'unverified'};
  const summary = {...total, status:complete?'completed':'unresolved', source, year, throughMin,
    stop:complete ? null : result.stop ?? null,networkCompliance,
    outageExclusions:[...outageExclusions.values()].flat().sort((a,b)=>a.startMin-b.startMin),
    unverifiedMinutes:Math.max(0,endMin-startMin-total.verifiedMinutes),
    modeHours:Object.fromEntries(modes.map(m=>[m,total.verifiedMinutes ? total.modeMinutes[m]/60 : null])),
    storageDeltaMWh:total.storageEndMWh && Object.fromEntries([...devices.keys()].map(id=>[id,total.storageEndMWh[id]-total.storageStartMWh[id]])),
    findings:(result.findings ?? []).filter(f=>f.timeMin<=endMin && (f.timeMin>=startMin || f.timeMin===result.throughMin)),
    audit:{verifiedIntervals:segments,maxResidualMW:segments?maxResidualMW:null, balanceToleranceMW:tolerance,
      comparedWithFullLedger:fullLedger, checkedStorageEndpoints:result.intervals.length, storage:storageAudit}};
  summary.loadRestoration = summarizeLoadRestoration(result.transitions ?? [],startMin,endMin);
  return {hourly, detail, summary, events:eventDetails({result,scenario,dispatchLog,inputEvents,startMin,endMin})};
}

module.exports = {summarize};
