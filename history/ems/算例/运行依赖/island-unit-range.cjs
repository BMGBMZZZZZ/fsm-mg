'use strict';

function unitRange(range, id) {
  const {minMW,maxMW,reversalMaxMW,reversalApproved,reversalActual} = range ?? {};
  if (!Number.isFinite(minMW) || !Number.isFinite(maxMW) || minMW < 0 || maxMW < minMW ||
      (reversalMaxMW !== undefined && (!Number.isFinite(reversalMaxMW) || reversalMaxMW < maxMW)) ||
      [reversalApproved,reversalActual].some(value => value !== undefined && typeof value !== 'boolean')) {
    throw Object.assign(new Error('柴发可达出力范围无效 ' + id), {code:'UNIT_RANGE_INVALID'});
  }
  const reversalEffective=reversalMaxMW !== undefined && reversalApproved === true && reversalActual === true;
  return {minMW,maxMW:reversalEffective ? reversalMaxMW : maxMW,
    ...(reversalMaxMW === undefined ? {} : {reversal:{baseMaxMW:maxMW,reversalMaxMW,approved:reversalApproved ?? null,
      actual:reversalActual ?? null,effective:reversalEffective}})};
}

function applyUnitRanges(current, actions, update, known) {
  if (update != null && (typeof update !== 'object' || Array.isArray(update))) {
    throw Object.assign(new Error('unitRanges 须为按柴发设备编号提供的映射'),{code:'UNIT_RANGE_INVALID'});
  }
  for (const action of actions ?? []) {
    if (action.actual === true && ['U04','U05','U06','U10'].includes(action.rule)) delete current[action.id];
  }
  for (const [id,range] of Object.entries(update ?? {})) {
    if (!known(id)) throw Object.assign(new Error('柴发可达出力范围设备无效 ' + id), {code:'UNIT_RANGE_INVALID'});
    if (range === null) delete current[id];
    else current[id] = unitRange(range,id);
  }
}

module.exports = { applyUnitRanges };
