"""Combination enumeration (A): weather scenario x event plan x template, per-element envelope,
EENS / curtailment distributions and section tags. docs/step1-design.md §9.2.

Speed-up (exact, not an approximation): for every (scenario, template) one full-year base run
without events is made. An event plan only changes the trajectory from its first event (or the
start of a planned-islanding prep window) until the state has re-converged to the base run
(grid-connected, no active event, same SOC at a step boundary). Before the window the base run
is in G with no memory other than SOC, so the window run is started from the base SOC at that
step boundary; after re-convergence the base rows are reused. The window is doubled until it
re-converges or reaches the horizon. tests/test_m5.py checks the splice against full runs.
"""
from __future__ import annotations

import json
import math
import time
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass, field, replace
from pathlib import Path

from .config import Case, Horizon, load_case
from .engine import run
from .events import event_plan, generate_deterministic, sweep_starts
from .io import read_profiles
from .scenarios import build_scenarios, quantile, read_weather
from .sections import section_list, tag_sections
from .templates import PRESETS, Template, resolve_template

ENV_KEYS = ("p_bess", "p_grid", "p_gen", "p_curt", "p_shed_non", "p_unserved_imp", "soc_total_end")
METRICS = ("eens_mwh", "shed_non_mwh", "curtail_mwh", "gen_mwh", "grid_import_mwh", "grid_export_mwh",
           "island_h", "dead_h", "blackstart_h")


class BatchError(ValueError):
    pass


# ------------------------------------------------------------------ metrics and envelope
def _metrics(rows: list[dict], t_from: float = -math.inf, t_to: float = math.inf) -> dict[str, float]:
    m = dict.fromkeys(METRICS, 0.0)
    for r in rows:
        if not (t_from - 1e-9 <= r["t_h"] < t_to - 1e-9):
            continue
        d = r["dt_h"]
        m["eens_mwh"] += r["p_unserved_imp"] * d
        m["shed_non_mwh"] += r["p_shed_non"] * d
        m["curtail_mwh"] += r["p_curt"] * d
        m["gen_mwh"] += r["p_gen"] * d
        m["grid_import_mwh"] += max(r["p_grid"], 0.0) * d
        m["grid_export_mwh"] += max(-r["p_grid"], 0.0) * d
        m["island_h"] += d if r["mode"] == "I" else 0.0
        m["dead_h"] += d if r["mode"] == "D" else 0.0
        m["blackstart_h"] += d if r["mode"] == "B" else 0.0
    return m


class Envelope:
    """Per base step: min / max over all combinations of each element (segments overlapping the step)."""

    def __init__(self, n_steps: int, step_h: float):
        self.n, self.dt = n_steps, step_h
        self.lo = {k: [math.inf] * n_steps for k in ENV_KEYS}
        self.hi = {k: [-math.inf] * n_steps for k in ENV_KEYS}

    def add(self, rows: list[dict], t_from: float = -math.inf, t_to: float = math.inf) -> None:
        for r in rows:
            if not (t_from - 1e-9 <= r["t_h"] < t_to - 1e-9):
                continue
            i0 = int(r["t_h"] / self.dt + 1e-9)
            i1 = max(i0 + 1, int(math.ceil((r["t_h"] + r["dt_h"]) / self.dt - 1e-9)))
            for k in ENV_KEYS:
                v = r[k]
                lo, hi = self.lo[k], self.hi[k]
                for i in range(i0, min(i1, self.n)):
                    if v < lo[i]:
                        lo[i] = v
                    if v > hi[i]:
                        hi[i] = v

    def merge(self, other: "Envelope") -> None:
        for k in ENV_KEYS:
            self.lo[k] = [min(a, b) for a, b in zip(self.lo[k], other.lo[k])]
            self.hi[k] = [max(a, b) for a, b in zip(self.hi[k], other.hi[k])]

    def rows(self) -> list[dict]:
        out = []
        for i in range(self.n):
            r = {"t_h": i * self.dt}
            for k in ENV_KEYS:
                r[k + "_min"], r[k + "_max"] = self.lo[k][i], self.hi[k][i]
            out.append(r)
        return out


# ------------------------------------------------------------------ window run (exact splice)
@dataclass
class Window:
    rows: list[dict]
    t0: float
    t_conv: float
    runs: int = 1
    event_soc: list[dict] = field(default_factory=list)   # §9.4, absolute times
    transitions: list[dict] = field(default_factory=list)  # mode transitions, absolute times (M7b packages)


def _soc_at_boundaries(case: Case, base_rows: list[dict]) -> dict[float, float]:
    out = {0.0: case.bess.soc0}
    for r in base_rows:
        out[round(r["t_h"] + r["dt_h"], 9)] = r["soc_end"]
    return out


