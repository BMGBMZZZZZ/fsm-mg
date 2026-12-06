"""M3 hand-check cases: black start B and M07-M10 (docs/step1-design.md §12, 例 11–14).

Common data: E = 4 MWh, P_bess = 2 MW, eta = 0.95, SOC_min = 0.1, SOC_bs = 0.15,
T_bs = 1 h in 4 stages (critical load 0.125 / 0.375 / 0.625 / 0.875 pu), T_enter = 300 s,
P_imp = 1.0 MW, P_non = 0.5 MW, no gen. Unplanned islanding from t = 1 h.
"""
import pytest

from fsm_mg.config import ConfigError, case_from_dict
from fsm_mg.engine import run

ETA, TE = 0.95, 300 / 3600


def _case(dur=4.0, hours=6, disabled=(), **over):
    raw = {
        "horizon": {"step_h": 1.0, "hours": hours},
        "bess": {"p_mw": 2.0, "e_mwh": 4.0, "soc0": 0.3, "soc_min": 0.1, "soc_max": 0.95,
                 "soc_isl": 0.5, "soc_bs": 0.15, "eta_ch": ETA, "eta_dis": ETA},
        "grid": {"p_import_max_mw": 5.0},
        "gen": {"n_duty": 0},
        "blackstart": {"enabled": True, "duration_h": 1.0, "stages": 4},
        "template": "grid_first__load_following",
        "disabled_rules": list(disabled),
        "events": [{"kind": "unplanned_islanding", "t_h": 1.0, "dur_h": dur}],
    }
    for k, v in over.items():
        if isinstance(raw.get(k), dict):
            raw[k].update(v)
        else:
            raw[k] = v
    raw.setdefault("rated", {"pv_mw": 10, "wt_mw": 10, "load_imp_mw": 10, "load_non_mw": 10})
    return case_from_dict(raw)


def _prof(pv_from=3, hours=6, pv=1.5):
    return [{"pv_mw": pv if h >= pv_from else 0.0, "wt_mw": 0.0, "load_imp_mw": 1.0, "load_non_mw": 0.5}
            for h in range(hours)]


def _rules(res):
    return [(x["rule"], round(x["t_h"], 6)) for x in res.transitions]


# 例 11: M11 -> wait for K16 window -> M07 -> M08 -> I -> M04
def test_case11_blackstart_after_m11_waits_for_re_window():
    res = run(_case(), _prof())
    assert _rules(res) == [("M01", 1.0), ("M11", 1.38), ("M07", 3.0), ("M08", 4.0),
                           ("M04", round(5.0 + TE, 6))]
    soc = {round(r["t_h"], 6): r for r in res.rows}
    assert soc[3.0]["soc_end"] == pytest.approx(0.15 - 0.125 * TE / (ETA * 4))           # 0.147259
    assert soc[3.75]["soc_end"] == pytest.approx(
        0.15 - 0.125 * TE / (ETA * 4) + ETA / 4 * (1.375 * (0.25 - TE) + 0.25 * (1.125 + 0.875 + 0.625)))  # 0.357545
    b_rows = [r for r in res.rows if r["mode"] == "B"]
    assert sum(r["p_unserved_imp"] * r["dt_h"] for r in b_rows) == pytest.approx(0.5)   # linear ramp: half of 1 MWh
    assert sum(r["p_shed_non"] * r["dt_h"] for r in b_rows) == pytest.approx(0.5)
    # v0.7 default k16_mode = lookahead: before 3 h the pre-simulated B would run dry (no PV in [t, t+1))
    assert any("BLACKSTART_WAITING:K16_LOOKAHEAD_ENERGY_SHORT" in s["codes"] for s in res.snapshots)
    s = res.summary()
    assert s["eens_mwh"] == pytest.approx(1.0 * (3.0 - 1.38) + 0.5)                     # 2.12
    assert s["max_balance_error_mw"] < 1e-9 and abs(s["bess_energy_residual_mwh"]) < 1e-9


def test_case11_simple_k16_same_transitions():
    res = run(_case(blackstart={"k16_mode": "simple"}), _prof())
    assert _rules(res) == [("M01", 1.0), ("M11", 1.38), ("M07", 3.0), ("M08", 4.0),
                           ("M04", round(5.0 + TE, 6))]
    assert any("BLACKSTART_WAITING:K16_WINDOW_PENDING" in s["codes"] for s in res.snapshots)


# 例 12: grid returns during B -> M10
def test_case12_grid_back_during_blackstart_m10():
    res = run(_case(dur=2.5), _prof())
    assert _rules(res)[-2:] == [("M07", 3.0), ("M10", round(3.5 + TE, 6))]


def test_case12b_m10_disabled_finishes_b_then_m04():
    res = run(_case(dur=2.5, disabled=["M10"]), _prof())
    assert _rules(res)[-3:] == [("M07", 3.0), ("M08", 4.0), ("M04", 4.0)]


# 例 13: M05 path (no K16), B runs out of energy -> M09 at the instant the BESS hits SOC_min
def test_case13_blackstart_energy_insufficient_m09():
    res = run(_case(disabled=["M11"]), _prof(pv_from=99))
    # v0.12: M05 at the instant the reserve is held (1.38 h, SOC = SOC_bs), M07 at the same instant
    t_floor = 1.88 + (0.19 - 0.125 * 0.25 - 0.375 * 0.25) / 0.625                        # 1.984 h
    assert _rules(res) == [("M01", 1.0), ("M05", 1.38), ("M07", 1.38), ("M09", round(t_floor, 6)),
                           ("M06", round(5.0 + TE, 6))]
    s = res.summary()
    assert s["eens_mwh"] == pytest.approx(1.0 * (5.0 + TE - 1.38) - 0.19)                # 3.513333
    assert min(r["soc_end"] for r in res.rows) == pytest.approx(0.1)
    assert any("BLACKSTART_WAITING:RETRY_LIMIT_REACHED" in x["codes"] for x in res.snapshots)


# 例 14: BESS power too small for stage 3 -> M09, retry after 10 min, second attempt fails at stage 3 again
def test_case14_retry_after_power_shortfall():
    c = _case(disabled=["M11"], bess={"p_mw": 0.5}, blackstart={"max_attempts": 2})
    res = run(c, _prof(pv_from=99))
    # v0.12: P_bess = 0.5 < P_imp = 1.0 -> critical unserved from the islanding instant: M05 and M07 at 1.0 h
    t_retry = 1.5 + 1 / 6                                                                  # 1.666667
    assert _rules(res) == [("M01", 1.0), ("M05", 1.0), ("M07", 1.0), ("M09", 1.5),
                           ("M07", round(t_retry, 6)), ("M09", round(t_retry + 0.5, 6)),
                           ("M06", round(5.0 + TE, 6))]
    soc_end = 0.3 - 2 * (0.125 + 0.375) * 0.25 / (ETA * 4)                                # 0.234211
    assert res.rows[-1]["soc_end"] == pytest.approx(soc_end)
    assert any("BLACKSTART_WAITING:RETRY_LIMIT_REACHED" in x["codes"] for x in res.snapshots)
    assert res.summary()["eens_mwh"] == pytest.approx((5.0 + TE - 1.0) - 2 * 0.125)     # 3.833333


def test_blackstart_validation():
    with pytest.raises(ConfigError):
        _case(blackstart={"soc_min": 0.2})          # must be below SOC_bs
