# 自治闭环推演与长时间尺度电力电量平衡（V1.9）

| 项 | 内容 |
| --- | --- |
| 适用版本 | 引擎 V1.9（模型仍为 TR4 V1.8，转换结构不变） |
| 入口 | `runAutonomous(spec, options)`（`require('./')`）；命令行 `node bin/fsm-mg.cjs <spec.json>` 自动识别 |
| 输入 / 输出格式 | `fsm-mg/autonomous@1` → `fsm-mg/autonomous-result@1` |
| 本版更新 | 全文新增 |

## 1 结论

1. **状态机现在可以在没有手写事件的情况下闭环运行。** 引擎新增控制器挂钩（第 2.2 节）。源荷曲线（Profiles）、设备响应模型（Plant）和规则型能量管理（rule-based EMS）在每个时刻读取状态机视图，给出设备反馈和调度指令。所有指令仍由 SCXML 守卫裁决，控制器不能绕过规则表。
2. **三个要求分别由下列机制落实。**

   | 要求 | 含义 | 机制 | 验证方式 |
   | --- | --- | --- | --- |
   | 自治（autonomy） | 运行中不需要人工事件 | EMS 处理调度、机组组合（unit commitment）、切负荷与复载、计划离网、再并网、黑启动和重试；Plant 给出设备时序反馈 | 4 个算例全程无作者事件，状态为 `completed` |
   | 自洽（consistency） | 物理守恒与状态一致 | 流式核验 A01～A10 / B01～B06 / C01～C03（第 5.2 节）；同刻反馈与作者事件冲突即停算 | 4 个算例全部 `passed`；篡改区间可被查出（测试） |
   | 自平衡（self-balancing） | 每个区间有功平衡 | 每区间指定平衡源 `balanceBy`（并网为公网，孤网为参考储能或参考机组）；不足时依次启机、切负荷，最后受控停机（M11） | A03 逐区间残差 ≤ 1e-6 MW；全年 B03 闭合误差约 1e-10 MWh |

3. **可以驱动 8760 h 电力电量平衡。** 全年算例耗时约 5 s，生成 35 091 个积分区间。结果按小时、日、月和全时段分摊，并给出 LPSP、LOLH、自给率、弃电率、等效循环次数等指标（第 5 节）。在精简留档（compact history）下，核账结果与完整留档逐项相同。
4. **结果确定。** 同一输入的两次推演 SHA-256 摘要相同。预编译执行器与严格执行器（`strictScxml`）的结果逐项一致。
5. **主要限制**（第 7 节）。
   - 设备反馈是确定性的合成模型，不是实测数据。
   - 只做稳态功率与电量平衡，不含潮流、短路或机电暂态。
   - 没有柴发黑启动，所以纯离网系统在 K16 门槛不满足时会停在 D。
   - EMS 是规则型策略，不是优化调度。

## 2 问题定义与架构

### 2.1 问题定义

- **输入。** 包括：
  - 岛的初始接线与设备参数，沿用 V1.8 的 `scenario.config`。
  - 负荷组需求曲线和新能源可用功率曲线。
  - 设备厂家时长、停运与故障窗口。
  - EMS 策略参数。
- **输出。**
  - 全时段状态轨迹（G/I/D/B，F 电源组合）、机组相位和负荷组投切。
  - 逐区间功率与电量。
  - 按日历分摊的平衡表、可靠性与经济性指标，以及自洽核验报告。
- **不在范围内。**
  - 多岛与分合岛（F04、X05、X06）。
  - 潮流、短路和动态校核。
  - 优化调度（如 MILP 机组组合）。
  - 电价与碳核算。

### 2.2 闭环结构

```
            ┌────────────── Profiles（逐段恒定曲线）
            │
  t ──▶ beforeFrame(view, authored)  ── P1 设备事实（Plant） / P2 快速判定（EMS：失网转移、参考丢失接管）
            │
            ▼
        SCXML 裁决（M/F/U/X/L 守卫）  ── advance：提交或拒绝，记录 transitions
            │
            ▼
  afterFrame(view)  ── P4 设备时序反馈（Plant） / P5 调度与组合（EMS）/ P6 下一唤醒时刻
            │   └─ 返回 frame → 同刻派生帧（ems@t#k，最多 16 轮，否则 CONTROL_NOT_CONVERGED）
            ▼
        积分到下一边界：min(作者事件, 曲线变化, 设备计时, EMS 唤醒, SOC 解析边界, 步长)
            │
            ▼
  onLedgerInterval(row) ──▶ BalanceAccumulator（小时/日/月/总） + Audit（A 类逐区间）
```

