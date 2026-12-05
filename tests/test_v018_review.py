"""v0.18 review fixes: one regression test per defect (docs/step1-design.md version table, v0.18)."""
import copy
import csv
import json
import math
from pathlib import Path

import pytest

from fsm_mg import cli
from fsm_mg.batch import BatchError, count_combinations, run_batch
from fsm_mg.checks import check_dir
from fsm_mg.config import ConfigError, case_from_dict
from fsm_mg.engine import run
from fsm_mg.events import generate_deterministic
from fsm_mg.io import read_profiles
from fsm_mg.package import PackageError, build, elements, run_spec
from fsm_mg.scenarios import ScenarioError, build_scenarios
from fsm_mg.schema import errors

ROOT = Path(__file__).resolve().parents[1]
DAY2 = ROOT / "examples" / "day2"
M7 = ROOT / "examples" / "m7_package"
RAW = json.loads((DAY2 / "case.json").read_text(encoding="utf-8-sig"))
PROF = read_profiles(DAY2 / "profiles.csv")


def _case(**over):
    r = copy.deepcopy(RAW)
    for k, v in over.items():
        if isinstance(v, dict) and isinstance(r.get(k), dict):
            r[k] = {**r[k], **v}
        else:
            r[k] = v
    return case_from_dict(r, base_dir=DAY2)


def _rules(res):
    return [(round(h["t_h"], 4), h["rule"]) for h in res.transitions]


# ------------------------------------------------------------------ A1: islanding at SOC = SOC_bs -> M11, not M05
def test_a1_islanding_at_reserve_is_controlled_shutdown():
    common = dict(gen={"n_duty": 0, "n_standby": 0}, template="storage_first__load_following",
                  blackstart={"enabled": True, "duration_h": 1.0, "k16_mode": "lookahead"},
                  events=[{"kind": "unplanned_islanding", "t_h": 0.0, "dur_h": 6.0}])
    at = run(_case(bess={"soc0": 0.15, "soc_bs": 0.15}, **common), PROF)
    above = run(_case(bess={"soc0": 0.16, "soc_bs": 0.15}, **common), PROF)
    # before v0.18 soc0 = SOC_bs gave M01 -> M05 -> M07 (no K16 look-ahead) -> M09
    assert _rules(at)[:2] == [(0.0, "M01"), (0.0, "M11")]
    assert "M05" not in [h["rule"] for h in at.transitions] and "M09" not in [h["rule"] for h in at.transitions]
    assert any("K16_LOOKAHEAD" in c for s in at.snapshots for c in s["codes"])
    # same path as just above the reserve (continuity in SOC)
    assert [r for _, r in _rules(at)] == [r for _, r in _rules(above)]


def test_a1_gen_can_take_over_at_islanding():
    # an instant-start unit big enough: the island is held by the gen, no M11
    c = _case(bess={"soc0": 0.15, "soc_bs": 0.15}, template="storage_first__load_following",
              gen={"p_unit_mw": 3.0, "n_duty": 1, "n_standby": 0, "t_start_h": 0.0, "start_soc": 0.3, "stop_soc": 0.5},
              blackstart={"enabled": True},
              events=[{"kind": "unplanned_islanding", "t_h": 0.0, "dur_h": 6.0}])
    res = run(c, PROF)
    assert "M11" not in [h["rule"] for h in res.transitions]
    assert "GEN_TAKEOVER_SOC_BS" in res.snapshots[0]["codes"]


# ------------------------------------------------------------------ A2: one time tolerance for cuts and guards
@pytest.mark.parametrize("t_dev", [22.0833333, 22.08333336])   # 3e-8 h before / after t_end + T_enter
def test_a2_deadline_next_to_an_event_instant(t_dev):
    base = [{"kind": "unplanned_islanding", "t_h": 18.0, "dur_h": 4.0}]
    ref = run(_case(events=base), PROF)
    res = run(_case(events=base + [{"kind": "re_drop", "t_h": t_dev, "dur_h": 1.0, "k": 0.5}]), PROF)
    t_ref = next(h["t_h"] for h in ref.transitions if h["rule"] == "M04")
    t_got = next(h["t_h"] for h in res.transitions if h["rule"] == "M04")
    assert abs(t_got - t_ref) < 1e-6           # was 23.0 h (next step boundary)
    # the device event counts as started at the merged cut
    row = next(r for r in res.rows if abs(r["t_h"] - t_ref) < 1e-6)
    assert "re_drop" in row["events"]


# ------------------------------------------------------------------ A3 / A4 / A5: batch event generation
def test_a3_fine_sweep_stays_inside_t_from_t_to():
    spec = {"case": "case.json", "templates": ["storage_first__load_following"],
            "events": {"mode": "sweep", "islanding": {"kind": "unplanned_islanding", "dur_h": 4},
                       "sweep": {"coarse_step_h": 6, "fine_step_h": 1, "refine_top": 3, "t_from": 12, "t_to": 24}}}
    res = run_batch(spec, DAY2)
    starts = [float(c["plan"].split("@")[1].split("h")[0]) for c in res.combos if c["plan"] != "base"]
    assert starts and min(starts) >= 12 and max(starts) <= 24
    assert len(res.combos) <= res.timing["upper_bound"]


