# 对照 IEEE 微电网标准的差距分析与 V1.9～V1.18 修订

V1.9 把四份 IEEE 标准中状态机能够承担的要求落到了回放引擎和报告里，转换结构（G、I、D、B 与 M01～M11）没有改动。新增的校核全部按配置开启，三份原样算例的输出与 V1.8 逐字节相同。电压、频率和功率的暂态指标仍不在模型范围内，需要由电磁暂态或硬件在环试验给出。

| 标准 | 版本 | 本次读到的范围 | 与状态机的关系 |
| --- | --- | --- | --- |
| IEEE Std 2030.7（微电网控制器规范） | 2017 | 第 4～7 章、附录 B、C | 定义调度与过渡两项核心功能，以及稳态 SS1、SS2 和过渡 T1～T4 |
| IEEE Std 2030.8（微电网控制器试验） | 2018 | 第 4～9 章、附录 B、C | 给出五类试验场景、测量量和现场数据采集要求 |
| IEEE Std 1547.4（分布式电源孤岛系统导则） | 2011 | 第 4.4 节、第 6 章 | 给出并网、转孤岛、孤岛、再并网四种运行方式的要求 |
| IEEE Std 2030.9（微电网规划设计推荐规程） | 2019 | 第 5.2、5.4、9.4、9.5、13.2 节 | 负荷分类、黑启动控制顺序、可靠性指标 |

四份均按上传的原文核对。IEEE Std 1547.4-2011 引用的是 IEEE Std 1547-2003，其中 59.3～60.5 Hz 和 ANSI C84.1 的电压范围针对 60 Hz 系统，本模型不采用这些数值，同期和电压、频率限值一律由项目配置。IEEE Std 1547-2003 表 5 的同期限值和 IEEE Std 1366 的持续停电界限，本仓库没有核对原文。

## 1 状态与转换的对应

IEEE Std 2030.7-2017 第 5.3.2 条和图 4 规定，过渡功能在两个稳态调度模式和四个过渡模式之间切换调度功能。

| 本模型 | IEEE Std 2030.7-2017 | 说明 |
| --- | --- | --- |
| G | SS1 并网稳态 | |
| I | SS2 孤网稳态 | |
| B（M07、M08、M09） | T4 黑启动 | 第 7.2.5 条：步序由各微电网自定，标准不作规定 |
| M01 | T1 非计划离网 | 不间断形成孤岛 |
| M03 | T1 非计划离网 | 未能形成孤岛而失电，其后按第 7.2.3 条 d“按需实施黑启动” |
| M02 | T2 计划离网 | |
| M04 | T3 再并网 | 带电母线之间同期并列 |
| M06、M10 | T3 再并网 | 公网向失电母线送电，即 IEEE Std 1547.4-2011 第 4.4.4 条的断电切换 |
| D、M05、M11 | 无对应项 | 标准没有“全岛失电”这一调度模式；M11 的受控停机是为保留黑启动能量，属本模型的设计 |

规则表的 `runtime.ieee_mapping` 保存同一张表，测试核对它与报告模块一致。

## 2 逐条差距

| 条款 | 要求 | V1.8 的状况 | V1.9 的处理 |
| --- | --- | --- | --- |
| 2030.7 第 6.1 条 | 应急调度指令（EDO）预先算好并持续更新，转入非计划离网时立即执行，含预案减载 | 只在失网帧由宿主给出 `fastTransfer` 或 `transferEvidence` | `config.edo`：并网态逐区间给出预案，并与实际离网结果对照 |
| 2030.7 第 7.2.2 条 | 计划离网五步：受令、把 PCC 的 P、Q 调到 0、设置控制器与保护、形成孤岛、转入孤网稳态调度 | 已有 SOC_isl、调度许可、交换功率预调留痕（GB/T 33589-2026 第 10.3.2 条的 5%） | 增加保护定值区留痕。预调限值仍按国标的 5%，见第 6 节 |
| 2030.7 第 7.2.3 条 | 非计划离网四步：检测、形成孤岛、设置控制器与保护、执行预案动作 | M01、M03 已覆盖前两步和减载 | 同上，定值区留痕；EDO 对照 |
| 2030.7 第 7.2.4 条 | 再并网：电压、相角、频率匹配到规定限值内，设置保护，合闸，恢复非重要负荷 | 同期由宿主计入 `ready`，引擎不核数值 | `config.reconnection.syncLimits`：核对 M04 提交帧的同期证据 |
| 1547.4 第 4.4.4 条 | 公网电压、频率、相序恢复正常后才可再并网；互联装置可延时至多 5 min；非计划事件引起的解列可再延长；三种方式：主动同期、被动同期（同期检查）、断电切换 | 已有 `gridStableMin`，不区分离网原因 | `reconnection.gridStableAfterUnplannedMin`；转 G 的转换记录并网方式 |
| 1547.4 第 4.4.3 条 | 孤岛内应有足够的备用裕度；负荷阶跃、失去一台电源、岛内故障时保持暂态稳定 | 只能由宿主以 `facts.reserveAdequate` 上报 | `config.islandReserve`：逐区间计算上调备用，可选 N-1。暂态稳定不核 |
| 1547.4 第 4.4.1 条 | 并网运行期间，孤岛运行所需的监测与控制信息应保持可用，使过渡可以提前安排 | 无 | EDO 预案的输入即并网态的实时断面 |
| 1547.4 第 4.4.3、6.7 条 | 并网与孤岛两种方式下保护均应配合，可采用自适应保护；形成孤岛时可能需要切换定值 | 定值区管理在宿主封装层 | `config.settingGroups`：跟踪定值区与运行方式是否一致 |
| 2030.8 第 7.1 节表 3～表 5 | 试验须测量离网用时、再并网用时和事件顺序 | 结果里只有转换时刻 | IEEE 报告的 `transitionMetrics` |
| 2030.8 附录 C 表 C.2 | 各类事件须采集 SOE、OSC、CDC | 无 | IEEE 报告的 `dataCollection` |
| 2030.9 第 13.2.1 条 | 可靠性指标 SAIFI、SAIDI、ASAI、MAIDI | 只有缺供电量 | IEEE 报告的 `reliability` |
| 2030.9 第 5.2.2 条 | 负荷分为不可中断与可中断两类 | 已有 `stage: never` 与 1～3 级可切负荷 | 不改，口径一致 |
| 2030.9 第 9.4 节 c) 5) | 黑启动顺序：与公网断开，各电源、负荷支路断开，稳定电源（柴发或储能）建压，电源逐路并入，负荷按优先级投入 | B 态步序只支持储能建压 | 不改。柴发建压仍在扩展阶段，见第 7 节 |
| 2030.7 表 1、表 2；2030.8 第 8 章 | 电压、频率、有功、无功的稳态误差、上升时间、超调、调节时间，电能质量 | 不在范围内 | 不在范围内 |

## 3 新增参数

| 路径 | 单位或取值 | 含义 | 未配置时 |
| --- | --- | --- | --- |
| `config.reconnection.syncLimits` | `dVpct`（%）、`dfHz`（Hz）、`dPhiDeg`（°），均为正数 | M04 合闸瞬间压差、频差、相角差的限值，按绝对值比较，等于限值算合格 | 不核同期 |
| `config.reconnection.requireSyncCheck` | 布尔 | M04 提交帧是否必须带同期证据 | 给出 `syncLimits` 时为 true |
| `config.reconnection.gridStableAfterUnplannedMin` | 分钟，不短于 `gridStableMin` | 最近一次离开 G 为 M01 或 M03 时的 T_stab | 沿用 `gridStableMin` |
| `facts.syncCheck` | `{dVpct, dfHz, dPhiDeg, phaseRotationOk, method?}`，`method` 为 `active` 或 `passive` | M04 提交帧的同期证据 | |
| `config.islandReserve` | `minMW`（MW）、`minRatio`（在供负荷的比例）、`coverLargestUnit`（布尔），至少给一项 | 孤网上调备用的要求值 | 不核备用 |
| `config.edo` | `reserveRatio`（默认 0）、`renewables`（`none` 或 `actual`，默认 `none`）、`enabled` | EDO 预案的裕度，以及新能源当前出力是否计入本地容量 | 不生成预案 |
| `config.settingGroups` | `required`：运行方式到定值区名称的映射；`initial`：初始定值区 | 各运行方式要求的保护定值区 | 不跟踪 |
| `facts.settingGroup` | 定值区名称 | 装置回传的当前定值区（切区收讫） | |
| `config.loads[].customers` | 非负数 | 该负荷组的用户数，用于可靠性指标 | 每组按 1 户 |
| `config.reliability.sustainedMin` | 分钟 | 持续停电的界限 | 5 |

