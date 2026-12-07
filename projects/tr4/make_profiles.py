"""TR4 项目资料 → fsm-mg 标准输入（profiles CSV + 最恶劣离网时刻），不改动程序。

输入
  --pv     PVsyst 8.x 逐时导出 CSV（列 日期, GlobInc, E_Grid, EOutInv, IL_Pmax, T_Amb；E_Grid 单位 kW，交流并网侧）
  --load   负荷 8760 CSV（列 timestamp, P_load_kw, P_motor_1_kw, P_motor_2_kw, P_other_kw, day_type, ...）
  --out    输出 profiles CSV（列 pv_mw, wt_mw, load_imp_mw, load_non_mw，MW，每行 1 h，8760 行）
参数（默认值即本项目已确认取值）
  --pv-cap-mw     光伏并网限值（MWac），曲线按此削峰；默认 104
  --other-imp     P_other 中重要负荷占比；默认 6/20（重要 2×3 MVA，非重要 2×7 MVA，按容量比）
  --isl-dur-h     离网事件时长；默认 24
  --isl-start-hod 离网事件起始时刻（时）；默认 18
输出（stdout，JSON）：各曲线最大值、电量、削峰电量、最恶劣离网起始小时 t_h（供 case.json events）
假设
  1. PVsyst 夜间 E_Grid < 0（逆变器夜间自耗，约 −1.92 kW）置 0：程序要求 pv_mw ≥ 0；Y1 全年合计约 8.5 MWh（占发电量 < 0.005%），在平衡层忽略。
  2. PVsyst 年份 1990（合成 TMY，365 天）与负荷 2026 按小时序号对齐；两者均为当地时间、区间起点时标。
  3. 电动机负荷全部为重要负荷；P_other 按 --other-imp 拆分为重要 / 非重要。
  4. 最恶劣离网时刻：所有 --isl-start-hod 起点中，离网窗口内净缺额电量 Σ max(0, 负荷 − 光伏) 最大者（确定性规则，
     未计入起始 SOC 的影响；如需按引擎结果找最差时刻，用 batch 的事件扫描）。
适用范围：小时级 8760 序列；单一光伏 / 负荷文件。
"""
from __future__ import annotations

import argparse
import csv
import json
import sys


def read_pvsyst(path: str) -> list[float]:
    """E_Grid (kW) → MW，按出现顺序；只取 dd/mm/yy hh:mm 数据行。"""
    out = []
    with open(path, encoding="utf-8-sig") as f:
        for r in csv.reader(f):
            if len(r) >= 3 and len(r[0]) >= 14 and r[0][2] == "/" and r[0][5] == "/":
                out.append(float(r[2]) / 1000.0)
    return out


def read_load(path: str) -> list[dict]:
    with open(path, encoding="utf-8-sig") as f:
        return list(csv.DictReader(f))


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--pv", required=True)
    ap.add_argument("--load", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--pv-cap-mw", type=float, default=104.0)
    ap.add_argument("--other-imp", type=float, default=6.0 / 20.0)
    ap.add_argument("--isl-dur-h", type=int, default=24)
    ap.add_argument("--isl-start-hod", type=int, default=18)
    a = ap.parse_args(argv)

    pv_raw = read_pvsyst(a.pv)
    ld = read_load(a.load)
    if len(pv_raw) != 8760 or len(ld) != 8760:
        sys.exit(f"expected 8760 rows, got pv={len(pv_raw)} load={len(ld)}")

    pv, imp, non = [], [], []
    clip = neg = 0.0
    for p, r in zip(pv_raw, ld):
        if p < 0:
            neg += -p
            p = 0.0
        if p > a.pv_cap_mw:
            clip += p - a.pv_cap_mw
            p = a.pv_cap_mw
        m = (float(r["P_motor_1_kw"]) + float(r["P_motor_2_kw"])) / 1000.0
        o = float(r["P_other_kw"]) / 1000.0
        tot = float(r["P_load_kw"]) / 1000.0
        if abs(m + o - tot) > 1e-6:
            sys.exit(f"{r['timestamp']}: motor_1 + motor_2 + other != P_load")
        pv.append(p)
        imp.append(m + o * a.other_imp)
        non.append(o * (1.0 - a.other_imp))

    with open(a.out, "w", newline="") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(["pv_mw", "wt_mw", "load_imp_mw", "load_non_mw"])
        for p, i, n in zip(pv, imp, non):
            w.writerow([f"{p:.4f}", "0", f"{i:.4f}", f"{n:.4f}"])

    # worst islanding start: max net-deficit energy over the window, starts at isl_start_hod
    best = None
    for t in range(a.isl_start_hod, 8760 - a.isl_dur_h + 1, 24):
        e = sum(max(0.0, imp[k] + non[k] - pv[k]) for k in range(t, t + a.isl_dur_h))
        if best is None or e > best[1]:
            best = (t, e)
    t_w = best[0]
    print(json.dumps({
        "rows": 8760,
        "pv_max_mw": round(max(pv), 4), "pv_mwh": round(sum(pv), 1),
        "pv_clipped_mwh": round(clip, 1), "pv_night_negative_mwh": round(neg, 3),
        "load_imp_max_mw": round(max(imp), 4), "load_non_max_mw": round(max(non), 4),
        "load_total_max_mw": round(max(i + n for i, n in zip(imp, non)), 4),
        "load_imp_mwh": round(sum(imp), 1), "load_non_mwh": round(sum(non), 1),
        "worst_islanding": {"t_h": t_w, "timestamp": ld[t_w]["timestamp"], "dur_h": a.isl_dur_h,
                            "net_deficit_mwh": round(best[1], 1)},
    }, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
