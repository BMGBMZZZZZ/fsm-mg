# 单岛状态机模型 V1.18

本模型回放一个电气岛随时间发生的运行方式变化。每次转换都可以沿着“事件时刻 → 动作反馈 → 规则编号 → 区间电量”核对。阶段一的 S0～S7 是电力电量平衡的**工况编号**，同一工况可以先后经过多个岛级状态。例如，失网和复网发生在同一次回放时，其主状态轨迹可以为 G → I → G。

## 岛级状态与转换

| 主状态 | 物理含义 | 可提交的转换 |
| --- | --- | --- |
| G | 并网带电，由有效公网路径提供参考 | M01 失网后即时保供 → I。M02 计划离网且实际分闸 → I，要求 SOC≥SOC_isl。M03 失网且已确认不能即时保供 → D |
| I | 孤网带电，由本地构网源提供参考 | M04 实际同期合闸并恢复公网参考 → G。M05 已证实物理失电 → D，含平衡储能到放电下限、且无在线机组（V1.7）或在线机组可达出力不足（V1.8）的情形。M11 触及黑启动储备保护并受控停机 → D，含入孤网时已低于 SOC_bs 的同刻停机 |
| D | 全岛交流失电 | M06 公网已向死母线实际送电 → G。M07 黑启动前提满足并进入步序 → B |
| B | 正在执行黑启动步序 | 出口按 M10 > M09 > M08 仲裁。M10 项目允许中止黑启动且已受控恢复公网供电 → G。M09 明确物理失败或超时 → D。M08 末步实际完成且逐步校核通过 → I |

新建实例从 `UNINITIALIZED` 装载，经 `fsm.init` 接受 G、I 或 D。纯离网项目只接受 I 或 D。初始化需要 `approved: true`，初态或许可有误时进入 `INIT_REJECTED` 并给出 `initError`。两个诊断节点的物理驻留时间均为零。

进入同一目标模式可以有不同原因。M05 与 M11 均到 D，只有 M11 将 `controlledShutdown` 置为真，后续 M07 因此增加 K16 接续电源窗口检查。回放器合并同刻实际反馈后，在 I 中依次判断 M05、M04、M11，每帧至多提交一条主模式转换。并离网项目在 D 中优先核对 M06，排除可执行或在途的公网复电后才可考虑 M07。

**引擎修订（2026-11）。** B 与 I 一样只能由本地源建压：M07 提交前及 B 驻留期间均核对 PCC 实际分闸，合位即以 `PCC_MODE_MISMATCH`（`detail.mode = "B"`）停算，防止黑启动向公网侧反送电。黑启动储能处于故障或检修退出时，已上报的 K11（`recovery.k11Other`）失效并记 `BLACKSTART_PERMIT_INVALIDATED`，修复后须重新上报。宿主已上报 K11 而 M07 仍未提交时，按原因变化记 `BLACKSTART_WAITING`，原因为 `GRID_RESTORE_PRIORITY`、`K16_WINDOW_PENDING` 或 `BLACKSTART_RESERVE_INSUFFICIENT`。项目不允许中止黑启动，而同一帧既确认黑启动失败（M09）又确认公网已复电（M10）时，以 `BLACKSTART_EXIT_CONFLICT` 停算，须按实际先后拆帧；允许中止时按 V1.3 的出口次序由 M10 提交。孤网参考源跳闸或退出后，本帧既无 F03／F05 接管也无 M05 失电事实时，以 `REFERENCE_SOURCE_LOST` 停算。黑启动步骤校核须在保持到期后回传：到期时尚无校核帧则为 `WAIT_CHECK` 等待；指向本步的校核帧缺项才记未知并停算；指向其他步骤的回传不作本步证据，记 `FEEDBACK_FOR_OTHER_STEP`。修订记录与复现见[引擎修订记录](engine-review.md)。

**V1.3 模型修订（2026-11-30）。** 以下四项改动了 SCXML 或规则表，V1.2 原件保存在 [EMS 历史参考包](../history/ems/算例/运行依赖/)。

