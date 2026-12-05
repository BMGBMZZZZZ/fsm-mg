# Step 1 双层状态机 · 8760h 电力电量平衡 — 设计中间稿

> 版本 v0.4（2026-12-05）。标注只针对本版：🆕 = 本版新增，✏️ = 本版修改；未标注的内容与 v0.3 相同。
> 思路来源：白板《Step 1 双层状态机 · 8760h 电力电量平衡 思路框架》（定稿）。
> 示例数据全部为合成数据，只用于打通流程，不能用于工程结论。

### 修订记录 ✏️

| 版本 | 里程碑 | 主要内容 |
|---|---|---|
| v0.1 | M1 | 骨架：config / templates / balance（load_following）/ engine（非计划离网、切分、快照）/ io / cli；例 1–3 |
| v0.2 | M2 | 计划离网 M02（预充窗口、SOC 不足顺延）、柴发守卫（按 SOC 启停、最小运行时间、启动延时）、cycle_charging、M11、动作 `bess.charge_from_grid`、储能降额能量守恒、SOC 到限 / 门槛穿越的按实际时刻切段；例 4–10 |
| v0.3 | M3 | 黑启动 B：M07–M10、固定时长 + 线性恢复（分级中点阶梯离散）、新能源经 T_enter 后并入、重试、M11 之后的简化 K16 窗口；例 11–14 |
| 🆕 v0.4 | M4 | 可行域 B：沿 A 的模式轨迹做 SOC 可达带前向 / 反向递推（按总储能电量，降额连续）、物理强制义务（I 态保重要负荷、B 态保已恢复负荷）、`feasibility.csv`；A 落在 B 内的核对；例 15–16 |

## 0 结论

1. 用**纯 Python** 重写一个最小的双层状态机，作为 fsm-mg 的新 `main`。现有 Node.js + SCXML 实现（TR4 V1.8）冻结在分支 `legacy/node-v1.8`，仅作对拍参考。
2. **L1 平衡层**按时序逐步做有功平衡，分配顺序由可配置的**分配模板（Dispatch template）**决定。**L2 事件层**沿用仓库原有的 G/I/D/B 主状态和 M01–M11 规则编号，只负责改写 L1 的边界条件。
3. 不考虑电价等经济因素。目标是用“组合枚举（A）为主、逐时可行域（B）为校核边界”的方法，求出各要素**所有可能的有功功率曲线**及其包络。
4. 任何时刻都**不停算**：缺额时整块切除非重要负荷，仍不足则记为重要负荷缺供；盈余时弃电。所有处理都记原因码。
5. 全面采用**聚合等效**简化：储能聚合为单台，PV 和 WT 各用一条聚合曲线，柴发为 N 台同型机组，负荷分两级，电网只用一组等效上/下网限值。
6. 时间轴按**实际时刻**切段：除事件起止外，SOC 到达上 / 下限、SOC 穿越守卫门槛、柴发启动完成、最小运行时间到期、再并网延时到期、非重要负荷最短停电时间到期，都会插入切分点并记录快照。1 h 步长下的储能能量截断因此不再按“全小时平均功率”摊薄，而是“按功率上限运行到限值，然后转入下一段”。

## 1 问题定义

| 项 | 内容 |
|---|---|
| 目标 | 给定源网荷储容量和源荷曲线，求各要素逐时有功功率 P(t)，以及跨组合的结果集和包络 |
| 输入 | 新能源出力曲线（PV、WT）、负荷曲线（重要 / 非重要）、设备容量与参数、场景选择、事件方案、分配模板 |
| 输出 | 各要素 P(t)、SOC(t)、模式轨迹、事件快照、电量账本、包络、断面标签（交给 Step 2） |
| 不做 | 电价与经济调度、网损与无功、潮流和短路（属 Step 2–8）、调度许可与同期证据、黑启动步序校核 |
| 空间 | 单节点（铜板）平衡；分区约束留到 Step 3/4 |
| 标准口径 | IEEE（见第 13 节） |

## 2 假设与简化（聚合等效）