def run_window(case: Case, profiles: list[dict], tpl: Template, events: list[dict],
               soc_at: dict[float, float], min_window_h: float = 48.0) -> Window:
    dt = case.horizon.step_h
    horizon = len(profiles) * dt
    lead = [e["t_h"] - (e.get("prep_h", 4.0) if e["kind"] == "planned_islanding" else 0.0) for e in events]
    t0 = max(0.0, math.floor(min(lead) / dt + 1e-9) * dt)
    i0 = int(round(t0 / dt))
    last_end = max(e["t_h"] + e["dur_h"] for e in events)
    soc0 = min(max(soc_at[round(t0, 9)], case.bess.soc_min), case.bess.soc_max)
    # the K16 look-ahead (engine.bs_lookahead) may look T_bs + hold_h past any instant of the outage; the window
    # must hold that span, otherwise the look-ahead is clipped at the window end and differs from a full run
    tail = min_window_h
    if case.blackstart.enabled:
        tail = max(tail, case.blackstart.duration_h + case.bs_hold_h + case.grid.t_enter_h)
    w = max(min_window_h, last_end - t0 + tail)
    shifted = [{**e, "t_h": e["t_h"] - t0} for e in events]
    runs = 0
    while True:
        n = int(round(min(horizon - t0, w) / dt))
        cw = replace(case, horizon=Horizon(step_h=dt, hours=n * dt), bess=replace(case.bess, soc0=soc0),
                     events=shifted)
        res = run(cw, profiles[i0:i0 + n], tpl)
        runs += 1
        rows = [{**r, "t_h": r["t_h"] + t0} for r in res.rows]
        ev_soc = [{**x, "t_h": x["t_h"] + t0, "t_back_h": x["t_back_h"] + t0,
                   "short_at_h": None if x["short_at_h"] is None else x["short_at_h"] + t0} for x in res.event_soc]
        trans = [{**h, "t_h": h["t_h"] + t0} for h in res.transitions]
        for k, r in enumerate(rows):
            t_end = r["t_h"] + r["dt_h"]
            if t_end < last_end - 1e-9 or abs(t_end / dt - round(t_end / dt)) > 1e-9:
                continue
            if r["mode"] == "G" and not r["events"] and r["gen_state"] == "OFF" \
                    and abs(r["soc_end"] - soc_at.get(round(t_end, 9), math.nan)) < 1e-9:
                return Window(rows[:k + 1], t0, round(t_end, 9), runs, ev_soc,
                              [h for h in trans if h["t_h"] < t_end - 1e-9])
        if t0 + n * dt >= horizon - 1e-9:
            return Window(rows, t0, horizon, runs, ev_soc, trans)
        w *= 2


def splice(base_rows: list[dict], win: Window) -> list[dict]:
    pre = [r for r in base_rows if r["t_h"] < win.t0 - 1e-9]
    post = [r for r in base_rows if r["t_h"] >= win.t_conv - 1e-9]
    return pre + win.rows + post


# ------------------------------------------------------------------ one (scenario, template) pair
EVENT_SOC_KEYS = ("soc_req", "soc_start", "soc_margin", "event_status")
EVENT_SOC_NONE = {k: None for k in EVENT_SOC_KEYS}


def _event_soc_cols(ev_soc: list[dict]) -> dict:
    """§9.4 for the plan's (single) islanding event; the worst margin if a plan held several."""
    if not ev_soc:
        return dict(EVENT_SOC_NONE)
    x = min(ev_soc, key=lambda r: r["margin"])
    return {"soc_req": x["soc_req"], "soc_start": x["soc_start"], "soc_margin": x["margin"],
            "event_status": x["status"]}



def _templates(spec) -> list[Template]:
    if spec in (None, "*"):
        return [PRESETS[k] for k in sorted(PRESETS)]
    return [resolve_template(t) for t in spec]


def _plan_label(events: list[dict]) -> str:
    return "+".join(f"{e['kind']}@{e['t_h']:g}h/{e['dur_h']:g}h" for e in events)


