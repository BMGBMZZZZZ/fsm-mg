"""离网窗口内柴发电量与燃料储备（读 batch 输出 + 精确重算最差组合；只调用 fsm_mg 公开函数，不改程序）。

用途
  以"柴发启动可靠性 + 燃料储备"作为孤网保供前提时，求某一离网时长下全年最恶劣起始时刻的柴发电量、
  运行时长、最大出力，并折算燃料储备。
输入
  --batch    batch.json（取 case、scenarios、events.islanding / device）
  --out      该 batch 的输出目录（读 combos.csv）
  --profiles 场景 → profiles CSV 的映射，形如 Y0001=profiles_y1.csv（相对 batch.json 所在目录；可多个）
  --top      每个场景按粗筛取前 N 个组合精确重算，默认 10
  --sfc      恒定燃油消耗率 L/kWh，默认 0.25；给了 --sfc-curve 时不用
  --sfc-curve 分负载油耗曲线，形如 0.25:0.30,0.5:0.26,0.75:0.245,1.0:0.24（负载率 pu : L/kWh），
             线性插值、两端外延取端点值；负载率 = p_gen ÷（投运台数 × 单台额定）。无厂家曲线时可用
             高速柴油机典型形状，结果须注明"典型值"
  --prp-avg   PRP 24 h 平均负载上限（pu，ISO 8528-1 由厂家声明，常见 0.70），默认 0.70
  --unusable  储油罐不可用油比例（死油位、沉积），默认 0.10；储罐有效容积 = 消耗量 ÷ (1 − unusable)
  --parallel  柴发运行时并列分担负荷的台数（平均分担），默认 1。引擎按缺额只开够用的台数（负荷 ≤ 单台额定时
             n_gen_on = 1），多台并列是运行方式选择，只影响单台负载率与油耗，不影响电量，故在这里后处理；
             柴发故障事件生效期间并列台数减去故障台数（至少 1 台）
输出（stdout，JSON）：每个场景最恶劣组合的 t_h、时间戳、窗口柴发电量 MWh、运行时长 h、最大出力 MW、
  燃料 m³（消耗量，不含裕量）、储罐容积 m³（计不可用油）、单台 24 h 平均负载率最大值（PRP 核对，
  在精算的 N 个组合中取最大，prp_avg_worst_pu / _at）、单台瞬时负载率最大值、窗口内重要负荷缺供 EENS 与切非重要负荷电量；
  另给额定负载口径（常用台数 × 单台额定 × 时长）的燃料，供对照。
方法
  1. 粗筛：组合柴发电量 − 同场景基准柴发电量（combos.csv，全年口径，含窗口后 SOC 恢复的影响），取前 N 个。
  2. 精算：对这 N 个组合用 case + 场景曲线 + 该组合事件跑全年，只统计离网窗口 [t_h, 恢复并网时刻) 内
     mode ≠ G 的 p_gen × dt。
  3. 燃料 = Σ p_gen × dt × 1000 × sfc(负载率) ÷ 1000（m³）；取精算中燃料最大的组合。
  4. PRP 核对：单台负载率 x = p_gen ÷（并列台数 × 单台额定）；以窗口内每个段起点为 24 h 周期起点，
     周期内 x 的时间平均（分母固定 24 h，窗口外按 0 计）的最大值 ≤ --prp-avg。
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


def sfc_fn(curve: str | None, const: float):
    if not curve:
        return lambda x: const
    pts = sorted(tuple(map(float, kv.split(":"))) for kv in curve.split(","))

    def f(x: float) -> float:
        if x <= pts[0][0]:
            return pts[0][1]
        for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
            if x <= x1:
                return y0 + (y1 - y0) * (x - x0) / (x1 - x0)
        return pts[-1][1]
    return f


def rolling_24h_max(segs: list[tuple[float, float, float]]) -> float:
    """segs = [(t, dt, x)]，x 为单台负载率 pu。以窗口内每个段起点为周期起点，求 24 h 周期内单台平均负载率的
    最大值；周期内窗口以外的时间按 0 计（分母固定 24 h，ISO 8528-1 PRP 的 24 h 平均口径）。"""
    best = 0.0
    for ts, _, _ in segs:
        a, b = ts, ts + 24.0
        e = sum(x * max(0.0, min(t + d, b) - max(t, a)) for t, d, x in segs)
        best = max(best, e / 24.0)
    return best


def window_stats(rows: list[dict], t_on: float, p_unit: float, sfc, parallel: int, dev_units: int) -> dict:
    """离网窗口：从 t_on 起到第一段 mode = G 为止。柴发运行时按 parallel 台并列平均分担；
    柴发故障事件生效期间并列台数减去故障台数（至少 1 台）。"""
    e_gen = h_gen = p_max = eens = shed = fuel_l = 0.0
    segs = []
    t_back = None
    for r in rows:
        if r["t_h"] + r["dt_h"] <= t_on + 1e-9:
            continue
        if r["mode"] == "G":
            t_back = r["t_h"]
            break
        e_gen += r["p_gen"] * r["dt_h"]
        x = 0.0
        if r["p_gen"] > 1e-9 and r["n_gen_on"] > 0:
            n = max(r["n_gen_on"], parallel)
            if "gen_unit_failure" in str(r.get("events", "")):
                n = max(1, n - dev_units)
            x = r["p_gen"] / (n * p_unit)
            fuel_l += r["p_gen"] * r["dt_h"] * 1000.0 * sfc(x)
            h_gen += r["dt_h"]
        segs.append((r["t_h"], r["dt_h"], x))
        p_max = max(p_max, r["p_gen"])
        eens += r["p_unserved_imp"] * r["dt_h"]
        shed += r["p_shed_non"] * r["dt_h"]
    return {"t_back_h": t_back, "gen_mwh": e_gen, "fuel_m3": fuel_l / 1000.0,
            "unit_avg24_max_pu": rolling_24h_max(segs), "unit_load_max_pu": max((x for *_, x in segs), default=0.0),
            "gen_run_h": h_gen, "gen_p_max_mw": p_max, "eens_mwh": eens, "shed_non_mwh": shed}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--batch", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--profiles", nargs="+", required=True)
    ap.add_argument("--top", type=int, default=10)
    ap.add_argument("--sfc", type=float, default=0.25)
    ap.add_argument("--sfc-curve", default=None)
    ap.add_argument("--prp-avg", type=float, default=0.70)
    ap.add_argument("--unusable", type=float, default=0.10)
    ap.add_argument("--parallel", type=int, default=1)
    a = ap.parse_args(argv)

    bpath = Path(a.batch)
    spec = json.loads(bpath.read_text("utf-8"))
    case = load_case(bpath.parent / spec["case"])
    isl, dev = spec["events"]["islanding"], spec["events"].get("device")
    prof_map = dict(p.split("=", 1) for p in a.profiles)
    combos = list(csv.DictReader(open(Path(a.out) / "combos.csv", encoding="utf-8")))

    sfc = sfc_fn(a.sfc_curve, a.sfc)
    g = case.gen
    rated_mwh = g.n_duty * g.p_unit_mw * isl["dur_h"]
    dev_units = dev.get("units", 1) if dev and dev.get("kind") == "gen_unit_failure" else 0
    res = {"batch": str(bpath), "islanding_dur_h": isl["dur_h"], "device": dev,
           "sfc": a.sfc_curve or a.sfc, "p_unit_mw": g.p_unit_mw, "parallel": a.parallel,
           "prp_avg_limit_pu": a.prp_avg, "unusable": a.unusable,
           "rated_basis": {"gen_mwh": rated_mwh, "fuel_m3": rated_mwh * 1000.0 * sfc(1.0) / 1000.0,
                           "tank_m3": rated_mwh * sfc(1.0) / (1.0 - a.unusable)},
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
        avg_worst = None
        for c in cand:
            t_h = float(re.search(r"@([\d.]+)h", c["plan"]).group(1))
            cs = replace(case, events=event_plan(t_h, isl, dev))
            w = window_stats(run(cs, prof).rows, t_h, g.p_unit_mw, sfc, a.parallel, dev_units)
            w.update(t_h=t_h, timestamp=str(T0 + dt.timedelta(hours=t_h)), screen_delta_gen_mwh=round(c["_d"], 3))
            if best is None or w["fuel_m3"] > best["fuel_m3"]:
                best = w
            if avg_worst is None or w["unit_avg24_max_pu"] > avg_worst[0]:
                avg_worst = (w["unit_avg24_max_pu"], w["timestamp"])
        best["tank_m3"] = best["fuel_m3"] / (1.0 - a.unusable)
        best["prp_avg_worst_pu"] = avg_worst[0]
        best["prp_avg_worst_at"] = avg_worst[1]
        best["prp_avg_ok"] = avg_worst[0] <= a.prp_avg + 1e-9
        res["scenarios"][scen] = {k: (round(v, 3) if isinstance(v, float) else v) for k, v in best.items()}
        res["scenarios"][scen]["n_sweep"] = len(sweep)
    print(json.dumps(res, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
