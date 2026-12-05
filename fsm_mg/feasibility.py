"""Feasible region B: per-instant [P_min, P_max] for BESS, grid exchange and gen.

v0.1: single-segment bounds only. TODO (M4): backward recursion of the reachable
SOC band so that "discharge now" stays feasible for the rest of the horizon.
"""
from __future__ import annotations

from .balance import Bounds, bess_charge_cap, bess_discharge_cap
from .config import Case

EPS = 1e-6


def segment_bounds(case: Case, b: Bounds, soc: float, dt_h: float) -> dict[str, tuple[float, float]]:
    return {
        "p_bess": (-bess_charge_cap(case, b, soc, case.bess.soc_max, dt_h),
                   bess_discharge_cap(case, b, soc, case.bess.soc_min, dt_h)),
        "p_grid": (-b.grid_export_max, b.grid_import_max),
        "p_gen": (0.0, b.gen_units_avail * case.gen.p_unit_mw),
    }


def check_row(row: dict, bounds: dict[str, tuple[float, float]]) -> list[str]:
    bad = []
    for k, (lo, hi) in bounds.items():
        if not (lo - EPS <= row[k] <= hi + EPS):
            bad.append(f"FEASIBILITY_VIOLATION:{k}")
    return bad


def soc_reachable_band(*_a, **_k):   # TODO (M4)
    raise NotImplementedError