def _run_pair(args) -> dict:
    case, scen_name, profile, tpl, ev_spec, min_window_h, pk, pc = (*args, None, None)[:8]
    dt = case.horizon.step_h
    n_steps = int(round(case.horizon.hours / dt))
    if len(profile) < n_steps:
        raise BatchError(f"{scen_name}: profile has {len(profile)} rows, horizon needs {n_steps}")
    profile = profile[:n_steps]
    cb = replace(case, events=[], horizon=Horizon(step_h=dt, hours=n_steps * dt))
    t_start = time.perf_counter()
    base = run(cb, profile, tpl)
    t_base = time.perf_counter() - t_start
    base_rows = base.rows
    soc_at = _soc_at_boundaries(cb, base_rows)
    env = Envelope(n_steps, dt)
    env.add(base_rows)
    secs = tag_sections(base_rows, f"{scen_name}|{tpl.id}|base")
    base_m = _metrics(base_rows)
    base_min_soc = min(r["soc_total_end"] for r in base_rows)
    combos = [{"scenario": scen_name, "template": tpl.id, "plan": "base", **base_m, "min_soc": base_min_soc,
               **EVENT_SOC_NONE}]
    exp = _PairExport(pk, cb, scen_name, tpl, profile, base) if pk else None
    pc = pc if pc and pc["template"] == tpl.id else None     # v0.20 p_curves: only the chosen template
    pc_best: dict[str, list] = {}                            # group -> [key, label, events, window, extra]
    if pc:
        from . import pcurves
        pc_hours = int(round(n_steps * dt))
        pc_base = pcurves.hourly(base_rows, pc_hours, pc["curtail_split"])
        pc_peak = pcurves.ImportPeak(base_rows, pc_base, pc["curtail_split"]) if pc["max_import_event"] else None
        # v0.22: layer-1 state, on flags, SOC per hour and the operating modes (windows only for window classes)
        pc_info = pc["scen_info"][scen_name]
        pc_soc0 = base.e_stored0_mwh / cb.bess.e_mwh if cb.bess.e_mwh > 0 else 0.0
        pc_segs = pcurves.segments(base_rows, cb, [], pc["curtail_split"])
        pc_win = _stress_windows_h(cb, base, tpl, pc_info, pc["profiles"][pc_info["base_scenario"]][:n_steps]) \
            if pc_info["class"] == "window" else []
        pc_base_st = {"states": pcurves.hour_states(pc_segs, pc_hours, pc_soc0),
                      "modes": pcurves.modes(pc_segs, pc_win if pc_info["class"] == "window" else None),
                      "reps": pcurves.mode_reps(pc_segs, pc_win if pc_info["class"] == "window" else None,
                                                pc["rep_min_dt_h"]),
                      "windows_h": pc_win}
    if exp:
        combos[0]["package_id"] = exp.base_id
    mode = ev_spec.get("mode", "none")
    win_runs, win_time = 0, 0.0

    def do(events: list[dict], label: str, export: str | None = None) -> dict:
        nonlocal win_runs, win_time
        t1 = time.perf_counter()
        w = run_window(cb, profile, tpl, events, soc_at, min_window_h)
        win_time += time.perf_counter() - t1
        win_runs += w.runs
        m = _metrics(base_rows)
        part = _metrics(base_rows, w.t0, w.t_conv)
        win = _metrics(w.rows)
        m = {k: m[k] - part[k] + win[k] for k in METRICS}
        outside = [r["soc_total_end"] for r in base_rows if r["t_h"] < w.t0 - 1e-9 or r["t_h"] >= w.t_conv - 1e-9]
        min_soc = min([r["soc_total_end"] for r in w.rows] + outside)
        env.add(w.rows)
        combo = f"{scen_name}|{tpl.id}|{label}"
        tag_sections(w.rows, combo, secs)
        c = {"scenario": scen_name, "template": tpl.id, "plan": label, **m, "min_soc": min_soc,
             "window_h": [w.t0, w.t_conv], **_event_soc_cols(w.event_soc)}
        combos.append(c)
        if exp and export:
            c["package_id"] = exp.combo(events, w, export, label)
        elif exp and label.startswith("sweep:"):
            exp.offer(c, events, w, label)
        if pc:
            cand = []
            if pc["worst_event"]:
                cand.append((pcurves.WORST_GROUP, SWEEP_KEY(c, events[0]["t_h"]), {}))
            if pc_peak:
                pk_mw = pc_peak.peak(w.rows, w.t0, w.t_conv)
                cand.append((pcurves.IMPORT_GROUP, (-round(pk_mw, 9), -c["grid_import_mwh"], -c["eens_mwh"],
                                                    events[0]["t_h"]), {"p_grid_peak_mw": pk_mw}))
            for grp, key, extra in cand:
                if grp not in pc_best or key < pc_best[grp][0]:
                    pc_best[grp] = [key, label, events, w, extra]
        return c

    isl, dev = ev_spec.get("islanding"), ev_spec.get("device")
    if mode == "case" and case.events:
        do(list(case.events), "case:" + _plan_label(case.events), "case")
    elif mode == "deterministic":
        ev = generate_deterministic(base_rows, isl, dev, dt, soc0=cb.bess.soc0)
        do(ev, "det:" + _plan_label(ev), f"det_t{ev[0]['t_h']:g}")
    elif mode == "sweep":
        sw = ev_spec.get("sweep", {})
        coarse, fine = sw.get("coarse_step_h", 24.0), sw.get("fine_step_h", dt)
        top = sw.get("refine_top", 3)
        lead = isl.get("prep_h", 4.0) if isl["kind"] == "planned_islanding" else 0.0
        horizon = n_steps * dt
        done: dict[float, dict] = {}
        for t in sweep_starts(horizon, isl["dur_h"], coarse, lead, sw.get("t_from", 0.0), sw.get("t_to")):
            ev = event_plan(t, isl, dev)
            done[t] = do(ev, "sweep:" + _plan_label(ev))
        worst = sorted(done, key=lambda t: (-done[t]["eens_mwh"], -done[t]["shed_non_mwh"], done[t]["min_soc"], t))
        t_from, t_to = sw.get("t_from", 0.0), sw.get("t_to")
        for tc in worst[:top]:
            # refine around tc, never outside the user's [t_from, t_to]
            hi = tc + coarse - fine if t_to is None else min(t_to, tc + coarse - fine)
            for t in sweep_starts(horizon, isl["dur_h"], fine, lead, max(t_from, tc - coarse + fine), hi):
                if t not in done:
                    ev = event_plan(t, isl, dev)
                    done[t] = do(ev, "sweep:" + _plan_label(ev))
    elif mode not in ("none", "case"):
        raise BatchError(f"unknown events.mode {mode!r}")
    if exp:
        exp.flush_sweep()
    p_curves = None
    if pc:
        p_curves = {"scenario": scen_name, "template": tpl.id, "base": pc_base, "base_st": pc_base_st,
                    "events": {}}
        for grp, (key, label, events, w, extra) in pc_best.items():
            rows = splice(base_rows, w)
            segs = pcurves.segments(rows, cb, events, pc["curtail_split"])
            win = [[w.t0, w.t_conv]]
            p_curves["events"][grp] = {"key": key, "plan": label, "window_h": [w.t0, w.t_conv], **extra,
                                       "cols": pcurves.hourly(rows, pc_hours, pc["curtail_split"]),
                                       "_st": {"states": pcurves.hour_states(segs, pc_hours, pc_soc0),
                                               "modes": pcurves.modes(segs, win),
                                               "reps": pcurves.mode_reps(segs, win, pc["rep_min_dt_h"]),
                                               "windows_h": win}}
    return {"combos": combos, "env": env, "sections": secs, "p_curves": p_curves,
            "timing": {"base_s": t_base, "window_s": win_time, "window_runs": win_runs,
                       "package_s": exp.seconds if exp else 0.0, "packages": exp.written if exp else []}}


