# 单岛状态机修订记录（定稿）

| 项 | 内容 |
| --- | --- |
| 文件版本 | 定稿 v1.13，2026-12-05（第 1～10 节为 v1.2 定稿时的内容，第 11～20 节为其后增补） |
| 适用对象 | TR4 单岛模型 V1.18（由 V1.2 逐版修订；第 1～10 节按 V1.8 记述），以及 `engine/core` 回放引擎（迁入时为 2.0.0） |
| 项目条件 | 矿区并离网型微电网，并网点（PCC）35 kV，电力调度机构逐次许可；标准体系为国标与 IEC |
| 本版更新 | 模型 V1.8：平衡储能耗尽且有在线机组时，按可达出力自动判定 F03 接管或 M05 失电；柴发黑启动与 F04 列入扩展阶段，计划见第 8.1 节（第 1、4、5、7～10 节） |
| 中间稿 | v0.1～v0.4 的修订过程见文末“版本记录” |

## 1 结论

1. **引擎缺陷修复 9 项**（第 3 节）。其中安全类 2 项：PCC 合位时仍允许黑启动（black start），以及黑启动储能故障退出后仍沿用旧的 K11 许可。误停算与误判模式 4 项（第 3～6 项），一致性、接口与诊断 3 项（第 7～9 项）。
2. **模型由 V1.2 修订至 V1.8，每项都经你确认**（第 4 节）。
   - **入孤网阈值。** 进入孤网时 SOC 已低于阈值的情形，在同一时刻处理（M01 采用方案 B）。
   - **计划离网。** 须满足 SOC_isl（M02 采用方案 A）。
   - **黑启动（B）出口。** 按 M10 > M09 > M08 仲裁。
   - **黑启动时限。** 增加入口、校核和总时长三项时限。
   - **再并网稳定时间。** K05 的 T_stab 作为项目参数。
   - **调度逐次许可（dispatch permit）。** 计划离网 M02、离网转并网 M04、依托外部电网复电 M06、中止黑启动转并网 M10 须带许可记录。
   - **并网态黑启动预留。** 并网运行时同样保持黑启动能量预留。
   - **并网点交换功率限值。** 最大上网功率取新能源装机容量的 20%，最大下网功率取报装容量（contracted capacity）的 20%，比例可调；越限只记录、不停算。
   - **K16 门槛与黑启动重试。** 按典型值落地。
   - **新能源装机容量。** 按供电协议或接入批复中的交流侧额定功率（MW）计（V1.7）。
   - **三项遗留问题按简化思路处理（V1.7）。** 浮点时刻吸附到相邻的整步、事件或终点；平衡储能到放电下限且无在线机组时派生 M05 转入 D，不再停算；恢复类事实可带有效期。
   - **储能耗尽时的机组接管（V1.8）。** 在线机组可达出力之和足够即自动 F03 接管，之后由参考机组平衡；不足即 M05；缺可达范围时仍停算。
   - **柴发黑启动。** 当时与 F04 一并列入扩展阶段（第 8.1 节）；已在 V1.10 实现，见第 12 节。
   - V1.3 之后转换结构未再改变；V1.4～V1.8 的要求均由回放引擎执行。
3. **两份标准原文已逐条对照**（第 6 节）：GB/T 33589-2026《微电网接入电力系统技术规定》、GB/T 47850-2026《微电网黑启动技术规范》。其他来源按核实程度分级标注。
4. **验证结果**（第 7、9 节）。
   - 自动测试 64 项全部通过；36 条已启用规则全部有实际提交记录。
   - 失网桥接与 24 小时两份算例的完整输出，与 V1.2 逐字节相同。
   - 黑启动算例按 GB/T 47850-2026 第 4.3 条补了 `soc.bs = 0.2`，有三个区间的放电下限字段随之变化；验收回执各项不变，仅版本号变为 1.8。
   - V1.6～V1.8 未改变三份算例在两种执行器下的输出。
5. **仍需项目参数替换的典型值。** 以下三项是工程假设，没有标准依据：K16 的充回时长 4 h、黑启动重试间隔 10 min 和上限 3 次、报装容量折算有功的功率因数 1.0。每次运行实际采用的默认值都列在 `result.parameterDefaults` 中。
6. **不支持、预留与剩余限制**（第 8 节）。不支持黑启动后向并网联络线充电；IG 态参考机组跳闸后由储能接管，预留至扩展阶段。V1.7、V1.8 的简化处理保证推演能继续，仍有六项限制：解析时刻的浮点尾数、非平衡储能越下限、自动接管只核稳态容量、SOC_bs 下穿时的接管仍须宿主确认、储能耗尽后无公网时停留在 D（柴发黑启动列入扩展阶段）、恢复类事实的有效期不设默认值。

## 2 问题定义与方法

- **目标。** 找出会导致错误提交、误停算、静默错账，或违背规则表文本的分支并修复。需要改变模型语义的问题，经确认后在新版本中实施，并对照适用标准补齐依据。
- **方法。**
  - 先做代码审查，再构造两类合成探针：每条未覆盖规则各一个正向用例，以及审查中发现的可疑分支。
  - 每次修订都用同一输入分别运行修订前（Git `HEAD` 归档副本）和修订后的引擎，逐字节对比原样算例的完整输出。
  - 每轮新增的回归测试都确认在上一版引擎上失败、在新版上通过。
  - 带新状态的场景还核对了检查点续算：从检查点续算的结果须与连续运行一致。
- **不在范围内。** 多岛与分合岛（F04、X05、X06），潮流、短路和动态校核本身，以及年度宿主（EL-grid 工作台）。

## 3 引擎缺陷修复（9 项）

| # | 类别 | 修订前的失效模式（合成复现） | 修订后行为 | 回归测试 |
| --- | --- | --- | --- | --- |
| 1 | 安全 | 上游失电而 PCC 未分闸时（M03 后 PCC 仍在合位），M07 照常提交，B 态带着合位 PCC 记账 3.5 min，直到 M08 才因 `PCC_MODE_MISMATCH` 停算。在物理上，这相当于黑启动电源向失电的公网馈线反送电 | M07 的目标为 B 时及 B 驻留期间，均核对 PCC 实际分闸（含串联隔离开关）；合位则在 M07 提交前以 `PCC_MODE_MISMATCH`（`detail.mode="B"`）停算。依据：GB/T 47850-2026 第 7.1 条 b) | `black start is refused while the PCC is still closed` |
| 2 | 安全／核账 | D 态中黑启动储能发生 X01 故障退出后，先前上报的 `recovery.k11Other=true` 仍然有效，M07 以故障源进入 B | 黑启动储能处于退出掩码期间，已上报或同帧上报的 K11 均失效，记 `BLACKSTART_PERMIT_INVALIDATED`，修复后须重新上报；`ready.M07` 同时要求该储能无掩码 | `a masked black-start storage invalidates K11 …` |
| 3 | 误停算 | 步骤校核晚于保持到期送达（例如保持 3.0 min 到期，校核 3.2 min 回传）。保持到期的计时帧被当作“缺项”，以 `UNKNOWN_STEP_POWERFLOW` 停算 | 尚未收到校核帧时为 `WAIT_CHECK` 等待；只有指向本步且缺项的校核帧才记未知并停算 | `a step check that arrives after the hold expiry …`、`… missing item still stops as unknown` |
| 4 | 误停算 | 下一步处于 WAIT 时收到上一步的重传校核帧，以 `UNKNOWN_ENTRY` 停算 | 指向其他步骤的回传不作本步证据，记 `FEEDBACK_FOR_OTHER_STEP` 后继续等待；保持未到期就送达的校核帧记 `CHECK_BEFORE_HOLD_EXPIRY`，须在到期后重新回传 | `feedback for another step …`、`a step check sent before the hold expires …` |
| 5 | 误判 | 同一帧既确认 M09（步骤或电源失败），又确认 M10（中止黑启动且公网已复电）；V1.2 按文档顺序取 M09 转入 D，母线已由公网带电却被记为失电 | V1.3 改为 M10 优先；只有项目不允许中止黑启动时，同帧报失败与复电才以 `BLACKSTART_EXIT_CONFLICT` 停算 | `V1.3: same-frame failure and grid restoration commit M10 …` |
| 6 | 误判／核账 | L04 字面要求 L3。项目只配 1～2 级可切负荷，或深级组已因故障或待复电不在供时，可切组用尽后宿主确认的物理缺额被忽略，岛仍按 I 继续核账；合成例中缺供量少计 0.208 MWh | 以“无剩余在供可切组”判定，任意级数都可经 L04 转 M05；规则表 L04 的 `from` 改为 L0～L3 | `L04 is accepted when the project has fewer than three shed stages` |
| 7 | 一致性 | 同一帧内 U10 跳闸与 U09 人工复归：复归后处理，新闭锁被清除，违反 P1“同刻修复不能覆盖新故障” | U09 排在 X04 之后、X01／U08／U10 之前：同帧复归被拒（`UNIT_WRONG_PHASE`），新故障保留；同帧先 X04 解除掩码再 U09 复归仍然可行 | `a reset in the same frame as a new trip …` |
| 8 | 接口 | 三种未决情形的 `stop.code` 为 `SCENARIO_UNRESOLVED` 或 `INVALID_LEDGER_INPUT`，真实原因只在文本里：失网后接管结论未知；储备边沿处柴发接管未知；孤网参考源失效且无接管或失电事实 | `stop.code` 分别为 `GRID_LOSS_TRANSFER_UNRESOLVED`、`GENSET_TRANSFER_UNRESOLVED`、`REFERENCE_SOURCE_LOST`，`detail` 列出缺项 | `unknown transfer outcomes stop with their own codes` |
| 9 | 诊断 | (a) 规则表要求 M07 不满足时“保持 D，记录原因”，引擎没有记录；(b) 未设自动减载许可时，SOC_shed 下穿边沿被静默消耗，而下穿时刻由能量积分得出，宿主无法预先在该时刻放置 L01 | (a) 宿主已上报 K11 而 M07 未提交时，按原因变化记 `BLACKSTART_WAITING`；(b) 记 `SOC_SHED_EDGE_UNACTED` | `after M11 the black start waits for the K16 PV window …`、`M11 shuts down …` |

## 4 模型修订（V1.3～V1.8）

### 4.1 决定与实施

