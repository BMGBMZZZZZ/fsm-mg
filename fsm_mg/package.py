"""Delivery package balance-output.v1 (docs/step1-design.md §7.2, §10.5; requirements in
docs/contracts/balance-output.v1-requirements.md).

One directory per scenario: manifest.json, elements.json, states.json, timeseries.csv,
events.csv, snapshots.csv, checks.json. Time in minutes from the scenario start, power MW,
energy MWh, SOC 0..1. Gen / BESS discharge / grid import positive, loads positive as
consumption.

The package is a *view* of an engine run (fsm_mg.engine.run); nothing here changes the
dispatch. Rules the requirement leaves open are fixed in §10.5 and parameterised here:

  rated_MW       PV / WIND / loads from the case nameplate `rated` (v0.20, open item 12 closed); ESS / DG / GRID
                 from bess / gen / grid as before
  curtail_split  "pro_rata" (default) or an order such as ["PV", "WIND"] (open item 14)
  probability    per scenario, written as given (open item 10; default null for stress)
"""
from __future__ import annotations

import csv
import hashlib
import json
import subprocess
from dataclasses import dataclass, field, replace
from pathlib import Path

from .config import Case, Horizon, load_case
from .engine import RunResult, run
from .events import DEVICE_EVENTS, MODE_EVENTS, T_TOL, parse_events
from .feasibility import check_run
from .io import read_profiles
from .templates import resolve_template

SCHEMA = "balance-output.v1"
EPS = 1e-9
SIGN = "gen/discharge/import positive; load positive as consumption"
MODES = ("G", "I", "D", "B")
MODE_NAMES = {"G": "并网运行", "I": "孤网运行", "D": "全岛失电", "B": "黑启动"}
# device event kind -> (state suffix, events.csv type, affected type_ids, name)
DEVICE = {
    "grid_derate": ("N1", "N_1", ("GRID",), "并网点 N-1 / 限值降低"),
    "gen_unit_failure": ("DG_N1", "DG_UNIT_FAIL", ("DG",), "柴发机组故障"),
    "bess_derate": ("ESS_DR", "ESS_DERATE", ("ESS",), "储能降额"),
    "re_drop": ("RE_DROP", "RE_DROP", ("PV", "WIND"), "新能源出力骤降"),
}
MODE_EVENT_TYPE = {"unplanned_islanding": "UNPLANNED_ISLANDING", "planned_islanding": "PLANNED_ISLANDING"}
RULE_TYPE = {"M04": "RECONNECT", "M06": "RECONNECT", "M10": "RECONNECT", "M07": "BLACKSTART"}
RULE_AFFECTED = {"M04": ("GRID",), "M06": ("GRID",), "M10": ("GRID",), "M05": ("LOAD_IMP", "LOAD_NONIMP"),
                 "M07": ("ESS",), "M08": ("ESS",), "M09": ("ESS",), "M11": ("ESS",)}
FOLDED_RULES = ("M01", "M02", "M03")   # entering the island: reported on the islanding event row
EXT_COLS = ("ext__overshed_MW", "ext__dg_units_on", "ext__gen_state", "ext__flags", "ext__l2_codes")


class PackageError(ValueError):
    pass


# ------------------------------------------------------------------ static registries
def state_codes() -> list[dict]:
    """Layer 1: G / I / D / B. Layer 2: layer 1 + one active device event (stacking rule §8:
    at most one device event at a time, so no combinations). Shared by every scenario."""
    out = [{"code": m, "name": MODE_NAMES[m], "layer": 1, "grid_connected": m == "G",
            "description": f"{MODE_NAMES[m]}，无设备事件生效"} for m in MODES]
    for m in MODES:
        for kind, (suf, _, _, name) in DEVICE.items():
            out.append({"code": f"{m}_{suf}", "name": f"{MODE_NAMES[m]} + {name}", "layer": 2,
                        "grid_connected": m == "G", "description": f"{MODE_NAMES[m]}，{name}（{kind}）生效"})
    return out


def state_code(mode: str, device_kinds: list[str]) -> str:
    kinds = [k for k in device_kinds if k in DEVICE]
    if len(kinds) > 1:
        raise PackageError(f"more than one device event active ({kinds}); states.json has no code for "
                           "combinations (max_device_events must be 1 for balance-output.v1)")
    return f"{mode}_{DEVICE[kinds[0]][0]}" if kinds else mode


