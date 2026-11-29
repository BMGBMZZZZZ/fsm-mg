# 阶段一状态机历史工作与验收

阶段一宿主用冻结的 TR4 V1.2 状态机完成年度电力电量平衡、状态审计和断面交接。本目录保存 16 篇历史技术文档和 23 份原始 JSON／CSV 凭证。历史回单中的时间、测试数量和结果对应其注明的版本。当前独立运行时的命令见[仓库首页](../../README.md)。

## 按任务查阅

| 任务 | 历史结果与适用范围 | 报告与凭证 |
| --- | --- | --- |
| 核对冻结基线 | 34 份冻结文件匹配，24 小时回放的六个输出逐字节相同。独立年度 demo 与 1# 合成年度分别对照 | [WP0 报告](reports/baseline.md) · [复跑回单](evidence/reference-replay.json) · [行为探针](evidence/baseline-probes.json) |
| 检查缺证停算 | C1 硬约束冲突时，默认 G1 停在第 30 分钟并保留已核前缀 | [A1/G1 报告](reports/island-switch-and-stop.md) · [回单](evidence/default-stop.json) |
| 区分计划离网、非计划失网和直接失电 | 计划离网采用 K15 专用证据。A2/G6 例分别覆盖 M01/M04 和 M03/M06 | [K15 证据接口](reports/planned-islanding.md) · [A2/G6 结果](reports/outage-recovery.md) · [K15 输入](evidence/planned-evidence.json) |
| 核对三步黑启动 | 两轮 8,760 小时回放的输入、结果及已核区间哈希一致。B 态 3.5 分钟，分成 6 个正时长区间。首步缺动态许可时停步，末步明确失败时退回 D | [专项报告](reports/blackstart.md) · [回单](evidence/blackstart.json) · [可达性表](evidence/blackstart-reachability.csv) · [驻留表](evidence/blackstart-dwell.csv) |
| 检查状态审计与阶段二断面 | WP7/8 的 6 条合成轨迹抽取 56 个断面，复查 21 组同刻事件。63 个审计条目含规则及设备状态，规则表共 39 条 | [审计方法与结果](reports/state-and-sections.md) · [验收回单](evidence/state-audit-sections.json) · [阶段二接口](reports/stage2-interface.md) |
| 追踪柴发与参考源切换 | 涵盖容量不足、经济及预测启动。S9 主方案以 20 个合成子年检验启机失败、孤网参考退出与 F03 接管 | [柴发策略](reports/diesel-commitment.md) · [S9 专项](reports/s9-stress.md) |
| 查看历史版本与未决项 | 工程 V2.1 的 234 项、校审整改的 238 项加分次专项、标准归档 v1.1 的 251 项，分别有独立统计范围和测试入口 | [总验收](reports/total-acceptance.md) · [最终回归凭证](evidence/final-regression.json) · [归档回归实测](reports/v1-1-regression.md) · [待现场确认](reports/open-items.md) |

## 其他工具如何读取

[sources.json](sources.json) 中的 `file` 相对于本目录，`el_grid_source` 相对于原 EL-grid 根目录。`source_sha256` 是原文件的字节哈希。`original_bytes` 表示直接保存的证据。历史报告采用 `text_with_relocated_references`，保留原文内容并加注来源，迁移了本包内的链接，原工程中的其他引用用脚注列出。

在仓库根目录执行以下命令可校验 23 份原始凭证及双轮黑启动的三组哈希。复跑原文中的年度、压力和宿主测试命令需使用相应版本的阶段一工程。独立仓库的三个合成算例支持直接复跑，其中黑启动短例采用新的时间原点。

```sh
python history/stage1/verify_evidence.py
```
