# 单岛状态机修订记录

| 版本 | 日期 | 状态 | 说明 |
| --- | --- | --- | --- |
| v0.4 | 2026-11-30 | 中间成果，最终格式待确认 | 【本次更新】V1.5 已实施：并网态黑启动预留、并网点交换功率限值、K16 门槛与黑启动重试按典型值落地；联络线充电明确不支持，IG 态储能接管预留。改写结论和第 3、4.4、4.6、7、8 节，新增第 4.7 节，第 5 节更新模型对应列 |
| v0.3 | 2026-11-30 | 中间成果 | V1.4 调度逐次许可；第 5 节按 GB/T 33589-2026、GB/T 47850-2026 原文改写；修正 380 V 的 T_stab 建议值 |
| v0.2 | 2026-11-30 | 中间成果 | V1.3 模型修订：入孤网阈值、SOC_isl、B 出口次序、黑启动时限、T_stab |
| v0.1 | 2026-11-30 | 中间成果 | 首版：引擎 9 项缺陷修复与规则覆盖 |

## 结论【本次更新】

1. **V1.5 按你的决定实施。** 并网态同样保留黑启动预留：储能到 SOC_bs 后停止计划放电，由公网平衡。配置黑启动的项目必须设置 `soc.bs`，原样算例 `blackstart.json` 已补 `soc.bs = 0.2`。并网点交换功率按“最大上网功率 = 20% × 新能源装机容量、最大下网功率 = 20% × 负荷容量”核对，两个比例均可调整。不支持黑启动后向联络线充电。
2. **K16 门槛与黑启动重试按典型值落地。** K16 未给定值时按“必保负荷 + 最小充电功率”计算，最小充电功率默认按黑启动能量预算 4 h 充回；重试默认最小间隔 10 min、同一次停电最多 3 次。这些典型值属工程假设，没有标准依据，每次运行实际采用的默认值都列在 `result.parameterDefaults` 中，便于日后替换为项目参数。IG 态参考机组跳闸后由储能接管，列为预留扩展。
3. **原样算例的变化。** 失网桥接和 24 小时两份算例的输出仍与 V1.2 逐字节相同。黑启动算例因补 `soc.bs`，有三个区间的放电下限由 0.1 MWh 变为 0.2 MWh，并列出两项重试典型值；转换时刻、区间数、供电量和缺供量不变，回执只有版本号改为 1.5。
4. **测试由 52 项增至 57 项。** 新增 5 项在 V1.4 引擎上全部失败；新状态（黑启动尝试次数、失败时刻、交换功率越限时段）随检查点保存，续算结果与连续运行一致。

## 1 问题定义与方法

- **对象。** 单岛 SCXML 模型（由 V1.2 修订至 V1.5），以及 `engine/core` 中的回放引擎（迁入时为 2.0.0）。
- **目标。** 找出会导致错误提交、误停算、静默错账或违背规则表文本的分支并修复；对需要改模型语义的问题，经你确认后在新版本中实施；对照适用标准补齐依据。
- **方法。** 先做代码审查，再按两类构造合成探针：每条未覆盖规则各一个正向用例，以及审查中发现的可疑分支。每次修订都对同一输入分别跑修订前（`HEAD` 归档副本）和修订后的引擎，逐字节对比三份原样算例的完整输出。v0.1 新增的 11 项回归测试已确认在修订前引擎上失败。V1.3 另核对了检查点续算。V1.4 新增的 3 项测试在 V1.3 引擎上失败；已用的调度许可随检查点保存。【本次更新】V1.5 新增的 5 项测试在 V1.4 引擎上失败，其余 39 项在两版引擎上均通过。
- **不在本次范围内。** 多岛与分合岛（F04、X05、X06），潮流、短路和动态校核本身，以及年度宿主（EL-grid 工作台）。

## 2 已修复的缺陷（v0.1，引擎层）

