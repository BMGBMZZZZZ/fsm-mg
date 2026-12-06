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
    raw.setdefault("rated", {"pv_mw": 10, "wt_mw": 10, "load_imp_mw": 10, "load_non_mw": 10})
    return case_from_dict(raw)


def _prof(imp, non, hours=4):
    return [{"pv_mw": 0.0, "wt_mw": 0.0, "load_imp_mw": imp, "load_non_mw": non} for _ in range(hours)]


def _at(reg, t):
    return next(r for r in reg.rows if r["t_h"] == pytest.approx(t))


# 例 15: storage_first empties the BESS before the island -> A leaves B
def test_case15_storage_first_violates_backward_band():
    c = _case("storage_first__load_following")
    res = run(c, _prof(0.8, 0.2))
    # v0.12: M05 at the instant the BESS reaches SOC_min (1.52 h), not at the end of the hour
    t_m05 = 1.0 + (2.0 - 1.0 / ETA - 0.4) * ETA / 1.0          # E(1) = 2 - 1/0.95 = 0.947368 MWh -> 1.52 h
    assert [(x["rule"], round(x["t_h"], 6)) for x in res.transitions] == \
        [("M01", 1.0), ("M05", round(t_m05, 6)), ("M06", round(3.0 + TE, 6))]
    reg = check_run(c, res.rows)
    # B along A's modes has no obligation in D: the break itself is flagged at the M05 instant
    assert [(round(v["t_h"], 6), v["element"], v.get("rule")) for v in reg.violations] == \
        [(round(t_m05, 6), "obligation_break", "M05")]
    # the event-window requirement (§9.4) states what was missing at the islanding instant
    (ev,) = res.summary()["event_soc"]
    soc_req = (0.4 + 0.8 * (2.0 + TE) / ETA) / 4.0             # 0.538596: critical only, 2.0833 h
    assert ev["status"] == "OK" and ev["soc_req"] == pytest.approx(soc_req)
    assert ev["soc_start"] == pytest.approx((2.0 - 1.0 / ETA) / 4.0)          # 0.236842
    assert ev["margin"] == pytest.approx((2.0 - 1.0 / ETA) / 4.0 - soc_req)   # -0.301754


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
    (ev,) = res.event_soc                                      # §9.4 gives the same number at the island start
    assert ev["soc_req"] == pytest.approx(e1_lo / 4) and ev["soc_start"] == pytest.approx(0.5)


def _a_is_valid(res):
    """No physical obligation broken by A itself: no critical shortfall in I, none beyond the ramp in B,
    no drop to D by M03 / M05 / M09 (v0.12: these are committed at the failing instant)."""
    if any(x["rule"] in ("M03", "M05", "M09") for x in res.transitions):
        return False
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
