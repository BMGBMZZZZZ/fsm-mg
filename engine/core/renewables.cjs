'use strict';

const renewableKinds = new Set(['pv','wind','hydro']);
const sumMW = values => Object.values(values).reduce((total,mw) => total+mw,0);
const isMap = value => value && typeof value === 'object' && !Array.isArray(value);

function sourceKinds(config) {
  return new Map((config.sources ?? []).filter(s => renewableKinds.has(s.kind)).map(s => [s.id,s.kind]));
}

function checkPowerMap(values, kinds, label, complete = false) {
  if (!isMap(values) || (complete && Object.keys(values).length !== kinds.size))
    throw Error(label+' 须为按电源 ID 提供的功率映射');
  for (const [id,mw] of Object.entries(values)) {
    if (!kinds.has(id) || !Number.isFinite(mw) || mw < 0) throw Error(label+' 电源 ID 或功率无效 '+id);
  }
}

function checkCurve(row, kinds) {
  const label='t='+row.timeMin+' min';
  for (const key of ['windAvailableMW','hydroAvailableMW','smallHydroAvailableMW']) {
    if (Object.hasOwn(row,key)) throw Error(label+' 请在 renewableAvailableMW 中按电源 ID 给出 '+key);
  }
  if (row.renewableAvailableMW !== undefined) {
    if (row.pvAvailableMW !== undefined || row.pvAvailabilityBasis !== undefined)
      throw Error(label+' 分源曲线与聚合光伏曲线只能选一种');
    checkPowerMap(row.renewableAvailableMW,kinds,label+' renewableAvailableMW',true);
    return;
  }
  if (!Number.isFinite(row.pvAvailableMW) || row.pvAvailableMW < 0)
    throw Error('光伏可用功率缺测或无效 '+label);
  if (row.pvAvailabilityBasis !== undefined && !['online','resource'].includes(row.pvAvailabilityBasis))
    throw Error(label+' pvAvailabilityBasis 须为 online 或 resource');
}

function curveFields(row) {
  if (row.renewableAvailableMW !== undefined) return {renewableAvailableMW:row.renewableAvailableMW};
  return {pvAvailability:{mw:row.pvAvailableMW,basis:row.pvAvailabilityBasis ?? null,timeMin:row.timeMin}};
}

function pvResourceMW(row, kinds, excluded = () => false) {
  if (row.renewableAvailableMW === undefined) return row.pvAvailableMW;
  return Object.entries(row.renewableAvailableMW).reduce((sum,[id,mw]) =>
    sum+(kinds.get(id)==='pv' && !excluded(id) ? mw : 0),0);
}

module.exports = {renewableKinds,sumMW,sourceKinds,checkPowerMap,checkCurve,curveFields,pvResourceMW};