| 要素 | 本阶段简化 | 留到后续 |
|---|---|---|
| 储能 | 多套聚合为单台等效（P、E、η、SOC 窗口）。部分退出时，退出部分的存储电量冻结、恢复时并回（能量守恒，见 5.3） | 多套之间按 SOC 均衡分摊 |
| 新能源 | PV、WT 各一条聚合曲线 | 分阵列 / 分机组 |
| 柴发 | N 台同型，按台离散开停；常用 N_duty + 备用 N_standby；全站一个最小运行时间。全站一个启停状态（OFF / STARTING / ON）和一个启动延时 | 机组差异、燃料库存 |
| 负荷 | 重要 / 非重要两条曲线，非重要负荷整块切除 | 多级、分馈线 |
| 电网 | 一组等效上网 / 下网限值 | 多回进线分配 |
| 事件 | 允许叠加，但只组合合理情形：模式事件（离网）× 至多 1 个设备事件；不考虑 N-2 和共因故障。叠加上限 `max_device_events` 可配置（默认 1） | N-2、共因 |
| 黑启动 B | 固定时长 T_bs；重要负荷按线性斜坡恢复，离散为 N 级阶梯，每级取斜坡在该级的平均值（各级电量与线性斜坡相等）；只由构网储能建压，新能源在建压后 T_enter 并入，柴发在 M08 之后才参与；非重要负荷在 B 期间不恢复 | 逐步序校核、柴发黑启动 |
| 可行域校核 | 储能 SOC 可达带 + 电网 / 柴发容量上下限 | 完整 LP |

**符号约定**：功率单位 MW，能量单位 MWh，时间单位 h。储能放电为正、充电为负；电网下网为正、上网为负；柴发、负荷、弃电、切负荷均取正值。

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
| M05 | I → D | 切完非重要负荷后，重要负荷仍有缺供（在该段末尾执行） | 参考源丧失的证据链 |
| M06 | D → G | 电网恢复时刻与失电时刻取较晚者，再满足 T_enter。优先于 M07 | 检无压许可 |
| M07 | D → B | 黑启动启用；电网仍未恢复（t < 事件结束时刻；电网已恢复、正在等 T_enter 时让位于 M06）；SOC > `blackstart.soc_min`（默认取 SOC_min）；本次停电尝试次数 < `max_attempts`；距上次 M09 ≥ `retry_interval_h`；若失电由 M11 受控停机造成，还须满足简化 K16：P_RE ≥ P_imp | K11、完整 K16（必保负荷 + 最小充电功率）、步序准备 |
| M08 | B → I | 黑启动固定时长 T_bs 结束。之后非重要负荷按 5.5 的恢复守卫投入，柴发按 5.4 守卫启动 | 逐步校核 |
| M09 | B → D | 储能（含已并入的新能源）供不上当级已恢复负荷，功率或能量任一不足；**同刻提交**，该段按 D 计 | 超时、校核失败 |
| M10 | B → G | 黑启动期间到达再并网时刻（电网恢复 + T_enter）；可关闭，关闭时先走完 B（M08），再在同一时刻 M04 | 中止许可 |
| M11 | I → D | 黑启动已启用，SOC 降到 SOC_bs，且柴发不能接管（未投运且启动延时 > 0，或可用台数 × P_unit < 重要负荷净需求）。能接管时由柴发接管（`GEN_TAKEOVER_SOC_BS`），储能保持在 SOC_bs | 储备放宽判据、接管裕度 reserveRatio |

**同一时刻的判定顺序**：B 态出口 M10 > M09 > M08（与 legacy 一致；M09 在分配后同刻提交）；随后判返回电网 M04 / M06（可紧接 M08，例 12b）；D 态内 M06 优先于 M07；I 态内依次判 M05（上一段末尾提交）、M04、M11。除“M08 → M04”“M05 → M07”这类前一条已在本时刻完成的接续外，每个时刻至多提交一条主模式转换。

黑启动等待原因以 `BLACKSTART_WAITING:<原因>` 记录（只在原因变化时记）：`GRID_RESTORE_PRIORITY`、`RETRY_INTERVAL_PENDING`、`RETRY_LIMIT_REACHED`、`BLACKSTART_RESERVE_INSUFFICIENT`、`K16_WINDOW_PENDING`，命名沿用 legacy。

