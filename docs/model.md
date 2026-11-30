# 单岛状态机模型 V1.2

本模型回放一个电气岛随时间发生的运行方式变化。每次转换都可以沿着“事件时刻 → 动作反馈 → 规则编号 → 区间电量”核对。阶段一的 S0～S7 是电力电量平衡的**工况编号**，同一工况可以先后经过多个岛级状态。例如，失网和复网发生在同一次回放时，其主状态轨迹可以为 G → I → G。

## 岛级状态与转换

| 主状态 | 物理含义 | 可提交的转换 |
| --- | --- | --- |
| G | 并网带电，由有效公网路径提供参考 | M01 失网后即时保供 → I。M02 计划离网且实际分闸 → I。M03 失网且已确认不能即时保供 → D |
| I | 孤网带电，由本地构网源提供参考 | M04 实际同期合闸并恢复公网参考 → G。M05 已证实物理失电 → D。M11 触及黑启动储备保护并受控停机 → D |
| D | 全岛交流失电 | M06 公网已向死母线实际送电 → G。M07 黑启动前提满足并进入步序 → B |
| B | 正在执行黑启动步序 | M08 末步实际完成且逐步校核通过 → I。M09 明确物理失败 → D。M10 项目允许中止黑启动且已受控恢复公网供电 → G |

新建实例从 `UNINITIALIZED` 装载，经 `fsm.init` 接受 G、I 或 D。纯离网项目只接受 I 或 D。初始化需要 `approved: true`，初态或许可有误时进入 `INIT_REJECTED` 并给出 `initError`。两个诊断节点的物理驻留时间均为零。

进入同一目标模式可以有不同原因。M05 与 M11 均到 D，只有 M11 将 `controlledShutdown` 置为真，后续 M07 因此增加 K16 接续电源窗口检查。回放器合并同刻实际反馈后，在 I 中依次判断 M05、M04、M11，每帧至多提交一条主模式转换。并离网项目在 D 中优先核对 M06，排除可执行或在途的公网复电后才可考虑 M07。

**引擎修订（2026-11）。** B 与 I 一样只能由本地源建压：M07 提交前及 B 驻留期间均核对 PCC 实际分闸，合位即以 `PCC_MODE_MISMATCH`（`detail.mode = "B"`）停算，防止黑启动向公网侧反送电。黑启动储能处于故障或检修退出时，已上报的 K11（`recovery.k11Other`）失效并记 `BLACKSTART_PERMIT_INVALIDATED`，修复后须重新上报。宿主已上报 K11 而 M07 仍未提交时，按原因变化记 `BLACKSTART_WAITING`，原因为 `GRID_RESTORE_PRIORITY`、`K16_WINDOW_PENDING` 或 `BLACKSTART_RESERVE_INSUFFICIENT`。同一帧既确认黑启动失败（M09）又确认公网已复电（M10）时以 `BLACKSTART_EXIT_CONFLICT` 停算，须按实际先后拆帧。孤网参考源跳闸或退出后，本帧既无 F03／F05 接管也无 M05 失电事实时，以 `REFERENCE_SOURCE_LOST` 停算。黑启动步骤校核须在保持到期后回传：到期时尚无校核帧则为 `WAIT_CHECK` 等待；指向本步的校核帧缺项才记未知并停算；指向其他步骤的回传不作本步证据，记 `FEEDBACK_FOR_OTHER_STEP`。修订记录与复现见[引擎修订记录](engine-review.md)。

[岛级模型原文](../engine/model/TR4_V1_2.scxml) · [逐行转换条件与守卫](../engine/model/transition_rules.json)

## 设备状态与动作反馈

规则表共有 39 行，分为以下五层。M 由 SCXML 提交。回放器按实际开关位置、设备反馈、负荷状态和运行许可处理其余各层。

| 层 | 行号 | 读法 |
| --- | --- | --- |
| M 岛级主模式 | M01～M11 | 对应上表四个物理状态 |
| F 在线源组合及参考源 | F01～F08 | G0、GG 分别为并网无／有在线柴发。IE 为储能参考、无在线柴发，IEG 为储能参考且有在线柴发，IG 为柴发参考。BS、NONE 分别对应 B、D |
| U 单台机组 | U01～U10 | 启动依次经过 OFF、STARTING、WARMING、READY、ONLINE。卸载、冷却、闭锁由后续规则处理 |
| X 元件与开关 | X01～X06 | 记录故障隔离、转供、倒闸和修复。按实际位置及仍生效的退出原因重建拓扑 |
| L 负荷组与减载级别 | L01～L04 | 按容量或 SOC 条件触发减载，恢复需满足分组许可及保持时间。当前减载级别为 L0～L3。L04 在无剩余在供可切组时受理，不要求项目配满三级 |

例如，储能正在给孤网提供参考时，柴发收到启动许可仅触发 U01。待其实际合闸且具备带载能力，U04 才将机组置为 ONLINE，F01 随后把 IE 更新为 IEG。此时主模式仍为 I，因而仅统计 M 转换会漏掉这次接管过程中的设备动作。

规则表列出 K01～K16 共 16 个守卫，涵盖带电路径、本地参考、快速平衡、稳态及备用、同期、机组启停、负荷、黑启动与恢复窗口等条件。首期显式禁用 F04、X05、X06。工程适用范围为单岛，跨岛供电、分岛或并岛需要另外建立多岛模型。

[设备层定义与反馈处理](../engine/core/layers.cjs) · [实际接管能力核对](../engine/core/transfer.cjs)

## 场景输入

| JSON 路径 | 单位或取值 | 用途 |
| --- | --- | --- |
| `islandId`、`stepMin`、`endMin` | 标识、分钟、分钟 | 确定回放对象、主步长和终点。事件与能量边界可把主步切成多个区间 |
| `init` | `projectType` 为 `grid_tied` 或 `off_grid` | 记录初始运行方式 `initialMode`、许可 `approved`，必要时记录是否承接受控停机 |
| `config` | `reference`、`switches`、`sources`、`storage`、`units`、`loads`、`soc` | 给定初始参考、设备状态和边界。储能能量用 MWh，SOC 及充放电效率用 0～1 比例 |
| `demandMW`、`supply` | 负荷组功率用 MW，`supply.balanceBy` 指定平衡源 | 给出初始负荷及功率分配。后续事件帧可更新这两项 |
| `events[]` | `id`、`timeMin`，以及该时刻的字段 | `facts` 给出已核实事件。`actions` 携带规则号、设备 ID 和动作 `token`。`transferEvidence` 可给出接管前出力、可用范围和路径校核等证据 |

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

[能量账本](../engine/core/ledger.cjs) · [潮流与短路断面索引](../engine/core/mode_index.cjs)
