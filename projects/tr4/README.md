# TR4 微电网标准 case（v0.2）

把项目资料改造成 fsm-mg 标准输入，**程序未做任何改动**（`fsm_mg/`、`tests/` 均无变更）。数据是项目资料，不是合成数据。

放在 `projects/` 而不是 `examples/`：`tests/test_m8_api.py` 固定 `examples/` 下 json 文件数为 7，新增示例会使该测试失败。

**v0.2 更新**：老化曲线确认为第 10 年（文件与 case 改名为 `*_y10`）；储能改用典型值（第 3 节）；新增离网时刻扫描 + 柴发 N-1（`batch.json`）与无柴发边界校核（`batch_gen_out.json`）；结果更新（第 5、6 节）。

```bash
python -m fsm_mg run projects/tr4/case.json --out out/tr4 --package
```

```bash
python -m fsm_mg batch projects/tr4/batch.json --out out/tr4_batch --workers 4
```

```bash
python -m fsm_mg batch projects/tr4/batch_gen_out.json --out out/tr4_genout --workers 4
```

## 1 文件

| 文件 | 内容 |
|---|---|
| `case.json` | 基准 case：PVsyst 首年 + 负荷 v0.2 + 24 h 非计划离网（按净缺额规则选时刻） |
| `case_y10.json` | 第 10 年老化对比：只换光伏曲线 |
| `case_gen_out.json` | 边界校核专用：`gen.n_standby = 0`、无事件（见第 6.2 节） |
| `batch.json` | 运行第 1 / 10 年 × 离网 24 h 时刻扫描 × 柴发 N-1，导出最差 3 个组合的交付包 |
| `batch_gen_out.json` | 运行第 1 / 10 年 × 离网 24 h 时刻扫描 × 离网全程无柴发 |
| `profiles_y1.csv` / `profiles_y10.csv` | `make_profiles.py` 生成的 8760 h 曲线（MW） |
| `weather.csv` | 两条曲线按 `year` = 1 / 10 拼接，供 batch 的 `Y0001` / `Y0010` 场景 |
| `make_profiles.py` | 参数化转换脚本（输入、输出、假设、适用范围见文件头） |
| `source/` | 原始资料：PVsyst 8.1.4 逐时导出（首年、第 10 年老化）、负荷 8760 v0.1 / v0.2、典型日 v0.1 |

重新生成曲线（第 10 年把 `--pv` 换成 `TR4_Project_VC0_Y10_Degraded.CSV`，`--out` 换成 `profiles_y10.csv`）：

```bash
python projects/tr4/make_profiles.py --pv projects/tr4/source/TR4_Project_VC0_HourlyRes_Y1.CSV --load projects/tr4/source/TR4_load_8760_v0_2.csv --out projects/tr4/profiles_y1.csv
```

`weather.csv` 由两份 profiles 加 `year` 列直接拼接，曲线更新后要一起重新拼。

## 2 参数映射（已与项目方确认）

| 资料 | 程序字段 | 取值 | 依据 / 处理 |
|---|---|---|---|
| 光伏 104 MW | `rated.pv_mw`；曲线 `pv_mw` | 104 MWac | 104 MW 是并网限值。PVsyst `E_Grid` 首年最大 112.64 MW，超限 59 h 按 104 MW 削峰（首年削去 128.8 MWh，不计入程序的弃电 `curtail`） |
| PVsyst 夜间 `E_Grid` = −1.92 kW | 曲线 `pv_mw` | 置 0 | 程序要求 ≥ 0；全年约 8.5 MWh |
| 老化曲线 | `profiles_y10.csv` | 第 10 年 | 原文件名为 `Y5_Degraded`，已确认是第 10 年 |
| 储能 100 MW / 400 MWh | `bess.p_mw` / `e_mwh` | 100 / 400 | — |
| 柴发 2 × 33.75 MVA | `gen.p_unit_mw`、`n_duty`、`n_standby` | 27 MW，1 用 1 备 | PF 0.8；多台聚合等效，`p_min_pu = 0`（暂不考虑最小负载率） |
| 电网 25 MVA | `grid.p_import_max_mw` | 22.5 MW | PF 0.9；不上网（`allow_export = false`） |
| 负荷 v0.2 | `load_imp_mw` | 电动机 1 + 电动机 2 + 0.3 × P_other | 重要：2 组电动机（每组 2.5 MVA）+ 2 组重要负荷（每组 3 MVA） |
| | `load_non_mw` | 0.7 × P_other | 非重要：2 组（每组 7 MVA）；P_other 按容量比 6 : 14 拆分 |
| 负荷曲线最大值 | `rated.load_imp_mw` / `load_non_mw` | 10.9 / 12.6 MW | 曲线最大值 10.89 / 12.60 MW 向上取整（暂定，待负荷计算书） |
| 离网事件（单 case） | `events` | 非计划离网，t_h = 1026（2026-02-12 18:00），24 h | 18:00 起点中 24 h 净缺额 Σmax(0, 负荷 − 光伏) 最大（398.5 MWh）；按引擎结果找最差时刻见第 6 节 |

## 3 储能典型值（v0.2，待规格书替换）