# ------------------------------------------------------------------ delivery packages (M7b, §9.3)
SWEEP_KEY = lambda c, t: (-c["eens_mwh"], -c["shed_non_mwh"], c["min_soc"], t)   # noqa: E731 - same order as refine


class _PairExport:
    """balance-output.v1 packages of one (scenario, template) pair, written inside the worker (§9.3):
    the base (year, or window over the embedding year scenario), the case / deterministic plan or the
    export_top worst sweep plans (window packages over the base, spliced rows). The year base of a
    stress scenario is re-run here (deterministic, identical to the one its own pair writes) so the
    recovery ends can be found without crossing processes."""

    def __init__(self, pk: dict, cb: Case, scen: str, tpl: Template, profile: list[dict], base) -> None:
        from .feasibility import check_run
        from .package import build, set_recovery, write
        self._build, self._set_rec, self._write, self._check = build, set_recovery, write, check_run
        t = time.perf_counter()
        self.pk, self.cb, self.scen, self.tpl, self.base = pk, cb, scen, tpl, base
        self.info = pk["scenarios"][scen]
        self.top: list[tuple] = []
        self.written: list[str] = []
        self.base_id = self._sid("base")
        if self.info["class"] == "year":
            self.base_pkg = self._pkg(base, cb, self.base_id, "year", [], None)
            self.year_pkg = self.base_pkg
            self._write(self.base_pkg, pk["out"])
        else:
            into = self.info["base_scenario"]
            prof = pk["profiles"][into]
            into_res = run(cb, prof, tpl)
            self.year_pkg = self._pkg(into_res, cb, f"{into}__{tpl.id}__base", "year", [], None, write=False)
            self.base_pkg = self._pkg(base, cb, self.base_id, "window", [dict(w) for w in self.info["windows"]],
                                      self.year_pkg)
            self._write(self.base_pkg, pk["out"])
        self.written.append(self.base_id)
        self.seconds = time.perf_counter() - t

    def _sid(self, plan: str) -> str:
        return f"{self.scen}__{self.tpl.id}__{plan}"

    def _pkg(self, res, case, sid, cls, windows, base_pkg, write=True):
        info = self.info
        pkg = self._build(case, res, scenario_id=sid, elements_=self.pk["elements"], scenario_class=cls,
                          pool=info["pool"], probability=info["probability"],
                          base_scenario_id=base_pkg.scenario_id if base_pkg else None, windows=windows,
                          curtail_split=self.pk["curtail_split"], input_hashes=self.pk["hashes"],
                          feasibility_violations=len(self._check(case, res.rows).violations) if write else None)
        if base_pkg is not None:
            self._set_rec(pkg, base_pkg)
        return pkg

    def combo(self, events: list[dict], w: Window, plan: str, label: str) -> str:
        from .engine import RunResult
        from .package import merge_windows
        t = time.perf_counter()
        sid = self._sid(plan)
        rows = splice(self.base.rows, w)
        res = RunResult(rows=rows, transitions=w.transitions, e_stored0_mwh=self.base.e_stored0_mwh,
                        eta_ch=self.base.eta_ch, eta_dis=self.base.eta_dis)
        c = replace(self.cb, events=list(events))
        ev_win = {"window_id": "E1", "label": label.split(":", 1)[-1], "start_min": round(w.t0 * 60, 6),
                  "end_min": round(max(e["t_h"] + e["dur_h"] for e in events) * 60, 6)}
        wins = merge_windows([dict(x) for x in self.info["windows"]] + [ev_win])
        pkg = self._pkg(res, c, sid, "window", wins, self.year_pkg)
        self._write(pkg, self.pk["out"])
        self.written.append(sid)
        self.seconds += time.perf_counter() - t
        return sid

    def offer(self, c: dict, events: list[dict], w: Window, label: str) -> None:
        k = self.pk["export_top"]
        if k <= 0:
            return
        t0 = events[0]["t_h"]
        self.top.append((SWEEP_KEY(c, t0), t0, c, events, w, label))
        self.top.sort(key=lambda x: x[0])
        del self.top[k:]

    def flush_sweep(self) -> None:
        for _, t0, c, events, w, label in self.top:
            c["package_id"] = self.combo(events, w, f"sweep_t{t0:g}", label)
        self.top = []