同期限值没有默认值。**用户确认（V1.10）：本项目按国内并网协议取值**，即 `syncLimits` 取并网协议或同期装置整定值，`gridStableMin` 与 `gridStableAfterUnplannedMin` 按 GB/T 33589-2026 与调度许可确定（10(6)～35 kV 以调度许可为准）。引擎不内置 IEEE Std 1547 的同期参数表，IEEE 的数值只在第 6 节作对比。

## 4 新增输出

回放结果中的字段只在对应配置存在时出现。

| 字段 | 内容 |
| --- | --- |
| `transitions[].reconnection` | 转 G 的转换：`busState`（`live_live` 或 `live_dead`）、`method`、同期记录与限值、公网恢复可用时刻、再并网用时、当次采用的 T_stab |
| `islandReserve` | `status`、`policy`、不足时段 `episodes`（起止时刻、要求值、可用值、最大缺额、缺额电量）、合计 |
| `edo` | `policy`、预案时段 `episodes`（结论、须切负荷组、最小裕度）、与实际离网的对照 `outcomes`、各结论的小时数 |
| `settingGroups` | `status`、`required`、当前定值区 `active`、不一致时段 `episodes`、合计小时数 |

新增留痕码与停算码：

| 代码 | 类别 | 含义 |
| --- | --- | --- |
| `SYNC_CHECK_REQUIRED` | 停算 | M04 提交帧缺同期证据 |
| `SYNC_LIMITS_EXCEEDED` | 停算 | 压差、频差或相角差超出限值，`detail.exceeded` 列出超限项 |
| `SYNC_PHASE_ROTATION` | 停算 | 相序不一致 |
| `ISLAND_RESERVE_SHORTFALL` | 留痕 | 孤网备用不足时段开始 |
| `ISLAND_RESERVE_SOURCE_UNKNOWN` | 留痕 | 机组缺可达范围或储能缺放电功率上限，未计入备用 |
| `EDO_ISLANDING_NOT_SURVIVABLE` | 留痕 | 预案结论为 `insufficient` 或 `no_reference` 的时段开始 |
| `EDO_OUTCOME_DIFFERS` | 留痕 | 实际离网结果与预案不一致 |
| `SETTING_GROUP_MISMATCH` | 留痕 | 定值区与运行方式不一致的时段开始 |

IEEE 报告由 `buildIeeeReport(result, {customers, sustainedMin})` 生成，命令行用 `--ieee-report <文件>`。它只读取回放结果，包含 `dispatchModes`、`transitionMetrics`、`reliability`、`dataCollection`、`scenarioCoverage`，并附上面三项校核结果。

## 5 计算方法、假设与适用范围

**孤网备用。** 可用上调备用为在线机组的（可达上限 − 当前出力）之和，加有效储能的（放电功率上限 − 当前交流出力）之和。储能已到放电下限时计 0。要求值取 `minMW` 与 `minRatio × 在供负荷` 中的大者。`coverLargestUnit` 为真时，对每个出力为正的在线电源，要求其余电源的备用不小于该电源的当前出力，取缺额最大的一台。

**EDO 预案。** 本地容量为能量高于放电下限的有效储能的放电功率上限之和，加有可达范围的在线机组的可达上限之和。须满足的条件为：本地容量 ≥（在供负荷 + 交流辅电 + 网损）×（1 + `reserveRatio`）。不满足时按减载级别从 1 到 3 整级切除，直到满足。

**可靠性指标。** 某区间内负荷组有需求而供电不足、且不在批准的免责停电内，计为停电；相邻停电区间合并为一次。统计期为本次回放的时长，不折算为年值。

- SAIFI = Σ(持续停电次数 × 用户数) / 总用户数
- SAIDI = Σ(持续停电时长 × 用户数) / 总用户数，分钟
- CAIDI = SAIDI / SAIFI
- ASAI = 1 − Σ(持续停电时长 × 用户数) /（总用户数 × 统计期）
- MAIDI = Σ(用户数 × 停电时长) / Σ用户数，含短时停电

IEEE Std 2030.9-2019 第 13.2.1 条把 ASAI 写作 (1 − LOLP)×100%，这里按停电时长计算。该条的 SAIDI 公式左端误印为 SAIFI。

**假设与限制。**

- 备用与 EDO 只核稳态有功功率。不核无功、能量可持续时间、切换瞬间的频率与电压暂态、保护动作和电动机起动。
- EDO 默认不把新能源计入本地容量，因为扰动中新能源可能脱网。`renewables: "actual"` 按当前出力计入，结论偏乐观。
- EDO 预案只供对照，不改变 M01、M03 的提交条件。失网帧仍须由宿主给出 `fastTransfer` 或 `transferEvidence`。
- 备用、EDO、定值区三项只留痕、不停算。同期证据缺失或超限会停算，因为合闸条件不成立时不能把岛记为并网。
- 定值区不一致按区间统计。同一帧内完成切区的不产生时段。
- 持续停电界限默认 5 min，属典型值，可按项目采用的可靠性统计口径调整。

## 6 与国标的差异

| 事项 | 国标 | IEEE | 模型的取法 |
| --- | --- | --- | --- |
| 计划离网前的交换功率 | GB/T 33589-2026 第 10.3.2 条：宜降至最大交换功率的 5% 以内 | 2030.7 第 7.2.2 条 b：把 P、Q 调到 0；2030.8 第 5.1 节：降到接近零电流 | 沿用 5%，`pcc.islandPreadjustRatio` 可调小 |
| 再并网前的等待时间 | GB/T 33589-2026 第 10.1.2 条 b：380 V 接入须连续 1 min 合格；10(6)～35 kV 以调度许可为准 | 1547.4 第 4.4.4 条：可延时至多 5 min，非计划解列可再延长 | `gridStableMin` 与 `gridStableAfterUnplannedMin` 由项目给出 |
| 再并网的许可 | GB/T 33589-2026 第 10.2.1 条：须经调度许可 | 2030.8 第 5.1 节：再并网指令，或公网恢复正常达规定时间后自动再并网 | 沿用 `dispatchPermitRequired` |
| 黑启动电源 | GB/T 47850-2026（V1.5 已按此实现预留） | 2030.9 第 9.4 节、2030.8 附录 B.1：可调度机组或储能均可 | V1.10 起储能、柴发均可，见第 9 节 |

## 7 仍未覆盖的事项

| 事项 | 依据 | 建议 |
| --- | --- | --- |
| 柴发黑启动 | 2030.9 第 9.4 节 c) 5)；2030.8 附录 B.1 | **V1.10 已实现**，见第 9 节 |
| 用 EDO 自动判定 M01、M03 | 2030.7 第 6.1 条 | **用户确认（V1.10）：只做对照，不参与判定。** 失网帧仍须由宿主给出 `fastTransfer` 或 `transferEvidence` |
| F04（IE → IG，机组在旧参考退出前直接接替） | 四份 IEEE 标准中没有与 F04 逐条对应的条款 | **V1.11 已启用**，见第 10 节。上一版此处所引“2030.7 第 7.2.3 条”有误（该条是非计划离网），已更正 |
| IG 态参考机组跳闸后由储能接管（IG → IE） | 四份 IEEE 标准中没有逐条对应的条款 | **V1.12 已实现（F09）**，见第 11 节 |
| 计划性断电切换再并网 | 1547.4 第 4.4.4 条 | 目前只能表示为 I → D → G（M05 或 M11 后接 M06），没有“按计划停电后并网”的专用规则 |
| 多个孤岛错开再并网 | 1547.4 第 4.4.4 条 | 属多岛模型 |
| 长时间孤网的时钟累积误差 | 1547.4 第 6.1 节 | 需要频率积分，分钟级模型不覆盖 |
| 电压、频率穿越与防孤岛动作时间 | 2030.7 第 7.1 节；2030.8 第 8.2 节 | 由保护与暂态仿真核对；可把结论以 `facts` 回传 |

## 8 验算案例

[`examples/ieee-islanding-cycle.json`](../examples/ieee-islanding-cycle.json) 为 60 min 合成算例。储能 0.6 MW／2 MWh（初始 1.6 MWh），重要负荷 CRIT 0.5 MW（10 户），可切负荷 FLEX 0.4 MW（40 户，1 级）。

```sh
node bin/fsm-mg.cjs examples/ieee-islanding-cycle.json --output cycle.result.json --ieee-report cycle.ieee.json
```