各部分的职责如下。

| 模块 | 文件 | 职责 | 不做的事 |
| --- | --- | --- | --- |
| 引擎挂钩 | `engine/core/state_machine.cjs` | 提供 `view()`；合并作者帧与控制帧，冲突时停算（`CONTROL_FRAME_CONFLICT`）；把控制器唤醒时刻纳入积分边界；精简留档 | 不替控制器决策 |
| Profiles | `engine/autonomy/profiles.cjs`、`synthetic.cjs` | 逐段恒定的需求与可用功率；可选固定种子的合成曲线 | 不做预测误差建模 |
| Plant | `engine/autonomy/plant.cjs` | 公网停电窗口、设备停运、机组启动/暖机/同期/卸载/冷却计时、启动失败、黑启动步骤反馈 | 不做暂态 |
| EMS | `engine/autonomy/ems.cjs` | 失网转移、参考接管、经济调度、机组组合、切负荷与复载、计划离网预充、再并网与许可、失电恢复与黑启动发起 | 不改写守卫，被拒即记录 |
| Audit | `engine/autonomy/audit.cjs` | 流式自洽核验 | 不修正数据 |
| Balance | `engine/autonomy/balance.cjs` | 日历分摊与指标 | — |
| Runner | `engine/autonomy/runner.cjs` | 输入校验、默认值登记、组装结果、摘要 | — |

### 2.3 EMS 决策顺序（每个时刻）

1. **失网（`gridLost`）。** 先核参考储能的接管能力（功率与放电下限），不足时按级切负荷，再给出 `fastTransfer`。若无法接管，进入 D。
2. **孤网参考丢失。** 若在线机组的可达出力满足 K14，执行 F03 接管；否则判 `physicalBlackout`。
3. **失电（D）。** 能复电则 M06：公网已恢复、PCC 合闸、带许可。否则在能量与 K16 门槛满足、等待时间到、黑启动源未退出时上报 K11，进入 B。
4. **黑启动（B）。** 参考储能平衡，Plant 按步骤给出动作完成与校核反馈。
5. **模式指令。**
   - 计划离网 M02：提前 `leadMin` 预充至 SOC_isl + margin。
   - 公网恢复后的再并网 M04：先等 T_stab，再申请调度许可，许可下达后合闸。
6. **调度。**
   - 并网：新能源 → 储能（自用 / 削峰 / 备用三种模式）→ 公网，可遵守下网限值。
   - 孤网：参考储能平衡；IG 下由参考机组平衡，机组按 LF（负荷跟踪）或 CC（恒定出力充电）运行。
7. **参考交接。**
   - SOC ≤ `f03Soc` 且机组在线时执行 F03。
   - SOC ≥ `f05Soc` 时执行 F05，交还储能。
8. **切负荷。**
   - 能量切负荷：SOC ≤ SOC_shed 且净负荷大于在线机组最大出力。
   - 容量切负荷：功率不足；孤网无机组时由 L01 的 SOC 分支或 L04 执行。
9. **机组组合。**
   - 启机（U01）的原因有三种：容量不足、SOC 低于启机线（SOC_start），或 SOC 预测在启动链时长内会下穿 SOC_shed。
   - 停机（U05）的条件是 SOC ≥ `stopSoc`，且最小运行时间已满。
10. **复载（L02/L03）。**
    - 前提：功率裕度、持续时间预测（`restoreHoldMin`）和能量可持续性都满足。
    - K10 的 T_rest 由引擎计时。

## 3 输入：`fsm-mg/autonomous@1`

```json
{
  "format": "fsm-mg/autonomous@1",
  "scenario": { "islandId": "...", "stepMin": 15, "endMin": 525600, "init": {...}, "config": {...}, "events": [] },
  "profiles": { "stepMin": 60, "cyclic": false, "demandMW": {...}, "renewableAvailableMW": {...},
                "acAuxMW": 0, "lossRatio": 0.02, "synthetic": {...} },
  "plant":   { "units": {"DG1": {"ratedMW": 1.5}}, "blackstart": {...} },
  "events":  { "gridOutages": [...], "outages": [...], "plannedIslands": [...] },
  "ems":     { ... },
  "fuel":    { "DG1": {"noLoadLphPerMW": 20, "loadLphPerMW": 230} }
}
```

