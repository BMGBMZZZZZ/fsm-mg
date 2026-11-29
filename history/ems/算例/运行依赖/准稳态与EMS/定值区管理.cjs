'use strict';

const { isDeepStrictEqual } = require('node:util');
const { modeKey, signatureFor } = require('../导出计算方式索引.cjs');

const text = value => typeof value === 'string' && value.trim().length > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const duration = value => Number.isFinite(value) && value >= 0;
const seconds = value => Number(value.toFixed(9));

function requireValue(ok, message) {
  if (!ok) throw Error(message);
}

function uniqueRows(rows, label) {
  requireValue(Array.isArray(rows), label + '须为清单');
  const found = new Map();
  for (const row of rows) {
    requireValue(text(row?.id), label + '缺少 ID');
    requireValue(!found.has(row.id) || isDeepStrictEqual(found.get(row.id), row), label + '重复 ID 内容冲突：' + row.id);
    found.set(row.id, row);
  }
  return [...found.values()];
}

function validProgram(value) {
  return text(value?.profile) && object(value.controlWords) &&
    Object.entries(value.controlWords).every(([key, word]) =>
      text(key) && (typeof word === 'boolean' || text(word) || Number.isSafeInteger(word)));
}

function program(value) {
  return { profile: value.profile, controlWords: value.controlWords };
}

function modeIdentity({ mode, topologyKey, reference, switches, groundingPoints }) {
  return JSON.stringify([mode, topologyKey, reference.kind, reference.id,
    Object.keys(switches).sort().map(id => [id, switches[id]]), [...groundingPoints].sort()]);
}

function readRules(device) {
  requireValue(duration(device.debounceSec) && duration(device.cooldownSec) && duration(device.ackTimeoutSec),
    '装置须配置防抖、冷却和回执时限（秒）：' + device.id);
  const initial = device.initialActive ?? null;
  requireValue(initial === null || (validProgram(initial) && text(initial.evidenceRef)),
    '初始在役组及控制字须关联初始证据：' + device.id);
  const byMode = new Map();
  for (const rule of uniqueRows(device.rules, '定值映射')) {
    const { mode, topologyKey, reference, switches, groundingPoints } = rule;
    requireValue(['G', 'I', 'B', 'D'].includes(mode) && text(topologyKey) &&
      text(reference?.kind) && (reference.id === null || text(reference.id)) &&
      object(switches) && Object.entries(switches).every(([id, closed]) => text(id) && typeof closed === 'boolean') &&
      Array.isArray(groundingPoints) && groundingPoints.every(text) &&
      new Set(groundingPoints).size === groundingPoints.length && validProgram(rule),
    '装置定值映射缺少有效方式、实际拓扑、参考源、接地点或控制字：' + device.id + '/' + rule.id);
    const key = modeIdentity(rule);
    requireValue(!byMode.has(key), '同一方式有多条定值映射：' + device.id + '/' + rule.id);
    byMode.set(key, rule);
  }
  return { initial, byMode };
}

function observations(trace) {
  const last = trace.snapshots.findLast(row => row.timeMin === trace.throughMin &&
    ['S_STEADY', 'S_BS'].includes(row.kind));
  const rows = [...trace.intervals];
  if (trace.status === 'completed' && last) rows.push(last);
  const result = [];
  for (const row of rows) {
    const { actual, network, mode, eventId } = row;
    const switches = Object.fromEntries(actual.switches.map(({ id, closed }) => [id, closed]));
    const { topologyKey = null, groundingPoints = null } = network?.sc ?? {};
    const reference = actual.reference;
    const modeContext = { mode, topologyKey, reference, switches, groundingPoints };
    const key = text(topologyKey) && Array.isArray(groundingPoints) && groundingPoints.every(text) ?
      modeIdentity(modeContext) : null;
    // Reuse the short-circuit key builder. Remove the supplied group before comparing physical cases.
    const { key: scKey, gaps } = modeKey('sc', {
      ...row, network: { ...network, sc: { ...network?.sc, protectionProfile: 'EMS' } }
    });
    if (scKey) delete scKey.protectionProfile;
    const context = { ...modeContext, scKey: scKey ?? null, signatureGaps: gaps ?? [] };
    if (isDeepStrictEqual(context, result.at(-1)?.context)) continue;
    result.push({ timeSec: seconds((row.startMin ?? row.timeMin) * 60), eventId, key, context });
  }
  return result;
}

