# fsm-mg

两层状态机驱动的 8760 h 电力电量平衡（工作流 Step 1）。**L1 平衡层**按时序逐段分配有功功率，分配顺序由可配置的**分配模板**决定；**L2 事件层**沿用 G/I/D/B 主状态与 M01–M11 规则，按事件实际时刻切分时段，并改写 L1 的边界条件。只做电力电量平衡，不含电价和经济调度。

- 设计中间稿：[docs/step1-design.md](docs/step1-design.md)
- 旧 Node.js + SCXML 实现（TR4 V1.8）：分支 [`legacy/node-v1.8`](https://github.com/BMGBMZZZZZ/fsm-mg/tree/legacy/node-v1.8)，树与 `ec11035` 一致；模型说明副本在 `docs/legacy/`
- 示例数据均为合成数据，不能用于工程结论

## 运行

需要 Python ≥ 3.10，无第三方运行依赖。

```bash
python -m fsm_mg run examples/day2/case.json --out out/day2
```

```bash
python -m fsm_mg templates
```

批量（场景 × 模板 × 事件方案；先生成合成气象数据）：

```bash
python examples/m5_batch/make_weather.py
```

```bash
python -m fsm_mg batch examples/m5_batch/batch_ci.json --out out/m5_ci --workers 4
```

```bash
python -m pytest -q
```

输出 `timeseries.csv`（每段一行）、`feasibility.csv`（可行域 B 与越界标记）、`snapshots.json`（事件时刻快照）、`summary.json`（电量账本、EENS、转换记录）。前端契约（JSON Schema，case / template / batch 三份）：

```bash
python -m fsm_mg schema validate examples/m6_contract/case.json
```

```bash
python -m fsm_mg schema dump --out out/schemas
```

`batch` 输出 `combos.csv`（每组合指标）、`envelope.csv`（逐时逐要素包络）、`sections.json`（断面标签，批算辅助输出）、`batch_summary.json`（耗时、分布、场景来源）。符号约定：储能放电为正，电网下网为正，单位 MW / MWh / h。

交付包 balance-output.v1（第 2 步只读这个包；契约见 [docs/contracts/balance-output.v1-requirements.md](docs/contracts/balance-output.v1-requirements.md)，映射与实现规则见设计稿 §10.5）。一组场景按导出规格写包并自检：

```bash
python -m fsm_mg package examples/m7_package/package.json --out examples/m7_package/out
```

对已有包目录单独自检（10 项 C01–C10 + 附加 X1–X5）：

```bash
python -m fsm_mg check "examples/m7_package/out/WEEK+low_re2d__reserve_first__load_following__isl114"
```

单个 case 另写一个年级包（`<out>/package/<scenario_id>`）：

```bash
python -m fsm_mg run examples/m3_blackstart/case.json --out out/m3 --package
```

一周合成样例包已生成在 `examples/m7_package/out/`（year + window 各一个），可直接用于第 2 步联调。

批量导出（M7b，设计稿 §9.3）：在 batch.json 里加 `package` 块（`export_top` 默认 3），每个（场景, 模板）导出基准与最差的事件组合，写到 `<out>/package/` 并全部自检；耗时与磁盘占用记在 `batch_summary.json` 的 `timing.package`：

```bash
python -m fsm_mg batch examples/m5_batch/batch_ci_package.json --out out/m5_ci_package --workers 4
```

8760 h 有功功率表（v0.20，设计稿 §9.5）：在 batch.json 里加 `p_curves` 块，批算输出目录多一张 `p_curves.csv`——每小时一行，每个场景一组 7 列（`P_PV, P_WT, P_BESS, P_DG, P_GRID, P_LOAD_IMP, P_LOAD_NON`，MW，发出为正、吸收为负），各场景基准一组 + 最恶劣事件一组 `WORST_EVENT` + 下网峰值最大事件一组 `MAX_IMPORT_EVENT`，与拓扑解耦，作为后续潮流计算的输入；不写这一块则输出与 v0.19 相同，交付包不变。契约版本 2 起 Pxx 选年默认 `"pxx_pick": "outward"`（大年取不低于 P10 值的最近实际年、小年取不高于 P90 值的最近实际年，设计稿 §7.1、§10.3）；声明 `schema_version: 1` 的旧 batch 文件仍按原规则 `nearest`：

```bash
python -m fsm_mg batch examples/m5_batch/batch_p_curves.json --out out/p_curves --workers 4
```

v0.22：p_curves 产物是**第 2 步（典型运行断面提取）的唯一输入**（设计稿 §9.5.1）。在不改变原 7 列（逐字节相同）的前提下：

- `p_curves.csv` 每组 7 个 P 列之后加 7 列：`STATE`（小时内占时最长的第 1 层状态 G / I / D / B）、`MIXED`（小时内状态或投运标志有变化为 1）、`ON_PV`、`ON_WT`、`ON_BESS`、`ON_DG`（与交付包 `on__X` 同口径）、`SOC`（小时末全站 SOC）。
- 新文件 `p_curves_modes.csv`：按引擎原始分段，每组每种（第 1 层状态, 4 个投运标志）组合一行——累计时长 `duration_h`、段数、代表时段（P_BESS 最大）的 7 个 P 与 SOC；window 组只计窗口内。
- 新文件 `p_curves_mode_reps.csv`：每种方式的代表时段，按放电最大、充电最大、下网最大、上网最大各取一段（长表，同一段代表多项时合并为一行），并列先比时长；可选 `"p_curves": {"rep_min_dt_h": 0.25}` 排除短于门槛的段（无合格段时退回并标 `below_min_dt = 1`）。
  第 2 步读这张表的三点须知（每种方式最多 4 行、断面以本表为准而非 `p_curves_modes.csv` 的 `rep_*`、门槛默认不开故可能有秒级极值段）见设计稿 §9.5.1“对接说明”。
- `batch_summary.json` 的 `p_curves`：各组加 `scenario_class`、`base_group`、`windows_h`、`probability`（事件组固定为 null）；另加元件额定值表 `registry`、`modes_file`、`reps_file`、自检 `checks`（P1–P8）。任一自检不通过，`batch` 退出码为 1。

v0.23：柴发按缺额紧急启机（启动延时 0）的那一段改为同一时刻按“柴发已投运”分配（先按出力策略定出力、含最小负载，储能作平衡节点），结果不再随步长变化（设计稿 §5.1“步长不改变调度语义”、例 44）。所有产物格式不变，只有数值变化：示例 `batch_p_curves.json` 的 `WORST_EVENT` 由 P90_re@4217 h 换为 TMY@4167 h。

从 v0.19 升级或新建项目，先读 [docs/upgrade-v0.20.md](docs/upgrade-v0.20.md)（输入要求与处理清单）。case.json 须填铭牌额定值 `rated`（v0.20，必填；`pv_mw` 为交流侧额定，负荷为设计最大负荷，0 = 未安装）：交付包 elements.json 的额定功率取自这里；曲线最大值超过额定值即警告（`rated_check`，容差与交付包自检 C04 相同，10⁻⁶ MW；这时交付包 C04 不通过）。

## 参数配置界面（M8，v0.21）

本地网页编辑 case.json 与 template.json（设计稿 §10.6）。只用 Python 标准库与浏览器，不需要安装任何东西：

```bash
python -m fsm_mg ui --dir examples
```

浏览器打开 `http://127.0.0.1:8765/`（`--port 0` 自动选空闲端口，`--no-browser` 不自动打开）。

- **参数**：全部参数节，含必填的铭牌值 `rated`；表单由 `fsm_mg/schemas/*.schema.json` 生成，输入时由后端校验（与 `schema validate` 相同的两层校验），错误显示在对应字段旁；铭牌检查 `rated_check` 与曲线行数检查 `profiles_check` 只是提醒（不阻止保存），显示在右侧。有柴发且孤网策略为 `cycle_charging` 时，模板 I.surplus 必须含 `bess.charge`，否则校验不通过。
- **运行策略**：选预设、引用 template.json，或基于预设内联自定义；分配链拖拽排序，门槛用表单。
- **事件**：按类型编辑，带时间轴。
- **状态机（只读）**：G/I/D/B 与 M01–M11；勾选“本 case 中关闭”编辑的是 `disabled_rules`。
- **保存**：正式文件必须通过校验；不通过时可另存草稿 `<名>.draft.json`，改好后“转正”。未改动的值保持文件原样，`_` 开头的注释键保留。停用键可“迁移到新文件”（不覆盖原文件）。
- **安全**：只监听 127.0.0.1，只读写 `--dir` 目录内的文件；请求须带页面内的随机令牌，防止其他网页借浏览器改写文件。
- 第一版不运行算例、不编辑 batch.json（只读查看）。

状态机结构的只读 JSON（格式 `fsm-mg.fsm` v1）：

```bash
python -m fsm_mg fsm --out fsm.json --case examples/day2/case.json
```

## 状态（v0.23）

已实现：case 校验、6 个预设模板与模板校验、L1 单段分配（含整块切非重要负荷、过切回退）、非计划离网（M01/M03/M04/M06，含再并网延时）、计划离网 M02（预充窗口、SOC 不足顺延；`grid_available_during` 必填）、M05（同刻提交）、M11（黑启动预留；提交后同刻再判 M07）、黑启动 B 与 M07–M10（固定时长 + 线性恢复、重试；M11 之后按前瞻判断准入，可选简化 K16；黑启动成功后预留门槛降为 blackstart.soc_min；柴发容量不足时部分接管、记缺供；柴发在线时储能放到 blackstart.soc_min）、柴发启停守卫（按 SOC / 缺额启机、启动延时、最小运行时间、按 SOC 停机）、load_following / cycle_charging、`bess.charge_from_grid`、储能降额能量守恒、SOC 到限与门槛穿越按实际时刻切段、设备事件、非重要负荷恢复守卫、可行域 B（SOC 可达带前向 / 反向递推，输出 `feasibility.csv` 并核对 A 是否越界，记义务中断 `obligation_break`）、事件窗口所需 SOC（轻量版全局可行集：每个离网事件的 `soc_req` 与裕度，进 `summary.json` 与批算 `combos.csv`）、场景集（Pxx 选年、TMY-FS、风光同枯 / 极热压力窗口）、事件生成（确定性最恶劣、全时刻先粗后细扫描）、组合枚举与上限、精确窗口拼接、包络、分布、断面标签、多进程批算；前端契约（case / template / batch 的 JSON Schema、无依赖校验器、Schema 单字段 + Python 跨字段两层校验、template.json 文件引用；契约版本、停用键迁移 `schema migrate`、与 Ajv 的一致性夹具）；交付包 balance-output.v1（M7a：列映射、元件登记、状态码、事件与 PRE / POST 快照、窗口级恢复段、10 项自检 + 4 项附加，一周样例包）；批量导出交付包（M7b：基准 + 确定性 / 扫描最差组合，精确窗口拼接，逐包自检）；构网储能 + 跟网柴发（`bess.gf_headroom_mw` 构网功率裕度，默认 0）；8760 h 有功功率表 `p_curves.csv`、Pxx 选年 `outward`（契约 2）、铭牌额定值 `rated`（v0.20）；前端参数配置工具第一版（M8，v0.21：case / template 编辑、运行策略、状态机只读、草稿与转正）。

待实现与待确认：见 [docs/open-items.md](docs/open-items.md)（M9 运行与结果查看、时序蒙特卡洛等；设计稿第 16 节的问题目前均已答复）。
