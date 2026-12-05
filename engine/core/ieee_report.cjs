// V1.9：按 IEEE 标准的口径整理一次回放的结果。只读取 runScenario 的输出，不改变回放本身。
//   dispatchModes      IEEE Std 2030.7-2017 第 5.3.2 条、图 4：稳态 SS1/SS2 与过渡 T1～T4
//   transitionMetrics  IEEE Std 2030.8-2018 表 3～表 5：离网、再并网、黑启动各过程的时间
//   reliability        IEEE Std 2030.9-2019 第 13.2.1 条：SAIFI、SAIDI、ASAI、MAIDI
//   dataCollection     IEEE Std 2030.8-2018 附录 C 表 C.2：各类事件现场须采集的记录
//   scenarioCoverage   IEEE Std 2030.8-2018 表 1～表 5：本次回放经过了哪些试验类别
// 时间为分钟，电量为 MWh。电压、频率、功率的暂态指标（上升时间、超调、调节时间）不在本模型范围内。
'use strict';

const eps = 1e-9;
function check(ok, message) { if (!ok) throw Error(message); }

// 岛级转换与 IEEE Std 2030.7-2017 图 4 的对应。D（全岛失电）不是该标准的调度模式，单列为 DE_ENERGIZED。
const MODE_TO_IEEE = {G:'SS1', I:'SS2', B:'T4', D:'DE_ENERGIZED'};
const RULE_TO_IEEE = {
  M01:{transition:'T1', outcome:'island_formed', note:'非计划离网，不间断转入孤网'},
  M02:{transition:'T2', outcome:'island_formed', note:'计划离网'},
  M03:{transition:'T1', outcome:'island_not_formed', note:'非计划离网未能即时保供，全岛失电；随后按 T4 黑启动或等待公网复电'},
  M04:{transition:'T3', outcome:'reconnected', note:'同期再并网'},
  M05:{transition:null, outcome:'island_collapsed', note:'孤网物理失电，标准未单列'},
  M06:{transition:'T3', outcome:'reconnected', note:'公网向失电母线送电（断电切换）'},
  M07:{transition:'T4', outcome:'black_start_started', note:'进入黑启动步序'},
  M08:{transition:'T4', outcome:'black_start_completed', note:'黑启动完成，转入孤网稳态'},
  M09:{transition:'T4', outcome:'black_start_failed', note:'黑启动失败或超时'},
  M10:{transition:'T3', outcome:'reconnected', note:'中止黑启动，由公网复电'},
  M11:{transition:null, outcome:'controlled_shutdown', note:'为保留黑启动能量受控停机，标准未单列'},
};

// 表 C.2：X 表示该类事件须采集。SOE 为事件顺序记录，OSC 为故障录波，CDC 为连续数据记录。
const DATA_COLLECTION = {
  unplanned_islanding:{SOE:true, OSC:true, CDC:true},
  planned_islanding:{SOE:true, OSC:true, CDC:true},
  synchronizing_event:{SOE:true, OSC:true, CDC:true},
  loss_of_der:{SOE:true, OSC:true, CDC:false},
  faulted_circuit:{SOE:true, OSC:true, CDC:false},
  load_shedding_event:{SOE:true, OSC:true, CDC:true},
  black_start:{SOE:true, OSC:true, CDC:true},
};
function eventType(row) {
  switch (row.rule) {
    case 'M01': case 'M03': return 'unplanned_islanding';
    case 'M02': return 'planned_islanding';
    case 'M04': return 'synchronizing_event';
    case 'M07': return 'black_start';
    case 'U10': return 'loss_of_der';
    case 'L01': case 'L04': return 'load_shedding_event';
    // X01 既用于元件故障也用于检修窗口开始，退出原因是项目自定的标识，这里一律按故障回路列出并带上原因，由使用者甄别。
    case 'X01': return 'faulted_circuit';
    default: return null;
  }
}

const committedModeChanges = result => result.transitions.filter(row => row.status === 'committed' &&
  /^M\d\d$/.test(row.rule) && row.before.mode !== row.after.mode);

