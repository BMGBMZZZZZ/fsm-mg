"""Feasible region B: per-segment [P_min, P_max] for BESS, grid exchange and gen, with the
BESS reachable SOC band from a forward pass (what can be reached from SOC0) intersected with a
backward pass (what still lets every later segment meet its forced obligations).

B is built along the mode trajectory of an A run (its segment grid, modes and boundaries,
columns b_* of timeseries rows). It is a relaxation: unit commitment, minimum load, start-up
delay and template order are ignored, so every physically valid A curve must lie inside B.
Forced obligations (physical, not policy):
  I : critical load must be served (otherwise the island collapses, M05):
      P_bess >= P_imp - P_RE - gen_cap; v0.9: not while a gen unit is online (the island is held
      by the units and a shortfall is recorded as critical unserved, no M05)
  B : the restored share must be served: P_bess >= lambda * P_imp - P_RE,available
  D : P_bess = 0
Hard SOC window is [soc_min, soc_max] (policy floors SOC_bs / SOC_isl are not physics).
Energy is tracked as total stored energy E_tot (MWh) so that BESS derating (frozen pools)
stays continuous. See docs/step1-design.md §9.

v0.12: M05 / M09 are committed at the instant the obligation fails, so A no longer carries an
I / B row with the shortfall; the D rows that follow have no obligation. check_run therefore also
flags the instant A itself dropped to D (M03 / M05 / M09) as element `obligation_break`. Whether the
SOC at the event start was enough for the whole event window, independent of A's modes, is the
event-window check `event_soc_requirement` (§9.4).
"""
from __future__ import annotations

from dataclasses import dataclass, field

from .config import Case

TOL = 1e-6
BREAK_RULES = {"M03", "M05", "M09"}   # A dropped to D because a forced obligation was not met


@dataclass
class Region:
    rows: list[dict] = field(default_factory=list)       # per segment bounds
    violations: list[dict] = field(default_factory=list)  # {t_h, element, value, lo, hi}
    empty_segments: int = 0

    def summary(self) -> dict:
        by: dict[str, int] = {}
        for v in self.violations:
            by[v["element"]] = by.get(v["element"], 0) + 1
        return {"feasibility_violations": len(self.violations), "by_element": by,
                "empty_band_segments": self.empty_segments}


def _de(case: Case, p: float, dt: float) -> float:
    """Stored-energy change (MWh) for BESS power p (discharge +) over dt."""
    return -p / case.bess.eta_dis * dt if p >= 0 else -p * case.bess.eta_ch * dt


def _p_of(case: Case, de: float, dt: float) -> float:
    """Inverse of _de: power that produces stored-energy change de over dt."""
    return -de * case.bess.eta_dis / dt if de <= 0 else -de / (case.bess.eta_ch * dt)


def power_box(case: Case, r: dict) -> dict[str, tuple[float, float]]:
    """Per-segment boxes before the SOC coupling."""
    mode = r["mode"]
    p_av = r["b_bess_p_max"]
    p_re = r["p_pv"] + r["p_wt"]
    imp, non = r["p_load_imp"], r["p_load_non"]
    gen = r["b_gen_cap_mw"]
    g_imp, g_exp = r["b_grid_import_max"], r["b_grid_export_max"]
    if mode == "G":
        bess = (max(-p_av, -(p_re + g_imp + gen)), min(p_av, imp + non + g_exp))
        grid = (max(-g_exp, -(p_re + p_av + gen)), min(g_imp, imp + non + p_av))
    elif mode == "I":
        # obligation only while no gen unit holds the island (v0.9: with units online the shortfall is recorded)
        held = r.get("n_gen_on", 0) > 0
        bess = (max(-p_av, -(p_re + gen) if held else imp - p_re - gen), min(p_av, imp + non))
        grid = (0.0, 0.0)
    elif mode == "B":
        lam = r["b_bs_lambda"]
        re_av = p_re if r["b_re_available"] else 0.0
        bess = (max(-p_av, lam * imp - re_av), min(p_av, lam * imp))
        grid, gen = (0.0, 0.0), 0.0
    else:
        bess, grid, gen = (0.0, 0.0), (0.0, 0.0), 0.0
    return {"p_bess": bess, "p_grid": grid, "p_gen": (0.0, gen)}


