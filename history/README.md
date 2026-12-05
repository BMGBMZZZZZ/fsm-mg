# 状态机工作与验收交接

从 EL-grid 迁入的状态机用于回放单个电气岛。修改转换条件前，先定位规则号，确认历史试验的输入、提交条件和期望轨迹，再用当前引擎复验。以下路径均可从本仓库访问。程序可以从 [index.json](index.json) 取得相对于仓库根目录的文件名和命令参数。

| 继续做什么 | 从哪里开始 | 已有证据 |
| --- | --- | --- |
| 核对失网、再并网和保护回执的时标 | [原 EMS 回放](ems/README.md) | 24 小时合成输入、秒级事件表、15 分钟与小时电量轨迹。可重建六份历史输出并核对 SHA-256 |
| 追溯计划离网、黑启动、缺证停算的判据 | [阶段一历史报告和原始回单](stage1/README.md) | 16 篇技术文档、23 份 JSON／CSV 凭证。WP0 行为探针、K15 证据、黑启动双轮回单均有来源索引 |
| 在年度源荷和连续事件中检查状态机 | [TR4 工程联调与版本复验](integration/README.md) | 五工况早期联调、S3 停算及修正记录、十工况 270 项指标对照。完整工程输入和运行入口链接到固定版本的算例库 |
| 修改规则或新增测试 | [当前独立引擎的规则覆盖](current/README.md) | 40 行规则逐项记录。三个原样算例共提交 33 次转换，涉及 18 条不同规则，其余 20 条在这三例中未触发，2 条首期禁用 |

## 在其他工具中接续

1. 打开[模型说明](../docs/model.md)和[规则表](../engine/model/transition_rules.json)，按规则号查 `trigger`、`guards`、`commit`、`on_fail`。例如研究孤网接管时，可从 M01 追到同一事件的开关反馈与接管校核。
2. 在[当前回执](current/receipt.json)查该规则被哪些算例实际提交。对未观察到的分支，再查[历史黑启动可达性表](stage1/evidence/blackstart-reachability.csv)、[行为探针](stage1/evidence/baseline-probes.json)和[负向测试](../tests/scenario.test.cjs)。历史表中的适用性判断与实际提交记录分别使用。
3. 在仓库根目录运行下列命令。前三条复核当前代码，第四条校验历史静态凭证，第五条用原 EMS 执行器重新生成结果。运行环境为 Node.js 22+、Python 3.10+。

```sh
python tools/build_model.py --check
node --test
node tools/verify_acceptance.cjs
python -X utf8 history/stage1/verify_evidence.py
node history/ems/verify.cjs
```

宿主历史报告的 234、238、251 项对应不同版本和测试集合，含年度调度、工作台等宿主功能。当前独立引擎有 146 项自动测试，其中 12 项为 V1.9 对照 IEEE 标准的校核与报告（[`tests/ieee.test.cjs`](../tests/ieee.test.cjs)），10 项为 V1.10 的柴发黑启动（[`tests/blackstart_genset.test.cjs`](../tests/blackstart_genset.test.cjs)），10 项为 V1.11 的 F04、机组燃料核减与低负荷时限（[`tests/genset_fuel_f04.test.cjs`](../tests/genset_fuel_f04.test.cjs)），10 项为 V1.12 的 F09 储能接管与共用储油罐（[`tests/storage_takeover_tank.test.cjs`](../tests/storage_takeover_tank.test.cjs)），9 项为 V1.13、V1.14 的两级油箱、输油泵电源与定值区（含自动切区）（[`tests/day_tank_settings.test.cjs`](../tests/day_tank_settings.test.cjs)）。28 项为 V1.15、V1.16 的孤网功率平衡派生动作（[`tests/power_balance.test.cjs`](../tests/power_balance.test.cjs)）。三例覆盖统计仅计原样输入中 `status=committed` 的记录，未计入负向测试构造的事件。三例未触发的 18 条已启用规则由 [合成规则用例](../tests/rules.test.cjs) 各至少实际提交一次，2026-11 的引擎修订见[修订记录](../docs/engine-review.md)。

## 可见的资料缺口

上游详细设计 V1.1、方法说明 V1.0 和上一版规则表的文件名与章节保存在[来源说明](../docs/provenance.md)。本次未找到这三份原件或单独的 AT 专项验收包。工程参数与现场证据的待核项见[历史待确认清单](stage1/reports/open-items.md)。对实际保护切区、同期和暂态性能的判断需结合相应现场证据。