| # | 类别 | 修订前的失效模式（合成复现） | 修订后行为 | 回归测试 |
| --- | --- | --- | --- | --- |
| 1 | 安全 | 上游失电而 PCC 未分闸时（M03 后 PCC 仍在合位），M07 照常提交，B 态带着合位 PCC 记账 3.5 min，直到 M08 才因 `PCC_MODE_MISMATCH` 停算。在物理上，这相当于黑启动电源向失电的公网馈线反送电 | M07 的目标为 B 时及 B 驻留期间，均核对 PCC 实际分闸（含串联隔离开关）。合位则在 M07 提交前以 `PCC_MODE_MISMATCH`（`detail.mode="B"`）停算。依据见 GB/T 47850-2026 第 7.1 条 b) | `black start is refused while the PCC is still closed` |
| 2 | 安全／核账 | D 态中黑启动储能发生 X01 故障退出后，先前上报的 `recovery.k11Other=true` 仍然有效，M07 以故障源进入 B | 黑启动储能处于退出掩码期间，已上报或同帧上报的 K11 均失效，记 `BLACKSTART_PERMIT_INVALIDATED`；修复后须重新上报。`ready.M07` 同时要求该储能无掩码 | `a masked black-start storage invalidates K11 …` |
| 3 | 误停算 | 步骤校核晚于保持到期送达（例如保持 3.0 min 到期，校核 3.2 min 回传）。保持到期的计时帧被当作“缺项”，以 `UNKNOWN_STEP_POWERFLOW` 停算 | 尚未收到校核帧时为 `WAIT_CHECK` 等待。只有指向本步且缺项的校核帧才记未知并停算，原有的“缺动态许可即停”行为不变 | `a step check that arrives after the hold expiry …`、`… missing item still stops as unknown` |
| 4 | 误停算 | 下一步处于 WAIT 时收到上一步的重传校核帧，以 `UNKNOWN_ENTRY` 停算 | 指向其他步骤的回传不作本步证据，记 `FEEDBACK_FOR_OTHER_STEP` 后继续等待。保持未到期就送达的校核帧记 `CHECK_BEFORE_HOLD_EXPIRY`，须在到期后重新回传 | `feedback for another step …`、`a step check sent before the hold expires …` |
| 5 | 误判 | 同一帧既确认 M09（步骤或电源失败），又确认 M10（中止黑启动且公网已复电）。V1.2 按文档顺序取 M09 转入 D，母线实际已由公网带电，却被记为失电 | v0.1 在引擎中以 `BLACKSTART_EXIT_CONFLICT` 停算。V1.3 改为 M10 优先；只有项目不允许中止黑启动时，同帧报失败与复电才仍按冲突停算 | `V1.3: same-frame failure and grid restoration commit M10 …` |
| 6 | 误判／核账 | L04 字面要求 L3。项目只配 1～2 级可切负荷，或深级组已因故障或待复电不在供时，可切组用尽后宿主确认的物理缺额被忽略，岛仍按 I 继续核账。合成例中缺供量因此少计 0.208 MWh | 以“无剩余在供可切组”判定，任意级数都可经 L04 转 M05。尚有可切组时仍记 `L04_SOURCE_STATE_MISMATCH`。V1.3 规则表已把 L04 的 `from` 改为 L0～L3 | `L04 is accepted when the project has fewer than three shed stages` |
| 7 | 一致性 | 同一帧内 U10 跳闸与 U09 人工复归：复归后处理，新闭锁被清除。这违反 P1“同刻修复不能覆盖新故障”，与 X04／X01 的处理次序也不一致 | U09 排在 X04 之后、X01／U08／U10 之前。同帧复归被拒（`UNIT_WRONG_PHASE`），新故障保留；同帧先 X04 解除掩码再 U09 复归仍然可行 | `a reset in the same frame as a new trip …` |
| 8 | 接口 | 三种未决情形的 `stop.code` 为 `SCENARIO_UNRESOLVED` 或 `INVALID_LEDGER_INPUT`，真实原因只出现在文本里：失网后接管结论未知；储备边沿处柴发接管未知；孤网参考源失效且无接管或失电事实（例如 IG 中参考机组跳闸） | `stop.code` 分别为 `GRID_LOSS_TRANSFER_UNRESOLVED`、`GENSET_TRANSFER_UNRESOLVED`、`REFERENCE_SOURCE_LOST`，`detail` 列出缺项 | `unknown transfer outcomes stop with their own codes` |
| 9 | 诊断 | (a) 规则表要求 M07 不满足时“保持 D，记录原因”，引擎没有记录；(b) 未设自动减载许可时，SOC_shed 下穿边沿被静默消耗。下穿时刻由能量积分得出，宿主无法预先在该时刻放置 L01 | (a) 宿主已上报 K11 而 M07 未提交时，按原因变化记 `BLACKSTART_WAITING`，原因为 `GRID_RESTORE_PRIORITY`、`K16_WINDOW_PENDING` 或 `BLACKSTART_RESERVE_INSUFFICIENT`；(b) 记 `SOC_SHED_EDGE_UNACTED` | `after M11 the black start waits for the K16 PV window …`、`M11 shuts down …` |

## 3 规则覆盖【本次更新】

| 统计范围 | 修订前 | v0.1 | v0.2（V1.3） | v0.3（V1.4） | v0.4（V1.5） |
| --- | ---: | ---: | ---: | ---: | ---: |
| 自动测试 | 13 | 39 | 49 | 52 | 57 |
| 三份原样算例实际提交的已启用规则 | 18／36 | 18／36 | 18／36 | 18／36 | 18／36（回执仅版本号变化） |
| 三份算例加合成用例实际提交的已启用规则 | — | 36／36 | 36／36 | 36／36 | 36／36 |

三份原样算例未触发的 18 条规则，在 [tests/rules.test.cjs](../tests/rules.test.cjs) 中的对应用例如下。V1.3、V1.4、V1.5 新增的测试分别列在第 4.1、4.5、4.7 节。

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

## 4 模型修订

### 4.1 V1.3 的决定与实施