| 版本 | 事项 | 决定 | 模型改动（SCXML／规则表） | 引擎改动 | 新增停算码或留痕 |
| --- | --- | --- | --- | --- | --- |
| V1.3 | 入孤网时已低于阈值 | M01 方案 B：允许进入孤网（I），已在阈值处或以下且须放电即视为一次下穿 | `fsm.soc` 增加瞬时样本（`instant=true`）；M01、M02 入孤网时重新武装两个门闩，M08 后仍解除武装 | 孤网区间积分前检查已武装阈值与 SOC 最低储能的放电需求，满足时在同一时刻另占新帧号送瞬时样本，再判一次 M11／F03／L01；入孤网时 SOC 已低于 SOC_start 同刻申请启机 | M11 的 `eventId` 为 `soc-instant@<分钟>` |
| V1.3 | 计划离网的 SOC | M02 方案 A：SOC_isl 须高于 SOC_bs 加桥接能量 | K15 与 M02 的 on_fail | 新参数 `soc.isl`，计划离网完成帧核对参考组最小 SOC | `PLAN_ISLAND_SOC_INSUFFICIENT`、`PLAN_ISLAND_SOC_UNKNOWN`、`SOC_ISL_REQUIRED` |
| V1.3 | B 态出口优先级 | M10 优先于 M09 | B 态转换次序改为 M10、M09、M08；规则表增加 `runtime.b_exit_order` | 冲突停算只保留在项目不允许中止黑启动的情形 | `BLACKSTART_EXIT_CONFLICT`（范围缩小） |
| V1.3 | 黑启动时限 | 加入入口、校核超时与总时长上限 | M09 触发条件含入口、动作和总时长超时；校核超时按未决处理 | 步骤可选 `entry_timeout_s`、`check_timeout_s`，黑启动可选 `maxDurationMin` | `ENTRY_TIMEOUT`、`BLACKSTART_TIMEOUT`（转 M09），`UNKNOWN_CHECK_TIMEOUT`（停算） |
| V1.3 | 公网恢复后的稳定时间 | K05 的 T_stab 作为项目参数 | K05 定义写明起算与核对；增加 `runtime.grid_stable` | 新参数 `gridStableMin` 与事实 `facts.gridAvailable`；本侧在本帧合上 PCC 并转 G 时核对 | `GRID_STABLE_TIME_NOT_MET`、`GRID_STABLE_TIME_UNKNOWN` |
| V1.4 | 调度逐次许可 | 35 kV，调度逐次许可 | K05、K15 写明许可及条款号；各 M 规则 refs 注明标准条款；增加 `runtime.dispatch_permit` | 新参数 `dispatchPermitRequired` 与事实 `facts.dispatchPermit`，核对适用转换、下达时刻、时效与一次性使用 | `DISPATCH_PERMIT_REQUIRED`、`_SCOPE_MISMATCH`、`_NOT_YET_GRANTED`、`_EXPIRED`、`_REUSED`；转换记录 `dispatchPermit` 字段 |
| V1.5 | 并网态黑启动预留 | 并网运行时也保留预留，修改原样算例 | 增加 `runtime.grid_reserve`；`soc_policy.enforcement` | 并网态放电下限为 SOC_bs，到下限后停止计划放电并由公网平衡；配置黑启动的项目必须设置 `soc.bs`；`blackstart.json` 补 `soc.bs = 0.2` | `BLACKSTART_RESERVE_HELD`（留痕），`BLACKSTART_RESERVE_FLOOR`（平衡源为该储能时停算） |
| V1.5 | 并网点交换功率限值 | 最大上网 20% 新能源装机，最大下网 20% 负荷容量，比例可调 | 增加 `runtime.pcc_exchange` | 新参数 `config.pcc`；并网态逐区间核对，越限按同向连续时段汇总；计划离网前核对 5% 预调 | `PCC_IMPORT_LIMIT_EXCEEDED`、`PCC_EXPORT_LIMIT_EXCEEDED`、`PLAN_ISLAND_EXCHANGE_NOT_PREADJUSTED`；`result.pccExchange` |
| V1.5 | K16 门槛 | 暂无参数，按典型值 | K16 定义写明计算方法 | 未给定值时按“必保负荷 + 最小充电功率”计算；给出的定值低于必保负荷时提示 | `K16_THRESHOLD_BELOW_ESSENTIAL_LOAD`；`BLACKSTART_WAITING` 增列门槛 |
| V1.5 | 黑启动重试 | 暂无参数，按典型值 | K11、M07、M09 写明重试间隔与次数 | `blackstart.retry` 与人工复位 `recovery.blackstartRetryReset` | `BLACKSTART_WAITING` 增加 `RETRY_INTERVAL_PENDING`、`RETRY_LIMIT_REACHED`；`BLACKSTART_RETRY_RESET` |
| V1.5 | 联络线充电；IG 态储能接管 | 前者不需要；后者暂无参数，预留 | `phase1.project_scope`、`phase1.source_scope`、U10 的 on_fail 写明 | 无（I 态 PCC 合位仍停算；IG 态参考源失去仍以 `REFERENCE_SOURCE_LOST` 停算） | — |
| V1.5 | 默认值留痕 | — | 增加 `runtime.parameter_defaults` | 未配置而采用的默认值逐项列入结果 | `result.parameterDefaults` |
| V1.6 | 下网限值的基数；越限处理 | 负荷容量按报装容量；越限只记录 | `runtime.pcc_exchange` 写明报装容量与功率因数折算 | 新参数 `contractedCapacityMVA`、`importPowerFactor`（默认 1.0），替代 V1.5 的 `loadCapacityMW`，旧键报错 | — |
| V1.7 | 新能源装机容量的口径 | 按供电协议或接入批复中的交流侧额定功率（MW） | `runtime.pcc_exchange` 写明口径 | 参数说明与默认值留痕注明交流侧额定功率 | — |
| V1.7 | 浮点时刻 | 简化处理 | 增加 `runtime.time_boundary` | 解析边界与相邻自然边界（整步、事件、终点、计时到期）相差不足 1e-9 min 时取自然边界 | — |
| V1.7 | 储备耗尽后的出口 | 简化处理 | M05 的 trigger、on_fail、refs，`soc_policy.enforcement` | 孤网中平衡储能到有效放电下限且仍须放电：无在线机组时同刻另占新帧号派生 `physicalBlackout`，提交 M05 转入 D；有在线机组时停算 | `STORAGE_EXHAUSTED_BLACKOUT`（留痕），`STORAGE_EXHAUSTED_TRANSFER_UNRESOLVED`（停算）；M05 的 `eventId` 为 `storage-exhausted@<分钟>` |
| V1.8 | 储能耗尽而有在线机组 | 自动判定：可达出力足够即 F03，不足即 M05 | 增加 `runtime.genset_takeover`；K14 定义；F03、M05 的 trigger、on_fail；`soc_policy.enforcement` | 所需出力 = 在线机组当前出力 + 储能原放电功率；可达出力 = Σ`unitRanges.maxMW`；足够时同刻派生 F03（储能为参考时），储能出力置 0，参考机组承担平衡 | `STORAGE_EXHAUSTED_GENSET_TAKEOVER`（留痕）；`STORAGE_EXHAUSTED_BLACKOUT` 增加 `reason`；停算码 `STORAGE_EXHAUSTED_TRANSFER_UNRESOLVED` 只用于缺可达范围或规则关闭 |
| V1.8 | 机组平衡 | 随自动接管实施 | `runtime.genset_takeover` | 孤网中 `supply.balanceBy` 可为参考机组；功率变化先由参考机组承担，再按可调余量从大到小分给其他在线机组，不越出可达范围 | — |
| V1.8 | 柴发黑启动 | 与 F04 一并列入扩展阶段 | `phase1.source_scope` | 无 | — |
| V1.7 | 宿主许可时效 | 简化处理 | K11 定义；增加 `runtime.recovery_validity` | `frame.recovery.validUntilMin` 适用于同帧各项事实，只在 D 中核对，过期视为未上报；有效期随检查点保存 | `RECOVERY_FACT_EXPIRED`（留痕） |

### 4.2 实施中的工程判断

已确认：

- **入孤网阈值规则同样用于 SOC_shed 与 SOC_start。** 入孤网时已低于减载阈值，即走 L01 的 SOC 分支；已低于启机阈值，即按 K13 申请启机。
- **每次由 G 进入 I 都重新武装门闩。** 包括上一次孤网中已消耗边沿、回到 G 后 SOC 尚未回升到复位点的情形。
- **T_stab 只核对本侧合闸。** 公网经已合的 PCC 直接给死母线复电（上游重合闸）时，不核对。
- **SOC_isl、T_stab 与调度许可不满足时停算。** 这三项都是计划操作的许可条件，输入却报告操作已完成，属于方案与许可矛盾。
- **交换功率越限只记录、不停算。** 它是持续运行约束，年度推演不应停在第一次越限。

随第 4.1 节的决定实施的细节：

- **`gridStableMin` 不设默认值**，以免三份原样算例失去原有结果。
- **瞬时样本沿用触发帧的 `facts.f03Ready`**，二者属同一时刻。
- **并网态到预留下限后由公网补足。** 这时不停算，因为预留保护在物理上就是一个控制动作；只有平衡源就是该储能、无法交给公网时才停算。
- **计划离网前的 5% 预调只记提示。** GB/T 33589-2026 第 10.3.2 条的措辞为“宜”。
- **重试次数按同一次停电统计。** 由 G 或 I 新失电时清零，恢复带电时清零。

V1.7 简化处理中的取舍：

- **只吸附到自然边界，容差 1e-9 min。** 与引擎原有的同刻判定容差一致。不对解析时刻做通用舍入：向前舍入会使阈值下穿在长时间推演中可能晚一个区间才被识别。
- **储能耗尽按 M05 而非 M11。** M11 专指 SOC_bs 预留保护下的受控停机；储能降到下限后由 PCS 低 SOC 或欠压保护停止输出，本岛失去唯一电源，属物理失电。规则表 `soc_policy.enforcement` 原有“明确物理无解后执行 M05”的表述，V1.7 只是由引擎派生该事实。
- **只处理平衡储能，有在线机组时不自动判 F03。** 非平衡储能的计划放电越过下限属调度输入问题，仍以 `ENERGY_BOUNDARY` 停算。在线机组能否承接全部负荷取决于容量与动态过程，回放器不猜测。
- **有效期不设默认值。** 没有标准依据；设默认值还会改变已有结果。只在 D 中核对，因为恢复类事实只在 D 中使用，进入 D 时整体替换。

V1.8 自动接管中的取舍：

- **可达出力取 `unitRanges.maxMW`。** 这是宿主给出的“本断面可达出力”，已计入当前无功与机组状态，失网接管校核也用它；不另设额定容量参数。缺这项数据时不猜测，仍停算。
- **沿用 F03，不新增转换。** 规则表中 F03 本来就定义为“IEG 中储能失去参考资格或到达受保护 SOC_bs，已在线机组满足 K14 且可连续接替”。V1.8 只是把 K14 简化为稳态容量判定，由引擎派生 F03。
- **参考机组与分摊次序。** 参考机组取可达出力最大者。功率变化先给参考机组，再按可调余量分给其他机组，近似调速器下垂分配；不模拟实际下垂特性。
- **规则默认开启。** 只在实际用到时，把 `gensetTakeover.enabled` 和 `reserveRatio` 的默认值列入 `parameterDefaults`，因此三份原样算例的输出不变。
- **只用于储能耗尽。** SOC_bs 下穿时在线机组能否接管（`GENSET_TRANSFER_UNRESOLVED`）仍须宿主给出 `f03Ready`，本次未套用该规则。

### 4.3 模型文件

| 文件 | SHA-256 |
| --- | --- |
| `engine/model/TR4_V1_8.scxml` | `e59b57fd65c203379e2d6acfc03d60341e3a2bab82a5a678a743c975f3781a72` |
| `engine/model/transition_rules.json`（版本 1.8） | `ca9f835c089349a19cd98a2076e3c20a94df0f1ce4f4f2ae6540fb1650366e3f` |
| `engine/model/TR4_V1_8.scxml.json`（预编译 AST） | `04a15f153ac7c5ba642c7c9f655521c127e6d0bc7dce4615ee15b8d8ff0a62b6` |

- V1.2 原件保存在 `history/ems/算例/运行依赖/`，SHA-256 与原 EMS 参考包一致。
- V1.3～V1.7 各版文件可从 Git 历史中取得。各版改动在规则表 `revision_notes` 中逐条记录。