| 时刻（min） | 事件 | 手算 | 结果 |
| --- | --- | --- | --- |
| 0～20 | 并网 | 本地容量 0.6 MW < 负荷 0.9 MW；切 FLEX 后 0.5 MW ≤ 0.6 MW | EDO 为 `shed_required`，须切 FLEX，裕度 0.1 MW |
| 20 | 公网失电，同帧切除 FLEX | 预案与实际一致 | M01，`outcomes[0].consistent = true` |
| 20～21 | 定值区仍为 A | 孤网要求 B | 不一致时段 1 min |
| 20～35 | 孤网，负荷 0.5 MW | 备用 0.6 − 0.5 = 0.1 MW，要求 0.3 × 0.5 = 0.15 MW | 缺额 0.05 MW，0.0125 MWh |
| 35 | 重要负荷降到 0.4 MW | 备用 0.2 MW，要求 0.12 MW | 备用充足 |
| 40 | 公网恢复可用 | 非计划离网后 T_stab = 5 min，最早 45 min 可并 | |
| 50 | 同期合闸，压差 1.5%、频差 0.05 Hz、相角差 6° | 均在 5%、0.2 Hz、15° 以内 | M04，`live_live`，再并网用时 10 min |
| 55 | 恢复 FLEX | FLEX 停电 20～55 min，共 35 min | |

电量：供电 0.9×20/60 + 0.5×15/60 + 0.4×15/60 + 0.4×5/60 + 0.8×5/60 = 0.625 MWh，其中储能放电 0.225 MWh。缺供 0.4×35/60 = 0.2333 MWh。

可靠性：总用户 50 户。SAIFI = 40/50 = 0.8 次／户，SAIDI = 40×35/50 = 28 min／户，CAIDI = 35 min，ASAI = 1 − 1400/(50×60) = 0.5333。

以上数值由 [`tests/ieee.test.cjs`](../tests/ieee.test.cjs) 逐项断言，该文件共 12 项测试，另覆盖同期超限、失电母线送电、N-1 备用、预案随负荷变化、检查点恢复和命令行报告。

[校核函数](../engine/core/ieee_checks.cjs) · [报告模块](../engine/core/ieee_report.cjs) · [规则表 `runtime` 各项](../engine/model/transition_rules.json)

## 9 柴发黑启动（V1.10）

**问题。** V1.9 及以前只有储能黑启动。储能耗尽或黑启动储能不合格时，M07 不成立，纯离网项目会一直停在 D。IEEE Std 2030.9-2019 第 9.4 条 c) 5) 的黑启动步序是：与公网断开，分开各电源与负荷支路，由稳定电源（柴发或储能）建立母线电压，各电源支路逐路并入，负荷按优先级投入。IEEE Std 2030.8-2018 附录 B.1 同样把可调度机组和储能都列为黑启动电源。

**做法。** 转换结构不变（D → B → I 仍为 M07、M08、M09）。引擎在 M07 处选电源，B 内执行所选电源的步骤表。

| 参数 | 取值 | 含义 | 未配置时 |
| --- | --- | --- | --- |
| `config.blackstart.genset.unitId` | `config.units` 中的机组 | 黑启动机组 | 只有储能黑启动 |
| `config.blackstart.genset.steps` | 与储能步骤表同格式 | 柴发黑启动的步序 | 必填 |
| `config.blackstart.genset.minFuelHours` | 小时，大于 0 | 进入黑启动所需的燃料可用时长 | 不核燃料；受控停机后须另给 `dieselContinuation` |
| `config.blackstart.genset.maxLoadStepMW` | MW，大于 0 | 单批投入负荷的上限 | 不核 |
| `config.blackstart.sourcePriority` | `ess`、`genset` 的次序 | 两种电源并存时的选取次序 | 储能在前 |
| `recovery.k11Genset` | 布尔 | 宿主确认的柴发黑启动条件：自启动电源、燃料与冷却、无闭锁 | 柴发路径不成立 |
| `recovery.gensetFuelHours` | 小时 | 当前燃料按预计负荷可运行的时长 | 配置了 `minFuelHours` 时记 `GENSET_FUEL_UNCONFIRMED` |

`minFuelHours` 与 `maxLoadStepMW` 没有标准规定值，由机组厂家数据和项目运行规程确定。只配置柴发时不要求 `soc.bs`，储能黑启动的参数（`budgetMWh`、`pvStableMin` 等）不得出现。

**判据。**

- **M07 的柴发就绪条件。** `recovery.k11Genset` 为真；机组不在故障或检修退出中；机组处于 OFF、STARTING、WARMING 或 READY；处于 OFF 时启动次数未达 `maxAttempts`；配置 `minFuelHours` 时 `gensetFuelHours ≥ minFuelHours`。重试间隔与次数上限与储能路径共用 `blackstart.retry`。
- **K16。** 受控停机（M11）后再次黑启动时，储能路径仍看光伏接续窗口；柴发路径在燃料达标（须配置 `minFuelHours`）或 `recovery.dieselContinuation` 为真时成立。
- **选取。** 按 `sourcePriority` 取第一条就绪且（受控停机后）K16 成立的路径。所选电源写入 M07 转换记录的 `blackstartSource`，IEEE 报告的停电过程中同名字段随之给出。
- **B 内。** 机组经 U01～U04 启动并合闸，合闸后可作 `supply.balanceBy`。负荷由 `service` 分批投入，单批超过 `maxLoadStepMW` 记 `BLACKSTART_LOAD_STEP_EXCEEDED`（只留痕）。
- **M08。** 提交帧的 `reference` 须为该机组，否则以 `BLACKSTART_REFERENCE_MISMATCH` 停算。进入 I 后 F 为 IG；储能以跟网方式并入后，转构网须另经 F05。
- **保持 D 的原因。** `BLACKSTART_WAITING` 增加 `GENSET_OUTAGE_ACTIVE`、`GENSET_STATE_UNCONFIRMED`、`GENSET_START_ATTEMPTS_EXHAUSTED`、`GENSET_FUEL_UNCONFIRMED`、`GENSET_FUEL_INSUFFICIENT`。机组退出期间已上报的 `k11Genset` 作废并记 `BLACKSTART_PERMIT_INVALIDATED`。M08 或 M09 后 `k11Genset` 作废，须重新上报。

**假设与适用范围。**

- 只核步序、许可和稳态有功平衡。空充变压器的励磁涌流与电压跌落、突加负荷和电动机起动时的频率与电压暂态、孤网短路容量下的保护灵敏度，由暂态仿真和保护整定计算确认，结论以各步的 `dynamicPermit` 回传。
- `maxLoadStepMW` 只比较单帧投入负荷的稳态功率之和，不等同于机组的突加负荷能力校核。机组突加负荷能力可参照 ISO 8528-5 的性能等级（版本以项目采用为准，本次未核原文）。
- 机组空载带母线阶段出力为 0 MW。给了 `unitRanges` 且 `minMW` 大于 0 时，须为该机组配置 `lowLoad.maxMin`（V1.11，见第 10 节），否则该阶段会因越下限停算；U04 提交会清除该机组原有的可达范围，须在合闸帧或之后重新给出。
- 一次黑启动只用一台机组建压。多机并列建压、柴发与储能同时建压不在本版范围内。
- 柴发黑启动后 F 为 IG。IG 态参考机组跳闸后由储能接管仍属预留项。
- GB/T 47850-2026 的条款按仓库既有记录引用，本次未核原文。

**验算案例。** [`examples/blackstart-genset.json`](../examples/blackstart-genset.json)，25 min，并网型，储能未配置黑启动。负荷 CRIT 0.4 MW（10 户）、S1 0.3 MW（40 户），DG1 可达范围 0～1 MW，`minFuelHours` 4 h，上报燃料 12 h。

| 时刻（min） | 事件 | 方式 |
| --- | --- | --- |
| 0～1 | 并网，公网供 0.7 MW | G |
| 1 | 失网，无接续电源（M03） | D |
| 2 | 宿主上报 `k11Genset` 与燃料 12 h，选定柴发（M07） | B |
| 2.5、3.5、4.5 | U01 启动、U02 暖机、U03 就绪 | B |
| 5 | U04 合闸带空母线 | B |
| 6 | 投入 CRIT 0.4 MW（不超过 `maxLoadStepMW` 0.5 MW） | B |
| 7 | 末步校核通过，参考源为 DG1（M08） | I，F = IG |
| 9 | L02 恢复 S1 | I |
| 20 | 同期合闸（M04），DG1 并网运行 0.2 MW | G |

手算与回放结果一致：

