'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runExample } = require('../算例/运行.cjs');
const { summarize } = require('../算例/运行依赖/年度电力电量平衡/年度核账.cjs');
const { constraintRows } = require('./约束.cjs');

const toSeconds = minutes => Number((minutes * 60).toFixed(9));
const originSource = 'synthetic_result';
const energyFields = {
  demandMWh: 'load_demand_mwh', servedMWh: 'load_served_mwh',
  physicalENSMWh: 'unserved_mwh', criticalENSMWh: 'critical_unserved_mwh',
  assessedENSMWh: 'assessed_unserved_mwh', excludedENSMWh: 'excluded_unserved_mwh',
  importMWh: 'pcc_import_mwh', exportMWh: 'pcc_export_mwh',
  pvAvailableMWh: 'pv_resource_mwh', pvMWh: 'pv_generated_mwh', curtailedMWh: 'pv_unused_mwh',
  windMWh: 'wind_generated_mwh', hydroMWh: 'hydro_generated_mwh', dieselMWh: 'genset_generated_mwh',
  storageChargeMWh: 'storage_ac_charge_mwh', storageDischargeMWh: 'storage_ac_discharge_mwh',
  acAuxMWh: 'ac_aux_mwh', dcAuxMWh: 'storage_dc_aux_mwh', lossMWh: 'network_loss_mwh'
};
const averageFields = {
  load_demand_avg_mw: b => b.demandMWh, load_served_avg_mw: b => b.servedMWh,
  pcc_net_avg_mw: b => b.importMWh - b.exportMWh, pv_avg_mw: b => b.pvMWh,
  genset_avg_mw: b => b.dieselMWh, storage_ac_net_avg_mw: b => b.storageDischargeMWh - b.storageChargeMWh
};

function makeClock({ startTimestamp, timezoneOffsetMinutes }) {
  const origin = Date.parse(startTimestamp);
  assert.ok(Number.isFinite(origin) && Number.isInteger(timezoneOffsetMinutes) &&
    Math.abs(timezoneOffsetMinutes) < 24 * 60, '算例时间原点或时区无效');
  const offset = Math.abs(timezoneOffsetMinutes);
  const pad = n => String(n).padStart(2, '0');
  const suffix = (timezoneOffsetMinutes < 0 ? '-' : '+') + pad(Math.floor(offset / 60)) + ':' + pad(offset % 60);
  const clock = second => new Date(origin + second * 1000 + timezoneOffsetMinutes * 60000)
    .toISOString().slice(0, -1) + suffix;
  assert.ok(startTimestamp.endsWith(suffix), '算例时间原点与时区偏移不一致');
  return clock;
}

function resourceRows(scenario) {
  const native = scenario.renewableAvailableMW !== undefined;
  const hasPv = scenario.config.sources.some(source => source.kind === 'pv');
  const initial = native ? { renewableAvailableMW: scenario.renewableAvailableMW } :
    { pvAvailableMW: scenario.pvAvailability?.mw ?? (hasPv ? undefined : 0) };
  const rows = new Map([[0, { timeMin: 0, ...initial }]]);
  for (const event of scenario.events) {
    const change = native ? event.renewableAvailableMW : event.pvAvailability?.mw;
    if (change !== undefined) rows.set(event.timeMin, {
      timeMin: event.timeMin,
      ...(native ? { renewableAvailableMW: change } : { pvAvailableMW: change })
    });
  }
  return [...rows.values()].sort((a, b) => a.timeMin - b.timeMin);
}

function trajectory(buckets, stepMin, { caseId, islandId, clock }) {
  const headers = [
    'case_id', 'island_id', 'source_class', 'resolution_min', 'start_sec', 'end_sec',
    'start_time', 'end_time', 'verified_sec', 'coverage', 'grid_sec', 'island_sec',
    'blackstart_sec', 'deenergized_sec', ...Object.values(energyFields), ...Object.keys(averageFields),
    'storage_start_mwh_by_id_json', 'storage_end_mwh_by_id_json', 'soc_start_by_id_json', 'soc_end_by_id_json',
    'minimum_soc', 'minimum_soc_storage_id', 'minimum_soc_sec', 'loads_by_id_json', 'renewables_by_id_json'
  ];
  const rows = buckets.map(bucket => {
    const start = toSeconds(bucket.startMin);
    const end = toSeconds(bucket.endMin);
    const modeSeconds = ['G', 'I', 'B', 'D'].map(mode => bucket.modeMinutes[mode] === null ?
      null : toSeconds(bucket.modeMinutes[mode]));
    const hours = bucket.verifiedMinutes / 60;
    const energies = Object.keys(energyFields).map(key => bucket[key] ?? null);
    const average = Object.values(averageFields).map(read => hours ? read(bucket) / hours : null);
    return [caseId, islandId, originSource, stepMin, start, end, clock(start), clock(end),
      toSeconds(bucket.verifiedMinutes), bucket.status, ...modeSeconds, ...energies, ...average,
      bucket.storageStartMWh, bucket.storageEndMWh, bucket.storageStartSOC, bucket.storageEndSOC,
      bucket.minSOC?.value, bucket.minSOC?.storageId,
      bucket.minSOC ? toSeconds(bucket.minSOC.timeMin) : null,
      hours ? bucket.loads : null, hours ? bucket.renewables : null];
  });
  return { headers, rows };
}