## 5 新增参数、输出与验算

### 5.1 参数（输入）

| 参数 | 单位与取值 | 默认值及性质 | 作用 | 版本 |
| --- | --- | --- | --- | --- |
| `config.soc.isl` | SOC 比例，(minMWh/baseMWh, maxMWh/baseMWh]；启用 SOC_bs 时须 > `soc.bs` | 无；启用 SOC_bs 的项目做计划离网时必填 | K15 的计划离网 SOC 门槛 | V1.3 |
| `config.gridStableMin` | min，≥0，仅并离网且可识别 PCC 的项目 | 无（不核对） | K05 的 T_stab | V1.3 |
| `facts.gridAvailable` | 布尔 | — | 无 PCC 退出记录的失网之后，标记公网侧恢复可用的时刻 | V1.3 |
| `config.blackstart.maxDurationMin` | min，>0 | 无（不限） | 黑启动总时长上限 | V1.3 |
| `steps[].entry_timeout_s` | s，>0 | 无（不限） | 步骤入口前提时限 | V1.3 |
| `steps[].check_timeout_s` | s，≥0 | 无（持续等待）；取 0 等同 V1.2 的“校核须在保持到期时刻同时送达” | 步骤校核回传时限 | V1.3 |
| `config.dispatchPermitRequired` | 布尔，仅并离网项目 | false；10(6)～35 kV 并网的项目应设为 true | 开启调度逐次许可核对 | V1.4 |
| `facts.dispatchPermit` | `{id, rule, grantedAtMin, validUntilMin?}` | — | 放在 M02、M04、M06、M10 的提交帧 | V1.4 |
| `config.pcc.renewableInstalledMW` | MW，≥0；按供电协议或接入批复中的交流侧额定功率计（V1.7） | 无；未直接给出 `maxExportMW` 时必填 | 最大上网功率的基数 | V1.5 |
| `config.pcc.contractedCapacityMVA` | MVA，≥0 | 无；未直接给出 `maxImportMW` 时必填 | 最大下网功率的基数（报装容量，视在功率） | V1.6 |
| `config.pcc.maxExportRatio`、`maxImportRatio` | 比例，≥0 | 0.2，项目默认值（可调） | 限值 = 比例 × 基数 | V1.5 |
| `config.pcc.importPowerFactor` | (0, 1] | 1.0，典型值（工程假设） | 报装容量折算为有功 | V1.6 |
| `config.pcc.maxExportMW`、`maxImportMW` | MW，≥0 | 无；给出时替代对应方向的比例计算 | 例如直接采用供电协议值 | V1.5 |
| `config.pcc.islandPreadjustRatio` | 比例 | 0.05，标准值（GB/T 33589-2026 第 10.3.2 条） | 计划离网前的交换功率预调限值 | V1.5 |
| `config.blackstart.requiredPvMW` | MW | 无；给出时 K16 按定值（V1.5 前为必填） | K16 定值门槛 | V1.5 |
| `config.blackstart.minChargeMW` | MW，≥0 | 无；未给出时按预算充回计算 | K16 的最小充电功率 | V1.5 |
| `config.blackstart.rechargeHours` | h，>0 | 4，典型值（工程假设） | 最小充电功率 = 预算 ／（充电效率 × 时长） | V1.5 |
| `config.blackstart.retry.minIntervalMin` | min，≥0 | 10，典型值（工程假设） | M09 后再次 M07 的最小间隔 | V1.5 |
| `config.blackstart.retry.maxAttempts` | 正整数 | 3，典型值（工程假设） | 同一次停电内的黑启动尝试上限 | V1.5 |
| `recovery.blackstartRetryReset` | 布尔 | — | 运行人员复位，清零尝试次数与间隔 | V1.5 |
| `config.gensetTakeover.enabled` | 布尔 | true，项目默认值（用户确认），实际用到时列入 `parameterDefaults` | 平衡储能耗尽且有在线机组时自动判定接管 | V1.8 |
| `config.gensetTakeover.reserveRatio` | 比例，≥0 | 0，项目默认值 | 接管所需的旋转备用裕度：可达出力 ≥ (1 + r) × 所需出力 | V1.8 |
| `supply.balanceBy` | `grid`、储能编号，或孤网的参考机组编号（V1.8） | — | 平衡源；为机组时按第 4.1 节的次序在各机组间分摊 | V1.8 扩展 |
| `recovery.validUntilMin` | min，不早于本帧时刻 | 无（长期有效，直至被覆盖或再次进入 D） | 同帧上报的恢复类事实的有效期；该时刻本身仍有效 | V1.7 |

此外，配置了黑启动的项目必须设置 `soc.bs`（V1.5）。

### 5.2 输出

**停算码。** 遇到下列情况时，`status=unresolved`，`stop.code` 取下列值，并给出已核截止时刻：

| 停算码 | 含义 | 版本 |
| --- | --- | --- |
| `PCC_MODE_MISMATCH`（`detail.mode="B"`） | 黑启动时 PCC 未分闸 | v0.1 修复 |
| `GRID_LOSS_TRANSFER_UNRESOLVED`、`GENSET_TRANSFER_UNRESOLVED`、`REFERENCE_SOURCE_LOST` | 失网接管未知；储备边沿处柴发接管未知；孤网参考源失效且无接管或失电事实 | v0.1 修复 |
| `BLACKSTART_EXIT_CONFLICT` | 项目不允许中止黑启动，而同帧报失败与公网复电 | v0.1 修复，V1.3 缩小范围 |
| `UNKNOWN_CHECK_TIMEOUT` | 步骤校核超时 | V1.3 |
| `PLAN_ISLAND_SOC_INSUFFICIENT`、`PLAN_ISLAND_SOC_UNKNOWN`、`SOC_ISL_REQUIRED` | 计划离网的 SOC 不满足、不可得或未配置门槛 | V1.3 |
| `GRID_STABLE_TIME_NOT_MET`、`GRID_STABLE_TIME_UNKNOWN` | 合上 PCC 时公网侧稳定时间不足或起算时刻未知 | V1.3 |
| `DISPATCH_PERMIT_REQUIRED`、`_SCOPE_MISMATCH`、`_NOT_YET_GRANTED`、`_EXPIRED`、`_REUSED` | 调度许可缺失、适用转换不符、尚未下达、过期、重复使用 | V1.4 |
| `BLACKSTART_RESERVE_FLOOR` | 并网态预留已到下限，平衡源仍为该储能 | V1.5 |
| `STORAGE_EXHAUSTED_TRANSFER_UNRESOLVED` | 孤网中平衡储能已到放电下限，在线机组能否接管未知。V1.8 起只在任一在线机组缺可达范围（`detail.missingUnitRanges`）或规则关闭（`detail.takeoverRule = "disabled"`）时出现 | V1.7、V1.8 |

**留痕。** 写入 `findings`，推演继续：

| 留痕码 | 含义 | 版本 |
| --- | --- | --- |
| `BLACKSTART_PERMIT_INVALIDATED` | 黑启动储能退出，K11 作废 | v0.1 |
| `BLACKSTART_WAITING` | M07 未提交的原因：`GRID_RESTORE_PRIORITY`、`K16_WINDOW_PENDING`、`BLACKSTART_RESERVE_INSUFFICIENT`，以及 V1.5 增加的 `RETRY_INTERVAL_PENDING`、`RETRY_LIMIT_REACHED` | v0.1、V1.5 |
| `SOC_SHED_EDGE_UNACTED` | SOC_shed 下穿未处置 | v0.1 |
| `FEEDBACK_FOR_OTHER_STEP`、`CHECK_BEFORE_HOLD_EXPIRY` | 非本步回传；保持未到期的校核 | v0.1 |
| `BLACKSTART_RESERVE_HELD` | 并网态到预留下限，停止计划放电，由公网补足 | V1.5 |
| `PCC_IMPORT_LIMIT_EXCEEDED`、`PCC_EXPORT_LIMIT_EXCEEDED` | 交换功率越限时段开始 | V1.5 |
| `PLAN_ISLAND_EXCHANGE_NOT_PREADJUSTED` | 计划离网前交换功率未预调至 5% 以内 | V1.5 |
| `K16_THRESHOLD_BELOW_ESSENTIAL_LOAD` | K16 定值低于必保负荷 | V1.5 |
| `BLACKSTART_RETRY_RESET` | 运行人员复位重试计数 | V1.5 |
| `STORAGE_EXHAUSTED_BLACKOUT` | 平衡储能到放电下限，派生 M05；`detail` 含 `floorBasis`（`SOC_bs` 或 `minMWh`）、`reserveRelease`，以及 `reason`：`NO_ONLINE_UNIT` 或 `UNIT_CAPACITY_INSUFFICIENT`（V1.8，另列可达出力与所需出力） | V1.7、V1.8 |
| `STORAGE_EXHAUSTED_GENSET_TAKEOVER` | 在线机组可达出力足够，派生 F03 接管；`detail` 列出参考机组、可达出力、所需出力和接管后的机组出力 | V1.8 |
| `RECOVERY_FACT_EXPIRED` | 恢复类事实超过 `validUntilMin`，视为未上报 | V1.7 |

**结果字段。**

| 字段 | 内容 |
| --- | --- |
| `steps[].reason` | 增加 `WAIT_CHECK`、`ENTRY_TIMEOUT`、`BLACKSTART_TIMEOUT` |
| 转换记录的 `dispatchPermit` | 提交该转换时使用的调度许可（V1.4） |
| `result.pccExchange` | 限值及其基数、`status`（`compliant`／`violated`）、同向连续越限时段 `episodes` 与合计（V1.5） |
| `result.parameterDefaults` | 本次运行实际采用的默认值；`basis` 为 `standard`、`project_default` 或 `typical_assumption`（V1.5） |
| 转换记录的 `eventId` | 引擎派生的 M05（V1.7）和 F03（V1.8）为 `storage-exhausted@<分钟>`，与 V1.3 的 `soc-instant@<分钟>` 同理 |

### 5.3 假设与适用范围

- **SOC 口径。** 沿用引擎现有口径：SOC 为能量与 `baseMWh` 之比，参考组 SOC 取 `soc.ids` 中可用储能的最小值，区间内功率恒定。
- **并网态预留的作用范围。** 只作用于参考组储能；直流辅电仍按本机截止值单列。
- **交换功率核对。** 按公网有功的区间平均值核对，下网为正、上网为负，不含无功与功率因数要求（GB/T 33589-2026 第 6.1 条）。报装容量是视在功率，按 `importPowerFactor` 折算为有功。第 6.1 条要求 10(6)～35 kV 并网点功率因数在 0.98（超前）～0.98（滞后）范围内可调，所以取 1.0 与取 0.98 最多相差 2%。
- **T_stab 的起算。** 以 PCC 退出原因全部解除为准，因此宿主须用 X01／X04 或 `facts.gridAvailable` 表达公网侧的不可用与恢复。
- **新能源装机容量。** 取交流侧额定功率（MW），与供电协议或接入批复一致。光伏直流侧峰值功率（MWp）按容配比高于交流额定功率，不能直接代入（V1.7）。
- **解析时刻。** 与自然边界相差不足 1e-9 min 的已吸附；其余保留浮点原值，例如 24.999999999999993 min，展示时宜按 1e-6 min 舍入。宿主在舍入后的时刻放置事件时，引擎按原有规则在 1e-9 min 内与解析边界合并（V1.7）。
- **典型值的适用阶段。** 典型值只适用于尚无项目参数的方案阶段。项目参数确定后在配置中给出，`parameterDefaults` 中就不再出现对应条目。

