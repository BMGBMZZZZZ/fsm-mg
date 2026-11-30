# 单岛状态机修订记录

| 版本 | 日期 | 状态 | 说明 |
| --- | --- | --- | --- |
| v0.2 | 2026-11-30 | 中间成果，最终格式待确认 | 【本次更新】V1.3 模型修订已实施。改写结论和第 3、4、6、7 节，新增第 5 节标准依据（国标、IEC 条款与核实程度）；第 2 节第 5 项按 V1.3 调整 |
| v0.1 | 2026-11-30 | 中间成果 | 首版：引擎 9 项缺陷修复与规则覆盖 |

## 结论【本次更新】

1. **V1.3 已按确认的方案实施。** 计划离网（M02）采用方案 A，要求 SOC_isl；非计划失网（M01）采用方案 B，入孤网时已低于阈值的情形在同一时刻处理；B 态出口按 M10 > M09 > M08 仲裁；黑启动增加入口、校核和总时长时限；K05 的 T_stab 按国标和 IEC 做成项目参数。SCXML、规则表和 AST 三项 SHA-256 已更新，V1.2 原件保留在 `history/ems` 中。
2. **三份原样算例结果仍不变。** 两种执行器下，三份算例的完整输出与 V1.2 逐字节相同；[回执](../history/current/receipt.json)只有 `ruleTableVersion` 由 1.2 改为 1.3。检查点保存后续算的结果与连续运行一致。
3. **测试由 39 项增至 49 项。** 36 条已启用规则全部有实际提交记录。v0.1 的 9 项引擎修复全部保留。
4. **仍有 3 个问题待决：** Q4（K16 门槛写成了固定值）、Q5（黑启动重试策略）、Q6（IG 态参考机组跳闸后的储能接管），见第 4.4 节。
5. **T_stab 的标准依据。** 380 V 接入时，国内文件要求大于 20 s 且由电网给定，IEC 61727 要求 20 s～5 min。10(6)～35 kV 接入时，国内文件以调度许可为准，不规定固定延时，因此建议在 V1.4 为 PCC 合闸增加显式的调度许可字段。直接相关的 GB/T 33589-2026 已实施，但本次没有读到条文，见第 5 节。

## 1 问题定义与方法

- **对象。** 单岛 SCXML 模型（V1.2 修订为 V1.3），以及 `engine/core` 中的回放引擎（迁入时为 2.0.0）。
- **目标。** 找出会导致错误提交、误停算、静默错账或违背规则表文本的分支并修复；对需要改模型语义的问题，经你确认后在 V1.3 中实施。
- **方法。** 先做代码审查，再按两类构造合成探针：每条未覆盖规则各一个正向用例，以及审查中发现的可疑分支。每次修订都对同一输入分别跑修订前（`HEAD` 归档副本）和修订后的引擎，逐字节对比三份原样算例的完整输出。v0.1 新增的 11 项回归测试已确认在修订前引擎上失败、在修订后通过。【本次更新】V1.3 另核对了检查点保存与续算：带公网可用时刻、门闩状态的场景，续算结果与连续运行一致。
- **不在本次范围内。** 多岛与分合岛（F04、X05、X06），潮流、短路和动态校核本身，以及年度宿主（EL-grid 工作台）。

## 2 已修复的缺陷（v0.1，引擎层）

