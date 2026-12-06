"""Case 32: grid-forming BESS + grid-following gen units (open item 19, v0.16).

Off-grid (I, B) the BESS in service is the only grid-forming source and keeps bess.gf_headroom_mw
of power in both directions out of the dispatch; gen units run grid-following (P set-point) and
charge the BESS only through the cycle_charging policy (19 a). Without a BESS in service the gen
units may hold the island alone (19 c). Default headroom 0 leaves every earlier case unchanged
(the whole suite runs with the default). Synthetic data; E = 8 MWh, P = 2 MW, eta = 0.95.
"""
from pathlib import Path

import pytest

from fsm_mg.checks import check_dir
from fsm_mg.config import ConfigError, case_from_dict
from fsm_mg.engine import run
from fsm_mg.feasibility import check_run
from fsm_mg.package import build, elements, write
from fsm_mg.schema import errors


def _case(h=0.0, p=2.0, soc0=0.8, gen=None, tpl="storage_first__load_following"):
    return case_from_dict({
        "horizon": {"step_h": 1, "hours": 3},
        "bess": {"p_mw": p, "e_mwh": 8.0, "soc0": soc0, "gf_headroom_mw": h},
        "grid": {"p_import_max_mw": 5},
        "rated": {"pv_mw": 10, "wt_mw": 10, "load_imp_mw": 10, "load_non_mw": 10},
        "gen": gen or {"p_unit_mw": 1.0, "n_duty": 1},
        "template": tpl,
        "events": [{"kind": "unplanned_islanding", "t_h": 1, "dur_h": 1.5}]}, Path("."))


def _prof(imp, non=0.0):
    return [{"pv_mw": 0.0, "wt_mw": 0.0, "load_imp_mw": imp, "load_non_mw": non}] * 3


def _row(res, t):
    return next(r for r in res.rows if abs(r["t_h"] - t) < 1e-9)


def test_32a_headroom_limits_island_discharge():
    """P_imp = 2.6, P_non = 0.4, 1 gen unit 1 MW, storage_first. I at 1 h:
    h = 0  : BESS 2.0 + gen 1.0 = 3.0 -> no shedding.
    h = 0.5: BESS <= 2.0 - 0.5 = 1.5; 3.0 - 1.0 - 1.5 = 0.5 -> shed non-critical 0.4 (whole block),
             critical unserved 0.1; gen online -> GEN_PARTIAL_SUPPLY, no M05. In G (0 h) no headroom."""
    r0 = run(_case(0.0), _prof(2.6, 0.4))
    a = _row(r0, 1.0)
    assert (a["mode"], a["p_bess"], a["p_gen"], a["p_shed_non"], a["p_unserved_imp"]) == ("I", 2.0, 1.0, 0.0, 0.0)
    r5 = run(_case(0.5), _prof(2.6, 0.4))
    b = _row(r5, 1.0)
    assert b["mode"] == "I" and b["b_bess_p_max"] == pytest.approx(1.5)
    assert b["p_bess"] == pytest.approx(1.5) and b["p_gen"] == pytest.approx(1.0)
    assert b["p_shed_non"] == pytest.approx(0.4) and b["p_unserved_imp"] == pytest.approx(0.1)
    assert "GEN_PARTIAL_SUPPLY" in b["flags"] and "M05" not in "|".join(r["l2_codes"] for r in r5.rows)
    assert _row(r5, 0.0)["b_bess_p_max"] == 2.0                      # G: full rating
    assert check_run(_case(0.5), r5.rows).violations == []          # B follows the same bounds


def test_32b_cycle_charging_charge_limited_by_headroom():
    """cycle_charging, 1 unit 3 MW, P_imp = 0.5, SOC0 = 0.25 (G 0-1 h discharges 0.5 MW: SOC 0.184211).
    I at 1 h, gen starts by SOC (<= start_soc 0.3): set-point = net 0.5 + charge cap.
    h = 0  : charge 2.0 -> gen 2.5; SOC(2 h) = 0.184211 + 2.0 x 0.95 / 8 = 0.421711.
    h = 0.5: charge 1.5 -> gen 2.0; SOC(2 h) = 0.184211 + 1.5 x 0.95 / 8 = 0.362336."""
    gen = {"p_unit_mw": 3.0, "n_duty": 1, "policy_I": "cycle_charging"}
    for h, ch in ((0.0, 2.0), (0.5, 1.5)):
        res = run(_case(h, soc0=0.25, gen=gen, tpl="storage_first__cycle_charging"), _prof(0.5))
        r = _row(res, 1.0)
        soc1 = 0.25 - 0.5 / 0.95 / 8
        assert r["p_bess"] == pytest.approx(-ch) and r["p_gen"] == pytest.approx(0.5 + ch)
        assert r["soc_end"] == pytest.approx(soc1 + ch * 0.95 / 8, abs=1e-9)
        assert "GEN_POLICY_CYCLE_CHARGING" in r["flags"]


def test_32c_no_bess_in_service_gen_holds_island(tmp_path):
    """p_mw = 0 (no BESS in service): the gen unit picks up the island alone (M01), reference_source = DG."""
    c = _case(0.0, p=0.0, soc0=0.5)
    prof = _prof(0.5)
    res = run(c, prof)
    r = _row(res, 1.0)
    assert r["mode"] == "I" and r["p_gen"] == pytest.approx(0.5) and r["p_unserved_imp"] == 0.0
    pkg = build(c, res, scenario_id="no_bess", elements_=elements(c))
    assert "ESS" not in {e["type_id"] for e in pkg.elements}
    assert [x["reference_source"] for x in pkg.timeseries] == ["GRID", "DG", "DG", "DG", "GRID"]
    assert check_dir(write(pkg, tmp_path), write=True)["passed"]


def test_32d_with_bess_in_service_reference_is_ess(tmp_path):
    """BESS in service at SOC_min with 0 MW dispatchable is still the grid former: reference ESS, on__ESS = 1."""
    c = _case(0.5, soc0=0.1)
    prof = _prof(0.8)
    res = run(c, prof)
    pkg = build(c, res, scenario_id="at_floor", elements_=elements(c))
    isl = [x for x in pkg.timeseries if x["state"] == "I"]
    assert isl and all(x["reference_source"] == "ESS" and x["on__ESS"] == 1 for x in isl)
    assert any(x["P__DG__MW"] > 0 for x in isl)
    assert check_dir(write(pkg, tmp_path), write=True)["passed"]


def test_32e_validation():
    assert errors({"horizon": {"step_h": 1, "hours": 3}, "bess": {"p_mw": 2, "e_mwh": 8, "gf_headroom_mw": -0.1},
                   "grid": {"p_import_max_mw": 5}}, "case")
    with pytest.raises(ConfigError, match="gf_headroom_mw"):
        _case(2.0)