### 5.4 取值公式

- SOC_isl ≥ SOC_bs + P_isl·T_bridge／(60·η_dis·E_base) + δ_SOC。各量含义如下：
  - P_isl：计划孤网后由储能承担的净有功（MW）。
  - T_bridge：孤网运行到不再依赖储能预留之前需要桥接的时长（min），例如柴发启动、暖机、并机和转带的时间之和。
  - η_dis：放电效率。
  - E_base：SOC 能量基准（MWh）。
  - δ_SOC：SOC 测量与估算裕度。
- T_bs,max ≤ 60·E_budget／P̄_BS（min）。E_budget 为 `blackstart.budgetMWh`，P̄_BS 为黑启动期间黑启动储能的平均交流放电与直流辅电之和（MW）。这与 GB/T 47850-2026 第 5 条 b)“黑启动电源容量满足启动时长需求”一致。
- P_exp,max = k_exp × P_RE,inst；P_imp,max = k_imp × S_contract × cosφ。k_exp、k_imp 默认 0.2，cosφ 默认 1.0。
- 转离网预调限值 = 0.05 × max(P_exp,max, P_imp,max)。
- P_K16 = P_ess,need + P_ch,min，其中 P_ch,min = E_budget ／ (η_ch × T_rch)，T_rch 默认 4 h。
- 储能耗尽时的自动接管（V1.8）：P_req = ΣP_DG,now + P_ESS；ΣP_DG,max ≥ (1 + r) × P_req 时 F03，否则 M05。P_DG,max 取 `unitRanges.maxMW`，r 为 `reserveRatio`，默认 0。

### 5.5 验算案例

数值均为合成示例，不代表工程取值；每个案例对应 `tests/rules.test.cjs` 中的测试。

| 项 | 输入 | 计算 | 结果 |
| --- | --- | --- | --- |
| SOC_isl | SOC_bs 0.20；P_isl 1.1 MW；T_bridge 5 min；η_dis 1.0；E_base 2 MWh；δ_SOC 0.02 | 0.20 + 1.1×5／(60×1.0×2) + 0.02 | 0.2658，取 0.27 |
| T_bs,max | 黑启动示例：E_budget 0.1 MWh，第 2 步起辅电 0.2 MW | 60 × 0.1 ／ 0.2 | ≤ 30 min；示例 B 实际驻留 3.5 min。取 3 min 时第 5.0 分钟转 M09；取 3.5 min 时末步恰在第 5.5 分钟完成 |
| T_stab | 黑启动示例：第 11 分钟同帧解除 PCC 退出并合闸；`gridStableMin` 取 5 | 可用起点 11，最早合闸 16 | 以 `GRID_STABLE_TIME_NOT_MET` 停算；退出解除提前到第 6 分钟后，第 11 分钟 M04 提交 |
| 交换功率限值 | P_RE,inst 2 MW，S_contract 1.1 MVA，比例 0.2，cosφ 1.0；全时段由公网供 1.1 MW 负荷 | P_exp,max = 0.4 MW；P_imp,max = 0.22 MW；越限 0.88 MW × 0.5 h | 越限时段 0～30 min，越限电量 0.44 MWh。cosφ 取 0.98 时 P_imp,max = 0.2156 MW |
| 转离网预调 | 同上，`maxImportRatio` 取 1 | 0.05 × max(0.4, 1.1) | 0.055 MW；离网前一区间下网 1.1 MW，记提示 |
| K16 门槛 | 必保负荷 0.4 MW，E_budget 0.1 MWh，η_ch 1.0，T_rch 4 h | 0.4 + 0.1／(1.0 × 4) | 0.425 MW；光伏 0.5 MW 时第 17 分钟 M07，0.42 MW 时保持 D |
| 黑启动重试 | 第 2.5 分钟 M09，最小间隔 10 min | 2.5 + 10 | 第 12.5 分钟再次 M07；上限为 1 次时停在 D，复位后第 4 分钟 M07 |
| 并网态预留 | SOC 0.25，SOC_bs 0.20，E_base 1 MWh，计划放电 0.6 MW | (0.25 − 0.20) × 60 ／ 0.6 | 第 5 分钟到下限，此后公网补足 0.6 MW；平衡源为该储能时以 `BLACKSTART_RESERVE_FLOOR` 停算 |
| 浮点吸附 | SOC 0.30，E_base 1 MWh，负荷 0.8 MW；柴发带 0.2 MW 至第 2 分钟跳闸；SOC_bs 0.20，终点 8 min | 2 + (0.28 − 0.20) × 60 ／ 0.8 | 恰为第 8 分钟。V1.6 算得 7.9999999999999964，多出 3.6×10⁻¹⁵ min 的 D 区间与 4.7×10⁻¹⁷ MWh 缺供；V1.7 在第 8 分钟提交 M11，缺供量为 0 |
| 储备放宽后耗尽 | SOC 0.30，minMWh 0.05，E_base 1 MWh，负荷 0.6 MW，第 1 分钟获准放宽，终点 30 min | (0.30 − 0.05) × 60 ／ 0.6 | 第 25 分钟派生 M05 转 D；缺供 0.6 × 5／60 = 0.05 MWh。柴发在线带 0.1 MW 时第 30 分钟到下限，以 `STORAGE_EXHAUSTED_TRANSFER_UNRESOLVED` 停算 |
| 未启用预留保护 | 并离网项目，1.6 MWh，minMWh 0.1，负荷 1.1 MW，第 2 分钟失网；SOC_shed 0.25 自动减载 0.2 MW | 2 + (1.6 − 0.5) × 60 ／ 1.1；62 + (0.5 − 0.1) × 60 ／ 0.9 | 第 62 分钟减载，第 88.67 分钟派生 M05 |
| 自动接管 | 储能放宽后 30 min 到 minMWh；DG9 带 0.1 MW，储能放 0.5 MW；第 40 分钟负荷升至 0.65 MW | P_req = 0.1 + 0.5 = 0.6 MW | maxMW 1.0：第 30 分钟 F03，DG9 出力 0.6 MW，第 40 分钟起 0.65 MW，无缺供；maxMW 0.5：第 30 分钟 M05；maxMW 0.65 且 r = 0.2：0.65 < 0.72，M05 |
| 多机分摊 | DG1、DG9 各带 0.05 MW，可达范围 0.05～0.4 与 0.05～0.5 MW；负荷 0.6 MW，第 40 分钟 +0.05 MW，第 45 分钟降至 0.1 MW | 参考机组取 DG9；先补满 DG9，再给 DG1 | 第 30 分钟 DG1／DG9 = 0.1／0.5 MW；第 40 分钟 0.15／0.5 MW；第 45 分钟 0.05／0.05 MW |
| 恢复类事实有效期 | 第 12 分钟上报 K11 与光伏 0.5 MW，K16 窗口 5 min | 窗口到期为第 17 分钟 | `validUntilMin` 取 17：第 17 分钟 M07；取 15：第 17 分钟记 `RECOVERY_FACT_EXPIRED`，保持 D；第 20 分钟重新上报后第 25 分钟 M07 |

## 6 标准依据

核实程度分四级：

- **原文已读**：读到条文原文或全文转载。
- **转引原文**：第三方文件逐字引用了条文。
- **二手**：只有搜索摘录或转述。
- **未核实**：未找到可读的条文。

### 6.1 GB/T 33589-2026《微电网接入电力系统技术规定》

2026-11-01 实施，代替 GB/T 33589-2017；原文已读。适用于 35 kV 及以下电压等级并网的新建、改（扩）建并网型微电网的接入、调试和运行（第 1 章）。

| 条款 | 要求 | 模型对应 |
| --- | --- | --- |
| 3.3 | 并网点：有升压站的指升压站高压侧母线或节点；无升压站的指与外部电网交换功率的汇总点 | `pccSwitchId` 及串联隔离开关 |
| 3.4、3.5、5.1 | 交换有功不超过最大上网功率和最大下网功率 | V1.5／V1.6：`config.pcc` 逐区间核对 |
| 6.1 | 10(6)～35 kV 并网点功率因数在 0.98（超前）～0.98（滞后）范围内可调 | 报装容量折算有功的依据（V1.6） |
| 7.2 表 1 | 并网点频率低于 49.5 Hz：减少下网有功并尽可能发出有功，或切换为离网；49.5～50.2 Hz：连续运行；高于 50.2 Hz：停止上网并尽可能吸收有功，或切换为离网 | 宿主判定后作为 M01 的失网事实上报 |
| 8.2 | 10(6)～35 kV 并网点安装易操作、可闭锁、具有明显开断点、带接地功能、可开断故障电流的开断设备 | PCC 与 `pccIsolationIds` 的建模口径 |
| 10.1.1 | 10(6)～35 kV 微电网的并网启动应经电力调度机构允许 | V1.4：M06 |
| 10.1.2 | 380 V 微电网启动前检测并网点电压和频率：a) 正常启动时满足 GB/T 12325、GB/T 15945；b) 故障后重启时至少连续 1 min 满足 | 380 V 项目的 `gridStableMin` ≥ 1 min |
| 10.1.3 | 停运的微电网可依托外部电网或内部分布式电源进行黑启动 | 分别对应 M06 与 M07 |
| 10.1.4 | 并网启动过程中交换有功不超过最大上网、最大下网功率 | V1.5：逐区间核对覆盖 M06 后的复电过程 |
| 10.2.1 | 10(6)～35 kV 微电网由离网转并网，应经调度允许后执行并网操作 | V1.4：M04、M10 |
| 10.2.2 | 配置自动同期装置或具备自动同期功能；并网点电网侧频率、电压合格后方可启动并网操作，压差、频差、相角差满足 GB/T 14285 同期条件后方可并网 | K06（宿主），X03 的 `resyncPermits.sync` |
| 10.3.1 | 10(6)～35 kV 微电网由并网转离网，应经调度允许后执行离网操作 | V1.4：M02 |
| 10.3.2 | 转离网时，宜先将并网点交换有功降至最大交换功率（最大上网与最大下网功率中的较大值）的 5% 以内 | V1.5：超过时记 `PLAN_ISLAND_EXCHANGE_NOT_PREADJUSTED`，不停算 |
| 10.3.3 | 并网点电压、频率或电能质量越出第 7 章范围时，可非计划性切换至离网并断开并网点开关 | M01，不需调度许可 |
| 11.5 | 具备孤岛快速检测能力，检测到孤岛时应立即断开并网点开关 | M01 与 I 态的 PCC 分闸核对 |
| 13.4 | 10(6)～35 kV 微电网实时上送并网点电压电流、交换有功无功与电量、并网开关状态与运行状态、最大可调能力 | 回放输出的对应字段可作为上送口径的离线核对 |

### 6.2 GB/T 47850-2026《微电网黑启动技术规范》

2027-08-01 实施；原文已读。适用于 35 kV 及以下电压等级交流微电网的黑启动（第 1 章）。

