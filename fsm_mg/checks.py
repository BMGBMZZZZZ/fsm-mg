"""Self-checks of a balance-output.v1 package (docs/step1-design.md §10.5).

Runs on a written directory only (no engine state), so it can re-check any package:
    python -m fsm_mg check out/pkg/<scenario_id>

C01-C10 are the ten items of the requirement; any failure disqualifies the package.
X1-X5 are report-only extras. Every comparison is written so that NaN / inf fail it (v0.18). Two interpretations of the requirement text are applied and
written into checks.json (D exemption of C07, plant-wide SOC in C03).
"""
from __future__ import annotations

import csv
import json
from pathlib import Path

TOL_P = 1e-6       # MW, residual / identities / base comparison (requirement: 1e-6)
TOL_SOC = 1e-9
TEXT_COLS = {"state", "event_id", "window_id", "reference_source", "binding", "ext__gen_state",
             "ext__flags", "ext__l2_codes", "snapshot_id", "kind", "type", "affected",
             "state_before", "state_after", "ext__rule"}
INTERPRETATIONS = [
    "C07: D 态豁免——全岛失电时没有参考源，reference_source 留空",
    "C03: 用全站 SOC（含降额冻结电量）判定；降额期间可用部分的 SOC 由引擎保证在窗口内",
    "C09: 逐行比较时不比 interval_id 与 window_id（窗口内区间数可能不同，导致其后行号整体平移）",
]


class CheckError(ValueError):
    pass


def read_csv(path: Path) -> list[dict]:
    with open(path, newline="", encoding="utf-8-sig") as f:
        return [{k: (v if k in TEXT_COLS else _num(v)) for k, v in r.items()} for r in csv.DictReader(f)]


def _num(v: str):
    if v == "" or v is None:
        return None
    try:
        return int(v)
    except ValueError:
        return float(v)


def _over(x, lim: float) -> bool:
    """True unless |x| <= lim; NaN, inf and missing values count as over (a NaN compares False everywhere)."""
    return not (isinstance(x, (int, float)) and abs(x) <= lim)


def _residual_by_kind(r: dict, els: dict) -> float | None:
    """Residual recomputed from elements.json kinds (independent of package.residual): sources - loads - loss.
    None if a P__ column names no element."""
    tot = 0.0
    for k, v in r.items():
        if not (k.startswith("P__") and k.endswith("__MW")):
            continue
        x = k[3:-4]
        if x == "LOSS":
            tot -= v
        elif x not in els:
            return None
        else:
            tot += -v if els[x]["kind"] == "load" else v
    return tot


def _types(ts_cols, prefix: str, suffix: str = "__MW") -> list[str]:
    return [c[len(prefix):-len(suffix)] for c in ts_cols if c.startswith(prefix) and c.endswith(suffix)]


def _item(cid, name, fails, detail=None, na=False):
    return {"id": cid, "name": name, "passed": not fails, "n_fail": len(fails),
            "first_fail": fails[:5], **({"detail": detail} if detail else {}), **({"not_applicable": True} if na else {})}


