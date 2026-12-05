"""v0.7 hand-check cases: look-ahead K16 after M11, and M11 at the M08 instant
(docs/step1-design.md §4, §5.7, §12 例 26). Data as 例 11–14 (tests/test_m3.py): E = 4 MWh,
P_bess = 2 MW, eta = 0.95, SOC_min = 0.1, SOC_bs = 0.15, T_bs = 1 h in 4 stages, T_enter = 300 s,
P_imp = 1.0 MW, P_non = 0.5 MW, no gen, unplanned islanding 1-5 h; PV 0.6 MW from 3 h (< P_imp).
"""
import pytest

from tests.test_m3 import ETA, TE, _case, _prof, _rules
from fsm_mg.engine import run

E = 4.0


def _b_end_soc(s0=0.15, pv=0.6):
    """SOC after a B attempt started at a step boundary with PV = pv for the whole hour."""
    s = s0 - 0.125 * TE / (ETA * E)                                   # stage 1 before RE joins
    for lam, h in ((0.125, 0.25 - TE), (0.375, 0.25), (0.625, 0.25), (0.875, 0.25)):
        net = lam * 1.0 - pv
        s += -net * h / (ETA * E) if net > 0 else -net * ETA * h / E
    return s


H0 = {"hold_h": 0.0}   # v0.10: the default hold is T_bs; 例 26a / 26c check the bare "survive T_bs" criterion


# 例 26a: PV 0.6 < P_imp: simple K16 never opens; look-ahead (hold_h = 0) starts at 3 h.
# v0.9: after M08 the floor (and the M11 threshold) is blackstart.soc_min = SOC_min = 0.1, not SOC_bs
def test_case26a_lookahead_starts_with_partial_re():
    s_end = _b_end_soc()
    assert s_end == pytest.approx(0.159683, abs=1e-6)
    tau = (s_end - 0.1) * E * ETA / 0.4                                # I after M08: BESS 1.0 - 0.6 = 0.4 MW
    assert tau == pytest.approx(0.566992, abs=1e-6)
    res = run(_case(blackstart=H0), _prof(pv=0.6))
    assert _rules(res) == [("M01", 1.0), ("M11", 1.38), ("M07", 3.0), ("M08", 4.0),
                           ("M11", round(4.0 + tau, 6)), ("M06", round(5.0 + TE, 6))]
    codes = [c for s in res.snapshots for c in s["codes"]]
    assert "BLACKSTART_WAITING:K16_LOOKAHEAD_ENERGY_SHORT" in codes       # 1.38 h and 2 h: no PV in the window
    assert any(c.startswith("K16_LOOKAHEAD_PASS:soc_end=0.15968") for c in codes)
    eens = (3.0 - 1.38) + 0.5 + (5.0 + TE - 4.0 - tau)                   # dead + linear-ramp half + dead again
    assert res.summary()["eens_mwh"] == pytest.approx(eens)              # 2.636339
    simple = run(_case(blackstart={"k16_mode": "simple"}), _prof(pv=0.6))
    assert [r for r, _ in _rules(simple)] == ["M01", "M11", "M06"]
    assert simple.summary()["eens_mwh"] == pytest.approx(5.0 + TE - 1.38)  # 3.703333
    s = res.summary()
    assert s["max_balance_error_mw"] < 1e-9 and abs(s["bess_energy_residual_mwh"]) < 1e-9


# 例 26b: default hold = T_bs = 1 h (v0.10): after M08 the island would need 0.4 MWh
# -> SOC 0.159683 - 0.4 / 3.8 = 0.054420 < 0.1 -> wait (same as an explicit hold_h = 1 h)
def test_case26b_hold_blocks_short_lived_restart():
    for bs in ({}, {"hold_h": 1.0}):
        c = _case(blackstart=bs)
        assert c.bs_hold_h == 1.0
        res = run(c, _prof(pv=0.6))
        assert [r for r, _ in _rules(res)] == ["M01", "M11", "M06"]
        assert any("BLACKSTART_WAITING:K16_LOOKAHEAD_HOLD_SHORT" in s["codes"] for s in res.snapshots)