def elements(case: Case) -> list[dict]:
    """Element registry, identical for every scenario of a group: PV / WIND / loads from the case nameplate
    `rated` (v0.20; the curve maximum is no longer used, so the registry does not move with the scenario set)."""
    if case.rated is None:
        raise PackageError("case.rated (nameplate ratings) is required for the element registry")
    rt = case.rated
    out = []
    for tid, kind, mw in (("PV", "pv", rt.pv_mw), ("WIND", "wind", rt.wt_mw)):
        mw = float(mw)
        if mw > 0:
            out.append(_el(tid, kind, mw, mw, 1, rated_src="nameplate"))
    b = case.bess
    if b.p_mw > 0 and b.e_mwh > 0:
        out.append(_el("ESS", "ess", b.p_mw, b.p_mw, 1, ess_E_MWh=b.e_mwh, soc_min=b.soc_min, soc_max=b.soc_max))
    g = case.gen
    n = g.n_duty + g.n_standby
    if n > 0 and g.p_unit_mw > 0:
        out.append(_el("DG", "dg", g.p_unit_mw * n, g.p_unit_mw, n))
    for tid, cls, mw in (("LOAD_IMP", "important", rt.load_imp_mw), ("LOAD_NONIMP", "non_important", rt.load_non_mw)):
        out.append(_el(tid, "load", float(mw), None, None, load_class=cls, rated_src="nameplate"))
    gr = case.grid
    exp = gr.p_export_max_mw if gr.allow_export else 0.0
    out.append(_el("GRID", "grid", max(gr.p_import_max_mw, exp), None, None,
                   pcc_import_limit_MW=gr.p_import_max_mw, pcc_export_limit_MW=exp))
    return out


def _el(tid, kind, mw, unit, n, rated_src=None, **extra) -> dict:
    d = {"type_id": tid, "kind": kind, "rated_MW": mw, "rated_MVA": mw,   # rated_MVA: PF = 1 placeholder
         "unit_rated_MW": unit, "n_installed": n, "load_class": None, "ess_E_MWh": None,
         "soc_min": None, "soc_max": None, "pcc_import_limit_MW": None, "pcc_export_limit_MW": None}
    d.update(extra)
    if rated_src:
        d["ext__rated_source"] = rated_src
    return d


# ------------------------------------------------------------------ column mapping
def on_flags(r: dict, case: Case, dev: list) -> tuple[int, int, int]:
    """on__PV / on__WIND (shared), on__ESS, on__DG of one engine row; dev = parsed device events of the run.
    D: all 0; B before T_enter: renewables 0 (question 17). Also used by p_curves (§9.5, v0.22)."""
    mode, t0 = r["mode"], r["t_h"]
    re_on = mode in ("G", "I") or (mode == "B" and r["b_re_available"])
    re_k0 = any(e.kind == "re_drop" and e.k <= EPS for e in dev if e.on(t0))
    on_re = int(re_on and not re_k0)
    # PCS in service (not the dispatchable P: the grid-forming headroom may leave 0 MW to dispatch)
    on_ess = int(mode != "D" and case.bess.p_mw > 0 and r["b_bess_e_mwh"] > EPS)
    on_dg = int(r["gen_state"] == "ON" or r["p_gen"] > EPS)
    return on_re, on_ess, on_dg


def check_curtail_split(split) -> None:
    if split != "pro_rata" and (isinstance(split, str) or sorted(split) != ["PV", "WIND"]):
        raise PackageError(f"curtail_split must be 'pro_rata' or an order of ['PV', 'WIND'], got {split!r}")


def _split_curtail(pv: float, wt: float, curt: float, split) -> tuple[float, float]:
    if curt <= EPS:
        return 0.0, 0.0
    if split == "pro_rata":
        tot = pv + wt
        c_pv = curt * pv / tot if tot > EPS else 0.0
        return min(c_pv, pv), min(curt - c_pv, wt)
    order = list(split)
    if sorted(order) != ["PV", "WIND"]:
        raise PackageError(f"curtail_split must be 'pro_rata' or an order of ['PV', 'WIND'], got {split!r}")
    avail = {"PV": pv, "WIND": wt}
    first = min(curt, avail[order[0]])
    c = {order[0]: first, order[1]: min(curt - first, avail[order[1]])}
    return c["PV"], c["WIND"]


