"""M5 hand-check cases: scenario selection, stress windows, exact window splicing, sweep,
envelope and section tags (docs/step1-design.md §7.1, §9.2, §12 例 17–21)."""
import math
import random
from dataclasses import replace

import pytest

from fsm_mg.batch import (BatchError, _metrics, _soc_at_boundaries, count_combinations, run_batch,
                          run_window, splice)
from fsm_mg.config import case_from_dict
from fsm_mg.engine import run
from fsm_mg.events import event_plan, generate_deterministic
from fsm_mg.scenarios import build_scenarios, embed_window, find_window, select_pxx, tmy
from fsm_mg.sections import tag_sections
from fsm_mg.templates import PRESETS

H = 8760


def _year(fn):
    """8760 hourly rows; fn(day, hour) -> (pv, wt, imp, non)."""
    return [dict(zip(("pv_mw", "wt_mw", "load_imp_mw", "load_non_mw"), fn(i // 24, i % 24))) for i in range(H)]


# ------------------------------------------------------------------ 例 17 P10 / P90 / P50
def test_case17_pxx_selection():
    # 10 years, constant wind w_y = y / 8760 MW -> annual energy y MWh (y = 1..10); year id 2000 + y
    data = {2000 + y: _year(lambda d, h, y=y: (0.0, y / H, 1.0, 0.0)) for y in range(1, 11)}
    # P90: exceeded with 90 % probability = 10th percentile: position 0.1 x 9 = 0.9 -> 1.9 MWh -> year with 2
    assert select_pxx(data, "wt_mw", 90, pick="nearest") == 2002
    # P10: position 8.1 -> 9.1 MWh -> year with 9
    assert select_pxx(data, "wt_mw", 10, pick="nearest") == 2009
    # P50: 5.5 MWh, tie between 5 and 6 -> the lower-energy year (conservative)
    assert select_pxx(data, "wt_mw", 50, pick="nearest") == 2005
    # default since contract 2 (v0.20): outward -> P90 the closest year <= 1.9 (1), P10 the closest >= 9.1 (10)
    assert select_pxx(data, "wt_mw", 90) == 2001
    assert select_pxx(data, "wt_mw", 10) == 2010
    assert select_pxx(data, "wt_mw", 50) == 2005


# ------------------------------------------------------------------ 例 18 TMY by FS statistic
def test_case18_tmy_picks_median_year_per_month():
    # three years, daily-constant PV / wind; January values 1 / 2 / 3, February 3 / 1 / 2, rest 1 / 2 / 3
    jan_feb = {2001: (1, 3), 2002: (2, 1), 2003: (3, 2)}

    def mk(y):
        def f(d, h):
            v = jan_feb[y][0] if d < 31 else jan_feb[y][1] if d < 59 else y - 2000
            return (v / 24, v / 24, 1.0, 0.0)
        return _year(f)
    data = {y: mk(y) for y in jan_feb}
    prof, picks = tmy(data)
    # FS at pooled points {1, 2, 3}: year with the median value scores 2/9, the others 1/3
    assert picks[0] == 2002 and picks[1] == 2003 and picks[2] == 2002
    assert prof[0]["pv_mw"] == pytest.approx(2 / 24) and prof[31 * 24]["pv_mw"] == pytest.approx(2 / 24)


# ------------------------------------------------------------------ 例 19 low-RE window and embedding
def test_case19_low_re_window_found_and_embedded_with_all_columns():
    base = _year(lambda d, h: (1.0, 1.0, 2.0, 0.5))
    dip = _year(lambda d, h: ((0.0, 0.1, 2.5, 0.5) if 99 <= d < 102 else (1.0, 1.0, 2.0, 0.5)))
    data = {2001: base, 2002: dip}
    y, i = find_window(data, 3, "re", "min")
    assert (y, i) == (2002, 99 * 24)
    out = embed_window(base, data[y], i, 72)
    assert out[i]["wt_mw"] == 0.1 and out[i]["load_imp_mw"] == 2.5     # load comes with the same year
    assert out[i - 1] == base[i - 1] and out[i + 72] == base[i + 72]
    sc = build_scenarios(data, ["Y2001"], stress=[{"kind": "low_re", "days": 3, "into": "Y2001"}])
    assert sc["Y2001+low_re3d"]["meta"]["start_h"] == 99 * 24


# ------------------------------------------------------------------ 例 20 window splice is exact
def _case(hours=720, **over):
    raw = {"horizon": {"hours": hours},
           "bess": {"p_mw": 1.5, "e_mwh": 6, "soc_bs": 0.15, "soc_isl": 0.5},
           "grid": {"p_import_max_mw": 4, "p_export_max_mw": 1},
           "gen": {"p_unit_mw": 0.8, "n_duty": 1, "n_standby": 1, "t_start_h": 0.05},
           "blackstart": {"enabled": True}}
    raw.update(over)
    raw.setdefault("rated", {"pv_mw": 10, "wt_mw": 10, "load_imp_mw": 10, "load_non_mw": 10})
    return case_from_dict(raw)


def _prof(hours=720, cloudy_day=None):
    out = []
    for h in range(hours):
        d = h // 24
        k = 0.1 if d == cloudy_day else 1.0
        out.append({"pv_mw": k * max(0, 2.5 * math.sin(math.pi * ((h % 24) - 6) / 12)),
                    "wt_mw": 0.4 + 0.3 * math.sin(h / 17), "load_imp_mw": 1.6 + 0.3 * math.sin(h / 5),
                    "load_non_mw": 0.4})
    return out


@pytest.mark.parametrize("tid", sorted(PRESETS))
def test_case20_window_splice_equals_full_run(tid):
    c, prof, tpl = _case(), _prof(), PRESETS[tid]
    base = run(c, prof, tpl)
    soc_at = _soc_at_boundaries(c, base.rows)
    rnd = random.Random(tid)
    plans = [({"kind": "unplanned_islanding", "dur_h": 10},
              {"kind": "gen_unit_failure", "units": 1, "offset_h": 2, "dur_h": 3}),
             ({"kind": "planned_islanding", "dur_h": 6, "prep_h": 5, "grid_available_during": True}, None),
             ({"kind": "unplanned_islanding", "dur_h": 30}, {"kind": "bess_derate", "fraction": 0.3, "dur_h": 5})]
    for isl, dev in plans:
        t = float(rnd.randrange(10, 600))
        ev = event_plan(t, isl, dev)
        w = run_window(c, prof, tpl, ev, soc_at)
        sp = splice(base.rows, w)
        full = run(replace(c, events=ev), prof, tpl)
        a, b = _metrics(sp), _metrics(full.rows)
        assert max(abs(a[k] - b[k]) for k in a) < 1e-9
        assert sp[-1]["soc_end"] == pytest.approx(full.rows[-1]["soc_end"], abs=1e-9)
        # v0.12 §9.4: the window run gives the same event-window requirement and start SOC as the full run
        (x,), (y,) = w.event_soc, full.event_soc
        assert (x["t_h"], x["status"]) == (y["t_h"], y["status"])
        assert abs(x["soc_req"] - y["soc_req"]) < 1e-9 and abs(x["soc_start"] - y["soc_start"]) < 1e-9


# ------------------------------------------------------------------ 例 21 sweep, envelope, sections, cap
def test_case21a_coarse_then_fine_sweep_matches_brute_force(tmp_path):
    import json
    c = _case(hours=240)
    prof = _prof(240, cloudy_day=6)
    (tmp_path / "profiles.csv").write_text(
        "pv_mw,wt_mw,load_imp_mw,load_non_mw\n" + "\n".join(
            f"{r['pv_mw']},{r['wt_mw']},{r['load_imp_mw']},{r['load_non_mw']}" for r in prof), encoding="utf-8")
    raw = {"horizon": {"hours": 240}, "profiles": "profiles.csv",
           "bess": {"p_mw": 1.5, "e_mwh": 6, "soc_bs": 0.15, "soc_isl": 0.5},
           "grid": {"p_import_max_mw": 4, "p_export_max_mw": 1}, "rated": {"pv_mw": 10, "wt_mw": 10, "load_imp_mw": 10, "load_non_mw": 10}, "gen": {"n_duty": 0},
           "blackstart": {"enabled": True}}
    (tmp_path / "case.json").write_text(json.dumps(raw), encoding="utf-8")
    isl = {"kind": "unplanned_islanding", "dur_h": 12}
    spec = {"case": "case.json", "templates": ["storage_first__load_following"],
            "events": {"mode": "sweep", "islanding": isl, "sweep": {"coarse_step_h": 24, "fine_step_h": 1,
                                                                    "refine_top": 2}}}
    res = run_batch(spec, tmp_path)
    ev = [c for c in res.combos if c["plan"] != "base"]
    assert ev and all(c["soc_margin"] == pytest.approx(c["soc_start"] - c["soc_req"]) for c in ev)
    assert all(c["soc_req"] is None for c in res.combos if c["plan"] == "base")
    d = res.distributions()["soc_margin"]
    assert d["n"] == len(ev) and d["min"] <= d["p10"] <= d["p50"] <= d["max"]
    brute = run_batch({**spec, "events": {**spec["events"], "sweep": {"coarse_step_h": 1, "refine_top": 0}}},
                      tmp_path)
    worst = max(x["eens_mwh"] for x in res.combos)
    assert worst == pytest.approx(max(x["eens_mwh"] for x in brute.combos), abs=1e-9)
    assert len(res.combos) < len(brute.combos) / 2   # 1 + 10 coarse + 2 x 46 fine = 103 vs 230
    del c


def test_case21b_envelope_two_templates(tmp_path):
    import json
    (tmp_path / "profiles.csv").write_text("pv_mw,wt_mw,load_imp_mw,load_non_mw\n" + "0,0,1.0,0\n" * 3,
                                           encoding="utf-8")
    raw = {"horizon": {"hours": 3}, "profiles": "profiles.csv",
           "bess": {"p_mw": 0.5, "e_mwh": 10, "soc0": 0.9, "soc_min": 0.1, "soc_max": 0.95},
           "grid": {"p_import_max_mw": 5}, "rated": {"pv_mw": 10, "wt_mw": 10, "load_imp_mw": 10, "load_non_mw": 10}, "gen": {"n_duty": 0}}
    (tmp_path / "case.json").write_text(json.dumps(raw), encoding="utf-8")
    res = run_batch({"case": "case.json", "templates": ["storage_first__load_following",
                                                        "grid_first__load_following"]}, tmp_path)
    env = res.envelope.rows()
    for r in env:   # storage_first: BESS 0.5 + grid 0.5; grid_first: grid 1.0
        assert (r["p_bess_min"], r["p_bess_max"]) == pytest.approx((0.0, 0.5))
        assert (r["p_grid_min"], r["p_grid_max"]) == pytest.approx((0.5, 1.0))
    assert res.sections["peak_load"]["score"] == pytest.approx(1.0)
    assert res.sections["max_import"]["score"] == pytest.approx(1.0)
    assert res.sections["max_import"]["combo"].startswith("case|grid_first")
    assert res.distributions()["eens_mwh"]["max"] == 0.0


def test_case21c_sections_n1_and_island():
    c = _case(hours=48)
    ev = event_plan(10.0, {"kind": "unplanned_islanding", "dur_h": 6},
                    {"kind": "gen_unit_failure", "units": 1, "offset_h": 1, "dur_h": 2})
    res = run(replace(c, events=ev), _prof(48), PRESETS["storage_first__load_following"])
    acc = tag_sections(res.rows, "x")
    assert acc["n1_gen_unit_failure"]["t_h"] >= 11.0 - 1e-9 and acc["n1_gen_unit_failure"]["t_h"] < 13.0
    assert acc["island_max_bess"]["mode"] in ("I", "B")
    assert acc["soc_min"]["soc_total_end"] == pytest.approx(min(r["soc_total_end"] for r in res.rows))


def test_case21d_deterministic_start_at_lowest_soc():
    c = _case(hours=96)
    base = run(c, _prof(96), PRESETS["storage_first__load_following"])
    ev = generate_deterministic(base.rows, {"kind": "unplanned_islanding", "dur_h": 8}, soc0=c.bess.soc0)
    starts = {round(r["t_h"] + r["dt_h"], 9): r["soc_total_end"] for r in base.rows}
    admissible = {t: s for t, s in starts.items() if abs(t - round(t)) < 1e-9 and t <= 88}
    assert ev[0]["t_h"] in [t for t, s in admissible.items() if s == pytest.approx(min(admissible.values()))]


def test_case21e_combination_cap():
    n = count_combinations(6, 6, {"mode": "sweep", "islanding": {"kind": "unplanned_islanding", "dur_h": 8},
                                  "sweep": {"coarse_step_h": 24, "fine_step_h": 1, "refine_top": 3}}, 8760)
    # per pair: base 1 + coarse starts 0, 24, ..., 8736 (365) + 3 x (2 x 24 - 2) refinements
    assert n == 36 * (1 + 365 + 3 * 46)
    with pytest.raises(BatchError):
        from fsm_mg import batch as bt
        bt.enumerate_combinations({"case": "../day2/case.json", "max_combinations": 1,
                                   "events": {"mode": "sweep", "islanding": {"kind": "unplanned_islanding",
                                                                             "dur_h": 4}}},
                                  bt.Path(__file__).resolve().parents[1] / "examples" / "m5_batch")