function dispatchModes(result) {
  const segments = [];
  for (const interval of result.intervals) {
    const last = segments.at(-1);
    if (last && last.mode === interval.mode && Math.abs(last.endMin - interval.startMin) < eps) last.endMin = interval.endMin;
    else segments.push({mode:interval.mode, ieeeMode:MODE_TO_IEEE[interval.mode], startMin:interval.startMin, endMin:interval.endMin});
  }
  const transitions = committedModeChanges(result).map(row => ({timeMin:row.timeMin, rule:row.rule, eventId:row.eventId,
    from:row.before.mode, to:row.after.mode, ieeeTransition:RULE_TO_IEEE[row.rule].transition,
    outcome:RULE_TO_IEEE[row.rule].outcome, note:RULE_TO_IEEE[row.rule].note}));
  const hours = {SS1:0, SS2:0, T4:0, DE_ENERGIZED:0};
  for (const s of segments) hours[s.ieeeMode] += (s.endMin - s.startMin) / 60;
  return {segments, transitions, hours};
}

function transitionMetrics(result) {
  const changes = committedModeChanges(result);
  const through = result.throughMin;
  const islandEpisodes = [], outageEpisodes = [];
  let island = null, outage = null;
  const initialMode = result.intervals[0]?.mode ?? result.final.mode;
  if (initialMode === 'I') island = {startMin:0, entryRule:'INIT', entry:'initial'};
  if (initialMode === 'D' || initialMode === 'B') outage = {startMin:0, entryRule:'INIT', blackstartAttempts:0, blackstartMin:0};
  let bsStart = initialMode === 'B' ? 0 : null;
  for (const row of changes) {
    const t = row.timeMin;
    if (row.after.mode === 'I') {
      island = {startMin:t, entryRule:row.rule,
        entry:{M01:'unplanned', M02:'planned', M08:'black_start'}[row.rule] ?? 'other'};
    } else if (row.before.mode === 'I' && island) {
      islandEpisodes.push({...island, endMin:t, exitRule:row.rule, durationMin:t - island.startMin,
        ...(row.reconnection ? {reconnection:row.reconnection} : {})});
      island = null;
    }
    if (row.rule === 'M07' && outage) {
      outage.blackstartAttempts++; bsStart = t;
      // V1.10：配置柴发黑启动时，记录最近一次尝试选用的电源。
      if (row.blackstartSource) outage.blackstartSource = row.blackstartSource;
    }
    if (row.before.mode === 'B' && bsStart !== null && outage) { outage.blackstartMin += t - bsStart; bsStart = null; }
    if (['G','I'].includes(row.before.mode) && row.after.mode === 'D') {
      outage = {startMin:t, entryRule:row.rule, blackstartAttempts:0, blackstartMin:0};
    } else if (['D','B'].includes(row.before.mode) && ['G','I'].includes(row.after.mode) && outage) {
      outageEpisodes.push({...outage, endMin:t, exitRule:row.rule, durationMin:t - outage.startMin,
        restoredBy:row.rule === 'M08' ? 'black_start' : 'grid'});
      outage = null;
    }
  }
  if (island) islandEpisodes.push({...island, endMin:null, exitRule:null, durationMin:through - island.startMin});
  if (outage) {
    if (bsStart !== null) outage.blackstartMin += through - bsStart;
    outageEpisodes.push({...outage, endMin:null, exitRule:null, durationMin:through - outage.startMin, restoredBy:null});
  }
  const count = rule => changes.filter(row => row.rule === rule).length;
  const reconnections = changes.filter(row => row.after.mode === 'G').map(row => ({timeMin:row.timeMin, rule:row.rule,
    busState:row.rule === 'M04' ? 'live_live' : 'live_dead',
    timeToReconnectMin:row.reconnection?.timeToReconnectMin ?? null}));
  return {islandEpisodes, outageEpisodes, reconnections,
    counts:{unplannedIslandingSeamless:count('M01'), unplannedIslandingWithOutage:count('M03'), plannedIslanding:count('M02'),
      reconnectionLiveLive:count('M04'), reconnectionLiveDead:count('M06') + count('M10'),
      blackStartStarted:count('M07'), blackStartCompleted:count('M08'), blackStartFailed:count('M09'),
      islandCollapsed:count('M05'), controlledShutdown:count('M11')}};
}

