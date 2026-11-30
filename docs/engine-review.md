# 单岛状态机引擎修订记录

| 版本 | 日期 | 状态 | 说明 |
| --- | --- | --- | --- |
| v0.1 | 2026-11-30 | 中间成果，最终格式待确认 | 首版，全文均为本次新增 |

## 结论

1. **修复 9 项缺陷，均在运行时引擎内完成。** 冻结模型 TR4 V1.2 的三件套（SCXML、规则表、预编译 AST）字节未改，SHA-256 校验照常通过。其中 2 项属于安全类：PCC 合位时仍允许黑启动，以及黑启动储能故障退出后仍沿用旧 K11 许可。另有 3 项会误停算或误判模式，4 项属于一致性或诊断问题。
2. **三份原样算例结果不变。** 在预编译和严格两种执行器下，三份算例的完整输出与修订前逐字节相同，[回执](../history/current/receipt.json)无需更新。
3. **已启用规则全部有实际提交记录。** 自动测试由 13 项增至 39 项。三份原样算例只触发其中 18 条；新增 15 个合成小算例后，36 条已启用规则（不含首期禁用的 F04、X05、X06）各至少实际提交一次。这里的覆盖只计提交过至少一次，不代表守卫的所有组合都已验证。
4. **7 个问题需要在模型层（V1.3）决策。** 详见第 4 节。其中“并网转孤网瞬间 SOC 已低于 SOC_bs”一项目前仍会在 M01 后立即以能量边界停算，且 M11 永远不会触发，建议优先定。

## 1 问题定义与方法

- **对象。** 单岛 SCXML 模型 V1.2，以及 `engine/core` 中的回放引擎（迁入时为 2.0.0）。
- **目标。** 找出会导致错误提交、误停算、静默错账或违背规则表文本的分支，在不改冻结模型的前提下修复，并给未覆盖规则补上实际提交证据。
- **方法。** 先做代码审查，再按两类构造合成探针：每条未覆盖规则各一个正向用例，以及审查中发现的可疑分支。对同一输入分别跑修订前（`HEAD` 归档副本）和修订后的引擎，逐字节对比三份原样算例的完整输出。新增的 11 项回归测试已确认在修订前引擎上失败、在修订后通过；其余 15 项覆盖测试在两版引擎上均通过。
- **不在本次范围内。** 多岛与分合岛（F04、X05、X06），潮流、短路和动态校核本身，以及年度宿主（EL-grid 工作台）。

## 2 已修复的缺陷