def scenario_info(spec: dict, scen: dict) -> dict:
    """Class / pool / base scenario / windows / probability per scenario, as the packages label them (§9.3);
    shared by the package export and the p_curves groups (v0.22)."""
    stress = {f"{st.get('into', 'TMY')}+{st['kind']}{st['days']:g}d": st for st in spec.get("stress") or []}
    labels = {"low_re": "风光同枯", "heat": "极热周"}
    prob = (spec.get("package") or {}).get("probability") or {}
    info = {}
    for name, sc in scen.items():
        st = stress.get(name)
        typical = name in ("TMY", "case")
        if st and not st.get("growth"):
            m = sc["meta"]
            win = {"window_id": "W1", "label": labels.get(st["kind"], st["kind"]),
                   "start_min": round(m["start_h"] * 60, 6), "end_min": round((m["start_h"] + m["length_h"]) * 60, 6)}
            info[name] = {"class": "window", "pool": "stress", "base_scenario": st.get("into", "TMY"), "windows": [win]}
        else:     # whole-year scenarios; load growth acts on the whole year (§7.2)
            info[name] = {"class": "year", "pool": "typical" if typical else "stress", "base_scenario": None,
                          "windows": []}
        info[name]["probability"] = prob.get(name, 1.0 if typical else None)
    unknown = set(prob) - set(scen)
    if unknown:
        raise BatchError(f"package.probability names unknown scenarios {sorted(unknown)}")
    return info


def _stress_windows_h(cb: Case, base, tpl: Template, info: dict, into_profile: list[dict]) -> list[list[float]]:
    """[[start_h, recovery_end_h)] of a stress-window scenario, recovery end by the package rule
    (package.recovery_ends against the year base of the embedding scenario, same template)."""
    from .package import build, elements, recovery_ends
    into = run(cb, into_profile, tpl)
    el = elements(cb)
    pk = build(cb, base, scenario_id="s", elements_=el)
    pb = build(cb, into, scenario_id="b", elements_=el)
    wins = sorted((dict(w) for w in info["windows"]), key=lambda w: w["start_min"])
    ends = recovery_ends(pk.timeseries, pb.timeseries, wins, pk.manifest["horizon_min"])
    return [[w["start_min"] / 60.0, e / 60.0] for w, e in zip(wins, ends)]


def package_plan(spec: dict, base_dir: Path, e: dict, out: Path) -> dict:
    """Static part of the export shared by all pairs: classes / pools / windows per scenario,
    the element registry over all scenario profiles (one registry per batch), hashes."""
    import hashlib

    from .package import elements as elements_
    ps = spec.get("package") or {}
    scen = e["scenarios"]
    dt = e["case"].horizon.step_h
    n = int(round(e["case"].horizon.hours / dt))
    profiles = {k: v["profile"][:n] for k, v in scen.items()}
    info = scenario_info(spec, scen)
    hashes = {"batch.json (canonical)": hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()}
    for key in ("case", "weather"):
        if spec.get(key):
            hashes[spec[key]] = hashlib.sha256((base_dir / spec[key]).read_bytes()).hexdigest()
    return {"out": str(out), "export_top": ps.get("export_top", 3), "curtail_split": ps.get("curtail_split", "pro_rata"),
            "elements": elements_(e["case"]),
            "scenarios": info, "profiles": profiles, "hashes": hashes}


