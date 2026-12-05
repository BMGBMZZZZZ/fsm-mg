# Step 1 双层状态机 · 8760h 电力电量平衡 — 设计中间稿

> 版本 v0.19（2026-12-05）。标注只针对本版：🆕 = 本版新增，✏️ = 本版修改；未标注的内容与 v0.18 相同。
> 思路来源：白板《Step 1 双层状态机 · 8760h 电力电量平衡 思路框架》（定稿）。
> 示例数据全部为合成数据，只用于打通流程，不能用于工程结论。

### 修订记录 ✏️

| 版本 | 里程碑 | 主要内容 |
|---|---|---|
| v0.1 | M1 | 骨架：config / templates / balance（load_following）/ engine（非计划离网、切分、快照）/ io / cli；例 1–3 |
| v0.2 | M2 | 计划离网 M02（预充窗口、SOC 不足顺延）、柴发守卫（按 SOC 启停、最小运行时间、启动延时）、cycle_charging、M11、动作 `bess.charge_from_grid`、储能降额能量守恒、SOC 到限 / 门槛穿越的按实际时刻切段；例 4–10 |
| v0.3 | M3 | 黑启动 B：M07–M10、固定时长 + 线性恢复（分级中点阶梯离散）、新能源经 T_enter 后并入、重试、M11 之后的简化 K16 窗口；例 11–14 |
| v0.4 | M4 | 可行域 B：沿 A 的模式轨迹做 SOC 可达带前向 / 反向递推（按总储能电量，降额连续）、物理强制义务（I 态保重要负荷、B 态保已恢复负荷）、`feasibility.csv`；A 落在 B 内的核对；例 15–16 |
| v0.5 | M5 | 场景集（Pxx、TMY-FS、压力窗口嵌入）、事件生成器（确定性最恶劣、全时刻扫描先粗后细）、组合枚举与组合上限、**精确窗口拼接**、逐要素包络、EENS / 弃电分布、断面标签、多进程；例 17–21；全量批算性能实测 |
| v0.6 | M6 | 前端契约：`case` / `template` / `batch` 三份 JSON Schema（2020-12 子集）、无依赖校验器、两层校验（Schema 单字段 + Python 跨字段）、`template.json` 文件引用、`schema validate / dump` 命令；例 22–25 |
| v0.7 | — | 按第 16 节确认结果修订：M11 之后的黑启动准入改为**前瞻判断**（`k16_mode = lookahead`，默认）；修正 M08 后 SOC ≤ SOC_bs 时 I 态空转一个步长的缺陷（M11 可在 M08 同刻提交）；第 16 节问题 1 已确认；例 26 |
| v0.8 | — | 前端契约保持严格，并加防护：契约版本 `schema_version`、停用键迁移提示与 `schema migrate`、拒绝 NaN / Infinity、oneOf 按所指分支报错、错误带字段中文名、读文件兼容 BOM、整数 2.0 按整数存、与 Ajv 的一致性夹具（CI 交叉校验）；第 16 节问题 8 已确认；例 27 |
| v0.9 | — | 按第 16 节问题 5 的确认结果修订：同一次停电中黑启动成功（M08）后，孤网放电下限与 M11 门槛降为 `blackstart.soc_min`，前瞻条件 ③ 相应改为末 SOC > `blackstart.soc_min`；柴发容量不足以单独接管时**继续运行、记缺供**（不再 M11），孤网中有柴发在线时重要负荷缺供不触发 M05；可行域 B 的孤网义务相应放宽；例 26 重算、例 28 |
| v0.10 | — | 按第 16 节问题 9 的确认结果：前瞻准入的 `hold_h` 默认与黑启动时长 T_bs 绑定（`null` = `duration_h`，默认 1 h），显式填写时以填写值为准；例 26 调整、新增 26e |
| v0.11 | M7（待实现） | 新增交付契约 **balance-output.v1**（第 2 步只读这个包，原始需求见 `docs/contracts/balance-output.v1-requirements.md`）：内部结果到交付包的映射（10.5）、状态码字典与参考源规则、年级 / 窗口级场景与恢复段判定（7.2）、导出范围（9.3）、自检 10 项；柴发在交付包里按一个等效机组 DG 输出；包络与断面标签降为批算辅助输出，不属于交付物 |
| v0.12 | — | 按第 16 节问题 2、4、6 的确认结果：计划离网的 `grid_available_during` 改为**必填**（无默认值）；M05 改为**同刻提交**（缺供开始的时刻进入 D，同一时刻再判 M06 / M07），可行域 B 相应增加 `obligation_break`；新增**事件窗口所需 SOC**（轻量版全局可行集，9.4），输出到 `summary.json` 与批算 `combos.csv`；问题 3、7 维持现状并关闭；例 9b、13、14、15 重算，新增例 29、30 |
| v0.13 | — | 按第 16 节问题 15 的确认结果：孤网中有柴发在线（已投运且有未故障台数）时，储能放电下限与 M11 门槛由 SOC_bs 降为 `blackstart.soc_min`；按需紧急启动的同一时刻即生效；M05 遇柴发启动中不推迟（维持 v0.12，问题 4 补充）；例 28 重算、新增 28c；新增问题 16（M11 之后 M07 的首次判定时刻依赖步长） |
| v0.14 | M7a | 交付包 balance-output.v1 落地：`package.py`（列映射、元件登记、状态码、事件与 PRE / POST 快照、窗口级恢复段）、`checks.py`（10 项自检 + 4 项附加，可对已有目录单独运行）、命令 `package` / `check` / `run --package`；一周合成数据样例 `examples/m7_package`（year + window 两个包，全部自检通过）；问题 12、14 先做成参数（`rated_mw`、`curtail_split`），默认值不变；10.5 补充实现规则（D 态 / B 态未并入时 `on__X = 0`、事件编号、恢复段按逐行比对判定等）；例 31；新增问题 17、18 |
| v0.15 | — | 按第 16 节确认结果：问题 17（D 态 / B 态并入前 `on = 0`）、18（保留扩展字段）关闭；问题 11 按 9.3 默认范围关闭，`batch.json` 新增 `package.export_top`（默认 3，M7b 实现）；新增原则“离网时储能是唯一构网电源，柴发跟网运行、可给储能充电”（问题 19，原则已确认、细节待确认）：交付包孤网参考源只取 ESS；`run --package` 可带目录参数；例 31 加弃电分摊手算 (g)；修正 v0.14 版本说明行的标注图例被误删 |
| v0.16 | M7b | 问题 19 关闭：(a) 柴发给储能充电只用 `cycle_charging`（引擎不改）；(b) 新增 `bess.gf_headroom_mw`（构网功率裕度，I、B 态双向保留，默认 0，现有结果不变）；(c) 没有在役储能时柴发可单独接岛，交付包孤网参考源为“ESS 优先，否则 DG”。M7b：`batch.json` 的 `package` 块（`export_top`、`probability`、`rated_mw`、`curtail_split`）按 9.3 批量导出交付包、自检并记录耗时与磁盘占用；事件组合用精确窗口拼接导出，与整年重算逐行一致；多窗口的恢复段按窗口逐段判定；例 32、33；修正前几版去标注时留下的多余空格 |
| v0.17 | — | 问题 16 关闭：M11 提交后在**同一时刻**按 D 态再判一次 M06 / M07（与 M05 → M07 一致），之后在 D 态内仍按段起点判；M07 的首次判定时刻不再随步长变化。`k16_mode = off` 的结果改变（例 26c、26d 重算，`off` 口径下例 11 的数据 1 h / 15 min 步长都在 1.38 h M07）；默认前瞻口径下现有示例与 CI 批算结果不变，`examples/m3_blackstart` 只是 `BLACKSTART_WAITING` 码提前到 M11 时刻记；新增例 26f（M08 与 M11 同刻，原 26d 的 `off` 部分）、例 34 |
| v0.18 | — | 代码审查修正（不改设计口径，唯一的口径修正是第 1 条，已确认）：(1) 离网瞬间（M01 / M02 同刻）SOC 已在黑启动预留门槛及以下、且无柴发可接管时，同刻按 M11 受控停机处理并走 K16 准入，不再 M01 → M05 → M07（例 35a）；(2) 全部时刻比较统一用切分容差 T_TOL = 10⁻⁷ h，修正“动态时限与事件时刻相距 < 10⁻⁷ h 时守卫错过、推迟到下一步长”（例 35b）；(3) 细扫描不越出 `t_from` / `t_to`，组合上限按算例步长计；确定性计划离网的 `prep_h` 默认 4 h；模板 id 必须唯一；(4) 曲线 / 气象拒收 NaN、inf，曲线行数少于 horizon 时报错，气象分辨率须与 `step_h` 一致；(5) 交付包：自检对 NaN 判不合格，C01 按元件类别独立重算，事件超出年限或不落在区间起点时报错，`curtail_split` 与窗口边界先校验，`run --package` / `batch` 自检失败时退出码为 1，新增附加项 X5（并网点分方向限值），X4 加核唯一性与时刻范围；(6) 校验器 `enum` / `const` 中布尔不等于数（与 Ajv 一致）；(7) `cycle_charging` 须在 I.surplus 含 `bess.charge`，网购充电上限不高于充电门槛；窗口运行为 K16 前瞻留足 T_bs + hold_h；`code_version` 只取本仓库提交号 |
| v0.19 🆕 | — | 交付包 events.csv 同一时刻的行顺序改为“设备事件 → 按引擎提交先后的模式转换”（原按 `event_id` 字母排序，同刻多次转换时状态链断开）；附加项 X3 加核时间顺序与转换首尾相接（例 36）；`ext__l2_codes` 的顺序含义写明、不改；无柴发批算对比与 `hold_h` 取舍写入第 15 节（维持 `hold_h` = T_bs）。电量与状态结果不变 |

## 0 结论

1. 用**纯 Python** 重写一个最小的双层状态机，作为 fsm-mg 的新 `main`。现有 Node.js + SCXML 实现（TR4 V1.8）冻结在分支 `legacy/node-v1.8`，仅作对拍参考。
2. **L1 平衡层**按时序逐步做有功平衡，分配顺序由可配置的**分配模板（Dispatch template）**决定。**L2 事件层**沿用仓库原有的 G/I/D/B 主状态和 M01–M11 规则编号，只负责改写 L1 的边界条件。
3. 不考虑电价等经济因素。目标是用“组合枚举（A）为主、逐时可行域（B）为校核边界”的方法，求出各要素**所有可能的有功功率曲线**及其包络。
4. 任何时刻都**不停算**：缺额时整块切除非重要负荷，仍不足则记为重要负荷缺供；盈余时弃电。所有处理都记原因码。
5. 全面采用**聚合等效**简化：储能聚合为单台，PV 和 WT 各用一条聚合曲线，柴发为 N 台同型机组，负荷分两级，电网只用一组等效上/下网限值。
6. 时间轴按**实际时刻**切段：除事件起止外，SOC 到达上 / 下限、SOC 穿越守卫门槛、柴发启动完成、最小运行时间到期、再并网延时到期、非重要负荷最短停电时间到期，都会插入切分点并记录快照。1 h 步长下的储能能量截断因此不再按“全小时平均功率”摊薄，而是“按功率上限运行到限值，然后转入下一段”。
7. **交付物统一为 balance-output.v1 数据包**：每个导出场景一个目录，都是完整的 8760 h；元件按类型粒度（PV、WIND、ESS、DG、LOAD_IMP、LOAD_NONIMP、GRID），同类电源一个等效机组；时间以分钟计。本步不输出拓扑、无功和功率因数，也不做聚类或断面挑选——这些交给第 2 步。内部结果文件（timeseries.csv 等）保留，作调试和复算用。

## 1 问题定义

| 项 | 内容 |
|---|---|
| 目标 | 给定源网荷储容量和源荷曲线，求各要素逐时有功功率 P(t)，以及跨组合的结果集和包络 |
| 输入 | 新能源出力曲线（PV、WT）、负荷曲线（重要 / 非重要）、设备容量与参数、场景选择、事件方案、分配模板 |
| 输出 | **交付**：balance-output.v1 数据包（10.5），第 2 步只读这个包。**内部**：各要素 P(t)、SOC(t)、模式轨迹、快照、电量账本、可行域；批算另出包络、断面标签、组合指标（辅助，不属于交付物） |
| 不做 | 电价与经济调度、网损与无功（交付包 `P__LOSS__MW` 填 0）、拓扑（母线、馈线、主变、开关位置）、聚类与断面挑选、逐台机组启停、潮流和短路（属 Step 2–8）、调度许可与同期证据、黑启动步序校核 |
| 空间 | 单节点（铜板）平衡；分区约束留到 Step 3/4 |
| 标准口径 | IEEE（见第 13 节） |

## 2 假设与简化（聚合等效）

| 要素 | 本阶段简化 | 留到后续 |
|---|---|---|
| 储能 | 多套聚合为单台等效（P、E、η、SOC 窗口）。部分退出时，退出部分的存储电量冻结、恢复时并回（能量守恒，见 5.3） | 多套之间按 SOC 均衡分摊 |
| 新能源 | PV、WT 各一条聚合曲线 | 分阵列 / 分机组 |
| 柴发 | N 台同型，按台离散开停；常用 N_duty + 备用 N_standby；全站一个最小运行时间。全站一个启停状态（OFF / STARTING / ON）和一个启动延时。交付包里按**一个等效机组 DG** 输出：`unit_rated_MW` = P_unit、`n_installed` = N_duty + N_standby 只作静态参数登记；开机台数 n 只在内部用于最小负载判断，不进交付包（可作扩展列 `ext__dg_units_on`） | 逐台启停、机组差异、燃料库存 |
| 负荷 | 重要 / 非重要两条曲线，非重要负荷整块切除 | 多级、分馈线 |
| 电网 | 一组等效上网 / 下网限值 | 多回进线分配 |
| 事件 | 允许叠加，但只组合合理情形：模式事件（离网）× 至多 1 个设备事件；不考虑 N-2 和共因故障。叠加上限 `max_device_events` 可配置（默认 1） | N-2、共因 |
| 黑启动 B | 固定时长 T_bs；重要负荷按线性斜坡恢复，离散为 N 级阶梯，每级取斜坡在该级的平均值（各级电量与线性斜坡相等）；只由构网储能建压，新能源在建压后 T_enter 并入，柴发在 M08 之后才参与；非重要负荷在 B 期间不恢复 | 逐步序校核、柴发黑启动 |
| 可行域校核 | 储能 SOC 可达带 + 电网 / 柴发容量上下限 | 完整 LP |

**符号约定**：功率单位 MW，能量单位 MWh，时间单位 h。储能放电为正、充电为负；电网下网为正、上网为负；柴发、负荷、弃电、切负荷均取正值。交付包的约定与此一致（发电、储能放电、下网为正，负荷以消耗为正），只有时间改为**分钟**（以场景起点为 0），`duration_h` 仍用小时。

## 3 架构

```mermaid
flowchart LR
  subgraph IN[输入]
    C[case.json<br/>容量·参数·模板·事件]
    P[profiles.csv<br/>pv, wt, load_imp, load_non]
  end
  subgraph L2[L2 事件层（事件驱动）]
    EG[事件生成器<br/>确定性/扫描/蒙特卡洛] --> EQ[事件队列] --> FSM[模式 FSM<br/>G/I/D/B, M01–M11]
    GD[有状态守卫<br/>柴发启停·负荷恢复·SOC 门槛] --> FSM
  end
  subgraph L1[L1 平衡层（时序驱动）]
    SC[步长与切分<br/>1h/15min, 事件时刻切段] --> NET[P_net] --> AL[分配模板链] --> FB[兜底与记账]
  end
  C --> EG
  P --> SC
  FSM -- 模式 + 边界 --> AL
  FB -- SOC/缺供反馈 --> GD
  FB --> OUT[输出：P(t)、SOC、模式、快照、账本、包络、断面标签]
  OUT --> CHK[可行域 B 校核]
```

**分工原则**：
- L1 不带记忆，只依据“当前模式 + 当前边界”在一个时段内分配功率。
- 带记忆的判据（柴发启停与最小运行时间、非重要负荷恢复、SOC 门槛穿越、再并网延时）都放在 L2 的守卫（guards）里。
- L2 写给 L1 的边界（`Bounds`）在 v0.2 增加：`gen_on`（柴发已投运，由守卫决定）、`gen_units_avail`（本段 L1 可调用的台数：已投运，或启动延时为 0 时可按需紧急启动）、`gen_units_total`（未故障台数）。计划离网预充窗口内，L2 把模板换成“预留叠加模板”（见 6.1），L1 本身仍不感知计划离网。
- B 态边界：`bs_restore_frac`（本段重要负荷恢复比例 λ）、`re_available`（新能源是否已并入）。

## 4 L2 模式状态机

主状态沿用仓库原有定义：G 并网、I 孤网、D 失电、B 黑启动。规则编号也沿用（详见 `docs/legacy/model-v1.8.md`、`docs/legacy/transition_rules-v1.8.json`）。在 Step 1 中只保留能量层面的触发条件：

| 规则 | 转换 | Step 1 触发条件（能量层） | 原模型中移出 Step 1 的内容 |
|---|---|---|---|
| M01 | G → I | 非计划离网事件，且储能有可放电功率，或柴发启动延时为 0 且有可用台数 | K01–K03 接管证据 |
| M02 | G → I | 计划离网事件到时，且 SOC ≥ SOC_isl。SOC 不足时**顺延**：保持 G、继续回充，SOC 到达 SOC_isl 的实际时刻再执行 M02；窗口结束仍未到达则取消（`PLAN_ISLAND_CANCELLED`） | 调度许可、PCC 预调到 5% 以内 |
| M03 | G → D | 非计划离网，且无可接管电源 | — |
| M04 | I → G | 非计划离网：电网恢复后再满足 T_enter；计划离网（电网全程可用）：到计划结束时刻直接合环，不计 T_enter | 同期合闸反馈、调度许可 |
| M05 | I → D | 切完非重要负荷后，重要负荷仍有缺供：**同刻提交**（v0.12），即在缺供开始的时刻（该段起点）进入 D，该段按 D 计，并在同一时刻再判 M06 / M07；有柴发在线时不触发，缺额记为重要负荷缺供（`GEN_PARTIAL_SUPPLY`），孤网由柴发维持 | 参考源丧失的证据链 |
| M06 | D → G | 电网恢复时刻与失电时刻取较晚者，再满足 T_enter。优先于 M07 | 检无压许可 |
| M07 | D → B | 黑启动启用；电网仍未恢复（t < 事件结束时刻；电网已恢复、正在等 T_enter 时让位于 M06）；SOC > `blackstart.soc_min`（默认取 SOC_min）；本次停电尝试次数 < `max_attempts`；距上次 M09 ≥ `retry_interval_h`；若失电由 M11 受控停机造成，还须通过 黑启动准入检查，见下方“M11 之后的黑启动准入” | K11、完整 K16（必保负荷 + 最小充电功率）、步序准备 |
| M08 | B → I | 黑启动固定时长 T_bs 结束。之后非重要负荷按 5.5 的恢复守卫投入，柴发按 5.4 守卫启动 | 逐步校核 |
| M09 | B → D | 储能（含已并入的新能源）供不上当级已恢复负荷，功率或能量任一不足；**同刻提交**，该段按 D 计 | 超时、校核失败 |
| M10 | B → G | 黑启动期间到达再并网时刻（电网恢复 + T_enter）；可关闭，关闭时先走完 B（M08），再在同一时刻 M04 | 中止许可 |
| M11 | I → D | 黑启动已启用，SOC 降到预留门槛（平时为 SOC_bs；本次停电已黑启动成功后，或孤网中有柴发在线时，为 `blackstart.soc_min`），包括 B 结束时已低于门槛的情形（与 M08 同刻提交），且**没有柴发能立即运行**（可用台数为 0，或未投运且启动延时 > 0）。柴发能带全部重要负荷净需求时完全接管（`GEN_TAKEOVER_SOC_BS`）；带不全时也继续运行、部分接管（`GEN_PARTIAL_TAKEOVER`），缺额记重要负荷缺供；两种情况储能都保持在门槛（v0.13 起柴发在线时门槛即为 `blackstart.soc_min`，所以储能先放到该值，再由部分接管兜底）。提交后在同一时刻按 D 态再判 M06 / M07（v0.17）。离网瞬间（M01 / M02 同刻）SOC 已在门槛及以下时同样判 M11（v0.18，例 35a），不再等分配后走 M05 | 储备放宽判据、接管裕度 reserveRatio |

**同一时刻的判定顺序**：B 态出口 M10 > M09 > M08（与 legacy 一致；M09 在分配后同刻提交）；随后判返回电网 M04 / M06（可紧接 M08，例 12b）；D 态内 M06 优先于 M07；I 态内依次判 M04、M11（v0.18：M01 / M02 之后同刻也判 M11），M11 提交后随即在**同一时刻**按 D 态重新判定一遍（v0.17，M06 / M07 可紧接，例 26c、34）；分配后若重要负荷缺供且无柴发在线则同刻 M05，随即同样在**同一时刻**按 D 态重新判定一遍（M06 / M07 可紧接，例 13、14），I 态的这次分配作废、不写行。除“M08 → M04”“M08 → M11”“M01 → M11”“M02 → M11”“M05 → M07”“M05 → M06”“M11 → M07”“M11 → M06”这类前一条已在本时刻完成的接续外，每个时刻至多提交一条主模式转换。

**M11 之后同刻再判 M07 的影响**（v0.16 → v0.17，问题 16）：
- M07 的**首次**判定落在 M11 的实际时刻，不再等下一个段起点：`k16_mode = off`、例 11 的数据，v0.16 为 1 h 步长 2.0 h、15 min 步长 1.5 h，v0.17 两者都在 1.38 h（例 34）。
- 之后仍在 D 态内按段起点判（M11 之后的等待不在步长内部搜索最早可行时刻），所以**前瞻口径下的通过时刻仍可能随步长变化**：例 11 的数据 1 h 步长 3.0 h、15 min 步长 2.5 h（光伏 3 h 起，2.5 h 起的预演已有 0.5 h 光伏）。这一点与 v0.16 相同。
- 结果变化只出现在 M11 时刻本身就满足 M07 的情形：`off` 口径一律如此；`lookahead` 只在 M11 时刻的预演已能通过时（例 26c：夜间、`hold_h` = 0）。能量受限时 EENS 往往不变、只是 B 提前（例 26c）；B 提前到夜间也可能使黑启动失败（例 26d `off`：M09）。
- 默认口径（`lookahead`、`hold_h` = T_bs）下，`examples/` 全部示例与 CI 批算（`batch_ci.json`）的转换和电量结果与 v0.16 逐项相同；`m3_blackstart` 只是 `BLACKSTART_WAITING:K16_LOOKAHEAD_HOLD_SHORT` 改在 M11 时刻（20.04 h）记，原 21 h 行不再重复记（原因码只在变化时记）。全量批算（`batch_package.json`）未重跑。

