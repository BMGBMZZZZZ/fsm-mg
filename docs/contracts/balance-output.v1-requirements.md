> 原始需求（用户提供，2026-12-05）。交付包以本文件为准；与状态机的对应和取舍见 docs/step1-design.md §10.5。

# 任务：为“第1步 状态机驱动 8760h 电力电量平衡”增加标准输出数据包 balance-output.v1

## 背景
这是一个 8 步规划工作流的第 1 步。第 2 步（典型运行断面提取）只读取本步的输出：
按运行状态和各电源投运标志分层，层内用 k-medoids 聚类（权重 = 区间时长），
并强制保留极值断面和事件断面。下面所列字段全部必须输出。
项目要通用，不针对 AIDC。本步保持单节点（铜板）模型。

## 本步不做的事
- 不输出母线、馈线、主变、开关位置等任何拓扑信息。
- 不输出无功 Q 或功率因数。
- 不做聚类或断面挑选。
- 不需要逐台机组启停；同类电源按一个等效机组处理。【修改】

## 输出目录结构（每个场景一个目录）
out/<scenario_id>/
  manifest.json   元数据
  elements.json   元件类型登记
  states.json     状态字典
  timeseries.csv  逐区间数据（主体）
  events.csv      事件清单
  snapshots.csv   事件前 / 后快照
  checks.json     自检结果

## 约定
- 单位：功率 MW，能量 MWh，时间以场景起点为 0、单位为分钟，SOC 取 0~1。
- 符号：发电、储能放电、并网点下网为正；负荷以消耗为正。
- 步长与本步计算步长一致。事件把一个步长切开时，允许区间长度不等。
- 每个场景都输出完整的 8760 h，各自一个目录。
- 元件以“类型”为粒度（例如 PV、WIND、ESS、DG、LOAD_IMP、LOAD_NONIMP、GRID），
  type_id 全局唯一，列名中直接使用。
- 场景分两类：
  - 年级（year）：整年换一套气象或负荷序列，如 TMY、大风年、小光年、负荷增长。
  - 窗口级（window）：在某个年级场景里嵌入几天的压力片段，其余小时保持不变，如风光同枯、极热周。
  窗口级场景必须注明基准场景，以及每个窗口的起止和恢复段结束时刻。
  恢复段结束 = 从此刻起，所有列与基准场景逐行相同。

## manifest.json
{
  "schema": "balance-output.v1",
  "scenario_id": "...",
  "scenario_class": "year" | "window",
  "base_scenario_id": null,                   // 窗口级必填，填所嵌入的年级场景 ID；年级填 null
  "windows": [                                // 窗口级必填，年级填 []
    {"window_id": "...", "label": "风光同枯",
     "start_min": 0, "end_min": 0, "recovery_end_min": 0}
  ],
  "pool": "typical" | "stress",
  "probability": 1.0,          // 典型年填 1.0；压力场景填其发生概率或权重
  "horizon_min": 525600,
  "step_min": 60,
  "sign_convention": "gen/discharge/import positive; load positive as consumption",
  "code_version": "<git commit>",
  "input_hashes": {"<输入文件名>": "<sha256>"}
}

## elements.json（每个元件类型一条）
type_id, kind（pv/wind/ess/dg/load/grid）, rated_MW, rated_MVA,
unit_rated_MW（单台容量，静态参数，供后续等效建模）, n_installed（装机台数，静态参数），
load_class（仅负荷：important/non_important），
ess_E_MWh、soc_min、soc_max（仅储能），
pcc_import_limit_MW、pcc_export_limit_MW（仅 GRID）。
同一组场景中，elements.json 的内容必须完全一致。

## states.json
每个状态码一条：code, name, layer（1 = 运行状态，2 = 事件派生）, grid_connected（true/false）, description。
所有场景共用同一份状态码。

## timeseries.csv（每行一个区间）
基础列：
  interval_id, t_start_min, t_end_min, duration_h, state, grid_connected, event_id（无事件留空）
  window_id（区间落在某个窗口或其恢复段内时填该窗口 ID，否则留空；年级场景全部留空）
每个电源类型 X：
  P__X__MW（实际出力）
  on__X（投运标志：1 = 在线，0 = 停运；储能 PCS 在线但功率为 0 时仍填 1）【修改】
  新能源另加：Pavail__X__MW（可用出力）、Pcurt__X__MW（弃电）
每个负荷类型 L：
  Pdem__L__MW（需求）、P__L__MW（实际供电）、Pshed__L__MW（切负荷）
每个储能类型 S：
  P__S__MW（放电为正）、SOC__S、E__S__MWh（区间末）
并网点：
  P__GRID__MW（下网为正）
其他：
  reference_source（维持电压 / 频率的电源 type_id；并网时填 GRID）
  binding（本区间起作用的约束代码，分号分隔，例如
           PCC_IMPORT_LIMIT;PCC_EXPORT_LIMIT;SOC_MIN;SOC_MAX;ESS_P_LIMIT;DG_MIN_LOAD;CURTAIL;SHED）
  P__LOSS__MW（本步内部损耗项，没有则填 0）
  residual_MW = Σ电源P + Σ储能P + P__GRID__MW − Σ负荷P − P__LOSS__MW

## events.csv（每个事件一行）
event_id, type（UNPLANNED_ISLANDING / PLANNED_ISLANDING / N_1 / RECONNECT / BLACKSTART / 其他）,
t_min（可以落在步长内部）, affected（受影响的 type_id，分号分隔）, state_before, state_after

## snapshots.csv（事件前 / 后的零时长断面）
snapshot_id, event_id, kind（PRE = 事件前一刻；POST = 事件后进入稳态的第一时刻）, t_min,
其余列与 timeseries.csv 相同，不含 duration_h。

## checks.json（逐项自检，写明通过与否；任一项不通过视为交付不合格）
- 每个区间 |residual_MW| ≤ 1e-6
- duration_h 合计 = horizon_min / 60
- SOC 在 [soc_min, soc_max] 内
- on__X = 0 时 P__X__MW = 0；|P__X__MW| ≤ rated_MW【修改】
- P__L__MW + Pshed__L__MW = Pdem__L__MW；P__X__MW + Pcurt__X__MW = Pavail__X__MW
- grid_connected = false 的区间里 P__GRID__MW = 0，且 reference_source 不为 GRID
- reference_source 对应电源在该区间 on = 1【修改】
- 所有 event_id 都能在 events.csv 中找到
- 窗口级场景：窗口和恢复段以外的区间，与基准场景逐行一致（容差 1e-6）
- 窗口级场景：recovery_end_min ≥ end_min，各窗口不重叠

## 交付顺序
1. 先用一周的合成数据输出一个完整样例包（典型年、一个窗口级压力场景各一个），用于第 2 步联调。
2. 再输出全部场景的全年 8760 h 结果。