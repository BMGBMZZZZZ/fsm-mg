"""Case 37: 8760 h active-power table of key scenarios (v0.20, docs/step1-design.md §9.5).

Synthetic weather (examples/m5_batch/make_weather.py, 3 years), base case examples/m5_batch/base_case.json;
scenarios TMY, P90_re, P10_re and TMY+low_re3d; template reserve_first__load_following;
8 h unplanned islanding + 1 duty gen unit failing 2 h later for 4 h, swept every 30 days.
"""
import csv
import importlib.util
import json
import shutil
from dataclasses import replace
from pathlib import Path

import pytest

from fsm_mg.batch import BatchError, enumerate_combinations, run_batch, write_batch
from fsm_mg.engine import run
from fsm_mg.events import event_plan
from fsm_mg.pcurves import ELEMENTS, hourly
from fsm_mg.templates import resolve_template

ROOT = Path(__file__).resolve().parents[1]
TPL = "reserve_first__load_following"
EV = {"mode": "sweep",
      "islanding": {"kind": "unplanned_islanding", "dur_h": 8},
      "device": {"kind": "gen_unit_failure", "units": 1, "offset_h": 2, "dur_h": 4},
      "sweep": {"coarse_step_h": 720, "refine_top": 0}}
SPEC = {"case": "base_case.json", "weather": "weather.csv", "scenarios": ["TMY", "P90_re", "P10_re"],
        "stress": [{"kind": "low_re", "days": 3, "into": "TMY"}],
        "templates": [TPL, "grid_first__load_following"], "events": EV, "p_curves": {}}
GROUPS = ["TMY", "P90_re", "P10_re", "TMY+low_re3d", "WORST_EVENT"]


@pytest.fixture(scope="module")
def d(tmp_path_factory):
    d = tmp_path_factory.mktemp("p_curves")
    spec_mod = importlib.util.spec_from_file_location("mw", ROOT / "examples" / "m5_batch" / "make_weather.py")
    mw = importlib.util.module_from_spec(spec_mod)
    spec_mod.loader.exec_module(mw)
    with open(d / "weather.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["year", "pv_mw", "wt_mw", "load_imp_mw", "load_non_mw"])
        w.writerows(mw.make(3))
    shutil.copy(ROOT / "examples" / "m5_batch" / "base_case.json", d / "base_case.json")
    return d


@pytest.fixture(scope="module")
def batch(d):
    res = run_batch(SPEC, d, 2)
    write_batch(res, d / "out")
    with open(d / "out" / "p_curves.csv", newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    summary = json.loads((d / "out" / "batch_summary.json").read_text(encoding="utf-8"))
    return res, rows, summary


def _col(rows, group, el):
    return [float(r[f"{group}__{el}"]) for r in rows]


def test_37a_shape_8760_rows_one_group_per_scenario_plus_worst(batch):
    _, rows, summary = batch
    assert len(rows) == 8760 and [int(r["hour"]) for r in rows[:3]] == [0, 1, 2]
    assert list(rows[0]) == ["hour"] + [f"{g}__{e}" for g in GROUPS for e in ELEMENTS]
    pc = summary["p_curves"]
    assert pc["rows"] == 8760 and pc["columns"] == 1 + 5 * 7 and pc["template"] == TPL
    assert [g["name"] for g in pc["groups"]] == GROUPS


def test_37b_power_balance_and_signs_every_hour(batch):
    _, rows, summary = batch
    assert summary["p_curves"]["max_abs_row_sum_mw"] < 1e-6
    for g in GROUPS:
        # the CSV is rounded to 1e-6 MW per cell: 7 cells -> at most 7 x 5e-7
        for r in rows:
            assert abs(sum(float(r[f"{g}__{e}"]) for e in ELEMENTS)) < 4e-6
        for el in ("P_PV", "P_WT", "P_DG"):
            assert min(_col(rows, g, el)) >= 0
        for el in ("P_LOAD_IMP", "P_LOAD_NON"):
            assert max(_col(rows, g, el)) <= 0


def test_37c_base_group_equals_hourly_average_of_a_direct_run(d, batch):
    _, rows, _ = batch
    e = enumerate_combinations(SPEC, d)
    case = replace(e["case"], events=[])
    for s in ("P90_re", "TMY+low_re3d"):
        res = run(case, e["scenarios"][s]["profile"], resolve_template(TPL))
        ref = hourly(res.rows, 8760)
        for k, el in enumerate(ELEMENTS):
            col = _col(rows, s, el)
            assert max(abs(a - b[k]) for a, b in zip(col, ref)) < 1e-6
        # energy is conserved by the hourly averaging (independent of the binning)
        e_grid = sum(r["p_grid"] * r["dt_h"] for r in res.rows)
        assert sum(_col(rows, s, "P_GRID")) == pytest.approx(e_grid, abs=1e-3)


def test_37d_worst_event_is_the_max_eens_plan_and_equals_a_full_rerun(d, batch):
    res, rows, summary = batch
    ev = [c for c in res.combos if c["template"] == TPL and c["plan"] != "base"]
    t = lambda c: float(c["plan"].split("@")[1].split("h")[0])   # noqa: E731
    worst = min(ev, key=lambda c: (-c["eens_mwh"], -c["shed_non_mwh"], c["min_soc"], t(c)))
    g = summary["p_curves"]["groups"][-1]
    assert (g["scenario"], g["plan"]) == (worst["scenario"], worst["plan"])
    e = enumerate_combinations(SPEC, d)
    case = replace(e["case"], events=event_plan(t(worst), EV["islanding"], EV["device"]))
    full = run(case, e["scenarios"][worst["scenario"]]["profile"], resolve_template(TPL))
    ref = hourly(full.rows, 8760)
    for k, el in enumerate(ELEMENTS):
        col = _col(rows, "WORST_EVENT", el)
        assert max(abs(a - b[k]) for a, b in zip(col, ref)) < 1e-6
    # the event shows: some hour in the window is off-grid
    assert any(abs(x) < 1e-9 for x in _col(rows, "WORST_EVENT", "P_GRID")[int(t(worst)):int(t(worst)) + 8])


def test_37e_without_the_block_nothing_changes(d, batch):
    res, _, _ = batch
    spec = {k: v for k, v in SPEC.items() if k != "p_curves"}
    plain = run_batch(spec, d, 1)
    write_batch(plain, d / "plain")
    assert not (d / "plain" / "p_curves.csv").exists()
    assert "p_curves" not in json.loads((d / "plain" / "batch_summary.json").read_text(encoding="utf-8"))
    for name in ("combos.csv", "envelope.csv", "sections.json"):
        assert (d / "plain" / name).read_bytes() == (d / "out" / name).read_bytes(), name


def test_37f_template_must_be_in_the_batch(d):
    with pytest.raises(BatchError, match="p_curves.template"):
        run_batch({**SPEC, "templates": ["grid_first__load_following"]}, d)
    no_ev = run_batch({**SPEC, "templates": [TPL], "events": {"mode": "none"}, "p_curves": {"worst_event": True}}, d)
    assert [g["name"] for g in no_ev.p_curves["groups"]] == GROUPS[:-1]