| 条款 | 要求 | 模型对应 |
| --- | --- | --- |
| 3.1、3.2 | 黑启动指全部停电后依靠黑启动电源恢复分布式电源与负荷；黑启动电源须具备自启动和电压、频率构建能力 | B 态与 `blackstart.storageId` |
| 4.1、6.4.2、7.4.2 | 黑启动完成后，可依据调度要求向并网联络线充电：接收调度指令，确认并网点电压、频率合格，合上并网开关 | 不支持（本项目无此需求） |
| 4.2 | 黑启动前制定黑启动方案与应急预案 | `blackstart.steps` 步骤表 |
| 4.3 | 正常运行期间，黑启动电源应预留黑启动所需能量 | I 态由 SOC_bs 与 M11 保护；V1.5 起 G 态同样执行 SOC_bs 放电下限 |
| 4.4 | 出现危及人身和设备安全的异常时应立即中止黑启动 | M09（含 V1.3 的超时） |
| 5 a)～e) | 黑启动电源的功率、容量（启动时长）、承受冲击、辅助电源（不间断电源、蓄电池或自取电）、手动或通信指令自启动 | `budgetMWh`、`maxDurationMin`、直流辅电截止值；冲击属动态校核 |
| 6.2.2 | 黑启动电源启动后宜优先恢复监控系统、操作回路等控制电源 | 示例第 2 步“辅电恢复” |
| 6.4.1 | 分布式电源启动后优先恢复重要负荷 | 步骤表中的 `service` 次序 |
| 7.1 b)、c) | 黑启动前确认并网点开关已分闸；黑启动路径中开关均已分闸，微电网处于全黑状态 | 第 3 节第 1 项：M07 与 B 态核对 PCC 分闸 |
| 7.2.1、7.2.4 | 黑启动电源启动前退出相关保护，启动后恢复 | 宜作为步骤表中的一项校核，当前由宿主负责 |

### 6.3 其他来源

| 体系 | 文件 | 条款 | 要求 | 核实程度 |
| --- | --- | --- | --- | --- |
| 国网企标 | 《分布式电源接入电网技术规定》2014 修订版（据前言推断为 Q/GDW 1480-2015） | 6.4、10.4 | 380 V 并网延时大于 20 s，由调度给定；10(6)～35 kV 恢复并网经调度允许；防孤岛不大于 2 s，与线路重合闸、安全自动装置配合 | 原文已读（全文转载） |
| 国标 | GB/T 43526-2023（用户侧储能接入配电网） | 第 9、10 章 | 10(6) kV 恢复并网经调度允许；380 V 延时大于 20 s；非计划孤岛 2 s 内断开 | 二手 |
| 国标 | GB/T 44114-2024、GB/T 29319-2024、GB/T 44112-2024 | — | 低压延时大于 20 s；10(6) kV 按调度指令或安排恢复；防孤岛不大于 2 s | 二手 |
| 国标 | GB/T 33593-2017（GB/T 33593-2026 于 2027-02-01 实施） | 第 6 章、9.5 | 重新并网设置延时或经调度许可；防孤岛不大于 2 s | 二手 |
| 国标 | GB/T 34930-2017（修订计划在批准中） | 第 7 章 | 并／离网转换控制 | 未核实 |
| IEC | IEC 61727:2004 Ed.2.0 | 5.1、5.3、5.4 | 不得向已失电的配电线路送电；失去电网后 2 s 内停止送电；电网恢复后 20 s～5 min 内不得送电 | 转引原文 |
| IEC | IEC TS 62786-1:2023、IEC TS 62898-2:2018＋AMD1:2023 | — | 重连观察时间、模式转换与同期重合的具体要求未读到 | 未核实 |

### 6.4 对本模型的含义

以下是工程推断，不是标准原文。

- **35 kV 接入（本项目）。** 并网启动、离网转并网、计划离网都以调度逐次许可为准，GB/T 33589-2026 没有规定固定的 T_stab。应开启 `dispatchPermitRequired`；`gridStableMin` 只在调度或运行规程另有要求时配置，作为本地必要条件。
- **380 V 接入。** 故障后重启须连续 1 min 合格（GB/T 33589-2026 第 10.1.2 条 b），IEC 61727 第 5.4 条为 20 s～5 min，两者共同满足的区间为 1～5 min。国网企标“大于 20 s”的要求被这 1 min 覆盖。
- **黑启动与反送电。** GB/T 47850-2026 第 7.1 条 b) 与 IEC 61727 第 5.1 条共同支持“B 态须 PCC 分闸”。例外是第 7.4.2 条的联络线充电，本项目不需要，模型不支持。
- **防孤岛。** GB/T 33589-2026 第 11.5 条只要求检测到孤岛即断开，没有给出时间；其他文件为不大于 2 s，并须与线路重合闸配合。这属于保护整定，应在保护专业的整定计算中核对，不在分钟级回放中判定。
- **交换功率限值的量级。** 下网上限只有报装容量的 20%，夜间无光伏时，超出部分的负荷须由储能或柴发承担。储能的能量配置应按夜间电量缺口核算，不能只看功率。上网上限同理：超出新能源装机 20% 的富余出力，只能储存或弃掉。

### 6.5 版本提醒

- GB/T 47850-2026 于 2027-08-01 实施，本次作为设计依据提前采用。
- GB/T 33593-2026 与 GB/T 33592-2026 于 2027-02-01 实施，届时应复核第 6.3 节中引用 GB/T 33593-2017 的条目。
- 调研认为 GB/T 43526-2023（用户侧）比 GB/T 36547-2024（接入公用电网的储能电站）更贴近矿区储能，需结合产权分界和接入方式确认。

## 7 规则覆盖与测试

| 统计范围 | 修订前 | 定稿 |
| --- | ---: | ---: |
| 自动测试 | 13 | 64 |
| 三份原样算例实际提交的已启用规则 | 18／36 | 18／36 |
| 三份算例加合成用例实际提交的已启用规则 | — | 36／36 |

覆盖只统计“至少实际提交一次”，不代表守卫的所有组合都已验证。三份原样算例未触发的 18 条规则，由 `tests/rules.test.cjs` 中的合成算例覆盖：

| 规则 | 合成用例（`scenarios.*`） |
| --- | --- |
| M02 | `plannedIslanding`；另有负向变体：PCC 未分闸时停算 |
| M05 | `physicalBlackout`、`exhaustedSheddingBlackout` |
| M06 | `deadBusGridRestore` |
| M09 | `blackstartFailureAndRetry`，失败后须重新上报 K11 才能再次 M07 |
| M10 | `abortBlackstartToGrid` |
| M11 | `controlledShutdown`、`restoreWindowBlackstart`、`automaticSocShed` |
| F02、F03、F05、F06 | `lastGensetNormalStop`、`gensetTakeoverAndBack`、`gridParallelGenset` |
| U08、U09、U10 | `gensetTripAndRestart` |
| X02 | `automaticTransfer` |
| L01～L04 | `exhaustedSheddingBlackout`（容量减载）、`automaticSocShed`（SOC 减载）、`deadBusGridRestore`、`restoreTimerReset` |

新增测试的分布：

| 来源 | 测试数 | 内容 |
| --- | ---: | --- |
| v0.1 引擎修复 | 26 | 未覆盖规则的正向用例，以及第 3 节 9 项修复的回归测试 |
| V1.3 | 10 | 入孤网阈值（含 SCXML 层瞬时样本）、SOC_isl、B 出口次序、黑启动时限、T_stab、检查点保存公网可用时刻 |
| V1.4 | 3 | 调度许可的缺失、适用转换、时效和重复使用，以及各转换的许可要求 |
| V1.5／V1.6 | 5 | 并网态预留、交换功率限值（含报装容量折算）、转离网预调、K16 门槛、黑启动重试 |
| V1.7 | 4 | 浮点吸附；储能耗尽派生 M05（储备放宽、有在线机组停算、未启用预留保护三种情形）；恢复类事实有效期（含检查点续算与无效输入） |
| V1.8 | 3 | 自动接管（含负荷变化由参考机组平衡、默认值留痕、检查点续算）；可达出力不足、备用裕度、缺可达范围与规则关闭；多机分摊 |

按新增时的版本统计。v0.1 中 B 出口冲突的用例在 V1.3 改写，测试名带 `V1.3:` 前缀，仍计入 v0.1。另外两个测试文件共 13 项，未改动。V1.7 的 4 项测试均已确认在 V1.6 引擎上失败，V1.8 的 3 项均已确认在 V1.7 引擎上失败。

## 8 不支持、预留、剩余限制与扩展计划

| 类别 | 事项 | 现状与建议 |
| --- | --- | --- |
| 不支持 | 黑启动后向并网联络线充电（GB/T 47850-2026 第 7.4.2 条） | 本项目确认无此需求；I 态 PCC 合位仍以 `PCC_MODE_MISMATCH` 停算 |
| 预留 | IG 态参考机组跳闸后由储能构网接管（IG→IE） | 首期不调度，以 `REFERENCE_SOURCE_LOST` 停算。PCS 能否从跟网切到构网属于设备能力，需要动态校核证据，适合与 F04 一起放到扩展阶段 |
| 待项目参数 | K16 充回时长、黑启动重试间隔与次数、报装容量折算功率因数 | 典型值见第 5.1 节；确定后在配置中给出 |
| 已处理（V1.7） | 新能源装机容量口径 | 按交流侧额定功率（MW）计，已写入规则表与参数说明 |
| 已处理（V1.7） | 浮点时刻 | 原现象：合成例出现 7.9999999999999964 min 的转换时刻、约 3.6×10⁻¹⁵ min 的退化区间和 4.7×10⁻¹⁷ MWh 的缺供残差，宿主以 `physicalENSMWh === 0` 判定无缺供会误报。现按第 4.1 节吸附到相邻自然边界，三份原样算例的区间划分未变 |
| 已处理（V1.7） | 储备耗尽没有出口 | 原现象：储备放宽后 SOC 降到 minMWh，只能以 `ENERGY_BOUNDARY` 停算。现派生 M05 转入 D；未启用预留保护的并离网项目同样适用。阶段一联调的 S3 远景重载曾在第 20,637.655 分钟因此停算（见 `history/integration/README.md`） |
| 已处理（V1.7） | 宿主许可没有时效 | 原现象：`recovery.k11Other`、`gridRestorePriority` 等上报后一直有效。现可带 `validUntilMin` |
| 剩余限制 | 解析时刻的浮点尾数 | 不在自然边界附近的解析时刻仍可能为 24.999999999999993 一类的值，只影响展示，宜在输出端按 1e-6 min 舍入 |
| 剩余限制 | 非平衡储能越下限 | 计划给定的放电功率越过非平衡储能的下限时，仍以 `ENERGY_BOUNDARY` 停算。宜由宿主按可用能量安排计划，或改为由平衡储能承担 |
| 已处理（V1.8） | 有在线机组时的接管判断 | 按在线机组可达出力自动判定 F03 或 M05；缺可达范围或规则关闭时仍停算 |
| 剩余限制 | 自动接管只核稳态容量 | 不核突加负荷时的频率、电压瞬态和机组带载能力。机组的突加负荷能力可参照 ISO 8528-5 的性能等级（版本以项目采用为准，本次未核原文）。储能原放电功率占机组容量比例较大时，应以动态仿真确认，必要时设 `reserveRatio`，或由宿主直接给出 F03 或 `physicalBlackout` |
| 剩余限制 | SOC_bs 下穿时的接管 | 受保护 SOC_bs 下穿时机组在线而 `f03Ready` 未知，仍以 `GENSET_TRANSFER_UNRESOLVED` 停算，V1.8 规则未覆盖 |
| 列入扩展阶段 | 储能耗尽后的恢复路径 | 储能耗尽转入 D 后，黑启动储能能量通常已低于预算，M07 不成立；首期没有柴发黑启动路径，只能等公网复电（M06），纯离网项目会一直停留在 D，缺供量照常累计。柴发黑启动与 F04 一并列入扩展阶段，见第 8.1 节。**V1.10 已实现柴发黑启动（第 12 节），本项限制解除** |
| 剩余限制 | 有效期不设默认值 | 宿主不给 `validUntilMin` 时，恢复类事实仍长期有效。建议宿主对 K11 与复电优先级总是给出有效期 |

