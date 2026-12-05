"""Case 33: batch export of balance-output.v1 packages (M7b, docs/step1-design.md §9.3).

Synthetic weather (examples/m5_batch/make_weather.py, 2 years), base case examples/m5_batch/base_case.json;
scenarios TMY (year, typical) and TMY+low_re3d (window over TMY); template grid_first__load_following
(its BESS idles in G, so islanding windows re-join the base late: a hard case for the recovery end);
8 h unplanned islanding + 1 duty gen unit failing 2 h later for 4 h, swept every 30 days (no refinement);
package.export_top = 2.
"""
import csv
import importlib.util
import json
import shutil
from dataclasses import replace
from pathlib import Path

import pytest

from fsm_mg.batch import package_plan, enumerate_combinations, run_batch, write_batch
from fsm_mg.checks import read_csv
from fsm_mg.config import load_case
from fsm_mg.engine import run
from fsm_mg.feasibility import check_run
from fsm_mg.package import build, recovery_ends, rows_equal, set_recovery

ROOT = Path(__file__).resolve().parents[1]
TPL = "grid_first__load_following"
SPEC = {
    "case": "base_case.json", "weather": "weather.csv", "scenarios": ["TMY"],
    "stress": [{"kind": "low_re", "days": 3, "into": "TMY"}],
    "templates": [TPL],
    "events": {"mode": "sweep",
               "islanding": {"kind": "unplanned_islanding", "dur_h": 8},
               "device": {"kind": "gen_unit_failure", "units": 1, "offset_h": 2, "dur_h": 4},
               "sweep": {"coarse_step_h": 720, "refine_top": 0}},
    "package": {"export_top": 2, "probability": {"TMY+low_re3d": 0.05}},
}


