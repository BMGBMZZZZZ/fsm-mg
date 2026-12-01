# 单岛状态机修订记录（定稿）

| 项 | 内容 |
| --- | --- |
| 文件版本 | 定稿 v1.0，2026-11-30 |
| 适用对象 | TR4 单岛模型 V1.6（由 V1.2 逐版修订），以及 `engine/core` 回放引擎（迁入时为 2.0.0） |
| 项目条件 | 矿区并离网型微电网，并网点（PCC）35 kV，电力调度机构逐次许可；标准体系为国标与 IEC |
| 中间稿 | v0.1～v0.4 的修订过程见文末“版本记录” |

## 1 结论

1. **引擎缺陷修复 9 项**（第 3 节）。其中安全类 2 项：PCC 合位时仍允许黑启动（black start），以及黑启动储能故障退出后仍沿用旧的 K11 许可。误停算与误判模式 4 项（第 3～6 项），一致性、接口与诊断 3 项（第 7～9 项）。
2. **模型由 V1.2 修订至 V1.6，每项都经你确认**（第 4 节）。
   - **入孤网阈值。** 进入孤网时 SOC 已低于阈值的情形，在同一时刻处理（M01 采用方案 B）。
   - **计划离网。** 须满足 SOC_isl（M02 采用方案 A）。
   - **黑启动（B）出口。** 按 M10 > M09 > M08 仲裁。
   - **黑启动时限。** 增加入口、校核和总时长三项时限。
   - **再并网稳定时间。** K05 的 T_stab 作为项目参数。
   - **调度逐次许可（dispatch permit）。** 计划离网 M02、离网转并网 M04、依托外部电网复电 M06、中止黑启动转并网 M10 须带许可记录。
   - **并网态黑启动预留。** 并网运行时同样保持黑启动能量预留。
   - **并网点交换功率限值。** 最大上网功率取新能源装机容量的 20%，最大下网功率取报装容量（contracted capacity）的 20%，比例可调；越限只记录、不停算。
   - **K16 门槛与黑启动重试。** 按典型值落地。
   - V1.3 之后转换结构未再改变；V1.4～V1.6 的要求均由回放引擎执行。
3. **两份标准原文已逐条对照**（第 6 节）：GB/T 33589-2026《微电网接入电力系统技术规定》、GB/T 47850-2026《微电网黑启动技术规范》。其他来源按核实程度分级标注。
4. **验证结果**（第 7、9 节）。
   - 自动测试 57 项全部通过；36 条已启用规则全部有实际提交记录。
   - 失网桥接与 24 小时两份算例的完整输出，与 V1.2 逐字节相同。
   - 黑启动算例按 GB/T 47850-2026 第 4.3 条补了 `soc.bs = 0.2`，有三个区间的放电下限字段随之变化；验收回执各项不变，仅版本号变为 1.6。
5. **仍需项目参数替换的典型值。** 以下三项是工程假设，没有标准依据：K16 的充回时长 4 h、黑启动重试间隔 10 min 和上限 3 次、报装容量折算有功的功率因数 1.0。每次运行实际采用的默认值都列在 `result.parameterDefaults` 中。
6. **不支持与预留**（第 8 节）。不支持黑启动后向并网联络线充电；IG 态参考机组跳闸后由储能接管，预留至扩展阶段。另有三项观察项未处理。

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

## 4 模型修订（V1.3～V1.6）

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

### 4.3 模型文件

| 文件 | SHA-256 |
| --- | --- |
| `engine/model/TR4_V1_6.scxml` | `a6d9ba3b1b356c9e668099effb7c00bfdba174403adc7d5ee0e7ab39ba3e8a82` |
| `engine/model/transition_rules.json`（版本 1.6） | `97d55a114a68f9a79a8823ca96f76625ee56a7019400d32608acc161e23a9003` |
| `engine/model/TR4_V1_6.scxml.json`（预编译 AST） | `99bcbf49ecc9077af688573302c2f0a75d1157a89bc21b08c8210106b49ae266` |

