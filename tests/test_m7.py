"""M7a: delivery package balance-output.v1 (docs/step1-design.md §10.5, case 31).

Sample group examples/m7_package (synthetic week, 168 h, step 1 h): a year package (typical
week, unplanned islanding at 114 h for 12 h, one of two duty gen units fails 116-122 h) and a
window package (same week, same template and events, 2-day low-RE spell 84-132 h embedded).
"""
import csv
import json
import shutil
from pathlib import Path

import pytest

from fsm_mg.checks import check_dir
from fsm_mg.cli import main
from fsm_mg.config import load_case
from fsm_mg.package import PackageError, _split_curtail, elements, run_case, run_spec, state_code, state_codes

ROOT = Path(__file__).resolve().parents[1]
SPEC = ROOT / "examples" / "m7_package" / "package.json"
YEAR = "WEEK__reserve_first__load_following__isl114"
WIN = "WEEK+low_re2d__reserve_first__load_following__isl114"


@pytest.fixture(scope="module")
def pkg(tmp_path_factory):
    out = tmp_path_factory.mktemp("pkg")
    rep = run_spec(SPEC, out)
    return out, {r["scenario_id"]: r for r in rep}


def _ts(d):
    with open(d / "timeseries.csv", newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def _write_ts(d, rows):
    with open(d / "timeseries.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)


def _copy_group(out, tmp_path):
    dst = tmp_path / "grp"
    shutil.copytree(out, dst)
    return dst


# ------------------------------------------------------------------ 31a: both sample packages qualify
def test_31a_sample_group_passes(pkg):
    out, rep = pkg
    assert rep[YEAR]["passed"] and rep[WIN]["passed"]
    for sid in (YEAR, WIN):
        chk = json.loads((out / sid / "checks.json").read_text(encoding="utf-8"))
        assert [i["id"] for i in chk["items"]] == [f"C{k:02d}" for k in range(1, 11)]
        assert all(x["passed"] for x in chk["extras"]), chk["extras"]
        assert sorted(p.name for p in (out / sid).iterdir()) == sorted(
            ["manifest.json", "elements.json", "states.json", "timeseries.csv", "events.csv",
             "snapshots.csv", "checks.json"])
    # one registry for the group
    assert (out / YEAR / "elements.json").read_text(encoding="utf-8") == (out / WIN / "elements.json").read_text(encoding="utf-8")
    assert (out / YEAR / "states.json").read_text(encoding="utf-8") == (out / WIN / "states.json").read_text(encoding="utf-8")


def test_31b_manifest_and_recovery(pkg):
    out, _ = pkg
    my = json.loads((out / YEAR / "manifest.json").read_text(encoding="utf-8"))
    mw = json.loads((out / WIN / "manifest.json").read_text(encoding="utf-8"))
    assert my["scenario_class"] == "year" and my["base_scenario_id"] is None and my["windows"] == []
    assert my["horizon_min"] == 10080 and my["step_min"] == 60 and my["probability"] == 1.0
    assert mw["base_scenario_id"] == YEAR and mw["pool"] == "stress" and mw["probability"] is None
    w = mw["windows"][0]
    assert (w["start_min"], w["end_min"]) == (84 * 60, 132 * 60)
    # 31b: the base charges to SOC_max on day 6 (130 h) and is back at SOC_isl by 138 h; the stressed
    # week leaves the window at SOC_isl and charges from 132 h, so the curves rejoin only at 134 h
    assert w["recovery_end_min"] == pytest.approx(134 * 60)
    rows = _ts(out / WIN)
    inside = [r for r in rows if r["window_id"] == "W1"]
    assert float(inside[0]["t_start_min"]) == 84 * 60 and float(inside[-1]["t_end_min"]) == 134 * 60
    # rows before the window and after recovery are identical to the base (C09 by hand)
    base = _ts(out / YEAR)
    pre = [r for r in rows if float(r["t_start_min"]) < 84 * 60]
    assert pre == [r for r in base if float(r["t_start_min"]) < 84 * 60]


def test_31c_hand_check_soc_cut_and_partial_takeover(pkg):
    """Window package, 116 h: one gen unit fails, BESS at 0.260158 discharges 1.7084 MW until SOC_min.
    v0.23: the emergency start at 114 h commits 2 units at once (gen 2.0 MW, BESS 0.9753 MW, not BESS 2.0 +
    gen 0.9753), so SOC(116 h) = 0.5 - (0.9753 + 0.8475) / (0.95 x 8) = 0.260158;
    tau = (0.260158 - 0.1) x 8 MWh x 0.95 / 1.7084 MW = 0.712480 h -> next interval starts at 7002.7488 min;
    then 1 unit (1 MW) holds the island, non-critical shed, critical shortfall 2.1335 - 1.0 - 0.2251 = 0.9084 MW."""
    out, _ = pkg
    rows = {round(float(r["t_start_min"]), 4): r for r in _ts(out / WIN)}
    s0 = rows[6840.0]
    assert float(s0["P__DG__MW"]) == 2.0 and float(s0["P__ESS__MW"]) == pytest.approx(0.9753, abs=1e-9)
    assert s0["ext__dg_units_on"] == "2" and "GEN_BELOW_MIN" not in s0["ext__flags"]
    soc116 = 0.5 - (0.9753 + 0.8475) / (0.95 * 8)
    assert float(rows[6900.0]["SOC__ESS"]) == pytest.approx(soc116, abs=1e-9)
    a = rows[6960.0]
    tau = (soc116 - 0.1) * 8 * 0.95 / 1.7084
    assert tau == pytest.approx(0.712480, abs=1e-6)
    assert float(a["duration_h"]) == pytest.approx(tau, abs=1e-9)
    assert a["state"] == "I_DG_N1" and a["event_id"] == "EV02" and a["reference_source"] == "ESS"
    assert set(a["binding"].split(";")) >= {"SOC_MIN", "DG_P_LIMIT"}
    b = rows[round(6960 + tau * 60, 4)]
    assert float(b["P__DG__MW"]) == 1.0 and float(b["P__ESS__MW"]) == 0.0 and b["on__ESS"] == "1"
    assert float(b["Pshed__LOAD_NONIMP__MW"]) == 0.8
    assert float(b["Pshed__LOAD_IMP__MW"]) == pytest.approx(2.1335 - 1.0 - 0.2251, abs=1e-9)
    assert set(b["binding"].split(";")) == {"SOC_MIN", "DG_P_LIMIT", "SHED", "UNSERVED"}


def test_31h_curtail_pro_rata_hand_check(pkg):
    """Year package, 600 min (10 h, G): PV 4.3301 + WT 2.4919 - P_imp 2.3741 - P_non 0.8 = 3.6479 MW surplus;
    BESS full (SOC_max, P = 0), export capped at 2.0 MW -> curtail 1.6479 MW, split by available output:
    PV 1.6479 x 4.3301 / 6.8220 = 1.045965 MW, WIND 1.6479 x 2.4919 / 6.8220 = 0.601935 MW."""
    out, _ = pkg
    r = next(r for r in _ts(out / YEAR) if float(r["t_start_min"]) == 600.0)
    curt = 4.3301 + 2.4919 - 2.3741 - 0.8 - 2.0
    assert float(r["P__GRID__MW"]) == -2.0 and float(r["P__ESS__MW"]) == 0.0
    assert float(r["Pcurt__PV__MW"]) == pytest.approx(curt * 4.3301 / 6.8220, abs=1e-9)
    assert float(r["Pcurt__WIND__MW"]) == pytest.approx(curt * 2.4919 / 6.8220, abs=1e-9)
    assert float(r["Pcurt__PV__MW"]) == pytest.approx(1.045965, abs=1e-6)
    assert set(r["binding"].split(";")) == {"PCC_EXPORT_LIMIT", "SOC_MAX", "CURTAIL"}


def test_31d_events_and_snapshots(pkg):
    out, _ = pkg
    with open(out / WIN / "events.csv", newline="", encoding="utf-8") as f:
        ev = list(csv.DictReader(f))
    assert [(e["event_id"], e["type"], float(e["t_min"]), e["state_before"], e["state_after"]) for e in ev] == [
        ("EV01", "UNPLANNED_ISLANDING", 6840.0, "G", "I"),
        ("EV02", "DG_UNIT_FAIL", 6960.0, "I", "I_DG_N1"),
        ("TR_M04_7565", "RECONNECT", 7565.0, "I", "G"),   # 126 h + T_enter 300 s
    ]
    with open(out / WIN / "snapshots.csv", newline="", encoding="utf-8") as f:
        sn = list(csv.DictReader(f))
    assert len(sn) == 2 * len(ev)
    pre, post = sn[0], sn[1]
    assert (pre["kind"], post["kind"]) == ("PRE", "POST") and pre["event_id"] == post["event_id"] == "EV01"
    assert pre["state"] == "G" and post["state"] == "I" and "duration_h" not in pre
    assert pre["t_start_min"] == pre["t_end_min"] == "6840.0"
    assert pre["SOC__ESS"] == post["SOC__ESS"]     # SOC at the instant on both sides


def test_31e_tampering_is_caught(pkg, tmp_path):
    out, _ = pkg
    g = _copy_group(out, tmp_path)
    # C09: change one row after the recovery end
    rows = _ts(g / WIN)
    r = next(r for r in rows if float(r["t_start_min"]) >= 150 * 60)
    r["P__GRID__MW"] = str(float(r["P__GRID__MW"]) + 0.01)
    r["P__LOAD_NONIMP__MW"] = str(float(r["P__LOAD_NONIMP__MW"]) + 0.01)
    r["Pdem__LOAD_NONIMP__MW"] = str(float(r["Pdem__LOAD_NONIMP__MW"]) + 0.01)
    _write_ts(g / WIN, rows)
    chk = check_dir(g / WIN)
    assert not chk["passed"] and [i["id"] for i in chk["items"] if not i["passed"]] == ["C09"]
    # C04 + C01: output on a unit that is off
    rows = _ts(g / YEAR)
    r = next(r for r in rows if r["on__DG"] == "0")
    r["P__DG__MW"] = "0.5"
    # C07: empty reference source in an island interval
    r2 = next(r for r in rows if r["state"].startswith("I"))
    r2["reference_source"] = ""
    # C08: dangling event id
    rows[0]["event_id"] = "EV99"
    _write_ts(g / YEAR, rows)
    bad = {i["id"] for i in check_dir(g / YEAR)["items"] if not i["passed"]}
    assert bad == {"C01", "C04", "C07", "C08"}


def test_31f_d_and_b_states_from_blackstart_example(tmp_path):
    """m3_blackstart: M11 -> D -> M07 -> B -> M08. In D every source is off and there is no reference
    (C07 D exemption); in B the reference is ESS and RE is off until T_enter."""
    rep = run_case(ROOT / "examples" / "m3_blackstart" / "case.json", tmp_path)
    assert rep["passed"], rep
    rows = _ts(Path(rep["package"]))
    d = [r for r in rows if r["state"] == "D"]
    b = [r for r in rows if r["state"] == "B"]
    assert d and b
    assert all(r["reference_source"] == "" and r["on__ESS"] == "0" and r["on__PV"] == "0" for r in d)
    assert all(r["reference_source"] == "ESS" and r["on__ESS"] == "1" for r in b)
    assert b[0]["on__PV"] == "0" and float(b[0]["P__PV__MW"]) == 0.0
    with open(Path(rep["package"]) / "events.csv", newline="", encoding="utf-8") as f:
        types = [(e["type"], e["affected"]) for e in csv.DictReader(f)]
    assert types == [("UNPLANNED_ISLANDING", "GRID"), ("M11", "ESS"), ("BLACKSTART", "ESS"),
                     ("M08", "ESS"), ("RECONNECT", "GRID")]


def test_31g_all_examples_package_cleanly(tmp_path):
    for name in ("day2", "m2_planned", "m3_blackstart", "m6_contract"):
        rep = run_case(ROOT / "examples" / name / "case.json", tmp_path / name)
        assert rep["passed"], (name, rep)


# ------------------------------------------------------------------ open items 12 / 14 as parameters
def test_curtail_split_rules():
    assert _split_curtail(3.0, 1.0, 2.0, "pro_rata") == pytest.approx((1.5, 0.5))
    assert _split_curtail(3.0, 1.0, 2.0, ["PV", "WIND"]) == pytest.approx((2.0, 0.0))
    assert _split_curtail(3.0, 1.0, 3.5, ["WIND", "PV"]) == pytest.approx((2.5, 1.0))
    with pytest.raises(PackageError):
        _split_curtail(1.0, 1.0, 1.0, ["PV"])


def test_rated_is_the_case_nameplate():
    """v0.20: PV / WIND / loads come from case.rated (nameplate), not from curve maxima; ESS / DG / GRID as before."""
    from dataclasses import replace as dc_replace

    from fsm_mg.batch import rated_check
    from fsm_mg.config import Rated
    case = load_case(ROOT / "examples" / "m7_package" / "case.json")
    el = {e["type_id"]: e for e in elements(case)}
    assert (el["PV"]["rated_MW"], el["WIND"]["rated_MW"], el["LOAD_IMP"]["rated_MW"], el["LOAD_NONIMP"]["rated_MW"]) \
        == (5.0, 2.5, 2.6, 0.8)
    assert {el[k]["ext__rated_source"] for k in ("PV", "WIND", "LOAD_IMP", "LOAD_NONIMP")} == {"nameplate"}
    assert el["DG"]["rated_MW"] == 2.0 and el["DG"]["unit_rated_MW"] == 1.0 and el["DG"]["n_installed"] == 2
    assert (el["GRID"]["pcc_import_limit_MW"], el["GRID"]["pcc_export_limit_MW"]) == (5.0, 2.0)
    # 0 = not installed: no PV element
    no_pv = dc_replace(case, rated=Rated(0.0, 2.5, 2.6, 0.8))
    assert "PV" not in {e["type_id"] for e in elements(no_pv)}
    with pytest.raises(PackageError, match="nameplate"):
        elements(dc_replace(case, rated=None))
    # any excess beyond 1e-6 MW (the C04 tolerance) -> warning only; at rated (+ 1e-6) no warning
    a = [{"pv_mw": 5.0 + 1e-6, "wt_mw": 2.6, "load_imp_mw": 2.6 + 2e-6, "load_non_mw": 0.804}]
    rc = rated_check(case, {"a": a})
    assert rc["tolerance_mw"] == 1e-6 and rc["rated_mw"]["pv_mw"] == 5.0
    assert [(w["element"], w["over_pct"]) for w in rc["warnings"]] == [("WIND", 4.0), ("LOAD_IMP", 0.0),
                                                                     ("LOAD_NONIMP", 0.5)]
    assert rated_check(no_pv, {"a": a})["warnings"][0] == {"element": "PV", "profile": "a", "rated_mw": 0.0,
                                                           "curve_max_mw": 5.0 + 1e-6, "over_pct": None}


@pytest.mark.parametrize("pv, warned, c04_ok", [(2.5, True, False), (3.0 - 5e-7, False, True)])
def test_rated_warning_and_c04_agree(tmp_path, pv, warned, c04_ok):
    """Option A (v0.20): the input warning uses the C04 tolerance (1e-6 MW). day2: PV curve max 3.0 MW, not curtailed
    at its peak -> rated 2.5 warns and C04 fails; rated 3.0 - 5e-7 (within tolerance) neither warns nor fails."""
    import json as _json

    from fsm_mg.batch import rated_check
    from fsm_mg.io import read_profiles
    from fsm_mg.package import run_case
    src = ROOT / "examples" / "day2"
    raw = _json.loads((src / "case.json").read_text(encoding="utf-8"))
    raw["rated"]["pv_mw"] = pv
    (tmp_path / "case.json").write_text(_json.dumps(raw), encoding="utf-8")
    (tmp_path / "profiles.csv").write_bytes((src / "profiles.csv").read_bytes())
    case = load_case(tmp_path / "case.json")
    rc = rated_check(case, {"p": read_profiles(tmp_path / "profiles.csv")})
    assert bool(rc["warnings"]) is warned
    rep = run_case(tmp_path / "case.json", tmp_path / "out", "t")
    assert rep["passed"] is c04_ok and (rep["failed"] == ([] if c04_ok else ["C04"]))


def test_rated_required_and_retired_package_key(tmp_path):
    import json as _json

    from fsm_mg.config import ConfigError, case_from_dict
    from fsm_mg.schema import errors, migrate
    raw = _json.loads((ROOT / "examples" / "m7_package" / "case.json").read_text(encoding="utf-8"))
    raw.pop("rated")
    assert any("rated" in e for e in errors(raw, "case"))
    with pytest.raises(ConfigError, match="rated"):
        case_from_dict(raw, check_schema=False)
    with pytest.raises(ConfigError, match="schema"):
        case_from_dict(raw)
    b = {"case": "c.json", "package": {"export_top": 1, "rated_mw": {"PV": 6.0}}}
    (e,) = errors(b, "batch")
    assert "retired key 'rated_mw' (since v0.20)" in e and "rated" in e
    new, notes = migrate(b, "batch")
    assert new["package"] == {"export_top": 1} and "removed" in notes[0] and errors(new, "batch") == []
    spec = _json.loads((ROOT / "examples" / "m7_package" / "package.json").read_text(encoding="utf-8"))
    spec["rated_mw"] = {}
    for f in ("case.json", "profiles_typical.csv", "profiles_lowre.csv"):
        (tmp_path / f).write_bytes((ROOT / "examples" / "m7_package" / f).read_bytes())
    (tmp_path / "package.json").write_text(_json.dumps(spec), encoding="utf-8")
    from fsm_mg.package import run_spec
    with pytest.raises(PackageError, match="retired in v0.20"):
        run_spec(tmp_path / "package.json", tmp_path / "out")


def test_state_codes():
    codes = [s["code"] for s in state_codes()]
    assert codes[:4] == ["G", "I", "D", "B"] and len(codes) == 4 + 4 * 4 and len(set(codes)) == len(codes)
    assert state_code("I", ["gen_unit_failure"]) == "I_DG_N1"
    with pytest.raises(PackageError):
        state_code("I", ["gen_unit_failure", "bess_derate"])


def test_cli_package_and_check(tmp_path):
    assert main(["package", str(SPEC), "--out", str(tmp_path)]) == 0
    assert main(["check", str(tmp_path / WIN)]) == 0
    assert main(["run", str(ROOT / "examples" / "day2" / "case.json"), "--out", str(tmp_path / "r"),
                 "--package", "--scenario-id", "DAY2"]) == 0
    assert (tmp_path / "r" / "package" / "DAY2" / "checks.json").exists()
    assert main(["run", str(ROOT / "examples" / "day2" / "case.json"), "--out", str(tmp_path / "r2"),
                 "--package", str(tmp_path / "pk")]) == 0
    assert (tmp_path / "pk" / "day2" / "checks.json").exists()


def test_cli_stdout_utf8_under_ansi_codepage(tmp_path):
    # Windows CI: a redirected stdout defaults to cp1252; the package report (Chinese text) must still print
    import os
    import subprocess
    import sys
    env = {**os.environ, "PYTHONIOENCODING": "cp1252:strict"}
    r = subprocess.run([sys.executable, "-m", "fsm_mg", "package", str(SPEC), "--out", str(tmp_path)],
                       cwd=ROOT, env=env, capture_output=True, timeout=300)
    assert r.returncode == 0, r.stderr.decode("utf-8", "replace")
    rep = json.loads(r.stdout.decode("utf-8"))
    assert rep and all(x["passed"] for x in rep)