规则被设计成可裁剪：可以在 case 配置 `disabled_rules` 中关闭某条规则。关闭后的行为：
- 关闭 M11：SOC 到 SOC_bs 后储能仍守住预留（`BLACKSTART_RESERVE_HELD`），缺额走兜底，重要负荷缺供即由 M05 进入 D。
- 关闭 M02：计划离网取消并记 `PLAN_ISLAND_RULE_DISABLED`。
- 关闭 M01 / M03：保持原模式并记 `M01_DISABLED` / `M03_DISABLED`（仅用于敏感性分析）。
- 关闭 M07：D 态保持到电网恢复（`blackstart.enabled` 仍会保留 SOC_bs 并启用 M11）。关闭 M10：B 走完再并网。关闭 M08：B 一直保持到 M10 或 M09（仅用于敏感性分析）。

## 5 L1 平衡层

### 5.1 步长与事件切分
- 默认 Δt = 1 h，可选 15 min。曲线在一个步长内视为常数。
- 事件不受步长约束：把事件开始、结束、再并网延时到期等时刻插入时间轴，将当前步切成若干段，逐段积分电量。
- **动态切分点**（L2 在运行中生成）：柴发启动完成 t_on + t_start、最小运行时间到期 t_on + T_run,min、非重要负荷最短停电时间到期、再并网时刻、计划离网预充窗口起点 t_h − prep_h；B 态各级边界 t_B + k·T_bs/N、新能源并入 t_B + T_enter、黑启动重试时刻 t_M09 + retry_interval。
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
| SOC_bs 接管 | 见 M11 | ON | `GEN_TAKEOVER_SOC_BS` |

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
| L1 | `GEN_POLICY_LOAD_FOLLOWING` / `GEN_POLICY_CYCLE_CHARGING` | 本段柴发按策略定出力 |
| L1 | `GEN_BELOW_MIN`、`GEN_MIN_LOAD_FORCED` | 低于最小负载（回退或无人吸收所致） |
| L1 | `BESS_CHARGE_FROM_GRID`、`BLACKSTART_RESERVE_HELD`、`NO_SOURCE_D` | 回充、守预留、无电源 |
| L1 | `BS_RESTORING`、`BS_SUPPLY_INSUFFICIENT` | B 态恢复中；供不上当级负荷（触发 M09） |
| L2 `l2_codes` | `M01`…`M11`、`M05@segment_end` | 本时刻提交的模式转换 |
| L2 | `PLAN_ISLAND_SOC_INSUFFICIENT`、`PLAN_ISLAND_SOC_INSUFFICIENT_FORCED`、`PLAN_ISLAND_CANCELLED`、`PLAN_ISLAND_RULE_DISABLED` | 计划离网顺延 / 强制 / 取消 |
| L2 | `GEN_START_SOC`、`GEN_START_DEFICIT`、`GEN_READY`、`GEN_STOP_SOC`、`GEN_STOP_MODE`、`GEN_TAKEOVER_SOC_BS` | 柴发守卫 |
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

## 8 事件库与注入

| 事件 `kind` | L2 表达 | 改写 L1 的边界 | 参数 |
|---|---|---|---|
| 非计划离网 `unplanned_islanding` | M01 / M03 | P_grid = 0 | `t_h`、`dur_h`（λ 用于 M5 生成器） |
| 计划离网 `planned_islanding` | M02（需先预充至 SOC_isl） | 预充窗口内换用 6.1 叠加模板；离网期间 P_grid = 0 | `t_h`、`dur_h`、`prep_h`（默认 4 h）、`grid_available_during`（默认 true） |
| 进线 / 主变 N-1 `grid_derate` | 模式不变，降额 | P_imp_max、P_exp_max → 剩余容量 | `import_max_mw`、`export_max_mw`（Step 3/4 回写） |
| 储能部分退出 `bess_derate` | 聚合储能降额 | P、E 按比例同比扣减，退出部分电量冻结（5.3） | `fraction` ∈ (0, 1)、`dur_h` |
| 常用柴发故障 `gen_unit_failure` | 可用台数 −1，备用补位 | 可调出力不变或减少 | `units`、`dur_h` |
| 新能源脱网 / 骤降 `re_drop` | 出力系数 k | P_RE × k | `k`、`dur_h` |
| 恢复并网 | M04 / M06 | 恢复电网边界 | T_enter（再并网延时） |

