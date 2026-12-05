"""L1 balance layer: allocate one segment (stateless).

Sign convention: BESS discharge +, charge -; grid import +, export -;
gen, loads, curtailment, shedding are non-negative. MW, MWh, h.
See docs/step1-design.md §5.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

from .config import Case
from .modes import Mode
from .templates import Template, gate_for

EPS = 1e-9


@dataclass
class Bounds:
    """Boundary conditions written by L2 for the current segment."""
    mode: Mode
    grid_import_max: float = 0.0
    grid_export_max: float = 0.0
    bess_p_max: float = 0.0
    bess_e_mwh: float = 0.0
    gen_units_avail: int = 0
    re_factor: float = 1.0
    non_critical_on: bool = True


@dataclass
class Segment:
    p_pv: float
    p_wt: float
    p_load_imp: float
    p_load_non: float
    dt_h: float


@dataclass
class Allocation:
    p_bess: float = 0.0
    p_grid: float = 0.0
    p_gen: float = 0.0
    n_gen_on: int = 0
    p_curt: float = 0.0
    p_shed_non: float = 0.0
    p_unserved_imp: float = 0.0
    p_overshed: float = 0.0
    soc_end: float = 0.0
    flags: list[str] = field(default_factory=list)

    def balance_error(self, seg: Segment, re_factor: float = 1.0) -> float:
        """Sum of supply minus served demand; must be ~0."""
        p_re = (seg.p_pv + seg.p_wt) * re_factor
        served = seg.p_load_imp + seg.p_load_non - self.p_shed_non - self.p_unserved_imp
        return (p_re - self.p_curt) + self.p_grid + self.p_bess + self.p_gen - served


def bess_discharge_cap(case: Case, b: Bounds, soc: float, soc_floor: float, dt_h: float) -> float:
    e = b.bess_e_mwh
    return max(0.0, min(b.bess_p_max, (soc - soc_floor) * e * case.bess.eta_dis / dt_h))


def bess_charge_cap(case: Case, b: Bounds, soc: float, soc_ceil: float, dt_h: float) -> float:
    e = b.bess_e_mwh
    return max(0.0, min(b.bess_p_max, (soc_ceil - soc) * e / (case.bess.eta_ch * dt_h)))


def next_soc(case: Case, b: Bounds, soc: float, p_bess: float, dt_h: float) -> float:
    if b.bess_e_mwh <= 0:
        return soc
    if p_bess >= 0:
        de = -p_bess / case.bess.eta_dis * dt_h
    else:
        de = -p_bess * case.bess.eta_ch * dt_h
    return soc + de / b.bess_e_mwh


def _soc_floor(case: Case, t: Template, mode: Mode) -> float:
    g = gate_for(t, "bess.discharge", mode.value)
    v = g.get("soc_min", case.bess.soc_min)
    return case.param(v) if isinstance(v, str) else float(v)


def _soc_ceil(case: Case, t: Template, mode: Mode) -> float:
    g = gate_for(t, "bess.charge", mode.value)
    v = g.get("soc_max", case.bess.soc_max)
    return case.param(v) if isinstance(v, str) else float(v)


def allocate_segment(case: Case, t: Template, b: Bounds, seg: Segment, soc: float) -> Allocation:
    a = Allocation(soc_end=soc)
    dt = seg.dt_h
    p_re = (seg.p_pv + seg.p_wt) * b.re_factor
    p_non = seg.p_load_non if b.non_critical_on else 0.0
    if not b.non_critical_on:
        a.p_shed_non = seg.p_load_non

    if b.mode in (Mode.D, Mode.B):
        # v0.1: no allocatable source. B linear restoration is TODO (M3).
        a.p_unserved_imp = seg.p_load_imp
        a.p_shed_non = seg.p_load_non
        a.p_curt = p_re
        a.flags.append("NO_SOURCE_" + b.mode.value)
        return a

    p_net = seg.p_load_imp + p_non - p_re
    mode = b.mode.value
    taken: list[tuple[str, float]] = []

    if p_net > EPS:
        remaining = p_net
        for act in t.actions(mode, "deficit"):
            if remaining <= EPS:
                break
            got = 0.0
            if act == "bess.discharge":
                cap = bess_discharge_cap(case, b, soc, _soc_floor(case, t, b.mode), dt)
                got = min(remaining, cap)
                a.p_bess += got
            elif act == "grid.import" and b.mode == Mode.G:
                got = min(remaining, b.grid_import_max)
                a.p_grid += got
            elif act == "gen":
                if b.mode == Mode.G and not case.gen.allow_in_G:
                    continue
                cap = b.gen_units_avail * case.gen.p_unit_mw
                got = min(remaining, cap)
                a.p_gen += got
            if got > EPS:
                taken.append((act, got))
                remaining -= got
        # fixed fallback: shed whole non-critical block, then critical unserved
        if remaining > EPS and p_non > EPS:
            a.p_shed_non += p_non
            remaining -= p_non
            a.flags.append("SHED_NON_CRITICAL")
            if remaining < -EPS:
                a.p_overshed = -remaining
                _back_off(a, taken, -remaining)
                remaining = 0.0
        if remaining > EPS:
            a.p_unserved_imp = remaining
            a.flags.append("CRITICAL_UNSERVED")
    elif p_net < -EPS:
        remaining = -p_net
        for act in t.actions(mode, "surplus"):
            if remaining <= EPS:
                break
            got = 0.0
            if act == "bess.charge":
                cap = bess_charge_cap(case, b, soc, _soc_ceil(case, t, b.mode), dt)
                got = min(remaining, cap)
                a.p_bess -= got
            elif act == "grid.export" and b.mode == Mode.G and case.grid.allow_export:
                got = min(remaining, b.grid_export_max)
                a.p_grid -= got
            remaining -= got
        if remaining > EPS:
            a.p_curt = remaining
            a.flags.append("CURTAIL")

    # gen unit commitment (discrete units, load-following)
    if a.p_gen > EPS:
        a.n_gen_on = min(b.gen_units_avail, math.ceil(a.p_gen / case.gen.p_unit_mw - 1e-9))
        if a.p_gen < a.n_gen_on * case.gen.p_min_pu * case.gen.p_unit_mw - EPS:
            a.flags.append("GEN_BELOW_MIN")
    a.soc_end = next_soc(case, b, soc, a.p_bess, dt)
    return a


def _back_off(a: Allocation, taken: list[tuple[str, float]], amount: float) -> None:
    """Over-shed: reduce dispatched sources in reverse chain order so that sum P = 0."""
    for act, got in reversed(taken):
        if amount <= EPS:
            break
        cut = min(got, amount)
        if act == "bess.discharge":
            a.p_bess -= cut
        elif act == "grid.import":
            a.p_grid -= cut
        elif act == "gen":
            a.p_gen -= cut
        amount -= cut