| # | 类别 | 修订前的失效模式（合成复现） | 修订后行为 | 回归测试 |
| --- | --- | --- | --- | --- |
| 1 | 安全 | 上游失电而 PCC 未分闸时（M03 后 PCC 仍在合位），M07 照常提交，B 态带着合位 PCC 记账 3.5 min，直到 M08 才因 `PCC_MODE_MISMATCH` 停算。在物理上，这相当于黑启动电源向失电的公网馈线反送电 | M07 的目标为 B 时及 B 驻留期间，均核对 PCC 实际分闸（含串联隔离开关）。合位则在 M07 提交前以 `PCC_MODE_MISMATCH`（`detail.mode="B"`）停算 | `black start is refused while the PCC is still closed` |
| 2 | 安全／核账 | D 态中黑启动储能发生 X01 故障退出后，先前上报的 `recovery.k11Other=true` 仍然有效，M07 以故障源进入 B | 黑启动储能处于退出掩码期间，已上报或同帧上报的 K11 均失效，记 `BLACKSTART_PERMIT_INVALIDATED`；修复后须重新上报。`ready.M07` 同时要求该储能无掩码 | `a masked black-start storage invalidates K11 …` |
| 3 | 误停算 | 步骤校核晚于保持到期送达（例如保持 3.0 min 到期，校核 3.2 min 回传）。保持到期的计时帧被当作“缺项”，以 `UNKNOWN_STEP_POWERFLOW` 停算 | 尚未收到校核帧时为 `WAIT_CHECK` 等待。只有指向本步且缺项的校核帧才记未知并停算，原有的“缺动态许可即停”行为不变 | `a step check that arrives after the hold expiry …`、`… missing item still stops as unknown` |
| 4 | 误停算 | 下一步处于 WAIT 时收到上一步的重传校核帧，以 `UNKNOWN_ENTRY` 停算 | 指向其他步骤的回传不作本步证据，记 `FEEDBACK_FOR_OTHER_STEP` 后继续等待。保持未到期就送达的校核帧记 `CHECK_BEFORE_HOLD_EXPIRY`，须在到期后重新回传 | `feedback for another step …`、`a step check sent before the hold expires …` |
| 5 | 误判 | 同一帧既确认 M09（步骤或电源失败），又确认 M10（中止黑启动且公网已复电）。V1.2 按文档顺序取 M09 转入 D，母线实际已由公网带电，却被记为失电 | v0.1 在引擎中以 `BLACKSTART_EXIT_CONFLICT` 停算。【本次更新】V1.3 改为 M10 优先；只有项目不允许中止黑启动时，同帧报失败与复电才仍按冲突停算 | `V1.3: same-frame failure and grid restoration commit M10 …` |
| 6 | 误判／核账 | L04 字面要求 L3。项目只配 1～2 级可切负荷，或深级组已因故障或待复电不在供时，可切组用尽后宿主确认的物理缺额被忽略，岛仍按 I 继续核账。合成例中缺供量因此少计 0.208 MWh | 以“无剩余在供可切组”判定，任意级数都可经 L04 转 M05。尚有可切组时仍记 `L04_SOURCE_STATE_MISMATCH`。V1.3 规则表已把 L04 的 `from` 改为 L0～L3 | `L04 is accepted when the project has fewer than three shed stages` |
| 7 | 一致性 | 同一帧内 U10 跳闸与 U09 人工复归：复归后处理，新闭锁被清除。这违反 P1“同刻修复不能覆盖新故障”，与 X04／X01 的处理次序也不一致 | U09 排在 X04 之后、X01／U08／U10 之前。同帧复归被拒（`UNIT_WRONG_PHASE`），新故障保留；同帧先 X04 解除掩码再 U09 复归仍然可行 | `a reset in the same frame as a new trip …` |
| 8 | 接口 | 三种未决情形的 `stop.code` 为 `SCENARIO_UNRESOLVED` 或 `INVALID_LEDGER_INPUT`，真实原因只出现在文本里：失网后接管结论未知；储备边沿处柴发接管未知；孤网参考源失效且无接管或失电事实（例如 IG 中参考机组跳闸） | `stop.code` 分别为 `GRID_LOSS_TRANSFER_UNRESOLVED`、`GENSET_TRANSFER_UNRESOLVED`、`REFERENCE_SOURCE_LOST`，`detail` 列出缺项 | `unknown transfer outcomes stop with their own codes` |
| 9 | 诊断 | (a) 规则表要求 M07 不满足时“保持 D，记录原因”，引擎没有记录；(b) 未设自动减载许可时，SOC_shed 下穿边沿被静默消耗。下穿时刻由能量积分得出，宿主无法预先在该时刻放置 L01 | (a) 宿主已上报 K11 而 M07 未提交时，按原因变化记 `BLACKSTART_WAITING`，原因为 `GRID_RESTORE_PRIORITY`、`K16_WINDOW_PENDING` 或 `BLACKSTART_RESERVE_INSUFFICIENT`；(b) 记 `SOC_SHED_EDGE_UNACTED` | `after M11 the black start waits for the K16 PV window …`、`M11 shuts down …` |