- 柴油电量 = (0.4 × 3 + 0.7 × 11 + 0.2 × 5) / 60 = 0.1650 MWh（6～9、9～20、20～25 min）。
- 公网电量 = (0.7 × 1 + 0.5 × 5) / 60 = 0.0533 MWh。
- 缺供电量 = (0.4 × 5 + 0.3 × 8) / 60 = 0.0733 MWh（CRIT 1～6 min，S1 1～9 min）。
- 停电过程：1～7 min，共 6 min，其中黑启动 5 min，`blackstartSource` 为 DG1，`restoredBy` 为 `black_start`。
- 可靠性：CRIT 停电恰为 5 min，不大于持续停电界限 5 min，计为短时停电。SAIDI = 40 × 8 / 50 = 6.4 min／户，MAIDI = (10 × 5 + 40 × 8) / 50 = 7.4 min／户。

## 10 F04、机组燃料核减与低负荷时限（V1.11）

本节三项均由用户确认后实现。它们来自运行需要，四份 IEEE 标准没有给出对应的定量要求；油耗曲线、不可用油量、`lowHours`、`maxMin` 都取机组厂家数据和项目运行规程。

### 10.1 问题与做法

| 问题 | 做法 | 性质 |
| --- | --- | --- |
| 储能构网运行（IE）时，热备机组不能在储能退出前直接接替参考，只能先并机（IEG）再走 F03 | 启用 F04：READY 机组合闸并直接接替参考（IE → IG） | 条件不满足时阻止或停算 |
| 柴发黑启动后储能如何切回构网、柴发如何退出 | 既有规则已够用：F05（IG → IEG）→ U05、U06（派生 F02，IEG → IE）→ U07 | 无新增 |
| 燃料可用时长由宿主上报，孤网运行期间不核减 | 机组配置油箱与油耗曲线，引擎逐区间核减，油尽派生 U10 或 M05 | 油尽改变运行方式；低油量只留痕 |
| 空载带母线阶段要求 `minMW = 0`，与机组实际的最小稳定负荷不符 | 低负荷运行时限 `lowLoad.maxMin` | 时限内允许，超时只留痕 |

### 10.2 参数

| 参数 | 取值 | 含义 | 未配置时 |
| --- | --- | --- | --- |
| 动作 `F04` | `{rule:"F04", id, actual:true, approved:true}`，同帧 `unitRanges[id]` | 机组合闸并接替参考 | — |
| `config.units[].fuel.tankL` | 升，大于 0 | 油箱容积 | 不核燃料 |
| `config.units[].fuel.levelL` | 升，0～`tankL` | 初始油量 | 必填 |
| `config.units[].fuel.unusableL` | 升，小于 `tankL` | 不可用油量（死油、吸油口以下） | 0 |
| `config.units[].fuel.curve` | `[{mw, lph}]`，首点 `mw = 0` | 油耗曲线，升每小时；点间线性插值，超出末点按末段外推 | 必填 |
| `config.units[].fuel.lowHours` | 小时，大于 0 | 低油量留痕的阈值，按当前出力折算 | 不留痕 |
| 事件帧 `fuel` | `{机组:{addL}}` 或 `{机组:{levelL}}` | 加油量，或实测油位 | — |
| `config.blackstart.genset.fuelBasisMW` | MW，不小于 0 | 折算黑启动燃料可用时长所用的出力 | 当前必保负荷需求 |
| `config.units[].lowLoad.maxMin` | 分钟，大于 0 | 低于 `unitRanges.minMW` 连续运行的时限 | 低于 `minMW` 即停算 |

### 10.3 判据与算法

**F04。**

- 提交条件：主状态 I，F 为 IE；机组处于 READY 且不在退出掩码中；`actual` 与 `approved` 为真；同帧给出该机组的 `unitRanges`。
- 提交后：机组转 ONLINE，参考源为该机组，F 为 IG。原参考储能保持在线并转为跟网，可在同帧或之后由 `supply.storageMW` 给出充电功率。
- K14 的简化：接替后的稳态出力不得越出 `unitRanges`，越限以 `UNIT_REACHABLE_RANGE_EXCEEDED` 停算。不设裕度。
- 阻止与停算：机组不在 READY 记 `READY_GENSET_REQUIRED`；F 不为 IE 记 `F04_REQUIRES_IE`（已并机的机组用 F03）；缺范围以 `F04_RANGE_REQUIRED` 停算。
- 与 M11 的关系：SOC_bs 边沿处同帧有可提交的 F04，与 F03 同样视为可连续接管，不走 M11。

**燃料。**

- 油耗 q(P) 取曲线在出力 P 处的值。WARMING、READY、COOLDOWN 取 q(0)；ONLINE、UNLOADING 取 q(实发出力)；OFF、STARTING、LOCKED 不计。
- 区间耗油 = q × 区间时长。可用油量 = 账面油量 − `unusableL`。可用时长 = 可用油量 ÷ q。
- 区间在两个时刻截断：可用油量为零；可用时长降到 `lowHours`。前者派生 U10 并记 `GENSET_FUEL_EXHAUSTED`，后者记 `GENSET_FUEL_LOW`（回到阈值以上后重新武装）。
- 油尽后的去向：非参考机组只跳闸，其出力由平衡源承担；孤网参考机组且无其他在线机组，同帧派生 M05；仍有其他在线机组，以 `GENSET_FUEL_EXHAUSTED_UNRESOLVED` 停算；黑启动步序中的黑启动机组，以 `BLACKSTART_FUEL_EXHAUSTED` 停算。
- 黑启动：K11 与 K16 用的燃料可用时长 = 可用油量 ÷ q(`fuelBasisMW`)，与 `minFuelHours` 比较。配置了燃料模型又上报 `recovery.gensetFuelHours` 时以 `GENSET_FUEL_SOURCE_CONFLICT` 停算。
- 实测油位 `levelL` 高于账面值的部分计入加油量，低于的部分计入耗油量。

**低负荷时限。**

- 在线机组实发出力低于 `unitRanges.minMW` 的时刻起算，回到下限以上、机组退出或失电时结束。
- 连续时长达到 `maxMin` 仍未结束，在该时刻记 `UNIT_LOW_LOAD_DURATION_EXCEEDED` 一次，不停算。出力上限仍按 `maxMW` 停算。

### 10.4 假设与适用范围

- F04 只核许可、机组阶段和稳态出力。合闸瞬间的同期、参考切换时的频率与电压暂态、储能由构网转跟网的控制切换不在分钟级回放范围内，须由暂态仿真确认。
- F04 不要求原参考储能退出，也不判断它是否仍有构网资格；储能退出、故障由宿主另行上报。
- V1.11 的燃料模型每台机组一个油箱；V1.12 起支持共用储油罐（第 11 节）。不计启动过程耗油、油温与海拔对油耗的修正、日用油箱与储油罐之间的输油。
- 油耗曲线按稳态工况。频繁变载时的实际油耗会高于曲线值。
- U01 的燃料是否足够仍由宿主随 `approved` 确认；引擎只在运行中油尽时派生跳闸。
- 低负荷时限是运行规程层面的留痕，不替代厂家对积碳、湿堆积、排温的限制，也不累计多次低负荷运行的总时长。
- IG 态参考机组跳闸或油尽后由储能接管（IG → IE）在 V1.11 中是预留项，V1.12 已由 F09 实现（第 11 节）。未配置 `essTakeover` 的项目仍须在 `GENSET_FUEL_LOW` 之后安排 F05 或加油。

### 10.5 验算案例

[`examples/genset-handover.json`](../examples/genset-handover.json)，40 min，纯离网。负荷 CRIT 0.4 MW、S1 0.2 MW。ESS1 基准 1 MWh，初始 0.5 MWh。DG1 油箱 1000 L，初始 300 L，不可用 20 L，油耗曲线 (0 MW, 20 L/h)、(0.5 MW, 140 L/h)、(1 MW, 260 L/h)，可达范围 0.3～1 MW，`lowLoad.maxMin` 10 min。

| 时刻（min） | 事件 | F | DG1 出力（MW） | ESS1 交流功率（MW） |
| --- | --- | --- | --- | --- |
| 0～10 | 储能构网带全部负荷；5、6、7 min 机组 U01、U02、U03 | IE | 0（6 min 起空载运转） | 放电 0.6 |
| 10 | F04：DG1 合闸并接替参考，储能转充电 | IG | 0.8 | 充电 0.2 |
| 25 | F05：储能切回构网，DG1 降载 | IEG | 0.1 | 放电 0.5 |
| 27 | U05：DG1 卸载 | IEG | 0 | 放电 0.6 |
| 28 | U06：DG1 分闸，派生 F02 | IE | 冷却运转 | 放电 0.6 |
| 33 | U07：DG1 停机 | IE | — | 放电 0.6 |

手算与回放结果一致：

