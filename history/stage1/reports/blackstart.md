# 黑启动断面合成验收

> 历史文档，来源为 `阶段一/工程/交付/WP8_黑启动断面合成验收.md`。以下命令按原工程目录执行。

1# 合成年度完成 8,760 小时核账，生成一个独立结果池。池内 16 个断面含 4 个具备正时长的 B/BS 断面。黑启动实际核账区间共 6 段、3.5 分钟，状态审计零异常。交流功率平衡最大残差为 1.99×10⁻¹⁴ MW，全年物理缺供与考核缺供均为 34.404743 MWh。缺供量包括失网、分步恢复和复网后的逐组复载等待。 [年度验收记录](../evidence/blackstart.json) · 年度核账摘要[^src1]

## 合成输入和动作

沿用已确认的 `1#+DG 三步黑启动` 方案、1# 年度分组负荷和分源光伏曲线。以开年后的相对分钟计，第 600 分钟模拟公网失电，快切不可用，PCC 及各本地电源离线均有独立合成反馈。指定 PCS-A 的黑启动能量预算为 10 MWh，SOC 保护阈值为 20%。第 601 分钟提交合成 K11 前置许可并进入 B。第一步带 0.1 MW 交流辅电，第二步恢复 `SIM-LD1-A` 必保组，并按该组占本站需求的比例分摊当时的有功损耗。第三步接续 PV-A。三步保持分别为 30、30、60 秒，保留原步序的动作时限和必需的核验许可。

已提交转换依次为 `M03@600 → M07@601 → M08@604.5 → M04@610`。三步在第 602、603、604.5 分钟分别通过规定的保持与检查。末步核验明确提交本地参考和稳态带载许可，退出 B 后由 PCS-A 担任孤网参考。复网时逐项提交路径、操作、接地和同期许可及开关合位。事件事实和许可统一标记为 `synthetic_feedback`。 合成场景实现[^src2] · 状态审计[^src3]

## B/BS 断面

| 已核区间 min | 阶段 | PCS-A MW | PV-A MW | 已供负荷 MW |
| --- | --- | ---: | ---: | ---: |
| 601–601.5 | 进入步序，等待建压反馈 | 0 | 0 | 0 |
| 601.5–602 | PCS 建压与保持 | 0.100 | 0 | 0 |
| 602.5–603 | PCS 恢复必保组 | 5.154 | 0 | 4.948 |
| 603.5–604.5 | PV 接续并给 PCS 充电 | −22.800 | 27.954 | 4.948 |

各断面 PCC 为 0 MW。PCS 交流侧采用放电为正、充电为负。断面的时刻、分设备出力和负荷注入按原始物理区间逐一复算，引用独立区间文件的 SHA-256。B/BS 属于黑启动专项复核入口，其 `n1_overlay.eligible` 为 `false`。 断面 JSON[^src4] · 断面 CSV[^src5]

## 失效对照

| 合成对照 | 已核终点 | 实际守卫行为 |
| --- | ---: | --- |
| 首步缺动态许可 | 602 min | 保留 1 分钟 B/BS 前缀，按 `UNKNOWN_DYNAMIC_PERMIT` 停算，未提交 M08、M09 |
| 末步明确潮流失败 | 612 min（对照观察截止） | 604.5 min 提交 M09，从 B 返回 D。末步记录 `STEP_POWERFLOW_FAILED`，此后维持 D 至观察截止 |

回归验收使用冻结状态机、功率与能量账本。步骤潮流和动态许可由合成事实给出，现场网络、保护及动态校核由对应专项结果提供。

## 复算

从 `阶段一/工程` 运行，指定新的输出目录。

```powershell
node tools/check_blackstart_annual.cjs results/phase1_blackstart_next
node --test tests/wp6_blackstart_case.test.cjs
```

两次全年计算的引擎输入、年度引擎结果及已核区间哈希一致。 [首次验收](../evidence/blackstart-first.json) · [复跑验收](../evidence/blackstart.json)

[^src1]: 原 EL-grid 路径 `阶段一/工程/results/phase1_blackstart_acceptance_02/annual/annual_summary.json`。

[^src2]: 原 EL-grid 路径 `阶段一/工程/scenarios/blackstart_case.cjs`。

[^src3]: 原 EL-grid 路径 `阶段一/工程/results/phase1_blackstart_acceptance_02/state_audit.json`。

[^src4]: 原 EL-grid 路径 `阶段一/工程/results/phase1_blackstart_acceptance_02/section_library.json`。

[^src5]: 原 EL-grid 路径 `阶段一/工程/results/phase1_blackstart_acceptance_02/section_library.csv`。
