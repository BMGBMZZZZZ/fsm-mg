'use strict';

// The planner edits only its current frame. Each private cursor owns one timeline,
// so immutable ledger rows can be shared up to the last pre-event boundary.
const privateCursor = Symbol('dispatch cursor');

class AppendOnlyTokens extends Map {
  constructor() {
    super();
    this.keysInOrder = [];
  }
  set(key, value) {
    if (!this.has(key)) this.keysInOrder.push(key);
    return super.set(key, value);
  }
  rewind(length) {
    while (this.keysInOrder.length > length) this.delete(this.keysInOrder.pop());
  }
}

function mark(rows) {
  return { rows, length: rows.length };
}
function rewind({ rows, length }) {
  rows.length = length;
  return rows;
}

function savePlanningState(state) {
  const { ledger, layers, ...values } = state;
  const { intervals, snapshots, ...balances } = ledger;
  const { tokens, ...equipment } = layers;
  const histories = {};
  for (const key of ['transitions','steps','findings','transferChecks','verifiedPowerFlowPoints',
      'efficiencyChanges','loadStageChanges']) {
    if (values[key]) {
      histories[key] = mark(values[key]);
      delete values[key];
    }
  }
  return {
    now: state.now, histories, intervals: mark(intervals), snapshots: mark(snapshots),
    tokens, tokenCount: tokens.size, values: structuredClone({...values, ledger: balances, layers: equipment}),
  };
}

function restorePlanningState(saved) {
  const state = structuredClone(saved.values);
  for (const [key, record] of Object.entries(saved.histories)) state[key] = rewind(record);
  state.ledger.intervals = rewind(saved.intervals);
  state.ledger.snapshots = rewind(saved.snapshots);
  saved.tokens.rewind(saved.tokenCount);
  state.layers.tokens = saved.tokens;
  // The planner passes only the events at and after this checkpoint.
  state.cursor = 0;
  return state;
}

// Authored events are fixed. Newly created dispatch frames arrive in time order.
// Keep their indexes separate to avoid repeatedly sorting an entire simulated year.
class DispatchEvents {
  constructor(frames) {
    this.frames = frames;
    this.authored = [...frames.keys()].sort((a,b) => a-b);
    this.generated = [];
  }
  add(time) {
    const n = this.generated.length;
    if (n === 0 || this.generated[n - 1] < time) {
      this.generated.push(time);
      return;
    }
    let lo = 0, hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.generated[mid] < time) lo = mid + 1;
      else hi = mid;
    }
    if (lo < n && this.generated[lo] === time) return;
    this.generated.splice(lo, 0, time);
  }
  between(start, end) {
    const rows = [];
    for (const times of [this.authored, this.generated]) {
      let lo = 0, hi = times.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (times[mid] < start) lo = mid + 1;
        else hi = mid;
      }
      while (lo < times.length && times[lo] <= end) rows.push(this.frames.get(times[lo++]));
    }
    return rows;
  }
}

module.exports = { privateCursor, AppendOnlyTokens, savePlanningState, restorePlanningState, DispatchEvents };
