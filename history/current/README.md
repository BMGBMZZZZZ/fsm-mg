# 当前独立内核的回放回执

从仓库根目录运行 `node tools/verify_acceptance.cjs`。脚本先检查三个冻结模型文件的 SHA-256，再用预编译和严格执行器分别回放三份原始合成输入，逐项比对每个算例的完整输出，最后与[已提交回执](receipt.json)核对。模型、两种执行器或回执出现差异时返回非零退出码。加 `--json` 可将重新计算的回执输出到标准输出。

| 合成输入 | 时长（分钟） | 积分区间 | 已提交转换 | 结束状态 | 物理缺供量（MWh） |
| --- | ---: | ---: | ---: | --- | ---: |
| [失网桥接](../../examples/grid-loss-bridge.json) | 15 | 6 | 7 | I | 0 |
| [24 小时运行](../../examples/ems-day.json) | 1440 | 105 | 15 | G | 0 |
| [三步黑启动](../../examples/blackstart.json) | 12 | 10 | 11 | G | 0.008333 |

回执的 `ruleCoverage` 数组逐行对应 V1.2 [规则表](../../engine/model/transition_rules.json)。`counts` 为各输入的已提交转换次数，`total` 为三组次数之和。三个算例一共提交 33 次，涉及 18 条不同规则。另有 18 条已启用规则在这三个输入中未触发，3 条规则（F04、X05、X06）首期禁用。

这些计数只覆盖原样回放三个示例时的 `transitions[].status == "committed"`。例如，[回归测试](../../tests/scenario.test.cjs)还会修改黑启动末步反馈以触发 M09。M09 在三份原样输入中仍记为 `unobserved`。每条规则的所有守卫组合、负向分支及工程适用条件需分别核验。三个算例的 `networkCompliance` 均为 `unverified`。