function auditDevice(device, config, trace, points, receipts) {
  const { initial, byMode } = readRules(device);
  const throughSec = seconds(trace.throughMin * 60);
  const requests = new Map();
  const receiptResults = [];
  const observed = [];
  const history = new Map();
  const initialProgram = initial && program(initial);
  let active = initialProgram;
  let activeAt = 0;
  let desired = null;
  let pending = null;
  let stableSince = 0;
  let lastRequest = -Infinity;
  let pointIndex = 0;
  let receiptIndex = 0;
  let clock = 0;

  function recordReceipt(receipt) {
    const request = requests.get(receipt.requestId);
    let status = 'unmatched_request';
    if (request) {
      if (receipt.effectiveAtSec < request.requestAtSec || receipt.mappingVersion !== config.version ||
          (request.effectiveAtSec !== null && request.effectiveAtSec !== receipt.effectiveAtSec) ||
          !isDeepStrictEqual(program(receipt), request.target)) {
        status = 'conflicting_receipt';
      } else {
        const previous = history.get(receipt.effectiveAtSec);
        const conflict = previous?.conflict === true ||
          (previous?.value != null && !isDeepStrictEqual(previous.value, request.target));
        const affected = new Set(previous?.affected).add(request);
        history.set(receipt.effectiveAtSec, { value: conflict ? null : request.target, conflict, affected });
        if (receipt.effectiveAtSec >= activeAt) {
          active = conflict ? null : request.target;
          activeAt = receipt.effectiveAtSec;
        }
        status = conflict ? 'conflicting_effective_state' : 'confirmed';
        if (conflict) {
          for (const item of affected) item.status = 'conflicting_effective_state';
          for (const item of receiptResults) {
            if (item.effectiveAtSec === receipt.effectiveAtSec && item.status === 'confirmed') item.status = status;
          }
        } else {
          request.effectiveAtSec = receipt.effectiveAtSec;
          request.status = request.effectiveAtSec > request.deadlineSec ? 'confirmed_late' : 'confirmed_on_time';
          if (pending === request) pending = null;
        }
      }
    }
    receiptResults.push({ ...receipt, status });
  }

  function nextRequestAt() {
    if (!desired || !active || pending || isDeepStrictEqual(active, program(desired))) return Infinity;
    return seconds(Math.max(stableSince + device.debounceSec, lastRequest + device.cooldownSec));
  }

  // Timers share the event queue. Network observations and already-issued receipts at a time take priority over a new request.
  for (;;) {
    const now = Math.min(points[pointIndex]?.timeSec ?? Infinity,
      receipts[receiptIndex]?.receivedAtSec ?? Infinity, Math.max(clock, nextRequestAt()));
    if (now > throughSec) break;
    clock = now;
    while (points[pointIndex]?.timeSec === now) {
      const point = points[pointIndex++];
      const next = byMode.get(point.key) ?? null;
      if (next !== desired) {
        stableSince = now;
        if (pending && (!next || !isDeepStrictEqual(pending.target, program(next)))) {
          pending.supersededAtSec = now;
          pending.status = 'superseded';
          pending = null;
        }
        desired = next;
      }
      const target = desired && program(desired);
      const newSignature = target && point.context.scKey ?
        signatureFor('sc', { ...point.context.scKey, protectionProfile: target.profile }) : null;
      observed.push({ ...point, ruleId: desired?.id ?? null, target, newSignature });
    }
    const sameTimeReceipts = [];
    while (receipts[receiptIndex]?.receivedAtSec === now) sameTimeReceipts.push(receipts[receiptIndex++]);
    const forNewRequest = sameTimeReceipts.filter(row => !requests.has(row.requestId));
    for (const row of sameTimeReceipts) {
      if (requests.has(row.requestId)) recordReceipt(row);
    }
    if (nextRequestAt() <= now) {
      if (now === throughSec && trace.status !== 'completed') {
        for (const row of forNewRequest) recordReceipt(row);
        break;
      }
      const id = [config.replayId, trace.islandId, device.id, requests.size + 1].map(encodeURIComponent).join('/');
      const { eventId, newSignature } = observed.at(-1);
      pending = {
        id, deviceId: device.id, eventId, ruleId: desired.id, mappingVersion: config.version,
        target: program(desired), oldProfile: active.profile, newSignature,
        requestAtSec: now, deadlineSec: seconds(now + device.ackTimeoutSec),
        effectiveAtSec: null, supersededAtSec: null, status: 'awaiting_receipt'
      };
      requests.set(id, pending);
      lastRequest = now;
    }
    for (const row of forNewRequest) recordReceipt(row);
  }

  for (const request of requests.values()) {
    if (request.status === 'awaiting_receipt' && throughSec >= request.deadlineSec) request.status = 'timed_out';
  }
  const expected = desired && program(desired);
  const status = !expected ? 'mapping_unresolved' : !active ? 'active_state_unresolved' :
    pending ? pending.status : isDeepStrictEqual(active, expected) ? 'matched' : 'awaiting_timer';
  return {
    deviceId: device.id, status, initialActive: initial, finalActive: active, finalExpected: expected,
    requests: [...requests.values()], receipts: receiptResults,
    deferredReceiptIds: receipts.slice(receiptIndex).map(row => row.id),
    observations: observed.map(({ key, ...point }) => point),
    windows: transitionWindows(observed, history, initialProgram, throughSec)
  };
}