def _binding(r: dict, mode: str, case: Case) -> str:
    out = []
    flags = set(r["flags"].split("|")) - {""}
    l2 = set(r["l2_codes"].split("|")) - {""}
    if mode == "G":
        if r["p_grid"] > EPS and r["p_grid"] >= r["b_grid_import_max"] - 1e-9:
            out.append("PCC_IMPORT_LIMIT")
        if (-r["p_grid"] > EPS and -r["p_grid"] >= r["b_grid_export_max"] - 1e-9) or \
                (r["p_curt"] > EPS and r["b_grid_export_max"] <= EPS):
            out.append("PCC_EXPORT_LIMIT")
    # SOC limit binding: at the limit at the interval end, and either the segment was cut there or the
    # rest of the island / plant still had a deficit (surplus) the BESS could have covered (absorbed)
    soc_cut = "SOC_LIMIT_CUT" in l2
    deficit = r["p_bess"] > EPS or r["p_grid"] > EPS or r["p_gen"] > EPS or r["p_shed_non"] > EPS \
        or r["p_unserved_imp"] > EPS
    surplus = r["p_bess"] < -EPS or r["p_curt"] > EPS or r["p_grid"] < -EPS
    if r["b_bess_e_mwh"] > 0:
        if r["soc_end"] <= case.bess.soc_min + 1e-9 and (soc_cut or deficit):
            out.append("SOC_MIN")
        if r["soc_end"] >= case.bess.soc_max - 1e-9 and (soc_cut or surplus):
            out.append("SOC_MAX")
    if r["b_bess_p_max"] > EPS and abs(r["p_bess"]) >= r["b_bess_p_max"] - 1e-9:
        out.append("ESS_P_LIMIT")
    if flags & {"GEN_BELOW_MIN", "GEN_MIN_LOAD_FORCED"}:
        out.append("DG_MIN_LOAD")
    if r["p_gen"] > EPS and r["p_gen"] >= r["b_gen_cap_mw"] - 1e-9:
        out.append("DG_P_LIMIT")
    if r["p_curt"] > EPS:
        out.append("CURTAIL")
    if r["p_shed_non"] > EPS:
        out.append("SHED")
    if r["p_unserved_imp"] > EPS:
        out.append("UNSERVED")
    return ";".join(out)


def _mn(t_h: float) -> float:
    return round(t_h * 60.0, 6)


@dataclass
class Package:
    scenario_id: str
    manifest: dict
    elements: list[dict]
    states: list[dict]
    timeseries: list[dict]
    events: list[dict]
    snapshots: list[dict]
    checks: dict = field(default_factory=dict)


