"""Event-window required SOC (v0.12, docs/step1-design.md §9.4, 例 29).

Common data: E = 4 MWh, P_bess = 2 MW, eta = 0.95, SOC window [0.1, 0.95] (E window [0.4, 3.8] MWh),
T_enter = 300 s, unplanned islanding t = 1 h for 4 h -> window [1, 5 + 1/12) h = 4.0833 h, no RE, no gen.
"""
import pytest

from fsm_mg.config import case_from_dict
from fsm_mg.engine import run
from fsm_mg.events import parse_events
from fsm_mg.feasibility import event_soc_requirement, event_window

ETA, TE = 0.95, 300 / 3600
W = 4.0 + TE                                   # 4.083333 h


def _case(**over):
    raw = {
        "horizon": {"step_h": 1.0, "hours": 8},
        "bess": {"p_mw": 2.0, "e_mwh": 4.0, "soc0": 0.5, "soc_min": 0.1, "soc_max": 0.95,
                 "eta_ch": ETA, "eta_dis": ETA},
        "grid": {"p_import_max_mw": 5.0},
        "gen": {"n_duty": 0},
        "events": [{"kind": "unplanned_islanding", "t_h": 1.0, "dur_h": 4.0}],
    }
    for k, v in over.items():
        if isinstance(raw.get(k), dict) and isinstance(v, dict):
            raw[k].update(v)
        else:
            raw[k] = v
    raw.setdefault("rated", {"pv_mw": 10, "wt_mw": 10, "load_imp_mw": 10, "load_non_mw": 10})
    return case_from_dict(raw)


def _prof(imp=1.0, non=0.3, pv=None, hours=8):
    pv = pv or {}
    return [{"pv_mw": pv.get(h, 0.0), "wt_mw": 0.0, "load_imp_mw": imp, "load_non_mw": non} for h in range(hours)]


def _req(case, prof):
    (r,) = event_soc_requirement(case, prof, parse_events(case.events))
    return r


# 29a: P_imp = 1.0 over 4.0833 h needs 4.2982 MWh above the floor -> 1.1746 pu > SOC_max: ENERGY_SHORT
def test_case29a_energy_short():
    r = _req(_case(), _prof(1.0))
    assert r["t_h"] == 1.0 and r["t_back_h"] == pytest.approx(5.0 + TE)
    assert r["soc_req"] == pytest.approx((0.4 + 1.0 * W / ETA) / 4)            # 1.174561
    assert r["status"] == "ENERGY_SHORT"


# 29b: P_imp = 0.5 -> soc_req = 0.1 + 0.5 * 4.0833 / 0.95 / 4 = 0.637281; non-critical load is not an obligation
def test_case29b_critical_only():
    r = _req(_case(), _prof(0.5, non=1.0))
    assert r["soc_req"] == pytest.approx(0.1 + 0.5 * W / ETA / 4)              # 0.637281
    assert r["status"] == "OK"


# 29c: PV 1.5 MW in [3, 5) h: the surplus 0.5 MW recharges 0.95 MWh, which covers the T_enter tail;
#      the requirement at 1 h is the 2 h deficit before it: (0.4 + 2/0.95)/4 = 0.626316
def test_case29c_re_surplus_relaxation():
    r = _req(_case(), _prof(1.0, pv={3: 1.5, 4: 1.5}))
    assert r["soc_req"] == pytest.approx((0.4 + 2.0 / ETA) / 4)                # 0.626316
    assert r["status"] == "OK"
    # re_drop k = 0.5 over [3, 5): PV 0.75 < P_imp, deficit 0.25 MW -> +0.5/0.95 MWh
    c = _case(events=[{"kind": "unplanned_islanding", "t_h": 1.0, "dur_h": 4.0},
                      {"kind": "re_drop", "t_h": 3.0, "dur_h": 2.0, "k": 0.5}])
    r = _req(c, _prof(1.0, pv={3: 1.5, 4: 1.5}))
    assert r["soc_req"] == pytest.approx((0.4 + (2.0 + 2 * 0.25 + TE) / ETA) / 4)   # 0.680702


# 29d: 1 duty unit 0.6 MW, t_start 0.25 h: [1, 1.25) 1.0 MW from the BESS, then 0.4 MW
def test_case29d_gen_after_start_delay():
    c = _case(gen={"p_unit_mw": 0.6, "n_duty": 1, "t_start_h": 0.25})
    r = _req(c, _prof(1.0))
    e = 0.4 + (0.25 * 1.0 + (W - 0.25) * 0.4) / ETA                              # 2.277193 MWh
    assert r["soc_req"] == pytest.approx(e / 4)                                   # 0.569298
    # the unit fails in [2, 4) (no standby): +0.6 MW x 2 h from the BESS
    c = _case(gen={"p_unit_mw": 0.6, "n_duty": 1, "t_start_h": 0.25},
              events=[{"kind": "unplanned_islanding", "t_h": 1.0, "dur_h": 4.0},
                      {"kind": "gen_unit_failure", "t_h": 2.0, "dur_h": 2.0, "units": 1}])
    r = _req(c, _prof(1.0))
    assert r["soc_req"] == pytest.approx((e + 0.6 * 2.0 / ETA) / 4)               # 0.885088
    # with one standby unit the failure is covered
    c = _case(gen={"p_unit_mw": 0.6, "n_duty": 1, "n_standby": 1, "t_start_h": 0.25},
              events=c.events)
    assert _req(c, _prof(1.0))["soc_req"] == pytest.approx(e / 4)