function eventTable(wrapped, { caseId, islandId, clock }) {
  const { scenario, protection } = wrapped;
  const records = [];
  const add = (timeSec, kind, info) => records.push({ timeSec, kind, ...info });
  for (const transition of scenario.transitions) {
    add(toSeconds(transition.timeMin), 'state_transition', {
      eventId: transition.eventId, rule: transition.rule, status: transition.status,
      deviceId: transition.action?.id, before: transition.before?.mode, after: transition.after?.mode,
      details: { action: transition.action, before: transition.before, after: transition.after,
        reason: transition.reason, reasonCodes: transition.reasonCodes }
    });
  }
  for (const transfer of scenario.transferChecks) {
    add(toSeconds(transfer.timeMin), 'transfer_evidence', {
      eventId: transfer.eventId, status: transfer.status, rule: transfer.reason,
      details: { feasible: transfer.feasible, evidence: transfer.evidence }
    });
  }
  for (const finding of scenario.findings) {
    add(toSeconds(finding.timeMin), 'finding', {
      eventId: finding.eventId, rule: finding.code, details: { detail: finding.detail }
    });
  }
  for (const step of scenario.steps) {
    add(toSeconds(step.timeMin), 'blackstart_step', {
      status: step.bsStepQuality, details: step
    });
  }
  for (const device of protection?.devices ?? []) {
    const requests = new Map(device.requests.map(request => [request.id, request]));
    for (const request of device.requests) {
      add(request.requestAtSec, 'protection_request', {
        eventId: request.eventId, deviceId: device.deviceId, requestId: request.id,
        status: 'issued', rule: request.ruleId, profile: request.target.profile, details: request
      });
    }
    const effectiveKeys = new Set();
    for (const receipt of device.receipts) {
      const request = requests.get(receipt.requestId);
      const shared = { eventId: request?.eventId, deviceId: device.deviceId,
        requestId: receipt.requestId, status: receipt.status, profile: receipt.profile, details: receipt };
      const key = JSON.stringify([receipt.requestId, receipt.effectiveAtSec]);
      if (receipt.status === 'confirmed' && !effectiveKeys.has(key)) {
        add(receipt.effectiveAtSec, 'protection_effective', shared);
        effectiveKeys.add(key);
      }
      add(receipt.receivedAtSec, 'protection_receipt', shared);
    }
    for (const window of device.windows) {
      add(window.startAtSec, 'protection_transition_window', {
        eventId: window.eventId, deviceId: device.deviceId, profile: window.expectedProfile,
        status: window.closedAtSec === null ? 'open_at_cutoff' : 'closed', details: window
      });
    }
  }
  if (scenario.stop) {
    add(toSeconds(scenario.stop.timeMin), 'unresolved_stop', {
      eventId: scenario.stop.eventId, rule: scenario.stop.code, status: 'unresolved', details: scenario.stop
    });
  }
  records.sort((a, b) => a.timeSec - b.timeSec);
  return {
    headers: ['case_id', 'island_id', 'source_class', 'event_order', 'event_sec', 'event_time', 'event_kind',
      'event_id', 'rule', 'device_id', 'request_id', 'status', 'mode_before', 'mode_after', 'profile', 'details_json'],
    rows: records.map((record, index) => [
      caseId, islandId, originSource, index + 1, record.timeSec, clock(record.timeSec),
      record.kind, record.eventId, record.rule, record.deviceId, record.requestId,
      record.status, record.before, record.after, record.profile, record.details
    ])
  };
}

