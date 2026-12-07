"""离网窗口内柴发电量与燃料储备（读 batch 输出 + 精确重算最差组合；只调用 fsm_mg 公开函数，不改程序）。

用途
  以"柴发启动可靠性 + 燃料储备"作为孤网保供前提时，求某一离网时长下全年最恶劣起始时刻的柴发电量、
  运行时长、最大出力，并折算燃料储备。
输入
  --batch    batch.json（取 case、scenarios、events.islanding / device）
  --out      该 batch 的输出目录（读 combos.csv）
  --profiles 场景 → profiles CSV 的映射，形如 Y0001=profiles_y1.csv（相对 batch.json 所在目录；可多个）
  --top      每个场景按粗筛取前 N 个组合精确重算，默认 10
  --sfc      燃油消耗率 L/kWh，默认 0.25（高速柴油机 50%–100% 负载典型值约 0.21–0.27 L/kWh，
             低负载时显著升高；本项目柴发按多台聚合、p_min_pu = 0，低负载油耗没有体现）
输出（stdout，JSON）：每个场景最恶劣组合的 t_h、时间戳、窗口柴发电量 MWh、运行时长 h、最大出力 MW、
  燃料 m³（不含裕量）、窗口内重要负荷缺供 EENS 与切非重要负荷电量。
方法
  1. 粗筛：组合柴发电量 − 同场景基准柴发电量（combos.csv，全年口径，含窗口后 SOC 恢复的影响），取前 N 个。
  2. 精算：对这 N 个组合用 case + 场景曲线 + 该组合事件跑全年，只统计离网窗口 [t_h, 恢复并网时刻) 内
     mode ≠ G 的 p_gen × dt。
  3. 燃料 = 窗口柴发电量 × 1000 kWh/MWh × sfc ÷ 1000 L/m³。
假设与适用范围
  - 只统计离网窗口内的油耗；恢复并网后柴发若继续运行（allow_in_G），不计入"离网期间需要的储油"。
  - 粗筛可能漏掉组合：top 取大一些可减少遗漏，代价是重算时间（每次全年约 0.6 s）。
  - 小时步长、单一离网事件 + 至多一个设备事件（与 batch 的事件方案一致）。
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import json
import re
from dataclasses import replace
from pathlib import Path

from fsm_mg.config import load_case
from fsm_mg.engine import run
from fsm_mg.events import event_plan
from fsm_mg.io import read_profiles

T0 = dt.datetime(2026, 1, 1)   # 负荷曲线 v0.2 的起始时刻（小时序号 0）


def window_stats(rows: list[dict], t_on: float) -> dict:
    """离网窗口：从 t_on 起到第一段 mode = G 为止。"""
    e_gen = h_gen = p_max = eens = shed = 0.0
    t_back = None
    for r in rows:
        if r["t_h"] + r["dt_h"] <= t_on + 1e-9:
            continue
        if r["mode"] == "G":
            t_back = r["t_h"]
            break
        e_gen += r["p_gen"] * r["dt_h"]
        if r["p_gen"] > 1e-9:
            h_gen += r["dt_h"]
        p_max = max(p_max, r["p_gen"])
        eens += r["p_unserved_imp"] * r["dt_h"]
        shed += r["p_shed_non"] * r["dt_h"]
    return {"t_back_h": t_back, "gen_mwh": e_gen, "gen_run_h": h_gen, "gen_p_max_mw": p_max,
            "eens_mwh": eens, "shed_non_mwh": shed}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--batch", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--profiles", nargs="+", required=True)
    ap.add_argument("--top", type=int, default=10)
    ap.add_argument("--sfc", type=float, default=0.25)
    a = ap.parse_args(argv)

    bpath = Path(a.batch)
    spec = json.loads(bpath.read_text("utf-8"))
    case = load_case(bpath.parent / spec["case"])
    isl, dev = spec["events"]["islanding"], spec["events"].get("device")
    prof_map = dict(p.split("=", 1) for p in a.profiles)
    combos = list(csv.DictReader(open(Path(a.out) / "combos.csv", encoding="utf-8")))

    res = {"batch": str(bpath), "islanding_dur_h": isl["dur_h"], "device": dev, "sfc_l_per_kwh": a.sfc,
           "top": a.top, "scenarios": {}}
    for scen, pfile in prof_map.items():
        rows = [c for c in combos if c["scenario"] == scen]
        base = next(c for c in rows if c["plan"] == "base")
        sweep = [c for c in rows if c["plan"].startswith("sweep:")]
        for c in sweep:
            c["_d"] = float(c["gen_mwh"]) - float(base["gen_mwh"])
        cand = sorted(sweep, key=lambda c: -c["_d"])[: a.top]
        prof = read_profiles(bpath.parent / pfile)
        best = None
        for c in cand:
            t_h = float(re.search(r"@([\d.]+)h", c["plan"]).group(1))
            cs = replace(case, events=event_plan(t_h, isl, dev))
            w = window_stats(run(cs, prof).rows, t_h)
            w.update(t_h=t_h, timestamp=str(T0 + dt.timedelta(hours=t_h)), screen_delta_gen_mwh=round(c["_d"], 3))
            if best is None or w["gen_mwh"] > best["gen_mwh"]:
                best = w
        best["fuel_m3"] = best["gen_mwh"] * 1000.0 * a.sfc / 1000.0
        res["scenarios"][scen] = {k: (round(v, 3) if isinstance(v, float) else v) for k, v in best.items()}
        res["scenarios"][scen]["n_sweep"] = len(sweep)
    print(json.dumps(res, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