def test_a4_cap_uses_case_step_as_default_fine_step():
    ev = {"mode": "sweep", "islanding": {"kind": "unplanned_islanding", "dur_h": 8},
          "sweep": {"coarse_step_h": 24, "refine_top": 3}}
    n = count_combinations(1, 1, ev, 8760, step_h=0.25)
    # base 1 + 365 coarse + 3 x (2 x 24 / 0.25 - 2) fine points (was 3 x 46 with fine = 1 h)
    assert n == 1 + 365 + 3 * (192 - 2)
    # non-integer coarse / fine: still an upper bound (tc not on the fine grid)
    ev["sweep"].update(coarse_step_h=10, fine_step_h=4)
    assert count_combinations(1, 1, ev, 8760) >= 1 + 876 + 3 * 4


def test_a5_deterministic_planned_islanding_keeps_default_prep():
    # lowest SOC at the end of hour 1 (start t = 2 h): admissible only with prep_h = 0
    socs = [0.5, 0.2] + [0.6] * 22
    rows = [{"t_h": float(k), "dt_h": 1.0, "soc_total_end": x, "p_load_imp": 1.0, "p_load_non": 0.0,
             "p_pv": 0.0, "p_wt": 0.0} for k, x in enumerate(socs)]
    ev = generate_deterministic(rows, {"kind": "planned_islanding", "dur_h": 4, "grid_available_during": True},
                                soc0=0.6)
    assert ev[0]["t_h"] >= 4.0                  # was 2.0: the 4 h default prep window cut to 2 h


def test_duplicate_template_ids_rejected():
    tpl = {"chain": {"G": {"deficit": ["grid.import"], "surplus": ["grid.export"]}}}
    with pytest.raises(BatchError, match="unique"):
        run_batch({"case": "case.json", "templates": [tpl, dict(tpl)]}, DAY2)


# ------------------------------------------------------------------ B1: NaN
def test_b1_nan_profile_rejected(tmp_path):
    p = tmp_path / "p.csv"
    p.write_text("pv_mw,wt_mw,load_imp_mw,load_non_mw\n0,nan,1,0\n", encoding="utf-8")
    with pytest.raises(ValueError, match="non-finite"):
        read_profiles(p)


@pytest.fixture(scope="module")
def m7(tmp_path_factory):
    out = tmp_path_factory.mktemp("m7")
    rep = run_spec(M7 / "package.json", out)
    assert all(r["passed"] for r in rep)
    return out / rep[0]["scenario_id"]