def feasible_region(case: Case, rows: list[dict], e0_mwh: float | None = None,
                    e_end_min_mwh: float | None = None) -> Region:
    n = len(rows)
    e0 = case.bess.soc0 * case.bess.e_mwh if e0_mwh is None else e0_mwh
    smin, smax = case.bess.soc_min, case.bess.soc_max
    boxes = [power_box(case, r) for r in rows]
    # hard energy window per segment: frozen pool + [smin, smax] x available energy
    hard = []
    for r in rows:
        pool = r["e_stored_mwh"] - r["soc_end"] * r["b_bess_e_mwh"]
        hard.append((pool + smin * r["b_bess_e_mwh"], pool + smax * r["b_bess_e_mwh"]))

    # forward reachable set (boundary k = start of segment k; k = n is the end)
    f_lo, f_hi = [0.0] * (n + 1), [0.0] * (n + 1)
    f_lo[0] = f_hi[0] = e0
    for k, r in enumerate(rows):
        lo, hi = max(f_lo[k], hard[k][0]), min(f_hi[k], hard[k][1])
        pmin, pmax = boxes[k]["p_bess"]
        f_hi[k + 1] = min(hard[k][1], hi + _de(case, pmin, r["dt_h"]))
        f_lo[k + 1] = max(hard[k][0], lo + _de(case, pmax, r["dt_h"]))
    # backward: energy at boundary k from which all later obligations can still be met
    b_lo, b_hi = [0.0] * (n + 1), [0.0] * (n + 1)
    b_lo[n], b_hi[n] = (hard[-1] if n else (e0, e0))
    if e_end_min_mwh is not None:
        b_lo[n] = max(b_lo[n], e_end_min_mwh)
    for k in range(n - 1, -1, -1):
        pmin, pmax = boxes[k]["p_bess"]
        dt = rows[k]["dt_h"]
        b_lo[k] = max(hard[k][0], b_lo[k + 1] - _de(case, pmin, dt))
        b_hi[k] = min(hard[k][1], b_hi[k + 1] - _de(case, pmax, dt))

    reg = Region()
    e_cap = case.bess.e_mwh
    for k, r in enumerate(rows):
        lo0, hi0 = max(f_lo[k], b_lo[k]), min(f_hi[k], b_hi[k])
        lo1, hi1 = max(f_lo[k + 1], b_lo[k + 1]), min(f_hi[k + 1], b_hi[k + 1])
        empty = lo0 > hi0 + TOL or lo1 > hi1 + TOL
        reg.empty_segments += empty
        dt = r["dt_h"]
        pmin, pmax = boxes[k]["p_bess"]
        if not empty:
            pmin = max(pmin, _p_of(case, hi1 - lo0, dt))
            pmax = min(pmax, _p_of(case, lo1 - hi0, dt))
        out = {"t_h": r["t_h"], "dt_h": dt, "mode": r["mode"],
               "soc_total_lo": lo0 / e_cap, "soc_total_hi": hi0 / e_cap, "band_empty": empty,
               "p_bess_min": pmin, "p_bess_max": pmax,
               "p_grid_min": boxes[k]["p_grid"][0], "p_grid_max": boxes[k]["p_grid"][1],
               "p_gen_min": boxes[k]["p_gen"][0], "p_gen_max": boxes[k]["p_gen"][1]}
        reg.rows.append(out)
    return reg


def check_run(case: Case, rows: list[dict], e0_mwh: float | None = None,
              e_end_min_mwh: float | None = None) -> Region:
    """Build B along an A run and flag every A value outside it (FEASIBILITY_VIOLATION)."""
    reg = feasible_region(case, rows, e0_mwh, e_end_min_mwh)
    e_cap = case.bess.e_mwh
    e_start = case.bess.soc0 * e_cap if e0_mwh is None else e0_mwh
    for r, b in zip(rows, reg.rows):
        checks = [("p_bess", r["p_bess"], b["p_bess_min"], b["p_bess_max"]),
                  ("p_grid", r["p_grid"], b["p_grid_min"], b["p_grid_max"]),
                  ("p_gen", r["p_gen"], b["p_gen_min"], b["p_gen_max"]),
                  ("soc_total", e_start / e_cap, b["soc_total_lo"], b["soc_total_hi"])]
        bad = []
        for name, v, lo, hi in checks:
            if not (lo - TOL <= v <= hi + TOL):
                bad.append(name)
                reg.violations.append({"t_h": r["t_h"], "element": name, "value": v, "lo": lo, "hi": hi})
        codes = set(r.get("l2_codes", "").split("|"))
        for rule in BREAK_RULES & codes:
            bad.append(f"obligation_break:{rule}")
            reg.violations.append({"t_h": r["t_h"], "element": "obligation_break", "rule": rule,
                                   "value": r["p_unserved_imp"], "lo": 0.0, "hi": 0.0})
        b["violations"] = "|".join("FEASIBILITY_VIOLATION:" + x for x in bad)
        e_start = r["e_stored_mwh"]
    return reg


def segment_bounds(case, b, soc: float, dt_h: float) -> dict[str, tuple[float, float]]:
    """Single-segment bounds (v0.1 API, kept for callers): equipment limits only."""
    from .balance import bess_charge_cap, bess_discharge_cap
    return {
        "p_bess": (-bess_charge_cap(case, b, soc, case.bess.soc_max, dt_h),
                   bess_discharge_cap(case, b, soc, case.bess.soc_min, dt_h)),
        "p_grid": (-b.grid_export_max, b.grid_import_max),
        "p_gen": (0.0, b.gen_units_avail * case.gen.p_unit_mw),
    }