| 字段 | 取值 | 依据 |
|---|---|---|
| `eta_ch` / `eta_dis` | 0.938 / 0.938 | LFP 4 h 系统，并网点口径（含 PCS 与升压变）往返效率 RTE 88%，单向取 √0.88 |
| `soc_min` / `soc_max` | 0.05 / 0.95 | DoD 90%，LFP 常用窗口 |
| `soc0` | 0.5 | — |
| `soc_isl` | 0.30（120 MWh） | 柴发 27 MW 能单独带起全部负荷（最大 23.49 MW），预留只需覆盖柴发启动前和故障替补的过渡。120 MWh 约等于全负荷峰值 5 h、重要负荷峰值 11 h |
| `gf_headroom_mw` | 27 MW | 程序建议值：不小于最大单台柴发（覆盖 N-1 跳机）。柴发是多台聚合，实际单台更小，这个取值偏保守 |

以下仍用程序默认值：`gen.start_soc` 0.3 / `stop_soc` 0.5 / `min_run_h` 1 h / `t_start_h` 0；`loads.soc_shed` 0.2 / `soc_restore` 0.6；`grid.t_enter_h` 300 s（IEEE 1547-2018 §4.10）；模板 `reserve_first__load_following`。

## 4 单 case 结果（v0.23 引擎，含 2026-02-12 18:00 起 24 h 离网）

| 指标 | 首年 `case.json` | 第 10 年 `case_y10.json` |
|---|---|---|
| 光伏发电（削峰后） | 200 958 MWh | 190 151 MWh |
| 负荷（重要 / 非重要） | 75 158 / 78 103 MWh | 同左 |
| 下网电量 | 15 348 MWh | 17 379 MWh |
| 储能放电 / 充电 | 69 397 / 78 789 MWh | 67 945 / 77 139 MWh |
| 弃光（程序 `curtail`） | 53 906 MWh（27%） | 45 353 MWh（24%） |
| 柴发电量 / 运行时长 | 253 MWh / 31.5 h | 278 MWh / 34.9 h |
| EENS、切非重要负荷 | 0 | 0 |
| 离网起始 SOC / 裕度 | 0.728 / 0.678 | 0.677 / 0.627 |
| 铭牌检查、交付包自检 | 无警告、全部通过 | 无警告、全部通过 |

与 v0.1（储能用程序默认值）相比，下网电量从 28 673 MWh 降到 15 348 MWh，弃光从 70 484 MWh 降到 53 906 MWh。主要原因是孤网预留从 0.5 降到 0.3，SOC 窗口放宽到 5%–95%。

## 5 批量：离网时刻扫描 + 柴发 N-1（`batch.json`）

扫描方式：每 24 h 取一个起点（00:00）粗扫全年，再在最恶劣 3 处前后按 1 h 细扫。每个场景 503 个组合（含基准），两个场景共 1 008 个，耗时约 8 s，8 个交付包自检全部通过。

| 指标 | Y0001 | Y0010 |
|---|---|---|
| EENS > 0 的组合 | 0 | 0 |
| 切非重要负荷 > 0 的组合 | 0 | 0 |
| 全部组合的最低 SOC | 0.30 | 0.30 |
| 基准（无事件）下网 / 弃光 | 15 587 / 53 906 MWh | 17 642 / 45 353 MWh |

**N-1 在这个配置下不起作用**：程序语义是备用机只替补故障的常用机（`fsm_mg/engine.py:584`），1 用 1 备时坏 1 台，备用机马上补上。所有组合的最低 SOC 都停在柴发启机门槛 0.30，排序时大量并列，"最差 3 个"实际是按时间先后取的，不具代表性。

## 6 边界校核：离网全程无柴发（`batch_gen_out.json`）

### 6.1 结果

| 指标 | Y0001 | Y0010 |
|---|---|---|
| 组合数（不含基准） | 480 | 480 |
| EENS > 0 的组合 | 157（33%） | 164（34%） |
| 切非重要负荷 > 0 的组合 | 160 | 167 |
| 最大 EENS（重要负荷缺供） | 179.3 MWh | 179.3 MWh |
| 最大切非重要负荷 | 195.3 MWh | 195.3 MWh |
| 最恶劣起点 | 643 h（2026-01-27 19:00），起始 SOC 0.30 | 同左 |

结论：没有柴发时，储能 + 光伏撑不住约 1/3 时刻起始的 24 h 离网。最恶劣的是雨季傍晚，这时 SOC 正好落在孤网预留 0.30，接下来要过一整夜、第二天又是阴天。按现在的参数，**24 h 离网的保供依赖柴发**，柴发的启动可靠性和燃料储备是关键。

### 6.2 为什么要另用一个 case

1 用 1 备时，`gen_unit_failure` 的 `units` 填 2 也只能去掉 1 台（`units = max(0, n_duty − failed) + min(failed, n_standby)`，备用机本身不会故障）。不改程序的做法是用 `case_gen_out.json`（`n_standby = 0`）加 1 台故障覆盖整个离网窗口，等效原配置两台同时不可用（N-2）。

## 7 待确认

1. 储能典型值、柴发启停 SOC、启动时间，待规格书替换。
2. 负荷计算书的设计最大负荷（替换 `rated` 中的暂定值）；P_other 按容量比拆分是简化处理。
3. 离网时长 24 h、柴发故障起点（离网后 2 h）是假设，应按电网可靠性资料（停电时长分布）确定。
4. 光伏首年和第 10 年用的是同一气象年（Meteonorm 合成 TMY）。只有一年气象，做不了 P90 小年、连续阴雨这类压力场景。
