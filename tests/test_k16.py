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


# 例 26a: PV 0.6 < P_imp: simple K16 never opens; look-ahead starts at 3 h
def test_case26a_lookahead_starts_with_partial_re():
    s_end = _b_end_soc()
    assert s_end == pytest.approx(0.159683, abs=1e-6) and s_end > 0.15
    tau = (s_end - 0.15) * E * ETA / 0.4                               # I after M08: BESS 1.0 - 0.6 = 0.4 MW
    res = run(_case(), _prof(pv=0.6))
    assert _rules(res) == [("M01", 1.0), ("M11", 1.38), ("M07", 3.0), ("M08", 4.0),
                           ("M11", round(4.0 + tau, 6)), ("M06", round(5.0 + TE, 6))]
    codes = [c for s in res.snapshots for c in s["codes"]]
    assert "BLACKSTART_WAITING:K16_LOOKAHEAD_ENERGY_SHORT" in codes       # 1.38 h and 2 h: no PV in the window
    assert any(c.startswith("K16_LOOKAHEAD_PASS:soc_end=0.15968") for c in codes)
    eens = (3.0 - 1.38) + 0.5 + (5.0 + TE - 4.0 - tau)                   # dead + linear-ramp half + dead again
    assert res.summary()["eens_mwh"] == pytest.approx(eens)              # 3.111339
    simple = run(_case(blackstart={"k16_mode": "simple"}), _prof(pv=0.6))
    assert [r for r, _ in _rules(simple)] == ["M01", "M11", "M06"]
    assert simple.summary()["eens_mwh"] == pytest.approx(5.0 + TE - 1.38)  # 3.703333
    s = res.summary()
    assert s["max_balance_error_mw"] < 1e-9 and abs(s["bess_energy_residual_mwh"]) < 1e-9


# 例 26b: hold_h = 1 h: after M08 the island would drain 0.4 MWh below SOC_bs within the hour -> wait
def test_case26b_hold_blocks_short_lived_restart():
    res = run(_case(blackstart={"hold_h": 1.0}), _prof(pv=0.6))
    assert [r for r, _ in _rules(res)] == ["M01", "M11", "M06"]
    assert any("BLACKSTART_WAITING:K16_LOOKAHEAD_HOLD_SHORT" in s["codes"] for s in res.snapshots)


# 例 26c: no PV, reserve large enough for B (SOC_bs = 0.3) but B ends below SOC_bs -> look-ahead waits;
# with k16_mode = off the attempt runs and M11 fires at the M08 instant (v0.7 fix)
def test_case26c_end_below_soc_bs_and_m11_at_m08():
    over = dict(bess={"soc0": 0.5, "soc_bs": 0.3}, blackstart={})
    res = run(_case(**over), _prof(pv_from=99))
    assert [r for r, _ in _rules(res)] == ["M01", "M11", "M06"]
    assert any("BLACKSTART_WAITING:K16_LOOKAHEAD_END_SOC_BS" in s["codes"] for s in res.snapshots)
    over["blackstart"] = {"k16_mode": "off"}
    off = run(_case(**over), _prof(pv_from=99))
    r = _rules(off)
    t7 = dict(r)["M07"]
    assert ("M08", round(t7 + 1.0, 6)) in r and ("M11", round(t7 + 1.0, 6)) in r   # same instant
    i_rows = [x for x in off.rows if x["mode"] == "I" and x["t_h"] >= t7 + 1.0 - 1e-9]
    assert i_rows == []                                                  # no idle step in I below SOC_bs