def build(case: Case, res: RunResult, *, scenario_id: str, elements_: list[dict], scenario_class: str = "year",
          pool: str = "typical", probability: float | None = 1.0, base_scenario_id: str | None = None,
          windows: list[dict] | None = None, curtail_split="pro_rata", input_hashes: dict | None = None,
          feasibility_violations: int | None = None) -> Package:
    """Map one engine run to the balance-output.v1 tables (window recovery ends are filled in
    later by `set_recovery`, which needs the base package)."""
    check_curtail_split(curtail_split)
    types = {e["type_id"] for e in elements_}
    evs = parse_events(case.events)
    dev = [e for e in evs if e.kind in DEVICE_EVENTS]
    horizon_h = sum(r["dt_h"] for r in res.rows)
    if not res.rows:
        raise PackageError("empty run: no intervals to export")
    late = [e for e in evs if e.t_h > horizon_h + T_TOL]
    if late:
        raise PackageError(f"events after the horizon end ({horizon_h:g} h): "
                           f"{[(e.kind, e.t_h) for e in late]}; balance-output.v1 needs 0 <= t_min <= horizon_min")

    # same instant tolerance as the engine (events.T_TOL): an event within T_TOL of a cut started at that cut
    def devices_at(t: float) -> list[str]:
        return [e.kind for e in dev if e.on(t)]

    def devices_before(t: float) -> list[str]:
        return [e.kind for e in dev if e.on(t - 2 * T_TOL)]

    # ---- events: external events (case order -> stable ids) and mode transitions
    ev_rows: list[dict] = []
    hist = list(res.transitions)
    used: set[int] = set()
    for k, e in enumerate(parse_events(case.events)):
        eid = f"EV{k + 1:02d}"
        if e.kind in MODE_EVENTS:
            j = next((i for i, h in enumerate(hist) if i not in used and h["rule"] in FOLDED_RULES
                      and e.t_h - EPS <= h["t_h"] <= e.t_end + EPS), None)
            if j is None:   # e.g. planned islanding cancelled / deferred past its window
                row = {"event_id": eid, "type": MODE_EVENT_TYPE[e.kind], "t_h": e.t_h, "affected": "GRID",
                       "before": None, "after": None, "ext__rule": "", "ext__t_nominal_min": _mn(e.t_h),
                       "_ord": (1, -1, k)}
            else:
                used.add(j)
                h = hist[j]
                row = {"event_id": eid, "type": MODE_EVENT_TYPE[e.kind], "t_h": h["t_h"], "affected": "GRID",
                       "before": h["from"], "after": h["to"], "ext__rule": h["rule"],
                       "ext__t_nominal_min": _mn(e.t_h), "_ord": (1, j, 0)}
        else:
            suf, typ, aff, _ = DEVICE[e.kind]
            if e.kind == "gen_unit_failure" and "DG" not in types:
                aff = ()
            row = {"event_id": eid, "type": typ, "t_h": e.t_h, "affected": ";".join(a for a in aff if a in types),
                   "before": None, "after": None, "ext__rule": "", "ext__t_nominal_min": _mn(e.t_h),
                   "_ord": (0, k, 0)}
        ev_rows.append(row)
    for i, h in enumerate(hist):
        if i in used:
            continue
        ev_rows.append({"event_id": f"TR_{h['rule']}_{_mn(h['t_h']):.6f}".rstrip("0").rstrip("."),
                        "type": RULE_TYPE.get(h["rule"], h["rule"]), "t_h": h["t_h"],
                        "affected": ";".join(a for a in RULE_AFFECTED.get(h["rule"], ()) if a in types),
                        "before": h["from"], "after": h["to"], "ext__rule": h["rule"],
                        "ext__t_nominal_min": _mn(h["t_h"]), "_ord": (1, i, 0)})
    # by time; at one instant the device events first (they change the bounds at the segment start), then the
    # mode transitions in the order the engine committed them (v0.19: was by event_id, so e.g. M01 -> M11 -> M07
    # at one instant came out as EV01, TR_M07, TR_M11 and the state chain broke)
    ev_rows.sort(key=lambda r: (round(r["t_h"], 9), r["_ord"]))

    # ---- timeseries
    rows = res.rows
    starts = {round(r["t_h"], 9): i for i, r in enumerate(rows)}
    for w in windows or []:
        for k in ("start_min", "recovery_end_min"):
            if k in w and not any(abs(_mn(r["t_h"]) - w[k]) <= 1e-6 for r in rows) \
                    and abs(w[k] - _mn(horizon_h)) > 1e-6:
                raise PackageError(f"window {w.get('window_id')}: {k} = {w[k]} min is not an interval boundary "
                                   "of the run (use a step boundary or an event instant)")
    by_start: dict[float, str] = {}
    for ev in ev_rows:
        by_start.setdefault(round(ev["t_h"], 9), ev["event_id"])
    dev_ids = [(e, f"EV{k + 1:02d}") for k, e in enumerate(parse_events(case.events)) if e.kind in DEVICE_EVENTS]
    wins = windows or []
    ts = []
    for i, r in enumerate(rows):
        mode = r["mode"]
        t0 = r["t_h"]
        pv_av, wt_av = r["p_pv"], r["p_wt"]
        c_pv, c_wt = _split_curtail(pv_av, wt_av, r["p_curt"], curtail_split)
        on_re, on_ess, on_dg = on_flags(r, case, dev)
        # off-grid the ESS in service is the only grid-forming source, gen units run grid-following; only
        # without an ESS in service may the gen units form the island alone (item 19 (c), v0.16)
        ref = "GRID" if mode == "G" else ("ESS" if on_ess else "DG" if (mode == "I" and on_dg) else "") \
            if mode in ("I", "B") else ""
        eid = by_start.get(round(t0, 9), "")
        if not eid:
            eid = next((x for e, x in dev_ids if e.on(t0)), "")
        t_min0 = _mn(t0)
        wid = next((w["window_id"] for w in wins
                    if w["start_min"] - 1e-6 <= t_min0 < w.get("recovery_end_min", w["end_min"]) - 1e-6), "")
        row = {"interval_id": i + 1, "t_start_min": t_min0, "t_end_min": _mn(t0 + r["dt_h"]),
               "duration_h": r["dt_h"], "state": state_code(mode, devices_at(t0)),
               "grid_connected": int(mode == "G"), "event_id": eid, "window_id": wid}
        if "PV" in types:
            row.update({"P__PV__MW": pv_av - c_pv, "on__PV": on_re, "Pavail__PV__MW": pv_av, "Pcurt__PV__MW": c_pv})
        if "WIND" in types:
            row.update({"P__WIND__MW": wt_av - c_wt, "on__WIND": on_re, "Pavail__WIND__MW": wt_av,
                        "Pcurt__WIND__MW": c_wt})
        if "DG" in types:
            row.update({"P__DG__MW": r["p_gen"], "on__DG": on_dg})
        if "ESS" in types:
            row.update({"P__ESS__MW": r["p_bess"], "on__ESS": on_ess, "SOC__ESS": r["soc_total_end"],
                        "E__ESS__MWh": r["e_stored_mwh"]})
        row.update({"Pdem__LOAD_IMP__MW": r["p_load_imp"], "P__LOAD_IMP__MW": r["p_load_imp"] - r["p_unserved_imp"],
                    "Pshed__LOAD_IMP__MW": r["p_unserved_imp"],
                    "Pdem__LOAD_NONIMP__MW": r["p_load_non"], "P__LOAD_NONIMP__MW": r["p_load_non"] - r["p_shed_non"],
                    "Pshed__LOAD_NONIMP__MW": r["p_shed_non"],
                    "P__GRID__MW": r["p_grid"], "reference_source": ref, "binding": _binding(r, mode, case),
                    "P__LOSS__MW": 0.0})
        row["residual_MW"] = residual(row)
        row.update({"ext__overshed_MW": r["p_overshed"], "ext__dg_units_on": r["n_gen_on"],
                    "ext__gen_state": r["gen_state"], "ext__flags": r["flags"].replace("|", ";"),
                    "ext__l2_codes": r["l2_codes"].replace("|", ";")})
        ts.append(row)

    # ---- events.csv rows and PRE / POST snapshots (zero-duration copies of the adjacent intervals)
    soc0 = res.e_stored0_mwh / case.bess.e_mwh if case.bess.e_mwh > 0 else 0.0
    events_out, snaps = [], []
    for ev in ev_rows:
        i_post = starts.get(round(ev["t_h"], 9))
        if i_post is None:     # within T_TOL of a cut (the engine merged them), or at the horizon end
            near = [i for i, r in enumerate(rows) if abs(r["t_h"] - ev["t_h"]) <= T_TOL]
            if near:
                i_post = near[0]
            elif abs(ev["t_h"] - horizon_h) <= T_TOL:
                i_post = len(ts) - 1
            else:
                raise PackageError(f"event {ev['event_id']} at {ev['t_h']} h does not start an interval")
        i_pre = i_post - 1 if i_post > 0 and abs(rows[i_post]["t_h"] - ev["t_h"]) <= T_TOL else i_post
        mode_pre = rows[i_pre]["mode"] if i_post > 0 else rows[0]["mode"]
        before = state_code(ev["before"] or mode_pre, devices_before(ev["t_h"]))
        after = state_code(ev["after"] or rows[i_post]["mode"], devices_at(ev["t_h"]))
        events_out.append({"event_id": ev["event_id"], "type": ev["type"], "t_min": _mn(ev["t_h"]),
                           "affected": ev["affected"], "state_before": before, "state_after": after,
                           "ext__rule": ev["ext__rule"], "ext__t_nominal_min": ev["ext__t_nominal_min"]})
        t_ev = _mn(ev["t_h"])
        pre_src = ts[i_pre] if i_post > 0 else ts[0]
        for kind, src in (("PRE", pre_src), ("POST", ts[i_post])):
            s = {"snapshot_id": f"{ev['event_id']}_{kind}", "event_id": ev["event_id"], "kind": kind, "t_min": t_ev}
            s.update({k: v for k, v in src.items() if k not in ("duration_h", "event_id")})
            s["t_start_min"] = s["t_end_min"] = t_ev
            if "ESS" in types:   # SOC / stored energy at the event instant (end of the PRE interval)
                e_t = rows[i_pre]["e_stored_mwh"] if i_post > 0 else res.e_stored0_mwh
                s["SOC__ESS"] = rows[i_pre]["soc_total_end"] if i_post > 0 else soc0
                s["E__ESS__MWh"] = e_t
            snaps.append(s)

    manifest = {
        "schema": SCHEMA, "scenario_id": scenario_id, "scenario_class": scenario_class,
        "base_scenario_id": base_scenario_id if scenario_class == "window" else None,
        "windows": [{k: w[k] for k in ("window_id", "label", "start_min", "end_min", "recovery_end_min") if k in w}
                    for w in wins],
        "pool": pool, "probability": probability,
        "horizon_min": _mn(case.horizon.hours), "step_min": _mn(case.horizon.step_h),
        "sign_convention": SIGN, "code_version": code_version(), "input_hashes": input_hashes or {},
        "ext": {"eta_ch": case.bess.eta_ch, "eta_dis": case.bess.eta_dis, "E0_MWh": res.e_stored0_mwh,
                "template": _tpl_id(case), "curtail_split": curtail_split,
                "rated_MVA_note": "rated_MVA = rated_MW (PF = 1 placeholder; Step 1 has no reactive data)",
                "feasibility_violations": feasibility_violations,
                "notes": ["on__X = 0 for every source in D (island dead) and for PV / WIND in B before T_enter",
                          "event_id: EVnn = external event, numbered by start time; TR_<rule>_<t_min> = mode transition (same ids in a base and its window scenario)"]},
    }
    return Package(scenario_id, manifest, elements_, state_codes(), ts, events_out, snaps)