### 3.1 `scenario`

沿用 V1.8 场景格式（见 [模型说明](model.md)），有以下差异：

- 不得给出 `demandMW`、`renewableAvailableMW` 或 `pvAvailability`。这些值取自曲线第 0 段。
- 作者事件不得给出 `demandMW`、`renewableAvailableMW` 或 `supply`。作者事件仍可用于外加事实或动作；若与设备反馈在同一时刻给出不同值，即停算。
- 机组必须给出整数毫秒的 `startMs`、`warmMs`、`coolMs`、`minOnMs` 和 `minOffMs`，这些是厂家参数，没有默认值。

### 3.2 `profiles`

| 字段 | 单位 | 含义 |
| --- | --- | --- |
| `stepMin` | min | 曲线段长 |
| `demandMW.<loadId>` | MW | 数值（常数）或数组（逐段）；必须覆盖全部负荷组 |
| `renewableAvailableMW.<id>` | MW | 新能源交流侧可用功率；必须覆盖全部 pv/wind/hydro 源 |
| `acAuxMW` | MW | 交流辅电 |
| `lossRatio` | — | 网损比例，取值 [0, 0.5) |
| `cyclic` | 布尔 | 数组到头后是否循环 |
| `synthetic` | — | 合成曲线，见下表；给出后由种子生成数组 |

合成曲线的设定如下。它用于方案比选和压力测试，不能替代实测或典型年数据。

| 项 | 模型 | 参数 |
| --- | --- | --- |
| 光伏 | 太阳赤纬与时角求 cosZ；P = acMW·min(1, cosZ^1.15·dcAcRatio·PR·k_t,day)，其中 k_t,day 为日晴空指数，取 AR(1)，截断在 [0.08, 1] | `latitudeDeg`、`dcAcRatio` 1.2、`performanceRatio` 0.85、`clearness{mean, sd, rho}` |
| 负荷 | 形状 `flat`/`day`/`office` × 周末系数 × 季节幅值 × AR(1) 噪声 | `peakMW`、`weekendRatio`、`seasonalAmplitude`、`noise` |
| 随机数 | mulberry32，固定 `seed` | 同一种子结果逐位相同 |

### 3.3 `plant` 与 `events`

| 参数 | 默认 | 依据 | 说明 |
| --- | --- | --- | --- |
| `units.<id>.ratedMW` | 必填 | 厂家 | 机组额定有功 |
| `minLoadRatio` | 0.3 | 典型假设 | 柴发最小稳定负载率，低于此值长期运行有积碳风险 |
| `syncMs` | 60 000 | 典型假设 | 同期并机时长 |
| `unloadMs` | 60 000 | 典型假设 | 卸载时长 |
| `retryMs` | 600 000 | 典型假设 | 启动失败后的重试间隔 |
| `startFailures` | [] | 注入 | 第 n 次启动失败（U08） |
| `blackstart.failAttempts` | [] | 注入 | 第 n 次黑启动潮流校核失败（M09） |
| `sourceReconnectMin` | 5 | 典型假设 | G/I 态电源离线后重新上线的时间 |
| `events.gridOutages[]` | — | 场景 | `{startMin, endMin}`；开始时 PCC 跳开并给出 `gridLost`，结束时可重新合闸 |
| `events.outages[]` | — | 场景 | `{id, element, startMin, endMin}`；设备退出，运行中的机组同时 U10 |
| `events.plannedIslands[]` | — | 场景 | 计划离网窗口 |