**M05 同刻提交的影响**（v0.10 → v0.12）：
- 不再依赖步长：v0.10 在 1 h 步长下 M05 落在缺供所在小时的末尾，15 min 步长下落在 15 min 段末，孤网时长和 M07 时刻随 Δt 变化；v0.12 两种步长下都落在 SOC 到限 / 守预留的实际时刻。
- EENS：只有当那一段 I 态还能**部分**供重要负荷（储能功率不足，P_bess < P_imp − P_RE）时才会变大，因为同刻进入 D 后这部分不再供。例 14 为 3.33 → 3.83 MWh（多 0.5 MWh = [1, 2) h 储能 0.5 MW 的部分供电）；储能已到下限 / 守预留的情形（例 9b、13）EENS 不变，只是 M05 和 M07 提前。
- 储能功率不足以带全部重要负荷时，离网瞬间即 M05（例 14 在 1.0 h 同刻 M01 → M05 → M07），这与“构网储能是唯一电压源，带不住即失稳”的物理含义一致。

黑启动等待原因以 `BLACKSTART_WAITING:<原因>` 记录（只在原因变化时记）：`GRID_RESTORE_PRIORITY`、`RETRY_INTERVAL_PENDING`、`RETRY_LIMIT_REACHED`、`BLACKSTART_RESERVE_INSUFFICIENT`、`K16_WINDOW_PENDING`（simple 口径），命名沿用 legacy；前瞻口径另有 `K16_LOOKAHEAD_POWER_SHORT`、`K16_LOOKAHEAD_ENERGY_SHORT`、`K16_LOOKAHEAD_END_SOC_LOW`、`K16_LOOKAHEAD_HOLD_SHORT`，通过时记 `K16_LOOKAHEAD_PASS:soc_end=<预演末 SOC>`。

**M11 之后的黑启动准入**（`blackstart.k16_mode`）：

| 取值 | 条件 | 说明 |
|---|---|---|
| `lookahead`（默认） | 在 M11 提交时刻和 D 态每个段起点，从当前 SOC 出发，把 [t, t + T_bs) 的整个黑启动按 5.7 的分配逐段**预演**（同一个分配函数：分级 λ_k、新能源经 T_enter 后并入、盈余充电）。须同时满足：① 每一级储能功率够；② 能量够，不触及 SOC_min；③ 预演结束时 SOC > `blackstart.soc_min`（M08 后的 M11 门槛）；④ M08 后再维持 T_hold：T_hold = `hold_h`，未填（`null`，默认）时取黑启动时长 T_bs（`duration_h`，默认 1 h）；重要负荷由新能源、可立即启动的柴发和储能**全额**承担，储能不低于 `blackstart.soc_min` | 预演用曲线本身作完美预测，设备边界取 t 时刻的值 |
| `simple` | 当前步 P_RE ≥ P_imp | v0.3–v0.6 的口径 |
| `off` | 不加条件 | 只用于对比 |

**黑启动成功后的预留门槛**（v0.9 确认）：同一次停电中 M08 之后，孤网放电下限和 M11 门槛从 SOC_bs 降为 `blackstart.soc_min`（默认 = SOC_min），直到电网恢复（M04 / M06 / M10）为止。预留在黑启动中已经用过，不再为第二次尝试保留；M11 再次触发后，因 SOC ≤ `blackstart.soc_min`，M07 记 `BLACKSTART_RESERVE_INSUFFICIENT`，不再尝试。条件 ③ 因此只要求 B 结束时 SOC 高于 `blackstart.soc_min`，否则 M08 后会在同一时刻再次 M11（`blackstart.soc_min` > SOC_min 时才可能出现，例 26f）。

**柴发在线时的预留门槛**（v0.13，第 16 节问题 15 确认）：孤网中柴发已投运（`gen_state = ON`）且至少有 1 台未故障时，储能放电下限和 M11 门槛也降为 `blackstart.soc_min`。理由：黑启动预留只在“没有其他构网电源、孤网会全黑”时才有用；柴发在线时孤网不会全黑，守着 SOC_bs 只是让重要负荷多缺供。
- 生效时刻：段起点柴发已 ON；或本段按需紧急启动（`GEN_START_DEFICIT`，启动延时 0）时，在同一时刻重算门槛并重新分配本段，不等下一个步长。
- 失效：柴发停机（`GEN_STOP_SOC`、离开 I）或全部故障时，门槛回到 SOC_bs（若本次停电未黑启动成功）。此时 SOC 若已低于 SOC_bs 且无柴发可运行，即 M11；预留已在柴发在线时用掉，M07 多半记 `BLACKSTART_RESERVE_INSUFFICIENT`（例 28b、28c）。
- 不影响：G 态仍守 SOC_bs（问题 3）；可行域 B 与 9.4 本来就只用物理窗口 [SOC_min, SOC_max]。

**代价与收益（例 28）**：

| 情形 | v0.12（柴发在线也守 SOC_bs） | v0.13 | 差 |
|---|---|---|---|
| 28a 柴发 0.6 MW 全程在线 | 1.38 MWh | 1.295556 MWh | −0.084 |
| 28c SOC_bs = 0.25，3 h 起唯一柴发故障 2 h | M11 → M07 → B → M08 → M04，2.215556 MWh | M11 → 预留不足 → D → M06，2.545556 MWh | **+0.33** |

即：柴发可靠时收益确定但不大（只多放出 SOC_bs − SOC_min 的电量，而且有一部分被非重要负荷用掉）；柴发在缺供中途跳闸时，可能失去唯一一次黑启动机会。

m3 示例实测（同一算例只改准入口径和版本；该算例无柴发）：

| 口径 | 转换序列（h） | EENS（MWh） |
|---|---|---|
| simple | M11 20.04 → M07 33 → M08 34 → M04 38.08 | 20.68 |
| 只要求撑过 T_bs（①②，不含 ③） | M11 20.04 → M07 21 → M08/M11 22 → M07 23 → M08/M11 24 → 预留耗尽 → M06 38.08 | 25.97 |
| v0.7–v0.8 lookahead（③ 用 SOC_bs） | M11 20.04 → M07 32 → M08 33 → M04 38.08 | 19.18 |
| v0.9 lookahead，`hold_h` = 0（v0.9 默认） | M11 20.04 → M07 21 → M08 22 → 22.29 放到 SOC_min 再次 M11 → 预留已用完 → M06 38.08 | **26.28** |
| v0.10 默认（T_hold = T_bs = 1 h；2 h、4 h 结果相同） | M11 20.04 → M07 31 → M08 32 → M04 38.08 | **17.68** |

**v0.9 的代价**：只要求“撑过 T_bs”时，夜间也会启动；本例 21 h 启动后，孤网靠储能只维持了 0.29 h，唯一一次机会用掉，此后 16 h 失电，EENS 比 v0.8 还高 7.1 MWh。加 `hold_h` = 1 h（要求 M08 后至少还能全额带 1 h）则等到 31 h 光伏起来再启动，EENS 比 v0.8 低 1.5 MWh。v0.10 起默认 T_hold = T_bs（第 16 节问题 9 已确认）：m3 示例 EENS 为 17.68 MWh。T_hold 与 T_bs 绑定的理由：黑启动本身要求储能撑过 T_bs，恢复后孤网至少再撑同样长时间，才算这次机会没有白用；改 T_bs 时两者同步变化，不需另调。M5 批算不受影响（柴发部分接管后基本不再触发 M11，缩减批算结果与 `hold_h` = 0 完全相同）。

lookahead 能在新能源**部分**出力时启动（31–32 h 光伏尚不足以单独带重要负荷），这是 simple 做不到的。

**M5 全量批算的最恶劣组合不受准入口径影响**（v0.7–v0.8 的结论；v0.9 的变化见下）：在 `examples/m5_batch` 的参数下（TMY，6 月下旬 18 时起离网 8 h），三种准入口径的 EENS 最大值、p90、总和完全相同。原因是预留电量本身不够做一次无光黑启动：B 需要储能放出 ≈ 0.5·P_imp·T_bs/η_dis = 0.5 × 2.07 × 1 / 0.95 ≈ 1.09 MWh，而 SOC_bs 预留只有 (0.2 − 0.1) × 8 = 0.8 MWh（`K16_LOOKAHEAD_ENERGY_SHORT`）。由此得到一个**预留下限的估算式**（无新能源、不含柴发）：

SOC_bs ≥ SOC_bs,min + 0.5 · P_imp · T_bs / (η_dis · E)

这只保证 B 能走完；M08 之后能撑多久，取决于新能源和柴发。

**柴发部分接管对 M5 批算的影响**（v0.9，同一 `batch.json`）：

| 指标（17 661 组合） | v0.8（M11 全站停机） | v0.9（柴发部分接管） |
|---|---|---|
| EENS 最大值 | 11.92 MWh | 1.42 MWh |
| EENS 总和 | 12 637 MWh | 826 MWh |
| 有缺供的组合数 | 1 688 | 1 688 |
| 失电（D）时长最大值 | 7.08 h | 0 h |
| 总耗时（4 进程） | 335 s | 330 s |

有缺供的组合数不变：缺供仍然发生（8 h 离网中 2 台柴发 1.6 MW < 峰荷时的重要负荷），但不再扩大为全站失电，缺额只是柴发带不动的那部分。这组数字说明，在柴发容量接近重要负荷时，“缺供即全站停机”与“柴发带多少算多少”两种口径的 EENS 可以相差一个数量级；工程上取哪一种，取决于重要负荷能否分路切除（第 15 节）。

规则被设计成可裁剪：可以在 case 配置 `disabled_rules` 中关闭某条规则。关闭后的行为：
- 关闭 M11：SOC 到 SOC_bs 后储能仍守住预留（`BLACKSTART_RESERVE_HELD`），缺额走兜底，重要负荷缺供即由 M05 在同一时刻进入 D。
- 关闭 M02：计划离网取消并记 `PLAN_ISLAND_RULE_DISABLED`。
- 关闭 M01 / M03：保持原模式并记 `M01_DISABLED` / `M03_DISABLED`（仅用于敏感性分析）。
- 关闭 M07：D 态保持到电网恢复（`blackstart.enabled` 仍会保留 SOC_bs 并启用 M11）。关闭 M10：B 走完再并网。关闭 M08：B 一直保持到 M10 或 M09（仅用于敏感性分析）。

## 5 L1 平衡层

### 5.1 步长与事件切分
- 默认 Δt = 1 h，可选 15 min。曲线在一个步长内视为常数。
- 事件不受步长约束：把事件开始、结束、再并网延时到期等时刻插入时间轴，将当前步切成若干段，逐段积分电量。
- **动态切分点**（L2 在运行中生成）：柴发启动完成 t_on + t_start、最小运行时间到期 t_on + T_run,min、非重要负荷最短停电时间到期、再并网时刻、计划离网预充窗口起点 t_h − prep_h；B 态各级边界 t_B + k·T_bs/N、新能源并入 t_B + T_enter、黑启动重试时刻 t_M09 + retry_interval。
- **时刻容差**（v0.18）：相距不到 T_TOL = 10⁻⁷ h（0.36 ms）的切分点合并为同一时刻；所有时限比较（再并网、M08、重试间隔、柴发就绪 / 最小运行、负荷恢复、新能源并入、预充窗口、事件生效）都用同一容差，交付包映射事件时刻也用它（`events.T_TOL`、`Event.on`）。v0.17 合并切分点用 10⁻⁷ h、守卫比较用 10⁻⁹ h，动态时限与某个事件时刻相距 10⁻⁹–10⁻⁷ h 时守卫在该切点不触发、时限又被丢弃，推迟到下一个步长边界（例 35b）。
- **SOC 到限切分**：若某段内储能动作被**能量**（而非功率）截断，先用极短时长（10⁻⁶ h）试算一次，得到“只受功率限制”的设定值，再求到达该动作 SOC 限值的时刻 τ；τ 落在段内时，把段切在 τ，前半段按功率上限运行、恰好到限，后半段重新分配。这样，“储能放到下限后才开始切负荷”“回充到 SOC_isl 的确切时刻”都能体现。
- **门槛穿越切分**：段内 SOC 线性变化，若穿越守卫门槛（柴发启动 SOC_start ↓、停机 SOC_stop / soc_set ↑、负荷恢复 SOC_restore ↑、计划离网 SOC_isl ↑），把段切在穿越时刻，让守卫在下一段开始时动作。
- 在每个事件时刻和每个 L2 动作时刻记录**状态快照**，内容包括时刻、模式、SOC（可用部分与全站）、在线台数、柴发状态、所用模板、原因码。

### 5.2 单段分配算法
1. 计算净负荷 P_net = P_imp + P_non·s − P_RE，其中 s 为非重要负荷是否在投（1/0）。
2. 若 I 态且柴发已投运（`gen_on`），先按出力策略确定柴发设定值 P_gen⁰（见 5.4），残差 r = P_net − P_gen⁰ 交给模板链；否则 r = P_net。
3. 若 r > 0（缺额），按模板 `chain[mode].deficit` 依次分配，每项受其门槛（gate）和容量上限约束；`gen` 动作只用剩余台数的余量。
4. 若 r < 0（盈余），按 `chain[mode].surplus` 依次分配，然后弃电（以新能源出力为上限）；若仍有剩余（只可能来自最小负载运行的柴发），柴发降到最小负载以下并记 `GEN_MIN_LOAD_FORCED`。
5. 兜底（固定、不可配置）：缺额仍未补齐时，整块切除非重要负荷；切多出的部分记为**过切量**，并按分配顺序**倒序**回退已分配的电源出力（含第 2 步的 P_gen⁰），保证 ΣP = 0；切除后仍不足的部分记为重要负荷缺供。
6. 后置动作 `bess.charge_from_grid`（仅 G 态、模板显式启用时）：在没有切负荷、储能没有放电的前提下，用剩余下网余量 P_imp,max − P_grid 给储能充电，充到 SOC_isl（门槛可改）。
7. D 态没有可分配的资源：全部负荷记为缺供，新能源全部弃电。B 态见 5.7（固定算法，不走模板）。

### 5.3 储能（聚合等效）
- 放电能力：P_dis,cap = min(P_rated, (SOC − SOC_floor)·E·η_dis / Δt)
- 充电能力：P_ch,cap = min(P_rated, (SOC_ceil − SOC)·E / (η_ch·Δt))
- SOC 递推：SOC⁺ = SOC + (P_ch·η_ch − P_dis/η_dis)·Δt / E
- SOC_floor 默认取 SOC_min；模板门槛可以改为 SOC_isl（孤网备用优先模板）。SOC_ceil 默认取 SOC_max。
- **黑启动预留**：`blackstart.enabled = true` 时，G、I 态的放电下限取 max(门槛, SOC_bs)（与 legacy V1.5 一致：并网态同样保留预留，依据 GB/T 47850-2026 第 4.3 条，见 legacy 说明；本稿口径为 IEEE，此处只沿用该规则，未另找 IEEE 条款对应）。
- **降额能量守恒**：`bess_derate` 事件按比例 f 退出 P 和 E。退出时，退出部分按当时 SOC 冻结电量 E_frz = SOC·E·f；可用部分 E_av = E·(1 − f)，其 SOC 不变、继续参与递推；恢复时 SOC 重新按 (SOC_av·E·(1 − f) + E_frz) / E 合并。多个降额事件各自冻结一个电量池，比例相加（须 < 1）。v0.1 中“降额期间 SOC 按降额后 E 计、恢复后按原 E 解释”会凭空增减电量，已废除。
- **构网功率裕度**（v0.16，问题 19 (b)）：离网（I、B 态）时储能是唯一构网电源，`bess.gf_headroom_mw` 这部分功率在充、放两个方向都不参与分配：P_rated,eff = P_rated·(1 − f) − h（f 为降额比例），上面两式中的 P_rated 换成 P_rated,eff；G 态不扣。M01 是否能接岛也按扣除后的功率判断。默认 h = 0，与 v0.15 结果完全相同。建议 h ≥ 最大单台柴发额定功率（覆盖柴发 N-1 跳机时储能瞬时补位），这是行业惯例而不是本稿推导；暂态是否真能接住仍属 Step 5–8 校核。只保留功率、不另留能量：储能停在放电下限时，即使有 h，也没有放电方向的能量可用（第 15 节）。
- 输出同时给出 `soc_end`（可用部分 SOC，守卫按它判断）、`soc_total_end`（全站 SOC）和 `e_stored_mwh`；`summary.bess_energy_residual_mwh` = E_末 − E_初 − (η_ch·充电量 − 放电量/η_dis)，应为 0。

### 5.4 柴发（N 台同型）
- 可用台数 = N_duty − 故障台数 + min(故障台数, N_standby)（备用只在常用故障时补位，N-1）。
- G 态是否允许柴发补缺由 `allow_in_G` 决定；禁用时直接进入兜底。G 态柴发只作按需补缺、不受启停守卫管理；启动延时 > 0 时 G 态不调用柴发。
- 单台最小负载率 `p_min_pu`（柴发默认 0.3）。出力低于 n·p_min_pu·P_unit 时记 `GEN_BELOW_MIN`。
- **L2 启停守卫（I 态）**——全站一个状态 OFF / STARTING / ON：

| 守卫 | 条件 | 动作 | 原因码 |
|---|---|---|---|
| 按 SOC 启机 | OFF，可用台数 > 0，SOC ≤ SOC_start（含入孤网时已低于） | t_start = 0 立即 ON；否则 STARTING，t + t_start 时 ON | `GEN_START_SOC`、`GEN_READY` |
| 按缺额启机 | OFF，储能补不上缺额：t_start = 0 时本段按需调用并置 ON；t_start > 0 时出现切负荷 / 缺供即 STARTING | 同上 | `GEN_START_DEFICIT` |
| 最小运行时间 | ON 后 T_run,min 内不停机 | 到期时刻插入切分点 | — |
| 按 SOC 停机 | ON，已满 T_run,min，SOC ≥ SOC_stop（load_following）或 ≥ soc_set（cycle_charging） | OFF | `GEN_STOP_SOC` |
| 模式退出 | 离开 I（M04、M05、M11） | OFF（假设可软停 / 并网后卸载） | `GEN_STOP_MODE` |
| SOC_bs 接管 | 见 M11 | ON | `GEN_TAKEOVER_SOC_BS`；容量不足时 `GEN_PARTIAL_TAKEOVER`（每次停电记一次） |

- **I 态出力策略**（柴发 ON 时，n 为按需开台数 n = clip(⌈max(P_net, 0)/P_unit⌉, 1, 可用台数)）：
  - `load_following`：P_gen⁰ = clip(P_net, n·p_min·P_unit, n·P_unit)。柴发跟随净负荷，储能只吸收残差（最小负载多出部分充电，超出柴发能力部分放电）。
  - `cycle_charging`：P_gen⁰ = clip(P_net + P_ch,cap(soc_set), n·p_min·P_unit, n·P_unit)。已开机组尽量满发，多余功率给储能充到 soc_set，储能充不下时柴发回降。
  - 两种策略下储能都是平衡节点（吸收残差），这与第 6 节“I 态储能不得排在柴发之后”的物理约束一致：模板只决定柴发怎么出力。
- 编译时校验：SOC_min ≤ SOC_start < SOC_stop ≤ SOC_max；SOC_start < soc_set ≤ SOC_max。

### 5.5 非重要负荷切除与恢复
- 切除：触发兜底时整块切除。
- 恢复：G 态立即恢复；I 态需同时满足 SOC ≥ SOC_restore、可用功率裕度 ≥ P_non、已切满 T_off,min（默认 1 h）。裕度中的柴发容量只计入本段可调用的台数。
- 编译时校验：SOC_restore − SOC_shed ≥ ΔSOC_min，防止切—恢复来回振荡。

### 5.6 原因码一览

| 层 | 原因码 | 含义 |
|---|---|---|
| L1 `flags` | `SHED_NON_CRITICAL`、`CRITICAL_UNSERVED`、`CURTAIL` | 兜底与弃电 |
| L1 | `GEN_PARTIAL_SUPPLY` | 孤网有柴发在线时的重要负荷缺供（不触发 M05） |
| L1 | `GEN_POLICY_LOAD_FOLLOWING` / `GEN_POLICY_CYCLE_CHARGING` | 本段柴发按策略定出力 |
| L1 | `GEN_BELOW_MIN`、`GEN_MIN_LOAD_FORCED` | 低于最小负载（回退或无人吸收所致） |
| L1 | `BESS_CHARGE_FROM_GRID`、`BLACKSTART_RESERVE_HELD`、`NO_SOURCE_D` | 回充、守预留、无电源 |
| L1 | `BS_RESTORING`、`BS_SUPPLY_INSUFFICIENT` | B 态恢复中；供不上当级负荷（触发 M09） |
| L2 `l2_codes` | `M01`…`M11` | 本时刻提交的模式转换（v0.12 取消 `M05@segment_end`：M05 同刻提交，记在 D 段的 `l2_codes` 中，与同一时刻此前的代码合并；被作废的 I 段分配不留 `SOC_LIMIT_CUT` / `SOC_THRESHOLD_CUT`） |
| L2 | `PLAN_ISLAND_SOC_INSUFFICIENT`、`PLAN_ISLAND_SOC_INSUFFICIENT_FORCED`、`PLAN_ISLAND_CANCELLED`、`PLAN_ISLAND_RULE_DISABLED` | 计划离网顺延 / 强制 / 取消 |
| L2 | `GEN_START_SOC`、`GEN_START_DEFICIT`、`GEN_READY`、`GEN_STOP_SOC`、`GEN_STOP_MODE`、`GEN_TAKEOVER_SOC_BS`、`GEN_PARTIAL_TAKEOVER` | 柴发守卫 |
| L2 | `RESTORE_NON_CRITICAL`、`BESS_DERATE_START`、`BESS_DERATE_END` | 负荷恢复、降额起止 |
| L2 | `SOC_LIMIT_CUT`、`SOC_THRESHOLD_CUT` | 本段因 SOC 到限 / 穿越门槛被切短 |
| L2 | `BLACKSTART_WAITING:<原因>` | 见第 4 节 |

