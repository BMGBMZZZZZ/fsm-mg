// 自治闭环的随机工况压力测试：按种子生成配置、曲线与故障，检查闭环是否会出现
// 异常抛错、未决停算（unresolved）、自洽核验失败或非确定性。
// 用法：node tools/fuzz_autonomy.cjs [起始种子=1] [个数=200] [--days N] [--verbose]
'use strict';

const path = require('node:path');
const { runAutonomous } = require(path.join(__dirname, '..'));
const { rng } = require(path.join(__dirname, '..', 'engine', 'autonomy', 'synthetic.cjs'));

function generate(seed, {days} = {}) {
  const r = rng(seed * 7919 + 13);
  const pick = a => a[Math.floor(r() * a.length)];
  const uni = (a, b) => a + (b - a) * r();
  const round = (x, d = 3) => Math.round(x * 10 ** d) / 10 ** d;
  const gridTied = r() < 0.6;
  const horizonDays = days ?? pick([2, 5, 10, 20, 40]);
  const endMin = horizonDays * 1440;
  const stepMin = pick([5, 15, 15, 60]);
  const loads = [];
  const nLoads = 1 + Math.floor(r() * 4);
  const stages = ['never', 0, 1, 2, 3];
  const synthLoads = {};
  let peak = 0;
  for (let i = 0; i < nLoads; i++) {
    const id = 'L' + i;
    const stage = i === 0 ? pick(['never', 0, 1]) : pick(stages);
    const g = {id, stage, served:true};
    if (r() < 0.3) g.restoreHoldMin = pick([15, 60]);
    loads.push(g);
    const p = round(uni(0.1, 1.5));
    peak += p;
    synthLoads[id] = {peakMW:p, shape:pick(['flat', 'day', 'office']), weekendRatio:round(uni(0.5, 1)), noise:round(uni(0, 0.1)),
      seasonalAmplitude:round(uni(0, 0.2))};
  }
  const nPv = Math.floor(r() * 3);
  const sources = [{id:'ESS1', kind:'ess', online:true}];
  const synthPv = {};
  for (let i = 0; i < nPv; i++) { sources.push({id:'PV' + i, kind:'pv', online:true}); synthPv['PV' + i] = {acMW:round(uni(0.2, 2) * peak)}; }
  const profileStep = pick([15, 60]);
  const wind = r() < 0.2;
  const renewableAvailableMW = {};
  if (wind) {
    sources.push({id:'WT1', kind:'wind', online:true});
    const wr = rng(seed + 99);
    renewableAvailableMW.WT1 = Array.from({length:Math.ceil(endMin / profileStep)}, () => round(Math.max(0, peak * uni(0, 1) * wr())));
  }
  const baseMWh = round(peak * uni(0.5, 6));
  const minMWh = round(baseMWh * 0.05), maxMWh = round(baseMWh * 0.95);
  const ess = {id:'ESS1', baseMWh, energyMWh:round(uni(minMWh * 2, maxMWh)), minMWh, maxMWh,
    chargeEfficiency:round(uni(0.9, 0.97)), dischargeEfficiency:round(uni(0.9, 0.97)),
    chargeMaxMW:round(peak * uni(0.3, 1.5)), dischargeMaxMW:round(peak * uni(0.5, 1.8))};
  const storage = [ess];
  const twoEss = r() < 0.35;
  if (twoEss) {
    const b2 = round(peak * uni(0.3, 3)), min2 = round(b2 * 0.05), max2 = round(b2 * 0.95);
    storage.push({id:'ESS2', baseMWh:b2, energyMWh:round(uni(min2 * 2, max2)), minMWh:min2, maxMWh:max2,
      chargeEfficiency:0.93, dischargeEfficiency:0.93, chargeMaxMW:round(peak * uni(0.2, 1)), dischargeMaxMW:round(peak * uni(0.2, 1))});
    sources.push({id:'ESS2', kind:'ess', online:true});
  }
  const shed = round(uni(0.15, 0.3)), bs = round(shed - uni(0.03, 0.1));
  const start = round(shed + uni(0.05, 0.25));
  const soc = {ids:twoEss && r() < 0.5 ? ['ESS1', 'ESS2'] : ['ESS1'], bs:bs > 0.06 ? bs : 0.06, shed, start, delta:0.02};
  if (gridTied) soc.isl = round(start + uni(0, 0.2));
  const budgetMWh = round(Math.max(0.01, (soc.bs - 0.05) * baseMWh * uni(0.3, 1)));
  const nSteps = 1 + Math.floor(r() * 3);
  const blackstart = {storageId:'ESS1', budgetMWh, pvStableMin:15, minChargeMW:round(peak * 0.05),
    steps:Array.from({length:nSteps}, (_, k) => ({id:'BS' + k, dynamic_required:r() < 0.5, hold_s:30, timeout_s:120}))};
  if (nPv && r() < 0.5) blackstart.requiredPvMW = round(peak * 0.2);
  const units = [], plantUnits = {}, emsUnits = {};
  const nUnits = Math.floor(r() * 3);
  for (let i = 0; i < nUnits; i++) {
    const id = 'DG' + i;
    units.push({id, phase:'OFF', offSinceMs:-3600000, minOffMs:pick([600000, 1800000]), minOnMs:pick([600000, 1800000, 3600000]),
      startMs:pick([60000, 120000]), warmMs:pick([60000, 180000]), coolMs:pick([120000, 300000]), ...(r() < 0.3 ? {maxAttempts:3} : {})});
    plantUnits[id] = {ratedMW:round(peak * uni(0.3, 1.3)), ...(r() < 0.2 ? {startFailures:[1 + Math.floor(r() * 3)]} : {})};
    emsUnits[id] = {strategy:pick(['LF', 'CC']), ...(gridTied && r() < 0.3 ? {allowGrid:true} : {})};
  }
  const config = {reference:gridTied ? {kind:'grid', id:'PCC'} : {kind:'ess', id:'ESS1'},
    switches:gridTied ? [{id:'PCC', closed:true}] : [], sources, storage, soc, blackstart, units, loads};
  if (gridTied) {
    config.pccSwitchId = 'PCC';
    config.gridStableMin = pick([1, 5, 10]);
    if (r() < 0.5) config.dispatchPermitRequired = true;
    if (r() < 0.6) config.pcc = {renewableInstalledMW:round(Math.max(0.1, nPv * peak)), contractedCapacityMVA:round(peak * uni(0.6, 3)),
      maxImportRatio:round(uni(0.2, 1)), maxExportRatio:round(uni(0, 0.3))};
  }
  const outages = [], gridOutages = [], plannedIslands = [];
  const window = (lenMin, lenMax) => {
    const s = Math.round(uni(0, endMin * 0.9) / 5) * 5;
    return {startMin:s, endMin:Math.min(endMin, s + Math.max(5, Math.round(uni(lenMin, lenMax) / 5) * 5))};
  };
  const disjoint = (list, w) => list.every(x => w.endMin <= x.startMin || w.startMin >= x.endMin);
  if (gridTied) {
    for (let i = 0, n = Math.floor(r() * 4); i < n; i++) { const w = window(10, 3000); if (disjoint(gridOutages, w)) gridOutages.push({id:'GO' + i, ...w}); }
    for (let i = 0, n = r() < 0.4 ? 1 : 0; i < n; i++) {
      const w = window(60, 600);
      if (disjoint(gridOutages, {startMin:w.startMin - 60, endMin:w.endMin + 60})) plannedIslands.push({id:'PI' + i, ...w});
    }
  }
  const elements = [...storage.map(x => x.id), ...units.map(u => u.id), ...sources.filter(x => x.kind !== 'ess').map(x => x.id)];
  for (let i = 0, n = Math.floor(r() * 3); i < n; i++) {
    const element = pick(elements), w = window(10, 4000);
    if (disjoint(outages.filter(o => o.element === element), w)) outages.push({id:'OUT' + i, element, ...w});
  }
  const plant = {units:plantUnits};
  if (r() < 0.2) plant.blackstart = {failAttempts:[1]};
  const ems = {units:emsUnits};
  if (gridTied) ems.gridMode = pick(['self_consumption', 'peak_shaving', 'backup']);
  if (ems.gridMode === 'peak_shaving') ems.peakShavingMW = round(peak * uni(0.4, 1));
  if (r() < 0.3) ems.dispatchPermit = {delayMin:pick([0, 5, 10]), validityMin:60};
  // V1.9：部分工况改用柴发作黑启动源。放在最后抽签，不改变其余字段的随机序列。
  if (units.length && r() < 0.3) {
    config.blackstart = {sourceKind:'genset', unitId:units[0].id, steps:blackstart.steps.map(x => ({...x, timeout_s:900}))};
    delete plant.blackstart;
  }
  // V1.9：部分停运标为计划停运（同样放在最后抽签）。
  for (const o of outages) if (r() < 0.4) { o.planned = true; if (r() < 0.5) o.maxDeferMin = pick([0, 60, 240]); }
  for (const g of gridOutages) if (r() < 0.4) g.planned = true;
  return {
    format:'fsm-mg/autonomous@1', description:'fuzz seed ' + seed,
    scenario:{islandId:'FUZZ-' + seed, stepMin, endMin,
      init:{projectType:gridTied ? 'grid_tied' : 'off_grid', initialMode:gridTied ? 'G' : 'I', approved:true}, config},
    profiles:{stepMin:profileStep, lossRatio:round(uni(0, 0.05)), ...(wind ? {renewableAvailableMW} : {}),
      ...(r() < 0.2 ? {acAuxMW:round(peak * 0.02)} : {}),
      synthetic:{seed, startDate:pick(['2027-01-10', '2027-06-15', '2027-09-20', '2027-12-01']), latitudeDeg:pick([20, 35, 45]),
        pv:synthPv, loads:synthLoads}},
    plant, ems, events:{gridOutages, plannedIslands, outages},
  };
}