| 项 | 你的决定 | 模型改动（SCXML／规则表） | 引擎改动 | 新停算码或留痕 | 测试（`V1.3: …`） |
| --- | --- | --- | --- | --- | --- |
| Q1-M01 | 方案 B：允许进入 I，已低于阈值且须放电即视为一次下穿 | `fsm.soc` 增加瞬时样本 `instant=true`：已武装门闩在阈值处或以下且须放电即产生边沿。M01、M02 入孤网时重新武装两门闩；M08 后仍解除武装 | 每个孤网区间积分前，检查已武装阈值与 SOC 最低储能的放电需求；满足时在同一时刻以新帧号发送瞬时样本，再判一次 M11／F03／L01。入孤网时 SOC 已在 SOC_start 处或以下，同刻申请启机 | M11 的 `eventId` 为 `soc-instant@<分钟>` | `islanding with SOC already below SOC_bs …`、`a loaded genset takes over at entry …`、`entering between SOC_bs and SOC_shed …`、`every islanding from G re-arms …`、`the SCXML treats an armed instant sample …` |
| Q1-M02 | 方案 A：K15 要求 SOC_isl 高于 SOC_bs 加桥接能量 | K15 定义与 M02 的 on_fail 写入 SOC_isl 要求 | 新参数 `soc.isl`。计划离网完成帧核对参考组最小 SOC | `PLAN_ISLAND_SOC_INSUFFICIENT`、`PLAN_ISLAND_SOC_UNKNOWN`、`SOC_ISL_REQUIRED` | `planned islanding requires SOC_isl above SOC_bs` |
| Q2 | M10 优先于 M09 | B 态转换次序改为 M10、M09、M08，规则表增加 `runtime.b_exit_order` | 冲突停算只保留在项目不允许中止黑启动的情形 | `BLACKSTART_EXIT_CONFLICT`（范围缩小） | `same-frame failure and grid restoration commit M10 …`、`M10 also outranks a validated last step …` |
| Q3 | 加入 WAIT／CHECK 超时与总时长上限 | M09 触发条件含入口、动作和总时长超时；`runtime.bs_failure` 写明校核超时按未决处理 | 步骤可选 `entry_timeout_s` 与 `check_timeout_s`，黑启动可选 `maxDurationMin` | `ENTRY_TIMEOUT`、`BLACKSTART_TIMEOUT`（M09）、`UNKNOWN_CHECK_TIMEOUT`（停算） | `black-start entry, check and total timeouts` |
| Q7 | 执行国标与 IEC | K05 定义写明 T_stab 的起算与核对；规则表增加 `runtime.grid_stable` | 新参数 `gridStableMin` 与事实 `facts.gridAvailable`。本帧由本侧合上 PCC 并转 G（M04、M06、M10）时核对 | `GRID_STABLE_TIME_NOT_MET`、`GRID_STABLE_TIME_UNKNOWN` | `closing the PCC requires the grid side …`、`a checkpoint keeps the grid availability time …` |

### 4.2 V1.3 新增参数（输入、输出、假设、适用范围、验算案例）

| 参数 | 单位与取值 | 输入到 | 输出 | 不配置时 |
| --- | --- | --- | --- | --- |
| `config.soc.isl` | SOC 比例，(minMWh/baseMWh, maxMWh/baseMWh]，启用 SOC_bs 时须 > `soc.bs` | M02 完成帧的 K15 核对 | 不满足时停算并给出 `soc`、`socIsl` | 启用 SOC_bs 的项目做计划离网时以 `SOC_ISL_REQUIRED` 停算；未启用 SOC_bs 时保持 V1.2 行为 |
| `config.gridStableMin` | 分钟，≥0，仅并离网且可识别 PCC 的项目。380 V 接入取 1～5 min；10(6)～35 kV 接入以调度许可为准，本参数只作本地必要条件，可不配置（第 5.4 节） | M04、M06、M10 中本侧在本帧合上 PCC 的转换 | 不满足时停算，给出 `availableSinceMin`、`earliestMin` | 不核对 T_stab（V1.2 行为） |
| `facts.gridAvailable` | 布尔 | 没有 PCC 退出记录的失网（例如以 X03 分闸）之后，标记公网侧恢复可用的时刻 | 作为 T_stab 起算时刻 | 只能以 X04 解除 PCC 全部退出原因的时刻起算 |
| `config.blackstart.maxDurationMin` | 分钟，>0 | 自 M07 起计的黑启动总时长 | 到期未完成末步即 `BLACKSTART_TIMEOUT` → M09；到期时刻同帧完成末步仍有效 | 无总时长上限 |
| `steps[].entry_timeout_s` | 秒，>0 | 自本步进入 WAIT 起计 | 到期仍无入口前提即 `ENTRY_TIMEOUT` → M09 | WAIT 无时限 |
| `steps[].check_timeout_s` | 秒，≥0 | 自保持到期起计 | 到期仍无校核帧即 `UNKNOWN_CHECK_TIMEOUT` 停算；取 0 等同 V1.2 的“校核须在保持到期时刻同时送达” | CHECK 无时限，持续等待 |

**假设。** 沿用引擎现有口径：SOC 为能量与 `baseMWh` 之比，参考组 SOC 取 `soc.ids` 中可用储能的最小值，区间内功率恒定。T_stab 的起算以 PCC 退出原因全部解除为准，因此宿主须用 X01／X04 或 `facts.gridAvailable` 表达公网侧的不可用与恢复。

**取值公式。**

- SOC_isl ≥ SOC_bs + P_isl·T_bridge／(60·η_dis·E_base) + δ_SOC。其中 P_isl 为计划孤网后由储能承担的净有功（MW），T_bridge 为不依赖储能预留就能持续供电之前的桥接时长（分钟，例如柴发启动、暖机、并机和转带的时间之和），η_dis 为放电效率，E_base 为 SOC 能量基准（MWh），δ_SOC 为 SOC 测量与估算裕度。
- T_bs,max ≤ 60·E_budget／P̄_BS（分钟）。其中 E_budget 为 `blackstart.budgetMWh`，P̄_BS 为黑启动期间黑启动储能的平均交流放电与直流辅电之和（MW），按步骤表中的计划负荷估算。GB/T 47850-2026 第 5 条 b) 要求黑启动电源容量满足分布式电源启动时长需求，与此式一致。