- **入孤网即低于预留阈值。** M01、M02 由 G 进入 I 时，两个 SOC 门闩重新武装。若此时参考储能组的 SOC 已在某个阈值处或以下，且 SOC 最低的储能须交流放电，回放器在同一时刻以新帧号发送瞬时样本（`fsm.soc` 带 `instant: true`），SCXML 按一次下穿处理。到 SOC_bs 时，有在线机组则先执行 F03，否则同刻提交 M11；到 SOC_shed 时走 L01 的 SOC 分支。入孤网时 SOC 已低于 SOC_start，则按 K13 同刻申请启机。M08 后两个门闩仍解除武装，按回差复位。
- **计划离网要求 SOC_isl。** 启用 SOC_bs 的项目须配置 `soc.isl`，且其值高于 SOC_bs，取值宜按 SOC_bs 加桥接能量对应的 SOC 确定。参考组最小 SOC 低于 SOC_isl 时报计划离网完成，以 `PLAN_ISLAND_SOC_INSUFFICIENT` 停算；未配置 `soc.isl` 时以 `SOC_ISL_REQUIRED` 停算。
- **B 态出口按物理事实优先。** 出口仲裁次序为 M10 > M09 > M08：公网已实际复电时，即使同一帧报告黑启动失败或末步完成，也按 G 记录。项目不允许中止黑启动时，同帧失败与复电仍按冲突停算。
- **黑启动时限与公网稳定时间。** 每个步骤可选配置 `entry_timeout_s` 和 `check_timeout_s`，黑启动整体可选配置 `maxDurationMin`。入口超时或总时长超限走 M09；校核超时属于证据缺失，以 `UNKNOWN_CHECK_TIMEOUT` 停算。配置 `gridStableMin`（K05 的 T_stab，分钟）后，本侧在本帧合上 PCC 并转 G（M04、M06、M10）时，公网侧须已连续可用满该时长，否则以 `GRID_STABLE_TIME_NOT_MET` 停算；起算时刻未知时以 `GRID_STABLE_TIME_UNKNOWN` 停算。起算时刻取 PCC 退出原因全部解除的时刻，或 `facts.gridAvailable: true` 所在帧的时刻。取值依据见[引擎修订记录](engine-review.md)第 5 节：380 V 接入故障后重启须连续 1 min 合格（GB/T 33589-2026 第 10.1.2 条 b），与 IEC 61727 共同满足的区间为 1～5 min；10(6)～35 kV 接入以调度许可为准，T_stab 只是本地必要条件。

**V1.4 调度逐次许可（2026-11-30）。** 依据 GB/T 33589-2026 第 10.1.1、10.2.1、10.3.1 条，10(6)～35 kV 微电网的计划离网（M02）、离网转并网（M04）、依托外部电网复电（M06）和中止黑启动转并网（M10）须经电力调度机构许可；非计划离网（M01，第 10.3.3 条）不需要。项目配置 `dispatchPermitRequired: true` 后，上述转换的提交帧须给出 `facts.dispatchPermit`，格式为 `{id, rule, grantedAtMin, validUntilMin?}`。引擎核对四项：`rule` 与本次转换一致；许可已在操作时刻前下达；许可未过期；同一 `id` 未被使用过。任一不满足即分别以 `DISPATCH_PERMIT_REQUIRED`、`DISPATCH_PERMIT_SCOPE_MISMATCH`、`DISPATCH_PERMIT_NOT_YET_GRANTED`、`DISPATCH_PERMIT_EXPIRED` 或 `DISPATCH_PERMIT_REUSED` 停算。许可记录写入该次转换的 `dispatchPermit` 字段，并随检查点保存。转换结构不变，规则表的 K05、K15 及各条 refs 已注明标准条款。

**V1.5（2026-11-30）。** 转换结构不变，以下由回放引擎执行。

- **并网态也保留黑启动预留**（GB/T 47850-2026 第 4.3 条）。配置了黑启动的项目必须设置 `soc.bs`。并网态参考组储能的交流放电下限同样为 SOC_bs，到下限后停止计划放电，差额由公网平衡并记 `BLACKSTART_RESERVE_HELD`；平衡源为该储能时以 `BLACKSTART_RESERVE_FLOOR` 停算。
- **并网点交换功率限值**（GB/T 33589-2026 第 5.1、10.1.4、10.3.2 条）。配置 `config.pcc` 后，最大上网功率默认取新能源装机容量（`renewableInstalledMW`，按交流侧额定功率计，V1.7）的 20%，最大下网功率默认取报装容量（`contractedCapacityMVA`）的 20%。报装容量为视在功率，按 `importPowerFactor`（默认 1.0）折算为有功（V1.6）；两个比例可通过 `maxExportRatio`、`maxImportRatio` 调整，也可直接给出 `maxExportMW`、`maxImportMW`。并网态逐区间核对，越限按同向连续时段汇总到 `result.pccExchange`，只记录、不停算。计划离网前一区间的交换有功超过最大交换功率的 5% 时，记 `PLAN_ISLAND_EXCHANGE_NOT_PREADJUSTED`。
- **K16 门槛。** 给出 `blackstart.requiredPvMW` 时按定值；否则按“必保负荷当前需求 + 最小充电功率”计算。最小充电功率可用 `minChargeMW` 直接给出，未给出时按黑启动能量预算在 `rechargeHours`（典型值 4 h）内充回计算。定值低于必保负荷时记 `K16_THRESHOLD_BELOW_ESSENTIAL_LOAD`。
- **黑启动重试。** `blackstart.retry` 的典型值为最小间隔 10 min、同一次停电内最多 3 次。间隔未到或次数已满时保持 D，并以 `BLACKSTART_WAITING` 记 `RETRY_INTERVAL_PENDING` 或 `RETRY_LIMIT_REACHED`；`recovery.blackstartRetryReset: true` 表示运行人员复位。
- **默认值留痕。** 未配置而采用的默认值逐项列入 `result.parameterDefaults`，`basis` 区分 `standard`（标准规定）、`project_default`（项目默认值）和 `typical_assumption`（典型值，属工程假设）。
- **不支持与预留。** 不支持黑启动后向并网联络线充电（本项目无此需求）；IG 态参考机组跳闸后由储能构网接管预留至扩展阶段，目前以 `REFERENCE_SOURCE_LOST` 停算。