### 5.7 黑启动 B 态分配
设 M07 时刻为 t_B，分 N 级（默认 4），第 k 级（k = 1…N）区间 [t_B + (k−1)·T_bs/N, t_B + k·T_bs/N)：
- 重要负荷恢复比例 λ_k = (k − 0.5)/N（线性斜坡 λ(t) = (t − t_B)/T_bs 在该级的平均值，故每级电量与线性斜坡相等，全程恢复电量 = 0.5·P_imp·T_bs）。
- 未恢复部分 (1 − λ_k)·P_imp 记为重要负荷缺供（计入 EENS）；非重要负荷整块记为切除。
- 新能源：t < t_B + T_enter 时全部弃电（借用 IEEE 1547-2018 第 4.10 条 enter service 的思路：母线电压建立并合格后，DER 经延时并入；本稿把它套用于整个新能源聚合，属于简化）；之后全额可用。
- 净需求 P = λ_k·P_imp − P_RE,av：P > 0 时储能放电，下限 SOC_min（**可动用黑启动预留**）；放不出（功率或能量）即 `BS_SUPPLY_INSUFFICIENT` → M09。P < 0 时储能充电到 SOC_max，其余弃电。
- 柴发在 B 期间不调用（柴发黑启动属后续扩展，与 legacy 一致）。

## 6 分配模板（Dispatch template）

模板只写“在哪个模式、哪个方向、谁先谁后、在什么门槛内”，不写代码。在面板里新建一个模板，就相当于生成一个新的状态机配置。

| 部分 | 字段 | 含义 | 示例 |
|---|---|---|---|
| 元信息 | `id`, `name` | 模板名 | `storage_first__load_following` |
| 分配链 | `chain.{G,I}.{deficit,surplus}` | 有序动作列表 | `[bess.discharge, grid.import, gen]` |
| 动作 | `bess.discharge` `bess.charge` `grid.import` `grid.export` `gen`，`bess.charge_from_grid` | 资源 + 动作 | — |
| 门槛 | `gate.<action>` 或 `gate.<action>@<mode>` | 启用条件与上限 | `{soc_min: "SOC_isl"}`；`bess.charge_from_grid` 默认 `{soc_max: "SOC_isl"}` |
| 柴发 | `gen_policy_I`（模板）覆盖 `gen.policy_I`（case）；`gen.allow_in_G` | 孤网出力方式；G 态是否允许补缺 | `load_following`；`true` |
| 兜底 | 固定，不写入模板 | 切非重要负荷 → 重要负荷缺供；弃电 | — |
| 校验 | 自动执行 | 动作名合法；I 态不得出现 grid 动作（含 `bess.charge_from_grid`）；每个动作至多出现一次；`bess.charge_from_grid` 是后置动作，必须排在链尾；门槛引用的参数存在 | 不通过则拒绝生成 |

**预设模板**（G 态 3 种 × I 态 2 种 = 6 个，作为默认枚举维度）：

| 态 | 变体 | 缺额顺序 | 盈余顺序 |
|---|---|---|---|
| G | `storage_first` 储能优先 | 储能放 → 下网 → 柴发（可选） | 储能充 → 上网 → 弃电 |
| G | `grid_first` 电网优先 | 下网 → 储能放 → 柴发（可选） | 上网 → 储能充 → 弃电 |
| G | `reserve_first` 孤网备用优先 | 储能放（仅 SOC ≥ SOC_isl）→ 下网 → 柴发（可选）→ 下网回充到 SOC_isl | 储能充 → 上网 → 下网回充到 SOC_isl → 弃电 |
| I | `load_following` 负荷跟随 | 储能放 → 柴发补缺额；柴发投运后按 5.4 跟随净负荷 | 储能充 → 弃电 |
| I | `cycle_charging` 循环充电 | 储能放 → 柴发；柴发投运后已开机组尽量满发，给储能充到 soc_set | 储能充 → 弃电 |

**物理约束**：在 I 态，构网储能在物理上是平衡节点。模板只能决定柴发怎么出力，不能把储能排到柴发后面。
**枚举约束**：不枚举动作的全排列（n 个动作有 n! 种）。枚举范围是预设模板、面板中新建的模板，以及少数门槛档位。

### 6.1 计划离网预留叠加模板
计划离网事件的预充窗口 [t_h − prep_h, t_h)，以及 SOC 不足顺延期间，L2 把当前模板换成叠加版本（id 后缀 `+reserve`）：
- G 态 `bess.discharge` 门槛改为 `soc_min: SOC_isl`（不放到 SOC_isl 以下）；
- G 态缺额链、盈余链末尾加 `bess.charge_from_grid`（已有则不重复）。

这对应原设计“计划离网：提前 n 小时切换模板门槛”。叠加不改变 I 态链。

## 7 场景集

| 场景 | 英文 / 统计口径 | 构造方法 | 主要考察 |
|---|---|---|---|
| 典型年 | Typical Meteorological Year (TMY) ≈ P50 | 用多年气象数据逐月挑选代表月拼接 | 基准电力电量 |
| 大风年 / 小风年 | High / Low wind year (P10 / P90) | 按年风能排序，取实际年份 | 风电电量上下限 |
| 大光年 / 小光年 | High / Low irradiance year (P10 / P90) | 按年 GHI 排序，取实际年份 | 光伏电量上下限 |
| 风光同枯 | Low-wind & low-solar spell | 把连续数天低风 + 阴雨窗口嵌入典型年 | 储能能量、后备保障 |
| 极热周 | Heat-wave week | 温度敏感负荷上升，同时光伏效率下降 | 峰荷、接入容量 |
| 负荷增长 | Load growth | 负荷分年增长 / 分期投运 | 容量裕度 |

- P90 指年发电量以 90% 概率被超过，即“小年”；P10 为“大年”。
- 风、光、负荷必须取自**同一气象年的同一套小时序列**。不得把风和光的极值年各自拼接。

### 7.1 场景构造（M5 实现）

输入 `weather.csv`：列 `year, pv_mw, wt_mw, load_imp_mw, load_non_mw`；每年 365 天（闰年先删 2 月 29 日），每天 24/Δt 行，按时间排序。负荷与风光同年同行，保证相关性不被打散。

| 场景名 | 方法 | 取值规则 | 依据 / 口径 |
|---|---|---|---|
| `Y<年份>` | 原样取某一实际年 | — | — |
| `P<xx>_<wind\|solar\|re>` | 按年电量（WT、PV 或二者之和）排序，求 Pxx 值后取**最接近的实际年** | Pxx = 以 xx% 概率被超过的年电量 = 第 (1 − xx/100) 分位；分位数在顺序统计量之间线性插值（位置 q·(n−1)）；距离相同取电量较低的年（偏保守） | 行业惯例。取实际年而不是缩放曲线，保留同年的风光荷相关性 |
| `TMY` | 逐月挑代表月拼接：对每个日历月，比较各年该月的**日电量**经验分布与多年合并分布，取加权 FS 统计量最小的年，整月（全部列）拷贝 | FS = 在合并样本的各个不同取值点上 \|CDF_候选 − CDF_长期\| 的平均；权重默认 PV 0.5、WT 0.5（`tmy_weights` 可改）；并列取较早年份 | 简化的 Finkelstein–Schafer 法（Sandia / NREL TMY 的思路），**不是** NREL TMY3 的完整流程（无温度、湿度权重，无持续性筛选）——成熟方法的简化版 |
| `<into>+low_re<d>d` | 在所有年份中找连续 d 天风光总电量最小的窗口，把该窗口（全部列，含同期负荷）嵌入 `into` 场景的**同一日历位置** | 窗口只在同一年内滑动，不跨年；并列取最早 | 风光同枯 |
| `<into>+heat<d>d` | 同上，找连续 d 天负荷（P_imp + P_non）最大的窗口；可选 `growth` 对整年负荷乘系数 | 同上 | 极热周 / 负荷增长 |

批量规格 `batch.json`（例：`examples/m5_batch/batch.json`）：

| 字段 | 说明 |
|---|---|
| `case` | 基准 case.json（设备参数；其 `events` 只在 `events.mode = "case"` 时使用） |
| `weather`、`scenarios`、`stress`、`tmy_weights` | 见上表；不给 `weather` 时只用 case 自带的 `profiles`，场景名为 `case` |
| `templates` | `"*"`（6 个预设）或预设 id / 内联模板列表 |
| `events.mode` | `none` / `case` / `deterministic` / `sweep`，见第 8 节 |
| `events.islanding`、`events.device` | 事件模板（无 `t_h`）；设备事件用 `offset_h` 表示相对离网起点的偏移 |
| `events.sweep` | `coarse_step_h`（默认 24）、`fine_step_h`（默认 Δt）、`refine_top`（默认 3）、`t_from`、`t_to` |
| `max_combinations` | 组合数上限（默认 2000），按上界预估，超出即报错，不静默截断 |
| `window_min_h` | 拼接窗口最短长度，默认 48 h |
| `package` | 交付包导出（9.3，M7b）：`export_top`（默认 3）、`probability`（按场景名给权重；未填 TMY 为 1.0、其余 null）、`rated_mw`、`curtail_split`；写了这一块就导出到 `<out>/package/<scenario_id>`，不写则与 v0.15 完全相同 |

### 7.2 年级 / 窗口级与交付包

交付包把场景分为两类，与 7.1 的对应如下：

| 交付包类别 | 7.1 场景名 | `pool` | `base_scenario_id` |
|---|---|---|---|
| `year` | `TMY`、`Y<年份>`、`P<xx>_<…>`；负荷增长（`growth` 作用于整年） | TMY 为 `typical`，其余为 `stress` | null |
| `window` | `<into>+low_re<d>d`（风光同枯）、`<into>+heat<d>d`（极热周） | `stress` | `<into>` 对应的年级场景（同一模板、同一事件方案） |

- `windows[].start_min / end_min`：嵌入窗口的起止（7.1 已按日历位置确定）。
- **`recovery_end_min` 的判定**（v0.14 改为直接按需求的定义；v0.16 推广到多窗口：每个窗口只在“本窗口结束”到“下一窗口开始（或年末）”之间找，取“此后到该段末全部与基准相同”的最早区间起点；该段内始终没有回归时取下一窗口的起点，两个窗口首尾相接、不重叠。单窗口时即下述做法）：把窗口级场景与基准的 timeseries **从年末往前逐行比对**（区间起点相同、除 `interval_id` / `window_id` 外各列相差 ≤ 10⁻⁶），取“从此往后全部相同”的最早区间起点，再与 `end_min` 取大。全年都没有回归时取年末。v0.13 的写法（9.2 的状态回归判据：G 态、无事件、柴发 OFF、非重要负荷已恢复、SOC 同刻相差 < 10⁻⁹）只是“逐行相同”的必要条件，留给 M7b 的拼接导出作快速预判，最终仍以逐行比对为准，这样自检第 9 项不会因判据不同而误报。
- 窗口外的事件时刻必须与基准场景完全相同（事件方案按绝对时刻给定），否则区间切分不同、行号错位，自检第 9 项会误报。
- 负荷增长目前作用于整年负荷，因此归为 `year`；如果以后只对部分月份施加，就要改归 `window`。
- `probability`：典型年填 1.0；压力场景的取值待确认（第 16 节问题 10），默认取 batch.json 中用户填写的权重，未填时为 null。

## 8 事件库与注入

| 事件 `kind` | L2 表达 | 改写 L1 的边界 | 参数 |
|---|---|---|---|
| 非计划离网 `unplanned_islanding` | M01 / M03 | P_grid = 0 | `t_h`、`dur_h`（λ 用于 M5 生成器） |
| 计划离网 `planned_islanding` | M02（需先预充至 SOC_isl） | 预充窗口内换用 6.1 叠加模板；离网期间 P_grid = 0 | `t_h`、`dur_h`、`prep_h`（默认 4 h）、`grid_available_during`（**必填**，v0.12） |
| 进线 / 主变 N-1 `grid_derate` | 模式不变，降额 | P_imp_max、P_exp_max → 剩余容量 | `import_max_mw`、`export_max_mw`（Step 3/4 回写） |
| 储能部分退出 `bess_derate` | 聚合储能降额 | P、E 按比例同比扣减，退出部分电量冻结（5.3） | `fraction` ∈ (0, 1)、`dur_h` |
| 常用柴发故障 `gen_unit_failure` | 可用台数 −1，备用补位 | 可调出力不变或减少 | `units`、`dur_h` |
| 新能源脱网 / 骤降 `re_drop` | 出力系数 k | P_RE × k | `k`、`dur_h` |
| 恢复并网 | M04 / M06 | 恢复电网边界 | T_enter（再并网延时） |

**`grid_available_during` 的两种口径**（v0.12 起必填，无默认值；缺失时 Schema 与 `parse_events` 都报错，错误信息附两种取值的含义，例 30）：

| 取值 | 物理含义 | 到时 SOC 不足 | 返回 |
|---|---|---|---|
| `true` | 电网全程可用，主动离网（试验、上级检修配合等） | 顺延，回充到 SOC_isl 再离网；窗口结束仍不足则取消 | t_end 直接合环（M04）；中途失电则失电后 T_enter 复电（M06） |
| `false` | 上级计划停电，t_h 时电网必然失去 | 强制离网，按 M01 / M03 判定并记 `PLAN_ISLAND_SOC_INSUFFICIENT_FORCED` | 同非计划离网：t_end + T_enter |

改为必填的理由：两种口径的返回时刻（差 T_enter）、是否允许顺延、事件窗口所需 SOC（9.4）都不同，而“计划离网”在不同项目里两种含义都常见，默认值会让漏填的文件静默地按其中一种计算。这是对旧文件的不兼容修改，契约版本 `schema_version` 仍为 1（字段语义未变，只是不再有默认值）；旧文件按错误提示补上即可，`schema migrate` 不代填。

**叠加规则**：模式事件（离网）× 至多 `max_device_events` 个同时生效的设备事件（默认 1）。模式事件之间不得重叠；模式事件不得落在计划离网的预充窗口内；同时生效的储能降额比例之和须 < 1。设备事件只在离网窗口内扫描（M5 生成器）。

**注入方法**：

| 方法 | 做法 | 适合 | 状态 |
|---|---|---|---|
| 确定性最恶劣 | 在无事件基准轨迹上，取 SOC 最低的步长边界为离网起点（并列取净负荷较大者，再取较早者）；离网须能在年内结束 | 方案论证，可解释 | 已实现（`events.generate_deterministic`） |
| 全时刻扫描 | 先按 `coarse_step_h` 粗扫所有起点，按 EENS ↓、切负荷 ↓、最低 SOC ↑ 排序取前 `refine_top` 个，再在其 ±粗步长范围内按 `fine_step_h` 细扫（v0.18：细扫也不越出 `t_from` / `t_to`；组合上限中 `fine_step_h` 缺省按算例步长 Δt 计，与执行一致）；取包络 | 找最差窗口、产出断面 | 已实现（`batch` + `events.sweep_starts`） |
| 时序蒙特卡洛 | 按 λ、MTTR 抽样，多年重复 | 可靠性指标 LOLE、EENS（可选模块） | 未实现（接口保留，调用报 NotImplementedError） |

## 9 组合枚举（A）与可行域校核（B）

- **A**：组合 = 气象年 × 压力窗口 × 事件方案 × 分配模板。每个组合输出一套确定的 P(t)。汇总后得到逐要素 P_max(t) / P_min(t) 包络，以及 EENS、弃电量的分布。设置“组合上限”参数；扫描采用先粗后细的策略。已实现，见 9.2。
- **B**：对储能、电网交换功率、柴发三个要素，逐段计算可行域 [P_min, P_max]：
  - 储能：先由反向递推得到每个时刻的 SOC 可达带，再换算成功率上下限，保证“此刻这样放电，后续仍可行”。已实现，算法见 9.1。
  - 电网：G 态为 [−P_exp_max, P_imp_max]，再与功率平衡可达范围取交：下网 ≤ P_imp + P_non + P_bess,av，上网 ≤ P_RE + P_bess,av + 柴发容量；其他模式为 0。
  - 柴发：[0, 未故障台数 × P_unit]（I 态，以及 `allow_in_G` 时的 G 态）；其他为 0。用物理容量，不看启停状态。
- A 的每条曲线都必须落在 B 之内，越界的记 `FEASIBILITY_VIOLATION:<要素>`。
- **事件窗口所需 SOC**（9.4）：与 A 的模式轨迹无关，对每个离网事件给出“无论怎么调度，离网时刻至少要有多少 SOC 才能保住重要负荷”，并与 A 在该时刻的实际 SOC 比较。

### 9.1 可行域 B 的构造

**口径**：B 是 A 的**松弛**——沿 A 的段网格、模式轨迹和设备可用边界（`timeseries.csv` 的 `b_*` 列）构造，但不考虑开停机、最小负载、启动延时、模板次序和策略性 SOC 门槛（SOC_bs、SOC_isl），只保留物理约束和下列**强制义务**：

| 模式 | 储能功率框 [p_min, p_max]（未计 SOC 耦合） | 强制义务的含义 |
|---|---|---|
| G | [max(−P_av, −(P_RE + P_imp,max + 柴发容量)), min(P_av, P_imp + P_non + P_exp,max)] | 无（电网兜底；G 态缺供属限值造成的切负荷，不失稳） |
| I | [max(−P_av, P_imp − P_RE − 柴发容量), min(P_av, P_imp + P_non)]；有柴发在线的段（`n_gen_on` > 0）下限改为 max(−P_av, −(P_RE + 柴发容量)) | 无柴发在线时，重要负荷必须保住，否则孤网失稳（M05）；有柴发在线时孤网由柴发维持，缺供只记录，不构成强制义务 |
| B | [max(−P_av, λ·P_imp − P_RE,av), min(P_av, λ·P_imp)] | 当级已恢复负荷必须保住，否则 M09 |
| D | [0, 0] | — |

**SOC 可达带**（用全站储能电量 E_tot，MWh；降额时冻结电量池计入 E_tot，使跨降额边界连续）：
- 硬窗口：E_tot ∈ [E_frz + SOC_min·E_av, E_frz + SOC_max·E_av]。
- 记 ΔE(P) = −P·Δt/η_dis（P ≥ 0）或 −P·η_ch·Δt（P < 0），单调递减。
- 前向（从 E₀ 出发能到哪里）：F_hi(k+1) = min(硬上限, F_hi(k) + ΔE(p_min))，F_lo(k+1) = max(硬下限, F_lo(k) + ΔE(p_max))。
- 反向（从哪里出发还能满足之后所有强制义务）：Bk_lo(k) = max(硬下限, Bk_lo(k+1) − ΔE(p_min))，Bk_hi(k) = min(硬上限, Bk_hi(k+1) − ΔE(p_max))；末端取硬窗口，可选末端约束 E_end ≥ E_end,min（如年初年末 SOC 一致）。
- 可达带 = 前向 ∩ 反向；为空则记 `band_empty`（该模式轨迹本身不可行）。
- 换算功率：P_max(k) = min(p_max, ΔE⁻¹(L(k+1) − U(k)))，P_min(k) = max(p_min, ΔE⁻¹(U(k+1) − L(k)))，其中 [L, U] 为可达带。

**解读**：在 I 态的反向递推中，“未来孤网必须放出的电量”被折回到离网前，形成 G 态的 SOC 下限和放电功率上限（例 16：离网前放电上限 0.478 MW）。

**义务中断 `obligation_break`**（v0.12）：M05、M09 同刻提交后，A 不再留下“I / B 态带着缺供”的段，之后的 D 段没有义务，B 沿 A 的轨迹也就不再报越界（v0.10 的例 15 靠 I 段缺供报出 `p_bess`）。因此 `check_run` 把 A 自身因义务未满足而进入 D 的时刻（`l2_codes` 含 M03、M05、M09）记为越界要素 `obligation_break`（附规则号、该段重要负荷缺供功率）。离网之前 SOC 够不够，由 9.4 回答。

**适用范围**：B 依附于一条 A 的模式轨迹（A 若因失稳进入 D，B 就不再要求 D 之后的义务）；冻结电量池取 A 的实际值。所以 B 用于**校核 A 的物理一致性**和**量化调度裕度**。与调度无关的离网所需 SOC 见 9.4（轻量版）；把模式轨迹作为决策变量的完整全局可行集属于 LP / MILP，留到后续。

### 9.2 组合枚举的实现与加速

**组合** = 场景 × 模板 × 事件方案。每个（场景, 模板）对必含一条无事件的“基准”组合；`deterministic` 再加 1 条，`sweep` 加粗扫与细扫各起点。组合上界 = 场景数 × 模板数 × (1 + 粗扫起点数 + refine_top × (2·粗步长/细步长 − 2))，细扫与已算起点重合时不重算，实际组合数 ≤ 上界。

**精确窗口拼接（不是近似）**：事件方案只在“第一个事件（计划离网则为预充起点）之前的步长边界”到“状态重新回到基准轨迹”这段改变轨迹。
1. 对每个（场景, 模板）先跑一次全年无事件基准。
2. 事件之前基准处于 G 态，L2 除 SOC 外没有记忆（无事件、柴发停、无切负荷闩锁），所以窗口从该步长边界、以基准 SOC 起算。
3. 判定回归：在最后一个事件结束之后的某个步长边界，同时满足 G 态、无事件生效、柴发 OFF、SOC 与基准同刻相差 < 10⁻⁹。之后的轨迹与基准逐段相同，直接复用。
4. 窗口先取 max(48 h, 事件跨度 + 48 h)，未回归则加倍，直到回归或到年末。启用黑启动时，最后事件之后的余量取 max(48 h, T_bs + hold_h + T_enter)，保证 K16 前瞻不被窗口末端截断（v0.18）。
5. 指标按可加性合成：组合指标 = 基准全年 − 基准[窗口] + 窗口。最低 SOC 取窗口与窗口外基准的最小值。
例 20 对 6 个预设模板 × 3 种事件方案核对：拼接结果与全年整跑的各项电量指标差 < 10⁻⁹ MWh，末端 SOC 差 < 10⁻⁹。

**包络 `envelope.csv`**（批算辅助输出，不属于交付物）：按基准步长（每小时或每 15 min）一行，对所有组合、与该步长重叠的所有段取各要素的最小 / 最大值（P_bess、P_grid、P_gen、P_curt、P_shed_non、P_unserved_imp、SOC_total）。基准行覆盖全年，窗口行只更新窗口所覆盖的步长。

**分布**：`batch_summary.json` 对每个指标（EENS、切非重要负荷电量、弃电量、柴发电量、上 / 下网电量、孤网 / 失电 / 黑启动时长、最低 SOC）给出所有组合的 min / p50 / p90 / max（线性插值分位数）。注意：这是**组合集上的分布**，不是概率分布；扫描起点等权，不代表事件发生概率。

**断面标签 `sections.json`**（批算辅助输出，不属于交付物；第 2 步改为自行分层聚类、强制保留极值和事件断面，此文件只作对照）：每个标签取得分最大的那一段，附该段全部要素功率和来源组合；并列时保留先找到的一段：每个（场景, 模板）对内先基准、后各事件方案（按运行顺序），同一次运行内取较早时刻，各对之间按批算的对顺序（v0.18 改正文字，行为未变）。

