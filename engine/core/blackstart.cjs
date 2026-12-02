// 单岛规划推演。动作、步骤潮流和动态校核均由项目宿主提交实际反馈。
// 2026-11 修订：未收到校核帧时 CHECK 等待（WAIT_CHECK），指向其他步骤的回传不作本步证据。
// V1.3：可选入口时限 entry_timeout_s、校核时限 check_timeout_s 与黑启动总时长上限 maxDuration_s。
'use strict';

function timeSeconds(value, label) {
  if (!Number.isFinite(value) || value < 0) throw Error(label + ' 须为非负有限秒数');
  return value;
}
function optionalSeconds(value, label, positive = false) {
  if (value === undefined || value === null) return null;
  timeSeconds(value, label);
  if (positive && value === 0) throw Error(label + ' 须为正数');
  return value;
}

class BlackstartSequence {
  constructor(steps, entryTime_s, options = {}) {
    this.lastTime_s = timeSeconds(entryTime_s, '黑启动进入时刻');
    if (!Array.isArray(steps) || !steps.length) throw Error('缺少黑启动步骤表');
    const seen = new Set();
    this.steps = steps.map(step => {
      if (typeof step?.id !== 'string' || !step.id.trim() || seen.has(step.id)) {
        throw Error('黑启动步骤须有唯一的非空 id');
      }
      seen.add(step.id);
      if (typeof step.dynamic_required !== 'boolean') throw Error(step.id + ' 须配置动态许可要求');
      if (step.on_failure !== undefined && step.on_failure !== 'abort') {
        throw Error('首期黑启动关键步骤支持失败后退出；其他路径须另行建模');
      }
      timeSeconds(step.hold_s, '最短保持时间');
      timeSeconds(step.timeout_s, '动作反馈时限');
      optionalSeconds(step.entry_timeout_s, step.id + ' 入口前提时限 entry_timeout_s', true);
      optionalSeconds(step.check_timeout_s, step.id + ' 校核回传时限 check_timeout_s');
      return { ...step };
    });
    const maxDuration_s = optionalSeconds(options?.maxDuration_s, '黑启动总时长上限', true);
    this.deadline_s = maxDuration_s === null ? null : entryTime_s + maxDuration_s;
    this.index = 0;
    this.phase = 'WAIT';
    this.reason = 'WAIT_ENTRY';
    this.nextDue_s = this.entryDue(entryTime_s);
    this.history = [];
  }

  entryDue(start_s) {
    const limit = this.steps[this.index].entry_timeout_s;
    return limit === undefined || limit === null ? null : start_s + limit;
  }

  result(completedStepId = null, notice = null) {
    const passed = this.phase === 'DONE';
    const open = !passed && this.phase !== 'FAILED';
    const due = open ? [this.nextDue_s, this.deadline_s].filter(x => x !== null && x !== undefined) : [];
    return {
      stepId: this.steps[this.index].id, phase: this.phase, reason: this.reason,
      nextDue_s: due.length ? Math.min(...due) : null, completedStepId,
      ready: { M08: passed, M09: this.phase === 'FAILED' },
      bsStepQuality: passed ? 'validated' : this.phase === 'FAILED' ? 'failed' :
        this.reason.startsWith('UNKNOWN_') ? 'unresolved' : 'pending',
      ...(notice ? { notice } : {})
    };
  }

  fail(reason, now_s) {
    this.history.push({ stepId: this.steps[this.index].id, time_s: now_s, result: 'FAILED', reason });
    this.phase = 'FAILED';
    this.reason = reason;
    this.nextDue_s = null;
    return this.result();
  }

  update(now_s, facts = {}) {
    timeSeconds(now_s, '步骤采样时刻');
    if (now_s < this.lastTime_s) throw Error('黑启动步序时刻倒退');
    if (!facts || typeof facts !== 'object' || Array.isArray(facts)) throw Error('步骤反馈应为对象');
    // 使异步回传与步骤绑定。迟到的上一动作不能成为下一动作的完成证据。
    if (Object.keys(facts).some(key => key !== 'physicalFailure') &&
        (typeof facts.stepId !== 'string' || !this.steps.some(s => s.id === facts.stepId))) {
      throw Error('步骤反馈缺少有效 stepId');
    }
    this.lastTime_s = now_s;
    if (this.phase === 'FAILED' || this.phase === 'DONE') return this.result();
    if (facts.physicalFailure === true) return this.fail('SOURCE_OR_AUX_FAILED', now_s);
    const deadline = this.deadline_s ?? null;
    // V1.3：总时长上限之后的反馈不能追认成功；到期时刻同帧完成末步仍有效。
    if (deadline !== null && now_s > deadline) return this.fail('BLACKSTART_TIMEOUT', deadline);
    const out = this.advanceStep(now_s, facts);
    if (deadline !== null && now_s >= deadline && this.phase !== 'DONE' && this.phase !== 'FAILED') {
      return this.fail('BLACKSTART_TIMEOUT', deadline);
    }
    return out;
  }