## 3 规则覆盖【本次更新】

| 统计范围 | 修订前 | v0.1 | v0.2（V1.3） |
| --- | ---: | ---: | ---: |
| 自动测试 | 13 | 39 | 49 |
| 三份原样算例实际提交的已启用规则 | 18／36 | 18／36 | 18／36（回执仅版本号变化） |
| 三份算例加合成用例实际提交的已启用规则 | — | 36／36 | 36／36 |

三份原样算例未触发的 18 条规则，在 [tests/rules.test.cjs](../tests/rules.test.cjs) 中的对应用例如下。V1.3 新增的 10 项测试另列在第 4.1 节。

| 规则 | 合成用例（`scenarios.*`） |
| --- | --- |
| M02 | `plannedIslanding`。另有负向变体：PCC 未分闸时停算 |
| M05 | `physicalBlackout`、`exhaustedSheddingBlackout` |
| M06 | `deadBusGridRestore` |
| M09 | `blackstartFailureAndRetry`，失败后须重新上报 K11 才能再次 M07 |
| M10 | `abortBlackstartToGrid` |
| M11 | `controlledShutdown`、`restoreWindowBlackstart`、`automaticSocShed` |
| F02、F03、F05、F06 | `lastGensetNormalStop`、`gensetTakeoverAndBack`、`gridParallelGenset` |
| U08、U09、U10 | `gensetTripAndRestart` |
| X02 | `automaticTransfer` |
| L01～L04 | `exhaustedSheddingBlackout`（容量减载）、`automaticSocShed`（SOC 减载）、`deadBusGridRestore`、`restoreTimerReset` |

## 4 V1.3 模型修订【本次更新】

### 4.1 决定与实施

| 项 | 你的决定 | 模型改动（SCXML／规则表） | 引擎改动 | 新停算码或留痕 | 测试（`V1.3: …`） |
| --- | --- | --- | --- | --- | --- |
| Q1-M01 | 方案 B：允许进入 I，已低于阈值且须放电即视为一次下穿 | `fsm.soc` 增加瞬时样本 `instant=true`：已武装门闩在阈值处或以下且须放电即产生边沿。M01、M02 入孤网时重新武装两门闩；M08 后仍解除武装 | 每个孤网区间积分前，检查已武装阈值与 SOC 最低储能的放电需求；满足时在同一时刻以新帧号发送瞬时样本，再判一次 M11／F03／L01。入孤网时 SOC 已在 SOC_start 处或以下，同刻申请启机 | M11 的 `eventId` 为 `soc-instant@<分钟>` | `islanding with SOC already below SOC_bs …`、`a loaded genset takes over at entry …`、`entering between SOC_bs and SOC_shed …`、`every islanding from G re-arms …`、`the SCXML treats an armed instant sample …` |
| Q1-M02 | 方案 A：K15 要求 SOC_isl 高于 SOC_bs 加桥接能量 | K15 定义与 M02 的 on_fail 写入 SOC_isl 要求 | 新参数 `soc.isl`。计划离网完成帧核对参考组最小 SOC | `PLAN_ISLAND_SOC_INSUFFICIENT`、`PLAN_ISLAND_SOC_UNKNOWN`、`SOC_ISL_REQUIRED` | `planned islanding requires SOC_isl above SOC_bs` |
| Q2 | M10 优先于 M09 | B 态转换次序改为 M10、M09、M08，规则表增加 `runtime.b_exit_order` | 冲突停算只保留在项目不允许中止黑启动的情形 | `BLACKSTART_EXIT_CONFLICT`（范围缩小） | `same-frame failure and grid restoration commit M10 …`、`M10 also outranks a validated last step …` |
| Q3 | 加入 WAIT／CHECK 超时与总时长上限 | M09 触发条件含入口、动作和总时长超时；`runtime.bs_failure` 写明校核超时按未决处理 | 步骤可选 `entry_timeout_s` 与 `check_timeout_s`，黑启动可选 `maxDurationMin` | `ENTRY_TIMEOUT`、`BLACKSTART_TIMEOUT`（M09）、`UNKNOWN_CHECK_TIMEOUT`（停算） | `black-start entry, check and total timeouts` |
| Q7 | 执行国标与 IEC | K05 定义写明 T_stab 的起算与核对；规则表增加 `runtime.grid_stable` | 新参数 `gridStableMin` 与事实 `facts.gridAvailable`。本帧由本侧合上 PCC 并转 G（M04、M06、M10）时核对 | `GRID_STABLE_TIME_NOT_MET`、`GRID_STABLE_TIME_UNKNOWN` | `closing the PCC requires the grid side …`、`a checkpoint keeps the grid availability time …` |

