# 阶段一总验收报告

> 历史文档，来源为 `阶段一/工程/交付/阶段一_总验收报告.md`。以下命令按原工程目录执行。

**阶段一校审整改已完成，合成试算通过验收并形成阶段二交接库。** 采用 1#+DG 主方案和 NoDG 对照方案。工程结果基于合成年度和单岛有功模型。 [最终验收清单](../evidence/final-acceptance.json) · [待现场确认清单](open-items.md)

## 工程结论

1. **合成基线可发光伏约 296.27 GWh，弃光 181.78 GWh，占 61.36%。** 年需求约 171.45 GWh，PCC 外送上限为零。源荷错峰及储能调度受限共同造成高弃光，容量配比和外送条件需按现场数据复核。 [1# 合成年度电量](baseline.md) · [待现场确认清单](open-items.md)
2. **NoDG 的 S1 在失网 14.09 h 后首次欠供必保负荷，停算净缺口为 8.98 MW。** 20 h 失网窗内，续算得到考核缺供 133.69 MWh，其中必保 49.77 MWh，缺供时长 5.91 h。两个 48 h 的 S4 筛选标签在该基线下命中同一时窗，约 17.02 h 后出现 9.53 MW 净缺口。 S1 严格模式停算记录[^src1] · S1 续算[^src2] · NoDG 压力批次[^src3]
3. **1#+DG 两种策略均覆盖 S1 的 20 h 失网，S4 净负荷峰时窗的接管结果有明显差异。** 原策略在该 S4 窗内持续孤网供电 48 h，储能优先在跳闸时即时增发不足，必保缺供 422.95 MWh。12 MW 柴发相对 10.60 MW 的必保负荷、交流辅电及站级网损峰值约有 1.40 MW 名义余量。设备离线或不能完成接管时，这部分余量无法调用。 [需求峰值与柴发容量](method.md) · [缺供对照](#缺供续算口径)
4. **主电价下，滚动 LP 完美预测的合成成本为 984.17 万元，较原策略低 2,500.71 万元（71.76%）。** 自消纳为 1,031.88 万元，带噪预测 LP 为 1,048.34 万元。削峰将原策略小时购电峰值从 24.66 MW 降到 20.96 MW。以上结论采用每台 PCS 60% 的同初末 SOC、合成电价和无容量／需量费口径。 策略对比报告 V2[^src4]
5. **阶段二先算柴发在线孤网和 PCS 主供的最弱孤网，再算并网进口峰值与检修叠加。** 独立黑启动及短时复网并列交由保护、暂态专题校核。 [断面筛选与网侧接口](stage2-interface.md)

本轮全量回归 238 项通过。后续改动分别通过 ENS 32 项、场景与断面 13 项、自适应复网 10 项、S9 参考源接管与相关场景及断面 15 项、晚季 S4 前缀 2 项专项验证。34 项冻结文件全部匹配，24 小时参考输出六份逐字节一致。S0、S1、S6 的九份输入、原样结果及核账区间文件与历史严格模式一致，S6 另行复跑通过。 [回归与哈希验收回单](../evidence/final-regression.json)

## 历史软件验收记录

阶段一 V2.1 本机合成范围验收覆盖容量不足、经济、预测预启动三种柴发启停策略、离线求解器、配置台高级日历和连续进度。该轮集成回归 234 项全部通过，34 项冻结文件哈希全部匹配。 [V2.1 验收清单](../evidence/v2-1-acceptance.json) · V2.1 回归[^src5] · [前轮总验收记录](../evidence/pre-v2-1-acceptance.json)

| 验收项 | 已核证据 |
| --- | --- |
| 冻结参考与基线 | 34 项冻结校验通过，六份 24 小时输出逐字节相同。S0 重跑核满 8,760 小时，原样结果哈希与基线一致。 参考回放[^src6] · S0 对账[^src7] |
| 压力与场景审计 | 历史 NoDG 对照批次有 26 条年度轨迹和 3 个独立复核窗。23 条核满全年，3 条按 `LOCAL_SUPPLY_INFEASIBLE` 保留前缀。3 个 S7 独立窗口完成 60/15 分钟主步核验。 联合验收[^src8] |
| 强迫退运 | 历史 S9 对照的 20 个子年均在并网状态下核满全年，286 个 PCS 全停窗均无该设备出力，已核物理缺供为零。该批主要核对 PCS 停运掩码。 [S9 对照状态审计](../evidence/s9-sections.json) |
| 黑启动断面 | 1# 独立合成全年池生成 16 个断面，其中 4 个 B/BS 断面对应 6 个正时长区间，共 3.5 分钟。缺动态许可停算和末步失败回 D 均实测。两次年度结果逐字节一致。 [黑启动验收](blackstart.md) |
| 压力断面补足 | 23 个完整年度池各有 15–24 个断面，原本不足的 16 个池均已补齐。384 个断面逐个复算。在同一批 4,600 个留出区间上，逐层边际范围越界从 466 个降至零。 [补足验收](section-coverage.md) |
| 主动削峰 | 启机与主动减载各核满 8,760 小时，必保缺供均为零。启机分支通过 B2 禁运拦截，实际并机反馈后输出 3 MW，物理缺供为零。减载分支通过 F1/F2/F3 守卫，四次 65 分钟中断均按期复载，物理和考核缺供均为 39.131621 MWh。 主动削峰验收[^src9] |
| 三种额外柴发启停策略 | 容量不足型按 3.695796 MW 实际缺口请求启机，验证两批负荷复载和停机核验。经济型在并网许可有效且购电价高于柴发边际成本时启机，电价回落后通过续供核验并停机。预测型显式标记完美预测，B2 禁运结束后获准启机，并列早于预测缺口 2.5 分钟。三种各核满 8,760 小时，必保缺供均为零。容量不足型基于实际缺口产生 12.334043 MWh 物理缺供，另两种物理缺供为零。三种各与滚动 LP 组合实测 480 分钟，首次柴发出力均与 U04 对齐。 [柴发启停验收](diesel-commitment.md) · 既有 S6 回归[^src10] |
| 滚动 LP 约束组合 | 29 类按执行环节全部验收，其中 19 类同轨叠加全年。随包 HiGHS 复跑的 2,192 个窗口均最优，G2 两组物理结果哈希一致。另验 K15 正反例、A4/A6/A7 生成预检、A5 启动失败、B1–B5 联跑及燃料耗尽。物理不可行案保留原停算原因。 LP 约束组合验收[^src11] · 随包 HiGHS 联合复跑[^src12] |
| 求解器离线分发 | HiGHS WebAssembly 随工程提供锁定归档、解包文件、许可和指纹，作为滚动 LP 默认后端。空缓存、注册表不可用条件下重装成功。在求解器 Python 路径不可用的隔离副本中完成 8,760 小时、2,190 个最优窗口。同输入的 SciPy 参考与其十项年度能量、成本和 `plan_vs_actual` 哈希一致。缺包小模型回退、超规模拒绝和指纹异常拦截均通过。 离线分发与对账[^src13] |
| 本地配置台 | 浏览器实测方案保存、72 小时检修、入队和取消。年度轨迹核满 8,760 小时，打开矩阵和断面并回溯至原时标，对比覆盖 8,760 个共同已核小时。 配置台验收与截图[^src14] |
| 日历高级批量操作 | 浏览器实测拖选创建、边沿调整、同类窗口批量移动、右键跨设备复制、按月和按年重复、五条约束 CSV 导出后重导。A7 超台数同时标红两条约束并列出规则 ID。同一设备行内的重叠窗口可分别右键。按住 Shift 拖移复验中，两条已选窗口均后移 60 分钟，第三条同类未选窗口保持原位。 日历实测记录[^src15] · 重叠与冲突截图[^src16] · Shift 复验记录[^src17] |
| 推演连续进度 | 浏览器在 S6 中观察反馈闭合及随后的正式核账，已核分钟从 25,260 增至 238,800，终态为 525,600 分钟及「全年完成」。原样结果和已核区间的 SHA-256 均与回归基准一致。SSE 的 S0、S6 实测分别收到 57、72 个正式核账进度，全部与原始物理区间末点一致。 进度验收[^src18] · 运行中截图[^src19] · 终态截图[^src20] |

## Shift 批量拖移浏览器复验

在独立 Chrome 157 会话中，使用 2026 年 2 月 6 日的三条 A1 合成检修窗口。「批量拖移同类窗口」复选框全程关闭，勾选前两条约束后，按住左 Shift 将 `IMPORT-1` 向右拖动一格。浏览器记录的鼠标按下、移动和释放事件均带有 Shift，日历显示「已同批移动 2 个窗口」。同一拖动在未按 Shift 的对照中未改变任何窗口。 事件与时标记录[^src17]

| 窗口 | 设备 | 选择状态 | 拖移前 | 拖移后 | 变化 |
| --- | --- | --- | --- | --- | ---: |
| `IMPORT-1` | SIM-PCS-A | 已选 | 02:00–05:00 | 03:00–06:00 | +60 分钟 |
| `IMPORT-2` | SIM-PCS-B | 已选 | 07:00–09:00 | 08:00–10:00 | +60 分钟 |
| `IMPORT-3` | SIM-PCS-A | 未选 | 11:00–13:00 | 11:00–13:00 | 0 分钟 |

!拖移前，两条已选窗口有描边，批量复选框关闭[^src21]

!拖移后，日历显示已同批移动 2 个窗口[^src22]

## 断面交接

两套 1#+DG 的 S0–S8 批次各核完 26 条完整年度轨迹和 3 条 S7 复核窗口。S0v 保留独立的储能优先策略和池标识。S3 将负荷提高 20% 后，原策略全年无缺供，储能优先全年可中断负荷缺供 291.85 MWh，必保缺供为零。 原策略年度与复核窗[^src23] · 储能优先年度与复核窗[^src24]

两批状态审计保留一处数值累计提示。储能优先 S3 的 PCS-A 年度直流余额原报残差为 1.96×10⁻⁹ MWh，独立对 9,802 个已核区间高精度复算后为 4.78×10⁻¹⁰ MWh，低于原 10⁻⁹ MWh 阈值。区间端点连续，最大单区间残差为 2.51×10⁻¹¹ MWh。原审计记录和阈值保留，未发现状态或物理违规。 原策略状态审计[^src25] · 储能优先状态审计[^src26] · S3 高精度复核[^src27]

1#+DG 主方案合计交接 **1,597 个断面，其中 250 个为柴发在线孤网断面**。原策略、储能优先和 S9 分别交接 503、494、600 个断面，并分别包含 66、27、157 个柴发在线孤网断面。每个方案批次及具有足够可区分源区间的场景池均通过门槛。原有 NoDG 压力和 S9 库供对照，独立黑启动库供动态专题。每条断面保留运行配置、原始区间及其哈希。 [阶段二断面库及筛选要求](stage2-interface.md)

主压力试验中，合成并列只用于复网时已在线的柴发，最大并列出力 3 MW。从同期复网到柴发分闸，原策略轨迹为 31–36.87 min，储能优先轨迹为 31 min，均有卸载和分闸反馈。现场并列授权、允许时长和保护配合纳入阶段二动态及保护核验。 原策略并列记录[^src28] · 储能优先并列记录[^src29]

## S9 复合压力试验口径

1#+DG 储能优先固定抽样 20 个合成年。沿用两台 PCS 的 FOR 和修复时间设定，每个子年额外施加一次 48 h 外网跳闸，起点从 1 月 4 日 20:00 至 1 月 5 日 04:00 的整点抽取。A5 按每次发令的 10% 合成失败概率抽样，闭锁后最早 10 min 解锁，实际重启仍受启动判据约束。抽样时域、失网时长和启动失败概率均为压力试验输入。 S9 批跑入口[^src30]

当强迫停运命中当前孤网参考 PCS 时，通过已核故障边界和柴发在线状态生成合成参考源接管反馈，并用原状态机核验 PCS 退出和 F03 接管。同期复网和短时并列也逐段复核。该试验的样本均值对应规定的复合压力工况，现场可靠性评估需要真实事件频度和动作记录。 S9 审计入口[^src31] · [待现场确认清单](open-items.md)

**20 个子年均核满 8,760 h，状态审计零异常。** 实际发令 23 次，其中 3 次启动失败。两个子年在孤网中遇到参考 PCS 退出，均核实了同刻柴发 F03 接管。有 10 个子年出现物理缺供，全年物理缺供均值、P90、最大值分别为 142.33、288.76、301.10 MWh，20 个子年必保缺供均为零。48 h 窗内物理缺供均值为 137.22 MWh，平均缺供时长 16.05 h。S9-003 以两种反馈探针范围复跑到年末，输入、原样结果及已核区间哈希逐项一致。 [S9 专项报告](s9-stress.md) · S9 验收回单[^src32] · 状态审计[^src33]

## NoDG 严格模式的供给边界

首轮 26 条 NoDG 年度压力轨迹中，有 23 条完成全年，已核物理缺供为零。其余 3 条在仍供两组必保负荷时，因有功供给缺口停止核账。表内持续时长从该轨迹的 PCC 失电开始计算，缺口为停算时刻包含交流辅电和站级网损的有功残差。停算后缺供电量由续算批次另行统计。 NoDG 批次摘要[^src3] · 联合验收[^src8]

| 场景 | 计划失网时长 h | 失网后供给闭合时长 h | 停算时欠供 MW | 当时仍供负荷组 |
| --- | ---: | ---: | ---: | --- |
| S1 持续低光照 | 20 | 14.09 | 8.98 | LD1-A、LD1-B |
| S4 净负荷峰时窗 | 48 | 17.02 | 9.53 | LD1-A、LD1-B |
| S4 低光照时窗 | 48 | 17.02 | 9.53 | LD1-A、LD1-B |

两个 S4 筛选标签在该 NoDG 基线下命中同一 48 小时窗，统计保留两条轨迹，工程上对应同一失网起点和缺口。S1 停算点为 1 月 5 日 14:05（UTC+08:00）。 S1 停算记录[^src1]

## 缺供续算口径

默认严格模式在有功缺口无法闭合时保留已核前缀。`run.ens_slack_mode=true` 按已核运行状态中的负荷等级，先计可中断负荷欠供，再计必保负荷欠供。组内按需求比例分配剩余出力。考核缺供包含实际减载和松弛缺供，扣除批准排除量。负荷全部欠供时单列固定网损预算调减和未获供电的交流辅机。续算用于容量与缺供诊断，其断面排除在阶段二交付之外。 缺供配置与复跑[^src34] · 断面排除核验[^src35]

失网窗考核缺供、缺供时长和从失网起点至首次必保欠供的时长取自 `outage_ens_reliability`。全年值取自 `ens_reliability`，包含复网后发生的欠供。关键负荷供电持续到观察窗口结束时，按“至少达到该时长”记录。

三种方案的 S1 与 S4 合计 51 条结果已逐区间核账。其中 31 条直接使用缺供续算，另 20 条根据已核满全年的严格模式轨迹复算缺供指标。全部 S4 窗中，1#+DG 原策略 16 个窗口均无缺供，储能优先 12 个窗口有必保缺供。NoDG 有两个标签出现必保缺供，对应低照与净负荷峰命中的同一个 48 h 窗口。 51 条结果 JSON[^src36] · 51 条结果 CSV[^src37] · 三方案同窗对照[^src38]

| 场景 | 方案 | 失网窗考核缺供 MWh | 其中必保缺供 MWh | 失网窗缺供 h | 必保连续供电 h |
| --- | --- | ---: | ---: | ---: | ---: |
| S1 低照失网 20 h | NoDG | 133.69 | 49.77 | 5.91 | 14.09 |
| S1 低照失网 20 h | 1#+DG 原策略 | 0 | 0 | 0 | ≥20 |
| S1 低照失网 20 h | 1#+DG 储能优先 | 0 | 0 | 0 | ≥20 |
| S4 净负荷峰失网 48 h | NoDG | 118.78 | 55.04 | 8.48 | 17.02 |
| S4 净负荷峰失网 48 h | 1#+DG 原策略 | 0 | 0 | 0 | ≥48 |
| S4 净负荷峰失网 48 h | 1#+DG 储能优先 | 970.69 | 422.95 | 48.00 | 0 |

NoDG 的 S1 全年考核缺供 322.68 MWh，含复网后的可中断负荷复载过程。原策略 S1 全年缺供为零。储能优先 S1 在复网后仍受低照、低 SOC 和 26 MW 购电上限叠加影响，全年可中断负荷缺供 181.84 MWh，累计 14 h。NoDG 的 S4 净负荷峰失网窗另有 0.58 MWh 交流辅机未获供电，和客户缺供分账。 NoDG S1 续算[^src39] · NoDG S4 续算[^src40] · S1 原策略续算[^src41] · S1 储能优先续算[^src42]

同一 S4 净负荷峰时窗从 1 月 7 日 07:00 持续至 1 月 9 日 07:00（UTC+08:00）。两种主方案跳闸时均需补入 28.78 MW。原策略两台储能共余 399.40 MWh，可立即增加 104.12 MW，成功接管并由柴发接续，48 h 后经 M04 同期复网。储能优先共余 99.54 MWh，可立即增加 4.12 MW。柴发离线，失电态保持 48 h，外网恢复后经 M06 死母线复电。该结果表明，配置柴发后仍需核查跳闸时的即时功率与储能预留。 原策略 S4 续算[^src43] · 原策略接管证据[^src44] · 储能优先 S4 续算[^src45] · 储能优先跳闸与复电证据[^src46]

## 复跑与适用范围

离线工程运行环境为 Node.js 加 Python 标准库，优化求解由随包 HiGHS 执行。预测预启动使用合成曲线，前瞻限于启机规划，许可和反馈仍取当前时刻。阶段一交付适用于单岛有功、能量核账、状态审计与断面生成。站内潮流、短路、N-1 与动态专题沿用阶段二接口。 第三方依赖记录[^src47] · 复跑入口[^src34] · [阶段二接口](stage2-interface.md)

[^src1]: 原 EL-grid 路径 `阶段一/工程/results/wp6_pressure_annual_01/runs/legacy_grid_first/S1/status.json`。

[^src2]: 原 EL-grid 路径 `阶段一/工程/results/review_ens_nodg_02/runs/legacy_grid_first/S1/annual_summary.json`。

[^src3]: 原 EL-grid 路径 `阶段一/工程/results/wp6_pressure_annual_01/batch_summary.json`。

[^src4]: 原 EL-grid 路径 `阶段一/工程/交付/策略对比报告_v2.md`。

[^src5]: 原 EL-grid 路径 `阶段一/工程/results/phase1_v21_regression_01.log`。

[^src6]: 原 EL-grid 路径 `阶段一/工程/results/wp9_reproduce_reference_02/reproduction_manifest.json`。

[^src7]: 原 EL-grid 路径 `阶段一/工程/results/wp0_s0_verification_02/baseline_comparison.json`。

[^src8]: 原 EL-grid 路径 `阶段一/工程/results/wp6_s7_anchored_01/combined_pressure_acceptance.json`。

[^src9]: 原 EL-grid 路径 `阶段一/工程/交付/WP3_主动削峰合成验收.md`。

[^src10]: 原 EL-grid 路径 `阶段一/工程/results/wp3_legacy_s6_post_commitment_01/regression_verification.json`。

[^src11]: 原 EL-grid 路径 `阶段一/工程/交付/WP4_滚动LP约束组合验收.md`。

[^src12]: 原 EL-grid 路径 `阶段一/工程/results/wp4_lp_combination_bundled_01/combination_acceptance.json`。

[^src13]: 原 EL-grid 路径 `阶段一/工程/交付/WP4_求解器离线分发验收.md`。

[^src14]: 原 EL-grid 路径 `阶段一/工程/交付/WP5_本地配置台验收.md`。

[^src15]: 原 EL-grid 路径 `阶段一/工程/results/wp5_browser_v21_01/browser_acceptance.json`。

[^src16]: 原 EL-grid 路径 `阶段一/工程/results/wp5_browser_v21_01/calendar_overlap.jpg`。

[^src17]: 原 EL-grid 路径 `阶段一/工程/results/wp5_browser_shift_01/shift_drag_acceptance.json`。

[^src18]: 原 EL-grid 路径 `阶段一/工程/交付/WP5_连续进度验收.md`。

[^src19]: 原 EL-grid 路径 `阶段一/工程/results/wp5_browser_v21_01/progress_verification_later.jpg`。

[^src20]: 原 EL-grid 路径 `阶段一/工程/results/wp5_browser_v21_01/progress_complete.jpg`。

[^src21]: 原 EL-grid 路径 `阶段一/工程/results/wp5_browser_shift_01/before.jpg`。

[^src22]: 原 EL-grid 路径 `阶段一/工程/results/wp5_browser_shift_01/after.jpg`。

[^src23]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_legacy_pressure_finish/batch_acceptance.json`。

[^src24]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_storage_pressure_finish/batch_acceptance.json`。

[^src25]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_legacy_audit_final/state_audit.json`。

[^src26]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_storage_audit_final/state_audit.json`。

[^src27]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_storage_pressure_finish/s3_dc_residual_recheck.json`。

[^src28]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_legacy_sections_final/dg_section_acceptance.json`。

[^src29]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_storage_sections_final/dg_section_acceptance.json`。

[^src30]: 原 EL-grid 路径 `阶段一/工程/tools/run_s9_dg_stress.cjs`。

[^src31]: 原 EL-grid 路径 `阶段一/工程/tools/check_s9_dg_stress.cjs`。

[^src32]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_stress_final/s9_dg_stress_acceptance.json`。

[^src33]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_s9_dg_audit_final/state_audit.json`。

[^src34]: 原 EL-grid 路径 `阶段一/工程/交付/复跑说明.md`。

[^src35]: 原 EL-grid 路径 `阶段一/工程/results/review_ens_section_exclusion_01/section_library.json`。

[^src36]: 原 EL-grid 路径 `阶段一/工程/results/review_ens_reliability_01/ens_case_comparison.json`。

[^src37]: 原 EL-grid 路径 `阶段一/工程/results/review_ens_reliability_01/ens_case_comparison.csv`。

[^src38]: 原 EL-grid 路径 `阶段一/工程/results/review_ens_matched_case_01/ens_case_comparison.json`。

[^src39]: 原 EL-grid 路径 `阶段一/工程/results/review_ens_nodg_03/runs/legacy_grid_first/S1/annual_summary.json`。

[^src40]: 原 EL-grid 路径 `阶段一/工程/results/review_ens_nodg_03/runs/legacy_grid_first/S4-net_load_peak-1-48h/annual_summary.json`。

[^src41]: 原 EL-grid 路径 `阶段一/工程/results/review_ens_dg_original_01/runs/legacy_grid_first/S1/annual_summary.json`。

[^src42]: 原 EL-grid 路径 `阶段一/工程/results/review_ens_dg_storage_01/runs/self_consumption/S1/annual_summary.json`。

[^src43]: 原 EL-grid 路径 `阶段一/工程/results/review_ens_dg_original_s4_48h_02/runs/legacy_grid_first/S4-net_load_peak-1-48h/annual_summary.json`。

[^src44]: 原 EL-grid 路径 `阶段一/工程/results/phase1_review_dg_legacy_pressure_final/runs/legacy_grid_first/S4-net_load_peak-1-48h/event_assembly.json`。

[^src45]: 原 EL-grid 路径 `阶段一/工程/results/review_ens_dg_storage_s4_48h_02/runs/self_consumption/S4-net_load_peak-1-48h/annual_summary.json`。

[^src46]: 原 EL-grid 路径 `阶段一/工程/results/review_ens_dg_storage_s4_48h_02/runs/self_consumption/S4-net_load_peak-1-48h/event_assembly.json`。

[^src47]: 原 EL-grid 路径 `阶段一/工程/THIRD_PARTY.md`。