**`grid_available_during` 的两种口径**：

| 取值 | 物理含义 | 到时 SOC 不足 | 返回 |
|---|---|---|---|
| `true`（默认） | 电网全程可用，主动离网（试验、上级检修配合等） | 顺延，回充到 SOC_isl 再离网；窗口结束仍不足则取消 | t_end 直接合环（M04）；中途失电则失电后 T_enter 复电（M06） |
| `false` | 上级计划停电，t_h 时电网必然失去 | 强制离网，按 M01 / M03 判定并记 `PLAN_ISLAND_SOC_INSUFFICIENT_FORCED` | 同非计划离网：t_end + T_enter |

**叠加规则**：模式事件（离网）× 至多 `max_device_events` 个同时生效的设备事件（默认 1）。模式事件之间不得重叠；模式事件不得落在计划离网的预充窗口内；同时生效的储能降额比例之和须 < 1。设备事件只在离网窗口内扫描（M5 生成器）。

**注入方法**：

| 方法 | 做法 | 适合 |
|---|---|---|
| 确定性最恶劣 | 插在晚峰 + SOC 最低时刻 | 方案论证，可解释 |
| 全时刻扫描 | 每个起点各插一次，取包络 | 找最差窗口、产出断面 |
| 时序蒙特卡洛 | 按 λ、MTTR 抽样，多年重复 | 可靠性指标 LOLE、EENS（可选模块） |

## 9 组合枚举（A）与可行域校核（B） ✏️

- **A**：组合 = 气象年 × 压力窗口 × 事件方案 × 分配模板。每个组合输出一套确定的 P(t)。汇总后得到逐要素 P_max(t) / P_min(t) 包络，以及 EENS、弃电量的分布。设置“组合上限”参数；扫描采用先粗后细的策略。
- **B**：对储能、电网交换功率、柴发三个要素，逐段计算可行域 [P_min, P_max]：
  - 储能：先由反向递推得到每个时刻的 SOC 可达带，再换算成功率上下限，保证“此刻这样放电，后续仍可行”。✏️ 已实现，算法见 9.1。
  - 电网：G 态为 [−P_exp_max, P_imp_max]，✏️ 再与功率平衡可达范围取交：下网 ≤ P_imp + P_non + P_bess,av，上网 ≤ P_RE + P_bess,av + 柴发容量；其他模式为 0。
  - 柴发：[0, 未故障台数 × P_unit]（I 态，以及 `allow_in_G` 时的 G 态）；其他为 0。✏️ 用物理容量，不看启停状态。
- A 的每条曲线都必须落在 B 之内，越界的记 `FEASIBILITY_VIOLATION:<要素>`。

### 9.1 可行域 B 的构造 🆕

**口径**：B 是 A 的**松弛**——沿 A 的段网格、模式轨迹和设备可用边界（`timeseries.csv` 的 `b_*` 列）构造，但不考虑开停机、最小负载、启动延时、模板次序和策略性 SOC 门槛（SOC_bs、SOC_isl），只保留物理约束和下列**强制义务**：

| 模式 | 储能功率框 [p_min, p_max]（未计 SOC 耦合） | 强制义务的含义 |
|---|---|---|
| G | [max(−P_av, −(P_RE + P_imp,max + 柴发容量)), min(P_av, P_imp + P_non + P_exp,max)] | 无（电网兜底；G 态缺供属限值造成的切负荷，不失稳） |
| I | [max(−P_av, P_imp − P_RE − 柴发容量), min(P_av, P_imp + P_non)] | 重要负荷必须保住，否则孤网失稳（M05） |
| B | [max(−P_av, λ·P_imp − P_RE,av), min(P_av, λ·P_imp)] | 当级已恢复负荷必须保住，否则 M09 |
| D | [0, 0] | — |