模型文件的 SHA-256：`TR4_V1_3.scxml` 为 `ad81921e…d189d`，`transition_rules.json` 为 `24ada3f2…b3f0c`，`TR4_V1_3.scxml.json` 为 `eb4464c7…e68ac`。完整值见[完整性清单](../engine/core/model_integrity.cjs)。

### 4.2 新增参数（输入、输出、假设、适用范围、验算案例）

| 参数 | 单位与取值 | 输入到 | 输出 | 不配置时 |
| --- | --- | --- | --- | --- |
| `config.soc.isl` | SOC 比例，(minMWh/baseMWh, maxMWh/baseMWh]，启用 SOC_bs 时须 > `soc.bs` | M02 完成帧的 K15 核对 | 不满足时停算并给出 `soc`、`socIsl` | 启用 SOC_bs 的项目做计划离网时以 `SOC_ISL_REQUIRED` 停算；未启用 SOC_bs 时保持 V1.2 行为 |
| `config.gridStableMin` | 分钟，≥0，仅并离网且可识别 PCC 的项目；取值见第 5.3 节（380 V 在 (20 s, 300 s] 内取值，10(6)～35 kV 以调度许可为准） | M04、M06、M10 中本侧在本帧合上 PCC 的转换 | 不满足时停算，给出 `availableSinceMin`、`earliestMin` | 不核对 T_stab（V1.2 行为） |
| `facts.gridAvailable` | 布尔 | 没有 PCC 退出记录的失网（例如以 X03 分闸）之后，标记公网侧恢复可用的时刻 | 作为 T_stab 起算时刻 | 只能以 X04 解除 PCC 全部退出原因的时刻起算 |
| `config.blackstart.maxDurationMin` | 分钟，>0 | 自 M07 起计的黑启动总时长 | 到期未完成末步即 `BLACKSTART_TIMEOUT` → M09；到期时刻同帧完成末步仍有效 | 无总时长上限 |
| `steps[].entry_timeout_s` | 秒，>0 | 自本步进入 WAIT 起计 | 到期仍无入口前提即 `ENTRY_TIMEOUT` → M09 | WAIT 无时限 |
| `steps[].check_timeout_s` | 秒，≥0 | 自保持到期起计 | 到期仍无校核帧即 `UNKNOWN_CHECK_TIMEOUT` 停算；取 0 等同 V1.2 的“校核须在保持到期时刻同时送达” | CHECK 无时限，持续等待 |