### 3.4 `ems`

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `gridMode` | `self_consumption` | 并网储能策略：`self_consumption`（自发自用）、`peak_shaving`（削峰，配合 `respectImportLimit`）、`backup`（只保底不放） |
| `reserveSoc` | `soc.isl` ?? `soc.start` | 并网态储能放电下限（计划/非计划离网的预留） |
| `gridCharge` | `{enabled:true, targetSoc:reserveSoc, hours:null}` | 并网态 SOC 低于离网备用时从公网充电；`hours` 为 `[[起, 止], …]` 时段（时，可跨零点） |
| `respectImportLimit` | true | 调度遵守 PCC 下网限值，不足部分依次由储能、并网柴发和减载承担（引擎对越限只记录不停算，见 V1.6） |
| `importLimitMW` / `exportLimitMW` | 引擎 PCC 限值 | 覆盖调度用的交换限值 |
| `allowShed` | true | 是否允许 EMS 主动切负荷 |
| `startSoc` / `stopSoc` | `soc.start` / min(0.9, start + 0.3) | 机组按 SOC 启停的阈值 |
| `f03Soc` / `f05Soc` | `soc.shed` / `startSoc` | 参考交接的阈值 |
| `restoreSocMargin` / `restoreReserveMW` | 0.05 / 0 | 复载的 SOC 裕度与功率裕度 |
| `blackstartWaitMin` | 30 | 并离网项目失电后等待公网复电的时长；超过后公网仍不可用即走黑启动（M09 后的重试间隔由 V1.6 规则约束） |
| `blackstartPrepMin` | 5 | 进入 D 后到首次 K11 上报的准备时间 |
| `k11ValidityMin` | 60 | K11 恢复类事实的有效期 |
| `dispatchPermit` | `{delayMin:0, validityMin:60}` | 调度许可从申请到下达的延时及有效期 |
| `plannedIslandPrecharge` | `{leadMin:360, marginSoc:0.1}` | 计划离网前的预充 |
| `units.<id>.strategy` | `LF` | `LF` 负荷跟踪；`CC` 以 `ccLoadRatio`（0.8）恒定出力，余量给储能充电 |
| `units.<id>.allowGrid` | false | 并网态是否允许机组运行 |

每次运行实际采用的默认值，以及引擎原有的默认值，都列在结果的 `parameterDefaults` 中，并标注依据（`typical_assumption` / `project_default`）。

## 4 运行

```bash
node bin/fsm-mg.cjs examples/auto-grid-tied-year.json --output year.json --hourly-csv year.csv
```

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `--history full\|compact` | compact | 精简留档跳过与上一快照相同的稳态快照，并删除较早区间的明细字段；核账不变 |
| `--intervals` | 否 | 结果中附逐区间明细（年度算例约 35 000 行，体积大） |
| `--hourly-csv <file>` | — | 逐时平衡表 CSV |
| `--strict` | 否 | 严格执行器 |

退出码：0 表示完成且核验通过，2 表示未决（已核到 `throughMin`），3 表示核验失败，1 表示输入或读写错误。

## 5 输出

### 5.1 结构与指标定义

`status` 取 `completed`、`audit_failed` 或 `unresolved` 之一。另有以下字段：

- `kpi`：指标，定义见下表。
- `audit`：核验报告，见第 5.2 节。
- `balance`：平衡表，分 `hourly`（可关闭）、`daily`、`monthly`、`total` 四级。
- `ems`：决策计数与前若干条明细。
- `engine`：转换记录、终态和总账，不含区间明细。
- `digest`：结果摘要。

| 指标 | 定义 | 单位 |
| --- | --- | --- |
| `energy.ensMWh` | Σ(需求 − 实供)·Δt，含计划停供 | MWh |
| `energy.assessedENSMWh` | 不含 `approvedOutage` 负荷组的缺供 | MWh |
| `energy.criticalENSMWh` | stage 为 `never` 或 0 的负荷组缺供 | MWh |
| `reliability.lpsp` | ENS / 需求电量（loss of power supply probability，电量口径） | — |
| `reliability.lolh` / `criticalLolh` | 有缺供（> 1e-9 MW）的小时数 | h |
| `reliability.blackouts` | 进入 D 的次数 | 次 |
| `renewable.curtailmentRate` | 弃电 / 可用（不含离线电量 `offlineMWh`） | — |
| `renewable.supplyShare` | 新能源实发 / (新能源 + 柴发 + 下网) | — |
| `grid.selfSufficiency` | 1 − 下网 / (实供 + 辅电 + 网损) | — |
| `grid.pccViolationHours` | PCC 交换越限小时数（V1.6 限值） | h |
| `storage.equivalentFullCycles` | 交流放电量 / Σ(maxMWh − minMWh) | 次 |
| `storage.conversionLossMWh` | 充电 − 放电 − ΔE − 直流辅电 | MWh |
| `diesel.fuelLitres` | 给出 `fuel` 时：空载系数·额定·带载小时 + 负载系数·发电量 | L |
| `control.engineRejected` | 被守卫拒绝的控制指令，按规则与原因计数；首次复载启动 K10 计时的回执单列为 `restoreTimerArmed` | 次 |

### 5.2 自洽核验项