def _check_one(d: str) -> dict:
    from .checks import check_dir
    chk = check_dir(d, write=True)
    return {"dir": d, "passed": chk["passed"], "failed": [i["id"] for i in chk["items"] if not i["passed"]]}


def rated_check(case: Case, profile_sets: dict[str, list[dict]]) -> dict | None:
    from dataclasses import asdict

    from .config import RATED_TOL_MW, rated_warnings
    if case.rated is None:
        return None
    return {"rated_mw": asdict(case.rated), "tolerance_mw": RATED_TOL_MW,
            "warnings": rated_warnings(case.rated, profile_sets)}


def _collect_p_curves(parts: list[dict], pc: dict, scen_order: list[str]) -> dict:
    """One base group per scenario (batch order) + per event group the best plan over all scenarios (§9.5)."""
    from .pcurves import IMPORT_GROUP, WORST_GROUP
    rules = {WORST_GROUP: "max EENS, then max shed_non, then min SOC, then earliest",
             IMPORT_GROUP: "max hourly P_GRID (import) peak over the year, then max import energy, then max EENS, "
                           "then earliest"}
    got = {p["p_curves"]["scenario"]: p["p_curves"] for p in parts if p.get("p_curves")}
    info = pc["scen_info"]
    groups = []
    for s in scen_order:
        win = info[s]["class"] == "window"
        groups.append({"name": s, "scenario": s, "template": pc["template"], "plan": "base",
                       "scenario_class": info[s]["class"], "base_group": info[s]["base_scenario"] if win else None,
                       "probability": info[s]["probability"], "cols": got[s]["base"], **got[s]["base_st"]})
    for grp in (WORST_GROUP, IMPORT_GROUP):
        cand = [(got[s]["events"][grp]["key"], i, s) for i, s in enumerate(scen_order) if grp in got[s]["events"]]
        if cand:
            _, _, s = min(cand)
            w = got[s]["events"][grp]
            groups.append({"name": grp, "scenario": s, "template": pc["template"], "plan": w["plan"],
                           "window_h": w["window_h"], "rule": rules[grp],
                           **{k: v for k, v in w.items() if k not in ("key", "plan", "window_h", "cols", "_st")},
                           # question 22a (v0.22): an event plan is checked one by one, never weighted -> null
                           "scenario_class": "window", "base_group": s, "probability": None,
                           "cols": w["cols"], **w["_st"]})
    hours = len(groups[0]["cols"])
    return {"groups": groups, "hours": hours, "template": pc["template"], "curtail_split": pc["curtail_split"],
            "registry": pc["registry"], "rep_min_dt_h": pc["rep_min_dt_h"]}


# ------------------------------------------------------------------ enumeration
def count_combinations(n_scen: int, n_tpl: int, ev_spec: dict, horizon_h: float, step_h: float = 1.0) -> int:
    """Upper bound of runs. step_h: the case step, the default fine_step_h of the sweep (as in _run_pair)."""
    mode = ev_spec.get("mode", "none")
    per = 1
    if mode in ("case", "deterministic"):
        per += 1
    elif mode == "sweep":
        isl, sw = ev_spec["islanding"], ev_spec.get("sweep", {})
        coarse = sw.get("coarse_step_h", 24.0)
        fine = sw.get("fine_step_h", step_h)
        lead = isl.get("prep_h", 4.0) if isl["kind"] == "planned_islanding" else 0.0
        per += len(sweep_starts(horizon_h, isl["dur_h"], coarse, lead, sw.get("t_from", 0.0), sw.get("t_to")))
        # refine span [tc - coarse + fine, tc + coarse - fine]: at most floor(2 coarse / fine - 2) + 1 fine-grid points;
        # tc itself (already run) is one of them when coarse / fine is a whole number
        n_ref = math.floor((2 * coarse - 2 * fine) / fine + 1e-9) + 1
        if abs(coarse / fine - round(coarse / fine)) < 1e-9:
            n_ref -= 1
        per += sw.get("refine_top", 3) * max(0, n_ref)
    return n_scen * n_tpl * per


def pxx_pick(spec: dict) -> str:
    """Contract version 2 (v0.20) changed the default to outward; a file that declares
    schema_version = 1 and omits pxx_pick keeps the version-1 rule (nearest)."""
    if "pxx_pick" in spec:
        return spec["pxx_pick"]
    return "nearest" if spec.get("schema_version") == 1 else "outward"


