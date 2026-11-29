'use strict';
const {createHash} = require('node:crypto');

// 模型键由工程适配器签发，须能追到具体网络版本与控制方程或短路模型。
// 只按实际带电记录形成 TS 来源。不依据 G/IE 等名称或瞬时有功推断电气实况。
const text = s => typeof s === 'string' && s.trim().length > 0;
const bool = x => typeof x === 'boolean';
const strings = xs => Array.isArray(xs) && xs.every(text) && new Set(xs).size === xs.length;
const sorted = xs => [...xs].sort();
const sortRows = rows => [...rows].sort((a,b) => {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  return x < y ? -1 : x > y ? 1 : 0;
});
function rows(xs, validate) {
  return Array.isArray(xs) && xs.every(x => x && text(x.id) && validate(x)) &&
    new Set(xs.map(x => x.id)).size === xs.length;
}

function modeKey(type, record) {
  const gaps = [];
  const need = (ok, path) => { if (!ok) gaps.push(path); };
  const {actual:a,network:n} = record;
  need(strings(n?.energizedBuses) && n.energizedBuses.length > 0,'network.energizedBuses');
  need(text(record.islandId),'islandId');
  need(rows(a?.switches,r => bool(r.closed)),'actual.switches');
  need(rows(a?.units,r => bool(r.online)),'actual.units[].online');
  need(rows(a?.sources,r => bool(r.online) && ['ess','pv','wind','hydro'].includes(r.kind)),'actual.sources[].kind/online');
  need(rows(a?.loads,r => bool(r.served)),'actual.loads[].served');
  need(a?.outages && typeof a.outages === 'object' && !Array.isArray(a.outages) &&
    Object.entries(a.outages).every(([k,v]) => text(k) && strings(v)),'actual.outages');
  const data = n?.[type];
  for (const k of ['topologyKey','modelKey']) need(text(data?.[k]),'network.'+type+'.'+k);
  if (type === 'pf') {
    need(a?.reference && text(a.reference.kind) &&
      (text(a.reference.id) || (record.mode === 'B' && a.reference.kind === 'blackstart')),
      'actual.reference');
    for (const k of ['rolesKey','settingsKey']) need(text(data?.[k]),'network.pf.'+k);
    need(bool(data?.loadsAsElements),'network.pf.loadsAsElements');
  } else {
    need(text(data?.protectionProfile),'network.sc.protectionProfile');
    need(strings(data?.groundingPoints),'network.sc.groundingPoints');
    need(rows(data?.sources,r => text(r.bus) && text(r.modelKey) &&
      (r.breakerId === undefined || text(r.breakerId))),'network.sc.sources');
    need(rows(data?.pccs,() => true),'network.sc.pccs');
    need(rows(data?.motors,r => text(r.loadId) && text(r.modelKey)),'network.sc.motors');
  }
  if (gaps.length) return {gaps};
  const devices = [...a.sources,...a.units.map(u => ({...u,kind:'genset'}))];
  const active = devices.filter(d => d.online);
  need(new Set(devices.map(d => d.id)).size === devices.length,'actual.uniqueSourceIds');
  if (type === 'pf' && record.mode === 'B') need(text(data.referenceId),'network.pf.referenceId');
  if (gaps.length) return {gaps};
  const out = Object.entries(a.outages).filter(([,reasons]) => reasons.length).map(([id]) => id);
  const base = {islandId:record.islandId,buses:sorted(n.energizedBuses),topologyKey:data.topologyKey,modelKey:data.modelKey};
  if (type === 'pf') {
    return {key:{...base,switches:sortRows(a.switches.map(s => [s.id,s.closed])),outages:sorted(out),
      reference:record.mode === 'B' ? ['blackstart',data.referenceId] : [a.reference.kind,a.reference.id],
      online:sortRows(active.map(d => [d.kind,d.id])),
      rolesKey:data.rolesKey,settingsKey:data.settingsKey,
      loadElements:data.loadsAsElements ? sorted(a.loads.filter(g=>g.served).map(g=>g.id)) : null}};
  }
  const modelById = new Map(data.sources.map(s=>[s.id,s]));
  const gridSwitches = new Map(a.switches.map(s=>[s.id,s.closed]));
  const terminalIds = new Set();
  const counts = new Map();
  for (const d of devices) {
    const s = modelById.get(d.id);
    // 所有专用端子开关都需映射，才可将同型单元的互换归并；共用馈线保留在网络拓扑中。
    if (s?.breakerId) {
      need(gridSwitches.has(s.breakerId) && !terminalIds.has(s.breakerId),'network.sc.sources.breakerId.'+d.id);
      terminalIds.add(s.breakerId);
      if (d.online) need(gridSwitches.get(s.breakerId) === true,'actual.closedSourceBreaker.'+d.id);
    }
    if (!d.online) continue;
    need(s,'network.sc.sources.'+d.id);
    if (!s) continue;
    need(n.energizedBuses.includes(s.bus),'network.energizedBuses.'+s.bus);
    if (d.kind === 'pv') need(Number.isFinite(s.capacityMW) && s.capacityMW > 0,'network.sc.sources.capacityMW.'+d.id);
    // 单机模型键须包含故障限流、序分量控制及机组故障参数。
    const k = JSON.stringify([s.bus,d.kind,s.modelKey]);
    const v = counts.get(k) ?? {count:0,capacity:[]};
    v.count++;
    if (d.kind === 'pv') v.capacity.push(s.capacityMW);
    counts.set(k,v);
  }
  const served = new Map(a.loads.map(g=>[g.id,g.served]));
  const motors = [];
  for (const m of data.motors) {
    need(served.has(m.loadId),'actual.loads.'+m.loadId);
    if (served.get(m.loadId)) motors.push([m.loadId,m.id,m.modelKey]);
  }
  const pccs = [];
  for (const p of data.pccs) {
    need(gridSwitches.has(p.id) && !terminalIds.has(p.id),'actual.switches.pcc.'+p.id);
    const closed = gridSwitches.get(p.id);
    if (closed) need(text(p.skKey),'network.sc.pccs.skKey.'+p.id);
    pccs.push([p.id,closed,closed ? p.skKey : null]);
  }
  if (record.mode === 'G') need(pccs.some(p=>p[1]),'network.sc.closedPCC');
  if (gaps.length) return {gaps};
  // 负荷大小、SOC 与瞬时出力均不影响短路签名。光伏按在线额定容量汇总。
  const inventory = [...counts].map(([k,v])=>{
    const [bus,kind,model] = JSON.parse(k);
    return [bus,kind,model,kind === 'pv' ? v.capacity.sort((a,b)=>a-b).reduce((a,b)=>a+b,0) : v.count];
  });
  const sourceIds = new Set(devices.map(d=>d.id));
  return {key:{...base,
    switches:sortRows(a.switches.filter(s=>!terminalIds.has(s.id)).map(s=>[s.id,s.closed])),
    outages:sorted(out.filter(id=>!sourceIds.has(id) && !terminalIds.has(id))),
    inventory:sortRows(inventory),pccs:sortRows(pccs),motors:sortRows(motors),
    groundingPoints:sorted(data.groundingPoints),protectionProfile:data.protectionProfile}};
}