| # | 类别 | 修订前的失效模式（合成复现） | 修订后行为 | 回归测试 |
| --- | --- | --- | --- | --- |
| 1 | 安全 | 上游失电而 PCC 未分闸时（M03 后 PCC 仍在合位），M07 照常提交，B 态带着合位 PCC 记账 3.5 min，直到 M08 才因 `PCC_MODE_MISMATCH` 停算。在物理上，这相当于黑启动电源向失电的公网馈线反送电 | M07 的目标为 B 时及 B 驻留期间，均核对 PCC 实际分闸（含串联隔离开关）。合位则在 M07 提交前以 `PCC_MODE_MISMATCH`（`detail.mode="B"`）停算 | `black start is refused while the PCC is still closed` |
| 2 | 安全／核账 | D 态中黑启动储能发生 X01 故障退出后，先前上报的 `recovery.k11Other=true` 仍然有效，M07 以故障源进入 B | 黑启动储能处于退出掩码期间，已上报或同帧上报的 K11 均失效，记 `BLACKSTART_PERMIT_INVALIDATED`；修复后须重新上报。`ready.M07` 同时要求该储能无掩码 | `a masked black-start storage invalidates K11 …` |
| 3 | 误停算 | 步骤校核晚于保持到期送达（例如保持 3.0 min 到期，校核 3.2 min 回传）。保持到期的计时帧被当作“缺项”，以 `UNKNOWN_STEP_POWERFLOW` 停算 | 尚未收到校核帧时为 `WAIT_CHECK` 等待。只有指向本步且缺项的校核帧才记未知并停算，原有的“缺动态许可即停”行为不变 | `a step check that arrives after the hold expiry …`、`… missing item still stops as unknown` |
| 4 | 误停算 | 下一步处于 WAIT 时收到上一步的重传校核帧，以 `UNKNOWN_ENTRY` 停算 | 指向其他步骤的回传不作本步证据，记 `FEEDBACK_FOR_OTHER_STEP` 后继续等待。保持未到期就送达的校核帧记 `CHECK_BEFORE_HOLD_EXPIRY`，须在到期后重新回传 | `feedback for another step …`、`a step check sent before the hold expires …` |
| 5 | 误判 | 同一帧既确认 M09（步骤或电源失败），又确认 M10（中止黑启动且公网已复电）。冻结模型按文档顺序取 M09 转入 D，母线实际已由公网带电，却被记为失电 | 引擎在提交前以 `BLACKSTART_EXIT_CONFLICT` 停算，要求按实际先后拆帧。模型层优先级见 Q2 | `same-frame black-start failure and grid restoration …` |
| 6 | 误判／核账 | L04 字面要求 L3。项目只配 1～2 级可切负荷，或深级组已因故障或待复电不在供时，可切组用尽后宿主确认的物理缺额被忽略，岛仍按 I 继续核账。合成例中缺供量因此少计 0.208 MWh | 以“无剩余在供可切组”判定，任意级数都可经 L04 转 M05。尚有可切组时仍记 `L04_SOURCE_STATE_MISMATCH` | `L04 is accepted when the project has fewer than three shed stages` |
| 7 | 一致性 | 同一帧内 U10 跳闸与 U09 人工复归：复归后处理，新闭锁被清除。这违反 P1“同刻修复不能覆盖新故障”，与 X04／X01 的处理次序也不一致 | U09 排在 X04 之后、X01／U08／U10 之前。同帧复归被拒（`UNIT_WRONG_PHASE`），新故障保留；同帧先 X04 解除掩码再 U09 复归仍然可行 | `a reset in the same frame as a new trip …` |
| 8 | 接口 | 三种未决情形的 `stop.code` 为 `SCENARIO_UNRESOLVED` 或 `INVALID_LEDGER_INPUT`，真实原因只出现在文本里：失网后接管结论未知；储备边沿处柴发接管未知；孤网参考源失效且无接管或失电事实（例如 IG 中参考机组跳闸） | `stop.code` 分别为 `GRID_LOSS_TRANSFER_UNRESOLVED`、`GENSET_TRANSFER_UNRESOLVED`、`REFERENCE_SOURCE_LOST`，`detail` 列出缺项 | `unknown transfer outcomes stop with their own codes` |
| 9 | 诊断 | (a) 规则表要求 M07 不满足时“保持 D，记录原因”，引擎没有记录；(b) 未设自动减载许可时，SOC_shed 下穿边沿被静默消耗。下穿时刻由能量积分得出，宿主无法预先在该时刻放置 L01 | (a) 宿主已上报 K11 而 M07 未提交时，按原因变化记 `BLACKSTART_WAITING`，原因为 `GRID_RESTORE_PRIORITY`、`K16_WINDOW_PENDING` 或 `BLACKSTART_RESERVE_INSUFFICIENT`；(b) 记 `SOC_SHED_EDGE_UNACTED` | `after M11 the black start waits for the K16 PV window …`、`M11 shuts down …` |

**兼容性说明**

- **新增输出。** `findings[].code` 增加 9 个取值，均已在上表列出；其中 4 个同时作为 `stop.code`（`BLACKSTART_EXIT_CONFLICT` 及第 8 项的 3 个）。`steps[]` 中只在确有提示时增加 `notice` 字段，`reason` 增加取值 `WAIT_CHECK`。
- **宿主侧调整。** 原先依赖 `SCENARIO_UNRESOLVED` 加文本来判断第 8 项三种情形的宿主，需要改为读取 `stop.code`。
- **检查点不兼容。** 检查点指纹包含引擎文件字节，修订前保存的检查点在新引擎上会被拒绝恢复。这是原设计的版本保护。
- **范围不变。** 冻结模型的守卫、优先级和提交条件没有改动。第 5、6 项是在模型调用前后增加约束或改变解释，模型层的正式表述待 V1.3 决定。

## 3 规则覆盖