**验算案例**（数值为合成示例，不代表工程取值）

| 参数 | 输入 | 计算 | 结果 | 对应测试 |
| --- | --- | --- | --- | --- |
| SOC_isl | SOC_bs 0.20；P_isl 1.1 MW；T_bridge 5 min；η_dis 1.0；E_base 2 MWh；δ_SOC 0.02 | 0.20 + 1.1×5／(60×1.0×2) + 0.02 = 0.20 + 0.0458 + 0.02 | 0.2658，取 0.27 | 测试用 `soc.isl` 0.5：SOC 0.8 时 M02 提交，SOC 0.4 时以 `PLAN_ISLAND_SOC_INSUFFICIENT` 停算 |
| T_bs,max | 黑启动示例：E_budget 0.1 MWh；第 2 步起辅电负荷 0.2 MW | 60×0.1／0.2 | ≤ 30 min；示例实际 B 驻留 3.5 min | 取 3 min 时第 5.0 分钟转 M09；取 3.5 min 时末步恰在第 5.5 分钟完成 |
| T_stab | 黑启动示例：第 11 分钟同帧解除 PCC 退出并合闸；`gridStableMin` 取 5 | 可用起点 11，最早合闸 16 | 以 `GRID_STABLE_TIME_NOT_MET` 停算 | 把退出解除提前到第 6 分钟后，第 11 分钟 M04 提交 |

### 4.3 V1.3 实施中的工程判断（已获认可）

- **入孤网阈值规则的适用范围。** 方案 B 的“已低于阈值即视为下穿”同样用于 SOC_shed（入孤网即走 L01 的 SOC 分支）和 SOC_start（入孤网即按 K13 申请启机）。
- **重新武装的时机。** 每次由 G 进入 I 都重新武装门闩，包括上一次孤网中已消耗边沿、回到 G 后 SOC 尚未回升到复位点的情形。
- **T_stab 只核对本侧合闸。** 公网经已合的 PCC 直接给死母线复电（上游重合闸）时，微电网侧没有合闸决策，不核对 T_stab。
- **SOC_isl、T_stab 不满足时停算。** 两者都是计划操作的许可条件，输入却报告操作已完成，属于方案与许可矛盾。V1.4 的调度许可沿用同一处理方式。
- **`gridStableMin` 不设默认值。** 设默认值会使三份原样算例失去原有结果。
- **瞬时样本沿用触发帧的 `facts.f03Ready`。** 二者同属一个时刻，物理状态相同。

### 4.4 Q4～Q6 的处理【本次更新】

| 问题 | 处理 | 说明 |
| --- | --- | --- |
| Q4 K16 的门槛 | V1.5 按典型值实施 | 见第 4.7 节 |
| Q5 黑启动重试 | V1.5 按典型值实施 | 见第 4.7 节 |
| Q6 IG 态参考机组跳闸 | 预留 | 首期不调度，已写入规则表 U10 的 on_fail 与 `phase1.source_scope`；缺少接管或失电事实时以 `REFERENCE_SOURCE_LOST` 停算。PCS 能否从跟网切到构网属于设备能力，需要动态校核证据，适合与 F04 一起放到扩展阶段 |

### 4.5 V1.4 调度逐次许可

**决定与依据。** 项目 PCC 为 35 kV，调度逐次许可。GB/T 33589-2026 第 10.1.1 条要求 10(6)～35 kV 微电网的并网启动经调度允许，第 10.2.1 条要求离网转并网经调度允许，第 10.3.1 条要求并网转离网经调度允许；第 10.3.3 条的非计划离网不在此列。

| 转换 | 是否需要许可 | 依据 |
| --- | --- | --- |
| M02 计划离网 | 需要 | 第 10.3.1 条 |
| M04 离网转并网 | 需要 | 第 10.2.1 条 |
| M06 依托外部电网复电 | 需要 | 第 10.1.1、10.1.3 条：停运微电网依托外部电网启动属于并网启动 |
| M10 中止黑启动转并网 | 需要 | 第 10.2.1 条 |
| M01、M03 失网 | 不需要 | 第 10.3.3、11.5 条：越限或孤岛时立即断开 |
| M05、M07、M08、M09、M11 | 不需要 | 不改变与外部电网的连接 |

**参数与输出。**

| 项 | 取值 | 说明 |
| --- | --- | --- |
| `config.dispatchPermitRequired` | 布尔，仅并离网项目；默认 false | 10(6)～35 kV 并网的项目应设为 true |
| `facts.dispatchPermit` | `{id, rule, grantedAtMin, validUntilMin?}` | 放在转换的提交帧中。`id` 为调度许可编号，`rule` 为 M02／M04／M06／M10，`grantedAtMin` 为下达时刻，`validUntilMin` 为可选的有效截止时刻 |
| 停算码 | `DISPATCH_PERMIT_REQUIRED`、`DISPATCH_PERMIT_SCOPE_MISMATCH`、`DISPATCH_PERMIT_NOT_YET_GRANTED`、`DISPATCH_PERMIT_EXPIRED`、`DISPATCH_PERMIT_REUSED` | 依次对应缺失、适用转换不符、操作时尚未下达、已过期、重复使用 |
| 留痕 | 已提交转换记录的 `dispatchPermit` 字段 | 已用许可编号随检查点保存，续算后仍能识别重复使用 |