def residual(row: dict) -> float:
    src = sum(v for k, v in row.items() if k.startswith("P__") and k.endswith("__MW")
              and not k.startswith(("P__LOAD", "P__LOSS")))
    load = sum(v for k, v in row.items() if k.startswith("P__LOAD") and k.endswith("__MW"))
    return src - load - row["P__LOSS__MW"]


def _tpl_id(case: Case) -> str:
    return case.template if isinstance(case.template, str) else str(case.template.get("id", "inline"))


def code_version() -> str:
    try:
        root = Path(__file__).resolve().parents[1]
        top = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=root, capture_output=True, text=True,
                             encoding="utf-8", errors="replace", timeout=5)
        # only our own checkout: an installed copy inside another project's repository must not report its commit
        own = top.returncode == 0 and Path(top.stdout.strip()).resolve() == root
        sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=root, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=5)
        if own and sha.returncode == 0:
            dirty = subprocess.run(["git", "status", "--porcelain", "--untracked-files=no"], cwd=root,
                                   capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=5).stdout.strip()
            return sha.stdout.strip() + ("-dirty" if dirty else "")
    except (OSError, subprocess.SubprocessError):
        pass
    try:
        from importlib.metadata import version
        return "fsm-mg " + version("fsm-mg")
    except Exception:   # noqa: BLE001 - metadata is optional
        return "unknown"