- 油耗：q(0.8) = 140 + (260 − 140) × 0.3 / 0.5 = 212 L/h，q(0.1) = 20 + 120 × 0.1 / 0.5 = 44 L/h。
- 耗油量 = (20 × 4 + 212 × 15 + 44 × 2 + 20 × 1 + 20 × 5) / 60 = 57.8 L（6～10、10～25、25～27、27～28、28～33 min）。期末油量 242.2 L，运行 27 min。
- 柴油电量 = (0.8 × 15 + 0.1 × 2) / 60 = 0.2033 MWh。
- 储能期末能量 = 0.5 − 0.6 × 10/60 + 0.2 × 15/60 − 0.5 × 2/60 − 0.6 × 13/60 = 0.3033 MWh，SOC 0.303，高于 SOC_shed 0.25。
- 低负荷时段：25～28 min，共 3 min，未超过 10 min。
- 全程无留痕项，无失电。

油尽与低油量的验算见 [`tests/genset_fuel_f04.test.cjs`](../tests/genset_fuel_f04.test.cjs)：参考机组带 0.5 MW（140 L/h），可用油量 70 L，30 min 整油尽，同帧 U10 与 M05。

## 11 F09 储能构网接管与共用储油罐（V1.12）

三项均由用户确认：储能可无缝转构网，IG → IE 的接管要实现；低负荷超时只告警；项目为多机共用储油罐。四份 IEEE 标准没有与这三项逐条对应的定量要求。

### 11.1 问题与做法

| 问题 | 做法 | 性质 |
| --- | --- | --- |
| IG 态参考机组跳闸或油尽，只能失电（M05）或停算 | 规则表新增 F09：在线储能转构网并接管参考（IG → IE，仍有其他在线机组时为 IEG） | 宿主上报，或配置 `essTakeover` 后由引擎派生 |
| 每台机组一个油箱，高估共用储油罐项目的可用时长 | `config.fuelTanks`，油量按油箱记账，同罐机组油耗相加 | 罐内油尽时同罐在运机组一并跳闸 |
| 低负荷超时的处置 | 保持只告警 | 无代码改动 |

### 11.2 参数

| 参数 | 取值 | 含义 | 未配置时 |
| --- | --- | --- | --- |
| 动作 `F09` | `{rule:"F09", id:储能, actual:true, approved:true}` | 宿主上报的储能接管 | — |
| `config.essTakeover.enabled` | 布尔 | 是否由引擎派生 F09 | 给出 `essTakeover` 即为真 |
| `config.essTakeover.storageIds` | 储能编号数组 | 可转构网的储能及其次序 | `config.storage` 的全部储能，按配置次序 |
| `config.essTakeover.reserveRatio` | 不小于 0 | 功率裕度 | V1.12 为 0，V1.13 起为 0.2 |
| `config.fuelTanks[]` | `{id, tankL, levelL, unusableL?, lowHours?}` | 共用储油罐 | 各机组自带油箱 |
| `config.units[].fuel.tank` | 储油罐编号 | 该机组从哪个储油罐取油；此时 `fuel` 只给 `curve` | 自带油箱，油箱编号取机组编号 |
| 事件帧 `fuel` | 按油箱编号 | 加油或实测油位 | — |

`reserveRatio` 没有标准规定值，取项目对储能过载能力和暂态裕度的要求。

### 11.3 判据与算法

**F09。**

- 提交条件：主状态 I；参考源为机组且该机组已不在线；储能在线且不在退出掩码中。参考机组仍在线时记 `REFERENCE_GENSET_STILL_ONLINE`，正常交接用 F05。
- 引擎派生的条件（简化的 K14，只核稳态）：
  - 所需出力 P_req = max(0, 失去机组在上一区间的出力之和 + 该储能上一区间的交流出力)，充电记为负。
  - 功率：`dischargeMaxMW` ≥ P_req ×（1 + `reserveRatio`）。
  - 能量：储能能量高于有效放电下限（启用 SOC_bs 时为 SOC_bs 对应的能量）。
  - 按 `storageIds` 的次序取第一台满足条件的储能。
- 提交后：参考源为该储能；失去机组的出力从 `supply.unitMW` 移除，该储能成为平衡源；记 `REFERENCE_GENSET_LOST_STORAGE_TAKEOVER`，其中列出 P_req、功率上限、能量和下限。
- 不满足时：宿主上报的跳闸仍以 `REFERENCE_SOURCE_LOST` 停算，并附每台储能的不满足原因（`NOT_ONLINE`、`POWER_INSUFFICIENT`、`ENERGY_AT_FLOOR`、`DISCHARGE_LIMIT_UNKNOWN`）；油尽且无其他在线机组按 M05；油尽但仍有其他在线机组以 `GENSET_FUEL_EXHAUSTED_UNRESOLVED` 停算。
- 接管之后 SOC_shed、SOC_bs 的处理与普通 IE 相同，储能能量不足以长期带载时仍会走减载和 M11。

**共用储油罐。**

- 合计油耗 Q = Σ q_i(P_i)，对同罐所有在运机组求和。可用时长 = (账面油量 − `unusableL`) ÷ Q。
- 区间在罐内可用油量为零和可用时长降到 `lowHours` 两个时刻截断。
- 油尽时同罐所有在运机组在同一帧派生 U10。其中含参考机组时，按上面的 F09 条件判断接管、M05 或停算。
- 黑启动燃料可用时长 = 可用油量 ÷ (q_bs(`fuelBasisMW`) + 同罐其他机组当前油耗)。
- 实测油位与账面值的差额记在油箱上，不分摊到机组。

### 11.4 假设与适用范围

- F09 只核许可、设备在线状态、稳态功率和能量。参考失去瞬间的频率与电压暂态、储能跟网转构网的切换时间、孤网短路容量下降后的保护灵敏度和定值区切换，须由暂态仿真和保护整定计算确认。“无缝”是用户给定的项目前提，引擎不验证。
- P_req 取上一区间的稳态值，不含负荷在该时刻的阶跃。同一帧宿主另给了 `supply` 时，以宿主给出的为准，引擎只在平衡源仍指向失去机组时改写。
- 多台储能时只由一台接管参考，不做多台并列构网的功率分配。
- V1.12 的储油罐模型不计日用油箱，储油罐油尽即断油，偏保守；V1.13 已改为两级（第 12 节）。
- 一台机组只能指向一个储油罐；不支持储油罐之间倒油（可用实测油位 `levelL` 修正账面值）。

### 11.5 验算案例

[`examples/shared-tank-takeover.json`](../examples/shared-tank-takeover.json)，45 min，纯离网。负荷 CRIT 0.4 MW、S1 0.3 MW。DG1 为参考，DG2 定出力 0.3 MW，ESS1 跟网充电 0.1 MW，故 DG1 出力 0.5 MW。两台机组油耗曲线同为 (0, 20)、(0.5, 140)、(1, 260) L/h，共用 TANK1：容积 2000 L，初始 156 L，不可用 40 L，`lowHours` 0.25 h。ESS1 基准 1 MWh，初始 0.5 MWh，放电上限 1 MW，SOC_bs 0.2。`essTakeover.reserveRatio` 取默认值 0.2（V1.13 起；V1.12 时算例写的是 0.1，结论相同）。

手算与回放结果一致：

- 合计油耗 Q = q(0.5) + q(0.3) = 140 + 92 = 232 L/h。可用油量 116 L，可用时长 0.5 h。
- 低油量：可用油量降到 232 × 0.25 = 58 L 的时刻为 (116 − 58) / 232 × 60 = 15 min。
- 油尽：116 / 232 × 60 = 30 min。DG1、DG2 同帧 U10。DG1 耗油 70 L，DG2 耗油 46 L。
- F09：P_req = 0.5 + 0.3 − 0.1 = 0.7 MW；0.7 × 1.2 = 0.84 MW ≤ 1 MW；储能能量 0.5 + 0.1 × 0.5 = 0.55 MWh，高于下限 0.2 MWh。接管成立，F 为 IE。
- 30～45 min 储能放电 0.7 MW，期末能量 0.55 − 0.7 × 0.25 = 0.375 MWh。
- 柴油电量 = 0.8 × 0.5 = 0.4 MWh。全程无缺供。
- 40 min 加油 500 L，期末油量 540 L。

去掉 `essTakeover` 后，同一算例在 30 min 派生 M05 失电，见 [`tests/storage_takeover_tank.test.cjs`](../tests/storage_takeover_tank.test.cjs)。

## 12 两级油箱、F09 后的定值区与默认裕度（V1.13）

三项均由用户确认：燃料改成储油罐加日用油箱两级，日用油箱约 8 h；F09 之后接上保护定值区核对；`essTakeover.reserveRatio` 默认 0.2。

