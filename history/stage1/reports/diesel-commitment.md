# WP3 柴发启停原则合成验收

> 历史文档，来源为 `阶段一/工程/交付/WP3_柴发启停原则合成验收.md`。以下命令按原工程目录执行。

三个算例分别从同一 1# 年度合成基线编译，经约束日历、原生守卫和合成反馈入口完成 8,760 小时推演。三轮必保缺供均为零，交流核账最大残差均为 1.99×10⁻¹⁴ MW。冻结参考包 34 个文件的哈希均匹配。 全年验收结果[^src1]

| 启停原则 | 合成触发 | 启动和停机时标（分钟） | 柴发电量 / 物理缺供（MWh） |
| --- | --- | --- | ---: |
| 容量不足 `capacity_shortfall` | 购电上限 12 MW，储能停放，实际有功缺口 3.695796 MW | U01 / U04 为 0 / 2.5，U05 / U06 / U07 为 300 / 301 / 304 | 14.875 / 12.334043 |
| 经济 `economic` | 并网许可有效，当前边际成本 1,875 元/MWh，购电价 3,000 元/MWh | U01 / U04 为 0 / 2.5，电价下调后 U05 / U06 / U07 为 120 / 121 / 124 | 23.500 / 0 |
| 预测预启动 `forecast_lead` | 提前量 10 分钟，合成曲线第 60 分钟出现缺口，首次请求在第 50 分钟被 B2 拒绝 | U01 / U04 为 55 / 57.5，U05 / U06 / U07 为 180 / 181 / 184 | 6.125 / 0 |

容量不足算例以 U04 并列后的实际 3 MW 参与供电，减载后两组负荷于第 90、150 分钟分批复载。第 180 分钟的计划停机未通过续供回放验证，机组继续运行。第 300 分钟计划停机通过续供核验，无该机组的核验覆盖至第 361 分钟。 容量反馈与复载轨迹[^src2]

经济算例从 U04 确认时开始替代购电，首次实际出力为 12 MW。购电价下降后，停机回放将出力降至零，确认当前并网方式和已供负荷可持续至第 181 分钟，才落地停机反馈。缺少 `allowGrid` 和成本恰等于购电价的两项对照均无已提交启动、无柴发出力。 经济启停反馈[^src3]

预测算例以已发布的合成负荷与可再生曲线和已编译的限额估算缺口，按当前物理状态规划启动。K16 守卫读取当下许可与反馈。B2 窗内的 U01 被原生守卫拒绝，窗结束后才获许可，并列比缺口提前 2.5 分钟。运行清单与年度结果均记录 `foresight: perfect` 和 `foresight_scope: commitment_planning_only`。缺少正值提前量会在预检拦截。 预测运行清单[^src4] · 预测年度结果[^src5]

柴发原则由 `dispatch.genset_policy` 独立选择。默认 `soc_trigger` 保留原 SOC 下穿行为。一对同样的离网轨迹验证了供电充足时只由 SOC 型请求启动，容量型仍记录相同的实际 SOC。各额外原则共用 U01–U07 原状态机、时标、最小开停机时长与反馈。容量型与预测型的停机使用 G5，经济型增加并网经济停机判据并经无机组续供回放验证。

将三套算例的功率分配策略切换为滚动 LP 后，各完成 480 分钟组合实测，求解器为 HiGHS。三组 U01–U07 均提交，首次实际出力分别与 U04 的第 2.5、2.5、57.5 分钟对齐。 滚动 LP 组合证据[^src1]

## 复算

```powershell
node tools/check_genset_commitment_annual.cjs "results/wp3_commitment_next"
node --test tests/wp3_genset_commitment.test.cjs
```

[^src1]: 原 EL-grid 路径 `阶段一/工程/results/wp3_commitment_acceptance_01.json`。

[^src2]: 原 EL-grid 路径 `阶段一/工程/results/wp3_commitment_cap_02/capacity_shortfall/engine_result.json`。

[^src3]: 原 EL-grid 路径 `阶段一/工程/results/wp3_commitment_eco_01/economic/event_assembly.json`。

[^src4]: 原 EL-grid 路径 `阶段一/工程/results/wp3_commitment_lead_02/forecast_lead/run_manifest.json`。

[^src5]: 原 EL-grid 路径 `阶段一/工程/results/wp3_commitment_lead_02/forecast_lead/annual_summary.json`。
