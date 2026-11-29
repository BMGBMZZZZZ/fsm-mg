# WP6 S9 主方案合成压力复算

> 历史文档，来源为 `阶段一/工程/交付/WP6_S9_主方案合成压力复算.md`。以下命令按原工程目录执行。

**1#+DG 储能优先的 20 个合成子年全部跑完 8,760 h。** 10 个子年发生可中断负荷缺供，20 个子年的必保负荷缺供均为 0。年度物理缺供电量均值 142.33 MWh，P90 为 288.76 MWh，最大 301.10 MWh。状态审计未记录异常。600 个交接断面中，157 个为 I 态柴发在线，每个子池均有至少 6 个，高于每池 3 个的门槛。 批次验收[^src1] · 状态审计[^src2] · 断面库[^src3]

## 试算条件和指标

沿用 A4 的两台 PCS 强迫停运率 1%、平均修复时间 12 h、指数分布和主种子 20261120。每个子年的外部失网从项目时间 1 月 4 日 20:00 至 1 月 5 日 04:00 的 9 个整点独立抽取，均持续 48 h。这个时段覆盖储能仍具备离网接管能力、后续进入连续低照的工况。柴发 A5 单次启动失败概率取 10%，同一抽样种子派生独立的柴发抽样流。下表统计适用于上述合成压力条件，现场年化指标须使用现场失网频度和时长。P90 取最近秩法。 批次计划[^src4] · 抽样清单[^src5]

| 指标 | 均值 | P90 | 最大值 |
| --- | ---: | ---: | ---: |
| 全年物理缺供电量（MWh） | 142.33 | 288.76 | 301.10 |
| 48 h 失网窗物理缺供电量（MWh） | 137.22 | 277.77 | 290.10 |
| 48 h 失网窗缺供时长（h） | 16.05 | 33.19 | 36.37 |
| 48 h 失网窗必保负荷缺供电量（MWh） | 0.00 | 0.00 | 0.00 |

23 次启动发令中记录到 3 次启动失败。S9-001 的失败后解锁间隔为 10 min，解锁约 12.67 h 后再次满足 SOC 下穿发令条件。该子年失网窗缺供 259.26 MWh、29.19 h，全年缺供 270.26 MWh，复网后可中断负荷仍有恢复时延。 S9-001 事件记录[^src6] · 逐年结果[^src1]

## 两条参考转移工况

原始 20 条轨迹中有 18 条走完全年度。S9-010 和 S9-017 在 I 态遭遇构网参考 PCS-A 强迫退出，原轨迹停在缺少有效参考的事件点。复算保留原强迫停运和时间，在对应子年启用合成的 K02、K14 参考转移许可。两次退出前 PCS-A 有功均为 0 MW，柴发均已在线，出力分别为 12.000 MW 和 4.294 MW。复算核实 X01 后同刻执行 F03，柴发成为参考，前后已核区间供电负荷连续。缺少在线候选柴发、事件前有效断面或有功连续性条件时，保留未决状态。柴发参考转移的动态性能及许可需结合现场设备确认。 初始批次[^src7] · S9-010 接管证据[^src8] · S9-017 接管证据[^src9]

## 复算入口

在 `阶段一/工程` 中运行以下命令，使用新结果目录。S9-003 用完整时域反馈闭合和无断点复用的路径另算一遍。它与批次对应轨迹的事件反馈一致，输入、全年结果和已核区间三个 SHA-256 均一致。 验收回执[^src1]

```powershell
node tools/run_s9_dg_stress.cjs --out results/s9_dg_next --jobs 2 --progress
node cli.cjs audit results/s9_dg_next --out results/s9_dg_audit_next
node cli.cjs sections results/s9_dg_next --out results/s9_dg_sections_next --prioritize-diesel-island
node tools/run_s9_dg_stress.cjs --out results/s9_dg_reference_next --pilot S9-003 --full-probe --progress
node tools/check_s9_dg_stress.cjs results/s9_dg_next results/s9_dg_audit_next results/s9_dg_sections_next results/s9_dg_reference_next
```

[^src1]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_stress_final/s9_dg_stress_acceptance.json`。

[^src2]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_audit_final/state_audit.json`。

[^src3]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_sections_final/section_library.json`。

[^src4]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_stress_final/batch_plan.json`。

[^src5]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_stress_final/generated_constraints.json`。

[^src6]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_stress_final/runs/self_consumption/S9-001/event_assembly.json`。

[^src7]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_stress_02/batch_summary.json`。

[^src8]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_stress_final/runs/self_consumption/S9-010/event_assembly.json`。

[^src9]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_stress_final/runs/self_consumption/S9-017/event_assembly.json`。