### 12.1 参数

| 参数 | 取值 | 含义 | 未配置时 |
| --- | --- | --- | --- |
| `config.units[].fuel.dayTank.tankL` | 升，大于 0 | 日用油箱容积 | 机组直接从储油罐取油 |
| `config.units[].fuel.dayTank.levelL` | 升，0～`tankL` | 初始油量 | 必填 |
| `config.units[].fuel.dayTank.unusableL` | 升 | 不可用油量 | 0 |
| `config.units[].fuel.dayTank.holdL` | 升，大于 `unusableL`，不超过 `tankL` | 输油泵保持的油位 | `tankL` |
| `config.units[].fuel.dayTank.lowHours` | 小时，大于 0 | 日用油箱低油量阈值，按该机组当前油耗折算 | 不留痕 |
| 事件帧 `fuel` | 储油罐编号或机组编号 | 机组编号指该机组的日用油箱 | — |
| `config.settingGroups.required` | 键为 G、I、B、D 或 G0、GG、IE、IEG、IG | 各运行方式或在线源组合要求的定值区；后者优先 | 不核对 |
| `config.essTakeover.reserveRatio` | 不小于 0 | F09 的功率裕度 | 0.2 |

日用油箱只能与共用储油罐（`fuel.tank`）一起配置。容积按项目实际取值；“约 8 h”是用户给出的项目数据，换算为升须用满载油耗，例如满载 260 L/h 时约 2080 L。

### 12.2 判据与算法

**两级油箱。**

- 输油条件：主状态为 G 或 I（母线带电，输油泵有电），且储油罐可用油量大于零。V1.14 起这一条只适用于 `transferSupply` 为 `bus` 的储油罐，默认的 `independent` 不看主状态（第 13 节）。
- 条件成立：低于 `holdL` 的日用油箱在该时刻补到 `holdL`；储油罐不足时按机组配置次序补到用尽为止。此后机组耗油记在储油罐上，日用油箱油位不变。
- 条件不成立（储油罐用尽，或主状态为 D、B）：机组只消耗自己的日用油箱。
- 区间在以下时刻截断：储油罐可用油量为零；日用油箱可用油量为零；各自的 `lowHours`。
- 留痕：储油罐用尽且有机组靠日用油箱运行，记 `FUEL_STORAGE_TANK_EMPTY`，列出各日用油箱的可用油量和可用时长；日用油箱可用时长降到 `lowHours`，记 `GENSET_DAY_TANK_LOW`。
- 断油：日用油箱用尽且得不到补油时，该机组派生 U10。其后去向与第 10、11 节相同（非参考机组只跳闸；参考机组按 F09、M05 或停算）。有日用油箱的机组不因储油罐用尽而直接跳闸。
- 黑启动燃料可用时长 =（日用油箱可用油量 + 储油罐可用油量）÷（q_bs(`fuelBasisMW`) + 同罐其他机组当前油耗）。日用油箱本身没有可用油量时取 0：失电时输油泵无电，储油罐有油也送不到机组。

**F09 后的定值区。**

- `required` 中按在线源组合给出的键优先。例如 `{IG:"柴发定值区", IE:"储能定值区", IEG:"储能定值区"}`。
- F09 提交时，留痕 `REFERENCE_GENSET_LOST_STORAGE_TAKEOVER` 增加 `requiredSettingGroup`、`activeSettingGroup` 和 `settingGroupSwitchRequired`。
- 从 F09 到 `facts.settingGroup` 回传切区收讫之间的时段，记 `SETTING_GROUP_MISMATCH` 并汇总到 `result.settingGroups`，只留痕、不停算。F03、F04、F05 改变参考源时同样适用。

**默认裕度。** P_req ×（1 + 0.2）≤ `dischargeMaxMW`。未显式配置时在 `parameterDefaults` 中列出，依据标注为项目默认值（用户确认）。

### 12.3 假设与适用范围

- 补油按瞬时完成处理，不计输油泵流量、补油启停的油位回差和输油泵故障。输油泵流量明显小于机组油耗之和时，模型会高估日用油箱油位。
- 以下两条在 V1.14 中已按用户确认调整（第 13 节）。B 态一律按输油停止处理。实际上母线部分带电后输油泵可能已恢复，模型偏保守。
- 输油泵电源取自本岛母线。若输油泵另有不间断电源或独立小机组供电，D 态也能输油，模型会低估可用时长；可在 D 态用机组编号的 `fuel` 事件直接修正日用油箱油位。
- 储油罐不足以补满所有日用油箱时按机组配置次序分配，不代表现场的实际分配。
- 定值区只核“要求的区”和“回传的区”是否一致，不核定值本身。储能构网下短路电流受变流器限流约束，过流保护的灵敏度须由整定计算确认，可能需要改用电压、方向或差动原理，这不在回放范围内。
- 0.2 的裕度是项目默认值，不来自标准。它只覆盖稳态功率，不等同于对 PCS 短时过载能力和负荷冲击的校核。

### 12.4 验算案例

[`examples/day-tank-endurance.json`](../examples/day-tank-endurance.json)，90 min，纯离网。工况与第 11.5 节相同（DG1 参考 0.5 MW，DG2 0.3 MW，ESS1 充电 0.1 MW，TANK1 可用油量 116 L），另给两台机组配日用油箱：DG1 容积 80 L、不可用 10 L、`lowHours` 0.25 h；DG2 容积 79 L、不可用 10 L。初始均为满箱。定值区：IG 要求 `SG-GENSET`，IEG、IE 要求 `SG-ESS`，初始为 `SG-GENSET`。为便于手算，日用油箱取得很小，不代表实际的约 8 h 容量。

| 时刻（min） | 事件 | 手算 |
| --- | --- | --- |
| 0～30 | 储油罐供油，日用油箱油位不变 | 116 / 232 × 60 = 30 min |
| 30 | 储油罐用尽，`FUEL_STORAGE_TANK_EMPTY` | DG1 余 70 L ÷ 140 = 0.5 h；DG2 余 69 L ÷ 92 = 0.75 h |
| 45 | DG1 日用油箱低油量 | 余 35 L ÷ 140 = 0.25 h |
| 60 | DG1 断油跳闸，储能 F09 接管，F 为 IEG | P_req = 0.5 − 0.1 = 0.4 MW；0.4 × 1.2 = 0.48 ≤ 1 MW；储能 0.6 MWh 高于下限 0.2 MWh |
| 60～62 | 定值区仍为 `SG-GENSET`，记不一致 | 2 min |
| 62 | 定值区切到 `SG-ESS` | — |
| 75 | DG2 断油跳闸，F 为 IE，储能带 0.7 MW | 30 + 45 = 75 min |
| 80 | 储油罐加油 600 L，日用油箱补满 | 600 − 70 − 69 = 461 L 留在储油罐 |
| 90 | 结束 | — |

手算与回放结果一致：

- 耗油：DG1 140 × 1 = 140 L，DG2 92 × 1.25 = 115 L。
- 柴油电量 = 0.8 × 1 + 0.3 × 0.25 = 0.875 MWh。
- 储能期末能量 = 0.5 + 0.1 × 1 − 0.4 × 0.25 − 0.7 × 0.25 = 0.325 MWh。
- 全程无缺供。`parameterDefaults` 列出 `essTakeover.reserveRatio = 0.2`。

失电时输油停止的验算见 [`tests/day_tank_settings.test.cjs`](../tests/day_tank_settings.test.cjs)：单机算例在 79.7 min 失电后，只给储油罐加油不能满足黑启动的燃料判据，给日用油箱加 20 L 后才进入黑启动。

## 13 输油泵电源、理想输油与自动切区（V1.14）

三项均由用户确认：输油泵有不间断电源或应急段供电；输油泵流量按理想条件考虑；保护定值区自动切换，可靠性较高。

| 参数 | 取值 | 含义 | 未配置时 |
| --- | --- | --- | --- |
| `config.fuelTanks[].transferSupply` | `independent` 或 `bus` | 输油泵电源。`independent` 为不间断电源或应急段，输油只看储油罐有无可用油量；`bus` 为本岛母线，主状态为 G 或 I 才输油 | `independent` |
| `config.settingGroups.autoSwitch` | 布尔 | 保护装置随运行方式自动切区 | `false`，按宿主回传核对 |

判据与输出：

- `independent`：D、B 态照常把日用油箱补到 `holdL`，黑启动机组失电期间不消耗日用油箱的存量；储油罐用尽后与 V1.13 相同。
- 加油事件之后在同一时刻立即补油。
- `autoSwitch` 为真：某区间要求的定值区与当前不一致时，在区间起点更新为要求的定值区，记入 `result.settingGroups.switches`（`timeMin`、运行方式、`from`、`to`），不记 `SETTING_GROUP_MISMATCH`。F09 留痕带 `autoSwitch:true`。

