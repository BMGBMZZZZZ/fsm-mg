"""v0.23 (case 44, docs §5.1 / §5.4): an on-demand emergency start (GEN_START_DEFICIT, t_start = 0)
re-allocates its own segment with the units committed, so the result does not depend on the step size.

Data: BESS 2.0 MW / 8 MWh, SOC0 = 0.5, eta = 0.95; 2 duty units x 0.8 MW, p_min = 0.3, start_soc = 0.3;
load_following; unplanned islanding at 0 h for the whole 3 h horizon; P_imp = 2.1 MW constant, no RE.
At 0 h the SOC (0.5) is above start_soc, so the units start only because the BESS (2.0 MW) cannot cover
2.1 MW. v0.22 kept the chain order for that first segment: BESS 2.0 + 1 unit at 0.1 MW (12.5 %, GEN_BELOW_MIN)
for one whole step, then gen first from the next step. v0.23: n = min(2, ceil(2.1 / 0.8)) = 2 units,
P_gen = clip(2.1, 2 x 0.24, 1.6) = 1.6 MW, BESS 0.5 MW from the first instant.
SOC(3 h) = 0.5 - 3 x 0.5 / (0.95 x 8) = 0.302632 (above start_soc: no guard crossing), gen energy 4.8 MWh.
"""
import pytest

from fsm_mg.config import case_from_dict
from fsm_mg.engine import run

ETA = 0.95


def _case(step_h: float, blackstart: bool):
    raw = {
        "horizon": {"step_h": step_h, "hours": 3},
        "bess": {"p_mw": 2.0, "e_mwh": 8.0, "soc0": 0.5, "soc_min": 0.1, "soc_max": 0.95,
                 "soc_isl": 0.5, "soc_bs": 0.15, "eta_ch": ETA, "eta_dis": ETA},
        "grid": {"p_import_max_mw": 4.0, "p_export_max_mw": 0.0},
        "gen": {"p_unit_mw": 0.8, "n_duty": 2, "n_standby": 0, "p_min_pu": 0.3, "allow_in_G": False,
                "start_soc": 0.3, "stop_soc": 0.5, "min_run_h": 1.0},
        "rated": {"pv_mw": 1, "wt_mw": 1, "load_imp_mw": 2.2, "load_non_mw": 0.5},
        "template": "reserve_first__load_following",
        "events": [{"kind": "unplanned_islanding", "t_h": 0.0, "dur_h": 10.0}],
    }
    if blackstart:
        raw["blackstart"] = {"enabled": True, "duration_h": 1.0}
    return case_from_dict(raw)


def _profile(step_h: float):
    n = int(round(3 / step_h))
    return [{"pv_mw": 0.0, "wt_mw": 0.0, "load_imp_mw": 2.1, "load_non_mw": 0.0} for _ in range(n)]


@pytest.mark.parametrize("blackstart", [False, True])
@pytest.mark.parametrize("step_h", [1.0, 0.25])
def test_case44_emergency_start_committed_at_once_step_size_independent(step_h, blackstart):
    res = run(_case(step_h, blackstart), _profile(step_h))
    rows = res.rows
    first = rows[0]
    assert "GEN_START_DEFICIT" in first["l2_codes"]
    for r in rows:
        assert r["mode"] == "I"
        assert r["n_gen_on"] == 2
        assert r["p_gen"] == pytest.approx(1.6, abs=1e-12)
        assert r["p_bess"] == pytest.approx(0.5, abs=1e-12)
        assert "GEN_BELOW_MIN" not in r["flags"]
        assert r["p_unserved_imp"] == 0.0
    assert rows[-1]["soc_end"] == pytest.approx(0.5 - 3 * 0.5 / (ETA * 8), abs=1e-12)   # 0.302632
    s = res.summary()
    assert s["energy_mwh"]["gen"] == pytest.approx(4.8, abs=1e-9)
    assert s["max_balance_error_mw"] < 1e-9
    assert abs(s["bess_energy_residual_mwh"]) < 1e-9