**模型改动。** SCXML 只更新头部说明，转换结构不变。规则表升至 1.4：K05、K15 写明调度许可及条款号；M01、M02、M04、M06、M07～M11 的 refs 注明 GB/T 33589-2026 或 GB/T 47850-2026 的对应条款；增加 `runtime.dispatch_permit`。三项 SHA-256：`TR4_V1_4.scxml` 为 `b03429d2…7a6c4`，`transition_rules.json` 为 `8cdadc6a…d9bb87`，`TR4_V1_4.scxml.json` 为 `1fd90e18…6481a1`。

**测试。** `V1.4: resynchronisation needs a dispatch permit for M04 …` 覆盖缺失、适用转换不符、尚未下达、过期和正常提交；`… each dispatch permit can be used only once` 覆盖同一许可编号重复使用；`… planned islanding, dead-bus restoration and black-start abort need their own permits; M01 does not` 覆盖 M02、M06、M10 各自的许可要求、M01 无须许可，以及纯离网项目不得开启该参数。

### 4.6 标准中原未覆盖的要求（已决定）【本次更新】

| 要求 | 标准条款（原文已读） | 你的决定 | 实施 |
| --- | --- | --- | --- |
| 黑启动后向并网联络线充电 | GB/T 47850-2026 第 4.1、6.4.2、7.4.2 条 | 不需要 | 规则表 `phase1.project_scope` 写明不支持；I 态 PCC 合位仍按 `PCC_MODE_MISMATCH` 停算 |
| 并网运行期间保持黑启动能量预留 | GB/T 47850-2026 第 4.3 条 | 并网也保留；改算例 | V1.5：并网态放电下限为 SOC_bs，到下限后由公网平衡；配置黑启动的项目必须设置 `soc.bs`；`blackstart.json` 补 `soc.bs = 0.2` |
| 并网点交换功率限值 | GB/T 33589-2026 第 3.4、3.5、5.1、10.1.4、10.3.2 条 | 最大上网 20% 新能源装机，最大下网 20% 负荷容量，比例可调 | V1.5：`config.pcc` 逐区间核对，计划离网前核对 5% 预调 |

### 4.7 V1.5 参数与验算【本次更新】

**参数（输入、输出、适用范围）**

| 参数 | 单位与取值 | 默认值及性质 | 输出 |
| --- | --- | --- | --- |
| `config.pcc.renewableInstalledMW` | MW，≥0 | 无默认，配置 `pcc` 且未直接给出 `maxExportMW` 时必填 | 最大上网功率的基数 |
| `config.pcc.loadCapacityMW` | MW，≥0 | 无默认，配置 `pcc` 且未直接给出 `maxImportMW` 时必填 | 最大下网功率的基数 |
| `config.pcc.maxExportRatio`、`maxImportRatio` | 比例，≥0 | 0.2，项目默认值（你确定，可调） | 最大上网、下网功率 = 比例 × 基数 |
| `config.pcc.maxExportMW`、`maxImportMW` | MW，≥0 | 无；给出时替代对应方向的比例计算 | 直接作为限值，例如采用供电协议值 |
| `config.pcc.islandPreadjustRatio` | 比例 | 0.05，标准值（GB/T 33589-2026 第 10.3.2 条） | 计划离网前交换功率不超过“比例 × max(最大上网, 最大下网)” |
| `config.blackstart.requiredPvMW` | MW | 无；给出时 K16 按定值 | 低于必保负荷时记 `K16_THRESHOLD_BELOW_ESSENTIAL_LOAD` |
| `config.blackstart.minChargeMW` | MW，≥0 | 无；未给出时按预算充回计算 | K16 门槛中的最小充电功率 |
| `config.blackstart.rechargeHours` | h，>0 | 4，典型值（工程假设） | 最小充电功率 = 预算 ／（充电效率 × 时长） |
| `config.blackstart.retry.minIntervalMin` | min，≥0 | 10，典型值（工程假设） | M09 后再次 M07 的最小间隔 |
| `config.blackstart.retry.maxAttempts` | 正整数 | 3，典型值（工程假设） | 同一次停电内的黑启动尝试上限 |
| `recovery.blackstartRetryReset` | 布尔 | — | 运行人员复位，清零尝试次数与间隔 |

**输出。** `result.pccExchange` 给出限值及其基数、`status`（`compliant` 或 `violated`）、同向连续越限时段 `episodes`（起止时刻、限值、最大越限功率、越限电量）和合计。越限时段开始时记 `PCC_IMPORT_LIMIT_EXCEEDED` 或 `PCC_EXPORT_LIMIT_EXCEEDED`。`result.parameterDefaults` 逐项列出本次运行实际采用的默认值，`basis` 为 `standard`、`project_default` 或 `typical_assumption`。

