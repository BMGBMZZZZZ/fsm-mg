'use strict';

function windowStepClock(hourStepMin, change, epsilon) {
  const { startMin, stepMin } = change;
  if (!(Number.isInteger(startMin) && startMin >= 0 && Number.isInteger(stepMin) && stepMin > 0 &&
      startMin % hourStepMin === 0 && hourStepMin % stepMin === 0)) throw new Error('细化窗口主步配置无效');
  const before = startMin / hourStepMin;
  return minute => {
    if (minute + epsilon < startMin) {
      const index = Math.floor((minute + epsilon) / hourStepMin);
      return { index, nextMin: (index + 1) * hourStepMin, cadenceMin: hourStepMin };
    }
    const relative = Math.floor((minute - startMin + epsilon) / stepMin);
    return { index: before + relative, nextMin: startMin + (relative + 1) * stepMin, cadenceMin: stepMin };
  };
}

module.exports = { windowStepClock };
