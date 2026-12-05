# fsm-mg

EL-grid 的单岛微电网状态机。给定初始接线、设备状态、功率和带时标的事件，回放电气岛在并网（G）、孤网（I）、失电（D）和黑启动（B）之间的转换。每次回放输出事件轨迹、设备状态、供电量与缺供量，并标出证据可以支持的最后一分钟。

当前基线为 TR4 岛级模型 V1.8（2026-12-01，由 V1.2 逐版修订）和源自 EL-grid 阶段一 2.0.0 引擎的单岛运行时。适用于离线方案推演、EMS 接口联调及电力电量核账。潮流、短路和保护专业可用结果中的断面索引对接各自的工程模型。

继续开发时，可先读[历史工作与验收交接](history/README.md)。自动化工具可直接读取 [history/index.json](history/index.json)，定位原始报告、验收凭证、当前规则覆盖和复验命令。

## 在 Windows 上运行第一个算例

安装 Node.js 22 或更高版本，在仓库根目录打开 PowerShell。运行算例仅需 Node.js 自带模块。

```powershell
node bin/fsm-mg.cjs examples/grid-loss-bridge.json --output bridge.result.json
$r = Get-Content -Raw -Encoding UTF8 bridge.result.json | ConvertFrom-Json
$r | Select-Object status, throughMin
$r.transitions | Select-Object timeMin, rule, status
```

预期结果为 `completed`，覆盖 15 分钟。第 4 分钟失网后储能接管，第 12 分钟柴发带载，终态为 I。该算例供电 0.30 MWh，物理缺供量为 0。省略 `--output` 可直接读取标准输出，重复写文件时请指定新的结果文件名。

## 三个可复跑的合成算例

| 输入 | 物理过程 | 可核对的结果 |
| --- | --- | --- |
| [失网后由储能桥接柴发](examples/grid-loss-bridge.json) | 15 分钟，G → I | 电网、储能放电和柴油分别供给 0.08、0.19、0.03 MWh |
| [全天失网与恢复并网](examples/ems-day.json) | 24 小时，G → I → G | 第 20.5 分钟再并网，共 105 个积分区间，孤网累计 0.275 小时 |
| [三步黑启动](examples/blackstart.json) | 12 分钟，G → D → B → I → G | 第 2 分钟进入黑启动，第 5.5 分钟通过末步校核，第 11 分钟复网 |

命令行默认使用预编译表达式。添加 `--strict` 可使用严格执行器，按冻结语法树逐项解释。退出码 0 表示回放完成，2 表示事件未决并返回已核轨迹，1 表示输入、模型校验或读写出错。引用模块时可用 `const { runScenario } = require('./')`，调用 `runScenario(scenario, { strictScxml: true })` 可返回同一结果结构。

## 自治闭环与全年电力电量平衡（V1.9）

不写事件也能推演：给出源荷曲线、设备参数和 EMS 策略，由设备响应模型与规则型 EMS 在每个时刻向状态机下发反馈和调度指令，守卫照常裁决。每个区间做有功平衡，全程流式做自洽核验，并按小时、日、月汇总电量与指标。

```powershell
node bin/fsm-mg.cjs examples/auto-grid-tied-year.json --output year.result.json --hourly-csv year.csv
```

| 输入 | 工况 | 可核对的结果 |
| --- | --- | --- |
| [验算案例](examples/auto-verify-2h.json) | 纯离网 2 h，按 SOC 预测提前启机 | 第 18.9 分钟启机、第 24.9 分钟带载；柴发 1.585 MWh（手算过程见文档第 6 节） |
| [并离网冬季压力工况](examples/auto-grid-tied-stress.json) | 4 天，长短两次停电，其间黑启动储能退出 | M01 → M04 → M03 → M07 → M08 → M04 |
| [纯离网月度](examples/auto-off-grid-month.json) | 30 天，柴发欠配置，检修，黑启动首次失败 | 4 次受控停机均经黑启动恢复 |
| [并网全年](examples/auto-grid-tied-year.json) | 8760 h，停电、计划离网、检修 | 约 5 s；核验通过；必保负荷缺供为 0 |

退出码 0 表示完成且核验通过，2 表示未决，3 表示核验失败。输入格式、参数默认值、指标定义、核验项、假设与限制见[自治闭环说明](docs/autonomy.md)。随机压力测试可用 `node tools/fuzz_autonomy.cjs <起始种子> <个数> [--days N]`，方法与已修复问题见该文档第 11 节。柴发黑启动、计划停运与严格下网限值见第 12 节，示例 `examples/auto-off-grid-genset-bs.json`。

## 查模型与维护

- [模型说明](docs/model.md)按 G/I/D/B 和 M/F/U/X/L 五层解释 39 条规则、16 个守卫及主要输入输出字段。
- [SCXML 源模型](engine/model/TR4_V1_8.scxml)定义岛级转换，逐条提交条件和首期启用范围见[转换规则表](engine/model/transition_rules.json)。
- [来源与版本](docs/provenance.md)列出 EL-grid 中的对应位置、历史实现与本仓库的关系、示例取材和复验办法。
- [自治闭环说明](docs/autonomy.md)给出 V1.9 闭环推演的架构、输入输出、验算案例和适用范围。
- [引擎修订记录](docs/engine-review.md)列出 2026-11 修复的 9 项问题、V1.3～V1.8 模型修订及其标准依据、复现条件和回归测试。

```powershell
node --test
python tools/build_model.py --check
```

第二条命令需要 Python 3.10 或更高版本，从 XML 重建执行器读取的语法树并逐字节校验。正常运行算例无需 Python。