| 编号 | 内容 | 容差 |
| --- | --- | --- |
| A01 | 时间轴连续，区间首尾相接，时长为正 | 1e-9 min |
| A02 | 主状态与电源组合一致（G：G0/GG；I：IE/IEG/IG；B：BS；D：NONE） | — |
| A03 | 交流有功平衡：公网 + 柴发 + 新能源 + 储能放电 = 负荷 + 储能充电 + 辅电 + 网损 | 1e-6 MW |
| A04 | 非并网态无公网交换；D 态无供电，储能无交流出力 | — |
| A05 | G0、IE、NONE 下无柴发出力 | — |
| A06 | 各负荷组 0 ≤ 实供 ≤ 需求 | — |
| A07 | 储能 ΔE = (P充·η充 − P放/η放 − 直流辅电)·Δt | 1e-6 MWh |
| A08 | 储能能量在 [辅电截止, maxMWh] 内 | 1e-6 MWh |
| A09 | 交流放电时能量不低于有效放电下限（含 SOC_bs 预留） | 1e-6 MWh |
| A10 | 新能源实发 ≤ 在线可用；离线为零 | 1e-7 MW |
| B01 | 逐区间累计 = 引擎总账 | 相对 1e-9 |
| B02 | 储能期末 = 期初 + Σ净充入 | 1e-6 MWh × max(1, 区间数/1000) |
| B03 | 全时段供给侧合计 = 使用侧合计 | 同上 |
| B04/B05 | 各模式驻留小时之和 = 已核时长，且与引擎统计一致 | 相对 1e-9 |
| B06 | 缺供 = 需求 − 实供 | 相对 1e-9 |
| C01 | 主模式转换符合规则表起止状态，并且前后衔接 | — |
| C02 | 电源组合转换符合规则表；同一帧内先退出旧参考、再由 F03/F05 接管视为合法 | — |
| C03 | 末次主模式转换与终态一致 | — |

## 6 验算案例（手算核对）

算例：`examples/auto-verify-2h.json`。纯离网 2 h，负荷恒定为 CRIT 0.6 MW + FLEX 0.4 MW = 1.0 MW，无光伏。

- 储能 ESS1：基准 2 MWh，初始 1.2 MWh（SOC 0.6），η充 = η放 = 0.95。
- 阈值：SOC_shed 0.25，对应 0.5 MWh；SOC_start 0.4。
- 柴发 DG1：额定 1.5 MW，启动 2 min，暖机 3 min，同期 1 min，策略 LF。
- 主步长 15 min。

| 步骤 | 计算 | 结果 |
| --- | --- | --- |
| 储能单独带载时下穿 SOC_shed 的时刻 | t = 60·(1.2 − 0.5)·0.95 / 1.0 | 39.9 min |
| 启机提前量 | 启动 2 + 暖机 3 + 同期 1 + 一个主步 15（下次判定前必须已能并机） | 21 min |
| U01 启机 | 39.9 − 21 | **18.9 min** |
| U02 启动完成 / U03 暖机完成 / U04 并机带载 | 18.9 + 2 / + 3 / + 1 | **20.9 / 23.9 / 24.9 min** |
| 储能放电量 | 1.0 MW × 24.9/60 h | **0.415 MWh** |
| 储能期末能量 | 1.2 − 0.415/0.95 | **0.763158 MWh** |
| 柴发电量 | 1.0 MW × (120 − 24.9)/60 h | **1.585 MWh** |
| 缺供 | 并机时 SOC 0.62 > SOC_shed，不切负荷 | **0** |

`tests/autonomy.test.cjs` 的第 1 项按 1e-9 的容差核对上表全部数值。机组并机后储能交流出力为 0，所以 SOC 保持在 0.38，不会触发按 SOC 停机（`stopSoc` 0.7）。

## 7 典型算例结果

| 算例 | 时长 | 工况 | 主要结果 | 耗时 |
| --- | --- | --- | --- | --- |
| `auto-verify-2h` | 2 h | 第 6 节 | ENS 0；柴发 1.585 MWh | ≈ 25 ms |
| `auto-grid-tied-stress` | 96 h（12 月） | 长停电 30 h，短停电 5 h，短停电期间黑启动储能退出；许可延时 10 min | M01@1080 → M04@2895 → M03@3600 → M07@3700 → M08 → M04@3915；ENS 19.5 MWh（必保 1.35 MWh，发生在 D） | ≈ 0.1 s |
| `auto-off-grid-month` | 720 h（9～10 月） | 纯离网，光伏 4 MW，柴发 0.8 MW 小于峰荷约 1.9 MW，柴发检修 3 天，第 1 次黑启动失败 | 4 次 M11 受控停机，每次都经 M07（含 M09 重试）→ M08 恢复；LPSP 0.26 | ≈ 0.8 s |
| `auto-grid-tied-year` | 8760 h | 两次停电（8 h、36 h），计划离网 1 次，柴发和光伏检修 | LPSP 3.6e-4，必保 ENS 0，无失电；M01×2、M02×1、M04×3；B03 误差约 1e-10 MWh | ≈ 5 s |

