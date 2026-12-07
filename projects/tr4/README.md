# TR4 微电网标准 case（v0.1）

放在 `projects/` 而不是 `examples/`：`tests/test_m8_api.py` 固定 `examples/` 下 json 文件数为 7，新增示例会使该测试失败。

项目资料改造成 fsm-mg 标准输入，**程序未做任何改动**（`fsm_mg/` 无变更）。项目资料，不是合成数据。

```bash
python -m fsm_mg run projects/tr4/case.json --out out/tr4 --package
```

## 1 文件

| 文件 | 内容 |
|---|---|
| `case.json` | 基准 case：PVsyst 首年 + 负荷 v0.2 + 24 h 非计划离网（最恶劣时刻） |
| `case_degraded.json` | 老化对比：只把光伏换成老化年曲线，其余同基准 |
| `profiles_y1.csv` / `profiles_degraded.csv` | 由 `make_profiles.py` 生成的 8760 h 曲线（MW） |
| `make_profiles.py` | 参数化转换脚本（输入、输出、假设、适用范围见文件头） |
| `source/` | 原始资料（PVsyst 8.1.4 逐时导出 ×2、负荷 8760 v0.1 / v0.2、典型日 v0.1） |

重新生成曲线：

```bash
python projects/tr4/make_profiles.py --pv projects/tr4/source/TR4_Project_VC0_HourlyRes_Y1.CSV --load projects/tr4/source/TR4_load_8760_v0_2.csv --out projects/tr4/profiles_y1.csv
```

## 2 参数映射（已与项目方确认）

| 资料 | 程序字段 | 取值 | 依据 / 处理 |
|---|---|---|---|
| 光伏 104 MW | `rated.pv_mw`；曲线 `pv_mw` | 104 MWac | 104 MW 为并网限值；PVsyst `E_Grid` 最大 112.64 MW，超限 59 h 按 104 MW 削峰（削去 128.8 MWh/年，不计入程序的弃电 `curtail`） |
| PVsyst 夜间 `E_Grid` = −1.92 kW | 曲线 `pv_mw` | 置 0 | 程序要求 ≥ 0；全年约 8.5 MWh |
| 储能 100 MW / 400 MWh | `bess.p_mw` / `e_mwh` | 100 / 400 | — |
| 柴发 2 × 33.75 MVA | `gen.p_unit_mw`、`n_duty`、`n_standby` | 27 MW，1 用 1 备 | PF 0.8；多台聚合等效，`p_min_pu = 0`（暂不考虑最小负载率） |
| 电网 25 MVA | `grid.p_import_max_mw` | 22.5 MW | PF 0.9；不上网（`allow_export = false`） |
| 负荷 v0.2 | `load_imp_mw` | 电动机 1 + 电动机 2 + 0.3 × P_other | 重要：2 组电动机（每组 2.5 MVA）+ 2 组重要负荷（每组 3 MVA） |
| | `load_non_mw` | 0.7 × P_other | 非重要：2 组（每组 7 MVA）；P_other 按容量比 6 : 14 拆分 |
| 负荷曲线最大值 | `rated.load_imp_mw` / `load_non_mw` | 10.9 / 12.6 MW | 曲线最大值 10.89 / 12.60 MW 向上取整（暂定，待负荷计算书） |
| 离网事件 | `events` | 非计划离网，t_h = 1026（2026-02-12 18:00），24 h | 18:00 起点中 24 h 净缺额 Σmax(0, 负荷 − 光伏) 最大（398.5 MWh） |

## 3 采用程序默认值的参数（暂定，待替换）

| 字段 | 取值 | 说明 |
|---|---|---|
| `bess.eta_ch` / `eta_dis` | 0.95 / 0.95 | 往返效率约 90%；应取 PCS + 电池 + 变压器的系统 RTE |
| `bess.soc_min` / `soc_max` / `soc0` | 0.1 / 0.95 / 0.5 | 待储能规格书 |
| `bess.soc_isl` | 0.5 | 孤网预留 200 MWh；**对下网电量影响最大**（见第 4 节） |
| `bess.gf_headroom_mw` | 0 | 构网裕度未保留；程序建议 ≥ 最大单台柴发（覆盖 N-1 跳机） |
| `gen.start_soc` / `stop_soc` / `min_run_h` / `t_start_h` | 0.3 / 0.5 / 1 h / 0 | 待柴发技术参数 |
| `grid.t_enter_h` | 300 s | IEEE 1547-2018 §4.10 默认 |
| `template` | `reserve_first__load_following` | 并网时守孤网预留，孤网柴发负荷跟随 |

## 4 结果摘要（v0.23 引擎）

| 指标 | 基准（首年） | 老化对比 |
|---|---|---|
| 光伏发电（削峰后） | 200 958 MWh | 190 151 MWh |
| 负荷（重要 / 非重要） | 75 158 / 78 103 MWh | 同左 |
| 下网电量 | 28 673 MWh | 30 204 MWh |
| 储能放电 / 充电 | 56 222 / 62 296 MWh | 55 285 / 61 257 MWh |
| 弃光（程序 `curtail`） | 70 484 MWh（35%） | 61 319 MWh |
| 柴发电量 / 运行时长 | 187 MWh / 27.9 h | 197 MWh / 29.9 h |
| EENS、切非重要负荷 | 0 | 0 |
| 离网起始 SOC / 裕度 | 0.897 / 0.797 | 0.884 / 0.784 |
| 功率平衡误差、可行域越界、交付包自检 | 1.4×10⁻¹⁴ MW、0、全部通过 | 同左（未导出包） |

## 5 待确认

1. 老化文件名为 `Y5_Degraded`，资料方标注"考虑 10 年老化"，对应年份待确认。
2. 储能系统 RTE、SOC 窗口、孤网预留 `soc_isl`、构网裕度；柴发启停 SOC 与启动时间。
3. 负荷计算书的设计最大负荷（替换 `rated` 暂定值）；P_other 按容量比拆分是简化。
4. 最恶劣离网时刻按净缺额规则选取，未计起始 SOC；需要按引擎结果找最差时刻时用 batch 的事件扫描。