### 8.1 扩展阶段计划：柴发黑启动与 F04

本节为 V1.8 定稿时的计划。其中柴发黑启动已在 V1.10 实现（第 12 节），F04 已在 V1.11 启用（第 13 节）。

- **问题定义。** 纯离网项目储能耗尽或黑启动储能不合格时，模型只有储能黑启动（M07 → B → M08），没有由柴发建压的恢复路径，岛会一直停留在 D。F04（IE → IG，机组在旧参考退出前直接接替）首期禁用，同属“机组作为参考源”的问题。
- **现状。** 规则表 K11 已把具有独立启动电源的合格柴发作为储备放宽条件；B 态步序、K16 和能量预算只针对储能；U 层已有机组启动时间、重试间隔与次数；V1.8 已实现孤网中由参考机组平衡。
- **技术路线。**
  1. 黑启动电源扩展为储能或柴发（例如 `blackstart.sourceKind`）。柴发的 K11 核对自启动电源（蓄电池或 UPS）、燃料与冷却、启动次数和闭锁状态。K16 的光伏接续窗口对柴发黑启动不适用，改为燃料可用时长。
  2. 步序：柴发自启动 → 空载建压 → 合出口开关 → 空充母线与变压器 → 恢复控制电源（GB/T 47850-2026 第 6.2.2 条）→ 分批带重要负荷（第 6.4.1 条）→ 储能以跟网方式并入。M08 后 F 层为 IG，储能满足条件后经 F05 转为构网（IG → IEG）。
  3. F04 与上述判据共用：机组须已具备即时接管能力，并在旧参考退出前完成交接。
- **难点。**
  - 空充变压器的励磁涌流与电压跌落，柴发能空充的变压器容量有限，涌流也可能引起保护误动。
  - 电动机启动与分批带载时柴发的频率、电压瞬态，这决定首批负荷的大小。
  - 保护：启动前退出相关保护、启动后恢复（GB/T 47850-2026 第 7.2.1、7.2.4 条）；孤岛短路容量小，须复核保护灵敏度。
  - 储能并入时的同期，以及跟网到构网的切换。
- **验证方法。**
  - 每一步做潮流与短路校核，沿用步序 CHECK 阶段已有的回传接口。
  - 用机电暂态或电磁暂态仿真校核空充、电机启动和分批带载过程中的电压与频率。
  - 对照 GB/T 47850-2026 第 5～7 章逐条核对。
  - 新增成功、失败回退（M09）和超时三类合成算例；现有 64 项测试保持不变。

## 9 复验

```sh
python tools/build_model.py --check
node --test
node tools/verify_acceptance.cjs
python -X utf8 history/stage1/verify_evidence.py
node history/ems/verify.cjs
```

定稿时的运行结果：

- V1.8 的 AST 与 SCXML 逐字节一致。
- 64 项测试全部通过。
- 回执与重算一致，仅 `ruleTableVersion` 由 1.2 变为 1.8。
- 三份原样算例在两种执行器下的输出，与 V1.5～V1.7 逐字节相同。
- 23 份历史凭证与两轮黑启动的哈希一致。
- EMS 历史执行器重建的 6 份输出哈希一致。

检查点保存的模型、引擎文件指纹有变化，修订前保存的检查点在新引擎上会被拒绝恢复；这是原有的版本保护机制。

## 10 改动文件

| 文件 | 改动 |
| --- | --- |
| `engine/model/TR4_V1_8.scxml`、`TR4_V1_8.scxml.json` | 由 `TR4_V1_2.scxml` 逐版改名修订：V1.3 增加瞬时样本、入孤网重新武装和 B 出口次序；V1.4～V1.8 只更新头部说明；AST 重新生成 |
| `engine/model/transition_rules.json` | 版本 1.8；标准来源；K05、K11、K14、K15、K16；M01、M02、M04～M11、F03、L01、L04、U10；`runtime`、`soc_policy`、`phase1`、P1；各版修订记录 |
| `engine/model/scxml_model.cjs`、`tools/build_model.py`、`engine/core/model_integrity.cjs` | 模型文件名与三项 SHA-256 |
| `engine/core/state_machine.cjs` | 第 3 节第 1、2、5、7、8、9 项；V1.3～V1.8 的引擎改动（第 4.1 节） |
| `engine/core/blackstart.cjs` | 第 3 节第 3、4 项；V1.3 的入口、校核和总时长时限 |
| `engine/core/layers.cjs` | 第 3 节第 6 项 |
| `tests/rules.test.cjs` | 15 个合成算例另加 V1.7、V1.8 的储能耗尽工况，51 项测试 |
| `examples/blackstart.json` | `soc.bs` 由 null 改为 0.2，即 (minMWh + budgetMWh)/baseMWh |
| `docs/model.md`、`docs/provenance.md`、`README.md`、`history/README.md`、`history/current/README.md`、`history/current/receipt.json`、`history/index.json` | 同步版本、行为说明、来源声明、测试数量与回执版本号 |

## 11 V1.9：对照 IEEE 微电网标准

本节为 V1.9 的摘要，逐条对照、参数、算法和验算案例见[对照 IEEE 标准的差距分析](ieee-alignment.md)。第 1～10 节记录的是 V1.8 定稿时的状态，其中的文件名 `TR4_V1_8` 和测试数量未改写。

| 项目 | 依据 | 实施 | 性质 |
| --- | --- | --- | --- |
| M04 同期证据 | IEEE Std 2030.7-2017 第 7.2.4 条 a；IEEE Std 1547.4-2011 第 4.4.4 条 | `config.reconnection.syncLimits` 与 `facts.syncCheck` | 缺失或超限停算 |
| 非计划离网后的 T_stab | IEEE Std 1547.4-2011 第 4.4.4 条 | `reconnection.gridStableAfterUnplannedMin` | 未满足停算 |
| 孤网备用裕度 | IEEE Std 1547.4-2011 第 4.4.3 条 | `config.islandReserve`，`result.islandReserve` | 只留痕 |
| 应急调度指令预案 | IEEE Std 2030.7-2017 第 6.1 条 | `config.edo`，`result.edo` | 只留痕 |
| 保护定值区 | IEEE Std 2030.7-2017 第 7.2.2 条 c 等 | `config.settingGroups` 与 `facts.settingGroup` | 只留痕 |
| IEEE 报告 | IEEE Std 2030.8-2018 表 1～表 5、附录 C；IEEE Std 2030.9-2019 第 13.2.1 条 | `buildIeeeReport`，`--ieee-report` | 后处理 |

改动文件：`engine/core/ieee_checks.cjs`、`engine/core/ieee_report.cjs`（新增），`engine/core/state_machine.cjs`、`bin/fsm-mg.cjs`，`engine/model/TR4_V1_9.scxml` 及其 AST（由 `TR4_V1_8` 改名，只更新头部说明与模型名），`engine/model/transition_rules.json`（版本 1.9，四份 IEEE 来源，`runtime` 新增六项，K03～K06 与 M、L 各条的 refs），`engine/core/model_integrity.cjs`，`tests/ieee.test.cjs`，`examples/ieee-islanding-cycle.json`，以及各说明文档。

复验结果：AST 与 SCXML 逐字节一致；79 项测试全部通过；三份原样算例在两种执行器下的输出与 V1.8 逐字节相同；回执仅 `ruleTableVersion` 由 1.8 变为 1.9；历史凭证与 EMS 历史执行器的哈希一致。检查点指纹随引擎文件变化，V1.8 保存的检查点不能在 V1.9 上恢复。

## 12 V1.10：柴发黑启动

本节为摘要，参数、判据、假设和验算案例见[对照 IEEE 标准的差距分析](ieee-alignment.md)第 9 节。

用户确认的三项取向：同期限值与并网前稳定时间按国内并网协议配置（GB/T 33589-2026；10(6)～35 kV 以调度许可为准），引擎不内置 IEEE 默认值；EDO 只做对照，不参与 M01、M03 的判定；柴发黑启动先行实现。前两项不涉及代码改动，只在文档与规则表中记录。

| 项目 | 实施 | 性质 |
| --- | --- | --- |
| 黑启动电源选取 | `blackstart.genset`、`blackstart.sourcePriority`；M07 记录 `blackstartSource` | 未配置柴发时结果不变 |
| 柴发 K11 | `recovery.k11Genset`，引擎另核机组阶段、退出掩码、启动次数、燃料时长 | 不成立时保持 D，记 `BLACKSTART_WAITING` |
| 柴发 K16 | 燃料时长不小于 `minFuelHours`，或 `recovery.dieselContinuation` | 仅受控停机后要求 |
| B 内步序 | 机组 U01～U04，合闸后可作平衡源；`service` 分批带载 | 单批超过 `maxLoadStepMW` 只留痕 |
| M08 的参考源 | 提交帧的 `reference` 须为该机组，进入 I 后 F 为 IG | 不符停算 |
| IEEE 报告 | 停电过程增加 `blackstartSource` | 后处理 |

与第 8.1 节计划的差异：参数名用 `blackstart.genset` 而非 `blackstart.sourceKind`，以便两种电源并存；步序内容（空充母线与变压器、恢复控制电源、储能并入）不由引擎规定，由项目在 `steps` 中列出并逐步回传；F04 未随本版实现。计划中列出的难点（励磁涌流、突加负荷暂态、保护灵敏度、储能并入的同期）均不在分钟级回放的范围内，仍须暂态仿真与保护整定计算确认。

同时修复一处断点恢复缺陷：初始 `unitRanges` 中已被 U04、U05、U06、U10 清除的机组可达范围，恢复时会被带回。现改为先清空再写入检查点中的值。该缺陷只影响从检查点恢复的回放，不影响从头回放的结果。

改动文件：`engine/core/state_machine.cjs`、`engine/core/ieee_report.cjs`，`engine/model/TR4_V1_10.scxml` 及其 AST（由 `TR4_V1_9` 改名，只更新头部说明与模型名），`engine/model/transition_rules.json`（版本 1.10，`runtime.genset_blackstart`，K11、K16、M07、M08，`phase1.source_scope`），`engine/core/model_integrity.cjs`，`tests/blackstart_genset.test.cjs`，`examples/blackstart-genset.json`，以及各说明文件。

复验结果：AST 与 SCXML 逐字节一致；89 项测试全部通过；三份原样算例与 V1.9 的 IEEE 算例在两种执行器下的输出与 V1.9 逐字节相同；回执仅 `ruleTableVersion` 由 1.9 变为 1.10；历史凭证与 EMS 历史执行器的哈希一致。检查点指纹随引擎文件变化，V1.9 保存的检查点不能在 V1.10 上恢复。

## 13 V1.11：F04、机组燃料核减与低负荷时限

本节为摘要，参数、判据、假设和验算案例见[对照 IEEE 标准的差距分析](ieee-alignment.md)第 10 节。三项均由用户确认。