# 例 26e: the default hold follows T_bs; an explicit value overrides it
def test_case26e_hold_bound_to_t_bs():
    assert _case(blackstart={"duration_h": 0.5}).bs_hold_h == 0.5
    assert _case(blackstart={"duration_h": 2.0}).bs_hold_h == 2.0
    assert _case(blackstart={"duration_h": 2.0, "hold_h": 0.0}).bs_hold_h == 0.0


# 例 26c: no PV, SOC_bs = 0.3: v0.8 refused (B ends below SOC_bs); v0.9 with hold_h = 0 starts at night;
# the v0.10 default hold (1 h at 1.0 MW = 0.263 pu > 0.168 - 0.1) refuses again
def test_case26c_night_black_start_after_m11():
    dflt = run(_case(bess={"soc0": 0.5, "soc_bs": 0.3}), _prof(pv_from=99))
    assert [r for r, _ in _rules(dflt)] == ["M01", "M11", "M06"]
    assert any("BLACKSTART_WAITING:K16_LOOKAHEAD_HOLD_SHORT" in s["codes"] for s in dflt.snapshots)
    res = run(_case(bess={"soc0": 0.5, "soc_bs": 0.3}, blackstart=H0), _prof(pv_from=99))
    t11 = 1.0 + 0.2 * E * ETA / 1.5                                     # 1.506667
    s_end = 0.3 - 0.5 / (ETA * E)                                        # 0.168421: B serves 0.5 MWh
    t11b = 3.0 + (s_end - 0.1) * E * ETA / 1.0                           # 3.26: I at 1.0 MW down to 0.1
    assert _rules(res) == [("M01", 1.0), ("M11", round(t11, 6)), ("M07", 2.0), ("M08", 3.0),
                           ("M11", round(t11b, 6)), ("M06", round(5.0 + TE, 6))]
    assert any(c.startswith("K16_LOOKAHEAD_PASS:soc_end=0.168421") for s in res.snapshots for c in s["codes"])
    assert res.summary()["eens_mwh"] == pytest.approx((2.0 - t11) + 0.5 + (5.0 + TE - t11b))   # 2.816667


# 例 26d: blackstart.soc_min = 0.12 > SOC_min; PV 0.4 from 2 h: B ends at 0.113576 <= 0.12.
# look-ahead waits (END_SOC_LOW); with k16_mode = off M08 and M11 are committed at the same instant
def test_case26d_end_soc_low_and_m11_at_m08():
    s_end = _b_end_soc(pv=0.4)
    assert s_end == pytest.approx(0.113576, abs=1e-6)
    res = run(_case(blackstart={"soc_min": 0.12}), _prof(pv=0.4, pv_from=2))
    assert [r for r, _ in _rules(res)] == ["M01", "M11", "M06"]
    assert any("BLACKSTART_WAITING:K16_LOOKAHEAD_END_SOC_LOW" in s["codes"] for s in res.snapshots)
    off = run(_case(blackstart={"soc_min": 0.12, "k16_mode": "off"}), _prof(pv=0.4, pv_from=2))
    assert _rules(off)[2:5] == [("M07", 2.0), ("M08", 3.0), ("M11", 3.0)]
    assert not [x for x in off.rows if x["mode"] == "I" and x["t_h"] >= 3.0 - 1e-9]   # no idle step in I


# 例 28: gen units too small for the critical load keep the island alive (v0.9); while a unit is online
# the storage may go down to blackstart.soc_min instead of holding SOC_bs (v0.13)
def _gen_case(**over):
    return _case(gen={"p_unit_mw": 0.6, "n_duty": 1, "p_min_pu": 0.3, "t_start_h": 0.0}, **over)