**V1.7（2026-12-01）。** 转换结构不变，以下由回放引擎执行。

- **解析边界吸附。** SOC 下穿等由能量积分得出的时刻，与相邻的整步、事件、终点或计时到期只差浮点舍入（不足 1e-9 min）时，取自然边界。这样不再产生约 1e-15 min 的退化区间和缺供量数值残差。其余解析时刻保留浮点原值（如 24.999999999999993），展示时宜舍入。
- **储能到放电下限后的出口。** 孤网中平衡储能（`supply.balanceBy`）已到有效放电下限、仍须放电时，储能停止交流输出。无在线机组即物理失电：回放器在同一时刻以新帧号（`storage-exhausted@<分钟>`）派生 `physicalBlackout` 并提交 M05，记 `STORAGE_EXHAUSTED_BLACKOUT`，随后在 D 中继续核账。有在线机组时接管结论未知，以 `STORAGE_EXHAUSTED_TRANSFER_UNRESOLVED` 停算。储备放宽后降到 `minMWh`，以及未启用预留保护的并离网项目降到 `minMWh`，都按此处理；此前两者都以 `ENERGY_BOUNDARY` 停算。
- **恢复类事实的有效期。** `frame.recovery` 可带 `validUntilMin`，适用于同帧上报的各项，如 `k11Other`、`gridRestorePriority`、`deadBusGridComplete`、`dieselContinuation`、`pvAvailableMW`。在 D 中超过该时刻后，这些事实视为未上报并记 `RECOVERY_FACT_EXPIRED`，须重新上报；`validUntilMin` 时刻本身仍有效。不带时沿用原规则：长期有效，直至被新值覆盖或再次进入 D。
- **新能源装机容量口径。** `pcc.renewableInstalledMW` 按供电协议或接入批复中的交流侧额定功率（MW）计，不用光伏直流侧峰值功率（MWp）。

**V1.8（2026-12-01）。** 转换结构不变，以下由回放引擎执行。

- **储能耗尽时的机组接管。** 孤网中平衡储能到有效放电下限、仍须放电且有在线机组时，按简化的 K14 判定。所需出力为在线机组当前出力加该储能原放电功率，可达出力为在线机组本断面可达范围（`unitRanges` 的 `maxMW`）之和。可达出力不小于所需出力乘以 `1 + gensetTakeover.reserveRatio`（默认 0）时，在同一时刻派生 F03：参考机组取可达出力最大者，储能交流出力置 0，记 `STORAGE_EXHAUSTED_GENSET_TAKEOVER`。可达出力不足时派生 M05。任一在线机组缺可达范围，或 `gensetTakeover.enabled` 为 `false` 时，仍以 `STORAGE_EXHAUSTED_TRANSFER_UNRESOLVED` 停算。该判定只核稳态容量，不核突加负荷时的频率、电压瞬态。
- **机组平衡。** 孤网中 `supply.balanceBy` 可为参考机组。功率变化先由参考机组承担，再按可调余量从大到小分给其他有可达范围的在线机组，各机组均不越出可达范围。
- **扩展阶段。** 柴发黑启动与 F04 当时一并列入扩展阶段；柴发黑启动已在 V1.10 实现，F04 已在 V1.11 启用。

**V1.9（2026-12-05）。** 转换结构不变。对照 IEEE Std 2030.7-2017、IEEE Std 2030.8-2018、IEEE Std 1547.4-2011 和 IEEE Std 2030.9-2019，以下由回放引擎按配置执行，未配置时结果与 V1.8 相同。逐条对照、算法和验算见[对照 IEEE 标准的差距分析](ieee-alignment.md)。