  advanceStep(now_s, facts) {
    const step = this.steps[this.index];
    // 保持到期的计时帧和指向其他步骤的回传（如重传的上一步校核）不含本步证据：
    // 本步维持等待，只有指向本步且缺项的回传才记为未知。
    const addressed = facts.stepId === step.id;
    const event = addressed ? facts : {};
    const finalStep = this.index === this.steps.length - 1;
    const checks = [['powerflow', 'STEP_POWERFLOW']];
    if (step.dynamic_required) checks.push(['dynamicPermit', 'DYNAMIC_PERMIT']);
    if (finalStep) checks.push(['localReference', 'LOCAL_REFERENCE'], ['steadyCapacity', 'STEADY_CAPACITY']);
    // null 表示已回传但未知（如潮流不收敛），与未回传区分。
    const carriesCheck = checks.some(([field]) => Object.hasOwn(event, field));
    const pending = notice => this.result(null,
      typeof facts.stepId === 'string' && !addressed ? 'FEEDBACK_FOR_OTHER_STEP' : notice ?? null);
    if (this.phase === 'WAIT') {
      // V1.3 入口时限：到期仍无本步入口前提即失败，按 M09 退出；到期时刻同帧回传的前提有效。
      const entryReady = addressed && event.preconditions === true;
      if (this.nextDue_s !== null && (now_s > this.nextDue_s || (now_s === this.nextDue_s && !entryReady))) {
        return this.fail('ENTRY_TIMEOUT', this.nextDue_s);
      }
      if (!addressed) return pending();
      if (event.preconditions !== true) {
        this.reason = event.preconditions === false ? 'WAIT_ENTRY' : 'UNKNOWN_ENTRY';
        return this.result();
      }
      this.phase = 'EXECUTE';
      this.nextDue_s = now_s + step.timeout_s;
    }
    if (this.phase === 'EXECUTE') {
      if (event.actionFailed === true) return this.fail('ACTION_FAILED', now_s);
      // 截至时限已到的实际成功反馈有效。迟于时限的完成反馈不能追认成功。
      if (now_s > this.nextDue_s || (now_s === this.nextDue_s && event.actionComplete !== true)) {
        return this.fail('ACTION_TIMEOUT', this.nextDue_s);
      }
      if (event.actionComplete !== true) {
        this.reason = 'WAIT_FEEDBACK';
        return pending();
      }
      this.phase = 'HOLD';
      this.nextDue_s = now_s + step.hold_s;
    }
    if (this.phase === 'HOLD') {
      if (now_s < this.nextDue_s) {
        this.reason = 'WAIT_HOLD';
        // 保持未到期的校核不能作为本步证据，须在保持到期后重新回传。
        return pending(carriesCheck ? 'CHECK_BEFORE_HOLD_EXPIRY' : null);
      }
      // V1.3 校核时限自保持到期起算。
      const checkStart_s = this.nextDue_s;
      const limit = step.check_timeout_s;
      this.phase = 'CHECK';
      this.nextDue_s = limit === undefined || limit === null ? null : checkStart_s + limit;
    }
    // 各分项必须来自当前步骤保持到期后的同一有效校核帧；尚未收到校核帧时继续等待。
    if (!carriesCheck) {
      // 校核时限到期属证据缺失，按未决停算，不等同物理失败。
      this.reason = this.nextDue_s !== null && now_s >= this.nextDue_s ? 'UNKNOWN_CHECK_TIMEOUT' : 'WAIT_CHECK';
      return pending();
    }
    const failed = checks.find(([field]) => event[field] === false);
    if (failed) return this.fail(failed[1] + '_FAILED', now_s);
    const missing = checks.find(([field]) => event[field] !== true);
    if (missing) {
      this.reason = 'UNKNOWN_' + missing[1];
      return this.result();
    }
    this.history.push({ stepId: step.id, time_s: now_s, result: 'DONE' });
    this.nextDue_s = null;
    if (finalStep) {
      this.phase = 'DONE';
      this.reason = 'ALL_STEPS_VALIDATED';
    } else {
      this.index++;
      this.phase = 'WAIT';
      this.reason = 'WAIT_ENTRY';
      this.nextDue_s = this.entryDue(now_s);
    }
    return this.result(step.id);
  }
}

module.exports = { BlackstartSequence };