- V1.2 原件保存在 `history/ems/算例/运行依赖/`，SHA-256 与原 EMS 参考包一致。
- V1.3～V1.5 各版文件可从 Git 历史中取得。各版改动在规则表 `revision_notes` 中逐条记录。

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
| `config.pcc.renewableInstalledMW` | MW，≥0 | 无；未直接给出 `maxExportMW` 时必填 | 最大上网功率的基数 | V1.5 |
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

**结果字段。**

| 字段 | 内容 |
| --- | --- |
| `steps[].reason` | 增加 `WAIT_CHECK`、`ENTRY_TIMEOUT`、`BLACKSTART_TIMEOUT` |
| 转换记录的 `dispatchPermit` | 提交该转换时使用的调度许可（V1.4） |
| `result.pccExchange` | 限值及其基数、`status`（`compliant`／`violated`）、同向连续越限时段 `episodes` 与合计（V1.5） |
| `result.parameterDefaults` | 本次运行实际采用的默认值；`basis` 为 `standard`、`project_default` 或 `typical_assumption`（V1.5） |

### 5.3 假设与适用范围

- **SOC 口径。** 沿用引擎现有口径：SOC 为能量与 `baseMWh` 之比，参考组 SOC 取 `soc.ids` 中可用储能的最小值，区间内功率恒定。
- **并网态预留的作用范围。** 只作用于参考组储能；直流辅电仍按本机截止值单列。
- **交换功率核对。** 按公网有功的区间平均值核对，下网为正、上网为负，不含无功与功率因数要求（GB/T 33589-2026 第 6.1 条）。报装容量是视在功率，按 `importPowerFactor` 折算为有功。第 6.1 条要求 10(6)～35 kV 并网点功率因数在 0.98（超前）～0.98（滞后）范围内可调，所以取 1.0 与取 0.98 最多相差 2%。
- **T_stab 的起算。** 以 PCC 退出原因全部解除为准，因此宿主须用 X01／X04 或 `facts.gridAvailable` 表达公网侧的不可用与恢复。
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
| 自动测试 | 13 | 57 |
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

按新增时的版本统计。v0.1 中 B 出口冲突的用例在 V1.3 改写，测试名带 `V1.3:` 前缀，仍计入 v0.1。另外两个测试文件共 13 项，未改动。

## 8 不支持、预留与未解决事项

| 类别 | 事项 | 现状与建议 |
| --- | --- | --- |
| 不支持 | 黑启动后向并网联络线充电（GB/T 47850-2026 第 7.4.2 条） | 本项目确认无此需求；I 态 PCC 合位仍以 `PCC_MODE_MISMATCH` 停算 |
| 预留 | IG 态参考机组跳闸后由储能构网接管（IG→IE） | 首期不调度，以 `REFERENCE_SOURCE_LOST` 停算。PCS 能否从跟网切到构网属于设备能力，需要动态校核证据，适合与 F04 一起放到扩展阶段 |
| 待项目参数 | K16 充回时长、黑启动重试间隔与次数、报装容量折算功率因数 | 典型值见第 5.1 节；确定后在配置中给出 |
| 参数口径 | 新能源装机容量 | 光伏装机常按直流侧峰值（MWp）统计，数值高于交流侧额定功率。`renewableInstalledMW` 应采用与供电协议一致的口径 |
| 未解决 | 浮点时刻 | SOC 下穿等解析边界不对齐整分钟。合成例中出现 7.9999999999999964 min 的转换时刻，以及约 3.6×10⁻¹⁵ min 的退化区间，缺供量随之出现 4.7×10⁻¹⁷ MWh 的数值残差；宿主若以 `physicalENSMWh === 0` 判定无缺供，会误报。可选做法有两种：在能量账本容差内把边界吸附到相邻的整步、事件或终点时刻（可能改变既有算例的区间划分）；或者只在输出中增加舍入后的展示字段 |
| 未解决 | 放宽后的储备耗尽没有定义出口 | `reserveRelease=approved` 后 SOC 降到 minMWh，只能以 `ENERGY_BOUNDARY` 停算，没有对应的状态转换 |
| 未解决 | 宿主许可没有时效 | `recovery.k11Other`、`gridRestorePriority` 等事实上报后一直有效，直到被新值覆盖。V1.4 的调度许可已带时效，建议其余许可也增加 `validUntilMin` |

