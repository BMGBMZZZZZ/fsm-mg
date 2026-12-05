# 来源、版本与复验

本仓库的可执行基线取自 EL-grid 的 `phase1_v2/engine`。下表的来源路径均相对于 EL-grid 根目录。仓库中的链接可直接打开对应文件。

## 模型和软件的版本

| 对象 | 版本或来源 | 对应内容 |
| --- | --- | --- |
| 岛级模型和规则 | 当前为 TR4 V1.17，2026-12-05 | [SCXML](../engine/model/TR4_V1_17.scxml)与[规则表](../engine/model/transition_rules.json)由 V1.2 逐版修订至 V1.13，改动见[引擎修订记录](engine-review.md)第 4 节、[对照 IEEE 标准的差距分析](ieee-alignment.md)和规则表 `revision_notes`。标准依据含 GB/T 33589-2026、GB/T 47850-2026，以及 V1.9 对照的 IEEE Std 2030.7-2017、IEEE Std 2030.8-2018、IEEE Std 1547.4-2011、IEEE Std 2030.9-2019（原文均已读）。三项 SHA-256 记录在[完整性清单](../engine/core/model_integrity.cjs) |
| 岛级模型和规则（上一版） | TR4 V1.2，2026-11-18 | 原件保存在 [EMS 参考包运行依赖](../history/ems/算例/运行依赖/)，SCXML 与规则表的 SHA-256 分别为 `6442126d…effa68`、`b46d1130…a373`，与原 EMS 参考包、阶段一归档和 V2 引擎字节一致 |
| 早期 EMS 参考包 | `EMS调度参考包_20261120/算例/运行依赖/` | 原始单岛回放、准稳态与 EMS 封装、定值区管理。装置切区请求、生效与收讫属于该封装层 |
| 阶段一工程及归档 | `阶段一/工程/扩展/`、`归档/阶段一/软件/阶段一/工程/扩展/版本记录.md` | v1.0 保留扩展补丁。v1.1 归档记录了预编译与严格双模式、检查点和断点恢复的演进 |
| 独立运行时 | `phase1_v2/engine/`，引擎 2.0.0 | [回放入口](../engine/core/state_machine.cjs)及其依赖含设备分层、能量核账、黑启动、接管校核、潮流与短路方式索引。迁入时 16 个文件均保留原字节。V1.9 新增 `ieee_checks.cjs` 与 `ieee_report.cjs`。2026-11 修订和 V1.3～V1.9 改动了其中 `state_machine.cjs`、`layers.cjs`、`blackstart.cjs`、`model_integrity.cjs` 与模型加载路径，见[引擎修订记录](engine-review.md) |
| 阶段一宿主 | `phase1_v2/elgrid_phase1/`、`phase1_v2/engine/runner.cjs` | 2.2.0 对应上层工作台与 Python 包。年调度、优化、批量工况和工程项目文件由宿主管理 |

上游的详细设计 V1.1、方法说明 V1.0 和上一版规则表在当前 EL-grid 目录中仅见文件名引用。具体名称及章节可从规则表的 `sources` 与各规则的 `refs` 查到。

## 算例来源

| 仓库输入 | EL-grid 来源 | 整理方式 |
| --- | --- | --- |
| [15 分钟桥接](../examples/grid-loss-bridge.json) | `EMS调度参考包_20261120/算例/运行依赖/场景_失网柴发桥接.json` | 沿用原合成状态机场景 |
| [24 小时回放](../examples/ems-day.json) | `EMS调度参考包_20261120/算例/输入.json` | 原包标注 `synthetic`。提取 `scenario` 对象，直接回放，保留原始事件时刻与源荷输入 |
| [黑启动](../examples/blackstart.json) | `阶段一/工程/scenarios/blackstart_case.cjs`、`阶段一/工程/tests/wp6_blackstart_case.test.cjs` | 保留三步及反馈次序，用合成设备和功率重建 12 分钟算例，时间从 0 开始。V1.5 按 GB/T 47850-2026 第 4.3 条补 `soc.bs = 0.2`，即 (minMWh + budgetMWh)/baseMWh，使预留恰为黑启动能量预算 |
| [对照 IEEE 标准的离网与再并网](../examples/ieee-islanding-cycle.json) | 无，V1.9 新建 | 60 分钟合成算例，手算过程见[差距分析](ieee-alignment.md)第 8 节 |
| [柴发黑启动](../examples/blackstart-genset.json) | 无，V1.10 新建 | 25 分钟合成算例，手算过程见[差距分析](ieee-alignment.md)第 9 节 |
| [柴发直接接替参考后交还储能](../examples/genset-handover.json) | 无，V1.11 新建 | 40 分钟合成算例，手算过程见[差距分析](ieee-alignment.md)第 10 节 |
| [共用储油罐油尽后储能构网接管](../examples/shared-tank-takeover.json) | 无，V1.12 新建 | 45 分钟合成算例，手算过程见[差距分析](ieee-alignment.md)第 11 节 |
| [两级油箱、储能接管与定值区切换](../examples/day-tank-endurance.json) | 无，V1.13 新建 | 90 分钟合成算例，手算过程见[差距分析](ieee-alignment.md)第 12 节 |
| [孤网功率平衡的派生动作](../examples/island-power-balance.json) | 无，V1.15 新建，V1.16、V1.17 扩充 | 120 分钟合成算例，手算过程见[差距分析](ieee-alignment.md)第 14 节 |

旧版验收记录可在 `阶段一/工程/交付/` 的《A1单岛开关与G1默认停算》《A2与G6失网恢复验收》《WP8_黑启动断面合成验收》中查阅。实际项目的 S0～S7 年度工况、场址曲线、现场拓扑及计算结果保存在工程目录。

## 变更后如何复验

1. 修改模型时先核对 SCXML 与规则表。SCXML 使用 W3C SCXML 1.0 表示法，解释器实现当前冻结模型用到的元素与单一命名事件。支持的元素、守卫和动作可在[执行器](../engine/model/scxml_model.cjs)中核对。标准原文见 [W3C SCXML 1.0](https://www.w3.org/TR/scxml/)。
2. 执行 `python tools/build_model.py --check`，从 XML 生成预编译视图与严格执行器使用的语法树进行比对。确需更新生成物时执行 `python tools/build_model.py --write`，审查 XML、规则表及生成物的差异。
3. 冻结新版本时同步审查[文件完整性清单](../engine/core/model_integrity.cjs)中的三项 SHA-256。Git 按原始字节检出引擎文件，保留冻结文件的行尾。
4. 在仓库根目录执行 `node --test`。测试分别检查已知转换时刻、并离网驻留时间、电量、证据不足停步、黑启动失败回退、CLI 退出码及三组输入在两种执行模式下完整结果相同。