| 统计范围 | 修订前 | 修订后 |
| --- | ---: | ---: |
| 自动测试 | 13 | 39 |
| 三份原样算例实际提交的已启用规则 | 18／36 | 18／36（回执不变） |
| 三份算例加合成用例实际提交的已启用规则 | — | 36／36 |

三份原样算例未触发的 18 条规则，在 [tests/rules.test.cjs](../tests/rules.test.cjs) 中的对应用例如下。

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

## 4 需要在模型层决策的问题（V1.3 候选）

以下问题会改变 SCXML 或规则表的语义。修改后需要更新三项 SHA-256、重建 AST、重做回执，本次没有动。

### Q1 并网转孤网瞬间 SOC 已低于 SOC_bs【建议优先】

- **实测。** 并离网项目，`bs=0.20`，失网时 SOC 为 0.19，接管证据可行。结果是 M01 提交后，同一分钟内即以 `ENERGY_BOUNDARY` 停算。SCXML 的 bsEdge 只承认净放电时的“从上方向下穿越”，因此 M11 永远不会触发。另有一个同根问题：低 SOC 储能投入参考组时，组最小 SOC 会直接跳到阈值以下，同样不产生边沿。

| 方案 | 做法 | 技术 | 安全／合规 | 代价 |
| --- | --- | --- | --- | --- |
| A | M01／M02 的 K04 桥接能量只按 SOC_bs 以上的能量计算，不足则走 M03 | 对计划离网（M02）合理，可在 K15 中写入 SOC_isl ≥ SOC_bs + 桥接能量。对非计划失网与物理不符，因为构网 PCS 的接管不是可选动作，实际已带电却记为 D | 预留不受侵蚀 | 规则表改 K04／K15 |
| B | 允许进入 I。进入 I 后的首个有效样本若 socPrev ≤ SOC_bs 且净放电，视为一次已武装的下穿：有在线机组时先 F03，否则立即 M11 | 与“接管是物理事实、预留保护是控制动作”的分工一致 | 保住黑启动能量 | 改 SCXML 的边沿语义 |
| C | 非计划失网时自动放宽预留，放到 minMWh 后再转 M05 | 实现最简单 | 失网时正是最需要黑启动能力的时候，此时消耗预留风险最大 | 与 K11 放宽规则冲突 |

- **建议。** M02 用方案 A，M01 用方案 B。

### Q2 B 态出口的同帧优先级（M09 与 M10）

现状是引擎按冲突停算（第 2 节第 5 项）。I 态的仲裁规则是物理事实优先，M05 > M04 > M11。建议 B 态采用同样口径，把 M10 排到 M09 之前，或在 M09 的守卫中加 `ready.M10 !== true`。

### Q3 黑启动 WAIT／CHECK 阶段没有超时

M09 的触发条件包括“步超时”，但引擎只对 EXECUTE 阶段计时。若入口前提始终为 false，或校核帧始终不到，系统会停在 B，黑启动源持续给辅电放电，能量预算又只在 M07 时核对一次。

- **建议。** 每步可选配置 `entry_timeout_s`，到期视为 FAILED 并转 M09；配置 `check_timeout_s`，到期按未决停算，因为证据缺失不等于物理失败。另按黑启动能量预算换算总时长上限 T_bs,max。

### Q4 K16 的实现与定义不一致

规则表中 K16 的要求是：光伏可用功率连续 T_pv_stable 不低于“必保负荷 + 最小充电功率”。引擎用的是固定的 `blackstart.requiredPvMW`。

- **建议。** 按当前必保负荷需求加上配置的 `minChargeMW` 动态计算。至少应在装载配置时校验 `requiredPvMW` 不小于必保负荷峰值。

### Q5 黑启动重试策略

M09 的 on_fail 要求“经有时间间隔的重试许可后才能再 M07”，引擎目前只要求重新上报 `k11Other`。

- **建议。** 增加 `blackstart.retry = {minIntervalMin, maxAttempts}`，在 `ready.M07` 中执行，并在 `BLACKSTART_WAITING` 中增加原因 `RETRY_INTERVAL_PENDING` 和 `RETRY_LIMIT_REACHED`。

### Q6 IG 态参考机组跳闸后由储能接管