离网月度算例刻意按欠配置设计，用来验证受控停机、黑启动失败重试和恢复链。LPSP 0.26 反映的是容量配置不足，不是控制缺陷。工程上应先用该工具做容量扫描。

## 8 假设、适用范围与风险

| 类别 | 内容 | 影响 |
| --- | --- | --- |
| 设备模型 | Plant 是确定性时序模型：启动、暖机、同期和卸载都是固定时长，故障按注入发生 | 不反映随机故障率；可靠性评估需要另做蒙特卡洛（扩展计划） |
| 物理层级 | 稳态功率平衡，区间内功率恒定；无潮流、电压、频率和暂态 | 失网转移是否成功只核功率与能量。需要另做 VSG/下垂的暂态校核（DIgSILENT/ETAP），K01～K03 结果按事实输入 |
| 储能 | 恒定充放电效率；无衰减、温度和 SOC 相关功率限值 | EFC 可用于寿命评估输入；长期容量衰减需外部更新参数 |
| 柴发 | 最小负载率约束；燃油为线性两系数模型；无柴发黑启动 | 纯离网系统在 K16 门槛（光伏连续可用）不满足时会停在 D，例如冬季夜间失电 |
| IG 参考丢失 | 判失电，不由储能接管（V1.8 预留） | IG 下柴发跳闸会被高估为失电 |
| EMS | 规则型，无前瞻优化；SOC 预测只用当前净负荷外推 | 经济性不是最优；可作为基准策略，与优化结果对比 |
| 曲线 | 逐段恒定，最小粒度由 `stepMin` 决定 | 小时级曲线会低估分钟级波动所需的旋转备用 |
| 日历 | UTC，无夏令时 | 跨时区项目需自行对齐 |
| 精简留档 | 不生成模式索引（`modeIndex.status = skipped`） | 需要断面索引时用 `--history full`，适合较短时段 |

失效模式与防护如下。

- **控制器与作者事件冲突**：停算（`CONTROL_FRAME_CONFLICT`），不静默覆盖。
- **同一时刻反复下发不收敛**：16 轮后停算（`CONTROL_NOT_CONVERGED`）。
- **控制指令被守卫拒绝**：记录在 `control.engineRejected`，推演继续。若持续出现，应复核策略参数与规则是否矛盾。
- **核验不通过**：状态记为 `audit_failed`，退出码 3。此时结果不可用于出具结论。

## 9 依据分级

| 内容 | 分级 | 依据 |
| --- | --- | --- |
| 模式转换、守卫、黑启动步骤、SOC_bs 预留、PCC 限值 | 成熟结论（已核对原文） | GB/T 33589-2026、GB/T 47850-2026，见 [修订记录第 6 节](engine-review.md) |
| 再并网前的稳定等待 T_stab 5 min | 行业惯例；IEEE 1547-2018 的进入服务延时默认 300 s，本次未核对原文 | 项目参数 `gridStableMin` |
| 柴发最小负载率 0.3、同期 1 min、重试 10 min、复载持续条件 5 min | 典型假设 | 列入 `parameterDefaults`，须用厂家或项目值替换 |
| SOC 预测提前启机、能量切负荷、复载能量可持续性判据 | 本工具的工程判断 | 第 2.3 节；可用 `ems` 参数调整 |
| 合成光伏和负荷曲线 | 前沿/示意 | 不能替代实测或典型气象年（TMY）数据 |

## 10 扩展计划

1. **柴发黑启动与 F04**：与 [修订记录第 8.1 节](engine-review.md) 一致。完成后，纯离网系统可摆脱 K16 门槛的约束。
2. **随机故障与蒙特卡洛。** Plant 增加按 MTBF/MTTR 的种子化故障采样，同时输出 LOLE/EENS 分布。
3. **优化 EMS 接口。** 保持 `beforeFrame`/`afterFrame` 契约，由外部 MILP 给出日前计划，本工具负责滚动执行和守卫裁决。
4. **实测曲线导入**：支持 CSV/8760 数组，以及缺测插补的标注。
