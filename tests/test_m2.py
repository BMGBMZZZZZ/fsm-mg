"""M2 hand-check cases (docs/step1-design.md §12, 例 4–11). Units MW, MWh, h; Δt = 1 h.

Every expected number below is derived by hand in the design doc; the program must match
each item. Sign convention: BESS discharge +, grid import +.
"""
import pytest

from fsm_mg.balance import Bounds, Segment, allocate_segment
from fsm_mg.config import ConfigError, case_from_dict
from fsm_mg.engine import run
from fsm_mg.modes import Mode
from fsm_mg.templates import TemplateError, resolve_template

ETA = 0.95


def _case(**over):
    raw = {
        "horizon": {"step_h": 1.0, "hours": 8},
        "bess": {"p_mw": 1.0, "e_mwh": 4.0, "soc0": 0.4, "soc_min": 0.1, "soc_max": 0.95,
                 "soc_isl": 0.5, "soc_bs": 0.15, "eta_ch": ETA, "eta_dis": ETA},
        "grid": {"p_import_max_mw": 3.0, "p_export_max_mw": 0.0},
        "gen": {"p_unit_mw": 1.0, "n_duty": 3, "n_standby": 0, "p_min_pu": 0.3,
                "start_soc": 0.3, "stop_soc": 0.5, "soc_set": 0.8, "min_run_h": 1.0},
    }
    for k, v in over.items():
        if isinstance(v, dict):
            raw.setdefault(k, {}).update(v)
        else:
            raw[k] = v
    raw.setdefault("rated", {"pv_mw": 10, "wt_mw": 10, "load_imp_mw": 10, "load_non_mw": 10})
    return case_from_dict(raw)


def _flat(hours, pv=0.0, imp=1.0, non=0.0, wt=0.0):
    return [{"pv_mw": pv, "wt_mw": wt, "load_imp_mw": imp, "load_non_mw": non} for _ in range(hours)]


# ---------------------------------------------------------------- 例 4 bess.charge_from_grid
def test_case4a_charge_from_grid_to_soc_isl_energy_limited():
    c = _case(bess={"p_mw": 0.8})
    t = resolve_template("reserve_first__load_following")
    b = Bounds(Mode.G, grid_import_max=3.0, bess_p_max=0.8, bess_e_mwh=4.0)
    seg = Segment(p_pv=1.0, p_wt=0.0, p_load_imp=2.0, p_load_non=0.5, dt_h=1.0)
    a = allocate_segment(c, t, b, seg, soc=0.4)
    p_c = 0.1 * 4 / ETA                                   # 0.42105 MW < 0.8 MW
    assert a.p_bess == pytest.approx(-p_c)
    assert a.p_grid == pytest.approx(1.5 + p_c)           # 1.92105
    assert a.soc_end == pytest.approx(0.5)
    assert a.bess_energy_limited
    assert "BESS_CHARGE_FROM_GRID" in a.flags
    assert abs(a.balance_error(seg)) < 1e-9


def test_case4b_charge_from_grid_limited_by_import_headroom():
    c = _case(bess={"p_mw": 0.8})
    t = resolve_template("reserve_first__load_following")
    b = Bounds(Mode.G, grid_import_max=1.7, bess_p_max=0.8, bess_e_mwh=4.0)
    seg = Segment(p_pv=1.0, p_wt=0.0, p_load_imp=2.0, p_load_non=0.5, dt_h=1.0)
    a = allocate_segment(c, t, b, seg, soc=0.4)
    assert a.p_bess == pytest.approx(-0.2)
    assert a.p_grid == pytest.approx(1.7)
    assert a.soc_end == pytest.approx(0.4 + 0.2 * ETA / 4)   # 0.4475
    assert abs(a.balance_error(seg)) < 1e-9


# ---------------------------------------------------------------- 例 5 load_following, committed units
def _bI(n=3, on=True):
    return Bounds(Mode.I, bess_p_max=1.0, bess_e_mwh=4.0, gen_units_avail=n, gen_units_total=n, gen_on=on)


