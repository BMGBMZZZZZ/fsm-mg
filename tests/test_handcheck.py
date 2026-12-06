"""Hand-check cases from docs/step1-design.md §12 (Δt = 1 h)."""
from pathlib import Path

import pytest

from fsm_mg.balance import Bounds, Segment, allocate_segment
from fsm_mg.config import case_from_dict
from fsm_mg.engine import run
from fsm_mg.io import read_profiles
from fsm_mg.config import load_case
from fsm_mg.modes import Mode
from fsm_mg.templates import PRESETS, TemplateError, resolve_template

ROOT = Path(__file__).resolve().parents[1]


def _case(**over):
    raw = {
        "bess": {"p_mw": 0.8, "e_mwh": 4.0, "soc0": 0.9, "soc_min": 0.1, "soc_max": 0.95,
                 "soc_isl": 0.5, "eta_ch": 0.95, "eta_dis": 0.95},
        "grid": {"p_import_max_mw": 5.0, "p_export_max_mw": 0.5},
        "gen": {"p_unit_mw": 1.0, "n_duty": 3, "n_standby": 0},
    }
    for k, v in over.items():
        raw[k].update(v)
    raw.setdefault("rated", {"pv_mw": 10, "wt_mw": 10, "load_imp_mw": 10, "load_non_mw": 10})
    return case_from_dict(raw)


def test_case1_grid_surplus_charge_truncated_by_energy():
    c = _case()
    t = resolve_template("storage_first__load_following")
    b = Bounds(Mode.G, grid_import_max=5.0, grid_export_max=0.5, bess_p_max=0.8, bess_e_mwh=4.0, gen_units_avail=3)
    seg = Segment(p_pv=3.0, p_wt=0.0, p_load_imp=1.5, p_load_non=0.5, dt_h=1.0)
    a = allocate_segment(c, t, b, seg, soc=0.90)
    assert a.p_bess == pytest.approx(-0.05 * 4 / 0.95, abs=1e-9)      # -0.2105
    assert a.p_grid == pytest.approx(-0.5)
    assert a.p_curt == pytest.approx(1.0 - 0.2 / 0.95 - 0.5)          # 0.2895
    assert a.soc_end == pytest.approx(0.95)
    assert abs(a.balance_error(seg)) < 1e-9


def test_case2_island_load_following_gen_units():
    c = _case(bess={"p_mw": 1.0, "soc0": 0.5})
    t = resolve_template("storage_first__load_following")
    b = Bounds(Mode.I, bess_p_max=1.0, bess_e_mwh=4.0, gen_units_avail=3)
    seg = Segment(p_pv=0.5, p_wt=0.0, p_load_imp=3.0, p_load_non=1.0, dt_h=1.0)
    a = allocate_segment(c, t, b, seg, soc=0.5)
    assert a.p_bess == pytest.approx(1.0)
    assert a.p_gen == pytest.approx(2.5)
    assert a.n_gen_on == 3
    assert "GEN_BELOW_MIN" not in a.flags
    assert a.soc_end == pytest.approx(0.5 - 1.0 / 0.95 / 4)            # 0.23684
    assert abs(a.balance_error(seg)) < 1e-9


def test_case3_island_unit_failure_block_shed_and_overshed():
    c = _case(bess={"p_mw": 1.0, "soc0": 0.5})
    t = resolve_template("storage_first__load_following")
    b = Bounds(Mode.I, bess_p_max=1.0, bess_e_mwh=4.0, gen_units_avail=2)   # 3 duty, 1 failed, no standby
    seg = Segment(p_pv=0.5, p_wt=0.0, p_load_imp=3.0, p_load_non=1.0, dt_h=1.0)
    a = allocate_segment(c, t, b, seg, soc=0.5)
    assert a.p_shed_non == pytest.approx(1.0)
    assert a.p_overshed == pytest.approx(0.5)
    assert a.p_gen == pytest.approx(1.5)
    assert a.n_gen_on == 2
    assert a.p_bess == pytest.approx(1.0)
    assert a.p_unserved_imp == pytest.approx(0.0)
    assert abs(a.balance_error(seg)) < 1e-9


def test_presets_and_validation():
    assert len(PRESETS) == 6
    with pytest.raises(TemplateError):
        resolve_template({"id": "bad", "chain": {"I": {"deficit": ["grid.import"]}}})
    with pytest.raises(TemplateError):
        resolve_template({"id": "bad2", "chain": {"I": {"deficit": ["gen", "bess.discharge"]}}})


def test_example_day2_closes_balance_and_islands():
    case = load_case(ROOT / "examples/day2/case.json")
    prof = read_profiles(case.base_dir / case.profiles)
    res = run(case, prof)
    s = res.summary()
    assert s["max_balance_error_mw"] < 1e-9
    assert s["hours"] == pytest.approx(48)
    rules = [x["rule"] for x in res.transitions]
    assert rules[0] in ("M01", "M03")
    assert any(r in ("M04", "M06") for r in rules)
    assert res.snapshots, "event instants must produce snapshots"
