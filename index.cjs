'use strict';
// 包入口：事件回放（runScenario）与自治闭环推演（runAutonomous）。
const { runScenario } = require('./engine/core/state_machine.cjs');
const { runAutonomous, hourlyCsv } = require('./engine/autonomy/runner.cjs');

module.exports = { runScenario, runAutonomous, hourlyCsv };