def sha256(path: Path) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


# ------------------------------------------------------------------ window recovery
COMPARE_SKIP = ("interval_id", "window_id")


def rows_equal(a: dict, b: dict, tol: float = 1e-6) -> bool:
    for k, v in a.items():
        if k in COMPARE_SKIP:
            continue
        w = b.get(k)
        if isinstance(v, (int, float)) and isinstance(w, (int, float)):
            if abs(v - w) > tol:
                return False
        elif str(v) != str(w):
            return False
    return set(a) == set(b)


def recovery_ends(rows: list[dict], base: list[dict], windows: list[dict], horizon_min: float) -> list[float]:
    """recovery_end_min of each window (sorted by start), by the requirement's own definition: the first
    instant >= end_min from which every row up to the next window start (or the horizon end) equals the
    base row with the same start. A window whose tail never re-joins the base ends at the next start."""
    base_at = {round(r["t_start_min"], 6): r for r in base}
    same = [round(r["t_start_min"], 6) in base_at and rows_equal(r, base_at[round(r["t_start_min"], 6)])
            for r in rows]
    out = []
    for k, w in enumerate(windows):
        nxt = windows[k + 1]["start_min"] if k + 1 < len(windows) else horizon_min
        seg = [i for i, r in enumerate(rows) if w["end_min"] - 1e-6 <= r["t_start_min"] < nxt - 1e-6]
        t = nxt
        for i in reversed(seg):
            if not same[i]:
                break
            t = rows[i]["t_start_min"]
        out.append(max(t, w["end_min"]) if seg else max(min(nxt, horizon_min), w["end_min"]))
    return out