| 标签 | 得分 | 用途 |
|---|---|---|
| `peak_load` | 实供负荷 P_imp + P_non − 切除 − 缺供 | 峰荷断面 |
| `max_import` / `max_export` | G 态 P_grid / −P_grid | 接入容量、反送 |
| `re_high_load_low` | P_RE − 实供负荷 | 光大荷小（电压越上限、反向潮流） |
| `soc_min` / `soc_max` | −SOC_total / SOC_total | 储能边界 |
| `island_max_bess` | I、B 态 P_bess | 孤网储能最大出力（构网能力、短路电流） |
| `island_max_gen` | I 态 P_gen | 孤网柴发最大出力 |
| `n1_<kind>` | 设备事件生效期间的实供负荷 | N-1 断面 |

**并行**：`--workers N` 按（场景, 模板）对分发到进程池；各对独立，结果合并后与串行一致。

### 9.3 交付包的导出范围

批算一次有上万个组合（M5 实测 17 661 个），而且大多数组合只在一个窗口内与基准不同（精确窗口拼接）。每个组合都输出完整的 8760 h 目录不可行：17 661 × 8 760 行约 1.5 亿行，并且绝大部分行是重复的。导出范围（v0.15 已确认，第 16 节问题 11；v0.16 已实现）：

| 导出对象 | 类别 | 数量（M5 示例） |
|---|---|---|
| 每个（年级场景, 模板）的基准（`case` 事件方案，或无事件） | `year` | 5 × 6 = 30 |
| 每个（窗口级场景, 模板）的基准 | `window` | 1 × 6 = 6 |
| 每个（场景, 模板）的确定性最恶劣组合，以及扫描细化后的前 `export_top`（默认 3）个最差组合 | 与所在场景同类；若所在场景是年级，则作为**以该基准为 base 的 window 包**导出，窗口 = 事件窗口 | 36 × 4 = 144 |

- 事件组合当作 window 包导出是合理的：它与基准的差别只在“第一个事件前的步长边界”到“回归时刻”之间，与压力窗口的结构完全相同。这时 `windows[].label` 填事件方案名，`start_min` / `end_min` 取事件窗口，`recovery_end_min` 取回归时刻。
- 其余扫描组合只进 `combos.csv`（指标），不出目录。
- `export_top` 写在 `batch.json` 的 `package.export_top`（整数 ≥ 0，默认 3；0 = 只导出基准和确定性最恶劣组合）。
- **实现规则**（v0.16，M7b）：
  1. 每个（场景, 模板）的基准 = 无事件整年运行。年级场景导出为 `year` 包；压力窗口场景（未加 `growth`）导出为以 `<into>__<模板>__base` 为基准的 `window` 包，窗口 `W1` = 嵌入位置；加了 `growth` 的场景按 7.2 归为 `year`（`pool = stress`）。
  2. 导出的事件组合：`events.mode = case` 时为该方案（`…__case`），`deterministic` 时为确定性最恶劣（`…__det_t<起点 h>`），`sweep` 时为全部粗扫 + 细化组合中按（EENS 降序、切负荷降序、最低 SOC 升序、起点）排序的前 `export_top` 个（`…__sweep_t<起点 h>`）。排序与细化选点的口径相同。
  3. 事件组合一律导出为 `window` 包，基准为**年级**基准（需求要求 base 必须是年级场景）：年级场景里，窗口 = 事件窗口 `E1`（起点 = 第一个事件前的步长边界，含计划离网预充；终点 = 最后一个事件结束）；压力场景里，窗口 = `W1` + `E1`，两者重叠时合并为一个窗口，标签相连。
  4. 事件组合的逐区间数据用精确窗口拼接（9.2）得到：基准行 + 窗口运行行 + 回归后的基准行；模式转换取窗口运行的记录并平移到绝对时刻。例 33 (d) 核对与整年重算逐行一致。
  5. 写包在各工作进程内完成，不跨进程传逐区间数据：压力场景的进程会把其年级基准重算一次（确定性，与年级场景进程写出的完全相同），用于定恢复段；全部写完后再由主进程并行自检（C09 要读磁盘上的基准包）。
  6. 全批共用一份 elements.json（全部场景曲线最大值，或 `rated_mw`）。`input_hashes` 记 batch.json（规范化 JSON 的 SHA-256）、case.json、weather.csv。
  7. `combos.csv` 增加 `package_id` 列（只有导出了包时才有这一列），`batch_summary.json` 的 `timing.package` 记包数、导出 CPU 时间、自检时间、字节数与不合格清单。
- scenario_id 默认格式：`<场景>__<模板>__<事件方案>`，例如 `TMY__reserve_first__load_following__base`、`TMY+low_re3d__grid_first__load_following__sweep_t4380`。

### 9.4 事件窗口所需 SOC（轻量版全局可行集）

**结论**：对每个离网事件，按**事件窗口**（而不是 A 的实际模式）施加 I 态义务，反向递推出离网时刻所需的最低 SOC `soc_req`。A 在该时刻的 SOC 低于它，则无论模板怎么排、怎么调度，都保不住重要负荷；高于它是**必要条件**，不是充分条件（例 29i）。

| 项 | 口径 |
|---|---|
| 窗口 [t_i, t_back) | 非计划离网、计划离网且 `grid_available_during = false`：t_end + T_enter；计划离网且 `true`：t_end（返回不计 T_enter）。超出计算时长则截断并记 `truncated` |
| 分段 | 步长边界、设备事件起止、柴发可用时刻 t_i + t_start |
| 净义务 | net = P_imp − k_RE·P_RE − 柴发容量；柴发容量 = 可用台数（与引擎同口径：故障常用机由备用补位）× P_unit，自 t_i + t_start 起计（t_start = 0 即离网即有）；非重要负荷可切、盈余可弃，不计入义务 |
| 功率 | net > P_bess,av（含降额）→ `POWER_SHORT`，任何 SOC 都不够，记首个时刻 `short_at_h` |
| 电量 | net > 0：放出 net/η_dis·Δt；net < 0：可充 min(P_bess,av, −net)·η_ch·Δt（乐观） |
| 递推 | 末端 E = SOC_min·E；E_req(k) = E_req(k+1) + 放电量，或 max(SOC_min·E, E_req(k+1) − 可充量)；窗口内**任一时刻** E_req > SOC_max·E → `ENERGY_SHORT`（盈余不能在 SOC_max 以上存起来留给之后的长缺额，例 29g） |
| 输出 | `soc_req`（额定容量的标幺值，可 > 1，表示差多少）、`soc_start`（A 在 t_i 的全站 SOC）、`margin` = soc_start − soc_req、`status`（`OK` / `POWER_SHORT` / `ENERGY_SHORT`） |

**松弛（使 soc_req 偏低、只能作必要条件）**：柴发不计最小负载、最小运行时间和 SOC 启停门槛，启动按离网时刻立即开始；盈余全部可用于充电；不计黑启动（窗口内整段按 I 态义务）；策略门槛 SOC_bs、SOC_isl 不计。**未计**：储能降额只按比例减 P，E 窗口仍按额定容量（降额冻结电量池不参与，偏乐观）。

**与 9.1 的分工**：

| | 9.1 可行域 B | 9.4 事件窗口所需 SOC |
|---|---|---|
| 沿什么构造 | A 的模式轨迹 | 事件窗口（与 A 无关） |
| 回答的问题 | A 这一段的功率 / SOC 是否物理一致、还有多少调度裕度 | 离网时刻至少要有多少 SOC |
| A 失稳后 | 不再要求 D 之后的义务，只记 `obligation_break` | 义务一直持续到窗口结束 |
| 输出 | `feasibility.csv` | `summary.json` 的 `event_soc`；批算 `combos.csv` 的 `soc_req, soc_start, soc_margin, event_status` |

**批算**（9.2 的拼接窗口内同样计算，与全年整跑一致，例 20）：`batch_summary.json` 的 `distributions` 增加 `soc_margin`（min / p10 / p50 / max、事件组合数 `n`、负裕度组合数 `n_negative`）和 `event_status` 计数。

**示例实测**（各示例默认模板）：

| 示例 | 离网事件 | soc_req | soc_start | margin | 状态 | 说明 |
|---|---|---|---|---|---|---|
| day2 | 18 h 起 4 h | 0.100 | 0.500 | +0.400 | OK | 柴发即时可用且容量够，储能不承担义务 |
| m2_planned | 20 h 计划 6 h / 36 h 非计划 | 0.108 / 0.100 | 0.600 / 0.433 | +0.49 / +0.33 | OK | — |
| m3_blackstart | 18 h 起 | 2.259 | 0.606 | −1.653 | ENERGY_SHORT | 无柴发、长时离网，储能容量本身不够；这正是该示例要演示黑启动的原因 |
| m5 batch_ci | 6 个事件组合 | — | — | min −0.051 | 全 OK | 3 个组合负裕度；`reserve_first` 裕度 +0.249 仍有 EENS 0.50 MWh（必要不充分：柴发故障 + 非重要负荷先用掉电量） |

**M5 全量批算**（`examples/m5_batch/batch.json`，4 进程）：

| 指标 | v0.12（柴发在线守 SOC_bs） | v0.13（柴发在线降到 `blackstart.soc_min`） |
|---|---|---|
| 组合数（事件组合） | 17 661（17 625） | 17 868（17 832）：扫描细化按 EENS 排序，所以细扫的起点变了 |
| 状态 | 全部 `OK`，soc_req 最大 0.313 | 全部 `OK` |
| soc_margin | min +0.025；负裕度 0 | min −0.113；负裕度 168（新细扫到的起点） |
| 有缺供的组合 | 1 688，最低 SOC **全部 = 0.2 = SOC_bs** | 1 590，最低 SOC **全部 = 0.1 = SOC_min** |
| EENS 最大 / 总和 | 1.416 / 826 MWh | 1.416 / 828 MWh |
| 两版共有的 15 844 个组合 | EENS 总和 679 MWh | **393 MWh（−42%）**；1 112 个变好、0 个变差；v0.12 的最恶劣组合 1.416 → 1.044 |
| 失电 / 黑启动时长最大值 | 0 / 0 h | 0 / 0 h |

**解读**：
- v0.12 的缺供全部发生在储能守 SOC_bs 时（策略造成）；v0.13 的缺供全部发生在储能放到 SOC_min 之后（物理造成），这正是问题 15 想要的效果。
- EENS 最大值不变是两个不同组合恰好相等：v0.13 的最恶劣组合是 `storage_first__cycle_charging` 4169 h 起离网，并网时该模板已把储能放到 SOC_bs = 0.2，离网时刻 soc_start = 0.2 < soc_req = 0.294（margin −0.094），属于**离网前 SOC 不够**；它在 v0.12 中没有被细扫到。
- 总和比较只能用共有组合；全集的总和受细扫起点变化影响，不可直接比。
- 余下的 1 590 个缺供组合中，168 个 margin < 0（SOC 本来就不够），其余 margin ≥ 0 仍缺供，原因是“必要不充分”：非重要负荷先用掉一部分电量（缺额兜底才切）、柴发故障期间的功率缺口。

## 10 输入输出契约

### 10.1 输入 `case.json`

| 字段 | 单位 | 说明 |
|---|---|---|
| `horizon.step_h` | h | 1 或 0.25 |
| `horizon.hours` | h | 默认 8760 |
| `profiles` | — | CSV 路径，列为 `pv_mw, wt_mw, load_imp_mw, load_non_mw`，每行一个步长 |
| `bess.p_mw, e_mwh, soc0, soc_min, soc_max, soc_isl, soc_bs, eta_ch, eta_dis` | MW、MWh、pu | 聚合等效储能 |
| `grid.p_import_max_mw, p_export_max_mw, allow_export, t_enter_h` | MW、h | 电网边界；T_enter 默认 300 s = 0.0833 h |
| `gen.p_unit_mw, n_duty, n_standby, p_min_pu, allow_in_G, policy_I` | MW、台、pu | 柴发 |
| `gen.start_soc, stop_soc, soc_set, min_run_h, t_start_h` | pu、h | 启停守卫；默认 0.3 / 0.5 / 0.8 / 1 h / 0 h |
| `loads.soc_restore, soc_shed, dsoc_min, t_off_min_h` | pu、h | 非重要负荷恢复 |
| `blackstart.enabled, duration_h, soc_min` | h、pu | `enabled` 同时启用 SOC_bs 预留、M11 与 M07–M10；`duration_h` 默认 1 h；`soc_min` 默认 null（取 `bess.soc_min`），须 < SOC_bs |
| `blackstart.stages, max_attempts, retry_interval_h` | 级、次、h | 默认 4 / 1 / 1/6 h（10 min，legacy 典型值） |
| `blackstart.k16_mode, hold_h` | —、h | M11 之后的黑启动准入：`lookahead`（默认）/ `simple` / `off`；`hold_h` 默认 `null` = 取 `duration_h`（T_bs，默认 1 h）；显式填写时以填写值为准，填 0 即只要求撑过 T_bs（门槛为 `blackstart.soc_min`，要求全额供电），见第 4 节。取代 v0.6 的 `k16_after_m11`（true → `simple`，false → `off`） |
| `template` | — | 预设 id、内联模板，或 `template.json` 路径（以 `.json` 结尾，相对 case.json） |
| `events[]` | — | `{kind, t_h, dur_h, ...}`，见第 8 节；`planned_islanding` 须填 `grid_available_during`（v0.12）；键名以 `_` 开头的视为注释 |
| `disabled_rules` | — | 关闭的规则编号，如 `["M11"]` |
| `max_device_events` | 个 | 同时生效的设备事件上限，默认 1 |

**上下限与默认值**以 `fsm_mg/schemas/case.schema.json` 为准（本表只列含义）。读入时先过 Schema：任何一节出现未定义的键都会报错（原先顶层未定义键会被静默忽略），以 `_` 开头的注释键除外。

### 10.2 输出

本节是**内部结果**（调试、复算用）。交付物见 10.5。

| 文件 | 内容 |
|---|---|
| `timeseries.csv` | 每段一行（增加 L2 写给 L1 的边界列 `b_bess_p_max, b_bess_e_mwh, b_grid_import_max, b_grid_export_max, b_gen_cap_mw, b_bs_lambda, b_re_available`，供 B 使用）：`t_h, dt_h, mode, p_pv, p_wt, p_load_imp, p_load_non, p_bess, p_grid, p_gen, n_gen_on, p_curt, p_shed_non, p_unserved_imp, p_overshed, soc_end, bess_energy_limited,` `soc_total_end, e_stored_mwh, gen_state, flags, l2_codes, balance_err` |
| `snapshots.json` | 事件时刻和 L2 动作时刻的状态快照（含 `codes`、`gen_state`、`soc_total`、`template`） |
| `summary.json` | 电量账本（各要素 MWh）、EENS、弃电量、孤网 / 失电时长、柴发运行时长、储能能量账残差、模式转换记录、ΣP 闭合误差；v0.12 增加 `event_soc`（每个离网事件一项：`kind, t_h, t_back_h, soc_req, e_req_mwh, soc_start, margin, status, short_at_h, truncated`，9.4） |
| `feasibility.csv` | 每段一行：`t_h, dt_h, mode, soc_total_lo, soc_total_hi, band_empty, p_bess_min, p_bess_max, p_grid_min, p_grid_max, p_gen_min, p_gen_max, violations`；`summary.json` 增加 `feasibility`（越界次数、按要素计数、空带段数）；v0.12 `violations` 可含 `FEASIBILITY_VIOLATION:obligation_break:<M03/M05/M09>` |
| `envelope.csv` | （`batch` 输出）每个基准步长一行：`t_h, <要素>_min, <要素>_max`，要素见 9.2 |
| `sections.json` | （`batch` 输出）断面列表：`tag, score, combo, t_h, dt_h, mode, p_*, n_gen_on, soc_total_end, flags, events` |
| `combos.csv` | （`batch` 输出）每个组合一行：`scenario, template, plan`、9.2 所列指标、`min_soc`；v0.12 增加 `soc_req, soc_start, soc_margin, event_status`（基准组合为空） |
| `batch_summary.json` | （`batch` 输出）`timing`（总耗时、组合数、上界、窗口运行次数等）、`distributions`（v0.12 增加 `soc_margin`、`event_status`）、`scenarios`（各场景取用的年份、TMY 各月来源年、压力窗口位置） |

### 10.3 前端面板契约（JSON Schema）

**结论**：面板与后端共用同一组 Schema 文件。Schema 管单字段（类型、范围、枚举、必填、未知键、各事件类型的必填字段），跨字段规则仍由 Python 执行；Schema 用 `x-cross-field` 把这些规则列出来，供面板提示。

| 文件 | 校验对象 | 说明 |
|---|---|---|
| `fsm_mg/schemas/case.schema.json` | case.json | 内含 template 与 6 种事件的定义（`$defs`）；`template` 三选一：预设 id、`*.json` 路径、内联对象 |
| `fsm_mg/schemas/template.schema.json` | template.json | 与 case 内的模板定义相同 |
| `fsm_mg/schemas/batch.schema.json` | batch.json | 场景名格式、压力窗口、模板列表、事件模板（无 `t_h`，设备事件带 `offset_h`）、扫描参数 |

三份文件由 `fsm_mg/schemas/_build.py` 统一生成，不要手改；例 22 核对提交的文件与生成结果一致。

**两层校验**：

| 层 | 位置 | 管什么 | 例 |
|---|---|---|---|
| 1 Schema | `schema.errors()`；`case_from_dict`、`load_template_file`、`enumerate_combinations` 入口 | 单字段：类型、范围、枚举、必填、未知键、事件按 `kind` 的字段集 | step_h = 0.5、soc_min = 1.2、`p_kw` 拼错、M12、`fraction` = 1、I 态链含电网动作、对柴发设 SOC 门槛 |
| 2 Python | `config.validate_case`、`templates.validate_template`、`events.check_stacking` | 跨字段：SOC 次序、启停机门槛次序、回差、黑启动 SOC 次序、`bess.charge_from_grid` 必须排最后、I 态柴发不得排在储能前、离网事件不重叠、设备事件叠加数 | soc_min > soc_max、start_soc ≥ stop_soc、两次离网重叠 |

另有一条规则两层都查：装了柴发（`n_duty + n_standby > 0`）时 `p_unit_mw > 0`。

**面板可用的注解**（校验器忽略）：

| 注解 | 含义 |
|---|---|
| `title` / `description` | 中文标签与说明 |
| `x-unit` | 单位（MW、MWh、h、pu、台、d） |
| `x-group` | 分组（general、bess、grid、gen、loads、blackstart） |
| `default` | 初始值；例 22 核对它与 Python 数据类默认值一致，防止前后端漂移 |
| `x-cross-field` | 本节的跨字段规则（文字），面板提示用 |

**校验器**：`fsm_mg/schema.py`，纯 Python，无第三方依赖。只支持 Schema 用到的 2020-12 子集：本地 `$ref`、`type`、`enum`、`const`、`properties`、`required`、`additionalProperties`、`patternProperties`、`items`、`min/maxItems`、`uniqueItems`、`minimum`、`maximum`、`exclusiveMinimum/Maximum`、`minLength`、`pattern`、`allOf`、`anyOf`、`oneOf`、`not`、`if/then/else`。前端可直接用 Ajv 等标准校验器加载同一文件（一致性由 10.4 的夹具在 CI 中核对）。错误信息以 JSON Pointer 开头，例如 `/bess/soc_min: 1.2 > maximum 1`，便于定位表单字段；`schema.error_details()` 另给出字段中文名（`title`），供面板显示。

**命令**：
- `python -m fsm_mg schema validate <file.json> [--kind case|template|batch]`：先查 Schema，通过后再查跨字段规则；输出 `valid`、`schema_errors`、`cross_field_error`，不合格时退出码为 1。不给 `--kind` 时按内容自动判断。
- `python -m fsm_mg schema dump --out <dir>`：导出三份 Schema 给前端。
- `python -m fsm_mg schema migrate <file.json> --out <new.json>`：把停用键改写为新键，输出改动清单和改写后仍存在的 Schema 错误；必须指定 `--out`，不会隐式覆盖原文件。

### 10.4 严格模式的失效模式与防护

**结论**：保持严格（未知键报错）。严格模式本身不会算错，风险在于**合法意图被拒**和**前后端判定不一致**。下表逐条列出失效模式及本版的防护；每条都有对应的用例（例 27）。

| # | 失效模式 | 后果 | 防护 | 核对 |
|---|---|---|---|---|
| 1 | 程序升级后停用旧键（v0.7 的 `k16_after_m11` 就是实例） | 旧 case 文件整份被拒，只看到“unknown key” | 停用键表 `RETIRED`：报错改为“已在 vX 停用，改用 …，可运行 schema migrate”；`migrate()` 自动改写，新键已存在时以新键为准 | 27b |
| 2 | 前端按更新的契约写文件，后端还是旧版本 | 一串“unknown key”，看不出是版本问题 | 可选字段 `schema_version`（当前 1）；高于本程序版本时只报一条“请升级 fsm-mg” | 27c |
| 3 | 前端校验器（Ajv）与本程序的子集校验器对同一文件判定不同 | 面板显示通过、后端拒绝，或反之 | 共用夹具 `tests/fixtures/contract.json`（41 例，合法与非法各半左右；v0.12 加 3 例：计划离网缺 / 带 `grid_available_during`，批算计划离网缺该字段）：pytest 用本程序校验，CI 的 `contract` 作业用 Ajv 8.20.0（`strict: false`，忽略 `x-` 注解）校验，两边都必须与预期一致 | 27a + CI |
| 4 | NaN / Infinity：Python 的 json 能读，且与 NaN 的任何比较都为假，`minimum` / `maximum` 检查会被绕过 | 非法数值进入计算 | 校验器先拒绝非有限数 | 27d |
| 5 | oneOf 报错只给“都不匹配”，看不出错在哪个字段 | 用户无法定位 | 按 `kind`（事件）或 JSON 类型（模板：字符串 / 对象）找出用户所指的分支，完整报告该分支的错误；找不到时给最接近的一条 | 27e |
| 6 | Windows 记事本或 Excel 保存的文件带 BOM | json / CSV 读取失败或首列名错位 | case、template、batch、曲线、气象文件一律按 `utf-8-sig` 读取 | 27f |
| 7 | 表单把整数序列化成 2.0 | JSON Schema 认为合法，Python 拿到浮点台数 | 数据类中 `int` 字段遇到整值浮点数转为 `int` | 27f |
| 8 | Schema 与 Python 数据类漂移（加了字段只改一边） | 一边能用、一边报错，或默认值不同 | 例 22：属性集合、必填项、默认值逐项与数据类核对；提交的 Schema 文件必须等于生成脚本输出 | 22 |
| 9 | 数字写成字符串（`"0.5"`）、布尔写成数字 | 被拒 | 不做隐式转换（隐式转换会掩盖面板缺陷）；报错直接指出类型 | 夹具 |

