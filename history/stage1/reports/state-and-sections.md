# WP7 与 WP8 合成验收

> 历史文档，来源为 `阶段一/工程/交付/WP7与WP8_状态审计与断面验收.md`。以下命令按原工程目录执行。

本轮用 1# 合成年度轨迹验证了状态审计与断面抽取。捕获明细时，已核的事件驱动区间写入 `verified_intervals.json`，运行清单记录独立的 SHA-256。1# 基线、K15 和 A2/G6 对照的 `engine_result.json` 与此前回放逐字节一致。冻结参考包 34 项哈希全部通过。

## 状态审计

`state_reachability.csv` 按池、场景、轨迹与调度策略列出 63 个条目，覆盖 39 条转换规则、主模式、F 层、机组相位与 L 级。`state_dwell.csv` 记录各状态的驻留、进入次数和最长时长。同刻已提交且随后立即切换的状态可以在可达性矩阵出现，驻留时长为零。

`state_audit.json` 从输入与结果哈希一致的已核区间复算交流残差和逐台储能直流残差，记录物理、批准排除、考核和必保缺供，并检查物理缺供应等于批准排除与考核缺供之和。SOC 下穿使用有效在线储能最小 SOC、净放电事实与阈值回差复核。审计列出同刻提交顺序及 P0–P6 对照，对无法从业务日志辨别的 P1/P2 子阶段只记录参考关系。S0c 另核承接初值和年内首末漂移，S7 从基准和复核窗口分别统计减载、复载次数。

合成验收覆盖 6 条轨迹。21 个同刻事件组可回溯到原始事件与已核区间。S9-001 的 13 个设备全停窗全部覆盖，13 个窗口内目标储能的交流出力均为零。C1 对照于第 30 分钟以 `STORAGE_SCHEDULED_ENERGY_OUTSIDE_RANGE` 停算，保留已核前缀用于审计。较早的柴发启动失败轨迹提供规则日志及年度核账，驻留区间未随当时结果保存。 状态审计[^src1]

压力轨迹另抽核 S0c 初值承接、S3 与两个 S4 的 48 小时失网窗口。S0c-01 两台 PCS 的承接初值误差与年内漂移均为 0 MWh。S4 最低 SOC 选点的 48 小时轨迹识别到两次阈值下穿、两次回差重新武装，以及 11 个持续低位样本。S4 净负荷峰值选点的 48 小时轨迹在第 10080.931662 分钟以 `LOCAL_SUPPLY_INFEASIBLE` 停算。 压力轨迹抽核[^src2]

## 极限断面

`section_library.json` 和 `section_library.csv` 共 56 个断面，分属 4 个池。覆盖有正时长已核区间的 G、I、D 与 G0、IE、NONE。按断面的轨迹和时间从原始已核区间复查，每个断面的时刻、PCC、光伏、分台储能和分组负荷功率均能复算。停算和缺少已核区间的数据列在 `excluded_trajectories`。S7 的 15 分钟窗口独立作同比审计。

断面以每一正时长的准稳态区间为基础，带独立小时平均参考。SOC 极值取区间两端较极端的值，选择依据中记录端点位置。按 G7 选择指标、分层字段、聚类方法与阈值，同时保留池、主模式、F 层和检修设备这四个分层维度，便于下游识别运行边界。代表断面用时长加权 K-Medoids。大层最多取 256 个有时间权重的训练点，选完代表点后再对层内所有区间赋权。同层近似合并保留原选择触发点及时刻。

保留完整候选断面清单，选入库时优先保留各层和聚类代表，再按离网、失电、检修、SOC 和净负荷等标签排序。未达 15 个的池保留全部有效候选。独立抽查每池至多 200 个未入库区间，合成样本的边际范围外比例为 0%–6%。抽查结果作为阶段二网侧复核和阶段三增补依据。 断面库[^src3] · [合成验收结果](../evidence/state-audit-sections.json)

## 批量结果

压力批次覆盖 26 条年度轨迹与 3 个 S7 复核窗口。共审计 1,827 个可达性条目和 37 个同刻事件组，从 23 条完成的年度轨迹抽取 295 个断面并逐一核对其时间与分设备注入。三个年度用例以 `LOCAL_SUPPLY_INFEASIBLE` 停算。原批次两个 S7 窗口以 `TRANSFER_PROFILE_MISMATCH` 停算。S7 复核窗口与未完成年度轨迹均保留审计证据。 [压力批次验收](../evidence/pressure-sections.json) · 压力批次断面库[^src4]

S7 后续复核在合成失网时点锚定分源光伏功率，同时保留原小时资源电量。三个窗口均完成，小时与 15 分钟主步均无已提交的减载或复载动作。 S7 后续审计[^src5]

S9 的 20 条年度轨迹分别建池，均完成 8,760 小时。286 个全停窗口全部核到窗末，目标设备交流出力检查均通过。共抽取 461 个断面，每池 21–26 个，逐一核对原始区间的时间与分设备注入。 [S9 批次验收](../evidence/s9-sections.json) · S9 批次断面库[^src6]

追加压力场景断面后，23 个完整年度池均达到每池 15–24 个，共 384 个。增补前后同组抽查的 4,600 个区间中，越界数从 466 减至 0。 [增补方法与验收](section-coverage.md)

## 复算命令

从 `阶段一/工程` 运行。各次输出使用新目录。

```powershell
node cli.cjs run "复现基线" --capture-intervals --out "results/wp78_baseline_next"
node cli.cjs audit "results/wp78_baseline_next" --out "results/wp7_audit_next"
node cli.cjs sections "results/wp78_baseline_next" --out "results/wp8_sections_next"
node --test tests/wp7_wp8_audit_sections.test.cjs
```

两个分析命令均接受多个轨迹目录或含 `batch_summary.json` 的批次目录，`--pool` 可限定单池。`section_candidates.json` 保留极值标签、去重所依据的来源时间与入库状态。断面时刻以工程本地时间表示，功率单位为 MW。 [阶段二接口说明](stage2-interface.md)

[^src1]: 原 EL-grid 路径 `阶段一/工程/results/wp78_synthetic_02/state_audit.json`。

[^src2]: 原 EL-grid 路径 `阶段一/工程/results/wp7_pressure_probe_01/state_audit.json`。

[^src3]: 原 EL-grid 路径 `阶段一/工程/results/wp78_synthetic_02/section_library.json`。

[^src4]: 原 EL-grid 路径 `阶段一/工程/results/wp6_pressure_annual_01/section_library.json`。

[^src5]: 原 EL-grid 路径 `阶段一/工程/results/wp6_s7_anchored_01/state_audit.json`。

[^src6]: 原 EL-grid 路径 `阶段一/工程/results/wp6_s9_annual_n20/section_library.json`。
