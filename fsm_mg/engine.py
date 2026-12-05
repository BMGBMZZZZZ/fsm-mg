"""Time-sequential main loop: event splitting, L2 mode transitions and guards, L1 allocation.

v0.1 implements: unplanned islanding (M01/M03, M04/M06 with enter-service delay),
M05 (I->D on critical unserved), device events, non-critical shed / restore guard,
snapshots at event instants. TODO markers list what M2/M3 add.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field

from .balance import Bounds, Segment, allocate_segment, bess_discharge_cap
from .config import Case
from .events import Event, check_stacking, parse_events
from .modes import Mode, ModeMachine
from .templates import Template, resolve_template

EPS = 1e-9


@dataclass
class RunResult:
    rows: list[dict] = field(default_factory=list)
    snapshots: list[dict] = field(default_factory=list)
    transitions: list[dict] = field(default_factory=list)

    def summary(self) -> dict:
        def e(key):
            return sum(r[key] * r["dt_h"] for r in self.rows)
        return {
            "hours": sum(r["dt_h"] for r in self.rows),
            "energy_mwh": {
                "pv": e("p_pv"), "wt": e("p_wt"),
                "load_imp": e("p_load_imp"), "load_non": e("p_load_non"),
                "grid_import": sum(max(r["p_grid"], 0) * r["dt_h"] for r in self.rows),
                "grid_export": sum(max(-r["p_grid"], 0) * r["dt_h"] for r in self.rows),
                "bess_discharge": sum(max(r["p_bess"], 0) * r["dt_h"] for r in self.rows),
                "bess_charge": sum(max(-r["p_bess"], 0) * r["dt_h"] for r in self.rows),
                "gen": e("p_gen"), "curtail": e("p_curt"),
                "shed_non": e("p_shed_non"), "unserved_imp": e("p_unserved_imp"),
                "overshed": e("p_overshed"),
            },
            "eens_mwh": e("p_unserved_imp"),
            "island_hours": sum(r["dt_h"] for r in self.rows if r["mode"] == "I"),
            "dead_hours": sum(r["dt_h"] for r in self.rows if r["mode"] == "D"),
            "max_balance_error_mw": max((abs(r["balance_err"]) for r in self.rows), default=0.0),
            "transitions": len(self.transitions),
        }


def run(case: Case, profiles: list[dict], template: Template | None = None) -> RunResult:
    t = template or resolve_template(case.template)
    events = parse_events(case.events)
    check_stacking(events)
    dt = case.horizon.step_h
    n_steps = min(len(profiles), int(round(case.horizon.hours / dt)))
    horizon = n_steps * dt

    # breakpoints: step grid + event instants (+ grid return after enter-service delay)
    cuts = {i * dt for i in range(n_steps + 1)}
    grid_back: dict[float, Event] = {}
    for ev in events:
        cuts.update({ev.t_h, ev.t_end})
        if ev.kind == "unplanned_islanding":
            tb = ev.t_end + case.grid.t_enter_h
            cuts.add(tb)
            grid_back[round(tb, 9)] = ev
    cuts = sorted(c for c in cuts if 0 <= c <= horizon + EPS)
    event_instants = {round(x, 9) for ev in events for x in (ev.t_h, ev.t_end)} | set(grid_back)

    fsm = ModeMachine(Mode.G, disabled=set(case.disabled_rules))
    soc = case.bess.soc0
    non_on, t_shed = True, None
    res = RunResult()

    for t0, t1 in zip(cuts, cuts[1:]):
        seg_dt = t1 - t0
        if seg_dt <= EPS:
            continue
        step = min(int((t0 + EPS) // dt), n_steps - 1)
        prof = profiles[step]
        active = [e for e in events if e.active(t0)]
        islanded = any(e.kind == "unplanned_islanding" for e in active)
        b = _bounds(case, fsm.mode, active, non_on)

        # ---- L2: mode transitions at segment start
        key = round(t0, 9)
        if islanded and fsm.mode == Mode.G:
            can_pick_up = bess_discharge_cap(case, b, soc, case.bess.soc_min, seg_dt) > EPS or b.gen_units_avail > 0
            fsm.fire("M01" if can_pick_up else "M03", t0, "unplanned_islanding")
        if key in grid_back and fsm.mode in (Mode.I, Mode.D):
            fsm.fire("M04" if fsm.mode == Mode.I else "M06", t0, "grid back + enter-service delay")
        # TODO M2: planned islanding (M02), SOC_bs (M11), gen start-by-SOC & min-run, cycle_charging
        # TODO M3: black start D->B->I (M07-M10)

        # ---- guard: non-critical restore
        if not non_on:
            if fsm.mode == Mode.G:
                non_on = True
            elif fsm.mode == Mode.I and t_shed is not None and t0 - t_shed >= case.loads.t_off_min_h - EPS:
                margin = (bess_discharge_cap(case, b, soc, case.bess.soc_min, seg_dt)
                          + b.gen_units_avail * case.gen.p_unit_mw
                          - (prof["load_imp_mw"] - (prof["pv_mw"] + prof["wt_mw"]) * b.re_factor))
                if soc >= case.loads.soc_restore - EPS and margin >= prof["load_non_mw"] - EPS:
                    non_on = True
        b = _bounds(case, fsm.mode, active, non_on)

        if key in event_instants:
            res.snapshots.append({"t_h": t0, "mode": fsm.mode.value, "soc": soc,
                                  "active_events": [e.kind for e in active],
                                  "gen_units_avail": b.gen_units_avail, "bess_p_max": b.bess_p_max,
                                  "non_critical_on": non_on})

        # ---- L1: allocate
        seg = Segment(prof["pv_mw"], prof["wt_mw"], prof["load_imp_mw"], prof["load_non_mw"], seg_dt)
        a = allocate_segment(case, t, b, seg, soc)
        if "SHED_NON_CRITICAL" in a.flags and non_on:
            non_on, t_shed = False, t0
        if "CRITICAL_UNSERVED" in a.flags and fsm.mode == Mode.I and fsm.can("M05"):
            fsm.fire("M05", t1, "critical unserved after shedding")
        row = {"t_h": t0, "dt_h": seg_dt, "mode": b.mode.value,
               "p_pv": seg.p_pv * b.re_factor, "p_wt": seg.p_wt * b.re_factor,
               "p_load_imp": seg.p_load_imp, "p_load_non": seg.p_load_non}
        row.update({k: v for k, v in asdict(a).items() if k != "flags"})
        row["flags"] = "|".join(a.flags)
        row["balance_err"] = a.balance_error(seg, b.re_factor)
        res.rows.append(row)
        soc = a.soc_end

    res.transitions = fsm.history
    return res


def _bounds(case: Case, mode: Mode, active: list[Event], non_on: bool) -> Bounds:
    imp, exp = case.grid.p_import_max_mw, case.grid.p_export_max_mw
    p_max, e = case.bess.p_mw, case.bess.e_mwh
    failed, k = 0, 1.0
    for ev in active:
        if ev.kind == "grid_derate":
            imp = ev.import_max_mw if ev.import_max_mw is not None else imp
            exp = ev.export_max_mw if ev.export_max_mw is not None else exp
        elif ev.kind == "bess_derate":
            p_max *= (1 - ev.fraction)
            e *= (1 - ev.fraction)     # v0.1: SOC kept as fraction of the derated E (TODO: energy-conserving)
        elif ev.kind == "gen_unit_failure":
            failed += ev.units
        elif ev.kind == "re_drop":
            k *= ev.k
    g = case.gen
    units = max(0, g.n_duty - failed) + min(failed, g.n_standby)   # standby only replaces failed duty units
    return Bounds(mode=mode, grid_import_max=imp if mode == Mode.G else 0.0,
                  grid_export_max=exp if mode == Mode.G else 0.0,
                  bess_p_max=p_max, bess_e_mwh=e, gen_units_avail=units,
                  re_factor=k, non_critical_on=non_on)