**假设。** 沿用引擎现有口径：SOC 为能量与 `baseMWh` 之比，参考组 SOC 取 `soc.ids` 中可用储能的最小值，区间内功率恒定。T_stab 的起算以 PCC 退出原因全部解除为准，因此宿主须用 X01／X04 或 `facts.gridAvailable` 表达公网侧的不可用与恢复。

**取值公式。**

- SOC_isl ≥ SOC_bs + P_isl·T_bridge／(60·η_dis·E_base) + δ_SOC。其中 P_isl 为计划孤网后由储能承担的净有功（MW），T_bridge 为不依赖储能预留就能持续供电之前的桥接时长（分钟，例如柴发启动、暖机、并机和转带的时间之和），η_dis 为放电效率，E_base 为 SOC 能量基准（MWh），δ_SOC 为 SOC 测量与估算裕度。
- T_bs,max ≤ 60·E_budget／P̄_BS（分钟）。其中 E_budget 为 `blackstart.budgetMWh`，P̄_BS 为黑启动期间黑启动储能的平均交流放电与直流辅电之和（MW），按步骤表中的计划负荷估算。

**验算案例**（数值为合成示例，不代表工程取值）

| 参数 | 输入 | 计算 | 结果 | 对应测试 |
| --- | --- | --- | --- | --- |
| SOC_isl | SOC_bs 0.20；P_isl 1.1 MW；T_bridge 5 min；η_dis 1.0；E_base 2 MWh；δ_SOC 0.02 | 0.20 + 1.1×5／(60×1.0×2) + 0.02 = 0.20 + 0.0458 + 0.02 | 0.2658，取 0.27 | 测试用 `soc.isl` 0.5：SOC 0.8 时 M02 提交，SOC 0.4 时以 `PLAN_ISLAND_SOC_INSUFFICIENT` 停算 |
| T_bs,max | 黑启动示例：E_budget 0.1 MWh；第 2 步起辅电负荷 0.2 MW | 60×0.1／0.2 | ≤ 30 min；示例实际 B 驻留 3.5 min | 取 3 min 时第 5.0 分钟转 M09；取 3.5 min 时末步恰在第 5.5 分钟完成 |
| T_stab | 黑启动示例：第 11 分钟同帧解除 PCC 退出并合闸；`gridStableMin` 取 5 | 可用起点 11，最早合闸 16 | 以 `GRID_STABLE_TIME_NOT_MET` 停算 | 把退出解除提前到第 6 分钟后，第 11 分钟 M04 提交 |

### 4.3 实施中的工程判断（请复核）

- **入孤网阈值规则的适用范围。** 方案 B 的“已低于阈值即视为下穿”同样用于 SOC_shed（入孤网即走 L01 的 SOC 分支）和 SOC_start（入孤网即按 K13 申请启机）。三者共用同一套门闩机制，只对 SOC_bs 生效会出现“已低于减载阈值却不减载、直接耗到预留”的不一致。
- **重新武装的时机。** 每次由 G 进入 I 都重新武装门闩，包括上一次孤网中已消耗边沿、回到 G 后 SOC 尚未回升到复位点的情形。G 时段不观测 SOC 轨迹，新的孤网运行应重新评估阈值。
- **T_stab 只核对本侧合闸。** 公网经已合的 PCC 直接给死母线复电（上游重合闸）时，微电网侧没有合闸决策，不核对 T_stab。
- **SOC_isl 与 T_stab 不满足时停算。** 两者都是计划操作的许可条件；输入却报告操作已完成，属于方案与许可矛盾，因此停算，而不是记违规后继续。如果需要复盘实际运行记录（操作已经发生、只需标注违规），可以另加“记录违规并继续”的模式。
- **`gridStableMin` 不设默认值。** 设默认值会使三份原样算例失去原有结果（第 11 分钟和第 20.5 分钟的复网都早于常见的 T_stab）。工程取值见第 5 节，由项目配置。
- **瞬时样本沿用触发帧的 `facts.f03Ready`。** 二者同属一个时刻，物理状态相同。