// 软检查：推演完成但策略与规则不匹配或明显未尽责的迹象。
function softChecks(spec, out) {
  const w = [];
  const rejected = out.kpi.control.engineRejected;
  if (Object.keys(rejected).length) w.push({code:'REJECTED', rejected});
  // 黑启动或复电成功后 5 min 内又失电：恢复判据与恢复后的供电能力不匹配。
  const modes = out.engine.transitions.filter(t => t.status === 'committed' && /^M\d\d$/.test(t.rule));
  for (let k = 1; k < modes.length; k++) {
    if (['M05','M11'].includes(modes[k].rule) && ['M08','M06'].includes(modes[k - 1].rule) && modes[k].timeMin - modes[k - 1].timeMin < 5) {
      w.push({code:'COLLAPSE_AFTER_RECOVERY', at:modes[k].timeMin, after:modes[k - 1].rule});
      break;
    }
  }
  // 并离网项目：公网可用（不在停电窗口内）却滞留 D/B 超过 60 min。
  if (spec.scenario.init.projectType === 'grid_tied') {
    const outs = spec.events.gridOutages ?? [];
    const committed = out.engine.transitions.filter(t => t.status === 'committed' && /^M\d\d$/.test(t.rule));
    let enteredD = null;
    for (const t of committed) {
      if (t.after.mode === 'D' && enteredD === null) enteredD = t.timeMin;
      if (t.after.mode !== 'D' && t.after.mode !== 'B' && enteredD !== null) {
        const gridBack = Math.max(enteredD, ...outs.filter(o => o.startMin <= enteredD + 1e-9 && o.endMin >= enteredD).map(o => o.endMin));
        if (t.timeMin - gridBack > 60) w.push({code:'SLOW_RECOVERY', enteredD, recovered:t.timeMin, gridBack});
        enteredD = null;
      }
    }
    if (enteredD !== null) {
      const gridBack = Math.max(enteredD, ...outs.filter(o => o.startMin <= enteredD + 1e-9 && o.endMin >= enteredD).map(o => o.endMin));
      if (out.throughMin - gridBack > 60) w.push({code:'STUCK_DEAD', enteredD, gridBack});
    }
    // 不在停电或计划离网窗口内却停在孤网超过 2 h。
    const windows = [...outs, ...(spec.events.plannedIslands ?? [])];
    for (const t of committed.filter(t => t.after.mode === 'I')) {
      const back = committed.slice(committed.indexOf(t) + 1).find(x => x.after.mode !== 'I');
      const until = back ? back.timeMin : out.throughMin;
      const covered = Math.max(t.timeMin, ...windows.filter(o => o.startMin <= until && o.endMin >= t.timeMin).map(o => o.endMin));
      if (until - covered > 120) w.push({code:'STUCK_ISLAND', from:t.timeMin, until, covered});
    }
  }
  // V1.9 严格下网限值：并网态下网超限而可切负荷（stage>0）仍在供电，即“超限就切负荷”未执行。
  const impLimit = spec.ems?.importLimitMW ?? out.engine.pccExchange?.limits?.maxImportMW ?? null;
  if (out.intervals && impLimit !== null && spec.ems?.respectImportLimit !== false) {
    const stage = new Map(spec.scenario.config.loads.map(g => [g.id, g.stage]));
    for (const row of out.intervals) {
      if (row.mode !== 'G' || row.gridMW <= impLimit + 1e-3) continue;
      const sheddable = row.loads.filter(g => (stage.get(g.id) ?? 0) > 0 && g.servedMW > 1e-6);
      if (sheddable.length) {
        w.push({code:'IMPORT_LIMIT_NOT_ENFORCED', at:row.startMin, gridMW:row.gridMW, limitMW:impLimit, served:sheddable.map(g => g.id)});
        break;
      }
    }
  }
  // 并网态缺供而下网仍有余量（未受下网限值约束）连续超过 30 min：复载不及时。
  if (out.intervals) {
    let run = 0, from = null;
    for (const row of out.intervals) {
      const ens = row.loads.reduce((a, g) => a + g.demandMW - g.servedMW, 0);
      const limit = spec.ems?.importLimitMW ?? out.engine.pccExchange?.limits?.maxImportMW ?? Infinity;
      const headroom = (spec.ems?.respectImportLimit === false ? Infinity : limit) - row.gridMW;
      if (row.mode === 'G' && ens > 1e-6 && headroom > ens * (1 + (spec.profiles.lossRatio ?? 0)) * 1.02 + 1e-6 && !row.loads.some(g => g.approvedOutage)) {
        if (from === null) from = row.startMin;
        run += row.durationHours * 60;
        if (run > spec.scenario.stepMin * row.loads.length + 5 + 30) { w.push({code:'AVOIDABLE_ENS_G', from, at:row.endMin, ens, headroom}); break; }
      } else { run = 0; from = null; }
    }
  }
  return w;
}