- **与 IEEE Std 2030.7-2017 图 4 的对应。** G、I 为稳态 SS1、SS2。M01、M03 属 T1（非计划离网），M02 属 T2（计划离网），M04、M06、M10 属 T3（再并网），B 及 M07～M09 属 T4（黑启动）。D、M05、M11 在该标准中没有对应项。
- **再并网同期证据。** 配置 `reconnection.syncLimits` 后，M04 提交帧须给出 `facts.syncCheck`（压差、频差、相角差、相序）。缺失、超限或相序不一致分别以 `SYNC_CHECK_REQUIRED`、`SYNC_LIMITS_EXCEEDED`、`SYNC_PHASE_ROTATION` 停算。限值由项目给出，引擎不设默认值。M06、M10 是公网向失电母线送电，不需要同期。转 G 的转换记录 `reconnection` 字段。
- **非计划离网后的稳定时间。** 配置 `reconnection.gridStableAfterUnplannedMin` 后，最近一次离开 G 为 M01 或 M03 时，T_stab 取该值（IEEE Std 1547.4-2011 第 4.4.4 条）。
- **孤网备用裕度。** 配置 `islandReserve` 后，孤网态逐区间计算在线机组与储能的上调备用，可选 N-1（`coverLargestUnit`）。不足时段汇总到 `result.islandReserve`，只记录、不停算。
- **应急调度指令（EDO）预案。** 配置 `edo` 后，并网态逐区间按当前实况算出“此刻非计划离网”能否由本地电源接续、须切哪些负荷组，汇总到 `result.edo`。实际发生 M01 或 M03 时与预案对照，不一致记 `EDO_OUTCOME_DIFFERS`。预案不改变 M01、M03 的提交条件。
- **保护定值区。** 配置 `settingGroups` 后，按 `facts.settingGroup` 跟踪当前定值区；与运行方式要求不一致的时段汇总到 `result.settingGroups`，只记录、不停算。
- **IEEE 报告。** `buildIeeeReport(result)` 或命令行 `--ieee-report <文件>` 另行输出调度模式时间线、离网与停电过程的用时、SAIFI／SAIDI／ASAI／MAIDI、各类事件现场须采集的 SOE／OSC／CDC，以及 IEEE Std 2030.8-2018 试验类别的覆盖情况。
- **只核稳态功率。** 备用与 EDO 不核切换瞬间的频率、电压暂态和保护动作。

**V1.10（2026-12-05）。** 转换结构不变。柴发黑启动由回放引擎按配置执行，未配置 `blackstart.genset` 时结果与 V1.9 相同。

- **黑启动电源。** `blackstart.genset` 给出黑启动机组与步序，可与储能黑启动并存，也可单独配置（此时不要求 `soc.bs`）。`blackstart.sourcePriority` 给出选取次序，默认储能在前。M07 选用次序中第一条已就绪的路径，并把所选电源记入该转换的 `blackstartSource`。
- **柴发的 K11。** 宿主以 `recovery.k11Genset` 上报自启动电源、燃料与冷却、闭锁等条件。引擎另核：机组不在故障或检修退出中，处于 OFF、STARTING、WARMING 或 READY，启动次数未达上限；配置 `minFuelHours` 时 `recovery.gensetFuelHours` 已上报且不小于该值。
- **柴发的 K16。** 受控停机（M11）后再次黑启动时，柴发路径以燃料可用时长达标或 `recovery.dieselContinuation` 成立，不看光伏窗口。
- **B 内的步序。** 机组按 U01～U04 启动并合闸带空母线，合闸后可作 `supply.balanceBy`；负荷经 `service` 分批投入。配置 `maxLoadStepMW` 时，单批投入超过该值记 `BLACKSTART_LOAD_STEP_EXCEEDED`，只留痕。
- **M08。** 提交帧的参考源须为该机组，否则以 `BLACKSTART_REFERENCE_MISMATCH` 停算。进入 I 后 F 为 IG，储能转构网须另经 F05。
- **只核稳态与步序。** 不核空充变压器的励磁涌流、突加负荷时的频率与电压暂态、保护灵敏度，这些由暂态仿真和保护整定计算确认后以步序反馈回传。
- **用户确认的两项取向。** 同期限值与并网前稳定时间按国内并网协议配置（GB/T 33589-2026；10(6)～35 kV 以调度许可为准），引擎不内置 IEEE 默认值；EDO 只与实际结果对照，不参与 M01、M03 的判定。

**V1.11（2026-12-05）。** 转换结构不变。以下由回放引擎执行，未配置或未使用时结果与 V1.10 相同。