### 4.4 仍待决

| 问题 | 现状 | 建议 |
| --- | --- | --- |
| Q4 K16 的门槛 | 规则表要求光伏可用功率连续 T_pv_stable 不低于“必保负荷 + 最小充电功率”，引擎使用固定的 `blackstart.requiredPvMW` | 按当前必保负荷需求加配置的 `minChargeMW` 动态计算；至少在装载配置时校验 `requiredPvMW` 不小于必保负荷峰值 |
| Q5 黑启动重试 | M09 后只要求重新上报 `k11Other`，没有最小间隔和次数限制 | 增加 `blackstart.retry = {minIntervalMin, maxAttempts}`，在 `ready.M07` 中执行，并在 `BLACKSTART_WAITING` 中增加 `RETRY_INTERVAL_PENDING`、`RETRY_LIMIT_REACHED` |
| Q6 IG 态参考机组跳闸 | 没有“储能由跟网切到构网接管”的路径，现以 `REFERENCE_SOURCE_LOST` 停算 | 首期继续不调度，在规则表 U10 的 on_fail 中写明；PCS 能否从跟网切到构网属于设备能力，需要动态校核证据，适合与 F04 一起放到扩展阶段 |

## 5 标准依据（国标、IEC）【本次更新】

核实程度分四级：**原文已读**（读到条文原文或全文转载），**转引原文**（第三方文件逐字引用条文），**二手**（只有搜索摘录或转述），**未核实**。多数国标站点有访问限制，凡标为二手的，都应以正式文本为准。

### 5.1 公网恢复后的再并网

| 体系 | 文件（版本，状态） | 条款 | 要求 | 数值 | 核实程度 |
| --- | --- | --- | --- | --- | --- |
| 国网企标 | 《分布式电源接入电网技术规定》2014 修订版（据前言推断为 Q/GDW 1480-2015） | 6.4 | 电网电压和频率恢复到正常运行范围之前不允许并网。380 V 并网的延时值应大于 20 s，由电网调度机构给定；10(6)～35 kV 恢复并网应经电网调度机构允许 | 380 V：>20 s；10(6)～35 kV：须调度许可 | 原文已读（全文转载） |
| 国标 | GB/T 43526-2023（用户侧储能接入配电网，2024-07-01 实施） | 第 9 章，条号未核实 | 10(6) kV 接入恢复并网应经调度允许；380 V 接入应延时并网，延时设定值大于 20 s | 同上 | 二手 |
| 国标 | GB/T 44114-2024（储能接入低压配电网运行控制） | 未核实 | 电网恢复后延时并网，延时设定值大于 20 s | >20 s | 二手 |
| 国标 | GB/T 29319-2024（光伏发电系统接入配电网，代替 2012 版） | 未核实 | 10(6) kV 并网的光伏系统收到调度并网指令后恢复并网 | 须调度指令 | 二手 |
| 国标 | GB/T 44112-2024（电化学储能电站运行控制） | 5.11 | 紧急或故障退出后不得自行并网，应在调度安排下恢复 | 须调度安排 | 二手 |
| 国标 | GB/T 33593-2017《分布式电源并网技术要求》（现行；GB/T 33593-2026 于 2027-02-01 实施并全部代替） | 第 6 章 | 据起草单位的论文，脱网后重新并网需要设置延时或经调度许可 | 延时值未核实 | 二手 |
| 国标 | GB/T 34930-2017《微电网接入配电网运行控制规范》 | 第 7 章并/离网转换控制 | 未读到条文 | — | 未核实 |
| 国标 | GB/T 33589-2026《微电网接入电力系统技术规定》（2026-11-01 实施，代替 2017 版） | — | 未读到条文 | — | 未核实 |
| IEC | IEC 61727:2004 Ed.2.0（光伏系统与电网接口特性） | 5.4 | 电网电压和频率恢复后，20 s 至 5 min 内不得向电网送电（shall not energize the utility line for 20 s to 5 min after the utility service voltage and frequency have recovered） | 20 s～5 min | 转引原文（试验报告与论文两源一致，IEC 原件未读） |
| IEC | IEC TS 62786-1:2023（代替 2024-10-08 撤销的 IEC TS 62786:2017） | 4.10 | 重新接入的观察时间未读到 | — | 未核实 |
| IEC | IEC TS 62898-2:2018＋AMD1:2023（微电网运行导则） | 4.2.4 模式转换；8.3 同期重合 | 只读到条款标题 | — | 未核实 |

