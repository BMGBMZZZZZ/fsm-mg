# 压力场景断面补足验收

> 历史文档，来源为 `阶段一/工程/交付/压力场景断面补足验收.md`。以下命令按原工程目录执行。

复用 23 条已核满全年的压力场景及其原始准稳态区间。保留原有 295 个断面、极值标签和聚类权重，新增 59 个边界断面和 30 个代表断面，共 384 个。原先低于下限的 16 个池均补到参考范围，全库每池 15–24 个。 新增断面库[^src1] · [逐池验收](../evidence/pressure-coverage.json)

| 项目 | 增补前 | 增补后 |
| --- | ---: | ---: |
| 完整年度压力场景池 | 23 | 23 |
| 断面数量 | 295 | 384 |
| 各池最少至最多断面数 | 8–19 | 15–24 |
| 低于 15 个断面的池 | 16 | 0 |
| 同一组 4,600 个抽查区间的边际范围越界数 | 466 | 0 |
| 同一组抽查区间的单池最大越界比例 | 38% | 0% |

## 选点与校验

先按运行模式、F 层、检修设备和 G7 所选状态字段分层，依据原规则保留极值和时长加权聚类代表。随后从各层的准确边界区间中优先选取能扩展现有指标范围的区间。仍少于下限时，从已核区间中选取与已有断面有物理量差异的点。此时使用各指标层内量程归一化近邻距离，并按区间时长加权，避免仅按时间抽取重复工况。新增断面沿用实际区间的源荷注入、设备状态和 SOC，两端点均可回溯。

增补后从各池未选区间按固定种子抽取 200 个，旧库和新库均用同一组区间比较。旧报告的 42% 来自旧库自己的抽样。此次越界比例描述本批轨迹的逐层、逐指标边际范围，阶段二仍需检验分指标联合工况和网侧可行性。

独立校验逐个复算了全部 384 个区间的起止分钟、负荷、光伏、PCC、柴发和储能功率及储能两端 SOC，检查了新增断面的物理量去重和原聚类权重。两个独立输出目录的断面 JSON、CSV 和候选清单哈希逐项一致。 [现场复算接口](stage2-interface.md)

## 复算

从 `阶段一/工程` 运行，使用新的输出目录：

```powershell
node cli.cjs sections "results/wp6_pressure_annual_01" --out "results/wp8_pressure_coverage_next"
node cli.cjs sections "results/wp6_pressure_annual_01" --out "results/wp8_pressure_coverage_replay"
node tools/check_pressure_sections.cjs "results/wp8_pressure_coverage_next" "results/wp6_pressure_annual_01" "results/wp8_pressure_coverage_replay"
node --test tests/wp7_wp8_audit_sections.test.cjs
```

[^src1]: 原 EL-grid 路径 `阶段一/工程/results/wp8_pressure_coverage_02/section_library.json`。