// 逐负荷组统计停电。某区间内该组有需求而供电不足，且不在批准的免责停电内，即计为停电；相邻停电区间合并为一次。
// 持续时间超过 sustainedMin 的为持续停电，计入 SAIFI 与 SAIDI；其余为短时停电，只计次数。
function reliability(result, options) {
  const sustainedMin = options.sustainedMin ?? 5;
  check(Number.isFinite(sustainedMin) && sustainedMin >= 0, 'sustainedMin 须为非负分钟数');
  const customers = options.customers ?? {};
  const tolerance = options.toleranceMW ?? 1e-8;
  const periodMin = result.throughMin;
  const groups = new Map();
  for (const interval of result.intervals) for (const row of interval.loads) {
    if (!groups.has(row.id)) {
      const n = customers[row.id] ?? 1;
      check(Number.isFinite(n) && n >= 0, '用户数无效 ' + row.id);
      groups.set(row.id, {id:row.id, customers:n, interruptions:[], open:null});
    }
    const g = groups.get(row.id);
    const interrupted = row.demandMW > tolerance && row.servedMW < row.demandMW - tolerance && row.approvedOutage !== true;
    if (interrupted) {
      if (g.open && Math.abs(g.open.endMin - interval.startMin) < eps) {
        g.open.endMin = interval.endMin;
        for (const reason of row.reasons) if (!g.open.reasons.includes(reason)) g.open.reasons.push(reason);
      } else {
        g.open = {startMin:interval.startMin, endMin:interval.endMin, reasons:[...row.reasons]};
        g.interruptions.push(g.open);
      }
      g.open.unservedMWh = (g.open.unservedMWh ?? 0) + (row.demandMW - row.servedMW) * interval.durationHours;
    } else g.open = null;
  }
  const loadPoints = [...groups.values()].map(g => {
    const events = g.interruptions.map(x => ({...x, durationMin:x.endMin - x.startMin,
      sustained:x.endMin - x.startMin > sustainedMin + eps, ongoing:Math.abs(x.endMin - periodMin) < eps && g.open === x}));
    const sustained = events.filter(x => x.sustained);
    const totals = result.loadTotals?.[g.id];
    return {id:g.id, customers:g.customers, sustainedInterruptions:sustained.length,
      momentaryInterruptions:events.length - sustained.length,
      sustainedInterruptionMin:sustained.reduce((sum, x) => sum + x.durationMin, 0),
      interruptionMin:events.reduce((sum, x) => sum + x.durationMin, 0),
      ...(totals ? {demandMWh:totals.demandMWh, servedMWh:totals.servedMWh, physicalENSMWh:totals.physicalENSMWh,
        servedRatio:totals.demandMWh > 0 ? totals.servedMWh / totals.demandMWh : null} : {}),
      interruptions:events};
  });
  const nT = loadPoints.reduce((sum, p) => sum + p.customers, 0);
  const ci = loadPoints.reduce((sum, p) => sum + p.customers * p.sustainedInterruptions, 0);
  const cmi = loadPoints.reduce((sum, p) => sum + p.customers * p.sustainedInterruptionMin, 0);
  const allMin = loadPoints.reduce((sum, p) => sum + p.customers * p.interruptionMin, 0);
  const ratio = (a, b) => b > 0 ? a / b : null;
  const totals = result.totals;
  return {periodMin, sustainedMin, customersServed:nT,
    SAIFI:ratio(ci, nT), SAIDI_min:ratio(cmi, nT), CAIDI_min:ratio(cmi, ci),
    ASAI:nT > 0 && periodMin > 0 ? 1 - cmi / (nT * periodMin) : null,
    MAIDI_min:ratio(allMin, nT),
    momentaryInterruptions:loadPoints.reduce((sum, p) => sum + p.customers * p.momentaryInterruptions, 0),
    servedRatio:totals && totals.demandMWh > 0 ? totals.servedMWh / totals.demandMWh : null,
    physicalENSMWh:totals?.physicalENSMWh ?? null, loadPoints,
    definitions:{
      SAIFI:'Σ(持续停电次数 × 用户数) / 总用户数；统计期为本次回放的 periodMin，不折算为年值',
      SAIDI_min:'Σ(持续停电时长 × 用户数) / 总用户数，分钟',
      CAIDI_min:'SAIDI / SAIFI，分钟',
      ASAI:'1 − Σ(持续停电时长 × 用户数) / (总用户数 × 统计期)。IEEE Std 2030.9-2019 第 13.2.1 条写作 (1 − LOLP)×100%，本报告按停电时长计算',
      MAIDI_min:'Σ(用户数 × 停电时长) / Σ用户数，含短时停电，分钟',
      sustained:'持续时间大于 sustainedMin 的停电。默认 5 min 为 IEEE Std 1366 的常用界限，本仓库未核该标准原文，可用 sustainedMin 调整',
      customers:'各负荷组的用户数，未给出时每组按 1 户计'}};
}