**SOC 可达带**（用全站储能电量 E_tot，MWh；降额时冻结电量池计入 E_tot，使跨降额边界连续）：
- 硬窗口：E_tot ∈ [E_frz + SOC_min·E_av, E_frz + SOC_max·E_av]。
- 记 ΔE(P) = −P·Δt/η_dis（P ≥ 0）或 −P·η_ch·Δt（P < 0），单调递减。
- 前向（从 E₀ 出发能到哪里）：F_hi(k+1) = min(硬上限, F_hi(k) + ΔE(p_min))，F_lo(k+1) = max(硬下限, F_lo(k) + ΔE(p_max))。
- 反向（从哪里出发还能满足之后所有强制义务）：Bk_lo(k) = max(硬下限, Bk_lo(k+1) − ΔE(p_min))，Bk_hi(k) = min(硬上限, Bk_hi(k+1) − ΔE(p_max))；末端取硬窗口，可选末端约束 E_end ≥ E_end,min（如年初年末 SOC 一致）。
- 可达带 = 前向 ∩ 反向；为空则记 `band_empty`（该模式轨迹本身不可行）。
- 换算功率：P_max(k) = min(p_max, ΔE⁻¹(L(k+1) − U(k)))，P_min(k) = max(p_min, ΔE⁻¹(U(k+1) − L(k)))，其中 [L, U] 为可达带。

**解读**：在 I 态的反向递推中，“未来孤网必须放出的电量”被折回到离网前，形成 G 态的 SOC 下限和放电功率上限。例 15 中，储能优先模板在离网前 1 h 放 1.0 MW，而 B 给出的放电上限只有 0.72 MW——这就是“此刻这样放电，后续不可行”的定量表达。

**适用范围**：B 依附于一条 A 的模式轨迹（A 若因失稳进入 D，B 就不再要求 D 之后的义务）；冻结电量池取 A 的实际值。所以 B 用于**校核 A 的物理一致性**和**量化调度裕度**，不是独立于调度的全局可行集（后者要在事件方案固定、模式轨迹作为决策变量时求解，属于完整 LP / MILP，留到后续）。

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
| `blackstart.stages, max_attempts, retry_interval_h, k16_after_m11` | 级、次、h | 默认 4 / 1 / 1/6 h（10 min，legacy 典型值）/ true |
| `template` | — | 预设 id 或内联模板 |
| `events[]` | — | `{kind, t_h, dur_h, ...}`，见第 8 节；键名以 `_` 开头的视为注释 |
| `disabled_rules` | — | 关闭的规则编号，如 `["M11"]` |
| `max_device_events` | 个 | 同时生效的设备事件上限，默认 1 |

### 10.2 输出

| 文件 | 内容 |
|---|---|
| `timeseries.csv` ✏️ | 每段一行（🆕 增加 L2 写给 L1 的边界列 `b_bess_p_max, b_bess_e_mwh, b_grid_import_max, b_grid_export_max, b_gen_cap_mw, b_bs_lambda, b_re_available`，供 B 使用）：`t_h, dt_h, mode, p_pv, p_wt, p_load_imp, p_load_non, p_bess, p_grid, p_gen, n_gen_on, p_curt, p_shed_non, p_unserved_imp, p_overshed, soc_end, bess_energy_limited,` `soc_total_end, e_stored_mwh, gen_state, flags, l2_codes, balance_err` |
| `snapshots.json` | 事件时刻和 L2 动作时刻的状态快照（含 `codes`、`gen_state`、`soc_total`、`template`） |
| `summary.json` | 电量账本（各要素 MWh）、EENS、弃电量、孤网 / 失电时长、柴发运行时长、储能能量账残差、模式转换记录、ΣP 闭合误差 |
| 🆕 `feasibility.csv` | 每段一行：`t_h, dt_h, mode, soc_total_lo, soc_total_hi, band_empty, p_bess_min, p_bess_max, p_grid_min, p_grid_max, p_gen_min, p_gen_max, violations`；`summary.json` 增加 `feasibility`（越界次数、按要素计数、空带段数） |
| `envelope.csv` | （批量运行，M5）逐时、逐要素的 P_min / P_max |
| `sections.json` | （M5）断面标签（峰荷、光大荷小、SOC 边界、孤网、N-1），交给 Step 2 |