@pytest.mark.parametrize("pv,soc,exp", [
    # (a) P_net = 2.2: n = 3, P_gen = 2.2, BESS idle
    (0.3, 0.3, dict(p_gen=2.2, n=3, p_bess=0.0, curt=0.0, soc=0.3)),
    # (b) P_net = 0.2: n = 1 at minimum load 0.3, excess 0.1 charges BESS
    (2.3, 0.3, dict(p_gen=0.3, n=1, p_bess=-0.1, curt=0.0, soc=0.3 + 0.1 * ETA / 4)),
    # (c) as (b) but BESS full: excess 0.1 curtailed from RE
    (2.3, 0.95, dict(p_gen=0.3, n=1, p_bess=0.0, curt=0.1, soc=0.95)),
])
def test_case5_load_following_committed(pv, soc, exp):
    c = _case()
    t = resolve_template("storage_first__load_following")
    seg = Segment(p_pv=pv, p_wt=0.0, p_load_imp=2.0, p_load_non=0.5, dt_h=1.0)
    a = allocate_segment(c, t, _bI(), seg, soc=soc)
    assert a.p_gen == pytest.approx(exp["p_gen"])
    assert a.n_gen_on == exp["n"]
    assert a.p_bess == pytest.approx(exp["p_bess"], abs=1e-12)
    assert a.p_curt == pytest.approx(exp["curt"], abs=1e-12)
    assert a.soc_end == pytest.approx(exp["soc"])
    assert abs(a.balance_error(seg)) < 1e-9


def test_case5d_min_load_forced_below_when_nothing_absorbs():
    c = _case()
    t = resolve_template("storage_first__load_following")
    seg = Segment(p_pv=0.0, p_wt=0.0, p_load_imp=0.2, p_load_non=0.0, dt_h=1.0)
    a = allocate_segment(c, t, _bI(), seg, soc=0.95)
    assert a.p_gen == pytest.approx(0.2)
    assert {"GEN_MIN_LOAD_FORCED", "GEN_BELOW_MIN"} <= set(a.flags)
    assert abs(a.balance_error(seg)) < 1e-9


# ---------------------------------------------------------------- 例 6 cycle_charging
def test_case6a_cycle_charging_full_output_charges_bess():
    c = _case()
    t = resolve_template("storage_first__cycle_charging")
    seg = Segment(p_pv=0.3, p_wt=0.0, p_load_imp=2.0, p_load_non=0.5, dt_h=1.0)
    a = allocate_segment(c, t, _bI(), seg, soc=0.3)
    assert a.p_gen == pytest.approx(3.0)                  # 3 units at rated
    assert a.p_bess == pytest.approx(-0.8)
    assert a.soc_end == pytest.approx(0.3 + 0.8 * ETA / 4)  # 0.49
    assert abs(a.balance_error(seg)) < 1e-9


def test_case6b_cycle_charging_backs_off_near_soc_set():
    c = _case()
    t = resolve_template("storage_first__cycle_charging")
    seg = Segment(p_pv=0.3, p_wt=0.0, p_load_imp=2.0, p_load_non=0.5, dt_h=1.0)
    a = allocate_segment(c, t, _bI(), seg, soc=0.78)
    ch = 0.02 * 4 / ETA                                    # 0.08421
    assert a.p_gen == pytest.approx(2.2 + ch)
    assert a.p_bess == pytest.approx(-ch)
    assert a.soc_end == pytest.approx(0.8)
    assert a.bess_energy_limited
    # power-limited probe: 3 units at 1.0 MW -> 0.8 MW into BESS, SOC_set reached after tau
    p = allocate_segment(c, t, _bI(), Segment(0.3, 0.0, 2.0, 0.5, 1e-6), soc=0.78)
    assert p.tau_limit_h == pytest.approx(0.02 * 4 / (ETA * 0.8))   # 0.10526 h