function signatureFor(type,key) {
  return type+'_'+createHash('sha256').update(JSON.stringify(key)).digest('hex');
}

function buildModeIndex(result) {
  const groups = {pf:new Map(),sc:new Map()};
  const missing = [];
  const records = [...result.intervals,...result.snapshots];
  for (const row of records) {
    if (row.mode === 'D') continue;
    if (row.mode === 'B' && Array.isArray(row.network?.energizedBuses) && row.network.energizedBuses.length === 0) continue;
    const point = row.kind !== undefined;
    const timeMin = point ? row.timeMin : row.startMin;
    const occurrence = {timeMin,kind:point ? row.kind : 'INTERVAL',eventId:row.eventId ?? null};
    if (!point) occurrence.endMin = row.endMin;
    for (const type of ['pf','sc']) {
      if (type === 'sc' && point && !['S_RAW','S_FAST','S_BS'].includes(row.kind)) continue;
      const fields = [];
      if (!Number.isFinite(timeMin) || (!point && !(Number.isFinite(row.endMin) && row.endMin > row.startMin))) fields.push('time');
      if (row.quality && row.quality !== 'validated') fields.push('quality');
      const {gaps,key} = modeKey(type,row);
      if (gaps) fields.push(...gaps);
      if (fields.length) { missing.push({type,...occurrence,fields}); continue; }
      const signature = signatureFor(type,key);
      const group = groups[type].get(signature) ?? {signature,source:'TS',key,hours:0,firstMin:timeMin,eventDerived:false,occurrences:[]};
      if (!point) group.hours += (row.endMin-row.startMin)/60;
      group.firstMin = Math.min(group.firstMin,timeMin);
      group.eventDerived ||= ['S_RAW','S_FAST','S_BS'].includes(row.kind);
      group.occurrences.push({...occurrence,mode:row.mode,sourceMode:row.sourceMode});
      groups[type].set(signature,group);
    }
  }
  return {pf:[...groups.pf.values()],sc:[...groups.sc.values()],missing};
}
module.exports = {buildModeIndex,modeKey,signatureFor};