**假设与适用范围。** 并网态预留只作用于 `soc.ids` 中的参考组储能，直流辅电仍按本机截止值单列；交换功率按公网有功的区间平均值核对，取下网为正、上网为负，不含无功与功率因数要求（第 6.1 条）。重试次数按“同一次停电”统计：从 G 或 I 新失电时清零，恢复带电时清零。典型值适用于尚无项目参数的方案阶段，项目参数确定后应在配置中给出，届时 `parameterDefaults` 中不再出现对应条目。

**取值公式。**

- 最大上网功率 P_exp,max = k_exp × P_RE,inst；最大下网功率 P_imp,max = k_imp × P_load,cap；k_exp、k_imp 默认 0.2。
- 转离网预调限值 = 0.05 × max(P_exp,max, P_imp,max)。
- K16 门槛 P_K16 = P_ess,need + P_ch,min，其中 P_ch,min = E_budget ／ (η_ch × T_rch)，T_rch 默认 4 h。

**验算案例**（数值为合成示例，不代表工程取值）

| 项 | 输入 | 计算 | 结果 | 对应测试（`V1.5: …`） |
| --- | --- | --- | --- | --- |
| 交换功率限值 | P_RE,inst 2 MW，P_load,cap 1.1 MW，比例 0.2；全时段由公网供 1.1 MW 负荷 | P_exp,max = 0.4 MW，P_imp,max = 0.22 MW；下网越限 0.88 MW × 0.5 h | 越限时段 0～30 min，越限电量 0.44 MWh | `PCC exchange is checked …` |
| 转离网预调 | 同上，`maxImportRatio` 取 1，P_imp,max = 1.1 MW | 0.05 × max(0.4, 1.1) | 0.055 MW；离网前一区间下网 1.1 MW，记提示 | `planned islanding should first bring …` |
| K16 门槛 | 必保负荷 0.4 MW，E_budget 0.1 MWh，η_ch 1.0，T_rch 4 h | 0.4 + 0.1／(1.0 × 4) | 0.425 MW；光伏 0.5 MW 时第 17 分钟 M07，0.42 MW 时保持 D | `K16 uses essential load …` |
| 黑启动重试 | 第 2.5 分钟 M09，最小间隔 10 min | 2.5 + 10 | 第 12.5 分钟再次 M07；上限 1 次时停在 D，复位后第 4 分钟 M07 | `black-start retries wait …` |
| 并网态预留 | SOC 0.25，SOC_bs 0.20，E_base 1 MWh，计划放电 0.6 MW | (0.25 − 0.20) × 60 ／ 0.6 | 第 5 分钟到下限，此后公网补足 0.6 MW；平衡源为该储能时以 `BLACKSTART_RESERVE_FLOOR` 停算 | `the black-start reserve is also held …` |

模型文件的 SHA-256：`TR4_V1_5.scxml` 为 `ea84c7cf…aba757`，`transition_rules.json` 为 `bd81863e…72d821`，`TR4_V1_5.scxml.json` 为 `b8b38388…b91e77`。

## 5 标准依据【本次更新】

核实程度分四级：**原文已读**（读到条文原文或全文转载），**转引原文**（第三方文件逐字引用条文），**二手**（只有搜索摘录或转述），**未核实**。

### 5.1 GB/T 33589-2026《微电网接入电力系统技术规定》（2026-11-01 实施，代替 GB/T 33589-2017；原文已读）

适用于 35 kV 及以下电压等级并网的新建、改（扩）建并网型微电网的接入、调试和运行（第 1 章）。

| 条款 | 要求 | 模型对应 |
| --- | --- | --- |
| 3.3 | 并网点：有升压站的指升压站高压侧母线或节点；无升压站的指与外部电网交换功率的汇总点 | `pccSwitchId` 及串联隔离开关 |
| 3.4、3.5、5.1 | 交换有功不超过最大上网功率和最大下网功率 | V1.5：`config.pcc` 逐区间核对 |
| 7.2 表 1 | 并网点频率低于 49.5 Hz：减少下网有功并尽可能发出有功，或切换为离网；49.5～50.2 Hz：连续运行；高于 50.2 Hz：停止上网并尽可能吸收有功，或切换为离网 | 宿主判定后作为 M01 的失网事实上报 |
| 8.2 | 10(6)～35 kV 并网点安装易操作、可闭锁、具有明显开断点、带接地功能、可开断故障电流的开断设备 | PCC 与 `pccIsolationIds` 的建模口径 |
| 10.1.1 | 10(6)～35 kV 微电网的并网启动应经过电力调度机构允许 | V1.4：M06 |
| 10.1.2 | 380 V 微电网启动前检测并网点电压和频率：a) 正常启动时满足 GB/T 12325、GB/T 15945；b) 故障后重启时至少连续 1 min 满足 | 380 V 项目的 `gridStableMin` ≥ 1 min |
| 10.1.3 | 停运的微电网可依托外部电网或依托内部分布式电源进行黑启动 | 分别对应 M06 与 M07 |
| 10.1.4 | 并网启动过程中交换有功不超过最大上网、最大下网功率 | V1.5：同上，含 M06 后的复电过程 |
| 10.2.1 | 10(6)～35 kV 微电网由离网转并网，应经调度允许后执行并网操作 | V1.4：M04、M10 |
| 10.2.2 | 配置自动同期装置或具备自动同期功能；并网点电网侧频率、电压合格后方可启动并网操作，压差、频差、相角差满足 GB/T 14285 同期条件后方可并网 | K06（宿主），X03 的 `resyncPermits.sync` |
| 10.3.1 | 10(6)～35 kV 微电网由并网转离网，应经调度允许后执行离网操作 | V1.4：M02 |
| 10.3.2 | 转离网时，宜先将并网点交换有功降至最大交换功率（最大上网与最大下网功率中的较大值）的 5% 以内 | V1.5：M02 前超过时记 `PLAN_ISLAND_EXCHANGE_NOT_PREADJUSTED`（条文为“宜”，不停算） |
| 10.3.3 | 并网点电压、频率或电能质量越出第 7 章范围时，可非计划性切换至离网并断开并网点开关 | M01（不需调度许可） |
| 11.5 | 具备孤岛快速检测能力，检测到孤岛时应立即断开并网点开关 | M01 与 I 态的 PCC 分闸核对 |
| 13.4 | 10(6)～35 kV 微电网实时上送并网点电压电流、交换有功无功与电量、并网开关状态与运行状态、最大可调能力 | 回放输出中的对应字段可作为上送口径的离线核对 |