def _edit_ts(d, fn):
    with open(d / "timeseries.csv", newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    fn(rows)
    with open(d / "timeseries.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)


@pytest.mark.parametrize("col,item", [("residual_MW", "C01"), ("P__GRID__MW", "C01"), ("Pdem__LOAD_IMP__MW", "C05"),
                                      ("duration_h", "C02")])
def test_b1_nan_in_package_fails(m7, tmp_path, col, item):
    import shutil
    d = tmp_path / "pkg"
    shutil.copytree(m7, d)

    def f(rows):
        rows[3][col] = "nan"
    _edit_ts(d, f)
    chk = check_dir(d)
    assert not chk["passed"]
    assert not next(i for i in chk["items"] if i["id"] == item)["passed"]


# ------------------------------------------------------------------ B2: event instants in the package
def _pkg(events, hours=48):
    c = _case(events=events, horizon={"step_h": 1.0, "hours": hours})
    res = run(c, PROF)
    return build(c, res, scenario_id="t", elements_=elements(c, [PROF]))


def test_b2_event_after_horizon_rejected():
    with pytest.raises(PackageError, match="after the horizon"):
        _pkg([{"kind": "bess_derate", "t_h": 300.0, "dur_h": 2.0, "fraction": 0.5}])


def test_b2_event_next_to_a_cut_maps_to_that_interval():
    pkg = _pkg([{"kind": "bess_derate", "t_h": 10.00000005, "dur_h": 2.0, "fraction": 0.5}])
    ev = next(e for e in pkg.events if e["type"] == "ESS_DERATE")
    post = next(s for s in pkg.snapshots if s["event_id"] == ev["event_id"] and s["kind"] == "POST")
    assert abs(post["t_start_min"] - 600.0) < 1e-3          # was copied from the last interval of the run
    assert ev["state_after"] == "G_ESS_DR" and ev["state_before"] == "G"
    ts10 = next(r for r in pkg.timeseries if abs(r["t_start_min"] - 600.0) < 1e-3)
    assert ts10["state"] == "G_ESS_DR"


def test_b2_curtail_split_validated_up_front():
    c = _case(events=[])
    with pytest.raises(PackageError, match="curtail_split"):
        build(c, run(c, PROF), scenario_id="t", elements_=elements(c, [PROF]), curtail_split="wind_first")


def test_window_boundary_must_be_an_interval_start():
    c = _case(events=[])
    res = run(c, PROF)
    with pytest.raises(PackageError, match="interval boundary"):
        build(c, res, scenario_id="w", elements_=elements(c, [PROF]), scenario_class="window",
              windows=[{"window_id": "W1", "label": "x", "start_min": 84.5 * 60, "end_min": 30 * 60}])


# ------------------------------------------------------------------ B3: exit codes
def test_b3_run_package_exit_code(monkeypatch, tmp_path):
    import fsm_mg.package as package
    monkeypatch.setattr(package, "run_case", lambda *a, **k: {"package": "x", "passed": False, "failed": ["C02"]})
    assert cli.main(["run", str(DAY2 / "case.json"), "--out", str(tmp_path / "o"), "--package"]) == 1


def test_b3_batch_exit_code(monkeypatch, tmp_path):
    import fsm_mg.batch as batch
    monkeypatch.setattr(batch, "_check_one", lambda d: {"dir": d, "passed": False, "failed": ["C01"]})
    spec = tmp_path / "b.json"
    spec.write_text(json.dumps({"case": str(DAY2 / "case.json"), "templates": ["storage_first__load_following"],
                                "package": {"export_top": 0}}), encoding="utf-8")
    assert cli.main(["batch", str(spec), "--out", str(tmp_path / "o")]) == 1


# ------------------------------------------------------------------ B4: profiles shorter than the horizon
def test_b4_short_profiles_rejected():
    with pytest.raises(ConfigError, match="horizon needs 8760"):
        run(_case(horizon={"step_h": 1.0, "hours": 8760}), PROF)


# ------------------------------------------------------------------ schema: booleans are not numbers
def test_schema_enum_bool_is_not_number():
    raw = copy.deepcopy(RAW)
    raw["horizon"]["step_h"] = True
    assert errors(raw, "case")
    raw["horizon"]["step_h"] = 1.0
    assert not errors(raw, "case")


# ------------------------------------------------------------------ scenarios
def _weather(rows_per_year):
    r = {"pv_mw": 1.0, "wt_mw": 1.0, "load_imp_mw": 1.0, "load_non_mw": 0.0}
    return {2001: [dict(r) for _ in range(rows_per_year)], 2002: [dict(r) for _ in range(rows_per_year)]}


def test_weather_resolution_must_match_step():
    with pytest.raises(ScenarioError, match="rows per year"):
        build_scenarios(_weather(35040), ["TMY"], step_h=1.0)
    build_scenarios(_weather(8760), ["Y2001"], step_h=1.0)


def test_tmy_weights_and_short_stress_rejected():
    with pytest.raises(ScenarioError, match="tmy_weights"):
        build_scenarios(_weather(8760), ["TMY"], tmy_weights={"pv_mw": 0, "wt_mw": 0})
    with pytest.raises(ScenarioError, match="shorter than one step"):
        build_scenarios(_weather(8760), ["Y2001"], stress=[{"kind": "low_re", "days": 0.01, "into": "Y2001"}])


# ------------------------------------------------------------------ templates
def test_cycle_charging_needs_bess_charge_in_island_surplus():
    tpl = {"id": "cc_no_charge", "gen_policy_I": "cycle_charging",
           "chain": {"G": {"deficit": ["grid.import"], "surplus": ["grid.export"]},
                     "I": {"deficit": ["bess.discharge", "gen"], "surplus": []}}}
    with pytest.raises(ConfigError, match="cycle_charging"):
        run(_case(template=tpl), PROF)


def test_charge_from_grid_never_above_charge_ceiling():
    tpl = {"id": "low_ceiling", "chain": {"G": {"deficit": ["grid.import", "bess.charge_from_grid"],
                                                 "surplus": ["bess.charge", "bess.charge_from_grid"]},
                                           "I": {"deficit": ["bess.discharge", "gen"], "surplus": ["bess.charge"]}},
           "gate": {"bess.charge@G": {"soc_max": 0.3}}}
    res = run(_case(template=tpl, events=[], bess={"soc0": 0.2}), PROF)
    assert max(r["soc_end"] for r in res.rows) <= 0.3 + 1e-9


# ------------------------------------------------------------------ X5
def test_x5_export_over_pcc_limit(m7, tmp_path):
    import shutil
    d = tmp_path / "pkg"
    shutil.copytree(m7, d)
    els = json.loads((d / "elements.json").read_text(encoding="utf-8"))
    g = next(e for e in els if e["type_id"] == "GRID")
    assert g["pcc_import_limit_MW"] > g["pcc_export_limit_MW"]
    over = -(g["pcc_export_limit_MW"] + 0.5 * (g["pcc_import_limit_MW"] - g["pcc_export_limit_MW"]))

    def f(rows):
        r = rows[0]          # keep the balance: move the excess into the ESS column
        r["P__ESS__MW"] = repr(float(r["P__ESS__MW"]) + float(r["P__GRID__MW"]) - over)
        r["P__GRID__MW"] = repr(over)
    _edit_ts(d, f)
    chk = check_dir(d)
    x5 = next(x for x in chk["extras"] if x["id"] == "X5")
    assert x5["passed"] is False
    assert next(x for x in check_dir(m7)["extras"] if x["id"] == "X5")["passed"] is True
    assert not math.isnan(x5["value"])