## 11 模块划分与仓库策略

```
fsm_mg/
  config.py       # case 数据类、加载与校验
  templates.py    # 分配模板：预设、编译、校验、预留叠加（with_reserve）
  modes.py        # G/I/D/B 与 M01–M11 转换表、ModeMachine
  balance.py      # L1 单段分配（allocate_segment）
  engine.py       # 时序主循环、事件切分、动态切分、守卫、快照
  events.py       # 事件数据类、叠加规则、生成器（确定性/扫描/MC）
  feasibility.py  # 可行域 B：功率框、SOC 可达带前向 / 反向递推、越界核对
  scenarios.py    # 气象年选择与压力窗口（M5）
  batch.py        # 组合枚举与包络（M5）
  sections.py     # 断面标签（M5）
  io.py           # 读 profiles、写输出
  cli.py          # python -m fsm_mg run case.json --out dir
```

| 仓库 | 处理 |
|---|---|
| fsm-mg | Node 实现冻结在分支 `legacy/node-v1.8`（树与 `ec11035` 一致）；Python 实现在 `claude/step1-python-main`，评审后合入 `main` |
| workflow | `pipeline.json` 固定引用 `ec11035`，该提交仍可从 `legacy/node-v1.8` 访问，引用不会失效；补充说明，并提醒手动覆盖时不要填 `main` |
| el-banlance-mg | CI 同样固定在 `ec11035`；本地端到端测试需要的同级 fsm-mg 检出须切到 `legacy/node-v1.8`；README 已补充说明 |

## 12 验算案例

例 1–3 由 `tests/test_handcheck.py`、例 4–10 由 `tests/test_m2.py`、例 11–14 由 `tests/test_m3.py`、🆕 例 15–16 由 `tests/test_m4.py` 逐项核对；`tests/test_examples.py` 核对 `examples/` 下每个算例 ΣP 闭合误差 < 10⁻⁶ MW、储能能量账残差 < 10⁻⁶ MWh、✏️ 且 A 全部落在 B 内。🆕 `tests/test_m4.py` 另对 3 个示例 × 6 个预设模板逐一核对：凡 A 本身没有违反强制义务（I 态无重要负荷缺供、B 态无供不上），A 必须全部落在 B 内；有违反的必须被 B 检出。除特别说明，Δt = 1 h，η_ch = η_dis = 0.95，E = 4 MWh，SOC_min = 0.1，SOC_max = 0.95，SOC_isl = 0.5。取值均为合成，只为让每一步可手算。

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
- (b) 关闭 M11（同时关闭 M07，使 D 一直保持，单独检查 M05 路径）：0.19 h 记 `BLACKSTART_RESERVE_HELD`，储能守住 0.15，[0.19, 1) 重要负荷缺供 → 段末 1.0 h M05 → D；EENS 相同。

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
- 1.38–3 h：P_RE = 0 < P_imp → `BLACKSTART_WAITING:K16_WINDOW_PENDING`。3 h：P_RE = 1.5 ≥ 1.0 → M07。
- 第 1 级 [3, 3.08333)：λ = 0.125，新能源未并入，储能放 0.125 → SOC = 0.15 − 0.125 × 0.08333 / 3.8 = 0.147259。
- [3.08333, 3.25)：新能源并入，净需求 0.125 − 1.5 = −1.375 → 充电 1.375；之后三级分别充 1.125、0.875、0.625 MW。SOC(4) = 0.147259 + 0.2375 × (1.375 × 0.16667 + 0.25 × 2.625) = 0.357545。
- B 期间重要负荷缺供 = 0.25 × (0.875 + 0.625 + 0.375 + 0.125) = 0.5 MWh（= 线性斜坡的一半）；非重要负荷切除 0.5 MWh。
- 4 h M08 → I；5 h 电网恢复，5.08333 h M04。EENS = 1.0 × (3 − 1.38) + 0.5 = 2.12 MWh。