不做的事：不放宽为“未知键只告警”（拼错的字段会被静默按默认值计算，这正是严格模式要防的）；不做字符串到数字的自动转换。
### 10.5 交付包 balance-output.v1

原始需求见 `docs/contracts/balance-output.v1-requirements.md`，以那份文件为准；本节只写它与状态机内部量的对应，以及需求里没有写明、实现时必须先定下来的取值规则。

**目录**：`out/<scenario_id>/` 下 7 个文件：`manifest.json`、`elements.json`、`states.json`、`timeseries.csv`、`events.csv`、`snapshots.csv`、`checks.json`。

**元件类型**（`elements.json`，同一组场景完全一致）：

| type_id | kind | rated_MW | unit_rated_MW / n_installed | 其他 |
|---|---|---|---|---|
| PV | pv | 曲线全年最大值（暂定，待确认第 16 节问题 12） | = rated_MW / 1 | — |
| WIND | wind | 同上 | = rated_MW / 1 | — |
| ESS | ess | `bess.p_mw` | = rated_MW / 1 | `ess_E_MWh`、`soc_min`、`soc_max` |
| DG | dg | P_unit × (N_duty + N_standby) | P_unit / N_duty + N_standby | — |
| LOAD_IMP / LOAD_NONIMP | load | 曲线全年最大值 | — | `load_class` = important / non_important |
| GRID | grid | max(P_imp_max, P_exp_max) | — | `pcc_import_limit_MW`、`pcc_export_limit_MW` |

`rated_MVA` 本步没有来源，暂取 rated_MW（PF = 1 的占位值），在 manifest 中注明。

**状态码**（`states.json`，所有场景共用；待确认第 16 节问题 13）：第 1 层为 G / I / D / B；第 2 层为“第 1 层 + 当前生效的设备事件”，例如 `G_N1`、`I_DG_N1`、`I_ESS_DR`、`G_RE_DROP`。`state` 列填最细一层。同一时刻至多一个设备事件（第 8 节叠加规则），所以第 2 层不会组合爆炸。

**timeseries.csv 列与内部量的对应**：

| 交付列 | 内部量 / 规则 |
|---|---|
| `t_start_min`、`t_end_min`、`duration_h` | `t_h × 60`、`(t_h + dt_h) × 60`、`dt_h`；分钟值保留到 10⁻⁶ |
| `state`、`grid_connected` | `mode` + 生效设备事件；G 为 true，I / D / B 为 false |
| `event_id` | 区间起点恰为事件时刻时填该事件；区间处于设备事件生效期内时填该设备事件；否则留空 |
| `window_id` | 区间落在 [start_min, recovery_end_min) 内时填窗口 ID |
| `Pavail__PV__MW`、`Pavail__WIND__MW` | `p_pv`、`p_wt` 乘新能源骤降系数后的值；B 态并入前也按可用出力填，由弃电体现未并入 |
| `Pcurt__PV__MW`、`Pcurt__WIND__MW` | 内部 `p_curt` 只有总量，**按两者可用出力比例分摊**（待确认第 16 节问题 14） |
| `P__PV__MW`、`P__WIND__MW` | 可用 − 弃电 |
| `on__PV`、`on__WIND` | G、I 态及 B 态并入后（T_enter 之后）为 1，夜间出力为 0 时仍为 1；**D 态、B 态并入前、`re_drop` 的 k = 0 时为 0**（v0.14，见下文“实现规则”第 1 条，待确认问题 17） |
| `P__ESS__MW`、`on__ESS` | `p_bess`；PCS 在役（降额后功率上限 > 0）且**不在 D 态**即为 1，功率为 0 时仍为 1 |
| `SOC__ESS`、`E__ESS__MWh` | `soc_total_end`、`e_stored_mwh`（全站口径，含降额冻结电量） |
| `P__DG__MW`、`on__DG` | `p_gen`；`gen_state = ON` 或 `p_gen > 0` 时为 1（STARTING 时为 0） |
| `Pdem__LOAD_IMP__MW`、`P__LOAD_IMP__MW`、`Pshed__LOAD_IMP__MW` | `p_load_imp`、`p_load_imp − p_unserved_imp`、`p_unserved_imp`（B 态未恢复部分、D 态全部、柴发部分接管的缺额都计入 Pshed） |
| `Pdem__LOAD_NONIMP__MW`、`P__LOAD_NONIMP__MW`、`Pshed__LOAD_NONIMP__MW` | `p_load_non`、`p_load_non − p_shed_non`、`p_shed_non` |
| `P__GRID__MW` | `p_grid` |
| `reference_source` | G → GRID；I、B → ESS（储能在役，`on__ESS` = 1：储能是唯一构网电源，柴发跟网）；I 态**没有在役储能**时 → DG（柴发单独接岛，问题 19 (c)，v0.16）；都没有则空——此时 C07 不通过；**D → 空**。`on__ESS` 按 PCS 在役判定（不在 D 态、额定功率 > 0、未全部降额），与构网裕度扣除后的可分配功率无关 |
| `binding` | 由内部 `flags`、`l2_codes` 与边界列判定：`PCC_IMPORT_LIMIT` / `PCC_EXPORT_LIMIT`（下网 / 上网达限）、`SOC_MIN` / `SOC_MAX`（段末到限，且本段因到限被切短、或岛内 / 全站仍有储能本可承担的缺额（盈余）；只是停在限值上、没有需求时不算）、`ESS_P_LIMIT`（\|p_bess\| = 功率上限）、`DG_MIN_LOAD`（`GEN_BELOW_MIN` / `GEN_MIN_LOAD_FORCED`）、`DG_P_LIMIT`（p_gen = 可用容量，本稿补充）、`CURTAIL`、`SHED`（切非重要负荷）、`UNSERVED`（重要负荷缺供，本稿补充）；分号分隔 |
| `P__LOSS__MW` | 0 |
| `residual_MW` | Σ电源 P + P__ESS + P__GRID − Σ负荷 P − 损耗；与内部 `balance_err` 一致 |
| 扩展列（`ext__` 前缀，第 2 步可忽略） | `ext__overshed_MW`（过切量）、`ext__dg_units_on`、`ext__gen_state`、`ext__flags`、`ext__l2_codes`。✏️ `ext__l2_codes` 一格内的原因码都属于该区间起点这同一时刻，按引擎的判定阶段列出（设备事件 → 模式转换的附带码 → 转换规则 → 守卫 → 分配后的码），**不表示因果先后**，例如 `GEN_TAKEOVER_SOC_BS;M01` 实际是先 M01 后接管；先后以 events.csv 的行顺序为准（v0.19 确认不改顺序） |

**events.csv**：每个外部事件一行，每次模式转换一行（进入孤网的 M01 / M02 / M03 并入对应离网事件那一行，不重复列出；该行 `t_min` 取实际转换时刻，计划离网顺延时晚于名义时刻，名义时刻见 `ext__t_nominal_min`）。type 对应：`unplanned_islanding` → UNPLANNED_ISLANDING；`planned_islanding` → PLANNED_ISLANDING；`grid_derate` → N_1；`bess_derate`、`gen_unit_failure`、`re_drop` → 其他（`ESS_DERATE`、`DG_UNIT_FAIL`、`RE_DROP`）；M04 / M06 / M10 → RECONNECT；M07 → BLACKSTART；M05、M08、M09、M11 → 其他（type 填规则编号）。`affected` 填受影响的 type_id，`state_before` / `state_after` 填状态码。✏️ **行顺序**（v0.19）：按 `t_min` 升序；同一时刻先列设备事件（它们在段起点改写边界），再按引擎实际提交的先后列模式转换，所以各模式转换行的状态首尾相接（例 36）。v0.18 及以前同一时刻按 `event_id` 字母排序，M01 → M11 → M07 写成 `EV01`、`TR_M07`、`TR_M11`，M08 → M05、M08 → M04、M11 → M06 也会排反。

**snapshots.csv**：每个事件两行。PRE = 事件时刻之前那个区间的值，SOC 和储能电量取事件时刻的值；POST = 事件时刻之后那个区间的值（新边界条件下的分配结果）。事件把区间切开，所以两侧的区间已经存在，只需复制并把时长置为零。

**checks.json**：需求中的 10 项（C01–C10，任一不通过即不合格），外加 5 项附加项（X1–X5，只报告，不计入合格判定）。所有比较都写成“NaN / inf 判不通过”（v0.18；此前 `abs(x) > tol` 对 NaN 恒为假，含 NaN 的包能通过全部自检）：

| 编号 | 内容 | 实现要点 |
|---|---|---|
| C01 | \|residual_MW\| ≤ 10⁻⁶ | 同时按定义式由各 `P__` 列重算并与 `residual_MW` 核对，防止只改功率列而残差列不变；重算按 elements.json 的 `kind`（load 为负、其余为正）独立进行，不复用导出程序的 `residual()` |
| C02 | duration_h 合计 = horizon_min / 60 | 同时核对首区间从 0 起、相邻区间首尾相接、duration_h 与分钟差一致 |
| C03 | SOC ∈ [soc_min, soc_max] | 全站 SOC，容差 10⁻⁹ |
| C04 | on = 0 时 P = 0；\|P\| ≤ rated_MW | 对所有有 `P__X__MW` 列的类型（含负荷与 GRID） |
| C05 | 负荷与新能源两个恒等式 | 并核对切负荷、弃电、实际出力均非负 |
| C06 | 离网区间 P__GRID = 0、参考源不是 GRID | — |
| C07 | 参考源在线 | D 态豁免；GRID 以 `grid_connected = 1` 视为在线 |
| C08 | event_id 均能在 events.csv 找到 | timeseries 与 snapshots 都核对 |
| C09 | 窗口级：窗口与恢复段外逐行与基准相同 | 不比 `interval_id`、`window_id`；另核对 elements.json、horizon 与基准一致。年级场景标记“不适用”并判通过 |
| C10 | 窗口级：start < end ≤ recovery_end ≤ horizon、不重叠 | 年级场景改为核对 `windows = []`、`base_scenario_id = null`、`window_id` 全空 |
| X1 | A 落在可行域 B 内 | 导出时算好写入 `manifest.ext.feasibility_violations`；对目录单独自检时读该值 |
| X2 | 储能能量账 | 由 `P__ESS__MW`、`E__ESS__MWh` 与 `manifest.ext` 中的 η、E₀ 逐区间重算 |
| X3 | 状态码均在 states.json 中，`grid_connected` 与状态码一致 | 也核对 events.csv 的 state_before / state_after；✏️ 并核对 events.csv 按时间排列、模式转换行（`ext__rule` 非空）前一行的 `state_after` 与后一行的 `state_before` 第一层相同（v0.19） |
| X4 | 每个事件恰有 PRE / POST 两个快照 | 并核对 event_id、snapshot_id 唯一，事件 `t_min` ∈ [0, horizon_min]，快照 `t_min` 与所属事件一致 |
| X5 | 并网点功率分方向不越限：P__GRID ≤ `pcc_import_limit_MW`，−P__GRID ≤ `pcc_export_limit_MW` | C04 只核 \|P\| ≤ rated_MW = max(上网限值, 下网限值)，反送超限（含 `allow_export = false` 时有反送）查不出；X5 作附加项补上，不改契约的 C04（v0.18） |

需求条文需要三处解释，实现时按此执行，并在 checks.json 的 `interpretations` 中写明：
- 第 7 项“reference_source 对应电源 on = 1”：**D 态豁免**。全岛失电时没有参考源，reference_source 只能留空，不豁免的话 D 态区间必然判为不合格。
- 第 3 项“SOC 在 [soc_min, soc_max] 内”：用全站 SOC 判定；降额期间可用部分的 SOC 由引擎保证在窗口内。
- 第 9 项“逐行一致”：不比 `interval_id` 和 `window_id`。窗口内的区间数可能与基准不同（多切了 SOC 到限点等），其后的行号会整体平移，按行号比会误报。

**实现规则**（v0.14，需求未写明、实现时定下的）：
1. **D 态与 B 态并入前的投运标志**：D 态全岛失电，所有电源 `on = 0`（含储能 PCS 和新能源）；B 态 T_enter 之前新能源未并入，`on__PV` / `on__WIND` = 0。v0.11 的写法是“未处于脱网事件即为 1”，那样 D 态会出现“全岛失电但新能源在线、出力为 0”的组合，第 2 步按投运标志分层时会把 D 态混进“新能源在线”的层。这一条改变了投运标志的口径，列为待确认问题 17。
2. **事件编号**：外部事件按起始时刻编号为 `EV01`、`EV02`…；模式转换编号为 `TR_<规则>_<t_min>`。基准与窗口级场景用同一事件方案时编号相同，窗口外的 `event_id` 列才能逐行一致（C09）。
3. **快照**：PRE 复制事件时刻之前那个区间，POST 复制之后那个区间；两者的 `t_start_min` = `t_end_min` = 事件时刻，SOC 与储能电量都取事件时刻的值。`t = 0` 的事件没有前一区间，PRE 取首区间的分配、初始 SOC。
4. **元件登记全组一致**：同一批导出的所有场景共用一份 elements.json。新能源与负荷的 `rated_MW` 取**全组所有场景曲线的最大值**（不是各场景各取各的），否则窗口级场景的压力曲线会让两个包的 elements.json 不同。可在导出规格中用 `rated_mw` 按类型覆盖（问题 12）。
5. **状态码组合**：states.json 只登记“第 1 层 + 至多一个设备事件”（4 + 4 × 4 = 20 个码）。`max_device_events` > 1 且确有两个设备事件同时生效时，导出报错，不临时造码（否则“所有场景共用同一份状态码”无法保证）。
6. **弃电分摊**：`curtail_split = "pro_rata"`（默认，按可用出力比例）或次序列表，如 `["PV", "WIND"]` = 先弃光后弃风（问题 14）。只影响交付包的分电源列，不影响调度结果。
7. **扩展字段**：timeseries / snapshots 的 `ext__` 列、events.csv 的 `ext__rule`、`ext__t_nominal_min`，manifest 的 `ext` 对象（η、E₀、模板、弃电分摊方式、可行域越界数、`rated_MVA` 的占位说明），elements.json 的 `ext__rated_source`。第 2 步若严格按列名白名单读取，需要忽略这些字段（待确认问题 18）。
8. **`code_version`**：`git rev-parse HEAD`，工作区有未提交改动时加 `-dirty`；不在 git 仓库内时取包版本号。`input_hashes` 记导出规格、case.json 与该场景曲线文件的 SHA-256。

**导出规格**（`package.json`，示例 `examples/m7_package/package.json`）：

| 字段 | 说明 |
|---|---|
| `case` | 设备参数与事件方案（同组所有场景共用；某个场景可用 `events` 单独覆盖） |
| `template` | 可选，覆盖 case 中的模板 |
| `scenarios[]` | `scenario_id`、`scenario_class`（year / window）、`pool`、`probability`（缺省：year 1.0，window null）、`profiles`；window 另需 `base_scenario_id`（必须是同一规格里的 year 场景）与 `windows[]`（`window_id`、`label`、`start_h`、`end_h`，`recovery_end_h` 可选，缺省按逐行比对计算） |
| `rated_mw` | 可选，`{"PV": …, "WIND": …, "LOAD_IMP": …, "LOAD_NONIMP": …}` |
| `curtail_split` | `"pro_rata"` 或次序列表 |

命令：`python -m fsm_mg package <package.json> --out <dir>`（导出并自检整组，任一不合格返回 1）；`python -m fsm_mg check <包目录> [--write]`（对已有目录自检）；`python -m fsm_mg run <case.json> --out <dir> --package [--scenario-id ID]`（单个 case 另写一个年级包到 `<dir>/package/<scenario_id>`；v0.15 起可写 `--package <目录>` 指定包的上级目录）。

**一周样例包**（交付顺序第 1 步，已完成）：`examples/m7_package/` 用一周合成数据（`make_week.py` 生成），`horizon_min` = 10 080；导出一个 `year` 包（典型周 + 第 114 h 起非计划离网 12 h，离网 2 h 后 2 台常用柴发中的 1 台故障 6 h）和一个 `window` 包（同一周在 84–132 h 嵌入 2 天风光同枯：PV × 0.15、WT × 0.10，负荷不变；同一模板、同一事件方案，以 year 包为基准）。两个包 C01–C10、X1–X4 全部通过；window 包的 `recovery_end_min` = 8 040（134 h，见例 31）。生成的包在 `examples/m7_package/out/`，供第 2 步直接联调。样例包里 `horizon_min` 不等于 525 600，这是唯一的例外。

## 11 模块划分与仓库策略

```
fsm_mg/
  config.py       # case 数据类、加载与校验（先过 Schema；template.json 文件引用）
  schema.py       # JSON Schema 子集校验器、加载、默认值；错误详情、停用键迁移、契约版本
  schemas/        # case / template / batch .schema.json 及生成脚本 _build.py
  templates.py    # 分配模板：预设、编译、校验、预留叠加（with_reserve）
  modes.py        # G/I/D/B 与 M01–M11 转换表、ModeMachine
  balance.py      # L1 单段分配（allocate_segment）
  engine.py       # 时序主循环、事件切分、动态切分、守卫、快照
  events.py       # 事件数据类、叠加规则、生成器（确定性 / 扫描起点；MC 未实现）
  feasibility.py  # 可行域 B：功率框、SOC 可达带前向 / 反向递推、越界核对
  scenarios.py    # 气象年选择（Pxx、TMY-FS）、压力窗口查找与嵌入、负荷增长
  batch.py        # 组合枚举、组合上限、精确窗口拼接、包络、分布、多进程；按 9.3 批量导出交付包（v0.16）
  sections.py     # 断面标签（批算辅助输出）
  package.py      # balance-output.v1 写出：元件登记、状态码、列映射、事件与 PRE / POST 快照、窗口级与基准比对（v0.14 已实现）
  checks.py       # 交付包 10 项自检 + 附加项；可单独对已有目录运行（v0.14 已实现）
  io.py           # 读 profiles、写输出
  cli.py          # python -m fsm_mg run case.json --out dir；batch spec.json --out dir [--workers N]；schema validate / dump / migrate；package（导出交付包）/ check（对已有交付包自检）
tools/contract/   # Ajv 交叉核对脚本（CI 的 contract 作业）
tests/fixtures/
  contract.json   # 前后端校验一致性夹具
```

| 仓库 | 处理 |
|---|---|
| fsm-mg | Node 实现冻结在分支 `legacy/node-v1.8`（树与 `ec11035` 一致）；Python 实现在 `claude/step1-python-main`，评审后合入 `main` |
| workflow | `pipeline.json` 固定引用 `ec11035`，该提交仍可从 `legacy/node-v1.8` 访问，引用不会失效；补充说明，并提醒手动覆盖时不要填 `main` |
| el-banlance-mg | CI 同样固定在 `ec11035`；本地端到端测试需要的同级 fsm-mg 检出须切到 `legacy/node-v1.8`；README 已补充说明 |

## 12 验算案例

例 1–3 由 `tests/test_handcheck.py`、例 4–10 由 `tests/test_m2.py`、例 11–14 由 `tests/test_m3.py`、例 15–16 由 `tests/test_m4.py`、例 17–21 由 `tests/test_m5.py`、例 22–25 与例 27 由 `tests/test_m6.py`、例 26 与例 28 由 `tests/test_k16.py`、例 29 由 `tests/test_event_soc.py`、例 30 由 `tests/test_m6.py`、例 31 由 `tests/test_m7.py`、例 32 由 `tests/test_gf_headroom.py`、例 33 由 `tests/test_m7b.py`、例 34 由 `tests/test_k16.py`、例 35 由 `tests/test_v018_review.py`、🆕 例 36 由 `tests/test_v019_event_order.py` 逐项核对；`tests/test_examples.py` 核对 `examples/` 下每个算例 ΣP 闭合误差 < 10⁻⁶ MW、储能能量账残差 < 10⁻⁶ MWh、且 A 全部落在 B 内。`tests/test_m4.py` 另对 每个示例 × 6 个预设模板逐一核对：凡 A 本身没有违反强制义务（I 态无重要负荷缺供、B 态无供不上，v0.12 起还要求没有 M03 / M05 / M09），A 必须全部落在 B 内；有违反的必须被 B 检出。除特别说明，Δt = 1 h，η_ch = η_dis = 0.95，E = 4 MWh，SOC_min = 0.1，SOC_max = 0.95，SOC_isl = 0.5。取值均为合成，只为让每一步可手算。

**例 1 并网盈余，储能优先（储能充电被能量截断）**
P_imp = 1.5，P_non = 0.5，P_RE = 3.0 → P_net = −1.0 MW。储能 P_rated = 0.8 MW，E = 4 MWh，SOC = 0.90，SOC_max = 0.95，η_ch = 0.95；上网限值 0.5 MW。
- 充电能力 = (0.95 − 0.90) × 4 / (0.95 × 1) = 0.2105 MW（小于 0.8）→ P_bess = −0.2105
- 上网 = min(1.0 − 0.2105, 0.5) = 0.5 → P_grid = −0.5
- 弃电 = 1.0 − 0.2105 − 0.5 = 0.2895 MW
- SOC⁺ = 0.95
- 校核：(3.0 − 0.2895) − 0.5 − 0.2105 = 2.0 = 负荷 ✓
- 注：这是 L1 单段（Δt = 1 h）的结果。在引擎中该段会按 5.1 的到限切分改为“0.8 MW 充 0.2632 h（= 0.05 × 4 / (0.95 × 0.8)）到 0.95，再进入下一段”。

**例 2 孤网缺额，负荷跟随，柴发按需开台**
P_imp = 3.0，P_non = 1.0，P_RE = 0.5 → P_net = 3.5 MW。储能 P_rated = 1.0，SOC = 0.5，SOC_min = 0.1，E = 4，η_dis = 0.95；柴发 P_unit = 1.0 MW，N_duty = 3，柴发未投运（`gen_on = false`，按需紧急调用）。
- 放电能力 = min(1.0, 0.4 × 4 × 0.95) = 1.0 → P_bess = 1.0
- 残差 2.5 → n = ⌈2.5 / 1.0⌉ = 3 台，P_gen = 2.5，单台负载率 0.833 ≥ 0.3
- SOC⁺ = 0.5 − 1.0 / 0.95 / 4 = 0.23684