- **F04（IE → IG）。** I 态、F 为 IE 时，已起动、暖机并同期待并（READY）的机组可由宿主上报 F04：机组合闸并直接接替参考，不经 IEG。提交帧须给出该机组的 `unitRanges`，接替后的出力由可达范围核对把关。冷备或暖机中的机组不能走 F04。SOC_bs 边沿处同帧有可提交的 F04 时不走 M11。
- **储能切回构网、柴发退出。** 柴发黑启动或 F04 之后为 IG。储能以跟网方式并入并充电，条件满足后经 F05 转为构网（IEG），机组经 U05 卸载、U06 分闸（派生 F02，回到 IE）、U07 停机。这一段全部是既有规则。
- **机组燃料核减。** `config.units[].fuel` 给出油箱容积、初始油量、不可用油量和油耗曲线。引擎逐区间按实发出力核减油量，暖机、同期待并和冷却按空载油耗计。可用时长降到 `lowHours` 记 `GENSET_FUEL_LOW`。油尽时派生 U10；该机组是孤网参考且无其他在线机组时同帧派生 M05。加油由事件帧的 `fuel` 上报。结果见 `result.fuel`。
- **黑启动的燃料判据。** 黑启动机组配置了燃料模型时，K11、K16 所用的燃料可用时长由引擎按账面油量折算，折算出力取 `blackstart.genset.fuelBasisMW`，缺省取当前必保负荷；此时不再接受 `recovery.gensetFuelHours`。
- **低负荷运行时限。** `config.units[].lowLoad.maxMin` 允许机组在线出力低于 `unitRanges.minMW`（含空载带母线）运行，超过时限记 `UNIT_LOW_LOAD_DURATION_EXCEEDED`，只留痕。未配置时沿用原规则，低于 `minMW` 即停算。时段见 `result.unitLowLoad`。
- **只核稳态与账面量。** F04 不核切换瞬间的频率与电压暂态；燃料不计启动耗油、油温与海拔修正；低负荷时限不替代厂家对积碳和湿堆积的运行限制。

**V1.12（2026-12-05）。** 岛级转换结构不变，规则表新增 F09。未配置或未使用时结果与 V1.11 相同。

- **F09（IG → IE 或 IEG）。** 孤网参考机组已失去（跳闸、油尽或退出）时，在线储能转为构网并接管参考。宿主可在同一帧上报 F09。配置 `config.essTakeover` 后，宿主未给出接管或失电结论时由引擎派生：储能放电功率上限不小于所需出力乘以 `1 + reserveRatio`，且能量高于有效放电下限。接管后该储能成为平衡源，记 `REFERENCE_GENSET_LOST_STORAGE_TAKEOVER`。不满足时仍按 M05 或停算。参考机组仍在线时用 F05，不用 F09。
- **共用储油罐。** `config.fuelTanks` 给出储油罐，机组以 `fuel.tank` 指向。油量按油箱记账，同罐在运机组的油耗相加；罐内油尽时这些机组在同一帧派生 U10。加油按油箱编号上报。`result.fuel` 分列 `tanks` 与 `units`。
- **低负荷超时只告警。** 经用户确认，`UNIT_LOW_LOAD_DURATION_EXCEEDED` 不派生停机。
- **只核稳态。** F09 不核参考失去瞬间的频率与电压暂态，也不核储能由跟网转构网的切换时间。

**V1.13（2026-12-05）。** 转换结构与规则行不变。未配置时结果与 V1.12 相同，只有 `essTakeover.reserveRatio` 的默认值变了。

- **两级油箱。** 使用共用储油罐的机组可配置日用油箱 `fuel.dayTank`。母线带电（G 或 I）且储油罐有油时，日用油箱保持在 `holdL`，耗油记在储油罐上；储油罐用尽，或岛处于 D、B 时，机组只消耗日用油箱。储油罐用尽记 `FUEL_STORAGE_TANK_EMPTY`，日用油箱低油量记 `GENSET_DAY_TANK_LOW`，日用油箱用尽时该机组派生 U10。
- **黑启动与日用油箱。** 失电时输油泵无电，黑启动机组的日用油箱本身须有油；燃料可用时长按日用油箱加储油罐的可用油量折算。
- **定值区按在线源组合。** `settingGroups.required` 的键可为 G0、GG、IE、IEG、IG，优先于按 G、I、B、D 给出的。F09 的留痕中列出接管后要求的定值区，切换收讫前的时段记为不一致。
- **F09 的功率裕度。** `essTakeover.reserveRatio` 默认 0.2（用户确认），用到时列入 `parameterDefaults`。

**V1.14（2026-12-05）。** 转换结构与规则行不变，三项均由用户确认。

- **输油泵电源。** 储油罐的 `transferSupply` 默认 `independent`（不间断电源或应急段供电），D、B 态照常输油；取 `bus` 时输油泵由本岛母线供电，与 V1.13 相同。这是行为变化：配置了日用油箱而未写 `transferSupply` 的项目，失电期间日用油箱不再只出不进。
- **输油泵流量。** 按理想条件处理，补油瞬时完成。
- **自动切区。** `settingGroups.autoSwitch` 为真时，定值区随运行方式自动切换，逐次记入 `result.settingGroups.switches`，不再记不一致。未配置时仍按宿主回传核对。

**V1.15（2026-12-05）。** 转换结构与规则行不变。配置 `config.powerBalance` 后，孤网功率越限由引擎派生动作；未配置时仍停算。次序由用户确认。

