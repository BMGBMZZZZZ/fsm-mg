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
from fsm_mg.pcurves import ELEMENTS, STATE_COLS, hourly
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
GROUPS = ["TMY", "P90_re", "P10_re", "TMY+low_re3d", "WORST_EVENT", "MAX_IMPORT_EVENT"]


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
    # v0.22: each group's 7 P columns are followed by its 7 state columns (case 43)
    assert list(rows[0]) == ["hour"] + [f"{g}__{e}" for g in GROUPS for e in ELEMENTS + STATE_COLS]
    pc = summary["p_curves"]
    assert pc["rows"] == 8760 and pc["columns"] == 1 + 6 * 14 and pc["template"] == TPL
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
    g = next(x for x in summary["p_curves"]["groups"] if x["name"] == "WORST_EVENT")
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
    assert [g["name"] for g in no_ev.p_curves["groups"]] == GROUPS[:4]
    only = run_batch({**SPEC, "templates": [TPL], "p_curves": {"worst_event": False}}, d)
    assert [g["name"] for g in only.p_curves["groups"]] == GROUPS[:4] + ["MAX_IMPORT_EVENT"]


def test_37g_max_import_event_has_the_highest_hourly_import_peak(d, batch):
    """Brute force: every event plan of the template re-run over the whole year; its hourly P_GRID peak."""
    res, rows, summary = batch
    e = enumerate_combinations(SPEC, d)
    t = lambda c: float(c["plan"].split("@")[1].split("h")[0])   # noqa: E731
    peaks = {}
    for c in res.combos:
        if c["template"] != TPL or c["plan"] == "base":
            continue
        case = replace(e["case"], events=event_plan(t(c), EV["islanding"], EV["device"]))
        full = run(case, e["scenarios"][c["scenario"]]["profile"], resolve_template(TPL))
        peaks[(c["scenario"], c["plan"])] = (max(h[ELEMENTS.index("P_GRID")] for h in hourly(full.rows, 8760)), c)
    g = summary["p_curves"]["groups"][-1]
    assert g["name"] == "MAX_IMPORT_EVENT"
    top = max(p for p, _ in peaks.values())
    pk, c = peaks[(g["scenario"], g["plan"])]
    assert g["p_grid_peak_mw"] == pytest.approx(top, abs=1e-9) and pk == pytest.approx(top, abs=1e-9)
    # ties on the peak go to the larger import energy
    tied = [c2 for p, c2 in peaks.values() if abs(p - top) < 1e-9]
    assert c["grid_import_mwh"] == pytest.approx(max(x["grid_import_mwh"] for x in tied))
    assert max(_col(rows, "MAX_IMPORT_EVENT", "P_GRID")) == pytest.approx(top, abs=1e-6)


def _years(energies):
    return {2000 + i: [{"pv_mw": e / 8760, "wt_mw": 0.0, "load_imp_mw": 1.0, "load_non_mw": 0.0}] * 8760
            for i, e in enumerate(energies)}


def test_37h_pxx_outward_pick_and_warnings():
    from fsm_mg.scenarios import build_scenarios, select_pxx
    # the 6 synthetic years of examples/m5_batch (RE energy, MWh): P10 value 8534.5 sits halfway between 7882 and 9187
    data = _years([7591, 7109, 9187, 7882, 6976, 7518])
    assert select_pxx(data, "re", 10, pick="nearest") == 2003       # nearest: 7882 (652.5 vs 652.5 -> lower)
    assert select_pxx(data, "re", 10) == 2002                       # outward (default): the closest year >= 8534.5
    assert select_pxx(data, "re", 90, pick="nearest") == select_pxx(data, "re", 90) == 2004   # 6976 <= 7042.5
    assert select_pxx(data, "re", 50, pick="nearest") == select_pxx(data, "re", 50)
    # the default (nearest) keeps the v0.19 choice on the real example weather, exact ties included
    spec_mod = importlib.util.spec_from_file_location("mw6", ROOT / "examples" / "m5_batch" / "make_weather.py")
    mw = importlib.util.module_from_spec(spec_mod)
    spec_mod.loader.exec_module(mw)
    real: dict = {}
    for r in mw.make(6):
        real.setdefault(int(r[0]), []).append(dict(zip(("pv_mw", "wt_mw", "load_imp_mw", "load_non_mw"),
                                                       map(float, r[1:]))))
    got = {(k, p): select_pxx(real, k, p, pick="nearest") for k in ("re", "pv_mw", "wt_mw") for p in (10, 90)}
    assert got == {("re", 10): 2004, ("re", 90): 2005, ("pv_mw", 10): 2002, ("pv_mw", 90): 2004,
                   ("wt_mw", 10): 2004, ("wt_mw", 90): 2002}
    out = {(k, p): select_pxx(real, k, p) for k in ("re", "pv_mw", "wt_mw") for p in (10, 90)}
    assert out == {**got, ("re", 10): 2003, ("pv_mw", 10): 2003, ("wt_mw", 10): 2003}
    with pytest.raises(ValueError, match="pxx_pick"):
        select_pxx(data, "re", 10, pick="up")
    sc = build_scenarios(data, ["P10_re", "P90_re"])
    m = sc["P10_re"]["meta"]
    assert (m["year"], m["pick"], m["n_years"]) == (2002, "outward", 6) and m["energy_mwh"] >= m["target_mwh"]
    assert any("only 6 weather years" in w for w in m["warnings"])
    # 12 years, no TMY: no warning
    many = build_scenarios(_years([7000 + 100 * i for i in range(12)]), ["P10_re"])
    assert "warnings" not in many["P10_re"]["meta"]


def test_37i_contract_2_default_and_version_1_files(d):
    """Contract 2 (v0.20): pxx_pick defaults to outward; a batch file declaring schema_version = 1 without
    pxx_pick keeps nearest; schema migrate writes it explicitly."""
    from fsm_mg.batch import pxx_pick
    from fsm_mg.schema import CONTRACT_VERSION, errors, migrate
    assert CONTRACT_VERSION == 2
    assert pxx_pick({}) == "outward" and pxx_pick({"schema_version": 2}) == "outward"
    assert pxx_pick({"schema_version": 1}) == "nearest"
    assert pxx_pick({"schema_version": 1, "pxx_pick": "outward"}) == "outward"
    v1 = {"case": "base_case.json", "weather": "weather.csv", "scenarios": ["P10_re"], "schema_version": 1}
    assert errors(v1, "batch") == []
    new, notes = migrate(v1, "batch")
    assert new["pxx_pick"] == "nearest" and new["schema_version"] == 2 and len(notes) == 2 and errors(new, "batch") == []
    assert "pxx_pick" not in v1                                            # input not modified
    kept, _ = migrate({**v1, "pxx_pick": "outward"}, "batch")
    assert kept["pxx_pick"] == "outward"
    e_v1 = enumerate_combinations({**v1, "templates": [TPL]}, d)["scenarios"]["P10_re"]["meta"]
    e_v2 = enumerate_combinations({**v1, "templates": [TPL], "schema_version": 2}, d)["scenarios"]["P10_re"]["meta"]
    assert (e_v1["pick"], e_v2["pick"]) == ("nearest", "outward")
    assert e_v2["energy_mwh"] >= e_v2["target_mwh"]