**例 3 孤网 + 1 台常用柴发故障、无备用（整块切负荷与过切量）**
同例 2，N_duty = 3，N_standby = 0，故障 1 台 → 可用 2 台。
- 储能 1.0 + 柴发 2.0 = 3.0 < 3.5，缺 0.5 → 整块切除非重要负荷 1.0
- 过切量 = 1.0 − 0.5 = 0.5 → 倒序回退柴发 0.5 → P_gen = 1.5（开 2 台）
- 重要负荷缺供 = 0

**例 4 G 态下网回充到 SOC_isl（`bess.charge_from_grid`）**
模板 `reserve_first__load_following`。P_imp = 2.0，P_non = 0.5，P_RE = 1.0 → P_net = 1.5 MW；储能 P_rated = 0.8 MW，SOC = 0.4。
- (a) 下网限值 3.0 MW。储能放电门槛 SOC_isl = 0.5 > 0.4 → 不放电；下网 1.5。回充能力 = min(0.8, (0.5 − 0.4) × 4 / 0.95) = 0.42105 MW（能量截断），余量 3.0 − 1.5 = 1.5 → 回充 0.42105。P_grid = 1.92105，P_bess = −0.42105，SOC⁺ = 0.5。
- (b) 下网限值 1.7 MW。余量 0.2 → 回充 0.2。P_grid = 1.7，SOC⁺ = 0.4 + 0.2 × 0.95 / 4 = 0.4475。

**例 5 I 态柴发已投运，load_following**
P_unit = 1.0 MW，可用 3 台，p_min = 0.3；储能 P_rated = 1.0 MW。P_imp = 2.0，P_non = 0.5。
- (a) P_RE = 0.3 → P_net = 2.2：n = ⌈2.2⌉ = 3，P_gen = clip(2.2, 0.9, 3.0) = 2.2，储能 0。
- (b) P_RE = 2.3 → P_net = 0.2，SOC = 0.3：n = 1，P_gen = max(0.2, 0.3) = 0.3；残差 −0.1 由储能吸收，SOC⁺ = 0.3 + 0.1 × 0.95 / 4 = 0.32375。
- (c) 同 (b) 但 SOC = 0.95：储能充不进，弃电 0.1。
- (d) P_RE = 0、P_imp = 0.2、P_non = 0、SOC = 0.95：残差 −0.1 既无人吸收、也无新能源可弃 → 柴发降到 0.2，记 `GEN_MIN_LOAD_FORCED`、`GEN_BELOW_MIN`。

**例 6 I 态 cycle_charging**
条件同例 5(a)，soc_set = 0.8。
- (a) SOC = 0.3：充电能力（到 0.8）= min(1.0, 0.5 × 4 / 0.95) = 1.0；目标 = 2.2 + 1.0 = 3.2 → n = 3，P_gen = min(3.2, 3.0) = 3.0；储能充 0.8，SOC⁺ = 0.3 + 0.8 × 0.95 / 4 = 0.49。
- (b) SOC = 0.78：充电能力 = 0.02 × 4 / 0.95 = 0.08421（能量截断）→ P_gen = 2.28421，SOC⁺ = 0.8。按功率上限试算：柴发 3.0 MW，充电 0.8 MW，到 soc_set 的时间 τ = 0.02 × 4 / (0.95 × 0.8) = 0.10526 h，引擎将在 τ 处切段。

**例 7 计划离网：SOC 不足顺延，到 SOC_isl 的实际时刻执行 M02**
8 h，曲线恒定：P_imp = 1.0，其余为 0；储能 P_rated = 1.2 MW，SOC₀ = 0.4；无柴发；模板 `grid_first__load_following`（并网时储能不动作）。事件：计划离网 t_h = 4 h，dur = 3 h，prep = 2 h。
- (a) 下网限值 1.1 MW → 回充余量 0.1 MW，dSOC/dt = 0.1 × 0.95 / 4 = 0.02375 /h。
  - [0, 2)：下网 1.0，SOC 不变 0.4；[2, 4)：叠加模板回充，SOC(4) = 0.4475 < 0.5 → 记 `PLAN_ISLAND_SOC_INSUFFICIENT`，顺延。
  - 到达 0.5 的时刻 = 4 + (0.5 − 0.4475) / 0.02375 = 6.21053 h（[6, 7) 段被到限切分），此刻 M02。
  - 孤网 [6.21053, 7)：储能放 1.0，SOC(7) = 0.5 − 1.0 × 0.78947 / (0.95 × 4) = 0.29224；t = 7 h 直接 M04（电网全程可用，不计 T_enter）。
  - 下网电量 = 2 × 1.0 + 4.21053 × 1.1 + 1 × 1.0 = 7.63158 MWh；EENS = 0。
- (b) 下网限值 1.05 MW → 余量 0.05，到 t = 7 h 时 SOC = 0.4 + 5 × 0.05 × 0.95 / 4 = 0.459375 < 0.5 → `PLAN_ISLAND_CANCELLED`，无模式转换；此后不再回充。

**例 8 柴发按 SOC 启机、最小运行时间、按 SOC 停机**
5 h，t = 0 起非计划离网（10 h）。储能 P_rated = 1.0，SOC₀ = 0.4；柴发 1 台 1.0 MW，SOC_start = 0.3，SOC_stop = 0.5，T_run,min = 2 h，load_following。曲线：[0, 2) P_imp = 1.0、P_RE = 0；[2, 5) P_imp = 1.0、P_RE = 2.0。
- 储能放 1.0 MW，dSOC/dt = −1 / (0.95 × 4) = −0.26316 /h → 0.38 h 时穿越 0.3 → 切段，`GEN_START_SOC`，柴发 ON（t_on = 0.38）。
- [0.38, 2)：柴发 1.0 MW 跟随，储能 0。
- [2, 2.38)：P_net = −1.0；柴发 1 台最小负载 0.3，储能充 1.0（P_rated），弃电 0.3；dSOC/dt = 0.2375 /h；SOC(2.38) = 0.39025。
- 2.38 h 最小运行时间到期，停机门槛 0.5 生效：到达时刻 = 2.38 + (0.5 − 0.39025) / 0.2375 = 2.84211 h → `GEN_STOP_SOC`。
- 柴发电量 = 1.0 × 1.62 + 0.3 × 0.84211 = 1.87263 MWh；运行时长 2.46211 h。
- (b) 启动延时 t_start = 0.25 h：0.38 h 进入 STARTING，0.63 h `GEN_READY`；其间储能继续放 1.0 MW，SOC(0.63) = 0.3 − 0.25 / (0.95 × 4) = 0.23421。

**例 9 M11：SOC 到黑启动预留**
3 h，t = 0 起非计划离网 2 h。`blackstart.enabled = true`，SOC_bs = 0.15，SOC₀ = 0.2，P_imp = 1.0，无柴发。
- (a) 放电下限取 SOC_bs：到达时刻 = (0.2 − 0.15) × 4 × 0.95 / 1.0 = 0.19 h → 切段，M11 → D。电网 t = 2 h 恢复，M06 在 2 + 300/3600 = 2.08333 h。EENS = 1.0 × (2.08333 − 0.19) = 1.89333 MWh。
- (b) 关闭 M11（同时关闭 M07，使 D 一直保持，单独检查 M05 路径）：0.19 h 记 `BLACKSTART_RESERVE_HELD`，储能守住 0.15，重要负荷自 0.19 h 起缺供 → **0.19 h 同刻 M05** → D（v0.10 为段末 1.0 h）；EENS 相同。

**例 10 储能降额能量守恒**
3 h，并网，模板 `storage_first`，储能 P_rated = 1.0，SOC₀ = 0.6，P_imp = 0.3（储能全额放电）。t = 0 起降额 50%，持续 2 h。
- 冻结 E_frz = 0.6 × 4 × 0.5 = 1.2 MWh；可用 E_av = 1.2 MWh（容量 2 MWh）。
- [0, 2)：放 0.3 MW，E_av = 1.2 − 0.6 / 0.95 = 0.56842 → SOC_av = 0.28421；全站储能 = 1.76842 MWh。
- t = 2 h 并回：SOC = 1.76842 / 4 = 0.44211；[2, 3) 再放 0.3 MW → SOC = (2.4 − 0.9 / 0.95) / 4 = 0.36316。
- 能量账残差 = 0（v0.1 的口径在 t = 2 h 会把 0.28421 直接当作全站 SOC，凭空少了 0.63158 MWh）。

**例 11–14 公共数据**：E = 4 MWh，P_bess = 2 MW（例 14 为 0.5 MW），SOC₀ = 0.3，SOC_bs = 0.15，SOC_min = 0.1，T_bs = 1 h 分 4 级（λ = 0.125 / 0.375 / 0.625 / 0.875），T_enter = 300 s = 0.08333 h；P_imp = 1.0 MW，P_non = 0.5 MW；无柴发；t = 1 h 起非计划离网；并网时模板 `grid_first`（储能不动作）。

**例 11 M11 → 等 K16 窗口 → M07 → M08 → 再并网**
离网 4 h（电网 t = 5 h 恢复），光伏 t ≥ 3 h 时 1.5 MW，之前为 0。
- [1, 1.38)：储能放 1.5 MW，下限 SOC_bs：τ = 0.15 × 4 × 0.95 / 1.5 = 0.38 h → 1.38 h M11 → D（受控停机）。
- 1.38–3 h：默认前瞻口径下，[t, t + 1) 内无光伏，B 需放出 0.5 / 0.95 = 0.526 MWh，而 (0.15 − 0.1) × 4 = 0.2 MWh → `BLACKSTART_WAITING:K16_LOOKAHEAD_ENERGY_SHORT`。3 h：预演结束 SOC = 0.357545 > 0.15 → M07。`simple` 口径结果相同（P_RE = 1.5 ≥ 1.0），等待原因为 `K16_WINDOW_PENDING`。
- 第 1 级 [3, 3.08333)：λ = 0.125，新能源未并入，储能放 0.125 → SOC = 0.15 − 0.125 × 0.08333 / 3.8 = 0.147259。
- [3.08333, 3.25)：新能源并入，净需求 0.125 − 1.5 = −1.375 → 充电 1.375；之后三级分别充 1.125、0.875、0.625 MW。SOC(4) = 0.147259 + 0.2375 × (1.375 × 0.16667 + 0.25 × 2.625) = 0.357545。
- B 期间重要负荷缺供 = 0.25 × (0.875 + 0.625 + 0.375 + 0.125) = 0.5 MWh（= 线性斜坡的一半）；非重要负荷切除 0.5 MWh。
- 4 h M08 → I；5 h 电网恢复，5.08333 h M04。EENS = 1.0 × (3 − 1.38) + 0.5 = 2.12 MWh。
- v0.17：默认口径结果不变，1.38 h（M11 同刻）就记第一次 `ENERGY_SHORT`。`k16_mode = off` 时 1.38 h 同刻 M07，夜间 B 与例 13 相同：1.984 h M09，EENS 3.51333 MWh（v0.16 为 1 h 步长 2.0 h M07 / 2.604 h M09、15 min 步长 1.5 h / 2.104 h，EENS 相同）。

**例 12 黑启动期间电网恢复（M10）**
同例 11，但离网 2.5 h（电网 3.5 h 恢复）→ 再并网时刻 3.58333 h 落在 B 内 → M10。
- (b) 关闭 M10：B 走完，4 h M08，同一时刻 M04（再并网时刻已过）。

**例 13 能量不足（M09），不再重试**
关闭 M11，全程无光伏。
- [1, 1.38) 储能放到 SOC_bs；1.38 h 起守预留，重要负荷缺供 → **1.38 h 同刻 M05** → D；失电非 M11 所致，不查 K16，1.38 h 同刻 M07（v0.10 为 2 h M05、2 h M07）。
- B 内储能可用电量 = (0.15 − 0.1) × 4 × 0.95 = 0.19 MWh。第 1、2 级 [1.38, 1.88) 用去 0.125 × 0.25 + 0.375 × 0.25 = 0.125 MWh；第 3 级 0.625 MW 还能放 0.065 / 0.625 = 0.104 h → 1.984 h 到 SOC_min → 同刻 M09。
- 尝试次数已满（默认 1）→ `BLACKSTART_WAITING:RETRY_LIMIT_REACHED`；5.08333 h M06。
- EENS = 重要负荷总电量 1.0 × (5.08333 − 1.38) − B 内实供 0.19 = 3.51333 MWh（与 v0.10 相同；15 min 步长结果也相同，M05 时刻不再随步长变化）。

**例 14 功率不足 → M09 → 10 min 后重试**
同例 13，但 P_bess = 0.5 MW、`max_attempts = 2`。
- 1 h 离网：储能只有 0.5 MW，切非重要负荷后仍缺 0.5 → **1.0 h 同刻 M01 → M05 → M07**（v0.10 为 [1, 2) 按 I 态部分供电、2 h M05）。
- 第 3 级需 0.625 MW > 0.5 MW → 1.5 h M09（同刻）。SOC = 0.3 − (0.125 + 0.375) × 0.25 / 3.8 = 0.267105。
- 1.5 + 1/6 = 1.66667 h 重试 M07；同样在第 3 级 2.16667 h M09；次数用尽。SOC 末值 = 0.3 − 2 × 0.5 × 0.25 / 3.8 = 0.234211。
- EENS = 1.0 × (5.08333 − 1.0) − 2 × 0.125 = 3.83333 MWh（v0.10 为 3.33333，多出 0.5 MWh 即原 [1, 2) 储能 0.5 MW 的部分供电）。

**例 15–16 公共数据**：4 h，E = 4 MWh，P_bess = 1 MW，SOC₀ = 0.5（E₀ = 2 MWh），硬窗口 [0.4, 3.8] MWh，η = 0.95；下网限值 3 MW、不上网；无柴发、无新能源；t = 1 h 起非计划离网 2 h。

**例 15 储能优先：离网前放空，A 失稳**
P_imp = 0.8，P_non = 0.2。
- A：[0, 1) 储能放 1.0 MW → E(1) = 2 − 1/0.95 = 0.947368；离网后放 1.0 MW 至 1 + (0.947368 − 0.4) × 0.95 = 1.52 h 到 SOC_min → **1.52 h 同刻 M05**；之后 D，3.08333 h M06。
- B 沿该轨迹：I 段只有 [1, 1.52)，A 自身一致；越界只有 `obligation_break:M05`（1.52 h）。v0.10 的 I 段 [1.52, 2) 带缺供，B 折回 E(1) ≥ 1.242105 MWh，报 `p_bess`（0 h、1.52 h）和 `soc_total`（1 h）；v0.12 这部分改由 9.4 回答。
- 9.4：窗口 [1, 3.08333)，义务 0.8 MW × 2.08333 h → E_req = 0.4 + 1.666667/0.95 = 2.154386 MWh，soc_req = 0.538596；soc_start = 0.236842，margin = −0.301754（状态 `OK`：储能功率与容量都够，是离网前放空了）。

**例 16 孤网备用优先：A 落在 B 内，B 给出裕度**
P_imp = 0.5，P_non = 0.2，模板 `reserve_first`（G 态不放到 SOC_isl = 0.5 以下）。
- A：[0, 1) 储能不动作；离网 [1, 3.08333) 储能放 0.7 MW，M04 复网；无越界。
- B：I 段强制 ≥ 0.5 MW × 2.08333 h → E(1) ≥ 0.4 + 1.041667/0.95 = 1.496491 MWh（SOC_total ≥ 0.374123）；[0, 1) 放电上限 (2 − 1.496491) × 0.95 = 0.478333 MW，充电下限 −1.0 MW（可从电网充）。
- 9.4：soc_req = 0.374123（A 未失稳，B 的折回值与之相同），soc_start = 0.5。

**例 17 Pxx 选年**：10 个年份，风电恒定，年电量 1, 2, …, 10 MWh（年份 2001–2010）。
- P90 = 第 10 百分位：位置 0.1 × 9 = 0.9 → 1 + 0.9 × (2 − 1) = 1.9 MWh → 最近的实际年为 2 MWh（2002）。
- P10：位置 8.1 → 9.1 MWh → 2009。
- P50：5.5 MWh，5 与 6 等距 → 取较低者 2005。

**例 18 TMY 逐月 FS**：3 年，日电量逐日恒定。1 月三年分别为 1 / 2 / 3，2 月为 3 / 1 / 2，其余月份为 1 / 2 / 3（单位 MWh/d，PV、WT 相同）。
- 合并样本取值 {1, 2, 3}，长期 CDF = 1/3、2/3、1。日电量恒为 v 的年份，其 CDF 在 x < v 时为 0、x ≥ v 时为 1。
- 恒为 1：|1 − 1/3| + |1 − 2/3| + 0 = 1 → FS = 1/3；恒为 2：1/3 + 1/3 + 0 → 2/9；恒为 3：1/3 + 2/3 + 0 → 1/3。
- 取中位年：1 月 → 2002，2 月 → 2003（该年 2 月为 2），3 月 → 2002。

**例 19 风光同枯窗口嵌入**：2 年，2001 年风光恒为 1 + 1 MW；2002 年第 99–101 天风光降为 0 + 0.1 MW，同期负荷 2.5 MW。
- 3 天最小窗口 = 2002 年第 99 天 0 时起（行号 2376）。
- 嵌入 2001 年同一日历位置后，窗口内风电 0.1、负荷 2.5（**负荷随窗口一起搬**），窗口前后各行与 2001 年相同。

**例 20 窗口拼接 = 全年整跑**：720 h，P_bess = 1.5 MW / 6 MWh，柴发 1 + 1 台 × 0.8 MW，启动延时 0.05 h，启用黑启动。6 个预设模板 × 3 种方案：
1. 10 h 非计划离网，离网 2 h 后 1 台柴发故障 3 h。
2. 6 h 计划离网，预充 5 h。
3. 30 h 非计划离网，叠加 30% 储能降额 5 h。

随机起点。拼接结果与整跑的 9 项指标差 < 10⁻⁹，末端 SOC 差 < 10⁻⁹。

**例 21 扫描、包络、断面、上限**
- 21a：240 h，第 6 天阴天，12 h 非计划离网。粗扫 24 h + 细扫 1 h（取前 2）得到的最大 EENS 与 1 h 全扫一致；运行数 103（1 + 10 + 2 × 46）< 全扫 230 的一半。
- 21b：3 h，负荷 1.0 MW，无新能源；储能 0.5 MW、SOC 0.9。storage_first：储能 0.5 + 下网 0.5；grid_first：下网 1.0。包络 P_bess ∈ [0, 0.5]，P_grid ∈ [0.5, 1.0]；`max_import` 断面来自 grid_first。
- 21c：离网期间柴发故障的段被标为 `n1_gen_unit_failure`，`soc_min` 断面等于全程最低 SOC。
- 21d：确定性起点 = 基准轨迹上 SOC 最低的整点边界。
- 21e：组合上界 6 × 6 × (1 + 365 + 3 × 46) = 18 144；`max_combinations` 小于上界时报错。

**例 22 契约与代码一致**
- 提交的三份 Schema 与 `_build.py` 的输出逐字节相同。
- case 各节（horizon、bess、grid、gen、loads、blackstart）的属性集合与 Python 数据类字段集合相同；无默认值的字段在 Schema 中为必填，其余 `default` 与数据类默认值相等（如 `grid.t_enter_h` = 300/3600 h，`blackstart.retry_interval_h` = 1/6 h）。
- 顶层属性集合与 `Case` 字段相同（`base_dir` 是运行期字段，除外）。
- `examples/` 下全部 case、两份 batch 规格、6 个预设模板全部通过。

**例 23 第 1 层拒绝**：在最小合法 case（24 h；储能 1 MW / 4 MWh；下网 3 MW）上每次只改一处，Schema 必须报错，错误以对应 JSON Pointer 开头，`case_from_dict` 也必须拒绝。

| 改动 | 预期错误 |
|---|---|
| `horizon.step_h = 0.5` | `/horizon/step_h` 不在 {1, 0.25} |
| `bess.soc_min = 1.2` | `/bess/soc_min: 1.2 > maximum 1` |
| `bess.eta_ch = 0` | `/bess/eta_ch: 0 <= exclusiveMinimum 0` |
| `bess.p_kw = 1.0` | `/bess: unknown key 'p_kw'` |
| `grid` 缺 `p_import_max_mw` | `/grid: missing required` |
| `gen.n_duty = 1.5`、`gen.policy_I = "peak_shaving"` | 类型 / 枚举 |
| `gen = {n_duty: 2}` | `/gen: missing required 'p_unit_mw'` |
| `disabled_rules = ["M12"]` | `/disabled_rules/0` |
| 事件 `kind` 拼错、`bess_derate.fraction = 1`、`re_drop` 缺 `k`、离网缺 `t_h` | `/events/0` |
| `template = "storage_first"`（不是预设 id） | `/template: matches none of oneOf` |
| 模板 I 态链含 `grid.import`、出现 D 态链、给 `gen` 设门槛、门槛符号 `SOC_foo` | `/template` |

另核对：以 `_` 开头的注释键在任意一节都被接受并忽略。这条用例发现了一处不一致：原先各节内的 `_` 键会让数据类构造失败，现已修正。

**例 24 第 2 层拒绝**：下列输入都能通过 Schema，但被 Python 拒绝。
- soc_min = 0.5 > soc_max = 0.4。
- start_soc = 0.6 ≥ stop_soc = 0.5。
- soc_restore − soc_shed = 0.05 < dsoc_min = 0.1。
- 黑启动 soc_min = 0.2 ≥ SOC_bs = 0.15。
- 模板 G.deficit 中 `bess.charge_from_grid` 不在最后。
- I.deficit 中 `gen` 排在 `bess.discharge` 前。
- 1 h 起 4 h 的非计划离网与 3 h 起的计划离网重叠。

**例 25 template.json 文件引用**
- 把 `reserve_first__load_following` 写成 `my_template.json`（id 改为 `my`），由 day2 算例引用。解析结果的 chain、gate 与预设相同，逐段 P_bess、P_grid、P_gen 与直接用预设完全相同。
- 模板文件里 I 态盈余链含 `grid.export` 时报 `/chain/I/surplus/0`。
- 命令行 `schema validate` 对合法 case 返回 0；对 soc_min > soc_max 返回 1，且 `schema_errors` 为空、`cross_field_error` 含 “soc_min < soc_max”。

示例 `examples/m6_contract`：与 day2 相同的设备、曲线和事件，模板引用同目录的 `template.json`（G 态储能放到 SOC 0.4 为止，孤网柴发按 cycle_charging），同样纳入 ΣP 闭合和 A ⊂ B 的核对。