def recovery_end_min(rows: list[dict], base: list[dict], end_min: float, horizon_min: float) -> float:
    """Single-window form of recovery_ends (v0.14 API)."""
    return recovery_ends(rows, base, [{"start_min": 0.0, "end_min": end_min}], horizon_min)[0]


def merge_windows(windows: list[dict]) -> list[dict]:
    """Merge overlapping windows (e.g. an islanding event inside a stress spell): one window, joined labels."""
    out: list[dict] = []
    for w in sorted(windows, key=lambda w: w["start_min"]):
        if out and w["start_min"] < out[-1]["end_min"] - 1e-6:
            last = out[-1]
            last["end_min"] = max(last["end_min"], w["end_min"])
            last["label"] = f"{last['label']} + {w['label']}"
        else:
            out.append(dict(w))
    return out


def set_recovery(pkg: Package, base: Package) -> None:
    hz = pkg.manifest["horizon_min"]
    wins = sorted(pkg.manifest["windows"], key=lambda w: w["start_min"])
    ends = recovery_ends(pkg.timeseries, base.timeseries, wins, hz)
    for w, e in zip(wins, ends):
        w.setdefault("recovery_end_min", e)
    pkg.manifest["windows"] = wins
    for rows in (pkg.timeseries, pkg.snapshots):
        for r in rows:
            t = r["t_start_min"]
            r["window_id"] = next((w["window_id"] for w in wins
                                   if w["start_min"] - 1e-6 <= t < w["recovery_end_min"] - 1e-6), "")