# 29e: P_bess 0.8 MW < P_imp 1.0 MW -> no SOC is enough (POWER_SHORT at the islanding instant);
#      bess_derate 0.8 in [2, 3) with P_imp 0.5: 2 MW x 0.2 = 0.4 MW left < 0.5 MW -> POWER_SHORT at 2 h
def test_case29e_power_short():
    r = _req(_case(bess={"p_mw": 0.8}), _prof(1.0))
    assert r["status"] == "POWER_SHORT" and r["short_at_h"] == 1.0
    c = _case(events=[{"kind": "unplanned_islanding", "t_h": 1.0, "dur_h": 4.0},
                      {"kind": "bess_derate", "t_h": 2.0, "dur_h": 1.0, "fraction": 0.8}])
    r = _req(c, _prof(0.5))
    assert r["status"] == "POWER_SHORT" and r["short_at_h"] == 2.0               # 0.4 MW < 0.5 MW


# 29f: window by event kind; the horizon cuts a window that runs past it
def test_case29f_window_kinds_and_truncation():
    ev = parse_events([{"kind": "planned_islanding", "t_h": 2, "dur_h": 2, "grid_available_during": True},
                       {"kind": "planned_islanding", "t_h": 6, "dur_h": 1, "grid_available_during": False}])
    c = _case()
    assert event_window(c, ev[0]) == (2, 4)                    # grid healthy: return at t_end
    assert event_window(c, ev[1]) == (6, 7 + TE)               # planned outage: + T_enter
    r = _req(_case(events=[{"kind": "unplanned_islanding", "t_h": 6.0, "dur_h": 4.0}]), _prof(0.5))
    assert r["truncated"] and r["t_back_h"] == 8.0
    assert r["soc_req"] == pytest.approx(0.1 + 0.5 * 2.0 / ETA / 4)


# 29g: SOC_max at an inner instant: a surplus cannot be banked above SOC_max for a later long deficit
def test_case29g_inner_soc_max():
    # [1, 2) PV surplus 2 MW, then [2, 5.0833) 0.9 MW deficit needs 0.4 + 0.9 * 3.0833/0.95 = 3.321 MWh
    # at 2 h (< 3.8 OK); with 1.2 MW deficit it needs 4.295 MWh at 2 h > 3.8 -> ENERGY_SHORT although
    # the requirement at 1 h, after the surplus relaxation, would read 2.395 MWh
    ok = _req(_case(), _prof(0.9, pv={1: 2.9}))
    assert ok["status"] == "OK" and ok["soc_req"] == pytest.approx((0.4 + 0.9 * (W - 1) / ETA - 2 * ETA) / 4)
    bad = _req(_case(), _prof(1.2, pv={1: 3.2}))
    assert bad["status"] == "ENERGY_SHORT"
    assert bad["soc_req"] * 4 < 3.8                               # the start value alone would not show it


# 29h (property): no gen, no non-critical load, black start off. A from soc_req + eps holds the
# critical load over the whole window (EENS ~ 0); a little less SOC and it does not.
@pytest.mark.parametrize("tid", ["storage_first__load_following", "grid_first__load_following",
                                 "reserve_first__load_following"])
@pytest.mark.parametrize("pv", [{}, {2: 1.3, 3: 1.6}, {4: 0.6}])
def test_case29h_soc_req_is_tight_for_a(tid, pv):
    ev = [{"kind": "unplanned_islanding", "t_h": 0.0, "dur_h": 4.0}]
    prof = _prof(0.7, non=0.0, pv=pv)
    base = _case(events=ev, template=tid)
    r = _req(base, prof)
    assert r["status"] == "OK"
    hi = run(_case(events=ev, template=tid, bess={"soc0": r["soc_req"] + 1e-6}), prof)
    assert hi.summary()["eens_mwh"] < 1e-6 and hi.event_soc[0]["margin"] > 0
    lo = run(_case(events=ev, template=tid, bess={"soc0": r["soc_req"] - 0.02}), prof)
    assert lo.summary()["eens_mwh"] > 1e-3 and lo.event_soc[0]["margin"] < 0


# 29i: necessary, not sufficient: A serves the non-critical load while it can (shedding is a deficit
# fallback, not a plan), so A from soc_req can still lose the critical load before the window ends
def test_case29i_necessary_not_sufficient():
    ev = [{"kind": "unplanned_islanding", "t_h": 0.0, "dur_h": 4.0}]
    prof = _prof(0.7, non=0.3)
    r = _req(_case(events=ev), prof)
    res = run(_case(events=ev, bess={"soc0": r["soc_req"] + 1e-6}), prof)
    assert res.event_soc[0]["margin"] > 0 and res.summary()["eens_mwh"] > 0.1