function transitionWindows(observed, history, initial, throughSec) {
  const effective = [...history.entries()].sort(([a], [b]) => a - b);
  const boundaries = [...new Set([...observed.map(point => point.timeSec), ...history.keys()])].sort((a, b) => a - b);
  const windows = [];
  let pointIndex = -1;
  let activeIndex = -1;
  let open = null;
  let previous = null;
  for (const timeSec of boundaries) {
    while (observed[pointIndex + 1]?.timeSec <= timeSec) pointIndex++;
    while (effective[activeIndex + 1]?.[0] <= timeSec) activeIndex++;
    const observation = observed[pointIndex];
    const active = activeIndex < 0 ? initial : effective[activeIndex][1].value;
    const mismatch = observation?.target && !isDeepStrictEqual(active, observation.target);
    const current = mismatch ? {
      eventId: observation.eventId, oldProfile: active?.profile ?? null, oldProgram: active,
      expectedProfile: observation.target.profile, expectedProgram: observation.target,
      newSignature: observation.newSignature, context: observation.context
    } : null;
    if (isDeepStrictEqual(current, previous)) continue;
    if (open) open.closedAtSec = timeSec;
    open = current && { ...current, startAtSec: timeSec, closedAtSec: null };
    if (open) windows.push(open);
    previous = current;
  }
  return windows.map(window => ({
    ...window, observedDurationSec: seconds((window.closedAtSec ?? throughSec) - window.startAtSec)
  }));
}

function reviewProtection(trace, config) {
  requireValue(text(config?.version) && text(config.approvalRef) && text(config.replayId),
    '装置映射须有版本、批准依据和本次回放的 replayId');
  const devices = uniqueRows(config.devices, '继保装置');
  const deviceIds = new Set(devices.map(row => row.id));
  const receipts = uniqueRows(config.receipts ?? [], '装置回执');
  for (const row of receipts) {
    requireValue(deviceIds.has(row.deviceId) && text(row.requestId) && text(row.evidenceRef) &&
      text(row.mappingVersion) && validProgram(row) && duration(row.effectiveAtSec) &&
      duration(row.receivedAtSec) && row.receivedAtSec >= row.effectiveAtSec, '回执内容或时标无效：' + row.id);
  }
  const points = observations(trace);
  return { version: config.version, approvalRef: config.approvalRef, replayId: config.replayId,
    throughSec: seconds(trace.throughMin * 60),
    devices: devices.map(device => auditDevice(device, config, trace, points, receipts
      .filter(row => row.deviceId === device.id)
      .map(row => ({ ...row, receivedAtSec: seconds(row.receivedAtSec), effectiveAtSec: seconds(row.effectiveAtSec) }))
      .sort((a, b) => a.receivedAtSec - b.receivedAtSec || a.effectiveAtSec - b.effectiveAtSec || a.id.localeCompare(b.id)))) };
}

module.exports = { reviewProtection };