| 项目 | 实施 | 性质 |
| --- | --- | --- |
| F04（IE → IG） | 宿主上报动作 `F04`；机组须处于 READY，同帧给出 `unitRanges` | 不满足时阻止或停算 |
| SOC_bs 边沿 | 同帧有可提交的 F04 时与 F03 同样不走 M11 | 沿用 F03 的处理 |
| 储能切回构网、柴发退出 | F05 → U05、U06（派生 F02）→ U07，既有规则 | 无代码改动 |
| 燃料核减 | `config.units[].fuel`，逐区间按油耗曲线核减；`result.fuel` | 油尽派生 U10，参考机组且无其他在线机组时派生 M05 |
| 低油量 | `fuel.lowHours`，`GENSET_FUEL_LOW` | 只留痕 |
| 黑启动燃料时长 | 配置燃料模型时由引擎折算，`fuelBasisMW` | 取代 `recovery.gensetFuelHours` |
| 低负荷时限 | `config.units[].lowLoad.maxMin`，`result.unitLowLoad` | 时限内允许低于 `minMW`，超时只留痕 |

说明两点。其一，用户提出的次序“储能跟网并入后切回构网，柴发退出”走的是 F05 与 F02，不经过 F04；F04 是相反方向（储能参考时由热备机组直接接替），按用户要求一并启用。其二，上一版 `ieee-alignment.md` 第 7 节把 F04 对应到“IEEE Std 2030.7-2017 第 7.2.3 条”，该条实为非计划离网，引用有误，本版已更正为“无逐条对应条款”。

改动文件：`engine/core/genset_fuel.cjs`（新增）、`engine/core/layers.cjs`、`engine/core/state_machine.cjs`，`engine/model/TR4_V1_11.scxml` 及其 AST（由 `TR4_V1_10` 改名，只更新头部说明与模型名），`engine/model/transition_rules.json`（版本 1.11，F04 启用，`runtime.f04`、`runtime.genset_fuel`、`runtime.unit_low_load`，K07、K11、K14），`engine/core/model_integrity.cjs`，`tests/genset_fuel_f04.test.cjs`、`tests/rules.test.cjs`，`examples/genset-handover.json`，以及各说明文件。

复验结果：AST 与 SCXML 逐字节一致；99 项测试全部通过；原有五个算例在两种执行器下的输出与 V1.10 逐字节相同；回执中 F04 由禁用变为未触发（19 未触发、2 禁用），`ruleTableVersion` 变为 1.11；历史凭证与 EMS 历史执行器的哈希一致。检查点指纹随引擎文件变化，V1.10 保存的检查点不能在 V1.11 上恢复。

## 14 V1.12：F09 储能构网接管与共用储油罐

本节为摘要，参数、判据、假设和验算案例见[对照 IEEE 标准的差距分析](ieee-alignment.md)第 11 节。

用户确认的三项：储能可无缝转构网，IG → IE 的接管要实现；低负荷超时只告警；项目为多机共用储油罐。

| 项目 | 实施 | 性质 |
| --- | --- | --- |
| F09（IG → IE 或 IEG） | 规则表新增一行；宿主上报动作 `F09`，或配置 `config.essTakeover` 后由引擎派生 | 未配置时引擎不派生，原有停算行为不变 |
| 派生条件 | 储能放电功率上限不小于所需出力 ×（1 + `reserveRatio`），能量高于有效放电下限 | 只核稳态 |
| 油尽后的去向 | 储能可接管时走 F09；否则无其他在线机组按 M05，有其他在线机组停算 | 沿用 V1.11，增加 F09 分支 |
| 共用储油罐 | `config.fuelTanks` 与 `fuel.tank`；油量按油箱记账，同罐油耗相加，油尽时同罐在运机组一并 U10 | `result.fuel` 改为分列 `tanks` 与 `units` |
| 低负荷超时 | 只告警 | 无代码改动 |

与 V1.11 的不兼容处：`result.fuel.units[机组]` 原含油量字段（`levelL`、`refuelledL` 等），现移到 `result.fuel.tanks[油箱]`，机组项只保留 `tankId`、`consumedL`、`runHours`；`GENSET_FUEL_LOW`、`GENSET_FUEL_EXHAUSTED` 的明细由 `id` 改为 `tankId` 与 `unitIds`。自带油箱的机组，油箱编号即机组编号。

为什么新增 F09 而不是放宽 F05：F05 的定义是“机组继续在线、储能完成构网交接”（IG → IEG），属正常交接；参考机组已失去时的接管，前提、目标状态和失败去向都不同，单列一行便于追溯和统计覆盖。规则表由 39 行增为 40 行，SCXML 的岛级转换没有改动。

改动文件：`engine/core/genset_fuel.cjs`、`engine/core/layers.cjs`、`engine/core/state_machine.cjs`，`engine/model/TR4_V1_12.scxml` 及其 AST（由 `TR4_V1_11` 改名，只更新头部说明与模型名），`engine/model/transition_rules.json`（版本 1.12，新增 F09，`runtime.f09`，`runtime.genset_fuel`、`runtime.unit_low_load` 补充，K14），`engine/core/model_integrity.cjs`，`tests/storage_takeover_tank.test.cjs`、`tests/genset_fuel_f04.test.cjs`、`tests/rules.test.cjs`，`examples/shared-tank-takeover.json`，以及各说明文件。

复验结果：AST 与 SCXML 逐字节一致；109 项测试全部通过；V1.10 及以前的五个算例在两种执行器下的输出逐字节不变，`genset-handover.json` 的 `result.fuel` 按上述新结构输出、数值不变；回执新增 F09 一行（20 未触发、2 禁用），`ruleTableVersion` 变为 1.12；历史凭证与 EMS 历史执行器的哈希一致。检查点指纹随引擎文件变化，V1.11 保存的检查点不能在 V1.12 上恢复。

## 15 V1.13：两级油箱、F09 后的定值区与默认裕度

本节为摘要，参数、判据、假设和验算案例见[对照 IEEE 标准的差距分析](ieee-alignment.md)第 12 节。三项均由用户确认。

| 项目 | 实施 | 性质 |
| --- | --- | --- |
| 两级油箱 | `config.units[].fuel.dayTank`；母线带电且储油罐有油时日用油箱保持在 `holdL`，否则机组只消耗日用油箱 | 未配置日用油箱时与 V1.12 相同 |
| 储油罐用尽 | `FUEL_STORAGE_TANK_EMPTY`，列出各日用油箱可用时长 | 只留痕；有日用油箱的机组不直接跳闸 |
| 日用油箱 | 低油量 `GENSET_DAY_TANK_LOW`；用尽派生 U10 | 用尽改变运行方式 |
| 黑启动燃料时长 | 日用油箱加储油罐；日用油箱无油时为 0 | 失电时输油泵无电 |
| 定值区 | `settingGroups.required` 可按 G0、GG、IE、IEG、IG 给出；F09 留痕列出要求的定值区 | 只留痕 |
| 默认裕度 | `essTakeover.reserveRatio` 默认 0.2，列入 `parameterDefaults` | 行为变化，见下 |

行为变化一处：未显式配置 `reserveRatio` 的项目，F09 的派生条件由“放电功率上限不小于所需出力”收紧为“不小于所需出力的 1.2 倍”。`examples/shared-tank-takeover.json` 原先写的是 0.1，现改用默认值，接管结论不变，留痕中的 `reserveRatio` 由 0.1 变为 0.2，并多出一条 `parameterDefaults`。

改动文件：`engine/core/genset_fuel.cjs`、`engine/core/ieee_checks.cjs`、`engine/core/state_machine.cjs`，`engine/model/TR4_V1_13.scxml` 及其 AST（由 `TR4_V1_12` 改名，只更新头部说明与模型名），`engine/model/transition_rules.json`（版本 1.13，`runtime.genset_fuel`、`runtime.f09`、`runtime.setting_groups` 补充），`engine/core/model_integrity.cjs`，`tests/day_tank_settings.test.cjs`、`tests/storage_takeover_tank.test.cjs`，`examples/day-tank-endurance.json`、`examples/shared-tank-takeover.json`，以及各说明文件。

复验结果：AST 与 SCXML 逐字节一致；116 项测试全部通过；V1.10 及以前的五个算例在两种执行器下的输出逐字节不变；回执仅 `ruleTableVersion` 变为 1.13；历史凭证与 EMS 历史执行器的哈希一致。检查点指纹随引擎文件变化，V1.12 保存的检查点不能在 V1.13 上恢复。

## 16 V1.14：输油泵电源与自动切区

本节为摘要，参数与假设见[对照 IEEE 标准的差距分析](ieee-alignment.md)第 13 节。三项均由用户确认。

| 项目 | 实施 | 性质 |
| --- | --- | --- |
| 输油泵电源 | `config.fuelTanks[].transferSupply`，默认 `independent`，D、B 态照常输油；`bus` 沿用 V1.13 | 行为变化：未写该项且配有日用油箱的项目，失电期间照常补油 |
| 输油泵流量 | 按理想条件，补油瞬时完成；加油后同一时刻补油 | 建模假设经确认 |
| 自动切区 | `settingGroups.autoSwitch`，逐次记入 `result.settingGroups.switches` | 未配置时不变 |

改动文件：`engine/core/genset_fuel.cjs`、`engine/core/ieee_checks.cjs`、`engine/core/state_machine.cjs`，`engine/model/TR4_V1_14.scxml` 及其 AST（由 `TR4_V1_13` 改名，只更新头部说明与模型名），`engine/model/transition_rules.json`（版本 1.14，`runtime.genset_fuel`、`runtime.setting_groups` 补充），`engine/core/model_integrity.cjs`，`tests/day_tank_settings.test.cjs`，以及各说明文件。

复验结果：AST 与 SCXML 逐字节一致；118 项测试全部通过；V1.10 及以前的五个算例输出逐字节不变，V1.11～V1.13 的三个算例输出不变；回执仅 `ruleTableVersion` 变为 1.14；历史凭证与 EMS 历史执行器的哈希一致。检查点指纹随引擎文件变化，V1.13 保存的检查点不能在 V1.14 上恢复。

## 17 V1.15：孤网功率平衡的派生动作

本节为摘要，参数、判据、假设和验算案例见[对照 IEEE 标准的差距分析](ieee-alignment.md)第 14 节。

起因是对电力电量平衡的核对：电量侧（SOC、燃料）有完整的转换链，功率侧只核对、越限即停算。11 个边界工况的实测结果与处置如下。

| 工况 | V1.14 | V1.15（配置 `powerBalance`） |
| --- | --- | --- |
| 孤网负荷超过储能放电上限 | 停算 | 按级切负荷；切尽仍不足则 L04、M05 |
| 孤网盈余，储能充满 | 停算 | 弃电 |
| 孤网盈余超过充电功率上限 | 停算 | 弃电 |
| 柴发为参考时出力为负 | 停算 | 机组保持最小出力，储能充电，再弃电 |
| 柴发为参考时超过可达上限 | 停算 | 其他储能分担，不足则切负荷 |
| 多台储能，平衡储能越限 | 停算 | 其他储能分担 |
| 并网态储能充满仍按计划充电 | 停算 | 储能停止充电，公网承担 |
| 储能与机组并列时盈余 | 停算 | 机组降到最小出力，再退出，再弃电 |