function classify(spec) {
  try {
    const out = runAutonomous(spec, {hourly:false, intervals:true});
    if (out.status === 'completed') {
      const warnings = softChecks(spec, out);
      return warnings.length ? {kind:'warn', key:'WARN ' + warnings.map(w => w.code).join(','), detail:warnings, out} : {kind:'ok', out};
    }
    if (out.status === 'audit_failed') {
      const failed = out.audit.checks.filter(c => c.failures).map(c => c.id + ':' + JSON.stringify(c.examples[0]));
      return {kind:'audit_failed', key:'AUDIT ' + out.audit.checks.filter(c => c.failures).map(c => c.id).join(','), detail:failed, out};
    }
    return {kind:'unresolved', key:'STOP ' + out.stop?.code, detail:{stop:out.stop, throughMin:out.throughMin}, out};
  } catch (e) {
    return {kind:'error', key:'THROW ' + (e.code ?? '') + ' ' + String(e.message).slice(0, 120), detail:e.stack?.split('\n').slice(0, 4).join(' | ')};
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const verbose = args.includes('--verbose');
  const daysIdx = args.indexOf('--days');
  const days = daysIdx >= 0 ? Number(args[daysIdx + 1]) : undefined;
  const nums = args.filter((a, i) => /^\d+$/.test(a) && args[i - 1] !== '--days').map(Number);
  const from = nums[0] ?? 1, count = nums[1] ?? 200;
  const groups = new Map();
  let ok = 0;
  const started = Date.now();
  for (let seed = from; seed < from + count; seed++) {
    const res = classify(generate(seed, {days}));
    if (res.kind === 'ok') { ok++; continue; }
    if (!groups.has(res.key)) groups.set(res.key, []);
    groups.get(res.key).push({seed, detail:res.detail});
  }
  console.log(`seeds ${from}..${from + count - 1}: ok ${ok}/${count}  (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  for (const [key, list] of groups) {
    console.log(`\n${list.length}× ${key}\n  seeds: ${list.map(x => x.seed).join(' ')}`);
    console.log('  first: ' + JSON.stringify(list[0].detail).slice(0, verbose ? 4000 : 600));
  }
  process.exitCode = groups.size ? 1 : 0;
}

module.exports = { generate, classify, softChecks };