### 5.2 GB/T 47850-2026《微电网黑启动技术规范》（2027-08-01 实施；原文已读）

适用于 35 kV 及以下电压等级交流微电网的黑启动（第 1 章）。

| 条款 | 要求 | 模型对应 |
| --- | --- | --- |
| 3.1、3.2 | 黑启动指全部停电后依靠黑启动电源恢复分布式电源与负荷；黑启动电源须具备自启动和电压、频率构建能力 | B 态与 `blackstart.storageId` |
| 4.1、6.4.2、7.4.2 | 黑启动完成后，可依据调度要求向并网联络线充电：接收调度指令，确认并网点电压、频率合格，合上并网开关 | 不支持（本项目确认无此需求） |
| 4.2 | 黑启动前制定黑启动方案与应急预案 | `blackstart.steps` 步骤表 |
| 4.3 | 正常运行期间，黑启动电源应预留黑启动所需能量 | I 态由 SOC_bs 与 M11 保护；V1.5 起 G 态同样执行 SOC_bs 放电下限 |
| 4.4 | 出现危及人身和设备安全的异常时应立即中止黑启动 | M09（含 V1.3 的超时） |
| 5 a)～e) | 黑启动电源的功率、容量（启动时长）、承受冲击、辅助电源（不间断电源、蓄电池或自取电）、手动或通信指令自启动 | `budgetMWh`、`maxDurationMin`、直流辅电截止值；冲击属动态校核 |
| 6.2.2 | 黑启动电源启动后宜优先恢复监控系统、操作回路等控制电源 | 示例第 2 步“辅电恢复” |
| 6.4.1 | 分布式电源启动后优先恢复重要负荷 | 步骤表中的 `service` 次序 |
| 7.1 b)、c) | 黑启动前确认并网点开关已分闸；黑启动路径中开关均已分闸，微电网处于全黑状态 | v0.1 第 1 项：M07 与 B 态核对 PCC 分闸 |
| 7.2.1、7.2.4 | 黑启动电源启动前退出相关保护，启动后恢复 | 宜作为步骤表中的一项校核，当前由宿主负责 |

### 5.3 其他来源（v0.2 调研结果）

| 体系 | 文件 | 条款 | 要求 | 核实程度 |
| --- | --- | --- | --- | --- |
| 国网企标 | 《分布式电源接入电网技术规定》2014 修订版（据前言推断为 Q/GDW 1480-2015） | 6.4、10.4 | 380 V 并网延时大于 20 s，由调度给定；10(6)～35 kV 恢复并网经调度允许；防孤岛不大于 2 s，与线路重合闸、安全自动装置配合 | 原文已读（全文转载） |
| 国标 | GB/T 43526-2023（用户侧储能接入配电网） | 第 9、10 章 | 10(6) kV 恢复并网经调度允许；380 V 延时大于 20 s；非计划孤岛 2 s 内断开 | 二手 |
| 国标 | GB/T 44114-2024、GB/T 29319-2024、GB/T 44112-2024 | — | 低压延时大于 20 s；10(6) kV 按调度指令或安排恢复；防孤岛不大于 2 s | 二手 |
| 国标 | GB/T 33593-2017（GB/T 33593-2026 于 2027-02-01 实施） | 第 6 章、9.5 | 重新并网设置延时或经调度许可；防孤岛不大于 2 s | 二手 |
| 国标 | GB/T 34930-2017（修订计划在批准中） | 第 7 章 | 并／离网转换控制 | 未核实 |
| IEC | IEC 61727:2004 Ed.2.0 | 5.1、5.3、5.4 | 不得向已失电的配电线路送电；失去电网后 2 s 内停止送电；电网恢复后 20 s～5 min 内不得送电 | 转引原文 |
| IEC | IEC TS 62786-1:2023、IEC TS 62898-2:2018＋AMD1:2023 | — | 重连观察时间、模式转换与同期重合的具体要求未读到 | 未核实 |

### 5.4 对本模型的含义（工程推断，不是标准原文）