def enumerate_combinations(spec: dict, base_dir: Path | str = ".") -> dict:
    """Resolve a batch spec into case, scenario profiles, templates and the upper bound of runs."""
    from .schema import errors
    errs = errors(spec, "batch")
    if errs:
        raise BatchError("batch spec schema: " + "; ".join(errs))
    base_dir = Path(base_dir)
    case = load_case(base_dir / spec["case"])
    if spec.get("weather"):
        data = read_weather(base_dir / spec["weather"])
        scen = build_scenarios(data, spec.get("scenarios", ["TMY"]), case.horizon.step_h,
                               spec.get("stress"), spec.get("tmy_weights"), pxx_pick(spec))
    else:
        if not case.profiles:
            raise BatchError("batch needs 'weather' or case.profiles")
        scen = {"case": {"profile": read_profiles(case.base_dir / case.profiles), "meta": {}}}
    tpls = _templates(spec.get("templates", "*"))
    ev_spec = spec.get("events", {"mode": "none"})
    if ev_spec.get("mode") in ("deterministic", "sweep") and not ev_spec.get("islanding"):
        raise BatchError("events.islanding is required for deterministic / sweep")
    ids = [t.id for t in tpls]
    dup = sorted({i for i in ids if ids.count(i) > 1})
    if dup:
        raise BatchError(f"template ids must be unique (labels and package directories use them): {dup}; "
                         "give every inline template its own 'id'")
    from .config import ConfigError
    from .validation import cycle_charging_check
    for t in tpls:                  # the check engine.run makes per run, before any run (v0.21 question 20)
        try:
            cycle_charging_check(case, t)
        except ConfigError as exc:
            raise ConfigError(str(exc), [{"message": str(exc), "pointers": ["/templates", "/case"]}]) from None
    n = count_combinations(len(scen), len(tpls), ev_spec, case.horizon.hours, case.horizon.step_h)
    cap = spec.get("max_combinations", 2000)
    if n > cap:
        raise BatchError(f"{n} combinations (upper bound) > max_combinations = {cap}; "
                         "coarsen the sweep, reduce scenarios / templates, or raise the cap")
    return {"case": case, "scenarios": scen, "templates": tpls, "events": ev_spec, "n_upper": n}


@dataclass
class BatchResult:
    combos: list[dict] = field(default_factory=list)
    envelope: Envelope | None = None
    sections: dict = field(default_factory=dict)
    scenarios_meta: dict = field(default_factory=dict)
    timing: dict = field(default_factory=dict)
    p_curves: dict | None = None      # v0.20: {"groups": [...], "hours": n, "template", "curtail_split"}
    rated_check: dict | None = None   # v0.20: nameplate vs curve maxima of every scenario (warnings only)
    p_curves_passed: bool = True      # v0.22: p_curves self-checks (set by write_batch); False -> batch exit code 1

    def distributions(self) -> dict:
        out = {}
        for k in METRICS + ("min_soc",):
            v = sorted(c[k] for c in self.combos)
            out[k] = {"min": v[0], "p50": quantile(v, 0.5), "p90": quantile(v, 0.9), "max": v[-1]}
        ev = [c for c in self.combos if c.get("soc_req") is not None]
        if ev:   # event plans only; p10 of the margin is the low tail that matters
            v = sorted(c["soc_margin"] for c in ev)
            out["soc_margin"] = {"min": v[0], "p10": quantile(v, 0.1), "p50": quantile(v, 0.5), "max": v[-1],
                                 "n": len(v), "n_negative": sum(x < 0 for x in v)}
            st: dict[str, int] = {}
            for c in ev:
                st[c["event_status"]] = st.get(c["event_status"], 0) + 1
            out["event_status"] = st
        return out