function timeConstraints(table, { caseId, clock }) {
  const first = table.headers.indexOf('valid_from_sec');
  const last = table.headers.indexOf('valid_to_sec');
  assert.ok(first >= 0 && last >= 0, '约束表缺少时段起止列');
  const hasCase = table.headers.includes('case_id');
  return {
    headers: [...(hasCase ? [] : ['case_id']), ...table.headers, 'valid_from_time', 'valid_to_time'],
    rows: table.rows.map(row => [
      ...(hasCase ? [] : [caseId]), ...row,
      row[first] == null ? null : clock(row[first]), row[last] == null ? null : clock(row[last])
    ])
  };
}

function auditRollup({ detail, hourly, summary }) {
  let maxDeltaMWh = 0;
  for (const hour of hourly) {
    const quarters = detail.filter(row => row.startMin >= hour.startMin && row.endMin <= hour.endMin);
    const verified = quarters.reduce((sum, row) => sum + row.verifiedMinutes, 0);
    assert.ok(Math.abs(verified - hour.verifiedMinutes) < 1e-8, '小时与15分钟已核时长不一致');
    for (const key of Object.keys(energyFields)) {
      if (hour[key] == null) continue;
      const sum = quarters.reduce((total, row) => total + (row[key] ?? 0), 0);
      maxDeltaMWh = Math.max(maxDeltaMWh, Math.abs(hour[key] - sum));
    }
    const covered = quarters.filter(row => row.verifiedMinutes > 0);
    if (covered.length) {
      assert.deepEqual(hour.storageStartMWh, covered[0].storageStartMWh);
      assert.deepEqual(hour.storageEndMWh, covered.at(-1).storageEndMWh);
    }
  }
  assert.ok(maxDeltaMWh < 1e-8, '小时与15分钟电量不平衡');
  return { maxHourlyReconciliationDeltaMWh: maxDeltaMWh, verifiedIntervals: summary.audit.verifiedIntervals,
    maxAcPowerResidualMW: summary.audit.maxResidualMW,
    storageBalanceResidualMWhById: Object.fromEntries(Object.entries(summary.audit.storage)
      .map(([id, report]) => [id, report.residualMWh ?? null])) };
}

function csvCell(value) {
  if (value == null) return '';
  let raw = value;
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), 'CSV 出现非有限数字');
    raw = String(Number(value.toFixed(12)));
  } else if (typeof value === 'object') {
    raw = JSON.stringify(value);
  } else {
    raw = String(value);
  }
  return /[",\r\n]/.test(raw) ? '"' + raw.replace(/"/g, '""') + '"' : raw;
}

function toCsv({ headers, rows }) {
  for (const row of rows) assert.equal(row.length, headers.length, 'CSV 列数不一致');
  return '\uFEFF' + [headers, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function main(outputDir) {
  const { request, result, metadata } = runExample();
  const scenario = request.scenario;
  const clock = makeClock(metadata);
  const context = { caseId: metadata.caseId, islandId: scenario.islandId, clock };
  const report = summarize({ scenario, result: result.scenario, rows: resourceRows(scenario),
    year: Number(metadata.startTimestamp.slice(0, 4)), detailMinutes: 15, source: originSource });
  const event = eventTable(result, context);
  const fine = trajectory(report.detail, 15, context);
  const hourly = trajectory(report.hourly, 60, context);
  const constraints = timeConstraints(constraintRows(request, result, { bins: report.detail }), context);
  const tables = { '秒级事件表.csv': event, '15分钟轨迹.csv': fine, '小时级轨迹.csv': hourly, '分时调度约束表.csv': constraints };
  const audit = {
    ...metadata, islandId: scenario.islandId, status: result.status,
    verifiedThroughSec: toSeconds(result.scenario.throughMin), plannedEndSec: toSeconds(scenario.endMin),
    networkCompliance: report.summary.networkCompliance.status,
    tableRows: Object.fromEntries(Object.entries(tables).map(([name, data]) => [name, data.rows.length])),
    ...auditRollup(report)
  };
  const json = data => JSON.stringify(data, null, 2) + '\n';
  const files = Object.entries(tables).map(([name, table]) => [name, toCsv(table)]);
  files.push(['算例结果.json', json({ metadata, ...result })], ['核验摘要.json', json(audit)]);
  fs.mkdirSync(outputDir);
  for (const [name, content] of files) fs.writeFileSync(path.join(outputDir, name), content, { flag: 'wx' });
  process.stdout.write(json(audit));
  if (result.status !== 'completed') process.exitCode = 2;
}

if (require.main === module) {
  try {
    const [, , outputDir, ...extra] = process.argv;
    if (!outputDir || extra.length) throw Error('用法：node 导出/生成参考表.cjs <新的输出目录>');
    main(path.resolve(outputDir));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