def check_dir(d: str | Path, write: bool = False) -> dict:
    d = Path(d)
    for f in ("manifest.json", "elements.json", "states.json", "timeseries.csv", "events.csv", "snapshots.csv"):
        if not (d / f).exists():
            raise CheckError(f"{d}: missing {f}")
    man = json.loads((d / "manifest.json").read_text(encoding="utf-8"))
    els = {e["type_id"]: e for e in json.loads((d / "elements.json").read_text(encoding="utf-8"))}
    states = {s["code"]: s for s in json.loads((d / "states.json").read_text(encoding="utf-8"))}
    ts = read_csv(d / "timeseries.csv")
    evs = read_csv(d / "events.csv")
    snaps = read_csv(d / "snapshots.csv")
    cols = list(ts[0]) if ts else []
    items, extras = [], []

    # C01 residual (recomputed from the columns by element kind, not with the exporter's own function)
    bad = []
    for r in ts:
        rr = _residual_by_kind(r, els)
        if _over(r["residual_MW"], TOL_P) or rr is None or _over(rr - r["residual_MW"], TOL_P):
            bad.append(r["interval_id"])
    items.append(_item("C01", "每个区间 |residual_MW| ≤ 1e-6（并按定义式由各列重算核对）", bad))

    # C02 duration sum (+ contiguity)
    tot = sum(r["duration_h"] for r in ts)
    bad = [] if not _over(tot - man["horizon_min"] / 60, TOL_P) else [f"sum={tot} vs {man['horizon_min'] / 60}"]
    gaps = [r["interval_id"] for p, r in zip(ts, ts[1:]) if _over(r["t_start_min"] - p["t_end_min"], 1e-6)]
    if ts and _over(ts[0]["t_start_min"], 1e-6):
        gaps.insert(0, "start != 0")
    bad += [f"gap at interval {g}" for g in gaps]
    bad += [r["interval_id"] for r in ts if _over((r["t_end_min"] - r["t_start_min"]) / 60 - r["duration_h"], 1e-6)
            or not r["duration_h"] > 0]
    items.append(_item("C02", "duration_h 合计 = horizon_min / 60（并核对区间首尾相接）", bad))

    # C03 SOC window
    bad = []
    for s in [t for t, e in els.items() if e["kind"] == "ess"]:
        lo, hi = els[s]["soc_min"], els[s]["soc_max"]
        bad += [(r["interval_id"], s, r[f"SOC__{s}"]) for r in ts
                if not lo - TOL_SOC <= r[f"SOC__{s}"] <= hi + TOL_SOC]
    items.append(_item("C03", "SOC 在 [soc_min, soc_max] 内", bad))

    # C04 on = 0 -> P = 0; |P| <= rated
    bad = []
    for x in _types(cols, "P__"):
        if x == "LOSS":
            continue
        if x not in els:
            bad.append(f"P__{x}__MW has no element")
            continue
        rated = els[x]["rated_MW"]
        on = f"on__{x}"
        for r in ts:
            p = r[f"P__{x}__MW"]
            if on in r and r[on] == 0 and _over(p, TOL_P):
                bad.append((r["interval_id"], x, "on=0, P!=0", p))
            if _over(p, rated + TOL_P):
                bad.append((r["interval_id"], x, "|P|>rated", p, rated))
    items.append(_item("C04", "on__X = 0 时 P__X__MW = 0；|P__X__MW| ≤ rated_MW", bad))

    # C05 identities
    bad = []
    for l in _types(cols, "Pdem__"):
        bad += [(r["interval_id"], l) for r in ts
                if _over(r[f"P__{l}__MW"] + r[f"Pshed__{l}__MW"] - r[f"Pdem__{l}__MW"], TOL_P)
                or not r[f"Pshed__{l}__MW"] >= -TOL_P or not r[f"P__{l}__MW"] >= -TOL_P]
    for x in _types(cols, "Pavail__"):
        bad += [(r["interval_id"], x) for r in ts
                if _over(r[f"P__{x}__MW"] + r[f"Pcurt__{x}__MW"] - r[f"Pavail__{x}__MW"], TOL_P)
                or not r[f"Pcurt__{x}__MW"] >= -TOL_P or not r[f"P__{x}__MW"] >= -TOL_P]
    items.append(_item("C05", "P__L + Pshed__L = Pdem__L；P__X + Pcurt__X = Pavail__X（且各项非负）", bad))

    # C06 off-grid intervals
    bad = [r["interval_id"] for r in ts if r["grid_connected"] == 0
           and (_over(r["P__GRID__MW"], TOL_P) or r["reference_source"] == "GRID")]
    items.append(_item("C06", "grid_connected = false 时 P__GRID__MW = 0，且 reference_source 不为 GRID", bad))

    # C07 reference source online (D exempt)
    bad = []
    for r in ts:
        ref = r["reference_source"]
        layer1 = (r["state"] or "").split("_")[0]
        if not ref:
            if layer1 != "D":
                bad.append((r["interval_id"], "empty reference outside D"))
        elif ref == "GRID":
            if r["grid_connected"] != 1:
                bad.append((r["interval_id"], "GRID reference while islanded"))
        elif r.get(f"on__{ref}") != 1:
            bad.append((r["interval_id"], ref, "reference source off"))
    items.append(_item("C07", "reference_source 对应电源在该区间 on = 1（D 态豁免）", bad))

    # C08 event ids resolvable
    ids = {e["event_id"] for e in evs}
    bad = sorted({r["event_id"] for r in ts + snaps if r["event_id"] and r["event_id"] not in ids})
    items.append(_item("C08", "所有 event_id 都能在 events.csv 中找到", bad))

    # C09 / C10 window scenarios
    wins = man.get("windows") or []
    if man["scenario_class"] == "window":
        base_dir = d.parent / (man.get("base_scenario_id") or "")
        bad = []
        if not (base_dir / "timeseries.csv").exists():
            bad.append(f"base package not found: {base_dir}")
        else:
            from .package import rows_equal
            base = read_csv(base_dir / "timeseries.csv")
            base_man = json.loads((base_dir / "manifest.json").read_text(encoding="utf-8"))
            base_els = json.loads((base_dir / "elements.json").read_text(encoding="utf-8"))
            if base_els != list(els.values()):
                bad.append("elements.json differs from the base scenario")
            if base_man["horizon_min"] != man["horizon_min"]:
                bad.append("horizon differs from the base scenario")

            def outside(r):
                return not any(w["start_min"] - 1e-6 <= r["t_start_min"] < w["recovery_end_min"] - 1e-6 for w in wins)
            a = [r for r in ts if outside(r)]
            b = [r for r in base if outside(r)]
            if len(a) != len(b):
                bad.append(f"rows outside windows: {len(a)} vs base {len(b)}")
            for ra, rb in zip(a, b):
                if abs(ra["t_start_min"] - rb["t_start_min"]) > 1e-6 or not rows_equal(ra, rb, TOL_P):
                    bad.append(("t_start_min", ra["t_start_min"]))
        items.append(_item("C09", "窗口级：窗口和恢复段以外的区间与基准场景逐行一致（容差 1e-6）", bad))
        bad = []
        if not wins:
            bad.append("window scenario without windows")
        for w in wins:
            if not w["start_min"] < w["end_min"] <= w["recovery_end_min"] <= man["horizon_min"] + 1e-6:
                bad.append((w["window_id"], "need start < end <= recovery_end <= horizon"))
        sw = sorted(wins, key=lambda w: w["start_min"])
        bad += [(p["window_id"], q["window_id"], "overlap") for p, q in zip(sw, sw[1:])
                if q["start_min"] < p["recovery_end_min"] - 1e-6]
        if len({w["window_id"] for w in wins}) != len(wins):
            bad.append("duplicate window_id")
        items.append(_item("C10", "窗口级：recovery_end_min ≥ end_min，各窗口不重叠", bad))
    else:
        items.append(_item("C09", "窗口级：窗口和恢复段以外的区间与基准场景逐行一致（容差 1e-6）", [],
                           "年级场景不适用", na=True))
        bad = []
        if wins or man.get("base_scenario_id") is not None:
            bad.append("year scenario must have windows = [] and base_scenario_id = null")
        bad += [r["interval_id"] for r in ts if r["window_id"]]
        items.append(_item("C10", "窗口级：recovery_end_min ≥ end_min，各窗口不重叠", bad,
                           "年级场景：核对 windows 为空、window_id 全空", na=True))

    # ---- extras (report only)
    fv = man.get("ext", {}).get("feasibility_violations")
    extras.append({"id": "X1", "name": "A 曲线落在可行域 B 内（feasibility.csv 无越界）",
                   "passed": None if fv is None else fv == 0, "value": fv})
    ext = man.get("ext", {})
    res_max = None
    if "ESS" in els and {"eta_ch", "eta_dis", "E0_MWh"} <= set(ext):
        e_prev, res_max = ext["E0_MWh"], 0.0
        for r in ts:
            p, h = r["P__ESS__MW"], r["duration_h"]
            de = -p / ext["eta_dis"] * h if p >= 0 else -p * ext["eta_ch"] * h
            d_e = abs(r["E__ESS__MWh"] - e_prev - de)
            res_max = d_e if not d_e <= res_max else res_max     # NaN propagates (and fails below)
            e_prev = r["E__ESS__MWh"]
    extras.append({"id": "X2", "name": "储能能量账残差（逐区间 max |ΔE − 充放电折算|，MWh）",
                   "passed": None if res_max is None else bool(res_max < 1e-6), "value": res_max})
    bad = [r["interval_id"] for r in ts if r["state"] not in states
           or bool(states[r["state"]]["grid_connected"]) != bool(r["grid_connected"])]
    bad += [e["event_id"] for e in evs if e["state_before"] not in states or e["state_after"] not in states]
    # mode transitions (rows with ext__rule) in file order must chain: layer 1 of state_after = that of the next
    # state_before (v0.19); also time order of the file
    tr = [e for e in evs if e.get("ext__rule")]

    def l1(s):
        return (s or "").split("_")[0]
    bad += [(p["event_id"], q["event_id"], "transition chain broken") for p, q in zip(tr, tr[1:])
            if l1(p["state_after"]) != l1(q["state_before"])]
    bad += [(p["event_id"], q["event_id"], "events.csv not in time order") for p, q in zip(evs, evs[1:])
            if not p["t_min"] <= q["t_min"] + 1e-6]
    extras.append({"id": "X3", "name": "state / state_before / state_after 均在 states.json 中，grid_connected 与状态码一致；"
                                       "events.csv 按时间排列，模式转换首尾相接",
                   "passed": not bad, "value": len(bad), "first_fail": bad[:5]})
    cnt: dict[str, list[str]] = {}
    for s in snaps:
        cnt.setdefault(s["event_id"], []).append(s["kind"])
    bad = [e["event_id"] for e in evs if sorted(cnt.get(e["event_id"], [])) != ["POST", "PRE"]]
    eids = [e["event_id"] for e in evs]
    sids = [s["snapshot_id"] for s in snaps]
    bad += [f"duplicate event_id {x}" for x in sorted({x for x in eids if eids.count(x) > 1})]
    bad += [f"duplicate snapshot_id {x}" for x in sorted({x for x in sids if sids.count(x) > 1})]
    hz = man["horizon_min"]
    bad += [(e["event_id"], "t_min outside [0, horizon_min]", e["t_min"]) for e in evs
            if not (-1e-6 <= e["t_min"] <= hz + 1e-6)]
    t_ev = {e["event_id"]: e["t_min"] for e in evs}
    bad += [(s["snapshot_id"], "t_min != event t_min") for s in snaps
            if s["event_id"] in t_ev and _over(s["t_min"] - t_ev[s["event_id"]], 1e-6)]
    extras.append({"id": "X4", "name": "每个事件恰有 PRE / POST 两个快照；event_id、snapshot_id 唯一；"
                                       "事件时刻在 [0, horizon_min] 内，快照时刻与事件一致",
                   "passed": not bad, "first_fail": bad[:5]})
    # X5: PCC limits by direction (C04 only checks |P| <= rated_MW = max(import, export))
    g = els.get("GRID", {})
    imp, exp = g.get("pcc_import_limit_MW"), g.get("pcc_export_limit_MW")
    if imp is None or exp is None or "P__GRID__MW" not in cols:
        extras.append({"id": "X5", "name": "并网点功率分方向不越限", "passed": None, "value": None})
    else:
        bad = [(r["interval_id"], "import", r["P__GRID__MW"], imp) for r in ts
               if not r["P__GRID__MW"] <= imp + TOL_P]
        bad += [(r["interval_id"], "export", r["P__GRID__MW"], exp) for r in ts
                if not -r["P__GRID__MW"] <= exp + TOL_P]
        extras.append({"id": "X5", "name": "并网点功率分方向不越限：P__GRID ≤ pcc_import_limit_MW，"
                                           "−P__GRID ≤ pcc_export_limit_MW",
                       "passed": not bad, "value": len(bad), "first_fail": bad[:5]})

    out = {"schema": man.get("schema"), "scenario_id": man.get("scenario_id"),
           "passed": all(i["passed"] for i in items), "items": items, "extras": extras,
           "interpretations": INTERPRETATIONS}
    if write:
        (d / "checks.json").write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    return out