## 9 复验

```sh
python tools/build_model.py --check
node --test
node tools/verify_acceptance.cjs
python -X utf8 history/stage1/verify_evidence.py
node history/ems/verify.cjs
```

定稿时的运行结果：

- V1.6 的 AST 与 SCXML 逐字节一致。
- 57 项测试全部通过。
- 回执与重算一致，仅 `ruleTableVersion` 由 1.2 变为 1.6。
- 23 份历史凭证与两轮黑启动的哈希一致。
- EMS 历史执行器重建的 6 份输出哈希一致。

检查点保存的模型、引擎文件指纹有变化，修订前保存的检查点在新引擎上会被拒绝恢复；这是原有的版本保护机制。

## 10 改动文件

| 文件 | 改动 |
| --- | --- |
| `engine/model/TR4_V1_6.scxml`、`TR4_V1_6.scxml.json` | 由 `TR4_V1_2.scxml` 逐版改名修订：V1.3 增加瞬时样本、入孤网重新武装和 B 出口次序；V1.4～V1.6 只更新头部说明；AST 重新生成 |
| `engine/model/transition_rules.json` | 版本 1.6；标准来源；K05、K11、K15、K16；M01、M02、M04、M06、M07～M11、L01、L04、U10；`runtime`、`soc_policy`、`phase1`、P1；各版修订记录 |
| `engine/model/scxml_model.cjs`、`tools/build_model.py`、`engine/core/model_integrity.cjs` | 模型文件名与三项 SHA-256 |
| `engine/core/state_machine.cjs` | 第 3 节第 1、2、5、7、8、9 项；V1.3～V1.6 的引擎改动（第 4.1 节） |
| `engine/core/blackstart.cjs` | 第 3 节第 3、4 项；V1.3 的入口、校核和总时长时限 |
| `engine/core/layers.cjs` | 第 3 节第 6 项 |
| `tests/rules.test.cjs` | 15 个合成算例、44 项测试 |
| `examples/blackstart.json` | `soc.bs` 由 null 改为 0.2，即 (minMWh + budgetMWh)/baseMWh |
| `docs/model.md`、`docs/provenance.md`、`README.md`、`history/README.md`、`history/current/README.md`、`history/current/receipt.json`、`history/index.json` | 同步版本、行为说明、来源声明、测试数量与回执版本号 |

## 版本记录

| 文件版本 | 日期 | 模型版本 | 内容 |
| --- | --- | --- | --- |
| 定稿 v1.0 | 2026-11-30 | V1.6 | 下网限值改以报装容量为基数并按功率因数折算；确认越限只记录；全文整理定稿 |
| v0.4 | 2026-11-30 | V1.5 | 并网态黑启动预留、交换功率限值、K16 门槛与黑启动重试按典型值实施；联络线充电不支持，IG 态储能接管预留 |
| v0.3 | 2026-11-30 | V1.4 | 调度逐次许可；按 GB/T 33589-2026、GB/T 47850-2026 原文改写标准依据；修正 380 V 的 T_stab 建议值 |
| v0.2 | 2026-11-30 | V1.3 | 入孤网阈值、SOC_isl、B 出口次序、黑启动时限、T_stab；国标与 IEC 调研 |
| v0.1 | 2026-11-30 | V1.2（未改模型） | 引擎缺陷修复 9 项；36 条已启用规则的实际提交用例 |
