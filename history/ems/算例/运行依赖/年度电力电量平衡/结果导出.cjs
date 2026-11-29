'use strict';

const fs = require('node:fs');
const path = require('node:path');

const energyLabels = {
  demandMWh:'原始需求', servedMWh:'实际供电', importMWh:'购电', exportMWh:'上网',
  pvAvailableMWh:'光伏可发', pvMWh:'光伏实发', curtailedMWh:'弃光',
  storageChargeMWh:'储能充电', storageDischargeMWh:'储能放电', dieselMWh:'柴发供电',
  acAuxMWh:'交流辅电', dcAuxMWh:'直流辅电', lossMWh:'网损',
  physicalENSMWh:'物理缺供', excludedENSMWh:'批准排除缺供', assessedENSMWh:'考核缺供', criticalENSMWh:'必保负荷缺供'
};
const verification = {verified:'已验证', partial:'部分验证', unverified:'未验证'};
const renewableLabels = {resourceMWh:'资源可用',actualMWh:'实发',offlineMWh:'离线未投入',curtailedMWh:'在线限发'};

function columns(summary) {
  const list = [
    ['开始时刻（当地时间）',r=>r.timestamp], ['起始分钟',r=>r.startMin], ['结束分钟',r=>r.endMin],
    ['核算状态',r=>verification[r.status] ?? r.status], ['已验证分钟',r=>r.verifiedMinutes],
    ['数据来源',r=>r.sources.join('、')]
  ];
  for (const [key,name] of Object.entries(energyLabels)) list.push([name+'（MWh）',r=>r[key]]);
  if (summary.renewables) {
    for (const [key,name] of Object.entries({renewableAvailableMWh:'可再生资源可用',renewableMWh:'可再生实发',
      renewableOfflineMWh:'可再生离线未投入',renewableCurtailedMWh:'可再生在线限发',windMWh:'风电实发',hydroMWh:'小水电实发'})) {
      list.push([name+'（MWh）',r=>r[key]]);
    }
    for (const id of Object.keys(summary.renewables)) {
      for (const [key,name] of Object.entries(renewableLabels)) list.push([id+' '+name+'（MWh）',r=>r.renewables[id][key]]);
    }
  }
  for (const [m,name] of Object.entries({G:'并网',I:'孤网',B:'黑启动',D:'失电'})) {
    list.push([name+'驻留（分钟）',r=>r.modeMinutes[m]]);
  }
  for (const id of Object.keys(summary.loads)) {
    for (const k of ['demandMWh','servedMWh','physicalENSMWh','excludedENSMWh','assessedENSMWh']) {
      list.push(['负荷组 '+id+' '+energyLabels[k]+'（MWh）',r=>r.loads[id][k]]);
    }
  }
  for (const id of Object.keys(summary.audit.storage)) {
    list.push(['储能 '+id+' 期初能量（MWh）',r=>r.storageStartMWh?.[id]],
      ['储能 '+id+' 期末能量（MWh）',r=>r.storageEndMWh?.[id]],
      ['储能 '+id+' 期初SOC（0–1）',r=>r.storageStartSOC?.[id]],
      ['储能 '+id+' 期末SOC（0–1）',r=>r.storageEndSOC?.[id]]);
  }
  list.push(['最低SOC（0–1）',r=>r.minSOC?.value],['最低SOC设备',r=>r.minSOC?.storageId],
    ['最低SOC时刻（相对分钟）',r=>r.minSOC?.timeMin]);
  return list;
}

function csvField(value) {
  if (value == null) return '';
  if (typeof value === 'number') return String(value);
  let cell = String(value);
  // Excel 会把公式前缀解释为指令；源名称和设备号都可由场景提供。
  if (/^\s*[=+@-]/u.test(cell)) cell = "'"+cell;
  return '"'+cell.replaceAll('"','""')+'"';
}

function writeCsv(file, rows, cols) {
  const fd = fs.openSync(file,'wx');
  try {
    let buffer = '\uFEFF'+cols.map(([title])=>csvField(title)).join(',')+'\r\n';
    for (const row of rows) {
      buffer += cols.map(([,get])=>csvField(get(row))).join(',')+'\r\n';
      if (buffer.length >= 65536) { fs.writeFileSync(fd,buffer,'utf8'); buffer=''; }
    }
    if (buffer.length) fs.writeFileSync(fd,buffer,'utf8');
  } finally { fs.closeSync(fd); }
}

function writeJson(dir, name, data) {
  fs.writeFileSync(path.join(dir,name),JSON.stringify(data,null,2)+'\n',{flag:'wx',encoding:'utf8'});
}
function writeTrack(dir, track) {
  const cols = columns(track.summary);
  writeCsv(path.join(dir,'逐小时平衡表.csv'),track.hourly,cols);
  if (track.summary.inputResolutionMin === 15) writeCsv(path.join(dir,'15分钟明细.csv'),track.detail,cols);
  writeJson(dir,'年度汇总.json',track.summary);
  writeJson(dir,'状态与事件明细.json',track.events);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'')); }
  catch (error) { throw new Error('读取输入失败 '+file+'。'+error.message); }
}

const usage = [
  'node 年度推演.cjs demo 新结果目录',
  'node 年度推演.cjs run 年度输入.json 新结果目录',
  'node 年度推演.cjs window 小时输入.json 窗口.json 新结果目录',
  'node 年度推演.cjs compare 小时输入.json 15分钟输入.json 新结果目录'
].join('\n');

function main(api, argv=process.argv.slice(2)) {
  try {
    if (argv.length===1 && ['--help','-h'].includes(argv[0])) { console.log(usage); return; }
    const [command,...args] = argv;
    const counts = {demo:1,run:2,window:3,compare:3};
    if (!Object.hasOwn(counts,command) || counts[command]!==args.length) throw new Error(usage);
    const dir = path.resolve(args.at(-1));
    if (fs.existsSync(dir)) throw new Error('结果路径已存在，请提供新目录 '+dir);
    let output;
    if (command==='demo') output=api.runAnnual(require('./合成算例.cjs').makeBaseline());
    if (command==='run') output=api.runAnnual(readJson(args[0]));
    if (command==='window') output=api.reviewWindow(readJson(args[0]),readJson(args[1]));
    if (command==='compare') output=api.compareAnnual(readJson(args[0]),readJson(args[1]));
    // 创建目标目录作为唯一写入者。中断后保留标记以识别不完整输出。
    fs.mkdirSync(path.dirname(dir),{recursive:true});
    fs.mkdirSync(dir);
    const marker = path.join(dir,'导出未完成.txt');
    fs.writeFileSync(marker,'导出尚未完成，如需重试请使用新目录。\n',{flag:'wx'});
    let complete;
    if (command==='window' || command==='compare') {
      for (const [name,track] of [['小时基准',output.baseline],['15分钟复核',output.refined]]) {
        const subdir=path.join(dir,name);
        fs.mkdirSync(subdir);
        writeTrack(subdir,track);
      }
      writeJson(dir,'对照差异.json',output.comparison);
      complete = [output.baseline,output.refined].every(t=>t.summary.status==='completed');
    } else {
      writeTrack(dir,output);
      complete = output.summary.status==='completed';
    }
    fs.unlinkSync(marker);
    console.log((complete?'计算完成':'计算未决，已保存验证范围和原因')+'。结果目录 '+dir);
    if (!complete) process.exitCode=2;
  } catch (error) {
    console.error(error.message);
    process.exitCode=1;
  }
}

module.exports = {main};