# ------------------------------------------------------------------ write
def write(pkg: Package, out_root: str | Path) -> Path:
    d = Path(out_root) / pkg.scenario_id
    d.mkdir(parents=True, exist_ok=True)
    for name, obj in (("manifest.json", pkg.manifest), ("elements.json", pkg.elements), ("states.json", pkg.states)):
        (d / name).write_text(json.dumps(obj, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    _csv(d / "timeseries.csv", pkg.timeseries)
    _csv(d / "events.csv", pkg.events, ["event_id", "type", "t_min", "affected", "state_before", "state_after",
                                        "ext__rule", "ext__t_nominal_min"])
    _csv(d / "snapshots.csv", pkg.snapshots,
         ["snapshot_id", "event_id", "kind", "t_min"] +
         [k for k in (pkg.timeseries[0] if pkg.timeseries else {}) if k not in ("duration_h", "event_id")])
    return d


def _csv(path: Path, rows: list[dict], cols: list[str] | None = None) -> None:
    cols = cols or (list(rows[0]) if rows else [])
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
        w.writeheader()
        for r in rows:
            w.writerow({k: _fmt(r.get(k)) for k in cols})


def _fmt(v):
    if v is None:
        return ""
    if isinstance(v, bool):
        return int(v)
    if isinstance(v, float):
        return repr(0.0 if v == 0 else v)
    return v


# ------------------------------------------------------------------ spec-driven group export
def run_spec(spec_path: str | Path, out_root: str | Path) -> list[dict]:
    """Export a group of packages from a package spec (examples/m7_package/package.json):
    all scenarios share one element registry; window packages are compared with their base."""
    from .checks import check_dir

    spec_path = Path(spec_path)
    spec = json.loads(spec_path.read_text(encoding="utf-8-sig"))
    if spec.get("schema", SCHEMA) != SCHEMA:
        raise PackageError(f"package spec schema must be {SCHEMA!r}")
    base_dir = spec_path.parent
    case_path = base_dir / spec["case"]
    case = load_case(case_path)
    scen = spec.get("scenarios") or []
    if not scen:
        raise PackageError("package spec needs at least one scenario")
    ids = [s["scenario_id"] for s in scen]
    if len(set(ids)) != len(ids):
        raise PackageError("scenario_id must be unique")
    profiles = {s["scenario_id"]: read_profiles(base_dir / s["profiles"]) for s in scen}
    if "rated_mw" in spec:
        raise PackageError("package spec key 'rated_mw' was retired in v0.20: give the nameplate ratings in "
                           "case.json 'rated' (pv_mw AC side, wt_mw, load_imp_mw, load_non_mw)")
    els = elements(case)
    split = spec.get("curtail_split", "pro_rata")
    tpl = resolve_template(spec.get("template") or case.template)
    pkgs: dict[str, Package] = {}
    order = sorted(scen, key=lambda s: s.get("scenario_class", "year") != "year")   # bases first
    for s in order:
        sid = s["scenario_id"]
        cls = s.get("scenario_class", "year")
        if cls not in ("year", "window"):
            raise PackageError(f"{sid}: scenario_class must be year | window")
        c = replace(case, horizon=Horizon(step_h=case.horizon.step_h, hours=case.horizon.hours),
                    events=s.get("events", case.events), template=spec.get("template") or case.template)
        prof = profiles[sid]
        res = run(c, prof, tpl)
        reg = check_run(c, res.rows)
        hashes = {spec_path.name: sha256(spec_path), case_path.name: sha256(case_path),
                  s["profiles"]: sha256(base_dir / s["profiles"])}
        wins = []
        if cls == "window":
            base_id = s.get("base_scenario_id")
            if base_id not in pkgs or pkgs[base_id].manifest["scenario_class"] != "year":
                raise PackageError(f"{sid}: base_scenario_id must name a year scenario of the same spec")
            if not s.get("windows"):
                raise PackageError(f"{sid}: a window scenario needs windows")
            for w in s["windows"]:
                d = {"window_id": w["window_id"], "label": w.get("label", w["window_id"]),
                     "start_min": _mn(w["start_h"]), "end_min": _mn(w["end_h"])}
                if "recovery_end_h" in w:
                    d["recovery_end_min"] = _mn(w["recovery_end_h"])
                wins.append(d)
        pkg = build(c, res, scenario_id=sid, elements_=els, scenario_class=cls,
                    pool=s.get("pool", "typical" if cls == "year" else "stress"),
                    probability=s.get("probability", 1.0 if cls == "year" else None),
                    base_scenario_id=s.get("base_scenario_id"), windows=wins, curtail_split=split,
                    input_hashes=hashes, feasibility_violations=len(reg.violations))
        if cls == "window":
            set_recovery(pkg, pkgs[s["base_scenario_id"]])
        pkgs[sid] = pkg
        write(pkg, out_root)
    report = []
    for sid in ids:
        chk = check_dir(Path(out_root) / sid, write=True)
        from .batch import rated_check
        report.append({"scenario_id": sid, "passed": chk["passed"],
                       "rated_check": rated_check(case, {sid: profiles[sid]}),
                       "failed": [c["id"] for c in chk["items"] if not c["passed"]],
                       "intervals": len(pkgs[sid].timeseries), "events": len(pkgs[sid].events),
                       "windows": pkgs[sid].manifest["windows"]})
    return report


def run_case(case_path: str | Path, out_root: str | Path, scenario_id: str | None = None,
             template: str | None = None) -> dict:
    """`run --package`: a single year package from one case (its own profiles)."""
    from .checks import check_dir

    case_path = Path(case_path)
    case = load_case(case_path)
    if template:
        case = replace(case, template=template)
    prof = read_profiles(case.base_dir / case.profiles)
    tpl = resolve_template(case.template)
    res = run(case, prof, tpl)
    reg = check_run(case, res.rows)
    sid = scenario_id or case_path.parent.name or "case"
    pkg = build(case, res, scenario_id=sid, elements_=elements(case), input_hashes={
        case_path.name: sha256(case_path), case.profiles: sha256(case.base_dir / case.profiles)},
        feasibility_violations=len(reg.violations))
    d = write(pkg, out_root)
    chk = check_dir(d, write=True)
    return {"package": str(d), "passed": chk["passed"], "failed": [c["id"] for c in chk["items"] if not c["passed"]]}