**例 12 黑启动期间电网恢复（M10）**
同例 11，但离网 2.5 h（电网 3.5 h 恢复）→ 再并网时刻 3.58333 h 落在 B 内 → M10。
- (b) 关闭 M10：B 走完，4 h M08，同一时刻 M04（再并网时刻已过）。

**例 13 能量不足（M09），不再重试**
关闭 M11，全程无光伏。
- [1, 1.38) 储能放到 SOC_bs；[1.38, 2) 守预留，重要负荷缺供 → 2 h M05 → D；失电非 M11 所致，不查 K16，2 h 同刻 M07。
- B 内储能可用电量 = (0.15 − 0.1) × 4 × 0.95 = 0.19 MWh。第 1、2 级用去 0.125 × 0.25 + 0.375 × 0.25 = 0.125 MWh；第 3 级 0.625 MW 还能放 0.065 / 0.625 = 0.104 h → 2.604 h 到 SOC_min → 同刻 M09。
- 尝试次数已满（默认 1）→ `BLACKSTART_WAITING:RETRY_LIMIT_REACHED`；5.08333 h M06。
- EENS = 重要负荷总电量 1.0 × (5.08333 − 1.38) − B 内实供 0.19 = 3.51333 MWh。

**例 14 功率不足 → M09 → 10 min 后重试**
同例 13，但 P_bess = 0.5 MW、`max_attempts = 2`。
- [1, 2)：储能只有 0.5 MW，切非重要负荷后仍缺 0.5 → 2 h M05；SOC(2) = 0.3 − 0.5 / 3.8 = 0.168421；2 h M07。
- 第 3 级需 0.625 MW > 0.5 MW → 2.5 h M09（同刻）。SOC = 0.168421 − (0.125 + 0.375) × 0.25 / 3.8 = 0.135526。
- 2.5 + 1/6 = 2.66667 h 重试 M07；同样在第 3 级 3.16667 h M09；次数用尽。SOC 末值 = 0.135526 − 0.5 × 0.25 / 3.8 = 0.102632。

**例 15–16 公共数据** 🆕：4 h，E = 4 MWh，P_bess = 1 MW，SOC₀ = 0.5（E₀ = 2 MWh），硬窗口 [0.4, 3.8] MWh，η = 0.95；下网限值 3 MW、不上网；无柴发、无新能源；t = 1 h 起非计划离网 2 h。

**例 15 储能优先：离网前放空，A 越出 B** 🆕
P_imp = 0.8，P_non = 0.2。
- A：[0, 1) 储能放 1.0 MW → E(1) = 2 − 1/0.95 = 0.947368；离网后放 1.0 MW 至 1.52 h 到 SOC_min；[1.52, 2) 重要负荷缺供 → 2 h M05；之后 D，3.08333 h M06。
- B 沿该轨迹：I 段 [1, 2) 强制放电 ≥ 0.8 MW，折回 E(1) ≥ 0.4 + 0.8/0.95 = 1.242105 MWh（SOC_total ≥ 0.310526）。
- [0, 1) 的放电上限 = (2 − 1.242105) × 0.95 = 0.72 MW；A 放了 1.0 MW → `FEASIBILITY_VIOLATION:p_bess`（0 h）、`soc_total`（1 h）、`p_bess`（1.52 h，储能已到下限而义务仍为 0.8 MW）。

**例 16 孤网备用优先：A 落在 B 内，B 给出裕度** 🆕
P_imp = 0.5，P_non = 0.2，模板 `reserve_first`（G 态不放到 SOC_isl = 0.5 以下）。
- A：[0, 1) 储能不动作；离网 [1, 3.08333) 储能放 0.7 MW，M04 复网；无越界。
- B：I 段强制 ≥ 0.5 MW × 2.08333 h → E(1) ≥ 0.4 + 1.041667/0.95 = 1.496491 MWh（SOC_total ≥ 0.374123）；[0, 1) 放电上限 (2 − 1.496491) × 0.95 = 0.478333 MW，充电下限 −1.0 MW（可从电网充）。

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
| M4 | 可行域 B（SOC 可达带反向递推） | 可行域包住 A 的全部曲线 | 🆕 完成（例 15–16；3 示例 × 6 模板全部落在 B 内） |
| M5 | scenarios / batch / sections：组合枚举、包络、断面标签；性能（8760 h × 组合） | 6 模板 × 5 气象年在可接受时间内跑完 | |
| M6 | 前端契约（面板参数 → case.json / template.json 的 JSON Schema） | Schema 校验通过 | |