def test_case28a_partial_gen_takeover_instead_of_m11():
    res = run(_gen_case(), _prof(pv_from=99))
    # SOC0 = 0.3 <= start_soc: the unit starts at the islanding instant, so the floor is SOC_min = 0.1 at once
    t_floor = 1.0 + (0.3 - 0.1) * E * ETA / 0.9                         # BESS 1.5 - 0.6 = 0.9 MW down to SOC_min
    assert t_floor == pytest.approx(1.844444, abs=1e-6)
    assert _rules(res) == [("M01", 1.0), ("M04", round(5.0 + TE, 6))]   # no M11, no M05
    codes = [c for s in res.snapshots for c in s["codes"]]
    assert "GEN_PARTIAL_TAKEOVER" in codes
    assert min(r["soc_end"] for r in res.rows) == pytest.approx(0.1)
    held = [r for r in res.rows if r["t_h"] >= t_floor - 1e-9 and r["mode"] == "I"]
    assert all(r["p_gen"] == pytest.approx(0.6) and r["p_bess"] == pytest.approx(0.0) for r in held)
    assert all(r["p_unserved_imp"] == pytest.approx(0.4) and "GEN_PARTIAL_SUPPLY" in r["flags"] for r in held)
    assert res.summary()["eens_mwh"] == pytest.approx(0.4 * (5.0 + TE - t_floor))          # 1.295556
    v012 = 0.4 * (5.0 + TE - (1.0 + 0.15 * E * ETA / 0.9))              # v0.9-v0.12: held at SOC_bs from 1.6333 h
    assert v012 - res.summary()["eens_mwh"] == pytest.approx(0.4 * (0.15 - 0.1) * E * ETA / 0.9)   # 0.084444
    from fsm_mg.feasibility import check_run
    assert check_run(_gen_case(), res.rows).violations == []


def test_case28b_last_unit_fails_then_m11():
    ev = [{"kind": "unplanned_islanding", "t_h": 1.0, "dur_h": 4.0},
          {"kind": "gen_unit_failure", "t_h": 3.0, "dur_h": 1.0, "units": 1}]
    res = run(_gen_case(events=ev), _prof(pv_from=99))
    t_floor = 1.0 + (0.3 - 0.1) * E * ETA / 0.9
    # unit gone at 3 h: reserve back to SOC_bs, SOC 0.1 <= 0.15 and no unit -> M11; nothing left for B
    assert _rules(res) == [("M01", 1.0), ("M11", 3.0), ("M06", round(5.0 + TE, 6))]
    assert any("BLACKSTART_WAITING:BLACKSTART_RESERVE_INSUFFICIENT" in s["codes"] for s in res.snapshots)
    assert res.summary()["eens_mwh"] == pytest.approx(0.4 * (3.0 - t_floor) + 1.0 * (5.0 + TE - 3.0))  # 2.545556


def test_case28c_cost_reserve_spent_while_unit_online():
    """The price of v0.13: with SOC_bs = 0.25 the held reserve (v0.12) would have carried a black start
    after the last unit trips; spent while the unit was online, it is not there any more."""
    ev = [{"kind": "unplanned_islanding", "t_h": 1.0, "dur_h": 4.0},
          {"kind": "gen_unit_failure", "t_h": 3.0, "dur_h": 2.0, "units": 1}]
    res = run(_gen_case(events=ev, bess={"soc_bs": 0.25}, blackstart={"k16_mode": "off"}), _prof(pv_from=99))
    t_floor = 1.0 + (0.3 - 0.1) * E * ETA / 0.9
    assert _rules(res) == [("M01", 1.0), ("M11", 3.0), ("M06", round(5.0 + TE, 6))]
    eens = 0.4 * (3.0 - t_floor) + 1.0 * (5.0 + TE - 3.0)               # 2.545556
    assert res.summary()["eens_mwh"] == pytest.approx(eens)
    # v0.12 (hand): held at 0.25 from 1.211111 h; M11 3 h; M07 at the next segment start 4 h; B [4, 5) -> 0.5;
    # unit back at 5 h, M08 5 h, M04 5.0833 h fully supplied: 0.4 x 1.788889 + 1.0 + 0.5 = 2.215556
    v012 = 0.4 * (3.0 - (1.0 + (0.3 - 0.25) * E * ETA / 0.9)) + 1.0 + 0.5
    assert eens - v012 == pytest.approx(0.33, abs=1e-6)
