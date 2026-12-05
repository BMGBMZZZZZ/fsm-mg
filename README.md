# fsm-mg

EL-grid 的单岛微电网状态机。给定初始接线、设备状态、功率和带时标的事件，回放电气岛在并网（G）、孤网（I）、失电（D）和黑启动（B）之间的转换。每次回放输出事件轨迹、设备状态、供电量与缺供量，并标出证据可以支持的最后一分钟。

当前基线为 TR4 岛级模型 V1.18（2026-12-05，由 V1.2 逐版修订）和源自 EL-grid 阶段一 2.0.0 引擎的单岛运行时。适用于离线方案推演、EMS 接口联调及电力电量核账。潮流、短路和保护专业可用结果中的断面索引对接各自的工程模型。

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

## 九个可复跑的合成算例

| 输入 | 物理过程 | 可核对的结果 |
| --- | --- | --- |
| [失网后由储能桥接柴发](examples/grid-loss-bridge.json) | 15 分钟，G → I | 电网、储能放电和柴油分别供给 0.08、0.19、0.03 MWh |
| [全天失网与恢复并网](examples/ems-day.json) | 24 小时，G → I → G | 第 20.5 分钟再并网，共 105 个积分区间，孤网累计 0.275 小时 |
| [三步黑启动](examples/blackstart.json) | 12 分钟，G → D → B → I → G | 第 2 分钟进入黑启动，第 5.5 分钟通过末步校核，第 11 分钟复网 |
| [对照 IEEE 标准的离网与再并网](examples/ieee-islanding-cycle.json) | 60 分钟，G → I → G | 第 20 分钟失网并按预案切除可切负荷，第 50 分钟同期合闸；供电 0.625 MWh，缺供 0.2333 MWh，SAIFI 0.8 次／户，SAIDI 28 min／户 |
| [柴发黑启动](examples/blackstart-genset.json) | 25 分钟，G → D → B → I → G | 第 1 分钟失网全停，第 2 分钟选定柴发为黑启动电源，第 5 分钟合闸带空母线，第 7 分钟转为柴发作参考的孤网，第 20 分钟同期并网；柴油供电 0.165 MWh，缺供 0.0733 MWh |
| [柴发直接接替参考后交还储能](examples/genset-handover.json) | 40 分钟，I 内 IE → IG → IEG → IE | 第 10 分钟同期待并的柴发按 F04 合闸并接替参考，第 25 分钟储能切回构网，第 28 分钟柴发分闸退出；耗油 57.8 L，低于最小稳定负荷运行 3 min |
| [共用储油罐油尽后储能构网接管](examples/shared-tank-takeover.json) | 45 分钟，I 内 IG → IE | 两台柴发共用储油罐，第 15 分钟低油量留痕，第 30 分钟油尽同时跳闸，储能按 F09 构网接管 0.7 MW，无失电；耗油 116 L |
| [两级油箱、储能接管与定值区切换](examples/day-tank-endurance.json) | 90 分钟，I 内 IG → IEG → IE | 第 30 分钟储油罐用尽，机组改用日用油箱；第 60 分钟参考机组断油，储能按 F09 接管，定值区 2 min 后切换；第 75 分钟第二台机组断油；无失电 |
| [孤网功率平衡的派生动作](examples/island-power-balance.json) | 120 分钟，I 内 IEG → IE → IEG | 储能充电到上限后机组降到最小出力；第 25.3 分钟储能充满，机组过保护条件后退出并弃光；第 60 分钟负荷超过储能放电上限，切一级负荷并起动机组，第 62 分钟并机并带基荷，第 63 分钟恢复负荷 |

第四个算例启用了 V1.9 的再并网同期、孤网备用、应急调度指令预案和保护定值区校核。加 `--ieee-report <文件>` 可另存一份按 IEEE Std 2030.7、2030.8、2030.9 和 1547.4 口径整理的报告，含调度模式时间线、过渡用时和可靠性指标。

命令行默认使用预编译表达式。添加 `--strict` 可使用严格执行器，按冻结语法树逐项解释。退出码 0 表示回放完成，2 表示事件未决并返回已核轨迹，1 表示输入、模型校验或读写出错。引用模块时可用 `const { runScenario } = require('./')`，调用 `runScenario(scenario, { strictScxml: true })` 可返回同一结果结构。

## 查模型与维护

- [模型说明](docs/model.md)按 G/I/D/B 和 M/F/U/X/L 五层解释 40 条规则、16 个守卫及主要输入输出字段。
- [SCXML 源模型](engine/model/TR4_V1_18.scxml)定义岛级转换，逐条提交条件和首期启用范围见[转换规则表](engine/model/transition_rules.json)。
- [来源与版本](docs/provenance.md)列出 EL-grid 中的对应位置、历史实现与本仓库的关系、示例取材和复验办法。
- [引擎修订记录](docs/engine-review.md)列出 2026-11 修复的 9 项问题、V1.3～V1.8 模型修订及其标准依据、复现条件和回归测试。
- [待办清单](docs/backlog.md)列出 V1.18 归档时仍需完善的事项和待确认的默认值。
- [对照 IEEE 标准的差距分析](docs/ieee-alignment.md)列出 V1.9～V1.18 对四份 IEEE 微电网标准的逐条对照、新增参数与输出、算法假设、与国标的差异和验算案例。

```powershell
node --test
python tools/build_model.py --check
```

第二条命令需要 Python 3.10 或更高版本，从 XML 重建执行器读取的语法树并逐字节校验。正常运行算例无需 Python。