规则表只有 F05（IG→IEG，机组仍在线时的计划交接）和被禁用的 F04，没有“参考机组失去、储能构网接管”这条路径。本次已把这种情形的停算码改为 `REFERENCE_SOURCE_LOST`。

- **建议。** 首期继续不调度，但在规则表 U10 的 on_fail 中写明此情形的处理。PCS 能否从跟网切换到构网属于设备能力，需要动态校核证据，适合与 F04 一起放到扩展阶段。

### Q7 公网恢复后的稳定时间（K05 中的 T_stab）

K05 要求外侧电源“连续稳定时间 ≥ T_stab”，引擎没有校核。黑启动示例在第 11 分钟同一帧内解除 PCC 掩码并合闸。

- **建议。** 增加 `gridStableMin` 配置。M04 或 M06 提交时，要求 PCC 的公网侧退出原因已解除满 T_stab。取值依项目所在电网而定，见下表。

| 体系 | 相关要求 | 核实状态 |
| --- | --- | --- |
| IEEE Std 1547-2018 | 第 4.10 条 Enter service：恢复并网前，电压与频率须在规定范围内持续一段延时，默认 300 s，可调 0～600 s。第 8.1 条非计划孤岛：2 s 内停止向区域电网送电 | 条款号与默认值据记忆，需对照原文表格 |
| NFPA 70（NEC）2023 | 705.40 Loss of Primary Source：主电源失去后，并网电源须自动断开，主电源恢复前不得重新接入（对应第 1 项的反送电） | 条款号较确定，措辞需核对 |
| UL 1741（含 SB 补充） | 逆变器防孤岛性能按 IEEE 1547.1-2020 认证 | 较确定 |
| IEC 62116:2014 | 并网光伏逆变器防孤岛测试程序 | 较确定 |
| IEC TS 62898-2:2018 | 微电网运行导则，含并离网切换 | 编号较确定，具体条款未核 |
| GB/T 33593-2017《分布式电源并网技术要求》 | 防孤岛保护与恢复并网要求 | 我不确定具体条款号和延时取值，需核原文 |
| GB/T 34930-2017《微电网接入配电网运行控制规范》 | 微电网并离网运行控制 | 具体条款未核 |
| 国网、南网企业标准 | 恢复并网延时、检同期／检无压要求 | 未核实，暂不列编号 |

## 5 未修复的观察项

- **浮点时刻。** SOC 下穿等解析边界不会对齐到整分钟。合成例中出现 7.9999999999999964 min 的转换时刻和约 3.6×10⁻¹⁵ min 的退化区间，缺供量随之出现 4.7×10⁻¹⁷ MWh 的数值残差，宿主若以 `physicalENSMWh === 0` 判定无缺供会误报。可选做法有两种：在能量账本容差内，把解析边界吸附到相邻的整步、事件或终点时刻；或者只在输出中增加舍入后的展示字段。第一种做法可能改变既有算例的区间划分，需先确认。
- **放宽后的储备耗尽没有定义出口。** `reserveRelease=approved` 后，SOC 降到 minMWh 时只能以 `ENERGY_BOUNDARY` 停算，没有对应的状态转换。
- **宿主许可没有时效。** `recovery.k11Other`、`gridRestorePriority` 等事实上报后会一直有效，直到被新值覆盖。本次只处理了黑启动源掩码这一种失效情形。建议给这类许可增加 `validUntilMin`。

## 6 复验

```sh
python tools/build_model.py --check
node --test
node tools/verify_acceptance.cjs
python -X utf8 history/stage1/verify_evidence.py
node history/ems/verify.cjs
```

本次运行结果：模型 AST 字节一致；39 项测试全部通过；回执未变；23 份历史凭证与两轮黑启动哈希一致；EMS 历史执行器重建的 6 份输出哈希一致。

## 7 改动文件

| 文件 | 改动 |
| --- | --- |
| `engine/core/state_machine.cjs` | 第 1、2、5、7、8、9 项 |
| `engine/core/blackstart.cjs` | 第 3、4 项 |
| `engine/core/layers.cjs` | 第 6 项 |
| `tests/rules.test.cjs` | 新增：15 个合成算例、26 项测试 |
| `docs/model.md`、`docs/provenance.md`、`README.md`、`history/README.md`、`history/current/README.md` | 同步行为说明、来源声明和测试数量 |