- **缺额。** 所需出力超过储能放电上限与在线机组可达上限之和时，按级切负荷（L01，`cause` 为 `capacity`）；切尽仍不足则 L04、M05。之后才请求备用机组起动。不允许储能短时过载。
- **盈余。** 依次为储能充电、机组降到最小出力、非参考机组退出（U05、U06）、弃电。参考机组不退出。
- **分担。** 平衡源到限后，差额由其他储能和机组承担。弃电与分担逐区间重算，条件消失即恢复；切负荷和机组退出的恢复仍由宿主上报。
- **并网态。** 公网平衡时只把储能计划出力限在功率和能量范围内。
- **不做前瞻。** 机组因盈余退出后负荷回升，会转为切负荷。

**V1.16（2026-12-05）。** 转换结构与规则行不变，均在 `config.powerBalance` 之下，由用户确认。

- **退出保护。** 机组因盈余退出前，须满足：无新能源时其余源带得动当前负荷；储能可用电量够 `exitGuard.coverHours` 小时（默认 2 h，项目默认值，待确认）；可另设 `exitGuard.minSoc`。不满足时机组保持最小出力并弃电。
- **负荷恢复。** 可控源带得动、SOC 已回到 SOC_shed + ΔSOC 以上时，引擎派生 L02，按 `config.restMs` 计 T_rest；其间条件失效派生 L03。
- **机组步序。** 引擎请求起动的机组，其 U02、U03、U04 按起动、暖机时长派生；引擎令其退出的机组按冷却时长派生 U07。
- **弃电优先级。** `curtailOrder` 列出先弃的新能源编号或类型。

**V1.17（2026-12-05）。** 转换结构与规则行不变，均在 `config.powerBalance` 之下，由用户确认。

- **基荷分配。** 宿主未给出力的在线机组优先带基荷，带到经济负载率 `gensetLoadRatio`（默认 0.75，典型假设，待确认）为止，其余由储能调节；储能到限后机组再升到可达上限。宿主给了出力的机组不变。
- **恢复只等 T_rest。** 引擎派生的 L02 不受“当步已减载或已恢复”的限制；宿主上报的 L02 不变。
- **`exitGuard.coverHours`。** 默认 2 h 经确认，可按项目调整。

**V1.18（2026-12-05，归档版本）。** 转换结构与规则行不变，均在 `config.powerBalance` 之下，由用户确认。仍需完善的事项见[待办清单](backlog.md)。

- **机组补电。** 平衡储能 SOC 低于 `gensetChargeSoc`（默认 0.8，典型假设，待确认）时，未给出力的在线机组保持在基荷上限，富余部分给储能充电；到目标 SOC 后改为跟随负荷。
- **按负荷增减台数。** 已有机组在线时，净负荷超过在线机组基荷上限之和即起下一台；退出一台后净负荷不超过其余机组基荷上限之和的 `gensetStopRatio`（默认 0.8，典型假设，待确认）即减一台。
- **`gensetLoadRatio`。** 默认 0.75 经确认。

[岛级模型原文](../engine/model/TR4_V1_18.scxml) · [逐行转换条件与守卫](../engine/model/transition_rules.json)

## 设备状态与动作反馈

规则表共有 40 行，分为以下五层。M 由 SCXML 提交。回放器按实际开关位置、设备反馈、负荷状态和运行许可处理其余各层。

| 层 | 行号 | 读法 |
| --- | --- | --- |
| M 岛级主模式 | M01～M11 | 对应上表四个物理状态 |
| F 在线源组合及参考源 | F01～F09 | G0、GG 分别为并网无／有在线柴发。IE 为储能参考、无在线柴发，IEG 为储能参考且有在线柴发，IG 为柴发参考。BS、NONE 分别对应 B、D |
| U 单台机组 | U01～U10 | 启动依次经过 OFF、STARTING、WARMING、READY、ONLINE。卸载、冷却、闭锁由后续规则处理 |
| X 元件与开关 | X01～X06 | 记录故障隔离、转供、倒闸和修复。按实际位置及仍生效的退出原因重建拓扑 |
| L 负荷组与减载级别 | L01～L04 | 按容量或 SOC 条件触发减载，恢复需满足分组许可及保持时间。当前减载级别为 L0～L3。L04 在无剩余在供可切组时受理，不要求项目配满三级 |

例如，储能正在给孤网提供参考时，柴发收到启动许可仅触发 U01。待其实际合闸且具备带载能力，U04 才将机组置为 ONLINE，F01 随后把 IE 更新为 IEG。此时主模式仍为 I，因而仅统计 M 转换会漏掉这次接管过程中的设备动作。

规则表列出 K01～K16 共 16 个守卫，涵盖带电路径、本地参考、快速平衡、稳态及备用、同期、机组启停、负荷、黑启动与恢复窗口等条件。首期显式禁用 X05、X06（F04 自 V1.11 启用）。工程适用范围为单岛，跨岛供电、分岛或并岛需要另外建立多岛模型。