改动文件：`engine/core/state_machine.cjs`（`balancePlan`、`balancedFlows`、`gridClampedFlows`、`trackBalance`），`engine/model/TR4_V1_15.scxml` 及其 AST（由 `TR4_V1_14` 改名，只更新头部说明与模型名），`engine/model/transition_rules.json`（版本 1.15，新增 `runtime.power_balance`），`engine/core/model_integrity.cjs`，`tests/power_balance.test.cjs`，`examples/island-power-balance.json`，以及各说明文件。

复验结果：AST 与 SCXML 逐字节一致；136 项测试全部通过；此前的八个算例输出逐字节不变；回执仅 `ruleTableVersion` 变为 1.15；历史凭证与 EMS 历史执行器的哈希一致。检查点指纹随引擎文件变化，V1.14 保存的检查点不能在 V1.15 上恢复。

仍未覆盖：缺额瞬间的频率与低频减载时序、前瞻调度、爬坡速率、无功与电压；`result.totals` 未并入弃电量（在 `result.powerBalance` 中）。

## 18 V1.16：退出保护、恢复与并机的派生、弃电优先级

本节为摘要，参数、判据、假设见[对照 IEEE 标准的差距分析](ieee-alignment.md)第 15 节，验算案例见第 14.4 节。三项均由用户确认。

| 项目 | 实施 | 性质 |
| --- | --- | --- |
| 退出保护 | `exitGuard`：功率、电量（`coverHours`，默认 2 h）、可选 `minSoc` | 默认值为项目默认值，待确认 |
| 负荷恢复 | 派生 L02、L03，按 `restMs` 计 T_rest；容量不足时补发起动请求 | `autoRestore` 默认开 |
| 机组步序 | 引擎所起机组的 U02、U03、U04，引擎所停机组的 U07 | `autoSequence` 默认开 |
| 弃电优先级 | `curtailOrder`，未列出的按 `config.sources` 次序 | 取代 V1.15 的等比例 |

相对 V1.15 的行为变化：弃电由等比例改为按次序；机组退出须过保护条件；配置了 `restMs` 的项目会自动恢复负荷。

改动文件：`engine/core/state_machine.cjs`（`autoSequenceStep`、`autoRestoreStep`、`balanceDue`，`balancedFlows` 中的退出保护与弃电次序），`engine/model/TR4_V1_16.scxml` 及其 AST（由 `TR4_V1_15` 改名，只更新头部说明与模型名），`engine/model/transition_rules.json`（版本 1.16，`runtime.power_balance` 补充），`engine/core/model_integrity.cjs`，`tests/power_balance.test.cjs`，`examples/island-power-balance.json`，以及各说明文件。

复验结果：AST 与 SCXML 逐字节一致；146 项测试全部通过；V1.14 及以前的八个算例输出逐字节不变；回执仅 `ruleTableVersion` 变为 1.16；历史凭证与 EMS 历史执行器的哈希一致。检查点指纹随引擎文件变化，V1.15 保存的检查点不能在 V1.16 上恢复。

## 19 V1.17：基荷分配与恢复等待

本节为摘要，参数、判据与假设见[对照 IEEE 标准的差距分析](ieee-alignment.md)第 16 节，验算案例见第 14.4 节。三项均由用户确认。

| 项目 | 实施 | 性质 |
| --- | --- | --- |
| 基荷分配 | `gensetLoadRatio`（默认 0.75）；未给出力的在线机组带到该比例，储能调节，储能到限后机组再升 | 默认值为典型假设，待确认 |
| 恢复等待 | 引擎派生的 L02 不受当步锁限制，只等 T_rest；`layers.cjs` 的 L02 判定增加豁免位，宿主上报的 L02 不变 | 行为变化 |
| `coverHours` | 默认 2 h 经确认 | 仅依据标注变化 |

验算案例的变化：缺供电量由 0.08 MWh 降到 0.015 MWh（恢复由 76 min 提前到 63 min），柴发电量由 0.3275 MWh 升到 0.4467 MWh，储能末态由 0.4982 MWh 升到 0.5553 MWh。

改动文件：`engine/core/state_machine.cjs`、`engine/core/layers.cjs`，`engine/model/TR4_V1_17.scxml` 及其 AST（由 `TR4_V1_16` 改名，只更新头部说明与模型名），`engine/model/transition_rules.json`（版本 1.17，`runtime.power_balance` 补充），`engine/core/model_integrity.cjs`，`tests/power_balance.test.cjs`，以及各说明文件。

复验结果：AST 与 SCXML 逐字节一致；150 项测试全部通过；V1.14 及以前的八个算例输出逐字节不变；回执仅 `ruleTableVersion` 变为 1.17；历史凭证与 EMS 历史执行器的哈希一致。检查点指纹随引擎文件变化，V1.16 保存的检查点不能在 V1.17 上恢复。

## 20 V1.18：机组补电与按负荷增减台数（归档版本）

本节为摘要，参数、判据、假设与验算见[对照 IEEE 标准的差距分析](ieee-alignment.md)第 17 节。三项均由用户确认。本版归档，仍需完善的事项见[待办清单](backlog.md)。

| 项目 | 实施 | 性质 |
| --- | --- | --- |
| 机组补电 | `gensetCharge`、`gensetChargeSoc`（默认 0.8）；SOC 低于目标时机组保持基荷上限给平衡储能充电 | 默认值为典型假设，待确认 |
| 增减台数 | `gensetCommit`、`gensetOrder`、`gensetStopRatio`（默认 0.8）；增机看在线机组基荷上限之和，减机带滞环 | 默认值为典型假设，待确认 |
| `gensetLoadRatio` | 默认 0.75 经确认 | 仅依据标注变化 |

改动文件：`engine/core/state_machine.cjs`（`nextStartUnit`、`takeOffline`、`commitStep`，补电与其时间边界），`engine/model/TR4_V1_18.scxml` 及其 AST（由 `TR4_V1_17` 改名，只更新头部说明与模型名），`engine/model/transition_rules.json`（版本 1.18），`engine/core/model_integrity.cjs`，`tests/power_balance.test.cjs`，新增 `docs/backlog.md`，以及各说明文件。

复验结果：AST 与 SCXML 逐字节一致；155 项测试全部通过；V1.14 及以前的八个算例输出逐字节不变，`island-power-balance.json` 的数值不变（只多出两条 `parameterDefaults`）；回执仅 `ruleTableVersion` 变为 1.18；历史凭证与 EMS 历史执行器的哈希一致。检查点指纹随引擎文件变化，V1.17 保存的检查点不能在 V1.18 上恢复。

## 版本记录

| 文件版本 | 日期 | 模型版本 | 内容 |
| --- | --- | --- | --- |
| 定稿 v1.13 | 2026-12-05 | V1.18 | 机组给平衡储能补电；按负荷增减机组台数；`gensetLoadRatio` 默认值确认；归档并新增待办清单；新增第 20 节 |
| 定稿 v1.12 | 2026-12-05 | V1.17 | 未给出力的机组按 `gensetLoadRatio` 带基荷；引擎派生的负荷恢复只等 T_rest；`coverHours` 默认值确认；新增第 19 节 |
| 定稿 v1.11 | 2026-12-05 | V1.16 | 机组退出保护 `exitGuard`；负荷恢复与机组步序由引擎派生；弃电按 `curtailOrder`；新增第 18 节 |
| 定稿 v1.10 | 2026-12-05 | V1.15 | `config.powerBalance`：孤网功率缺额派生切负荷，盈余派生机组降出力、退出与弃电，多源分担；并网态储能限幅；新增第 17 节 |
| 定稿 v1.9 | 2026-12-05 | V1.14 | 输油泵电源 `transferSupply`（默认独立电源，D、B 态照常输油）；输油按理想条件；`settingGroups.autoSwitch` 自动切区；新增第 16 节 |
| 定稿 v1.8 | 2026-12-05 | V1.13 | 燃料改为储油罐与日用油箱两级，失电时输油停止；定值区可按在线源组合给出，F09 留痕列出要求的定值区；`essTakeover.reserveRatio` 默认 0.2；新增第 15 节 |
| 定稿 v1.7 | 2026-12-05 | V1.12 | 新增 F09：参考机组失去后储能构网接管，宿主上报或按 `essTakeover` 派生；共用储油罐 `config.fuelTanks`；低负荷超时确认只告警；新增第 14 节 |
| 定稿 v1.6 | 2026-12-05 | V1.11 | 启用 F04（READY 机组合闸后直接接替参考）；机组燃料按油耗曲线核减，油尽派生 U10 或 M05，黑启动燃料时长由引擎折算；低负荷运行时限；更正 F04 的 IEEE 条款引用；新增第 13 节 |
| 定稿 v1.5 | 2026-12-05 | V1.10 | 柴发黑启动：M07 在储能与柴发间选取电源，柴发路径以燃料时长代替光伏窗口，M08 后 F 为 IG；记录用户确认的取向（同期限值与稳定时间按国内并网协议，EDO 只做对照）；修复断点恢复时 `unitRanges` 被带回；新增第 12 节 |
| 定稿 v1.4 | 2026-12-05 | V1.9 | 对照 IEEE Std 2030.7-2017、IEEE Std 2030.8-2018、IEEE Std 1547.4-2011、IEEE Std 2030.9-2019：再并网同期证据与非计划离网后的 T_stab、孤网备用裕度、应急调度指令预案、保护定值区留痕，新增 IEEE 报告。全部按配置开启，三份原样算例输出不变；新增第 11 节，详见 [ieee-alignment.md](ieee-alignment.md) |
| 定稿 v1.3 | 2026-12-02 | V1.8（未改模型） | 修复长时间轴下 SOC 阈值下穿被推迟：区间止于 SOC 阈值的解析时刻时，区间末 SOC 与阈值之差不超过 1e-9 即取阈值（`state_machine.cjs` 的 `socTarget`）。修复前，时间轴到数十万分钟后 `now+minutes` 的舍入会使区间末 SOC 比阈值高约 1e-12，下穿边沿拖到下一个边界才出现；复现算例中柴发启动令晚 11.4 min，储能放空后失电。回归测试 `tests/soc_edge_precision.test.cjs`（3 项），全年回放由 el-banlance-mg 的 8760 h 算例覆盖 |
| 定稿 v1.2 | 2026-12-01 | V1.8 | 平衡储能耗尽且有在线机组时按可达出力自动判定 F03 或 M05，孤网可由参考机组平衡；柴发黑启动与 F04 列入扩展阶段（第 8.1 节）|
| 定稿 v1.1 | 2026-12-01 | V1.7 | 新能源装机容量按交流侧额定功率；浮点时刻吸附、储能耗尽派生 M05、恢复类事实有效期，均按简化思路处理；更新第 1、4、5、7～10 节 |
| 定稿 v1.0 | 2026-11-30 | V1.6 | 下网限值改以报装容量为基数并按功率因数折算；确认越限只记录；全文整理定稿 |
| v0.4 | 2026-11-30 | V1.5 | 并网态黑启动预留、交换功率限值、K16 门槛与黑启动重试按典型值实施；联络线充电不支持，IG 态储能接管预留 |
| v0.3 | 2026-11-30 | V1.4 | 调度逐次许可；按 GB/T 33589-2026、GB/T 47850-2026 原文改写标准依据；修正 380 V 的 T_stab 建议值 |
| v0.2 | 2026-11-30 | V1.3 | 入孤网阈值、SOC_isl、B 出口次序、黑启动时限、T_stab；国标与 IEC 调研 |
| v0.1 | 2026-11-30 | V1.2（未改模型） | 引擎缺陷修复 9 项；36 条已启用规则的实际提交用例 |