**例 26 前瞻准入**（v0.9 重算：M08 后下限为 `blackstart.soc_min` = SOC_min = 0.1；v0.10 起 (a)、(c) 显式设 `hold_h` = 0，单独核对“撑过 T_bs”这一条）：数据同例 11，离网 1–5 h，光伏自 3 h 起 0.6 MW（< P_imp = 1.0，simple 口径永远不启动）。
- (a) 前瞻、`hold_h` = 0：1.38 h、2 h 预演内无光伏 → `ENERGY_SHORT`。3 h 预演：
  - 第 1 级前 T_enter：放 0.125 → −0.125 × 0.08333 / 3.8 = −0.002741；
  - 第 1 级其余 0.16667 h：充 0.475 → +0.018802；第 2 级充 0.225 → +0.013359；
  - 第 3 级放 0.025 → −0.001645；第 4 级放 0.275 → −0.018092；
  - 末 SOC = 0.159683 > 0.1 → M07（3 h）、M08（4 h）。
- I 态储能放 1.0 − 0.6 = 0.4 MW，放到 0.1：τ = 0.059683 × 4 × 0.95 / 0.4 = 0.566992 h → 4.566992 h 再次 M11；SOC 已到 `blackstart.soc_min`，不再尝试；5.08333 h M06。
- EENS = (3 − 1.38) + 0.5 + (5.08333 − 4.56699) = 2.636341 MWh（v0.8 为 3.111339）；simple 口径一直等待，EENS = 5.08333 − 1.38 = 3.703333 MWh。
- (b) 默认（T_hold = T_bs = 1 h，与显式 `hold_h` = 1 h 相同）：M08 后 1 h 需放 0.4 MWh，SOC 0.159683 − 0.4 / 3.8 = 0.054420 < 0.1 → `K16_LOOKAHEAD_HOLD_SHORT`，不启动，结果同 simple。
- (c) 无光伏，SOC_bs = 0.3，SOC₀ = 0.5（`hold_h` = 0；默认 T_hold = 1 h 时，M08 后需放 1.0 MWh = 0.263 pu > 0.168421 − 0.1，记 `HOLD_SHORT` 不启动）：
  - 1 + 0.2 × 4 × 0.95 / 1.5 = 1.506667 h M11。
  - 1.506667 h 同刻预演（v0.17；v0.16 等到 2 h）：B 放 0.5 MWh，末 SOC = 0.3 − 0.5 / 3.8 = 0.168421 > 0.1 → **同刻 M07，夜间启动**（v0.8 在此被条件 ③ 拒绝）。
  - M08（2.506667 h）后储能 1.0 MW 放到 0.1：τ = 0.068421 × 3.8 = 0.26 h → 2.766667 h 再次 M11；5.08333 h M06。
  - EENS = 0.5 + (5.08333 − 2.766667) = 2.816667 MWh，与 v0.16（0.493333 + 0.5 + 1.823333）相同：能量受限，储能放出的总电量没变，只是时段提前。
- (d) `blackstart.soc_min` = 0.12，光伏自 2 h 起 0.4 MW。2 h 预演：
  - 第 1 级前 T_enter −0.002741；第 1 级其余充 0.275 → +0.010885；第 2 级充 0.025 → +0.001484；
  - 第 3 级放 0.225 → −0.014803；第 4 级放 0.475 → −0.031250；
  - 末 SOC = 0.113576 ≤ 0.12 → `K16_LOOKAHEAD_END_SOC_LOW`，不启动。
  - 改为 `off`（v0.17）：1.38 h M11 同刻 M07（夜间，2 h 才有光伏），B 从 SOC_bs = 0.15 放到 SOC_min = 0.1，可放 0.19 MWh：第 1、2 级用 0.03125 + 0.09375 = 0.125，第 3 级 0.625 MW 再放 0.104 h → 1.984 h M09；5.08333 h M06；EENS = 3.70333 − 0.19 = 3.51333 MWh。v0.16 为 2 h M07、3 h M08 与 M11 同刻；这个情形移到 (f)。
- (e) 绑定关系：`duration_h` = 0.5 / 2 h 且未填 `hold_h` 时 T_hold = 0.5 / 2 h；`duration_h` = 2 h、`hold_h` = 0 时 T_hold = 0。
- (f) M08 与 M11 同刻（v0.17）：`blackstart.soc_min` = 0.12、`off`，光伏整个停电期间 0.4 MW。I 态储能放 1.5 − 0.4 = 1.1 MW：0.15 × 3.8 / 1.1 = 0.518182 h → 1.518182 h M11，同刻 M07；B 的过程与 (d) 的预演相同（光伏经 T_enter 后并入），末 SOC = 0.113576 ≤ 0.12 → 2.518182 h M08 与 M11 同刻提交，I 态不空转。

**例 28 柴发部分接管**：数据同例 11，另有 1 台常用柴发 0.6 MW（最小负载 0.3，启动延时 0），无光伏，离网 1–5 h。SOC₀ = 0.3 ≤ SOC_start，离网即开机。
- (a) 柴发自 1 h 起在线，门槛即为 `blackstart.soc_min` = 0.1（v0.13）。[1, 1.844444)：柴发 0.6 MW（load_following，n = 1 满发），储能放 1.5 − 0.6 = 0.9 MW 至 SOC_min：τ = (0.3 − 0.1) × 4 × 0.95 / 0.9 = 0.844444 h。
  - 1.844444 h：柴发 0.6 < P_imp = 1.0，不能完全接管 → `GEN_PARTIAL_TAKEOVER`，不 M11。
  - 之后切非重要负荷，储能停在 SOC_min（P_bess = 0），重要负荷缺供 0.4 MW（`GEN_PARTIAL_SUPPLY`），不 M05；5.08333 h M04。
  - EENS = 0.4 × (5.08333 − 1.84444) = 1.295556 MWh；v0.9–v0.12（守 SOC_bs，1.63333 h 起缺供）为 1.38 MWh，少 0.4 × 0.211111 = 0.084444 MWh。储能多放的 0.19 MWh 中，0.5/0.9 被非重要负荷用掉。可行域 B 核对无越界。
- (b) 3 h 起唯一一台柴发故障 1 h：3 h 无柴发，门槛回到 SOC_bs = 0.15，SOC = 0.1 → M11 → D；SOC ≤ `blackstart.soc_min` → `BLACKSTART_RESERVE_INSUFFICIENT` → 5.08333 h M06。EENS = 0.4 × (3 − 1.844444) + 1.0 × 2.083333 = 2.545556 MWh（v0.12 为 2.63）。
- (c) 代价：同 (b)，但 SOC_bs = 0.25、故障 2 h（3–5 h）、`k16_mode = off`。v0.13 同 (b)：EENS 2.545556 MWh。v0.12：1.211111 h 起守 0.25 部分接管；3 h M11；4 h M07（见问题 16）；B [4, 5) 缺 0.5；5 h 柴发恢复、M08；5.08333 h M04。EENS = 0.4 × 1.788889 + 1.0 + 0.5 = 2.215556 MWh。v0.13 多 0.33 MWh。

**例 27 严格模式的防护**（对应 10.4 的 9 条）
- (a) 夹具 38 例逐一核对：本程序判定与预期一致；同一夹具在 CI 中由 Ajv 校验，也必须一致（本地实测 0 处不一致）。
- (b) `blackstart.k16_after_m11 = false` 报 `/blackstart: retired key 'k16_after_m11' (since v0.7)`，并给出替代键。`migrate` 改写为 `k16_mode = "off"`，改写后无 Schema 错误，原输入不变；`k16_mode` 已存在时保留 `k16_mode`，丢弃旧键并在清单中说明。命令行 `schema migrate` 写到 `--out`，原文件不变。
- (c) `schema_version = 2`（另带一个未来字段）只报一条：`/schema_version: file is for contract version 2 … update fsm-mg`。
- (d) `bess.soc0` 为 NaN、+∞、−∞ 时报 non-finite；直接从含 `NaN` 字面量的 JSON 文本读入也被拒。
- (e) `bess_derate` 事件 `fraction = 1.0` 且多一个键 `unit`：报 `/events/0/fraction: 1.0 >= exclusiveMaximum 1` 和 `/events/0: unknown key 'unit'`，而不是“都不匹配”。内联模板 I 态链含 `grid.import` 报 `/template/chain/I/deficit/0` 的枚举错误。`soc_min = 1.2` 的错误详情为 `{pointer: /bess/soc_min, message: 1.2 > maximum 1, title: SOC 下限}`。
- (f) case.json 与曲线 CSV 带 BOM、`gen.n_duty = 3.0`：正常读入，`n_duty` 为整数 3，曲线与无 BOM 版本相同。

**例 29 事件窗口所需 SOC**（9.4）
公共数据：E = 4 MWh，P_bess = 2 MW，η = 0.95，SOC 窗口 [0.1, 0.95]（E 窗口 [0.4, 3.8] MWh），T_enter = 300 s；t = 1 h 起非计划离网 4 h → 窗口 [1, 5.08333)，W = 4.08333 h；无新能源、无柴发（另有说明除外）。
- (a) P_imp = 1.0：需放出 1.0 × 4.08333 / 0.95 = 4.29825 MWh，E_req = 4.69825 → soc_req = 1.174561 > 0.95 → `ENERGY_SHORT`。
- (b) P_imp = 0.5、P_non = 1.0：soc_req = 0.1 + 0.5 × 4.08333 / 0.95 / 4 = 0.637281，`OK`；非重要负荷不是义务。
- (c) P_imp = 1.0，光伏 1.5 MW 在 [3, 5)：倒推 [5, 5.08333) 需 0.087719 → [3, 5) 盈余 0.5 MW 可充 0.95 MWh，E_req 回到下限 0.4 → [1, 3) 需 2/0.95 → soc_req = (0.4 + 2.105263)/4 = 0.626316。叠加 `re_drop` k = 0.5 于 [3, 5)：光伏 0.75，缺 0.25 MW → soc_req = (0.4 + (2 + 0.5 + 0.08333)/0.95)/4 = 0.780702。
- (d) 1 台常用柴发 0.6 MW、启动延时 0.25 h，P_imp = 1.0：[1, 1.25) 储能带 1.0，之后 0.4 → E_req = 0.4 + (0.25 + 3.83333 × 0.4)/0.95 = 2.277193 → 0.569298。该机在 [2, 4) 故障（无备用）：再加 0.6 × 2 / 0.95 → 0.885088；有 1 台备用时补位，仍为 0.569298。
- (e) P_bess = 0.8 < P_imp = 1.0 → `POWER_SHORT`，`short_at_h` = 1.0。P_imp = 0.5、`bess_derate` 0.8 于 [2, 3)：剩 0.4 MW < 0.5 → `POWER_SHORT` @ 2 h。
- (f) 窗口口径：计划离网 `true` 为 [t_h, t_end)，`false` 为 [t_h, t_end + T_enter)；6 h 起离网 4 h 而计算时长 8 h：截断到 8 h、记 `truncated`，soc_req = 0.1 + 0.5 × 2 / 0.95 / 4 = 0.363158。
- (g) 内部时刻的 SOC_max：[1, 2) 盈余 2 MW，之后 [2, 5.08333) 缺 1.2 MW 需 E(2) = 0.4 + 1.2 × 3.08333/0.95 = 4.2947 > 3.8 → `ENERGY_SHORT`，尽管只看 1 h 时刻的值（4.2947 − 1.9 = 2.3947）并未超过上限；缺 0.9 MW 时 E(2) = 3.3211，`OK`。
- (h) 性质：无柴发、无非重要负荷、不启用黑启动，3 个模板 × 3 种光伏曲线，t = 0 离网 4 h，P_imp = 0.7：SOC₀ = soc_req + 10⁻⁶ 时 A 的 EENS < 10⁻⁶ MWh；SOC₀ = soc_req − 0.02 时 EENS > 0。说明在这类情形下 soc_req 是**紧**的。
- (i) 必要不充分：同 (h) 但 P_non = 0.3，SOC₀ = soc_req + 10⁻⁶：A 先带非重要负荷（切负荷是缺额兜底，不是计划），EENS > 0.1 MWh。

**例 30 计划离网必须给出 `grid_available_during`**
- 事件 `{kind: planned_islanding, t_h: 3, dur_h: 2}`：Schema 报 `/events/0: missing required 'grid_available_during'（true：主动离网、电网健康…；false：上级计划停电…）`；绕过 Schema 直接 `parse_events` 也报错。
- 填 `true` 或 `false` 均通过，且原样读入。批算 `events.islanding` 同样要求。

**例 31 交付包 balance-output.v1**（10.5）
数据：`examples/m7_package`（合成一周，Δt = 1 h）。储能 2 MW / 8 MWh，SOC₀ = 0.6，η = 0.95，SOC 窗口 [0.1, 0.95]，SOC_isl = 0.5；柴发 2 × 1 MW 常用、无备用，p_min = 0.3；下网 / 上网限值 5 / 2 MW；模板 `reserve_first__load_following`；第 114 h 起非计划离网 12 h，第 116 h 起 1 台柴发故障 6 h。
- (a) 两个包 C01–C10、X1–X4 全部通过；两个包的 elements.json、states.json 逐字节相同（`rated_MW` 取全组曲线最大值）。
- (b) 恢复段：基准在第 6 天 130 h 充到 SOC_max，138 h 放回 SOC_isl；压力周离开窗口（132 h）时 SOC = 0.5，从 132 h 起充电，两条曲线到 134 h 才重合 → `recovery_end_min` = 8 040。窗口起点（84 h）之前的行与基准完全相同。
- (c) 手算（window 包，116 h）：1 台柴发故障，柴发 1.0 MW，储能从 SOC = 0.125329 以 1.7084 MW 放电到 SOC_min，τ = (0.125329 − 0.1) × 8 × 0.95 / 1.7084 = 0.112679 h，下一区间从 6 966.7607 min 开始；该区间 `binding` 含 `SOC_MIN;DG_P_LIMIT`。之后仅 1 台柴发（1 MW）带岛：非重要负荷 0.8 MW 整块切除，重要负荷缺供 2.1335 − 1.0 − 0.2251（风电）= 0.9084 MW，`binding` = `SOC_MIN;DG_P_LIMIT;SHED;UNSERVED`，参考源仍为 ESS（PCS 在线、P = 0）。
- (d) events.csv：`EV01` UNPLANNED_ISLANDING @ 6 840 min（G → I，M01 并入）、`EV02` DG_UNIT_FAIL @ 6 960（I → I_DG_N1）、`TR_M04_7565` RECONNECT @ 7 565（= 126 h + T_enter 300 s，I → G）；snapshots 每个事件 PRE / POST 各一行，两侧 SOC 相同。
- (e) 篡改即检出：窗口级包恢复段之后某行改 P__GRID 与非重要负荷各 +0.01 MW（保持残差为 0）→ 只有 C09 不通过；年级包某个 `on__DG = 0` 的区间写 P__DG = 0.5、某孤网区间清空参考源、首行写 `EV99` → C01、C04、C07、C08 不通过。
- (g) 弃电按可用出力比例分摊（year 包，600 min，G 态）：盈余 = 4.3301 + 2.4919 − 2.3741 − 0.8 = 3.6479 MW；储能已满（P = 0），上网限值 2.0 MW → 弃电 1.6479 MW；PV 分摊 1.6479 × 4.3301 / 6.8220 = 1.045965 MW，WIND 0.601935 MW；`binding` = `PCC_EXPORT_LIMIT;SOC_MAX;CURTAIL`。
- (f) `m3_blackstart` 的单 case 包：D 态所有电源 `on = 0`、参考源为空（C07 豁免），B 态参考源为 ESS、T_enter 前 `on__PV = 0`；事件序列 UNPLANNED_ISLANDING → M11 → BLACKSTART → M08 → RECONNECT。`examples/` 下 4 个 case 单独导出的包全部通过。

**例 32 构网储能 + 跟网柴发**（5.3、问题 19）
公共数据：E = 8 MWh，P = 2 MW，η = 0.95，SOC 窗口 [0.1, 0.95]；t = 1 h 起非计划离网 1.5 h；无新能源。
- (a) 构网裕度限制放电：P_imp = 2.6、P_non = 0.4，1 台 1 MW 柴发，`storage_first__load_following`。h = 0：储能 2.0 + 柴发 1.0 = 3.0，不切负荷。h = 0.5：储能可分配 2.0 − 0.5 = 1.5，3.0 − 1.0 − 1.5 = 0.5 MW 缺额 → 非重要负荷 0.4 整块切除，重要负荷缺供 0.1 MW；柴发在线，记 `GEN_PARTIAL_SUPPLY`，不触发 M05。G 态（0–1 h）储能可分配功率仍为 2.0；A 落在可行域 B 内。
- (b) 裕度同样限制充电：`cycle_charging`，1 台 3 MW 柴发，P_imp = 0.5，SOC₀ = 0.25；G 态 0–1 h 放电 0.5 MW 后 SOC = 0.25 − 0.5/0.95/8 = 0.184211 ≤ start_soc → 离网即按 SOC 启机。柴发设定点 = 净负荷 0.5 + 充电能力：h = 0 时充 2.0 → 柴发 2.5，SOC(2 h) = 0.184211 + 2.0 × 0.95 / 8 = 0.421711；h = 0.5 时充 1.5 → 柴发 2.0，SOC(2 h) = 0.362336。
- (c) 没有在役储能（`p_mw` = 0）：柴发单独接岛（M01），P_gen = 0.5 MW，无缺供；交付包无 ESS 元件，孤网区间参考源为 DG，自检通过。
- (d) 储能在役但停在 SOC_min（SOC₀ = 0.1，h = 0.5）：孤网中柴发带负荷，储能仍是构网电源，`on__ESS` = 1、参考源为 ESS，自检通过。
- (e) `gf_headroom_mw` < 0 被 Schema 拒绝；≥ `p_mw` 被跨字段校验拒绝。

**例 33 批量导出交付包**（9.3，M7b）
数据：合成气象 2 年（`make_weather.py`），`examples/m5_batch/base_case.json`；场景 TMY 与 TMY+low_re3d；模板 `grid_first__load_following`（并网时储能基本不动作，离网放掉的电量很久才充回，窗口很长，用来考恢复段）；8 h 非计划离网 + 离网 2 h 后 1 台常用柴发故障 4 h，每 720 h 扫一次、不细化；`export_top` = 2，TMY+low_re3d 的权重 0.05。
- (a) 导出 2 ×（1 + 2）= 6 个包，全部自检通过；`combos.csv` 的 `package_id` 与目录一一对应。
- (b) 导出的扫描组合恰为按 9.3 口径排序的前 2 个，其余扫描组合没有包。
- (c) TMY 基准为 year / typical / 1.0；压力场景基准为 window / stress / 0.05，基准 = `TMY__…__base`，W1 = 嵌入位置；所有事件组合包都以 TMY 年级基准为 base，窗口按起点排序且不重叠；6 个包的 elements.json 完全相同。
- (d) 拼接与整年重算一致：对 TMY 的 2 个导出组合，用相同事件整年重算并按同样窗口建包，timeseries 逐行一致（容差 10⁻⁹），窗口与恢复段相同，可行域越界数均为 0。
- (e) 多窗口恢复段（逐段判定）：两个窗口 [2, 3) h、[5, 6) h，第一个窗口之后一直与基准不同，直到第二个窗口开始 → 第一个窗口的 recovery_end = 5 h（首尾相接）；第二个窗口在 7 h 回归 → 7 h；若末行仍不同 → 取年末。

**例 34 M11 之后 M07 的首次判定与步长无关**（第 4 节，问题 16）
数据同例 11（离网 1–5 h，光伏 3 h 起 1.5 MW），分别用 Δt = 1 h 与 15 min。
- `k16_mode = off`：两种步长都是 1.0 h M01、1.38 h M11 同刻 M07、1.984 h M09、5.08333 h M06，EENS 相同（3.51333 MWh）。v0.16 为 2.0 h / 1.5 h M07。
- `lookahead`（默认）：两种步长的第一次判定都在 1.38 h（记 `ENERGY_SHORT`）；之后按段起点判，1 h 步长 3.0 h 通过，15 min 步长 2.5 h 通过（2.5 h 起的预演已有 0.5 h 光伏）。这是保留的步长依赖（第 15 节）。

**例 35 代码审查回归**（v0.18，`tests/test_v018_review.py`）
数据同 `examples/day2`（48 h，Δt = 1 h），除注明外参数不变。
- (a) 离网瞬间 SOC 恰在预留门槛：无柴发，`storage_first__load_following`，黑启动启用（T_bs = 1 h，`lookahead`），SOC_bs = 0.15，0 h 起非计划离网 6 h。SOC₀ = 0.15：v0.17 为 0 h M01 → M05 → M07（未做前瞻），0.85 h M09，唯一一次尝试作废；v0.18 为 0 h M01 → M11（同刻），前瞻 `ENERGY_SHORT`，等待至 6.0833 h M06。SOC₀ = 0.16：两版都是 M01，0.041 h 放到 SOC_bs 后 M11，转换序列与 SOC₀ = 0.15 的 v0.18 结果相同（SOC 连续变化时路径不再跳变）。
- (b) 时刻容差：18 h 起非计划离网 4 h，再并网时刻 22 + 300/3600 = 22.083333… h；另在 22.0833333 h（相差 3×10⁻⁸ h）放一个 `re_drop`。v0.17 的 M04 推迟到 23.0 h（多计 0.92 h 孤网），v0.18 为 22.0833 h，与不加该事件时相同；`re_drop` 从合并后的切点起生效。
- (c) 其余各项（扫描范围、组合上限、`prep_h` 默认、NaN、事件越出年限、退出码、短曲线、布尔枚举、气象分辨率、模板 id、`cycle_charging` 链、网购充电上限、X5）各有一条测试；这些测试在 v0.17 代码上运行时均不通过。

**例 36 同一时刻多次模式转换的事件顺序**（10.5，v0.19，`tests/test_v019_event_order.py`）🆕
数据同 `examples/day2`，无柴发，`storage_first__load_following`，SOC₀ = 0.25、SOC_bs = 0.2，黑启动 `k16_mode = off`；10 h 起非计划离网 12 h，同刻 `re_drop`（k = 0.5，2 h）。
- 引擎在 10 h 依次提交 M01 → M11 → M07。events.csv 在 600 min 的四行依次为 `RE_DROP`、`UNPLANNED_ISLANDING`（M01，G → I）、`M11`（I → D）、`BLACKSTART`（M07，D → B），转换首尾相接；v0.18 为 `EV01`、`EV02`、`TR_M07`、`TR_M11`，I → D 排在 D → B 之后。
- 把 M11 与 M07 两行对调（即 v0.18 的顺序）后 X3 判不通过（`transition chain broken`）。
- 无柴发全量批算的 144 个 v0.18 包中有 32 个按新 X3 不通过（M08 → M05 同刻被排成 M05 在前）；v0.19 重新导出后全部通过，17 960 个组合的指标逐项相同；这 32 个包的 timeseries.csv 只差一格 `event_id`：该区间起点同刻有 M08 → M05，`event_id` 取本时刻的第一个事件，现为 `TR_M08_…`（原为字母序在前的 `TR_M05_…`）。

