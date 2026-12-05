"""L1 balance layer: allocate one segment (stateless).

Sign convention: BESS discharge +, charge -; grid import +, export -;
gen, loads, curtailment, shedding are non-negative. MW, MWh, h.
See docs/step1-design.md §5.

L1 has no memory. Everything stateful (gen commitment, reserve overlays, black-start
reserve) arrives through `Bounds` (written by L2) or through the template passed in.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

from .config import Case
from .modes import Mode
from .templates import CHARGE_FROM_GRID, Template, gate_for

EPS = 1e-9
INF = float("inf")


@dataclass
class Bounds:
    """Boundary conditions written by L2 for the current segment."""
    mode: Mode
    grid_import_max: float = 0.0
    grid_export_max: float = 0.0
    bess_p_max: float = 0.0
    bess_e_mwh: float = 0.0
    gen_units_avail: int = 0        # units L1 may dispatch in this segment
    gen_units_total: int = 0        # units not failed (duty + standby replacing failed duty)
    gen_on: bool = False            # L2 guard: station committed (I only) -> policy sets gen output
    gen_policy: str | None = None   # overrides template / case policy when set
    re_factor: float = 1.0
    non_critical_on: bool = True
    lim: dict | None = None         # cached template limits (engine); None -> resolved here
    bs_restore_frac: float = 1.0    # B mode: fraction of critical load restored in this segment
    re_available: bool = True       # B mode: RE enters service only T_enter after the bus is energised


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
    tau_limit_h: float = INF        # time until the BESS hits the SOC limit of an engaged action
    bess_energy_limited: bool = False   # a BESS action was bound by energy (not power) over dt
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


def _gate_soc(case: Case, t: Template, action: str, mode: Mode, key: str, default) -> float:
    v = gate_for(t, action, mode.value).get(key, default)
    return case.param(v) if isinstance(v, str) else float(v)


def soc_floor(case: Case, t: Template, mode: Mode, reserve: float | None = None) -> float:
    """Discharge floor = template gate, raised to the black-start reserve when it is kept (G and I).
    reserve: SOC_bs normally; blackstart.soc_min in I after a successful black start (v0.9)."""
    f = _gate_soc(case, t, "bess.discharge", mode, "soc_min", case.bess.soc_min)
    if case.blackstart.enabled and mode in (Mode.G, Mode.I):
        f = max(f, case.bess.soc_bs if reserve is None else reserve)
    return f


def _soc_ceil(case: Case, t: Template, mode: Mode) -> float:
    return _gate_soc(case, t, "bess.charge", mode, "soc_max", case.bess.soc_max)


def _cfg_ceil(case: Case, t: Template, mode: Mode) -> float:
    """Ceiling of the recharge from grid: its own gate (default SOC_isl), never above the bess.charge ceiling
    (v0.18: otherwise RE surplus is curtailed at the charge ceiling while grid import keeps charging)."""
    return min(_gate_soc(case, t, CHARGE_FROM_GRID, mode, "soc_max", "SOC_isl"), _soc_ceil(case, t, mode),
               case.bess.soc_max)


def gen_policy(case: Case, t: Template, b: Bounds) -> str:
    return b.gen_policy or t.gen_policy_I or case.gen.policy_I


def template_limits(case: Case, t: Template, mode: Mode, reserve: float | None = None) -> dict:
    """Everything L1 needs from the template for one mode (pure function, cacheable per run)."""
    reserve = case.bess.soc_bs if reserve is None else reserve
    return {"floor": soc_floor(case, t, mode, reserve), "reserve": reserve, "ceil_ch": _soc_ceil(case, t, mode),
            "ceil_cfg": _cfg_ceil(case, t, mode) if mode == Mode.G else None,
            "deficit": t.actions(mode.value, "deficit"), "surplus": t.actions(mode.value, "surplus"),
            "cfg": t.has_charge_from_grid(mode.value), "policy": t.gen_policy_I or case.gen.policy_I}


def allocate_segment(case: Case, t: Template, b: Bounds, seg: Segment, soc: float) -> Allocation:
    a = Allocation(soc_end=soc)
    dt = seg.dt_h
    p_re = (seg.p_pv + seg.p_wt) * b.re_factor
    p_non = seg.p_load_non if b.non_critical_on else 0.0
    if not b.non_critical_on:
        a.p_shed_non = seg.p_load_non

    if b.mode == Mode.D:
        a.p_unserved_imp = seg.p_load_imp
        a.p_shed_non = seg.p_load_non
        a.p_curt = p_re
        a.flags.append("NO_SOURCE_D")
        return a
    if b.mode == Mode.B:
        return _allocate_blackstart(case, b, seg, soc, p_re, a)

    g = case.gen
    pu = g.p_unit_mw
    mode = b.mode
    p_net = seg.p_load_imp + p_non - p_re
    gen_ok = b.gen_units_avail > 0 and pu > 0 and not (mode == Mode.G and not g.allow_in_G)
    lim = b.lim or template_limits(case, t, mode)
    floor = lim["floor"]
    ceil_ch = lim["ceil_ch"]
    policy = b.gen_policy or lim["policy"]
    taken: list[tuple[str, float]] = []
    ceilings: list[float] = []      # SOC ceilings of engaged charging actions

    # ---- 1. committed units (L2 boundary, I only): policy fixes the gen set-point first;
    #         the template chain then allocates the residual, BESS remaining the slack.
    if mode == Mode.I and b.gen_on and gen_ok:
        n = min(b.gen_units_avail, max(1, math.ceil(max(p_net, 0.0) / pu - EPS)))
        lo, hi = n * g.p_min_pu * pu, n * pu
        target = p_net
        if policy == "cycle_charging":
            ch = bess_charge_cap(case, b, soc, g.soc_set, dt)
            target = p_net + ch
            a.bess_energy_limited |= ch < b.bess_p_max - EPS and g.soc_set > soc + EPS
        p_g = min(hi, max(lo, target))
        if policy == "cycle_charging" and p_g > p_net + EPS:
            ceilings.append(g.soc_set)
        a.p_gen = p_g
        taken.append(("gen", p_g))
        a.flags.append("GEN_POLICY_" + policy.upper())
    residual = p_net - a.p_gen

    if residual > EPS:
        remaining = residual
        for act in lim["deficit"]:
            if remaining <= EPS:
                break
            got = 0.0
            if act == "bess.discharge":
                if a.p_bess < -EPS:
                    continue
                cap = bess_discharge_cap(case, b, soc, floor, dt)
                got = min(remaining, cap)
                a.p_bess += got
                a.bess_energy_limited |= cap < min(remaining, b.bess_p_max) - EPS
            elif act == "grid.import" and mode == Mode.G:
                got = min(remaining, b.grid_import_max - a.p_grid)
                a.p_grid += got
            elif act == "gen":
                if not gen_ok:
                    continue
                got = min(remaining, b.gen_units_avail * pu - a.p_gen)
                a.p_gen += got
            if got > EPS:
                taken.append((act, got))
                remaining -= got
        rsv = lim.get("reserve", case.bess.soc_bs)
        if case.blackstart.enabled and remaining > EPS and floor <= rsv + EPS \
                and soc <= rsv + 1e-6 and "bess.discharge" in lim["deficit"]:
            a.flags.append("BLACKSTART_RESERVE_HELD")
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
            if mode == Mode.I and a.p_gen > EPS:
                a.flags.append("GEN_PARTIAL_SUPPLY")     # island held by the gen units (v0.9): no M05
    elif residual < -EPS:
        remaining = -residual
        for act in lim["surplus"]:
            if remaining <= EPS:
                break
            got = 0.0
            if act == "bess.charge":
                if a.p_bess > EPS:
                    continue
                cap = bess_charge_cap(case, b, soc, ceil_ch, dt) - max(-a.p_bess, 0.0)
                got = max(min(remaining, cap), 0.0)
                a.bess_energy_limited |= cap < min(remaining, b.bess_p_max + a.p_bess) - EPS
                a.p_bess -= got
                if got > EPS:
                    ceilings.append(ceil_ch)
            elif act == "grid.export" and mode == Mode.G and case.grid.allow_export:
                got = min(remaining, b.grid_export_max)
                a.p_grid -= got
            remaining -= got
        if remaining > EPS:
            cut = min(remaining, p_re)
            a.p_curt = cut
            remaining -= cut
            if cut > EPS:
                a.flags.append("CURTAIL")
        if remaining > EPS:
            # only committed units at minimum load can leave a surplus nobody absorbs
            a.p_gen -= remaining
            a.flags.append("GEN_MIN_LOAD_FORCED")

    # ---- post action: BESS recharge from grid towards SOC_isl (template opt-in, G only)
    if mode == Mode.G and lim["cfg"] and a.p_bess <= EPS \
            and a.p_unserved_imp <= EPS and "SHED_NON_CRITICAL" not in a.flags:
        ceil_cfg = lim["ceil_cfg"]
        cap = bess_charge_cap(case, b, soc, ceil_cfg, dt) - max(-a.p_bess, 0.0)
        got = max(0.0, min(cap, b.grid_import_max - a.p_grid))
        a.bess_energy_limited |= cap < min(b.bess_p_max + a.p_bess, b.grid_import_max - a.p_grid) - EPS
        if got > EPS:
            a.p_bess -= got
            a.p_grid += got
            ceilings.append(ceil_cfg)
            a.flags.append("BESS_CHARGE_FROM_GRID")

    # gen unit commitment (discrete units)
    if a.p_gen > EPS or (b.gen_on and mode == Mode.I and gen_ok):
        n_min = 1 if (b.gen_on and mode == Mode.I and gen_ok) else 0
        a.n_gen_on = min(b.gen_units_avail, max(n_min, math.ceil(a.p_gen / pu - EPS)))
        if a.p_gen < a.n_gen_on * g.p_min_pu * pu - EPS:
            a.flags.append("GEN_BELOW_MIN")
    a.soc_end = next_soc(case, b, soc, a.p_bess, dt)
    a.tau_limit_h = _tau_limit(case, b, soc, a.p_bess, floor, ceilings)
    return a


def _allocate_blackstart(case: Case, b: Bounds, seg: Segment, soc: float, p_re: float, a: Allocation) -> Allocation:
    """B mode (fixed, not template-driven): grid-forming BESS energises the bus and picks up
    lambda * P_imp; RE joins after T_enter; no gen (joins after M08); non-critical stays off."""
    dt = seg.dt_h
    lam = min(1.0, max(0.0, b.bs_restore_frac))
    p_re_av = p_re if b.re_available else 0.0
    a.p_shed_non = seg.p_load_non
    a.p_unserved_imp = (1 - lam) * seg.p_load_imp
    a.flags.append("BS_RESTORING")
    net = lam * seg.p_load_imp - p_re_av
    floor = case.bess.soc_min
    ceilings: list[float] = []
    if net > EPS:
        cap = bess_discharge_cap(case, b, soc, floor, dt)
        a.p_bess = min(net, cap)
        a.bess_energy_limited = cap < min(net, b.bess_p_max) - EPS
        if net - a.p_bess > EPS:
            a.p_unserved_imp += net - a.p_bess
            a.flags.append("BS_SUPPLY_INSUFFICIENT")
    elif net < -EPS:
        cap = bess_charge_cap(case, b, soc, case.bess.soc_max, dt)
        got = min(-net, cap)
        a.p_bess = -got
        a.bess_energy_limited = cap < min(-net, b.bess_p_max) - EPS
        if got > EPS:
            ceilings.append(case.bess.soc_max)
        a.p_curt = -net - got
    a.p_curt += p_re - p_re_av
    if a.p_curt > EPS:
        a.flags.append("CURTAIL")
    a.soc_end = next_soc(case, b, soc, a.p_bess, dt)
    a.tau_limit_h = _tau_limit(case, b, soc, a.p_bess, floor, ceilings)
    return a


def _tau_limit(case: Case, b: Bounds, soc: float, p_bess: float, floor: float, ceilings: list[float]) -> float:
    """Time (h) at the allocated power until the BESS reaches the nearest SOC limit in force."""
    e = b.bess_e_mwh
    if e <= 0:
        return INF
    if p_bess > EPS:
        return max(0.0, (soc - floor) * e * case.bess.eta_dis / p_bess)
    if p_bess < -EPS:
        taus = [(c - soc) * e / (case.bess.eta_ch * -p_bess) for c in ceilings if c > soc - EPS]
        return max(0.0, min(taus)) if taus else INF
    return INF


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