[设备层定义与反馈处理](../engine/core/layers.cjs) · [实际接管能力核对](../engine/core/transfer.cjs)

## 场景输入

| JSON 路径 | 单位或取值 | 用途 |
| --- | --- | --- |
| `islandId`、`stepMin`、`endMin` | 标识、分钟、分钟 | 确定回放对象、主步长和终点。事件与能量边界可把主步切成多个区间 |
| `init` | `projectType` 为 `grid_tied` 或 `off_grid` | 记录初始运行方式 `initialMode`、许可 `approved`，必要时记录是否承接受控停机 |
| `config` | `reference`、`switches`、`sources`、`storage`、`units`、`loads`、`soc` | 给定初始参考、设备状态和边界。储能能量用 MWh，SOC 及充放电效率用 0～1 比例 |
| `demandMW`、`supply` | 负荷组功率用 MW，`supply.balanceBy` 指定平衡源 | 给出初始负荷及功率分配。后续事件帧可更新这两项 |
| `events[]` | `id`、`timeMin`，以及该时刻的字段 | `facts` 给出已核实事件。`actions` 携带规则号、设备 ID 和动作 `token`。`transferEvidence` 可给出接管前出力、可用范围和路径校核等证据 |
| V1.18 可选参数 | `config.powerBalance.gensetCharge`（布尔）、`gensetChargeSoc`（0～1）、`gensetCommit`（布尔）、`gensetOrder`（机组编号数组）、`gensetStopRatio`（0～1） | 机组给储能补电及目标 SOC；按负荷增减机组台数、起动次序与减机滞环。默认开，0.8、0.8 |
| V1.17 可选参数 | `config.powerBalance.gensetLoadRatio`（0～1） | 未给出力的在线机组带基荷的上限，按 `maxMW` 的比例。默认 0.75 |
| V1.16 可选参数 | `config.powerBalance.exitGuard`（`coverHours` 小时、`minSoc` 0～1）、`autoRestore`、`autoSequence`（布尔）、`curtailOrder`（编号或类型的数组） | 机组退出保护、负荷恢复与机组步序的派生、弃电优先级。`coverHours` 默认 2，两个开关默认开 |
| V1.15 可选参数 | `config.powerBalance`（`enabled`、`gensetExit`，均为布尔） | 孤网功率越限时派生切负荷、机组退出、弃电和源间再分配。未配置时越限即停算 |
| V1.14 可选参数 | `config.fuelTanks[].transferSupply`（`independent` 或 `bus`）；`config.settingGroups.autoSwitch`（布尔） | 输油泵电源；保护定值区自动切换。默认分别为 `independent` 与不自动切区 |
| V1.13 可选参数 | `config.units[].fuel.dayTank`（`tankL`、`levelL`、`unusableL`、`holdL` 升，`lowHours` 小时）；`settingGroups.required` 的键可为 G0、GG、IE、IEG、IG | 日用油箱；按在线源组合给定值区。`essTakeover.reserveRatio` 默认 0.2 |
| V1.12 可选参数 | 动作 `F09`（`id` 为储能）、`config.essTakeover`（`enabled`、`storageIds`、`reserveRatio`）、`config.fuelTanks`（`id`、`tankL`、`levelL`、`unusableL`、`lowHours`）与 `config.units[].fuel.tank` | 参考机组失去后的储能接管；共用储油罐。未配置 `essTakeover` 时引擎不派生 F09 |
| V1.11 可选参数 | 动作 `F04`（`id` 为机组，配 `unitRanges`）、`config.units[].fuel`（`tankL`、`levelL`、`unusableL` 升，`curve` 为 `{mw, lph}` 数组，`lowHours` 小时）、事件帧 `fuel`（`addL` 或 `levelL`）、`config.blackstart.genset.fuelBasisMW`（MW）、`config.units[].lowLoad.maxMin`（分钟） | F04 直接接替、燃料核减与低负荷时限。未配置时不核燃料，低于 `minMW` 即停算 |
| V1.10 可选参数 | `config.blackstart.genset`（`unitId`、`steps`、`minFuelHours` 小时、`maxLoadStepMW`）、`config.blackstart.sourcePriority`（`ess`、`genset` 的次序）、`recovery.k11Genset`（布尔）、`recovery.gensetFuelHours`（小时） | 柴发黑启动的电源、步序与判据。未配置时只有储能黑启动 |
| V1.9 可选参数 | `config.reconnection`（`syncLimits`、`requireSyncCheck`、`gridStableAfterUnplannedMin`）与 `facts.syncCheck`、`config.islandReserve`（`minMW`、`minRatio`、`coverLargestUnit`）、`config.edo`（`reserveRatio`、`renewables`）、`config.settingGroups`（`required`、`initial`）与 `facts.settingGroup`、`config.loads[].customers`、`config.reliability.sustainedMin` | 依次对应再并网同期与非计划离网后的 T_stab、孤网备用裕度、EDO 预案、保护定值区，以及 IEEE 报告中可靠性指标的用户数和持续停电界限。单位与默认值见[对照 IEEE 标准的差距分析](ieee-alignment.md)第 3 节 |
| V1.3～V1.8 可选参数 | `config.soc.isl`（0～1）、`config.gridStableMin`（分钟）、`config.blackstart.maxDurationMin`（分钟）、`steps[].entry_timeout_s` 与 `steps[].check_timeout_s`（秒）、`facts.gridAvailable`（布尔）、`config.dispatchPermitRequired`（布尔）与 `facts.dispatchPermit`、`config.pcc`、`blackstart.retry`、`blackstart.minChargeMW` 与 `rechargeHours`、`recovery.blackstartRetryReset`、`recovery.validUntilMin`（分钟）、`config.gensetTakeover`（`enabled`、`reserveRatio`） | 依次对应计划离网 SOC 门槛、K05 的 T_stab、黑启动总时长上限、步骤入口与校核时限、无 PCC 退出记录时的公网恢复可用时刻，调度逐次许可、并网点交换功率限值、黑启动重试与 K16 门槛，以及恢复类事实的有效期、储能耗尽时的机组自动接管。未配置时采用的默认值列入 `result.parameterDefaults`。配置黑启动的项目必须设置 `soc.bs`，启用 SOC_bs 的项目做计划离网时必须配置 `soc.isl`，10(6)～35 kV 并网的项目应开启 `dispatchPermitRequired` |

