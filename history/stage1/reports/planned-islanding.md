# A2 计划离网合成证据

> 历史文档，来源为 `阶段一/工程/交付/A2计划离网合成证据.md`。以下命令按原工程目录执行。

年度入口支持独立 JSON 证据文件。每条记录用实际方案的 A2 编号和窗口起点分钟匹配，输入明确标注为合成证据。单项许可、开关及参考源动作反馈均带来源和有效时钟。源荷功率和设备可达范围由已核前缀及当时调度约束重建。

1# 全年合成验收在第 510 分钟确认 K15，原生 X02 和 M02 提交。第 540 分钟提交 M04，孤网时间 0.5 h，全年物理缺供为 0。第 600 分钟对照窗缺少分闸反馈，记录 `EVIDENCE_REQUIRED` 和 `PLAN_BLOCKED`，无计划离网动作。 [两窗验收](../evidence/planned-islanding.json) · [约束日志](../evidence/planned-islanding-log.csv)

证据文件采用 `version: 1` 和 `source_class: synthetic_input`，包含来源引用 `source_ref` 和 `entries`。每条记录含 `constraint_id`、`timeMin`、本地参考源 `reference` 和证据明细 `evidence`。证据明细容纳预调、K01 至 K04、操作许可、PCC 分闸、参考源接管和快切许可。记录缺项时按 K15 原条件拦截，重复编号和起点、无法对应的窗口以及在证据中填写源荷出力均在入口拒绝。运行目录留存证据副本和原文件 SHA-256。 [示例证据](../evidence/planned-evidence.json) · 示例方案[^src1]

本用例验证事前调度已经达到 SOC 和 PCC 目标。主动预调算法仍需按其工作包验收。

```powershell
node tools/check_k15_annual.cjs "results/k15_next"
node cli.cjs run "results/wp2_k15_annual_01/profile.json" --planned-evidence "results/wp2_k15_annual_01/evidence.json" --out "results/plan_with_evidence_next"
```

[^src1]: 原 EL-grid 路径 `阶段一/工程/results/wp2_k15_annual_01/profile.json`。