@pytest.fixture(scope="module")
def batch(tmp_path_factory):
    d = tmp_path_factory.mktemp("m7b")
    spec_mod = importlib.util.spec_from_file_location("mw", ROOT / "examples" / "m5_batch" / "make_weather.py")
    mw = importlib.util.module_from_spec(spec_mod)
    spec_mod.loader.exec_module(mw)
    with open(d / "weather.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["year", "pv_mw", "wt_mw", "load_imp_mw", "load_non_mw"])
        w.writerows(mw.make(2))
    shutil.copy(ROOT / "examples" / "m5_batch" / "base_case.json", d / "base_case.json")
    (d / "batch.json").write_text(json.dumps(SPEC), encoding="utf-8")
    res = run_batch(SPEC, d, 1, d / "out" / "package")
    write_batch(res, d / "out")
    return d, res


def _ids(res):
    return sorted(c["package_id"] for c in res.combos if c.get("package_id"))


def test_33a_export_range_and_all_checks_pass(batch):
    d, res = batch
    pk = res.timing["package"]
    assert pk["all_passed"], pk["failed"]
    # per (scenario, template): 1 base + export_top sweep plans
    assert pk["packages"] == 2 * (1 + 2) == len(_ids(res))
    assert pk["bytes"] > 0 and pk["export_cpu_s"] > 0
    with open(d / "out" / "combos.csv", newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    assert sorted(r["package_id"] for r in rows if r["package_id"]) == _ids(res)
    for sid in _ids(res):
        assert json.loads((d / "out" / "package" / sid / "checks.json").read_text(encoding="utf-8"))["passed"]


def test_33b_top_k_are_the_worst_sweep_plans(batch):
    _, res = batch
    for scen in ("TMY", "TMY+low_re3d"):
        sw = [c for c in res.combos if c["scenario"] == scen and c["plan"].startswith("sweep:")]
        t = lambda c: float(c["plan"].split("@")[1].split("h")[0])   # noqa: E731
        worst = sorted(sw, key=lambda c: (-c["eens_mwh"], -c["shed_non_mwh"], c["min_soc"], t(c)))[:2]
        assert {c.get("package_id") for c in worst} == {f"{scen}__{TPL}__sweep_t{t(c):g}" for c in worst}
        assert all(not c.get("package_id") for c in sw if c not in worst)


def test_33c_classes_windows_and_probability(batch):
    d, res = batch
    p = d / "out" / "package"
    m = lambda sid: json.loads((p / sid / "manifest.json").read_text(encoding="utf-8"))   # noqa: E731
    base = m(f"TMY__{TPL}__base")
    assert (base["scenario_class"], base["pool"], base["probability"], base["windows"]) == ("year", "typical", 1.0, [])
    st = m(f"TMY+low_re3d__{TPL}__base")
    meta = res.scenarios_meta["TMY+low_re3d"]
    assert (st["scenario_class"], st["pool"], st["probability"]) == ("window", "stress", 0.05)
    assert st["base_scenario_id"] == f"TMY__{TPL}__base"
    w = st["windows"][0]
    assert (w["window_id"], w["start_min"], w["end_min"]) == ("W1", meta["start_h"] * 60,
                                                              (meta["start_h"] + meta["length_h"]) * 60)
    # every plan package is a window package over the TMY year base; windows sorted, not overlapping
    for sid in _ids(res):
        if "__sweep_t" in sid:
            x = m(sid)
            assert x["scenario_class"] == "window" and x["base_scenario_id"] == f"TMY__{TPL}__base"
            ws = x["windows"]
            assert all(a["recovery_end_min"] <= b["start_min"] + 1e-6 for a, b in zip(ws, ws[1:]))
    # elements.json: one registry for the whole batch
    reg = {(p / sid / "elements.json").read_text(encoding="utf-8") for sid in _ids(res)}
    assert len(reg) == 1


def test_33d_spliced_export_equals_full_run(batch):
    """The exported plan packages are built from spliced rows (base before t0 / after re-convergence +
    window run). A full-year run with the same events must give the same package row by row."""
    d, res = batch
    e = enumerate_combinations(SPEC, d)
    plan = package_plan(SPEC, d, e, d / "unused")
    case = load_case(d / "base_case.json")
    tpl_case = lambda ev: replace(case, events=ev, template=TPL)   # noqa: E731
    year_base = None
    checked = 0
    for sid in _ids(res):
        if "__sweep_t" not in sid or not sid.startswith("TMY__"):
            continue
        man = json.loads((d / "out" / "package" / sid / "manifest.json").read_text(encoding="utf-8"))
        t0 = float(sid.rsplit("_t", 1)[1])
        events = [{"kind": "unplanned_islanding", "t_h": t0, "dur_h": 8},
                  {"kind": "gen_unit_failure", "units": 1, "t_h": t0 + 2, "dur_h": 4}]
        prof = plan["profiles"]["TMY"]
        if year_base is None:
            c0 = tpl_case([])
            year_base = build(c0, run(c0, prof), scenario_id="b", elements_=plan["elements"])
        c = tpl_case(events)
        full = run(c, prof)
        pkg = build(c, full, scenario_id=sid, elements_=plan["elements"], scenario_class="window",
                    windows=[{k: v for k, v in w.items() if k != "recovery_end_min"} for w in man["windows"]],
                    feasibility_violations=len(check_run(c, full.rows).violations))
        set_recovery(pkg, year_base)
        exported = read_csv(d / "out" / "package" / sid / "timeseries.csv")
        assert len(exported) == len(pkg.timeseries)
        for a, b in zip(pkg.timeseries, exported):
            assert rows_equal({k: (v if v != "" else None) for k, v in a.items()},
                              {k: (v if v != "" else None) for k, v in b.items()}, 1e-9), (sid, a["t_start_min"])
        assert pkg.manifest["windows"] == man["windows"]
        assert man["ext"]["feasibility_violations"] == pkg.manifest["ext"]["feasibility_violations"] == 0
        checked += 1
    assert checked == 2


def test_33e_recovery_ends_bounded_by_next_window():
    """Two windows; the first never re-joins the base before the second starts -> its recovery end is
    the second start (windows touch, they do not overlap); the second re-joins at 7 h."""
    def r(t, v):
        return {"interval_id": 0, "t_start_min": t * 60.0, "t_end_min": (t + 1) * 60.0, "x": v, "window_id": ""}
    base = [r(t, 0.0) for t in range(10)]
    rows = [r(t, 0.0 if t in (0, 1, 7, 8, 9) else 1.0) for t in range(10)]
    wins = [{"start_min": 120.0, "end_min": 180.0}, {"start_min": 300.0, "end_min": 360.0}]
    assert recovery_ends(rows, base, wins, 600.0) == [300.0, 420.0]
    rows[9]["x"] = 2.0          # never re-joins -> horizon end
    assert recovery_ends(rows, base, wins, 600.0) == [300.0, 600.0]