行为变化一处：配置了日用油箱而未写 `transferSupply` 的项目，D、B 态由“停止输油”变为“照常输油”。`examples/day-tank-endurance.json` 的结果不变（该例在储油罐用尽后才失电）。

假设与适用范围：

- 输油泵流量、补油时间和油位回差不计，是已确认的建模假设。输油泵及其电源（不间断电源的后备时间、应急段自身的电源）故障不在范围内；应急段若就是由本台柴发供电，应取 `bus`。
- 自动切区按不拒动、无延时处理。切区失败、切区期间的保护短时闭锁和定值本身的正确性不在回放范围内。
- 两项都没有对应的 IEEE 条款编号可引，属项目配置。

## 14 孤网功率平衡的派生动作（V1.15）

问题：V1.14 及以前，引擎对电量边界（SOC、燃料）有完整的转换链，对功率边界只做核对，越限即停算。用户确认改为由引擎派生动作，次序为：缺额先切负荷、不允许储能短时过载；盈余先让柴发降到最小出力或退出，再弃光。

IEEE Std 2030.7-2017 把调度功能（dispatch function）列为微电网控制器的核心功能之一，但没有规定缺额与盈余的具体处置次序。本节的次序属项目配置，不引条款编号。

### 14.1 参数

| 参数 | 取值 | 含义 | 未配置时 |
| --- | --- | --- | --- |
| `config.powerBalance` | 对象 | 存在即启用 | 功率越限停算，与 V1.14 相同 |
| `config.powerBalance.enabled` | 布尔 | `false` 时关闭 | `true` |
| `config.powerBalance.gensetExit` | 布尔 | 盈余时是否允许非参考机组退出 | `true` |
| `config.startUnit`、`config.autoStartPermitted` | 既有参数 | 切负荷后请求起动的备用机组及许可 | 不请求起动 |

### 14.2 判据与算法

记 R = 在供负荷 + 交流辅电 + 网损 − 新能源出力（MW），即储能与机组合计须提供的有功。

| 可控源 | 下限 | 上限 |
| --- | --- | --- |
| 储能 | −`chargeMaxMW`；充满时取 0 | `dischargeMaxMW`；非平衡储能到放电下限时取 0 |
| 在线机组 | `unitRanges` 的 `minMW` | `unitRanges` 的 `maxMW` |

- 只在孤网（I）且指定了平衡源时处置。宿主给定的分配不越限时原样采用。
- **缺额（R 大于上限之和）。** 按级派生 L01（`cause` 为 `capacity`），切到 R 不大于上限之和为止。可切负荷切尽仍不足，派生 L04，由其请求 M05。之后按 SOC 起机的同一许可请求备用机组起动（U01）。
- **盈余（R 小于下限之和）。** 先令非参考在线机组退出（U05、U06，末台退出派生 F02）：须已满足最小运行时间，且退出后不致缺额；最小出力大者先退。仍有盈余则弃电（V1.15 为等比例，V1.16 起按优先级，见第 15 节）。新能源出力不足以消除盈余时以 `POWER_SURPLUS_UNRESOLVED` 停算。
- **分担。** 各源先取宿主给定值并限在范围内，差额依次由平衡源、其他储能、参考机组、其他机组承担。
- **并网态。** 公网平衡时只把储能计划出力限在范围内，差额由公网承担。
- 弃电与分担逐区间重算，不改宿主给定值，条件消失即恢复。切负荷和机组退出是状态转换；V1.15 中恢复由宿主上报，V1.16 起由引擎派生（第 15 节）。

输出：`result.powerBalance` 含 `actions`（切负荷、失电、机组退出）、`curtailedMWh`、`curtailedBySourceMWh`、`curtailmentEpisodes`、`redispatchEpisodes`。留痕代码为 `POWER_DEFICIT_LOAD_SHED`、`POWER_DEFICIT_BLACKOUT`、`POWER_SURPLUS_GENSET_EXIT`、`POWER_SURPLUS_CURTAILED`、`POWER_BALANCE_REDISPATCH`。

### 14.3 假设与适用范围

- 只核稳态有功。缺额瞬间的频率跌落、低频减载的动作时间和储能限流期间的电压不在范围内；回放中的切负荷等效为区间起点动作。
- 不做前瞻。机组因盈余退出后负荷回升或光伏回落，会转为切负荷（验算案例即如此）。需要保留机组时把 `gensetExit` 设为 `false`，或由宿主按预测安排。
- 平衡储能到放电下限仍由 V1.7、V1.8 的既有路径处理（F03 接管或 M05），不由其他储能代替。
- 配置了 `lowLoad` 的机组，在派生分配中仍以 `minMW` 为下限。
- 不计爬坡速率、无功与电压。

### 14.4 验算案例

[`examples/island-power-balance.json`](../examples/island-power-balance.json)，120 min，纯离网（V1.16、V1.17 扩充）。储能 1 MWh，初始 0.8 MWh，充放电上限各 0.5 MW，效率各 0.95，SOC_bs 0.2，为参考并平衡。DG1 在线，可达范围 0.1～0.5 MW，宿主给定 0.3 MW，起动、暖机、冷却各 1 min，为备用起动机组。光伏 0.6 MW，负荷 CRIT 0.2 MW、S1 0.1 MW。T_rest 1 min，`coverHours` 2 h，`gensetLoadRatio` 0.75。60 min 起光伏为 0，负荷变为 CRIT 0.5 MW、S1 0.3 MW。

| 时刻（min） | 事件 | 手算 |
| --- | --- | --- |
| 0 | 宿主分配下储能须充电 0.6 MW，超过 0.5 MW | R = 0.3 − 0.6 = −0.3 MW；下限之和 = −0.5 + 0.1 = −0.4 MW，可行。储能 −0.5 MW，DG1 降到 0.2 MW |
| 25.263 | 储能充满；DG1 过保护条件后退出，其后弃光 0.3 MW | 0.2 MWh ÷（0.5 × 0.95）= 0.4211 h。保护：0.3 ≤ 0.5 MW；可用电量（1 − 0.2）× 0.95 = 0.76 MWh ≥ 0.3 × 2 = 0.6 MWh |
| 26.263 | DG1 冷却完毕（U07） | 冷却 1 min |
| 25.263～60 | 弃电量 | 0.3 ×（60 − 25.263）÷ 60 = 0.1737 MWh |
| 60 | 负荷 0.8 MW 大于放电上限 0.5 MW，切 S1，请求 DG1 起动 | 缺额 0.3 MW，一级负荷 0.3 MW |
| 61、62 | U02；U03、U04、F01；L02 起算 | 起动、暖机各 1 min；并机后 DG1 带基荷 0.75 × 0.5 = 0.375 MW，储能 0.125 MW；0.5 + 0.3 = 0.8 ≤ 0.5 + 0.5 MW，T_rest 起算 |
| 63 | L02 提交，S1 恢复 | T_rest 1 min |
| 63～120 | DG1 0.375 MW，储能 0.425 MW | 0.8 − 0.375 |
| 120 | 末态 | 缺供电量 0.3 × 3 ÷ 60 = 0.015 MWh；储能 1 −（0.5 × 2 + 0.125 × 1 + 0.425 × 57）÷ 60 ÷ 0.95 = 0.5553 MWh；柴发电量（0.2 × 25.263 + 0.375 × 58）÷ 60 = 0.4467 MWh |

引擎结果与上表一致，各区间交流侧平衡闭合。

## 15 退出保护、恢复与并机的派生、弃电优先级（V1.16）

三项均由用户确认：机组退出加保护条件；负荷恢复与机组并机由引擎派生；弃电按优先级。

### 15.1 参数

| 参数 | 取值 | 含义 | 未配置时 |
| --- | --- | --- | --- |
| `powerBalance.exitGuard.coverHours` | 小时，不小于 0 | 机组退出前储能须能独立带负荷的时长 | 2（项目默认值，V1.17 经用户确认；列入 `parameterDefaults`） |
| `powerBalance.exitGuard.minSoc` | 0～1 | 机组退出前参考储能的 SOC 下限 | 不核 |
| `powerBalance.autoRestore` | 布尔 | 派生负荷恢复 | `true` |
| `powerBalance.autoSequence` | 布尔 | 派生机组的 U02、U03、U04、U07 | `true` |
| `powerBalance.curtailOrder` | 数组，元素为新能源编号或 `pv`、`wind`、`hydro` | 靠前者先弃 | 按 `config.sources` 的次序 |
| `config.restMs` | 毫秒（既有参数） | 恢复等待时间 T_rest | 不恢复，记 `POWER_BALANCE_RESTORE_UNAVAILABLE` |