性能记录：8760 h、Δt = 1 h、单次离网事件，单次运行约 0.3 s（约 9 250 段，纯 Python）。含一次 30 h 离网、M11 + 黑启动的 8760 h 算例同样约 0.3 s。

## 15 适用范围与限制

- 只算有功，不含无功和网损；单节点。
- 1 h 步长内曲线视为常数；分钟级的桥接过程只体现为事件切分后的分段电量，不代表动态过程。
- 柴发启动延时已加入（`t_start_h`，默认 0 = 即时可用）；启动延时 > 0 时，G 态不调用柴发，I 态只能等启动完成，期间缺额走兜底（可能触发 M05）。
- 柴发按全站一个启停状态处理，台数按需变化不受最小运行时间约束（只约束“全站停机”）；离开 I 态时柴发即停，不计并网后卸载过程。
- 计划离网不建模 PCC 交换功率预调（GB/T 33589 第 10.3.2 条的 5% 要求）和调度许可。
- 黑启动只核能量与功率，不核步序、冲击电流、变压器励磁涌流和频率暂降；这些属于 Step 5–8 的暂态校核。B 内阶梯离散只保证各级电量与线性斜坡一致，级内功率与斜坡有偏差（最大 0.5/N·P_imp）。
- 简化 K16 只比较当前步的 P_RE 与 P_imp，不含 legacy 的“最小充电功率”项，也不前瞻新能源能否维持到 T_bs 结束。
- 🆕 可行域 B 依附于 A 的模式轨迹，不是全局可行集；用的是物理 SOC 窗口 [SOC_min, SOC_max]，不含 SOC_bs、SOC_isl 等策略门槛。
- 本稿只做思路与接口约定，所有数值都是合成数据，不能用于工程结论。

## 16 待确认问题 ✏️

1. **柴发投运后的出力次序**：本版约定柴发 ON 后，先按策略定 P_gen⁰，储能吸收残差（5.2 第 2 步）；柴发未投运时仍严格按模板链“储能先放、柴发补缺”。这让 load_following 在柴发投运后变成“柴发跟随、储能只补超出部分”。是否符合预期？备选是保持“储能先放”，只把储能放电门槛抬到 SOC_start（这样柴发会常在最小负载附近运行）。
2. **计划离网的默认口径**：默认 `grid_available_during = true`（电网可用、SOC 不足顺延、t_end 合环不计 T_enter）。如果项目里“计划离网”主要指上级计划停电，应把默认改为 `false`。
3. **黑启动预留在 G 态是否生效**：本版沿用 legacy V1.5，`blackstart.enabled` 时 G 态放电也守 SOC_bs。若希望 G 态只守 SOC_min，需要拆一个独立开关。
4. **M05 的提交时刻**：M05 仍按 v0.1 在“出现重要负荷缺供的段”末尾提交，该段按 I 态记部分缺供；M09 则同刻提交、整段按 D 计。若希望 M05 也同刻提交（物理上更接近“缺供即失稳”），孤网缺供的 EENS 会变大，需要你确认。
5. **K16 口径**：M11 受控停机后的黑启动是否保留简化 K16（P_RE ≥ P_imp），还是按设计稿 v0.1 第 4 节完全移出 Step 1（停机后立即黑启动，会很快耗尽预留）。
6. 🆕 **B 是否需要“全局可行集”版本**：当前 B 沿单条 A 的模式轨迹构造。若要回答“给定事件方案，无论怎么调度都不缺供的 SOC 下限”，需要把模式轨迹当作已知（不让 A 的失稳改变后续义务），即按事件窗口而非 A 的实际模式施加 I 态义务。实现不难，但口径不同，请确认是否需要。