- **35 kV 接入（本项目）。** 并网启动、离网转并网、计划离网均以调度逐次许可为准，GB/T 33589-2026 没有规定固定的 T_stab。建议开启 `dispatchPermitRequired`；`gridStableMin` 只在调度或运行规程另有要求时配置，作为本地必要条件。
- **380 V 接入。** 故障后重启须连续 1 min 合格（GB/T 33589-2026 第 10.1.2 条 b），IEC 61727 第 5.4 条为 20 s～5 min，两者共同满足的区间为 1～5 min。国网企标“大于 20 s”的要求被 GB/T 33589-2026 的 1 min 覆盖。
- **黑启动与反送电。** GB/T 47850-2026 第 7.1 条 b) 与 IEC 61727 第 5.1 条共同支持“B 态须 PCC 分闸”。例外是第 7.4.2 条的联络线充电，即在调度指令下有意向失电联络线送电；本项目确认不需要，模型不支持。
- **防孤岛。** GB/T 33589-2026 第 11.5 条只要求检测到孤岛时立即断开，没有给出时间；其他文件为不大于 2 s 并与线路重合闸配合。这是保护整定问题，应在保护专业的整定计算中核对，不在分钟级回放中判定。

### 5.5 版本提醒

- GB/T 47850-2026 于 2027-08-01 才实施，本次作为设计依据提前采用。
- GB/T 33593-2026 与 GB/T 33592-2026 于 2027-02-01 实施，届时应复核第 5.3 节中引用 GB/T 33593-2017 的条目。
- 矿区储能的适用标准：调研认为 GB/T 43526-2023（用户侧）比 GB/T 36547-2024（接入公用电网的储能电站）更贴近，需结合产权分界和接入方式确认。

## 6 未修复的观察项

- **浮点时刻。** SOC 下穿等解析边界不会对齐到整分钟。合成例中出现 7.9999999999999964 min 的转换时刻和约 3.6×10⁻¹⁵ min 的退化区间，缺供量随之出现 4.7×10⁻¹⁷ MWh 的数值残差，宿主若以 `physicalENSMWh === 0` 判定无缺供会误报。可选做法有两种：在能量账本容差内，把解析边界吸附到相邻的整步、事件或终点时刻；或者只在输出中增加舍入后的展示字段。第一种做法可能改变既有算例的区间划分，需先确认。
- **放宽后的储备耗尽没有定义出口。** `reserveRelease=approved` 后，SOC 降到 minMWh 时只能以 `ENERGY_BOUNDARY` 停算，没有对应的状态转换。V1.3 中入孤网即低于 SOC_bs 且已获放宽时，同样按放宽后的下限继续放电。
- **宿主许可没有时效。** `recovery.k11Other`、`gridRestorePriority` 等事实上报后会一直有效，直到被新值覆盖。v0.1 只处理了黑启动源掩码这一种失效情形；V1.4 的调度许可已带时效。建议给其余许可也增加 `validUntilMin`。

## 7 复验【本次更新】

```sh
python tools/build_model.py --check
node --test
node tools/verify_acceptance.cjs
python -X utf8 history/stage1/verify_evidence.py
node history/ems/verify.cjs
```

本次运行结果：V1.5 的 AST 与 SCXML 逐字节一致；57 项测试全部通过；回执与重算一致（仅版本号由 1.2 变为 1.5）；23 份历史凭证与两轮黑启动哈希一致；EMS 历史执行器重建的 6 份输出哈希一致。

## 8 改动文件【本次更新】

| 文件 | 改动 |
| --- | --- |
| `engine/model/TR4_V1_5.scxml`（由 `TR4_V1_2.scxml` 逐版改名修订）、`TR4_V1_5.scxml.json` | V1.3：瞬时样本、入孤网重新武装、B 出口次序；V1.4、V1.5：头部说明；AST 重新生成 |
| `engine/model/transition_rules.json` | V1.3：K05、K11、K15，M01、M02、M07、M09、M10、M11、L01、L04，`runtime`、`soc_policy`、P1；V1.4：版本 1.4、标准来源、K05／K15 调度许可、各条 refs、`runtime.dispatch_permit`；V1.5：K11、K16、M07、M09、U10，`runtime.grid_reserve`、`pcc_exchange`、`parameter_defaults`，`phase1` 范围说明；以及各版修订记录 |
| `engine/model/scxml_model.cjs`、`tools/build_model.py`、`engine/core/model_integrity.cjs` | 模型文件名与三项 SHA-256 |
| `engine/core/state_machine.cjs` | v0.1 第 1、2、5、7、8、9 项；V1.3 的瞬时样本、入孤网启机、SOC_isl、T_stab、黑启动时限参数和检查点字段；V1.4 的调度许可核对、留痕与检查点字段；V1.5 的并网态预留、交换功率核对、K16 门槛、重试策略与默认值留痕 |
| `engine/core/blackstart.cjs` | v0.1 第 3、4 项；V1.3 的入口、校核和总时长时限 |
| `engine/core/layers.cjs` | v0.1 第 6 项 |
| `tests/rules.test.cjs` | 15 个合成算例、44 项测试（v0.1 新增 26 项，V1.3 新增 10 项，V1.4 新增 3 项，V1.5 新增 5 项） |
| `examples/blackstart.json` | V1.5：`soc.bs` 由 null 改为 0.2 |
| `docs/model.md`、`docs/provenance.md`、`README.md`、`history/README.md`、`history/current/README.md`、`history/current/receipt.json`、`history/index.json` | 同步版本、行为说明、来源声明、测试数量与回执版本号 |