# ---------------------------------------------------------------- 例 7 planned islanding M02 (deferral)
def _planned_case(import_max):
    return _case(horizon={"hours": 8}, bess={"p_mw": 1.2},
                 grid={"p_import_max_mw": import_max}, gen={"n_duty": 0},
                 template="grid_first__load_following",
                 events=[{"kind": "planned_islanding", "t_h": 4.0, "dur_h": 3.0, "prep_h": 2.0,
                                 "grid_available_during": True}])


def test_case7a_planned_islanding_deferred_then_m02_at_soc_isl():
    c = _planned_case(1.1)
    res = run(c, _flat(8))
    tr = [(x["rule"], x["t_h"]) for x in res.transitions]
    t_m02 = 6.0 + 0.005 * 4 / (ETA * 0.1)                  # 6.210526 h
    assert [r for r, _ in tr] == ["M02", "M04"]
    assert tr[0][1] == pytest.approx(t_m02)
    assert tr[1][1] == pytest.approx(7.0)                  # planned re-close, no T_enter
    soc = {round(r["t_h"], 6): r["soc_end"] for r in res.rows}
    assert soc[2.0] == pytest.approx(0.4 + 0.1 * ETA / 4)  # prep window: 0.1 MW headroom -> 0.42375
    i_row = next(r for r in res.rows if r["mode"] == "I")
    assert i_row["soc_end"] == pytest.approx(0.5 - 1.0 * (7.0 - t_m02) / (ETA * 4))   # 0.292244
    assert any("PLAN_ISLAND_SOC_INSUFFICIENT" in s["codes"] for s in res.snapshots if s["t_h"] == 4.0)
    s = res.summary()
    assert s["energy_mwh"]["grid_import"] == pytest.approx(2 * 1.0 + (t_m02 - 2) * 1.1 + 1.0)   # 7.63158
    assert s["eens_mwh"] == pytest.approx(0.0)
    assert s["max_balance_error_mw"] < 1e-9


def test_case7b_planned_islanding_cancelled_when_soc_short_all_window():
    c = _planned_case(1.05)
    res = run(c, _flat(8))
    assert res.transitions == []
    assert any("PLAN_ISLAND_CANCELLED" in s["codes"] for s in res.snapshots if s["t_h"] == pytest.approx(7.0))
    assert res.rows[-1]["soc_end"] == pytest.approx(0.4 + 5 * 0.05 * ETA / 4)   # 0.459375


# ---------------------------------------------------------------- 例 8 gen start by SOC, min run, stop by SOC
def _gen_case(t_start=0.0):
    return _case(horizon={"hours": 5}, bess={"soc0": 0.4},
                 gen={"n_duty": 1, "min_run_h": 2.0, "t_start_h": t_start},
                 events=[{"kind": "unplanned_islanding", "t_h": 0.0, "dur_h": 10.0}])


def _gen_profile():
    return _flat(2) + _flat(3, pv=2.0)


def test_case8_gen_start_by_soc_min_run_stop_by_soc():
    res = run(_gen_case(), _gen_profile())
    t_start = 0.1 * 4 * ETA / 1.0                            # 0.38 h: SOC 0.4 -> 0.3 at 1 MW
    t_stop = (t_start + 2.0) + (0.5 - (0.3 + 0.38 * 0.2375)) / 0.2375   # 2.842105 h
    snaps = {round(s["t_h"], 6): s["codes"] for s in res.snapshots}
    assert "GEN_START_SOC" in snaps[round(t_start, 6)]
    assert "GEN_STOP_SOC" in snaps[round(t_stop, 6)]
    s = res.summary()
    assert s["energy_mwh"]["gen"] == pytest.approx(1.0 * (2 - t_start) + 0.3 * (t_stop - 2))   # 1.872632
    assert s["gen_run_hours"] == pytest.approx(t_stop - t_start)
    assert s["max_balance_error_mw"] < 1e-9
    assert abs(s["bess_energy_residual_mwh"]) < 1e-9