### 15.2 判据

**退出保护。** 记 P_L = 在供负荷 + 交流辅电 + 网损（不扣新能源），P_G = 其余在线机组可达上限之和。三条同时满足才退出：

- 功率：P_L ≤ 储能放电上限之和 + P_G。
- 电量：Σ（储能电量 − 放电下限）× 放电效率 ≥ max(0, P_L − P_G) × `coverHours`。
- SOC：配置 `minSoc` 时，参考储能 SOC ≥ `minSoc`。

不满足时机组保持最小出力，盈余改为弃电，记 `POWER_SURPLUS_GENSET_EXIT_HELD` 一次。

**负荷恢复。** 对最深已切级的各组（整级一并恢复），以下同时满足即派生 L02：

- R + 待恢复负荷 ≤ 可控源上限之和。
- 无在线机组时，参考储能 SOC ≥ SOC_shed + ΔSOC。
- V1.16 另要求本步内未切过负荷、未恢复过；V1.17 取消，只等 T_rest（第 16 节）。

首次 L02 起算 T_rest（留痕 `RESTORE_TIMER_PENDING`），到期再派生一次并提交；其间条件失效派生 L03 复位。有负荷因容量不足不能恢复、而备用机组已停稳时，补发起动请求。

**机组步序。** 对引擎请求起动的机组（功率缺额或 SOC 起机）：`startMs` 到期派生 U02，`warmMs` 到期派生 U03，READY 即以最近一次已知的 `unitRanges` 派生 U04，IE 中随之派生 F01。对引擎令其退出的机组，`coolMs` 到期派生 U07。

**弃电优先级。** 按 `curtailOrder` 逐个弃到 0 再弃下一个；未列出的排在其后。

### 15.3 假设与适用范围

- `coverHours` 用当前负荷外推，不是负荷预测；它降低而不能排除“退出后又切负荷”。
- 保护条件和恢复条件在区间边界判定，不在 SOC 穿越 `minSoc` 的时刻另设边界。
- 同期条件按满足处理；起动失败（U08）、跳闸（U10）仍由宿主上报。可达范围未知的机组不派生 U04，记 `POWER_BALANCE_UNIT_RANGE_UNKNOWN`。
- 配置了恢复保持时间、冷负荷、无功核对或恢复批次的负荷组，恢复仍由宿主上报。
- V1.16 中机组并机后宿主未给出力时按最小出力运行；V1.17 改为带基荷（第 16 节）。
- 只给 `supply.pvMW` 合计值时无弃电次序可言。

## 16 基荷分配与恢复等待（V1.17）

三项均由用户确认：`coverHours` 默认 2 h 并开放为参数；柴发优先带基荷到经济负载率，储能留作调节；并机后只等 T_rest 就恢复负荷。

| 参数 | 取值 | 含义 | 未配置时 |
| --- | --- | --- | --- |
| `powerBalance.gensetLoadRatio` | 大于 0，不大于 1 | 未给出力的在线机组带基荷的上限，按可达上限 `maxMW` 的比例 | 0.75（典型值，V1.18 经用户确认；列入 `parameterDefaults`） |
| `powerBalance.exitGuard.coverHours` | 小时 | 见第 15 节 | 2（已确认） |

**基荷分配。** 对象是孤网中宿主未给出力（`supply.unitMW` 中没有该机组的键）、可达范围已知的非平衡在线机组。记 P_base = max(`minMW`, `gensetLoadRatio` × `maxMW`)：

| 所需出力 R | 机组 | 储能 |
| --- | --- | --- |
| R < `minMW` | `minMW` | 充电吸收差额 |
| `minMW` ≤ R ≤ P_base | R | 0 |
| P_base < R ≤ P_base + 储能放电上限 | P_base | R − P_base |
| 更大 | 升到 `maxMW` 为止 | 放电上限 |

宿主给了出力的机组（含显式给 0）仍按宿主值。多台时按编号依次带到各自的 P_base。

**恢复等待。** 引擎派生的 L02 不再受“本主步未执行过普通恢复、当步无减载或源失效锁”的限制：条件成立即起算 T_rest，到期即恢复。宿主上报的 L02 仍受该限制。

假设与适用范围：

- 经济负载率是一个固定比例，不是经济调度：不比较油耗与储能循环损耗，不做前瞻。
- V1.17 中机组带基荷时不主动给储能充电；V1.18 增加补电（第 17 节）。
- 取消当步锁后，抑制“切了又投”只靠 T_rest，`config.restMs` 不宜取 0。
- 0.75 没有标准条款可引，应按机组厂家的油耗曲线核定。

## 17 机组补电与按负荷增减台数（V1.18）

三项均由用户确认：`gensetLoadRatio` 按 0.75；柴发在线且有余量时给储能补电；按负荷自动增减台数。本版为归档版本，仍需完善的事项见[待办清单](backlog.md)。

### 17.1 参数

| 参数 | 取值 | 含义 | 未配置时 |
| --- | --- | --- | --- |
| `powerBalance.gensetCharge` | 布尔 | 机组给平衡储能补电 | `true` |
| `powerBalance.gensetChargeSoc` | 大于 0，不大于 1 | 补电的目标 SOC | 0.8（典型假设，无标准依据，待确认） |
| `powerBalance.gensetCommit` | 布尔 | 按负荷增减机组台数 | 配置两台及以上机组时为 `true` |
| `powerBalance.gensetOrder` | 机组编号数组 | 起动次序；减机按相反次序 | `startUnit` 在前，其余按配置次序 |
| `powerBalance.gensetStopRatio` | 大于 0，不大于 1 | 减机滞环 | 0.8（典型假设，无标准依据，待确认） |

### 17.2 判据

记 P_base,i = max(`minMW`, `gensetLoadRatio` × `maxMW`) 为第 i 台机组的基荷上限，R 为扣除新能源后储能与机组合计须提供的有功。

**补电。** 平衡源为储能且其 SOC 低于 `gensetChargeSoc` 时，未给出力的在线机组保持在 P_base，富余部分 ΣP_base − R 给平衡储能充电，不超过其充电功率上限。到目标 SOC 的时刻切段，其后机组跟随负荷。

**增机。** 已有机组在线，且 R > ΣP_base（在线）时，请求起动次序中下一台已停稳、可达范围已知的机组。同一时间只起一台，起动期间差额由储能承担，储能不够则走切负荷。

**减机。** 对未给出力的非参考在线机组中起动次序最靠后的一台：已满足最小运行时间，且 R ≤ `gensetStopRatio` × ΣP_base（其余机组）时退出。

首台起动仍由 SOC 起机或功率缺额触发；末台退出仍由盈余退出及其保护条件（第 15 节）决定。

### 17.3 假设与适用范围

- 增减机没有持续时间判据，防抖只靠滞环与机组的最小运行、最小停机时间；`minOnMs`、`minOffMs` 取 0 时净负荷在阈值附近波动会频繁起停。
- R 是当前净负荷，不是预测。光伏骤降时先由储能承担，再增机。
- 只给平衡储能补电；多台储能之间不做 SOC 均衡。
- 补电目标与新能源消纳相互牵制：目标取高，次日光伏盈余时弃电增加。
- 0.8、0.8 没有标准条款可引。

### 17.4 验算

以下各例储能 1 MWh、充放电上限各 0.5 MW、效率 0.95；机组可达范围 0.1～0.5 MW，P_base = 0.375 MW。测试见 [`tests/power_balance.test.cjs`](../tests/power_balance.test.cjs)。

| 工况 | 手算 | 引擎 |
| --- | --- | --- |
| 补电：SOC 0.79，负荷 0.3 MW | 机组 0.375 MW，充电 0.075 MW；0.01 ÷（0.075 × 0.95）= 0.1404 h = 8.42 min 到 0.8，其后机组 0.3 MW | 一致 |
| 补电受充电上限 0.2 MW 限制：负荷 0.05 MW | 机组 0.05 + 0.2 = 0.25 MW | 一致 |
| 增机：DG1 在线，负荷 0.6 MW | 0.6 > 0.375，DG2 起动，2 min 并机；其间储能 0.225 MW；并机后 DG1 0.375、DG2 0.225 MW | 一致 |
| 减机：负荷降到 0.25 MW | 0.25 ≤ 0.8 × 0.375 = 0.3，DG2 退出 | 一致 |
| 滞环：负荷降到 0.32 MW | 0.32 > 0.3，两台都保留 | 一致 |