function dataCollection(result) {
  const events = [];
  for (const row of result.transitions) {
    if (row.status !== 'committed') continue;
    const type = eventType(row);
    if (!type) continue;
    const last = events.at(-1);
    if (last && last.timeMin === row.timeMin && last.type === type) { last.rules.push(row.rule); continue; }
    events.push({timeMin:row.timeMin, eventId:row.eventId, type, rules:[row.rule],
      ...(row.rule === 'X01' ? {elementId:row.action?.id ?? null, outageReason:row.action?.reason ?? null} : {}),
      required:DATA_COLLECTION[type]});
  }
  return {events,
    minimum:{SOE:'时间同步与采样均不低于 1/4 工频周期', OSC:'1/4 工频周期，全相电压、电流，幅值误差 1% 额定电压',
      CDC:'采样间隔不大于 100 ms，全相电压、电流'},
    note:'DMS/EMS 调度定值变更（只需 CDC）由宿主的 supply 帧给出，回放结果中不单列；M06、M10 的失电母线送电不在表 C.2 所列事件内；' +
      '储能、光伏经 F08 的投退无法区分计划操作与跳闸，未列为电源失去事件'};
}

function scenarioCoverage(result, metrics, modes) {
  const c = metrics.counts;
  const committed = result.transitions.filter(row => row.status === 'committed');
  const during = mode => committed.filter(row => row.before.mode === mode && row.after.mode === mode).map(row => row.rule);
  const inG = during('G'), inI = during('I');
  return {
    table1_steadyStateGridConnected:{exercised:modes.hours.SS1 > 0, hours:modes.hours.SS1,
      derTrip:inG.includes('U10'), loadActions:inG.some(rule => /^L0[12]$/.test(rule)), switching:inG.some(rule => /^X/.test(rule))},
    table2_steadyStateIslanded:{exercised:modes.hours.SS2 > 0, hours:modes.hours.SS2,
      derTrip:inI.includes('U10'), loadActions:inI.some(rule => /^L0[12]$/.test(rule)), referenceTransfer:inI.some(rule => /^F0[35]$/.test(rule))},
    table3_plannedIslanding:{exercised:c.plannedIslanding > 0, count:c.plannedIslanding},
    table4_unplannedIslanding:{exercised:c.unplannedIslandingSeamless + c.unplannedIslandingWithOutage > 0,
      seamless:c.unplannedIslandingSeamless, withOutage:c.unplannedIslandingWithOutage},
    table4_blackStart:{exercised:c.blackStartStarted > 0, completed:c.blackStartCompleted, failed:c.blackStartFailed},
    table5_reconnection:{exercised:c.reconnectionLiveLive + c.reconnectionLiveDead > 0,
      liveLive:c.reconnectionLiveLive, liveDead:c.reconnectionLiveDead,
      deadDead:'不适用：模型要求转 G 时公网参考有效，两侧均失电的合闸不会提交'},
    outOfScope:['电压、频率、有功、无功的上升时间、超调与调节时间', '短路与保护动作', '电能质量指标']};
}

function buildIeeeReport(result, options = {}) {
  check(result && Array.isArray(result.intervals) && Array.isArray(result.transitions), '需要 runScenario 的完整结果');
  const modes = dispatchModes(result);
  const metrics = transitionMetrics(result);
  return {
    schemaVersion:1, islandId:result.islandId, status:result.status, throughMin:result.throughMin,
    standards:['IEEE Std 2030.7-2017', 'IEEE Std 2030.8-2018', 'IEEE Std 2030.9-2019', 'IEEE Std 1547.4-2011'],
    dispatchModes:modes, transitionMetrics:metrics,
    reliability:reliability(result, options),
    dataCollection:dataCollection(result),
    scenarioCoverage:scenarioCoverage(result, metrics, modes),
    ...(result.islandReserve ? {islandReserve:result.islandReserve} : {}),
    ...(result.edo ? {edo:result.edo} : {}),
    ...(result.settingGroups ? {settingGroups:result.settingGroups} : {}),
  };
}

module.exports = {buildIeeeReport, MODE_TO_IEEE, RULE_TO_IEEE, DATA_COLLECTION};
