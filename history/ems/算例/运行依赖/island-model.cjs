// 直接执行本目录内 V1.2 模型的平面状态、事件条件、赋值和进入/退出操作。
// 每个单岛场景新建一个 IslandModel。不同实例共用已编译规则，各自持有状态。
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const vm = require('node:vm');

const basename = '矿山微电网状态机';
const suffix = '_TR4_V1.2_20261118';
const modelFile = path.join(__dirname, basename + '_岛级模型' + suffix + '.scxml');

// ElementTree 处理命名空间、转义、CDATA 和 UTF-8，ECMAScript 表达式原样交给 Node。
const readXml = [
  'import json, sys, xml.etree.ElementTree as ET',
  'ns = "{http://www.w3.org/2005/07/scxml}"',
  'def read(element):',
  '    if not element.tag.startswith(ns): raise ValueError("Unexpected XML namespace")',
  '    return {"tag": element.tag[len(ns):], "attrs": element.attrib, "text": element.text or "",',
  '            "children": [read(child) for child in element]}',
  'print(json.dumps(read(ET.parse(sys.argv[1]).getroot())))'
].join('\n');
let parsed = spawnSync('python', ['-c', readXml, modelFile], { encoding: 'utf8' });
if (parsed.error?.code === 'ENOENT') {
  parsed = spawnSync('python3', ['-c', readXml, modelFile], { encoding: 'utf8' });
}
if (parsed.error) throw parsed.error;
if (parsed.status !== 0) throw Error(parsed.stderr || 'Python 无法读取模型');
const model = JSON.parse(parsed.stdout);
const children = (element, name) => element.children.filter(child => child.tag === name);
const states = new Map(children(model, 'state').map(state => [state.attrs.id, state]));
assert.equal(model.tag, 'scxml');
assert.equal(model.attrs.datamodel, 'ecmascript');
assert(states.has(model.attrs.initial));

const allowed = {
  scxml: ['datamodel', 'state', 'script'],
  datamodel: ['data'], data: [], script: [],
  state: ['transition', 'onentry', 'onexit'], onentry: ['assign'], onexit: ['assign'],
  transition: ['assign'], assign: []
};
function validateSubset(element) {
  for (const child of element.children) {
    assert(allowed[element.tag]?.includes(child.tag), '执行器未覆盖元素 ' + element.tag + '/' + child.tag);
    validateSubset(child);
  }
  if (element.tag === 'transition') {
    assert(element.attrs.event && !/[\s*]/.test(element.attrs.event), '仅支持模型中的单一命名事件');
    assert(!element.attrs.target || states.has(element.attrs.target), '未识别转换目标');
  }
}
validateSubset(model);

const compiled = new Map();
function execute(code, context) {
  if (!compiled.has(code)) compiled.set(code, new vm.Script(code, { filename: path.basename(modelFile) }));
  return compiled.get(code).runInContext(context, { timeout: 500 });
}
const evaluate = (expr, context) => execute('(' + expr + ')', context);
function assign(actions, context) {
  for (const action of actions) {
    const { location, expr } = action.attrs;
    assert(action.tag === 'assign' && /^[A-Za-z_$][\w$]*$/.test(location) && Object.hasOwn(context, location),
      '执行器未覆盖的赋值目标 ' + location);
    context[location] = evaluate(expr, context);
  }
}

class IslandModel {
  constructor() {
    this.context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
    for (const data of children(model, 'datamodel').flatMap(group => group.children)) {
      this.context[data.attrs.id] = data.attrs.expr ? evaluate(data.attrs.expr, this.context) : undefined;
    }
    for (const script of children(model, 'script')) execute(script.text, this.context);
    this.state = model.attrs.initial;
    this.runActions('onentry');
  }

  runActions(phase) {
    for (const group of children(states.get(this.state), phase)) assign(group.children, this.context);
  }

  send(name, data, beforeStateChange) {
    // 输入是纯 JSON，每个场景使用一个独立上下文。
    this.context._event = JSON.parse(JSON.stringify({ name, data }));
    const choices = children(states.get(this.state), 'transition');
    const transition = choices.find(({ attrs }) => attrs.event === name &&
      (!attrs.cond || evaluate(attrs.cond, this.context)));
    if (!transition) return;
    const target = transition.attrs.target;
    if (target && beforeStateChange) beforeStateChange(target);
    if (target) this.runActions('onexit');
    assign(transition.children, this.context);
    if (target) {
      this.state = target;
      this.runActions('onentry');
    }
  }
}

module.exports = { IslandModel, modelFile };