# ------------------------------------------------------------------ event-window required SOC (v0.12, §9.4)
def event_window(case: Case, ev) -> tuple[float, float]:
    """[t_i, t_back): the span over which the critical load must be held from the BESS, RE and gen.
    Unplanned, or planned with the grid going away (grid_available_during = false): t_end + T_enter;
    planned with the grid healthy: t_end (return without the enter-service delay)."""
    soft = ev.kind == "planned_islanding" and ev.grid_available_during
    return ev.t_h, ev.t_end + (0.0 if soft else case.grid.t_enter_h)


def event_soc_requirement(case: Case, profiles: list[dict], events: list) -> list[dict]:
    """Lightweight global feasible set over each islanding window, independent of A's modes and template.

    Obligation (physical, the I obligation of §9 held over the whole window):
      net(t) = P_imp - k_RE * P_RE - gen_cap(t);   non-critical load may be shed, surplus may be curtailed
      gen_cap(t) = available units x P_unit from t_i + t_start (units counted as in the engine: failed duty
      units replaced by standby; min load, min run and SOC guards ignored -> relaxation)
      net > P_bess,av            -> POWER_SHORT (no SOC is enough)
      net > 0                    -> discharge net / eta_dis * dt
      net < 0                    -> may charge min(P_bess,av, -net) * eta_ch * dt (optimistic)
    Backward recursion from E_end = SOC_min * E; ENERGY_SHORT if the requirement at any instant of the
    window exceeds SOC_max * E (a surplus before a long deficit cannot be banked above SOC_max).
    BESS derating scales P only here (E window kept at rated; see §15).
    Returns per mode event: kind, t_h, t_back_h, soc_req (pu of rated E, at t_h), e_req_mwh, status
    (OK | POWER_SHORT | ENERGY_SHORT), short_at_h (first piece with net > P_bess,av), truncated (window cut
    by the horizon end)."""
    from .engine import _bounds, _GenState     # same device bounds as the engine (lazy: engine does not import us)
    from .modes import Mode
    bc, dt = case.bess, case.horizon.step_h
    n_steps = len(profiles)
    horizon = n_steps * dt
    on = _GenState()
    on.state = "ON"
    out = []
    for ev in events:
        if ev.kind not in ("unplanned_islanding", "planned_islanding"):
            continue
        t_i, t_back = event_window(case, ev)
        truncated = t_back > horizon + 1e-9
        t_back = min(t_back, horizon)
        t_gen = t_i + case.gen.t_start_h
        cuts = {t_i, t_back, t_gen} | {i * dt for i in range(n_steps + 1)}
        for e in events:
            if e.kind not in ("unplanned_islanding", "planned_islanding"):
                cuts |= {e.t_h, e.t_end}
        pts = sorted(x for x in cuts if t_i - 1e-9 <= x <= t_back + 1e-9)
        pieces = []
        status, short_at = "OK", None
        for a, b in zip(pts, pts[1:]):
            if b - a <= 1e-9:
                continue
            prof = profiles[min(int((a + 1e-9) // dt), n_steps - 1)]
            active = [e for e in events if e.kind not in ("unplanned_islanding", "planned_islanding")
                      and e.t_h - 1e-9 <= a < e.t_end - 1e-9]
            f = sum(e.fraction for e in active if e.kind == "bess_derate")
            bd = _bounds(case, Mode.I, active, False, on, f)
            gen_cap = bd.gen_units_total * case.gen.p_unit_mw if a >= t_gen - 1e-9 else 0.0
            net = prof["load_imp_mw"] - (prof["pv_mw"] + prof["wt_mw"]) * bd.re_factor - gen_cap
            if net > bd.bess_p_max + TOL and status == "OK":
                status, short_at = "POWER_SHORT", a
            pieces.append((net, bd.bess_p_max, b - a))
        e_lo, e_hi = bc.soc_min * bc.e_mwh, bc.soc_max * bc.e_mwh
        e_req, e_peak = e_lo, e_lo        # e_peak: highest requirement at any instant of the window
        for net, p_av, d in reversed(pieces):
            if net > 0:
                e_req += min(net, p_av) / bc.eta_dis * d
            else:
                e_req = max(e_lo, e_req - min(p_av, -net) * bc.eta_ch * d)
            e_peak = max(e_peak, e_req)
        if status == "OK" and e_peak > e_hi + TOL:
            status = "ENERGY_SHORT"       # some instant needs more than SOC_max * E stored
        out.append({"kind": ev.kind, "t_h": t_i, "t_back_h": t_back, "soc_req": e_req / bc.e_mwh,
                    "e_req_mwh": e_req, "status": status, "short_at_h": short_at,
                    "truncated": truncated})
    return out
