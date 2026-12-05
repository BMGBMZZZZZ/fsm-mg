"""M4 hand-check cases: feasible region B with the backward-recursed SOC band
(docs/step1-design.md §9, §12 例 15–16), and the A-inside-B property over all presets.

Data: E = 4 MWh, P_bess = 1 MW, SOC0 = 0.5 (E0 = 2 MWh), SOC window [0.1, 0.95]
(hard E window [0.4, 3.8] MWh), eta = 0.95, grid import 3 MW, no export, no gen, no RE.
Unplanned islanding t = 1 h for 2 h (I until 3 h + T_enter unless the island collapses).
"""
import itertools
from pathlib import Path

import pytest

from fsm_mg.config import case_from_dict, load_case
from fsm_mg.engine import run
from fsm_mg.feasibility import check_run
from fsm_mg.io import read_profiles
from fsm_mg.templates import PRESETS

ETA, TE = 0.95, 300 / 3600
ROOT = Path(__file__).resolve().parents[1]


def _case(template, **over):
    raw = {
        "horizon": {"step_h": 1.0, "hours": 4},
        "bess": {"p_mw": 1.0, "e_mwh": 4.0, "soc0": 0.5, "soc_min": 0.1, "soc_max": 0.95,
                 "soc_isl": 0.5, "eta_ch": ETA, "eta_dis": ETA},
        "grid": {"p_import_max_mw": 3.0, "p_export_max_mw": 0.0},
        "gen": {"n_duty": 0},
        "template": template,
        "events": [{"kind": "unplanned_islanding", "t_h": 1.0, "dur_h": 2.0}],
    }
    for k, v in over.items():
        raw[k].update(v)
    return case_from_dict(raw)


def _prof(imp, non, hours=4):
    return [{"pv_mw": 0.0, "wt_mw": 0.0, "load_imp_mw": imp, "load_non_mw": non} for _ in range(hours)]


def _at(reg, t):
    return next(r for r in reg.rows if r["t_h"] == pytest.approx(t))


# 例 15: storage_first empties the BESS before the island -> A leaves B
def test_case15_storage_first_violates_backward_band():
    c = _case("storage_first__load_following")
    res = run(c, _prof(0.8, 0.2))
    assert [x["rule"] for x in res.transitions] == ["M01", "M05", "M06"]   # island collapses at 2 h
    reg = check_run(c, res.rows)
    # island hour [1, 2) on A's trajectory forces >= 0.8 MW discharge: E(1) >= 0.4 + 0.8 / 0.95
    e1_lo = 0.4 + 0.8 / ETA                                   # 1.242105 MWh
    assert _at(reg, 1.0)["soc_total_lo"] == pytest.approx(e1_lo / 4)          # 0.310526
    assert _at(reg, 0.0)["p_bess_max"] == pytest.approx((2.0 - e1_lo) * ETA)  # 0.72 MW
    bad = {(round(v["t_h"], 6), v["element"]) for v in reg.violations}
    assert (0.0, "p_bess") in bad and (1.0, "soc_total") in bad
    assert (1.52, "p_bess") in bad                            # BESS at floor while critical load unserved


# 例 16: reserve_first keeps SOC_isl -> A inside B, and B gives the margin
def test_case16_reserve_first_inside_band():
    c = _case("reserve_first__load_following")
    res = run(c, _prof(0.5, 0.2))
    assert [x["rule"] for x in res.transitions] == ["M01", "M04"]
    reg = check_run(c, res.rows)
    assert reg.violations == []
    e1_lo = 0.4 + 0.5 * (2.0 + TE) / ETA                      # 1.496491 MWh: critical only, 2.0833 h
    assert _at(reg, 1.0)["soc_total_lo"] == pytest.approx(e1_lo / 4)          # 0.374123
    assert _at(reg, 0.0)["p_bess_max"] == pytest.approx((2.0 - e1_lo) * ETA)  # 0.478333 MW
    assert _at(reg, 0.0)["p_bess_min"] == pytest.approx(-1.0)                 # free to charge from grid


def _a_is_valid(res):
    """No physical obligation broken by A itself: no critical shortfall in I, none beyond the ramp in B."""
    for r in res.rows:
        if r["mode"] == "I" and r["p_unserved_imp"] > 1e-9:
            return False
        if r["mode"] == "B" and "BS_SUPPLY_INSUFFICIENT" in r["flags"]:
            return False
    return True


EXAMPLES = sorted((ROOT / "examples").glob("*/case.json"))


@pytest.mark.parametrize("path,tid", list(itertools.product(EXAMPLES, sorted(PRESETS))),
                         ids=[f"{p.parent.name}-{t}" for p, t in itertools.product(EXAMPLES, sorted(PRESETS))])
def test_every_valid_a_curve_inside_b(path, tid):
    case = load_case(path)
    res = run(case, read_profiles(case.base_dir / case.profiles), PRESETS[tid])
    reg = check_run(case, res.rows)
    if _a_is_valid(res):
        assert reg.violations == [], reg.violations[:3]
    else:
        assert reg.violations, "an A run with an island shortfall must leave B"
