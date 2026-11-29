# 阶段二断面接口

> 历史文档，来源为 `阶段一/工程/交付/阶段二接口说明.md`。以下命令按原工程目录执行。

阶段二以 `section_library.json` 的 `sections` 数组作为计算清单。用 `section_id` 关联阶段二各项结果，用 `pool_id` 保持不同配置、策略、试验年之间的可比边界。断面的 `trajectory_id`、相对结果目录和 `interval.start_min` 可定位原始 `verified_intervals.json`。`provenance` 保留输入和区间文件哈希、配置号、策略和预测口径。

## 交接断面库

| 工况库 | 断面总数 | 柴发在线孤网 | 输入文件 |
| --- | ---: | ---: | --- |
| 1#+DG 原策略压力批次 | 503 | 66 | JSON[^src1] · CSV[^src2] |
| 1#+DG 储能优先压力批次 | 494 | 27 | JSON[^src3] · CSV[^src4] |
| 1#+DG 储能优先 S9 | 600 | 157 | JSON[^src5] · CSV[^src6] |
| NoDG 压力对照 | 384 | 0 | JSON[^src7] · CSV[^src8] |
| 历史 S9 对照 | 461 | 0 | JSON[^src9] · CSV[^src10] |
| 独立黑启动专项 | 16 | 0 | JSON[^src11] · CSV[^src12] |

批量计算直接读取 JSON。CSV 用于浏览筛选。原策略与储能优先压力库分别保留 26 个年度池，S9 保留 20 个子年池。方案批次以及至少有 3 个物理可区分已核柴发孤网区间的完整年度池，各自保留至少 3 个柴发在线孤网断面。原策略 8 个、储能优先 4 个符合这一条件的场景池全部达标。另有原策略 3 个、储能优先 1 个场景池各只有 1–2 个可区分区间，已全部保留。S9 每个子年池至少 6 个。 [交接索引及校验值](../evidence/final-acceptance.json) · 原策略断面验收[^src13] · 储能优先断面验收[^src14] · S9 断面验收[^src15]

## 断面选择顺序

| 顺序 | 应算工况 | 断面筛选条件 |
| --- | --- | --- |
| 1 | 柴发、PCS 与光伏共同运行的孤网潮流和短路 | `mode=I`、`online_units` 含 `SIM-DG1`，分取高柴发出力、低 SOC、最大净负荷及光伏在线代表点。每个短路算例使用该时刻的实际在线源集合 |
| 2 | PCS 主供的最弱孤网 | `mode=I`、`online_units` 为空、参考源为 PCS，优先选低光照、单 PCS 可用及已切除可中断负荷时的代表点。含设备停运的断面分别开展叠加故障检查 |
| 3 | 并网购电和限发边界 | `mode=G`，分取最大 PCC 进口、最大可发光伏、检修叠加工况。常态并网与临时并列复网按源签名和事件时标分开 |
| 4 | 转换和黑启动 | 用 `F`、`state.units_phase_by_id` 和相关事件定位短时并列、离复网、B/BS 黑启动，交动态与保护专题核验 |

断面只给出运行方式与有功注入。柴发的短路次暂态参数、PCS 故障电流模型和限流策略、并离网保护定值与变压器／馈线阻抗由阶段二补录。选取最小、最大短路工况时，还需对上级电源强度和分段开关状态分别赋值。 [现场资料确认](open-items.md)

## 网侧映射

阶段二提供设备和负荷到母线、馈线和电压等级的映射。每个 `equipment_id` 应与断面 `injections` 或 `state.switches` 的键一致。若一个合成年负荷组分摊到多条馈线，使用多行和 `share`，同一负荷组的分配系数之和为 1。

| 字段 | 示例 | 口径 |
| --- | --- | --- |
| `equipment_id` | `SIM-LD1-A` | 阶段一的稳定组号或设备号 |
| `equipment_type` | `load` | `load`、`pv`、`pcs`、`genset`、`pcc` 或 `switch` |
| `bus_id` | `BUS-A10` | 阶段二电网模型中的母线号 |
| `feeder_id` | `FDR-A01` | 馈线号，母线直接连接时可为空 |
| `bus_section_id` | `A` | 电网模型中的实际母线段标识 |
| `voltage_kv` | `10` | 所接母线额定电压，单位 kV |
| `share` | `1.0` | 分摊系数，单点设备填 1 |
| `source_class` | `pending_field_confirmation` | 标明映射的证据出处 |

读取 `state.switches` 初始化开关实位。PCC 功率为正表示购电，储能功率为正表示放电，负荷字段表示实际已供功率。`q_estimate_Mvar_by_load` 依据负荷功率因数估算。网侧模型需给出负荷无功模型、PCS 与光伏 P/Q 能力、柴发控制方式及元件阻抗。`source_signature` 标记主模式、F 层、参考源类别及在线源集合，可据此选择潮流、短路和故障场景中的有效源模型。

## 偏载与 N-1

原 1# 时序按 A/B 对称合成拆分。偏载试算可为同用途、同减载级的负荷组指定 `allocations`，例如 `{"A":0.7,"B":0.3}` 和 `{"A":0.8,"B":0.2}`。各比例和须为 1，并保持受电组对应的总有功与总无功，分别记录偏载方案与网侧模型版本。若需同时调整光伏分段分布，另提交光伏分配参数和对应设备上限。

`n1_overlay.eligible` 用于筛选已核带电准稳态。再依据 `suggested_contingency_classes` 选主变、母线段或馈线故障。`maintenance_context` 记录断面生效的检修或停运约束。`n1_overlay.n_minus_2_candidate` 表示源侧设备已检修或已经降额列入风险，叠加网侧 N-1 时按 N-2 单独评估。黑启动步骤、无电状态复电路径、切换瞬间和暂态审查使用各自对应的事件证据和阶段二模型。

[^src1]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_legacy_sections_final/section_library.json`。

[^src2]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_legacy_sections_final/section_library.csv`。

[^src3]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_storage_sections_final/section_library.json`。

[^src4]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_storage_sections_final/section_library.csv`。

[^src5]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_sections_final/section_library.json`。

[^src6]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_sections_final/section_library.csv`。

[^src7]: 原 EL-grid 路径 `阶段一/工程/results/wp8_pressure_coverage_02/section_library.json`。

[^src8]: 原 EL-grid 路径 `阶段一/工程/results/wp8_pressure_coverage_02/section_library.csv`。

[^src9]: 原 EL-grid 路径 `阶段一/工程/results/wp6_s9_annual_n20/section_library.json`。

[^src10]: 原 EL-grid 路径 `阶段一/工程/results/wp6_s9_annual_n20/section_library.csv`。

[^src11]: 原 EL-grid 路径 `阶段一/工程/results/phase1_blackstart_acceptance_02/section_library.json`。

[^src12]: 原 EL-grid 路径 `阶段一/工程/results/phase1_blackstart_acceptance_02/section_library.csv`。

[^src13]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_legacy_sections_final/dg_section_acceptance.json`。

[^src14]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_storage_sections_final/dg_section_acceptance.json`。

[^src15]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_stress_final/s9_dg_stress_acceptance.json`。