**两套体系的差异。** 国内文件按电压等级区分。380 V 为固定延时，大于 20 s，具体值由电网给定；10(6)～35 kV 不规定固定延时，以调度许可或调度指令为准。IEC 61727 面向光伏低压接口，只给出 20 s～5 min 的延时区间，不涉及调度许可。

### 5.2 防孤岛与向失电线路送电

| 体系 | 文件 | 条款 | 要求 | 核实程度 |
| --- | --- | --- | --- | --- |
| 国网企标 | 同 5.1（Q/GDW 1480-2015，推断） | 10.4.1、10.4.2 | 防孤岛保护动作时间不大于 2 s，与配电网侧线路重合闸和安全自动装置的动作时间配合。380 V 接入容量超过配变容量 25% 时，须装反孤岛装置并与低压总开关闭锁 | 原文已读（全文转载） |
| 国标 | GB/T 33593-2017 | 9.5 | 防孤岛保护动作时间不大于 2 s | 二手 |
| 国标 | GB/T 29319-2024 | 未核实 | 防孤岛保护动作时间不大于 2 s，与电网侧线路和安全自动装置保护配合；10 kV 并网须配独立防孤岛装置 | 二手 |
| 国标 | GB/T 43526-2023 | 第 10 章 | 检测到非计划孤岛后 2 s 内断开，与备自投、线路重合闸配合 | 二手 |
| IEC | IEC 61727:2004 | 5.3 | 失去电网后 2 s 内停止向电网送电 | 转引原文 |
| IEC | IEC 61727:2004 | 5.1 | 不得向已失电的配电线路送电（cease to energize the utility system from a de-energized distribution line） | 转引原文 |
| IEC | IEC TS 62786-1:2023 | 3.1.14 | 接口保护在非计划孤岛或电压、频率越限时断开接口开关并闭锁合闸 | 原文已读（术语定义） |

### 5.3 对本模型的含义（工程推断，不是标准原文）

- **`gridStableMin`（T_stab）的取值。** PCC 为 380 V 时，国标要求大于 20 s，IEC 61727 要求 20 s～5 min，两者共同满足的区间为 (20 s, 300 s]；以供电公司给定值为准，未给定时可取 300 s 作为保守值。PCC 为 10(6)～35 kV 时（矿区微电网多属此类），国内文件以调度许可为准，T_stab 只是本地必要条件。当前模型只能通过宿主上报的复电事实，以及 X03 的 `resyncPermits.operation` 间接表达调度许可；建议在 V1.4 中为 M04、M06、M10 的 PCC 合闸增加显式的调度许可字段。
- **防孤岛 2 s。** 这是保护整定与配合问题，低于分钟级回放的时间分辨率，应在保护专业的整定计算中核对：PCC 防孤岛跳闸须快于上级线路重合闸。状态机负责的是与之对应的稳态条件：I 与 B 都要求 PCC 实际分闸（v0.1 第 1 项及原有的 I 态核对）。
- **黑启动不得向失电线路送电。** IEC 61727 第 5.1 条与 IEC TS 62786-1 的接口保护定义，支持 v0.1 第 1 项“B 态须 PCC 分闸”的做法。没有查到直接作此规定的已核实国标条文。

### 5.4 版本提醒

