'use strict';

const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const modelFile = path.join(__dirname, 'TR4_V1_17.scxml');
const astFile = path.join(__dirname, 'TR4_V1_17.scxml.json');
const execution = new AsyncLocalStorage();

let astCache;
function readAst() {
  if (!astCache) {
    astCache = JSON.parse(fs.readFileSync(astFile, 'utf8'));
  }
  return astCache;
}

// Compiled mode (default): precompiled JS functions per SCXML expression.
let compiledCache;
function loadCompiledModel() {
  if (compiledCache) return compiledCache;
  const source = readAst();
  const realm = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  for (const script of source.scripts) vm.runInContext(script, realm, { timeout: 500 });
  const known = new Set(source.data.map(d => d.id));
  const cache = new Map();
  function expression(code) {
    if (!cache.has(code)) {
      cache.set(code, vm.compileFunction('with (ctx) { return (' + code + '); }', ['ctx'], {
        parsingContext: realm,
        filename: path.basename(modelFile),
      }));
    }
    return cache.get(code);
  }
  const assignment = ({ location, expr }) => {
    if (!known.has(location)) throw Error('未知的 SCXML 赋值目标 ' + location);
    return { location, evaluate: expression(expr) };
  };
  const states = new Map();
  for (const state of source.states) {
    states.set(state.id, {
      entry: state.entry.map(assignment),
      exit: state.exit.map(assignment),
      rules: state.rules.map(rule => ({
        ...rule,
        guard: rule.cond && expression(rule.cond),
        actions: rule.actions.map(assignment),
      })),
    });
  }
  compiledCache = {
    states,
    initial: source.initial,
    data: source.data.map(d => ({ id: d.id, init: d.expr && expression(d.expr) })),
  };
  return compiledCache;
}

function assignCompiled(context, actions) {
  for (const { location, evaluate } of actions) context[location] = evaluate(context);
}

class CompiledModel {
  constructor() {
    const { initial, states, data } = loadCompiledModel();
    this.states = states;
    this.state = initial;
    this.context = Object.create(null);
    for (const item of data) this.context[item.id] = item.init?.(this.context);
    assignCompiled(this.context, states.get(initial).entry);
  }

  send(name, data, beforeStateChange) {
    this.context._event = JSON.parse(JSON.stringify({ name, data }));
    const state = this.states.get(this.state);
    const rule = state.rules.find(r => r.event === name && (!r.guard || r.guard(this.context)));
    if (!rule) return;
    if (rule.target) {
      beforeStateChange?.(rule.target);
      assignCompiled(this.context, state.exit);
    }
    assignCompiled(this.context, rule.actions);
    if (rule.target) {
      this.state = rule.target;
      assignCompiled(this.context, this.states.get(this.state).entry);
    }
  }
}

// Strict mode (--strict-scxml): executes rawTree via vm.Script in isolated context.
let strictMeta;
function loadStrictMeta() {
  if (strictMeta) return strictMeta;
  const rawTree = readAst().rawTree;
  const children = (element, name) => element.children.filter(child => child.tag === name);
  const states = new Map(children(rawTree, 'state').map(state => [state.attrs.id, state]));
  assert.equal(rawTree.tag, 'scxml');
  assert.equal(rawTree.attrs.datamodel, 'ecmascript');
  assert(states.has(rawTree.attrs.initial));
  const allowed = {
    scxml: ['datamodel', 'state', 'script'],
    datamodel: ['data'], data: [], script: [],
    state: ['transition', 'onentry', 'onexit'], onentry: ['assign'], onexit: ['assign'],
    transition: ['assign'], assign: [],
  };
  function validateSubset(element) {
    for (const child of element.children) {
      assert(allowed[element.tag]?.includes(child.tag), '执行器未覆盖元素 ' + element.tag + '/' + child.tag);
      validateSubset(child);
    }
    if (element.tag === 'transition') {
      assert(element.attrs.event && !/[\s*]/u.test(element.attrs.event), '仅支持模型中的单一命名事件');
      assert(!element.attrs.target || states.has(element.attrs.target), '未识别转换目标');
    }
  }
  validateSubset(rawTree);
  const compiled = new Map();
  const execute = (code, context) => {
    if (!compiled.has(code)) compiled.set(code, new vm.Script(code, { filename: path.basename(modelFile) }));
    return compiled.get(code).runInContext(context, { timeout: 500 });
  };
  const evaluate = (expr, context) => execute('(' + expr + ')', context);
  strictMeta = { rawTree, children, states, execute, evaluate };
  return strictMeta;
}

class StrictIslandModel {
  constructor() {
    const { rawTree, children, states, execute, evaluate } = loadStrictMeta();
    this.states = states;
    this.children = children;
    this.evaluate = evaluate;
    this.context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
    for (const data of children(rawTree, 'datamodel').flatMap(group => group.children)) {
      this.context[data.attrs.id] = data.attrs.expr ? evaluate(data.attrs.expr, this.context) : undefined;
    }
    for (const script of children(rawTree, 'script')) execute(script.text, this.context);
    this.state = rawTree.attrs.initial;
    this.runActions('onentry');
  }

  runActions(phase) {
    for (const group of this.children(this.states.get(this.state), phase)) {
      for (const action of group.children) {
        const { location, expr } = action.attrs;
        assert(action.tag === 'assign' && /^[A-Za-z_$][\w$]*$/u.test(location) && Object.hasOwn(this.context, location),
          '执行器未覆盖的赋值目标 ' + location);
        this.context[location] = this.evaluate(expr, this.context);
      }
    }
  }

  send(name, data, beforeStateChange) {
    this.context._event = JSON.parse(JSON.stringify({ name, data }));
    const choices = this.children(this.states.get(this.state), 'transition');
    const transition = choices.find(({ attrs }) => attrs.event === name &&
      (!attrs.cond || this.evaluate(attrs.cond, this.context)));
    if (!transition) return;
    const target = transition.attrs.target;
    if (target && beforeStateChange) beforeStateChange(target);
    if (target) this.runActions('onexit');
    for (const action of transition.children) {
      const { location, expr } = action.attrs;
      assert(action.tag === 'assign' && /^[A-Za-z_$][\w$]*$/u.test(location) && Object.hasOwn(this.context, location),
        '执行器未覆盖的赋值目标 ' + location);
      this.context[location] = this.evaluate(expr, this.context);
    }
    if (target) {
      this.state = target;
      this.runActions('onentry');
    }
  }
}

const strictMode = () => execution.getStore() ?? (process.env.EL_GRID_STRICT_SCXML === '1');
function createModel(strict = strictMode()) {
  return strict ? new StrictIslandModel() : new CompiledModel();
}
const withScxmlMode = (strict, callback) => execution.run(strict, callback);

module.exports = { createModel, withScxmlMode, strictMode, modelFile, astFile, IslandModel: StrictIslandModel };
