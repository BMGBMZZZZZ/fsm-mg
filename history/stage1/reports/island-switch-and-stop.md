# A1 单岛开关与 G1 默认停算

> 历史文档，来源为 `阶段一/工程/交付/A1单岛开关与G1默认停算.md`。以下命令按原工程目录执行。

## A1 单岛开关

1# 冻结年度台账和“复现基线”方案共有三个开关。`SIM-PCC` 是公网接口，已由 A2/G6 校核。`SIM-TIE35` 初始合位和 `SIM-TIE10` 初始分位均为锁定母联。当前台账中可执行 A1 单岛开关检修的对象数为 0。阶段一固定单岛并锁定 X05/X06。年度台账[^src1] · 阶段一计划[^src2]

接入开关检修需要在单岛台账中确认一台非 PCC 通路、非母联的开关，并记录其初始位置、连接范围和实际操作反馈。全停使用同一检修票据的 X01 退出和 X04 清票。恢复合闸需独立提交带许可及实际位置的 X02，受开关剩余退出票据约束。有源荷通断影响时，需要对应设备的实际反馈供核账。冻结开关规则[^src3]

## G1 默认停算

1# 标准入口使用 1 月 1 日 00:30 生效的 C1 硬上限冲突复验默认 `stop`。省略 G1 条目时，调度返回 `unresolved` 与原始原因码 `STORAGE_SCHEDULED_ENERGY_OUTSIDE_RANGE`，保留 30 分钟已核前缀。首小时标为部分核验，后续小时均为未核且需求量留空。约束日志将冲突归到 `C1-IMPOSSIBLE`。显式 G1 `stop` 用例得到相同的停算时刻和原因码。[默认停算验收](../evidence/default-stop.json) · [默认停算日志](../evidence/default-stop-log.csv) · 显式停算状态[^src4]

从 `阶段一/工程` 使用新结果目录复算。

```powershell
node tools/check_g1_default_stop.cjs "results/g1_default_next"
```

[^src1]: 原 EL-grid 路径 `EMS调度参考包_20261120/年度参考/年度虚拟核账摘要.json`。

[^src2]: 原 EL-grid 路径 `阶段一/阶段一_Codex工作方案与计划提示词_V2_可配置.md`。

[^src3]: 原 EL-grid 路径 `EMS调度参考包_20261120/算例/运行依赖/island-layers.cjs`。

[^src4]: 原 EL-grid 路径 `阶段一/工程/results/wp1b_storage_annual_02/infeasible/status.json`。