- **GB/T 33589-2026《微电网接入电力系统技术规定》** 已于 2026-11-01 实施，是本项目最直接相关的现行国标，但本次没有读到条文。T_stab、并离网转换和调度许可的要求应以它为准，建议取得正式文本后核对。
- **即将实施的国标。** GB/T 33593-2026 与 GB/T 33592-2026 于 2027-02-01 实施；GB/T 47850-2026《微电网黑启动技术规范》于 2027-08-01 实施，与 M07～M10 和 Q3 的时限直接相关。
- **矿区储能的适用标准。** 调研认为 GB/T 43526-2023（用户侧）比 GB/T 36547-2024 更贴近矿区储能，因为后者针对接入公用电网的储能电站。这一适用性判断需结合项目的产权分界和接入方式确认。

## 6 未修复的观察项

- **浮点时刻。** SOC 下穿等解析边界不会对齐到整分钟。合成例中出现 7.9999999999999964 min 的转换时刻和约 3.6×10⁻¹⁵ min 的退化区间，缺供量随之出现 4.7×10⁻¹⁷ MWh 的数值残差，宿主若以 `physicalENSMWh === 0` 判定无缺供会误报。可选做法有两种：在能量账本容差内，把解析边界吸附到相邻的整步、事件或终点时刻；或者只在输出中增加舍入后的展示字段。第一种做法可能改变既有算例的区间划分，需先确认。
- **放宽后的储备耗尽没有定义出口。** `reserveRelease=approved` 后，SOC 降到 minMWh 时只能以 `ENERGY_BOUNDARY` 停算，没有对应的状态转换。V1.3 中入孤网即低于 SOC_bs 且已获放宽时，同样按放宽后的下限继续放电。
- **宿主许可没有时效。** `recovery.k11Other`、`gridRestorePriority` 等事实上报后会一直有效，直到被新值覆盖。v0.1 只处理了黑启动源掩码这一种失效情形。建议给这类许可增加 `validUntilMin`。

## 7 复验【本次更新】

```sh
python tools/build_model.py --check
node --test
node tools/verify_acceptance.cjs
python -X utf8 history/stage1/verify_evidence.py
node history/ems/verify.cjs
```

本次运行结果：V1.3 的 AST 与 SCXML 逐字节一致；49 项测试全部通过；回执与重算一致（仅版本号由 1.2 变为 1.3）；23 份历史凭证与两轮黑启动哈希一致；EMS 历史执行器重建的 6 份输出哈希一致。

## 8 改动文件【本次更新】

| 文件 | 改动 |
| --- | --- |
| `engine/model/TR4_V1_3.scxml`（由 `TR4_V1_2.scxml` 改名修订）、`TR4_V1_3.scxml.json` | V1.3：瞬时样本、入孤网重新武装、B 出口次序；AST 重新生成 |
| `engine/model/transition_rules.json` | 版本 1.3；K05、K11、K15，M01、M02、M07、M09、M10、M11、L01、L04，`runtime`、`soc_policy`、P1 及修订记录 |
| `engine/model/scxml_model.cjs`、`tools/build_model.py`、`engine/core/model_integrity.cjs` | 模型文件名与三项 SHA-256 |
| `engine/core/state_machine.cjs` | v0.1 第 1、2、5、7、8、9 项；V1.3 的瞬时样本、入孤网启机、SOC_isl、T_stab、黑启动时限参数和检查点字段 |
| `engine/core/blackstart.cjs` | v0.1 第 3、4 项；V1.3 的入口、校核和总时长时限 |
| `engine/core/layers.cjs` | v0.1 第 6 项 |
| `tests/rules.test.cjs` | 15 个合成算例、36 项测试（v0.1 新增 26 项，V1.3 新增 10 项） |
| `docs/model.md`、`docs/provenance.md`、`README.md`、`history/README.md`、`history/current/README.md`、`history/current/receipt.json`、`history/index.json` | 同步版本、行为说明、来源声明、测试数量与回执版本号 |
