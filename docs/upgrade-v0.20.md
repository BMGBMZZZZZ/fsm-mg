# 升级到 v0.20（契约版本 2）：输入要求与处理清单

适用：从 v0.19 及以前（契约版本 1）升级的项目，以及所有新建项目。设计依据见 [step1-design.md](step1-design.md) §7.1、§10.1、§10.3、§10.5。

## 1 结论

| # | 变化 | 对旧文件的影响 | 必须做的事 |
|---|---|---|---|
| 1 | case.json 新增**必填**节 `rated`（铭牌额定值） | 不补填直接报错（`/: missing required 'rated'`），无法自动迁移 | 按第 2 节补填并检查 |
| 2 | Pxx 选年默认改为 `outward`（大年取不低于 Pxx 值的最近实际年，小年取不高于 Pxx 值的最近实际年） | 含 P10 场景的批算选年可能改变；P90、P50、TMY、压力场景不变 | 无需操作，按新规则执行（已确认）；按第 3 节核对选年 |
| 3 | batch `package.rated_mw`、导出规格 `rated_mw` 停用 | 写了就报错 | 删除该键，铭牌值改填到 case.json `rated`（batch 可用 `schema migrate --kind batch` 自动删除） |
| 4 | 交付包 elements.json 的 PV / WIND / 负荷 `rated_MW` 改为铭牌值 | 已交付的包与新导出的包 elements.json 不同 | 按第 4 节重新导出并告知第 2 步 |

## 2 铭牌额定值 `rated`（case.json，必填）

### 2.1 格式

```json
"rated": {
  "_note": "铭牌值来源：设备清单 / 接入系统报告 / 负荷计算书（文件名、版本、日期）",
  "pv_mw": 0,
  "wt_mw": 0,
  "load_imp_mw": 0,
  "load_non_mw": 0
}
```

单位 MW，取值 ≥ 0；0 表示该类设备未安装（交付包不登记该元件）。以 `_` 开头的键为注释，程序忽略。

### 2.2 各字段的取值要求

| 字段 | 取值 | 依据（建议） | 不要填 |
|---|---|---|---|
| `pv_mw` | 全部逆变器**交流侧额定有功功率之和**（MWac） | 设备清单、逆变器铭牌 | 组件容量 MWp（容配比 1.1–1.4 时偏大 10%–40%）；并网点限发值（属于 `grid.p_export_max_mw`） |
| `wt_mw` | 风机单机额定功率 × 台数 | 风机铭牌、设备清单 | 单机容量（漏乘台数）；场站限发值 |
| `load_imp_mw` | 重要负荷的**设计最大负荷**（design maximum demand） | 负荷计算书 | 变压器容量、报装容量、合同需量（这些是并网点边界，属于 `grid.p_import_max_mw`） |
| `load_non_mw` | 非重要负荷的设计最大负荷 | 负荷计算书 | 同上 |

口径一致性要求：

1. **曲线与铭牌同一口径**。`profiles` / 气象文件里的 `pv_mw` 必须是交流侧出力（已计入逆变器限幅）；负荷曲线若已乘需要系数、同时系数，`load_*_mw` 也取乘系数后的设计最大负荷。
2. **负荷口径与行业无关**：按项目负荷计算书的"设计最大负荷"填写，不预设数据中心、工业或商业的特定算法。负荷分类（重要 / 非重要）与 `loads` 节、事件中的切负荷口径一致。
3. **来源可追溯**：在 `_note` 中写明铭牌值的出处与版本。

### 2.3 项目早期没有铭牌值时

暂按"曲线最大值向上取整"填写，并在 `_note` 中写明 `暂定，待设备选型后替换`。这样与 v0.19 的结果一致（v0.19 即取曲线最大值）。铭牌值确定后替换并重新导出交付包。

### 2.4 填完后的检查（必做）

```bash
python -m fsm_mg schema validate <case.json>
```

```bash
python -m fsm_mg run <case.json> --out out/check
```

批算时看 `batch_summary.json` 的 `rated_check`，单个 case 看 `out/check/summary.json` 的 `rated_check`：

| 结果 | 含义 | 处理 |
|---|---|---|
| `warnings` 为空 | 各曲线最大值 ≤ 铭牌值（容差 10⁻⁶ MW） | 通过；交付包自检 C04 中这四类一定通过 |
| 有 `warnings`（命令行同时打印 `warning:`） | 曲线超过铭牌值；交付包 C04 可能不通过 | 依次排查：① 光伏曲线是否为直流侧或未限幅；② 单位是否 kW 当 MW；③ 铭牌值是否漏乘台数；④ 负荷曲线与设计最大负荷是否同一口径。改正铭牌或曲线后重跑 |

警告不中断计算，但**带警告的数据不应作为最终交付**。

## 3 Pxx 选年（batch.json）

- 新规则 `outward` 为默认，无需在配置中写 `pxx_pick`。只有需要复现 v0.19 结果时才写 `"pxx_pick": "nearest"`（或声明 `"schema_version": 1`）。
- 每次批算后核对 `batch_summary.json` → `scenarios` → `P10_*` / `P90_*`：

| 字段 | 检查 |
|---|---|
| `year` | 所选实际年 |
| `target_mwh` / `energy_mwh` | 大年 `energy_mwh ≥ target_mwh`，小年 `energy_mwh ≤ target_mwh` |
| `tmy_energy_mwh` | 大年应高于 TMY、小年应低于 TMY |
| `warnings` | 气象年数 < 10，或与 TMY 次序颠倒时出现；出现时在报告中注明，或改用更长的气象记录 |

- 气象数据要求：建议 ≥ 10 年（最好 20 年），每年 365 天（删除 2 月 29 日），光伏、风电、负荷来自**同一年**的同步序列。只有多年气象、负荷只有一条设计曲线时，负荷与气象的相关性会丢失，需在报告中说明。
- `P10_wind` 与 `P10_solar` 选到同一年时两个场景结果相同，可只保留一个或改用 `P10_re`。

## 4 交付包与第 2 步

1. 用 v0.20 重新导出全部交付包（`package` 或带 `package` 块的 `batch`）。所有包的 elements.json 会因铭牌值变化，含 P10 场景的包数据也会变化。
2. 交付包自检必须全部通过（命令返回 0）；C04 不通过时先按 2.4 处理铭牌值警告。
3. 告知第 2 步：契约版本 1 → 2；elements.json 中 PV / WIND / 负荷的 `rated_MW` 为铭牌值，`ext__rated_source = "nameplate"`；balance-output.v1 交付包结构不变。

## 5 新建项目的输入清单

| 输入 | 要求 |
|---|---|
| case.json `rated` | 按第 2 节填写，`_note` 写来源 |
| case.json 其余各节 | 见设计稿 §10.1；上下限以 `fsm_mg/schemas/case.schema.json` 为准 |
| 曲线 / 气象 | 交流侧出力；单位 MW；步长与 `horizon.step_h` 一致；无 NaN / inf |
| batch.json | 场景、事件、模板按设计稿 §9；需要 8760 h 有功功率表时加 `"p_curves": {}`（§9.5） |
| 检查 | `schema validate` 无错误；`rated_check.warnings` 为空；交付包自检全部通过 |