def run_batch(spec: dict, base_dir: Path | str = ".", workers: int = 1,
              package_dir: Path | str | None = None) -> BatchResult:
    """package_dir: write balance-output.v1 packages there (§9.3; spec 'package' block, M7b)."""
    t_all = time.perf_counter()
    e = enumerate_combinations(spec, base_dir)
    case = e["case"]
    min_w = spec.get("window_min_h", 48.0)
    pk = None
    if package_dir is not None:
        Path(package_dir).mkdir(parents=True, exist_ok=True)
        pk = package_plan(spec, Path(base_dir), e, Path(package_dir))
    from . import pcurves
    pc = pcurves.config(spec, [t.id for t in e["templates"]])
    if pc and abs(case.horizon.hours - round(case.horizon.hours)) > 1e-9:
        raise BatchError(f"p_curves needs a whole number of hours, horizon is {case.horizon.hours:g} h")
    if pc:     # v0.22: group classes / probabilities as the packages label them; embedding years of stress windows
        info = scenario_info(spec, e["scenarios"])
        n_st = int(round(case.horizon.hours / case.horizon.step_h))
        into = {i["base_scenario"] for i in info.values() if i["class"] == "window"}
        miss = sorted(into - set(e["scenarios"]))
        if miss:
            raise BatchError(f"p_curves: stress windows embed into scenarios that are not in the batch: {miss}")
        pc = {**pc, "scen_info": info, "registry": pcurves.registry(case),
              "profiles": {k: e["scenarios"][k]["profile"][:n_st] for k in into}}
    jobs = [(case, s, sc["profile"], t, e["events"], min_w, pk, pc)
            for s, sc in e["scenarios"].items() for t in e["templates"]]
    if workers > 1:
        with ProcessPoolExecutor(max_workers=workers) as ex:
            parts = list(ex.map(_run_pair, jobs))
    else:
        parts = [_run_pair(j) for j in jobs]
    res = BatchResult(scenarios_meta={k: v["meta"] for k, v in e["scenarios"].items()})
    res.rated_check = rated_check(case, {k: v["profile"] for k, v in e["scenarios"].items()})
    for p in parts:
        res.combos.extend(p["combos"])
        if res.envelope is None:
            res.envelope = p["env"]
        else:
            res.envelope.merge(p["env"])
        for tag, sec in p["sections"].items():
            cur = res.sections.get(tag)
            if cur is None or sec["score"] > cur["score"] + 1e-9:
                res.sections[tag] = sec
    if pc:
        res.p_curves = _collect_p_curves(parts, pc, list(e["scenarios"]))
    res.timing = {"total_s": time.perf_counter() - t_all, "pairs": len(jobs), "combinations": len(res.combos),
                  "upper_bound": e["n_upper"], "workers": workers,
                  "base_runs_s": sum(p["timing"]["base_s"] for p in parts),
                  "window_runs": sum(p["timing"]["window_runs"] for p in parts),
                  "window_runs_s": sum(p["timing"]["window_s"] for p in parts)}
    if pk:
        t_chk = time.perf_counter()
        dirs = [str(Path(package_dir) / sid) for p in parts for sid in p["timing"]["packages"]]
        if workers > 1:
            with ProcessPoolExecutor(max_workers=workers) as ex:
                chk = list(ex.map(_check_one, dirs))
        else:
            chk = [_check_one(d) for d in dirs]
        size = sum(f.stat().st_size for d in dirs for f in Path(d).iterdir())
        res.timing["package"] = {
            "dir": str(package_dir), "packages": len(dirs), "export_cpu_s": sum(p["timing"]["package_s"] for p in parts),
            "check_s": time.perf_counter() - t_chk, "bytes": size, "mb": round(size / 2 ** 20, 1),
            "all_passed": all(c["passed"] for c in chk), "failed": [c for c in chk if not c["passed"]]}
        res.timing["total_s"] = time.perf_counter() - t_all
    return res


def write_batch(res: BatchResult, out_dir: str | Path) -> Path:
    import csv
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    keys = ["scenario", "template", "plan", *METRICS, "min_soc", *EVENT_SOC_KEYS]
    if "package" in res.timing:    # M7b: link each exported combination to its package directory
        keys.append("package_id")
    with open(out / "combos.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=keys, extrasaction="ignore")
        w.writeheader()
        w.writerows(res.combos)
    env = res.envelope.rows()
    with open(out / "envelope.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(env[0]))
        w.writeheader()
        w.writerows(env)
    (out / "sections.json").write_text(json.dumps(section_list(res.sections), ensure_ascii=False, indent=2),
                                       encoding="utf-8")
    summary = {"timing": res.timing, "distributions": res.distributions(), "scenarios": res.scenarios_meta}
    if res.rated_check is not None:
        summary["rated_check"] = res.rated_check
    if res.p_curves is not None:     # v0.20, §9.5: only when the batch spec has a p_curves block
        from . import pcurves
        pcv = res.p_curves
        b = pcv["registry"]["BESS"]
        chk = pcurves.write(pcv["groups"], pcv["hours"], out / "p_curves.csv", (b["soc_min"], b["soc_max"]))
        checks = chk.pop("checks")
        res.p_curves_passed = checks["passed"]
        summary["p_curves"] = {
            **chk, "template": pcv["template"], "curtail_split": pcv["curtail_split"],
            "rated_mw": (res.rated_check or {}).get("rated_mw"),
            "sign": "+ delivers into the system, - absorbs; P_BESS discharge +, P_GRID import +, loads -",
            "elements": list(pcurves.ELEMENTS), "state_columns": list(pcurves.STATE_COLS),
            "registry": pcv["registry"],
            "rep_min_dt_h": pcv["rep_min_dt_h"],
            "groups": [{k: v for k, v in g.items() if k not in ("cols", "states", "modes", "reps")}
                       for g in pcv["groups"]],
            "checks": checks}
    (out / "batch_summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    return out


def envelope(res: BatchResult) -> list[dict]:   # v0.1 name kept
    return res.envelope.rows()