def test_case8b_gen_start_delay_bess_bridges():
    res = run(_gen_case(t_start=0.25), _gen_profile())
    snaps = {round(s["t_h"], 6): s for s in res.snapshots}
    assert snaps[0.38]["gen_state"] == "STARTING"
    assert "GEN_READY" in snaps[0.63]["codes"]
    assert snaps[0.63]["soc"] == pytest.approx(0.3 - 0.25 / (ETA * 4))   # 0.234211


# ---------------------------------------------------------------- 例 9 M11 black-start reserve
def _bs_case(**kw):
    return _case(horizon={"hours": 3}, bess={"soc0": 0.2}, gen={"n_duty": 0},
                 blackstart={"enabled": True}, events=[{"kind": "unplanned_islanding", "t_h": 0.0, "dur_h": 2.0}],
                 **kw)


def test_case9a_m11_at_soc_bs_without_units():
    res = run(_bs_case(), _flat(3))
    tr = [(x["rule"], x["t_h"]) for x in res.transitions]
    t_bs = 0.05 * 4 * ETA / 1.0                                   # 0.19 h
    assert tr[0] == ("M01", 0.0)
    assert tr[1][0] == "M11" and tr[1][1] == pytest.approx(t_bs)
    assert tr[2][0] == "M06" and tr[2][1] == pytest.approx(2.0 + 300 / 3600)
    s = res.summary()
    assert s["eens_mwh"] == pytest.approx(2.0 + 300 / 3600 - t_bs)    # 1.893333
    assert min(r["soc_end"] for r in res.rows) == pytest.approx(0.15)


def test_case9b_m11_disabled_holds_reserve_then_m05():
    # M07 also disabled so that D persists (black start itself is checked in tests/test_m3.py)
    res = run(_bs_case(disabled_rules=["M11", "M07"]), _flat(3))
    rules = [x["rule"] for x in res.transitions]
    assert rules[:2] == ["M01", "M05"]
    # v0.12: M05 at the instant the shortfall starts (reserve held at SOC_bs from 0.19 h), not at the hour end
    assert res.transitions[1]["t_h"] == pytest.approx(0.05 * 4 * ETA / 1.0)
    assert any("BLACKSTART_RESERVE_HELD" in s["codes"] for s in res.snapshots)
    assert res.summary()["eens_mwh"] == pytest.approx(2.0 + 300 / 3600 - 0.19)


# ---------------------------------------------------------------- 例 10 BESS derating conserves energy
def test_case10_bess_derate_energy_conserving():
    c = _case(horizon={"hours": 3}, bess={"soc0": 0.6}, gen={"n_duty": 0},
              grid={"p_import_max_mw": 5.0}, template="storage_first__load_following",
              events=[{"kind": "bess_derate", "t_h": 0.0, "dur_h": 2.0, "fraction": 0.5}])
    res = run(c, _flat(3, imp=0.3))
    r = res.rows
    assert r[1]["soc_end"] == pytest.approx((1.2 - 0.6 / ETA) / 2.0)       # available part 0.284211
    assert r[1]["e_stored_mwh"] == pytest.approx(2.4 - 0.6 / ETA)          # 1.768421
    assert r[2]["soc_end"] == pytest.approx((2.4 - 0.9 / ETA) / 4.0)       # 0.363158
    assert abs(res.summary()["bess_energy_residual_mwh"]) < 1e-12


# ---------------------------------------------------------------- 例 11 template / case validation
def test_template_charge_from_grid_validation():
    with pytest.raises(TemplateError):
        resolve_template({"id": "x", "chain": {"I": {"deficit": ["bess.discharge", "bess.charge_from_grid"]}}})
    with pytest.raises(TemplateError):
        resolve_template({"id": "y", "chain": {"G": {"deficit": ["bess.charge_from_grid", "grid.import"]}}})


def test_case_validation_gen_and_blackstart_thresholds():
    with pytest.raises(ConfigError):
        _case(gen={"start_soc": 0.6, "stop_soc": 0.5})
    with pytest.raises(ConfigError):
        _case(blackstart={"enabled": True}, bess={"soc_bs": 0.6})