## 13 标准依据

| 标准 | 用途 | 说明 |
|---|---|---|
| IEEE 2030.7-2017 *Standard for the Specification of Microgrid Controllers* | 模式与转换（dispatch / transition 功能）的口径 | 本稿只借用其功能划分，没有逐条映射 |
| IEEE 1547-2018 第 4.10 条 Enter service | 再并网延时 T_enter 默认取 300 s，可调 | 1547 针对单个 DER 在 PCC 的接入；微电网整体再并网还要看电网公司的接入要求。可调范围待核对原文。计划离网（电网全程可用）的合环按同期并列处理，本稿不计 T_enter——这是本稿的假设，未逐条核对 1547 原文，见第 16 节问题 2 |
| IEEE 2030.9-2019 微电网规划设计推荐实践 | 规划口径参考 | 待核对版本与条款 |

## 14 实现路线（建议）

| 里程碑 | 内容 | 验收 | 状态 |
|---|---|---|---|
| M1 | config / templates / balance（load_following）/ engine（离网事件、切分、快照）/ io / cli + 三个手算例 | `pytest` 通过；24 h 示例 ΣP 闭合 | 完成 |
| M2 | 守卫完善：计划离网 M02、柴发 SOC 启机与最小运行时间、cycle_charging、M11、储能并网回充到 SOC_isl（新增动作 `bess.charge_from_grid`）、储能降额时能量守恒 | 新增手算例 | 完成（例 4–10；新增示例 `examples/m2_planned`，Δt = 15 min） |
| M3 | 黑启动 B（固定时长 + 线性恢复）与 M07–M10 | 失电—黑启动—复网算例 | 完成（例 11–14；示例 `examples/m3_blackstart`） |
| M4 | 可行域 B（SOC 可达带反向递推） | 可行域包住 A 的全部曲线 | 完成（例 15–16；3 示例 × 6 模板全部落在 B 内） |
| M5 | scenarios / batch / sections：组合枚举、包络、断面标签；性能（8760 h × 组合） | 6 模板 × 5 气象年在可接受时间内跑完 | 完成（例 17–21；示例 `examples/m5_batch`；全量 17 661 组合 4 进程 5.6 min；v0.12 加事件窗口 SOC 后 6.4 min） |
| M6 | 前端契约（面板参数 → case.json / template.json 的 JSON Schema） | Schema 校验通过 | 完成（例 22–25；另加 batch.json 的 Schema；示例 `examples/m6_contract`） |
| M7a | 交付包 balance-output.v1：`package.py`、`checks.py`、`run --package`；一周合成数据的 year 包与 window 包（10.5） | 两个包 10 项自检全部通过；交第 2 步联调 | 完成（v0.14，例 31；样例包 `examples/m7_package/out/`）；问题 10–14、17、18 的答复可能改默认值，不改结构 |
| M7b | `batch` 按 9.3 的导出范围批量写包（`package.export_top`，问题 11 已确认）；全部场景全年 8760 h | 全部包自检通过；导出耗时与磁盘占用记录 | 完成（v0.16，例 33；全量 144 包、376 s、203.8 MiB，见下文） |

性能记录：8760 h、Δt = 1 h、单次离网事件，单次运行约 0.15 s（约 9 250 段，纯 Python；M5 去掉逐段 `asdict` 并缓存模板门槛，提速约 1.8 倍）。含一次 30 h 离网、M11 + 黑启动的 8760 h 算例同样约 0.15–0.3 s。

**M5 全量批算实测**（`examples/m5_batch/batch.json`）。条件：合成 6 年气象，6 个场景（TMY、P10/P90 风、P10/P90 光、TMY + 风光同枯 3 天）× 6 个模板；8 h 非计划离网叠加离网 2 h 后 1 台常用柴发故障 4 h；24 h 粗扫 + 1 h 细扫（前 3）。

| 项 | 数值 |
|---|---|
| 组合数（上界） | 17 661（18 144） |
| 基准整年运行 | 36 次，共 5.2 s（≈ 0.15 s/次） |
| 窗口运行 | 56 901 次（含加倍重跑），共 1 059 CPU·s（平均 19 ms/次） |
| 总耗时 | 335 s（4 进程，并行效率约 80%） |
| 对比：不拼接、每组合整年运行 | ≈ 17 661 × 0.15 s ≈ 2 650 CPU·s，4 进程约 11 min |

窗口长度因模板差异很大：storage_first / reserve_first 离网后很快充回并与基准 SOC 重合，窗口 1–2 ms；grid_first 的储能平时几乎不动作，离网放掉的电量要等到盈余超过上网限值才充回，SOC 长期不与基准重合，窗口常达上千小时（约 60 ms/次），占了大部分 CPU 时间。

**向量化的判断**：不做。SOC 递推逐段串行、L2 分支多（守卫、动态切段），NumPy 向量化只能用在组合维度，要把引擎改写成“多组合锁步”，复杂度高且分支发散后收益有限。精确窗口拼接 + 多进程已让 1.8 万组合在 6 min 内跑完；更大规模时先加进程数（线性），再考虑窗口回归的容差（见第 16 节问题 7）。

**M7b 全量导出实测**（`examples/m5_batch/batch_package.json` = `batch.json` + `package.export_top = 3`，合成 6 年气象，4 进程，同一台云端容器）：

| 项 | 数值 |
|---|---|
| 组合数（上界） | 17 868（18 144）；与上文 v0.5 记录的 17 661 不同，细化选点随各模板的最差起点变化，差异原因未逐项核对 |
| 导出包数 | 144 = 36 个（场景, 模板）×（1 个基准 + 3 个扫描最差组合） |
| 总耗时（墙钟） | 376 s（6 min 16 s），其中写包后的并行自检 15.6 s |
| 写包 CPU 时间 | 42.7 CPU·s（分在 4 个进程内，约占墙钟 11 s）；窗口运行仍占大头（1 134 CPU·s） |
| 磁盘占用 | 203.8 MiB；每个包 1.37–1.52 MiB（平均 1.42 MiB），其中 timeseries.csv 占 99% |
| 每包区间数 | 8 760–8 946 行（事件和 SOC 到限切段增加行数），合计 1 277 050 行 |
| 自检 | 144 个包 C01–C10 全部通过 |

**v0.18 复测**（同一份合成 6 年气象，v0.17 = `38de9cb` 与 v0.18 先后在同一台 4 核云端容器上跑 `batch_package.json`）：
- 17 868 个组合（上界 18 144）逐项相同：各电量指标、最低 SOC、`soc_req` / 裕度、事件状态差均 < 10⁻⁹；分布（含 168 个负裕度组合）完全相同。
- 144 个包全部 C01–C10 通过，X1–X5 全部通过；108 个包 timeseries.csv 与 events.csv 逐字节相同。其余 36 个（全部为 `storage_first__*` 的扫描最差组合）只差离网时刻那一行的 `ext__l2_codes`：v0.17 为 `M01;GEN_START_SOC`，v0.18 为 `GEN_TAKEOVER_SOC_BS;M01`。原因：`storage_first` 在 G 态把储能放到 SOC_bs，离网瞬间 SOC 已在门槛，v0.18 在 M01 同刻判 M11，柴发可立即接管 → 记“接管”而不是由启机守卫记“按 SOC 启动”；功率、电量、转换与 v0.17 相同。原因码在本时刻的转换之前列出，与 M08 → 接管的既有写法一致。
- 本批算例有柴发可接管，所以例 35a 那种“无柴发、M01 → M11 → K16 等待”的改变没有出现；无柴发配置下的影响只能按例 35a 估计。
- 耗时 547 s → 540 s，磁盘 203.8 MiB 不变（本次容器较 v0.16 实测时慢，两版之间可比，与上表 376 s 不可比）。

据此推算（未实测）：Δt = 15 min 时每包约 4 倍；若把全部 17 868 个组合都导出，约 17 868 × 1.42 MiB ≈ 25 GiB——这正是 9.3 只导出最差组合的原因。

## 15 适用范围与限制

- 只算有功，不含无功和网损；单节点。
- 1 h 步长内曲线视为常数；分钟级的桥接过程只体现为事件切分后的分段电量，不代表动态过程。
- 柴发启动延时已加入（`t_start_h`，默认 0 = 即时可用）；启动延时 > 0 时，G 态不调用柴发，I 态只能等启动完成，期间缺额走兜底（可能触发 M05）。
- 柴发按全站一个启停状态处理，台数按需变化不受最小运行时间约束（只约束“全站停机”）；离开 I 态时柴发即停，不计并网后卸载过程。
- 计划离网不建模 PCC 交换功率预调（GB/T 33589 第 10.3.2 条的 5% 要求）和调度许可。
- 黑启动只核能量与功率，不核步序、冲击电流、变压器励磁涌流和频率暂降；这些属于 Step 5–8 的暂态校核。B 内阶梯离散只保证各级电量与线性斜坡一致，级内功率与斜坡有偏差（最大 0.5/N·P_imp）。
- 前瞻准入用曲线本身作完美预测（实际工程是带误差的功率预测），设备边界（降额、新能源骤降、柴发故障）取判定时刻的值、预演期间不变；在 M11 提交时刻和其后各段起点（至少每个步长）判定，不在步长内部搜索最早可行时刻：首次判定与步长无关（v0.17），但等待期间的通过时刻仍可能随步长变化（例 34：1 h 步长 3.0 h、15 min 步长 2.5 h）。`simple` 口径只比较当前步的 P_RE 与 P_imp，不含 legacy 的“最小充电功率”项。
- 柴发部分接管时，缺额按连续量记为重要负荷缺供，相当于假设重要负荷可以按任意比例分块切除。v0.15 起按“储能是唯一构网电源、柴发跟网”解释（问题 19）：这时储能停在放电下限、以 P ≈ 0 继续构网，柴发按 PQ 方式出力；电量结果与 v0.14 相同，但储能**没有放电方向的调节裕度**，柴发跳机或负荷突增时实际会失稳（本稿只算电量，不体现；构网裕度见问题 19 (b)）。实际工程中重要负荷分路有限、切除是离散的（Step 5–8 校核）。B 期间柴发仍不参与（柴发黑启动属后续扩展）。v0.13 起柴发在线时储能放到 `blackstart.soc_min`，柴发随后全部跳闸时黑启动预留可能已用完（例 28c）；本稿不区分柴发跳闸概率，可靠性高低需在方案论证时自行判断。
- M08 后的预留门槛降为 `blackstart.soc_min` 后，同一次停电只有一次有效的黑启动机会；`hold_h` = 0 时可能在夜间过早用掉这次机会（第 4 节 m3 对比）。
- 🆕 前瞻准入的维持条件（`hold_h` = T_bs，v0.10 确认，v0.19 再次确认维持）在“小储能、无柴发”配置下偏保守：黑启动本身能成功、但恢复后撑不满 hold_h 时宁可整段停电。无柴发对比（`batch_package.json` 去掉柴发与柴发故障，6 年合成气象，v0.17 → v0.18）：只有 `storage_first` 两个模板变化（G 态把储能放到 SOC_bs，离网即在门槛，v0.18 改走 M11 → 前瞻）；两版共有的 5 220 个组合中 EENS 上升 3 046 个（中位 +0.80 MWh）、下降 1 228 个（中位 −0.83 MWh，避免了过早黑启动）、不变 946 个，均值 10.18 → 10.26 MWh，p90 12.08 → 12.73 MWh；发生黑启动的组合 5 796 → 3 498。典型：P10_solar、1032 h 离网 8 h、SOC = 0.2，储能可放 0.76 MWh，净负荷约 1.0–1.2 MW，前瞻判 `HOLD_SHORT`，EENS 10.77 → 12.125 MWh（= 1.5 MW × 8.083 h）。取舍：重要负荷不宜在恢复后很快二次失电（例如 AIDC）时维持本口径；更看重缺供电量时可设 `hold_h` = 0（只要求黑启动过程本身不缺功率、电量）。`grid_first`、`reserve_first` 不受影响。
- 可行域 B 依附于 A 的模式轨迹，不是全局可行集；用的是物理 SOC 窗口 [SOC_min, SOC_max]，不含 SOC_bs、SOC_isl 等策略门槛。
- 事件窗口所需 SOC（9.4）是松弛下的**必要条件**：柴发不计最小负载 / 最小运行时间 / 启停门槛，盈余全部可充，不计黑启动和策略门槛；A 的 margin ≥ 0 并不保证 A 不缺供（例 29i）。储能降额只减 P，不减 E 窗口（偏乐观）。窗口只覆盖离网事件本身，不含离网前的预充过程（计划离网的预充可行性仍由 M02 顺延逻辑体现）。
- M05 同刻提交后，储能功率 < 重要负荷净需求的情形在离网瞬间即进入 D，不再计“储能带一部分”的部分供电；这与“储能是唯一构网电源”的假设一致。若实际有其他构网电源（柴发在线），则按 v0.9 的部分接管处理，不触发 M05。
- TMY 用简化 FS 统计量（只看风、光日电量，无温度 / 湿度权重和持续性筛选），各月来自不同年，**月份接缝处** SOC 和负荷会有不连续；接缝附近的事件结果要谨慎解读。
- 压力窗口按同一日历位置嵌入，窗口两端同样有接缝；窗口不跨年。
- 组合分布是对“扫描起点等权”的统计，不是概率意义的 LOLE / EENS；概率指标需要时序蒙特卡洛（未实现）。
- 包络是各要素**分别**取极值，同一时刻的 P_bess 极大和 P_grid 极大可能来自不同组合，不能当作同时发生的工况；同时发生的工况看 `sections.json`。
- Schema 只表达单字段约束；跨字段规则只在 Python 端执行。前端若只用 Schema 校验，提交后仍可能被后端拒绝，应调用 `schema validate` 或同样实现 `x-cross-field` 中列出的规则。
- 校验器只支持上面列出的关键字子集，不支持远程 `$ref`、`format`、`dependentRequired` 等；Schema 新增关键字时须同步扩展校验器（例 22 会因生成结果变化而提示），并在夹具中加用例，由 Ajv 交叉核对。
- Ajv 交叉核对只覆盖夹具中的情形，不是形式化等价证明；跨字段规则（第 2 层）只在 Python 端，Ajv 不核。
- 交付包的新能源弃电按 PV / WIND 可用出力比例分摊（可改为固定次序），不是由调度逻辑决定的；`rated_MW`（新能源、负荷）暂取全组曲线最大值，`rated_MVA` 暂取 rated_MW。 全组取最大值意味着同一个场景放进不同的导出组，`rated_MW` 可能不同；改用装机值（问题 12）后这个依赖消失。
- 交付包的 `binding` 由分配结果与边界列反推，不是优化求解的对偶信息：同一区间可能有多个约束同时“到限”，也可能有到限但并不限制结果的情况（例如盈余被上网限值截断时，储能已满既记 `SOC_MAX` 也记 `PCC_EXPORT_LIMIT`）。第 2 步若用 `binding` 分层，应把它当作标签而不是因果。
- 批量导出（M7b）的事件组合包由精确窗口拼接得到，例 33 (d) 已核对与整年重算逐行一致；单独的导出规格（`package` 命令，M7a）仍整段重算。
- 构网功率裕度只扣功率、不另留能量，也不随柴发在线台数变化（固定值）；储能停在放电下限时裕度没有能量支撑。柴发跟网的设定点按小时（或段）平均功率给出，不含调速、AGC 与负荷波动；柴发启停与最小运行时间仍按全站一个状态处理（未改）。
- 交付包只导出 9.3 所列组合；其余扫描组合只有指标，没有逐区间数据。
- 本稿只做思路与接口约定，所有数值都是合成数据，不能用于工程结论。

## 16 待确认问题

1. **柴发投运后的出力次序**：已确认（v0.7）。柴发 ON 后先按策略定 P_gen⁰，储能吸收残差；柴发未投运时按模板链“储能先放、柴发补缺”。
2. **计划离网的默认口径**：已确认（v0.12），`grid_available_during` 改为必填、无默认值（第 8 节、例 30）。
3. **黑启动预留在 G 态是否生效**：已确认维持现状（v0.12）：`blackstart.enabled` 时 G 态放电也守 SOC_bs（沿用 legacy V1.5），不拆开关。
4. **M05 的提交时刻**：已确认（v0.12），同刻提交（第 4 节；例 9b、13、14、15）。柴发启动中（启动延时 > 0）出现缺供时，M05 不推迟、该次启动随之取消：已确认维持（v0.13；即储能是唯一构网电源，柴发不能对失电母线自行建压）。
5. **K16 口径与黑启动后的下限**：已确认（v0.7 前瞻判断；v0.9 M08 后下限降为 `blackstart.soc_min`）。柴发容量不足时继续运行、记缺供，也已确认（v0.9）。
6. **B 是否需要“全局可行集”版本**：已确认（v0.12），先做轻量版：事件窗口所需 SOC（9.4、例 29）。完整版（模式轨迹作决策变量的 LP / MILP）留到后续。
7. **窗口回归判据**：已确认维持精确拼接（v0.12），不提供容差选项。
8. **前端契约的严格程度**：已确认保持严格（v0.8），防护见 10.4。
9. **`hold_h` 的默认值**：已确认（v0.10），默认与 T_bs 绑定（1 h）。
10. **压力场景的 `probability`**：默认取 batch.json 中用户填写的权重，未填时为 null（典型年固定 1.0）。是否要按 Pxx 口径自动给权重（例如 P10 / P90 年各 0.1）？
11. **交付包的导出范围**：已确认（v0.15），按 9.3 的默认范围，`package.export_top` 默认 3。原文：默认按 9.3 导出“基准 + 确定性最恶劣 + 扫描前 3”，事件组合作为以基准为 base 的 window 包。全部组合都导出不可行（约 1.5 亿行），请确认这个范围，或给出第 2 步需要的组合。
12. **新能源和负荷的 `rated_MW`**：默认取**全组**曲线最大值（v0.14 起已可在导出规格 `rated_mw` 中按类型覆盖）。如果有装机容量（PV 的 MWp、风机台数 × 单机容量），应改为装机值，否则自检第 4 项的上限偏紧。
13. **states.json 第 2 层的划分**：默认“第 1 层 + 生效设备事件”，state 填最细一层。第 2 步按 state 分层时，第 2 层的区间可能很少，是否需要合并？
14. **新能源弃电的分摊**：默认按 PV / WIND 可用出力比例分摊。v0.14 起导出规格 `curtail_split` 可设固定次序（如 `["PV", "WIND"]` = 先弃光后弃风），只影响交付包的分电源列。若次序应由调度模板决定（并影响储能 / 电网分配），仍需在模板里加一项。
15. **柴发在线、部分接管时，储能是否还守 SOC_bs**：已确认（v0.13），柴发在线时降到 `blackstart.soc_min`（第 4 节、例 28、9.4）。
16. **M11 之后 M07 的首次判定时刻依赖步长**：已确认（v0.17），M11 之后在同一时刻判一次 M07（与 M05 → M07 一致），之后在 D 态内按段起点继续判（第 4 节、例 26、34）。实现确认的默认 / 推翻的默认：推翻 v0.16 默认（“到下一个段起点才判”）；确认“每个时刻至多一条主转换”的规则只需增加“M11 → M07 / M06”这一类接续例外；默认口径下现有示例与 CI 批算结果不变，只有 `k16_mode = off` 及 `hold_h` = 0 的夜间启动情形改变。原文：M11 提交后，M07 要到下一个段起点才判定（每个时刻至多一条主转换）。`k16_mode = off` 时，例 11 的数据下 1 h 步长 M07 在 2.0 h、15 min 步长在 1.5 h，与 v0.10 的 M05 是同一类问题（EENS 本例相同，但 B 起点和后续轨迹不同）。默认 `lookahead` 也只在段起点判定。
17. **D 态与 B 态并入前的投运标志**：已确认（v0.15），维持 v0.14 口径。原文：v0.14 实现为 D 态所有电源 `on = 0`、B 态 T_enter 前新能源 `on = 0`（10.5 实现规则第 1 条）。另一种口径是“未处于脱网事件即为 1”（v0.11 写法），D 态新能源和 PCS 记在线、出力为 0。前者更贴近物理状态（防孤岛保护动作后逆变器停机），也让第 2 步的“投运标志”分层与 D 态不交叉；后者与设备可用性口径一致。需要你确认。
18. **扩展字段是否保留**：已确认（v0.15），保留。原文：交付包里有需求之外的 `ext__` 列和 `manifest.ext` 对象（10.5 实现规则第 7 条），用于复算和排错。如果第 2 步按列名白名单严格读取，或要求列集合完全等于需求，需要提供“纯净模式”只输出需求列。需要你（或第 2 步的负责人）确认。
19. **离网时柴发跟网运行、给储能充电**：已确认（v0.16）。(a) 柴发给储能充电只用 `cycle_charging` 策略（`gen.policy_I` 或模板），`load_following` 不改；(b) 新增 `bess.gf_headroom_mw`，默认 0（5.3、例 32）；(c) 没有在役储能时柴发可单独接岛，现有 M01 判定保留，交付包参考源取 DG。原文：原则已确认（v0.15）——I 态储能是唯一构网电源（grid-forming），柴发只按 PQ 方式跟网运行（grid-following），可以给储能充电。与现有引擎的对照与待确认的细节：

| 情形 | v0.14 引擎 | 按新原则 | 结果是否变化 |
|---|---|---|---|
| 柴发给储能充电 | `cycle_charging` 已实现：柴发出力 = 净负荷 + 充到 `gen.soc_set` 的功率；`load_following` 只跟净负荷，仅最小负载余量会充进储能 | 允许；(a) 是否把“SOC 低时带充电”扩展到 `load_following` 待确认 | 扩展则 `load_following` 算例的结果会变 |
| 储能到放电下限、柴发在线（`GEN_TAKEOVER_SOC_BS`、`GEN_PARTIAL_SUPPLY`） | 文字上记为“柴发接管”，第 15 节假设柴发独立构网 | 储能以 P ≈ 0 继续构网，柴发跟网出力；原因码保留，含义改为“柴发承担有功” | 电量不变；交付包参考源已改为 ESS |
| 构网裕度 | 无 | (b) 储能构网时是否保留双向功率裕度（例如不小于最大单台柴发额定值，覆盖 N-1 柴发跳机），放电下限之上另留能量 | 加参数且默认 0 时不变 |
| 无储能或储能不可用时离网 | M01 判定为“储能可放 **或** 柴发可用”，柴发可单独接岛 | (c) 没有在役的构网储能时只能 M03（柴发不能单独成岛） | 现有算例都有储能，不变；无储能配置会变 |
| B 态 | 只由储能建压，柴发 M08 后参与 | 一致 | 不变 |