同一时刻的反馈放入一帧，时刻取自起点后的相对分钟。相同事件 ID 和内容可重传，同一 ID 有冲突或同刻拆成多帧会被拒绝。回放器完成区间积分、设备反馈和守卫判定后，向 SCXML 提交 `fsm.soc` 与 `fsm.evaluate` 等内部事件。规则表的 `dispatch_phases` 记录 P0～P6 的同刻执行顺序。

**SOC 门槛。** 孤网净放电且同一受控储能集合的 SOC 从阈值上方降到阈值或以下时，模型记录一次下穿。减载阈值为 `config.soc.shed`，黑启动储备阈值为 `config.soc.bs`。达到对应阈值加 `delta` 后可再次触发。M11 要求本帧序号一致、储备下穿有效，并已确认在线柴发无法连续接管且储备放宽不成立。纯离网须启用储备保护，并离网项目可将 `bs` 配置为 `null`。下穿时刻由能量积分得出，宿主通常无法预先在该时刻放置 L01：未设 `config.autoShedPermitted` 时，尚有在供可切组却未处置的 SOC_shed 边沿记 `SOC_SHED_EDGE_UNACTED`。储备边沿处在线柴发能否接管未知时以 `GENSET_TRANSFER_UNRESOLVED` 停算。

[可运行的合成场景](../examples/) · [场景回放与能量边界处理](../engine/core/state_machine.cjs)

## 输出与工程解释

| 字段 | 核对内容 |
| --- | --- |
| `status`、`throughMin`、`stop` | 已完成时为 `completed`。推演中途留下未决条件时，`unresolved` 配合 `throughMin` 给出已核截止时间，`stop.code` 与 `stop.detail` 给出原因。例如失网后能否即时保供未知时为 `GRID_LOSS_TRANSFER_UNRESOLVED`。非法初始化可直接抛错 |
| `final`、`transitions[]` | 终态含 `mode`、`F`、`L`、参考源及设备实况。每条转换可由 `timeMin`、`eventId`、`rule`、`before`、`after` 定位 |
| `intervals[]`、`snapshots[]` | 已核区间用于积分能量。快照保留事件前、故障瞬间、快速接管后或黑启动步骤等零时长断面 |
| `totals`、`loadTotals`、`energyMWh`、`modeHours` | 分别用于总量核账、分负荷组核账、期末储能能量和主模式驻留小时数 |
| `modeIndex`、`networkCompliance` | `pf`、`sc` 按网络版本、设备状态等信息归并潮流与短路断面。缺少网络模型字段时列入 `modeIndex.missing`。网络校核结论只覆盖已提供并核验的潮流点 |

本模型服务于离线事件回放和电力电量核账。实际设备发令、并列许可、保护整定及动态稳定校核由外部系统与工程专业完成。状态机使用其反馈和核验结果。

[能量账本](../engine/core/ledger.cjs) · [潮流与短路断面索引](../engine/core/mode_index.cjs) · [IEEE 对标校核](../engine/core/ieee_checks.cjs) · [IEEE 报告](../engine/core/ieee_report.cjs)
