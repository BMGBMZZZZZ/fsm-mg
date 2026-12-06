"""Case 43: p_curves state / flag / SOC columns, operating modes list, registry and self-checks
(v0.22, docs/step1-design.md §9.5; input of step 2, typical operating sections).

Same batch as case 37 (tests/test_p_curves.py); the D / B coverage uses examples/m3_blackstart (48 h,
islanding 20 h, M11 shutdown to D, black start B, reconnect).
"""
import csv
import hashlib
import importlib.util
import io
import json
import math
import shutil
from dataclasses import replace
from pathlib import Path

import pytest

from fsm_mg import pcurves
from fsm_mg.batch import BatchError, enumerate_combinations, run_batch, write_batch
from fsm_mg.config import load_case
from fsm_mg.engine import run
from fsm_mg.events import event_plan
from fsm_mg.io import read_profiles
from fsm_mg.package import build, elements
from fsm_mg.pcurves import ELEMENTS, ON_KEYS, STATE_COLS
from fsm_mg.templates import resolve_template

ROOT = Path(__file__).resolve().parents[1]
TPL = "reserve_first__load_following"
EV = {"mode": "sweep",
      "islanding": {"kind": "unplanned_islanding", "dur_h": 8},
      "device": {"kind": "gen_unit_failure", "units": 1, "offset_h": 2, "dur_h": 4},
      "sweep": {"coarse_step_h": 720, "refine_top": 0}}
SPEC = {"case": "base_case.json", "weather": "weather.csv", "scenarios": ["TMY", "P90_re", "P10_re"],
        "stress": [{"kind": "low_re", "days": 3, "into": "TMY"}],
        "templates": [TPL], "events": EV, "p_curves": {}, "package": {"export_top": 0, "probability": {"P90_re": 0.1}}}
GROUPS = ["TMY", "P90_re", "P10_re", "TMY+low_re3d", "WORST_EVENT", "MAX_IMPORT_EVENT"]


def _write_v021(groups, hours, path):
    """pcurves.write as released in v0.21 (frozen copy): the reference of the 7 P columns."""
    header = ["hour"] + [f"{g['name']}__{e}" for g in groups for e in ELEMENTS]
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(header)
        for h in range(hours):
            row = [str(h)]
            for g in groups:
                row.extend(pcurves._fmt(v) for v in g["cols"][h])
            w.writerow(row)


@pytest.fixture(scope="module")
def d(tmp_path_factory):
    d = tmp_path_factory.mktemp("p_curves_states")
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
    with open(d / "out" / "p_curves_modes.csv", newline="", encoding="utf-8") as f:
        modes = list(csv.DictReader(f))
    summary = json.loads((d / "out" / "batch_summary.json").read_text(encoding="utf-8"))
    return res, rows, modes, summary


# ---------------------------------------------------------------- independent reference (brute force)
def _brute_hour(segs, h):
    """STATE / MIXED / ON_* of hour h straight from the definition (no shared code with hour_states)."""
    parts = []
    for s in segs:
        ov = min(s["t0"] + s["dt"], h + 1) - max(s["t0"], h)
        if ov > 1e-12:
            parts.append((s["t0"], s["state"], s["on"], ov))
    tot = {}
    for t, st, on, ov in parts:
        tot[st] = tot.get(st, 0.0) + ov
    best = max(tot.values())
    state = next(st for t, st, on, ov in parts if abs(tot[st] - best) <= 1e-9)      # first met among the longest
    combo = {}
    for t, st, on, ov in parts:
        if st == state:
            combo[on] = combo.get(on, 0.0) + ov
    bc = max(combo.values())
    on = next(on for t, st, on, ov in parts if st == state and abs(combo[on] - bc) <= 1e-9)
    mixed = int(len({(st, on) for _, st, on, _ in parts}) > 1)
    return state, mixed, on


def _seg_rows(rows, case, events):
    return pcurves.segments(rows, case, events)


def test_43a_columns_and_checks(batch):
    _, rows, _, summary = batch
    pc = summary["p_curves"]
    want = ["hour"] + [f"{g}__{c}" for g in GROUPS for c in ELEMENTS + STATE_COLS]
    assert list(rows[0]) == want and pc["columns"] == 1 + 6 * 14 and len(rows) == 8760
    assert pc["modes_file"] == "p_curves_modes.csv" and pc["state_columns"] == list(STATE_COLS)
    assert pc["checks"]["passed"]
    assert [i["id"] for i in pc["checks"]["items"]] == ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8"]
    assert pc["reps_file"] == "p_curves_mode_reps.csv" and pc["rep_min_dt_h"] is None


def test_43b_p_columns_byte_identical_to_v021(batch, tmp_path):
    res, rows, _, summary = batch
    _write_v021(res.p_curves["groups"], 8760, tmp_path / "v021.csv")
    ref = (tmp_path / "v021.csv").read_bytes()
    keep = ["hour"] + [f"{g}__{e}" for g in GROUPS for e in ELEMENTS]
    buf = io.StringIO(newline="")
    w = csv.writer(buf)
    w.writerow(keep)
    for r in rows:
        w.writerow([r[k] for k in keep])
    assert buf.getvalue().encode("utf-8") == ref
    assert summary["p_curves"]["checks"]["p_columns_sha256"] == hashlib.sha256(ref).hexdigest()


def test_43c_group_meta_and_registry(batch):
    _, _, _, summary = batch
    g = {x["name"]: x for x in summary["p_curves"]["groups"]}
    assert all("reps" not in x and "modes" not in x for x in g.values())
    for n in ("TMY", "P90_re", "P10_re"):
        assert (g[n]["scenario_class"], g[n]["base_group"], g[n]["windows_h"]) == ("year", None, [])
    assert [g[n]["probability"] for n in ("TMY", "P90_re", "P10_re", "TMY+low_re3d")] == [1.0, 0.1, None, None]
    st = g["TMY+low_re3d"]
    assert (st["scenario_class"], st["base_group"]) == ("window", "TMY")
    # window from the stress start (= scenarios meta) to the end of the recovery, longer than the 72 h spell
    meta = summary["scenarios"]["TMY+low_re3d"]
    assert st["windows_h"][0][0] == meta["start_h"] and st["windows_h"][0][1] >= meta["start_h"] + meta["length_h"]
    for n in ("WORST_EVENT", "MAX_IMPORT_EVENT"):
        assert g[n]["scenario_class"] == "window" and g[n]["base_group"] == g[n]["scenario"]
        assert g[n]["windows_h"] == [g[n]["window_h"]]
        assert g[n]["probability"] is None          # question 22a: events are never weighted
    assert g["WORST_EVENT"]["scenario"] == "P90_re"   # whose own probability is 0.1, not passed on
    reg = summary["p_curves"]["registry"]
    assert reg["PV"]["rated_MW"] == 3.0 and reg["WT"]["rated_MW"] == 2.0
    assert reg["BESS"] == {"rated_MW": 2.0, "E_MWh": 8.0, "soc_min": 0.1, "soc_max": 0.95}
    assert reg["DG"] == {"rated_MW": 2.4, "unit_MW": 0.8, "n_units": 3}
    assert reg["GRID"] == {"import_max_MW": 4.0, "export_max_MW": 1.0}
    assert reg["LOAD_IMP"]["rated_MW"] == 2.2 and reg["LOAD_NON"]["rated_MW"] == 0.5


def test_43d_stress_window_end_equals_the_package_recovery_end(d, batch):
    _, _, _, summary = batch
    pk = run_batch({**SPEC, "package": {"export_top": 0}, "events": {"mode": "none"}}, d, 2, d / "pkg")
    assert pk.timing["package"]["all_passed"]
    man = json.loads((d / "pkg" / f"TMY+low_re3d__{TPL}__base" / "manifest.json").read_text(encoding="utf-8"))
    w = man["windows"][0]
    g = next(x for x in summary["p_curves"]["groups"] if x["name"] == "TMY+low_re3d")
    assert g["windows_h"] == [[w["start_min"] / 60, w["recovery_end_min"] / 60]]


def test_43e_worst_event_states_from_a_full_rerun(d, batch):
    """STATE / MIXED / ON_* / SOC of every hour of the event window, brute force from the raw segments."""
    _, rows, modes, summary = batch
    g = next(x for x in summary["p_curves"]["groups"] if x["name"] == "WORST_EVENT")
    t = float(g["plan"].split("@")[1].split("h")[0])
    e = enumerate_combinations(SPEC, d)
    ev = event_plan(t, EV["islanding"], EV["device"])
    case = replace(e["case"], events=ev)
    full = run(case, e["scenarios"][g["scenario"]]["profile"], resolve_template(TPL))
    segs = _seg_rows(full.rows, case, ev)
    h0, h1 = int(math.floor(g["window_h"][0])), int(math.ceil(g["window_h"][1]))
    n_isl = 0
    for h in range(h0 - 1, h1 + 1):
        r = rows[h]
        st, mixed, on = _brute_hour(segs, h)
        assert r["WORST_EVENT__STATE"] == st and int(r["WORST_EVENT__MIXED"]) == mixed, h
        assert tuple(int(r[f"WORST_EVENT__{k}"]) for k in ON_KEYS) == on, h
        soc = next(s["soc"] for s in segs if abs(s["t0"] + s["dt"] - (h + 1)) < 1e-9)
        assert float(r["WORST_EVENT__SOC"]) == pytest.approx(soc, abs=1e-6)
        n_isl += st == "I"
    assert n_isl >= 7
    # modes of the group: brute-force durations inside the window, per (state, flags)
    dur = {}
    for s in segs:
        ov = min(s["t0"] + s["dt"], g["window_h"][1]) - max(s["t0"], g["window_h"][0])
        if ov > 1e-12:
            k = (s["state"], *s["on"])
            dur[k] = dur.get(k, 0.0) + ov
    got = {(m["state"], *(int(m[f"on_{x}"]) for x in ("PV", "WT", "BESS", "DG"))): float(m["duration_h"])
           for m in modes if m["group"] == "WORST_EVENT"}
    assert got.keys() == dur.keys()
    for k in dur:
        assert got[k] == pytest.approx(dur[k], abs=1e-6)


def test_43f_base_states_equal_a_direct_run_and_modes_cover_the_year(d, batch):
    _, rows, modes, _ = batch
    e = enumerate_combinations(SPEC, d)
    case = replace(e["case"], events=[])
    res = run(case, e["scenarios"]["P90_re"]["profile"], resolve_template(TPL))
    segs = _seg_rows(res.rows, case, [])
    ref = pcurves.hour_states(segs, 8760, res.e_stored0_mwh / case.bess.e_mwh)
    for h in range(0, 8760, 7):
        r = rows[h]
        assert (r["P90_re__STATE"], int(r["P90_re__MIXED"]), *(int(r[f"P90_re__{k}"]) for k in ON_KEYS)) == ref[h][:6]
        assert float(r["P90_re__SOC"]) == pytest.approx(ref[h][6], abs=1e-6)
    for g in ("TMY", "P90_re", "P10_re"):
        assert sum(float(m["duration_h"]) for m in modes if m["group"] == g) == pytest.approx(8760, abs=1e-6)
    # year group: n_segments counts the engine segments, every one of them once
    assert sum(int(m["n_segments"]) for m in modes if m["group"] == "P90_re") == len(res.rows)
    # representative of each mode: max P_BESS among its segments, the 7 P sum to ~0
    for m in modes:
        assert abs(sum(float(m[f"rep_{x}"]) for x in ELEMENTS)) < 4e-6


def _blackstart_group():
    case = load_case(ROOT / "examples" / "m3_blackstart" / "case.json")
    prof = read_profiles(case.base_dir / case.profiles)
    res = run(case, prof, resolve_template(case.template))
    segs = pcurves.segments(res.rows, case, list(case.events))
    hours = int(case.horizon.hours)
    soc0 = res.e_stored0_mwh / case.bess.e_mwh
    g = {"name": "M3", "scenario_class": "year", "windows_h": [], "cols": pcurves.hourly(res.rows, hours),
         "states": pcurves.hour_states(segs, hours, soc0), "modes": pcurves.modes(segs, None),
         "reps": pcurves.mode_reps(segs, None)}
    return case, res, segs, g, hours


def test_43g_d_and_b_states_flags_follow_the_package(tmp_path):
    """examples/m3_blackstart: G -> I -> D (M11) -> B -> I -> G. ON_* of every unmixed hour equal the package's
    on__X of that hour; D hours all 0; B hours before T_enter renewables 0; P_GRID = 0 off-grid; checks pass."""
    case, res, segs, g, hours = _blackstart_group()
    st = [x[0] for x in g["states"]]
    assert {"G", "I", "D", "B"} <= set(st)
    pkg = build(case, res, scenario_id="m3", elements_=elements(case))
    ts = {round(r["t_start_min"] / 60, 9): r for r in pkg.timeseries}
    for h in range(hours):
        x = g["states"][h]
        if x[1] == 0:
            r = ts[float(h)]
            assert r["state"].split("_")[0] == x[0]
            assert (x[2], x[3], x[4], x[5]) == (r["on__PV"], r["on__WIND"], r["on__ESS"], r.get("on__DG", 0)), h
    chk = pcurves.write([g], hours, tmp_path / "p_curves.csv", (case.bess.soc_min, case.bess.soc_max))
    assert chk["checks"]["passed"], chk["checks"]
    with open(tmp_path / "p_curves.csv", newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    d_rows = [r for r in rows if r["M3__STATE"] == "D" and r["M3__MIXED"] == "0"]
    assert d_rows and all(r[f"M3__{k}"] == "0" for r in d_rows for k in ON_KEYS)
    assert all(float(r[f"M3__{e}"]) == 0 for r in d_rows for e in ELEMENTS)
    with open(tmp_path / "p_curves_modes.csv", newline="", encoding="utf-8") as f:
        modes = list(csv.DictReader(f))
    assert {m["state"] for m in modes} == {"G", "I", "D", "B"}
    assert sum(float(m["duration_h"]) for m in modes) == pytest.approx(hours)
    dm = next(m for m in modes if m["state"] == "D")
    assert (dm["on_PV"], dm["on_WT"], dm["on_BESS"], dm["on_DG"]) == ("0", "0", "0", "0")


def test_43h_a_broken_table_fails_the_checks(tmp_path):
    case, res, segs, g, hours = _blackstart_group()
    lim = (case.bess.soc_min, case.bess.soc_max)
    path = tmp_path / "p_curves.csv"
    pcurves.write([g], hours, path, lim)
    txt = path.read_text(encoding="utf-8").splitlines()
    head = txt[0].split(",")
    i_on, i_soc = head.index("M3__ON_BESS"), head.index("M3__SOC")
    k = next(i for i, ln in enumerate(txt[1:], 1) if ln.split(",")[head.index("M3__STATE")] == "D"
             and ln.split(",")[head.index("M3__MIXED")] == "0")
    cells = txt[k].split(",")
    cells[i_on], cells[i_soc] = "1", "0.99"          # P1 (SOC > soc_max), P2 (ON_BESS in D)
    cells[head.index("M3__P_GRID")] = "0.5"           # P6 (a P cell differs from the writer's)
    txt[k] = ",".join(cells)
    path.write_text("\r\n".join(txt) + "\r\n", encoding="utf-8")
    reps = tmp_path / "p_curves_mode_reps.csv"
    rr = reps.read_text(encoding="utf-8").splitlines()
    rr[1] = rr[1].replace("BESS_DIS_MAX", "BESS_DIS_MAX;BESS_DIS_MAX", 1) if "BESS_DIS_MAX" in rr[1] else \
        rr[1].replace(rr[1].split(",")[6], "NOT_A_KIND", 1)
    reps.write_text("\r\n".join(rr[:1] + rr[1:]) + "\r\n", encoding="utf-8")
    chk = pcurves.run_checks([g], hours, path, lim)
    failed = {i["id"] for i in chk["items"] if not i["passed"]}
    assert not chk["passed"] and {"P1", "P2", "P6", "P7"} <= failed


def test_43i_failed_checks_give_exit_code_1(d, batch, monkeypatch, tmp_path):
    from fsm_mg import cli
    res, _, _, _ = batch
    real = pcurves.run_checks

    def broken(*a, **k):
        out = real(*a, **k)
        out["items"][0]["passed"] = False
        out["passed"] = False
        return out
    monkeypatch.setattr(pcurves, "run_checks", broken)
    write_batch(res, tmp_path / "o")
    assert res.p_curves_passed is False
    spec = {**SPEC, "case": str(d / "base_case.json"), "weather": str(d / "weather.csv"),
            "events": {"mode": "none"}, "package": {"export_top": 0}}
    spec.pop("package")
    (tmp_path / "b.json").write_text(json.dumps(spec), encoding="utf-8")
    assert cli.main(["batch", str(tmp_path / "b.json"), "--out", str(tmp_path / "o2")]) == 1
    monkeypatch.setattr(pcurves, "run_checks", real)
    assert cli.main(["batch", str(tmp_path / "b.json"), "--out", str(tmp_path / "o3")]) == 0


# ---------------------------------------------------------------- question 21: p_curves_mode_reps.csv
KINDS = (("BESS_DIS_MAX", "P_BESS", 1), ("BESS_CH_MAX", "P_BESS", -1), ("IMPORT_MAX", "P_GRID", 1),
         ("EXPORT_MAX", "P_GRID", -1))


def _brute_reps(segs, windows, min_dt=None):
    """{(state, flags): {kind: (t_start, dt, below)}} straight from the rule (no shared code with mode_reps)."""
    spans = windows or [[-1e18, 1e18]]
    pcs = {}
    for s in segs:
        for a, b in spans:
            lo, hi = max(s["t0"], a), min(s["t0"] + s["dt"], b)
            if hi - lo > 1e-12:
                pcs.setdefault((s["state"], s["on"]), []).append((lo, hi - lo, dict(zip(ELEMENTS, s["p"]))))
    out = {}
    for key, lst in pcs.items():
        res = {}
        for name, el, d in KINDS:
            act = [x for x in lst if d * x[2][el] > 1e-9]
            if not act:
                continue
            ok = [x for x in act if min_dt is None or x[1] >= min_dt - 1e-9]
            pool = ok or act
            top = max(round(d * x[2][el], 9) for x in pool)
            pool = [x for x in pool if round(d * x[2][el], 9) == top]
            dtm = max(round(x[1], 9) for x in pool)
            x = min((x for x in pool if round(x[1], 9) == dtm), key=lambda x: x[0])
            res[name] = (round(x[0], 6), round(x[1], 6), int(not ok))
        if not res:
            x = min(lst, key=lambda x: (-round(x[1], 9), x[0]))
            res["IDLE"] = (round(x[0], 6), round(x[1], 6), 0)
        out[key] = res
    return out


def _reps_from_csv(rows, group):
    out = {}
    for r in rows:
        if r["group"] != group:
            continue
        key = (r["state"], tuple(int(r[f"on_{x}"]) for x in ("PV", "WT", "BESS", "DG")))
        for k in r["rep_kind"].split(";"):
            assert k not in out.get(key, {})
            out.setdefault(key, {})[k] = (round(float(r["t_start_h"]), 6), round(float(r["dt_h"]), 6),
                                          int(r["below_min_dt"]))
    return out


@pytest.fixture(scope="module")
def reps(d, batch):
    with open(d / "out" / "p_curves_mode_reps.csv", newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def test_43j_mode_reps_equal_a_brute_force_and_leave_the_modes_file_alone(d, batch, reps):
    res, _, modes, summary = batch
    e = enumerate_combinations(SPEC, d)
    # event group: full rerun, brute force inside the window
    g = next(x for x in summary["p_curves"]["groups"] if x["name"] == "MAX_IMPORT_EVENT")
    t = float(g["plan"].split("@")[1].split("h")[0])
    ev = event_plan(t, EV["islanding"], EV["device"])
    case = replace(e["case"], events=ev)
    full = run(case, e["scenarios"][g["scenario"]]["profile"], resolve_template(TPL))
    assert _reps_from_csv(reps, "MAX_IMPORT_EVENT") == _brute_reps(_seg_rows(full.rows, case, ev), g["windows_h"])
    # year group
    case0 = replace(e["case"], events=[])
    base = run(case0, e["scenarios"]["P10_re"]["profile"], resolve_template(TPL))
    assert _reps_from_csv(reps, "P10_re") == _brute_reps(_seg_rows(base.rows, case0, []), None)
    # every mode has >= 1 representative row, every row a mode; the 7 P of a row sum to ~0; kinds in direction
    mk = lambda r: (r["group"], r["state"], r["on_PV"], r["on_WT"], r["on_BESS"], r["on_DG"])   # noqa: E731
    assert {mk(r) for r in reps} == {mk(m) for m in modes}
    for r in reps:
        assert abs(sum(float(r[x]) for x in ELEMENTS)) < 4e-6
        assert r["below_min_dt"] == "0"
    # the modes file keeps its own rule (rep_* = max P_BESS, then max |P_GRID|, then earliest; no duration)
    segs = _seg_rows(base.rows, case0, [])
    for m in (m for m in modes if m["group"] == "P10_re"):
        key = (m["state"], tuple(int(m[f"on_{x}"]) for x in ("PV", "WT", "BESS", "DG")))
        pc = [x for x in segs if (x["state"], x["on"]) == key]
        x = min(pc, key=lambda x: (-round(x["p"][2], 9), -round(abs(x["p"][4]), 9), x["t0"]))
        assert (float(m["rep_t_start_h"]), float(m["rep_dt_h"])) == (round(x["t0"], 6), round(x["dt"], 6))


def test_43k_min_duration_gate(d, batch, tmp_path):
    """rep_min_dt_h = 0.25: p_curves.csv and p_curves_modes.csv byte-identical to the run without the gate;
    representatives at least 0.25 h unless flagged below_min_dt = 1."""
    spec = {**SPEC, "p_curves": {"rep_min_dt_h": 0.25}}
    res = run_batch(spec, d, 2)
    write_batch(res, tmp_path)
    for f in ("p_curves.csv", "p_curves_modes.csv"):
        assert (tmp_path / f).read_bytes() == (d / "out" / f).read_bytes(), f
    sm = json.loads((tmp_path / "batch_summary.json").read_text(encoding="utf-8"))["p_curves"]
    assert sm["checks"]["passed"] and sm["rep_min_dt_h"] == 0.25
    with open(tmp_path / "p_curves_mode_reps.csv", newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    for r in rows:
        assert float(r["dt_h"]) >= 0.25 - 1e-9 or r["below_min_dt"] == "1"
    e = enumerate_combinations(SPEC, d)
    case0 = replace(e["case"], events=[])
    base = run(case0, e["scenarios"]["P90_re"]["profile"], resolve_template(TPL))
    assert _reps_from_csv(rows, "P90_re") == _brute_reps(_seg_rows(base.rows, case0, []), None, 0.25)
    for bad in (0, -1, True, "1h"):
        with pytest.raises(BatchError, match="rep_min_dt_h"):
            pcurves.config({"p_curves": {"rep_min_dt_h": bad}}, [TPL])


def test_43l_mode_reps_fallback_merge_and_idle():
    """Hand-made segments: one mode discharging only in short pieces (fallback, flagged), one piece that is both
    the charge and the import maximum (one row, two kinds), one mode with all-zero exchange (IDLE)."""
    on = (1, 1, 1, 0)
    z = (0.0,) * 7
    p = lambda b, g: (0.0, 0.0, b, 0.0, g, -(b + g), 0.0)   # noqa: E731  sums to 0
    segs = [{"t0": 0.0, "dt": 0.1, "state": "G", "on": on, "p": p(1.0, 0.5), "soc": 0.5},
            {"t0": 0.1, "dt": 0.9, "state": "G", "on": on, "p": p(-2.0, 3.0), "soc": 0.6},
            {"t0": 1.0, "dt": 1.0, "state": "G", "on": on, "p": p(-1.0, 2.0), "soc": 0.7},
            {"t0": 2.0, "dt": 0.5, "state": "D", "on": (0, 0, 0, 0), "p": z, "soc": 0.1},
            {"t0": 2.5, "dt": 1.5, "state": "D", "on": (0, 0, 0, 0), "p": z, "soc": 0.1}]
    rows = pcurves.mode_reps(segs, None, 0.5)
    got = [(r["state"], r["rep_kind"], r["t_start_h"], r["dt_h"], r["below_min_dt"]) for r in rows]
    assert got == [("G", "BESS_DIS_MAX", 0.0, 0.1, 1),            # only discharge piece is 0.1 h: fallback
                   ("G", "BESS_CH_MAX;IMPORT_MAX", 0.1, 0.9, 0),  # same piece, two kinds, one row
                   ("D", "IDLE", 2.5, 1.5, 0)]                    # nothing exchanged: longest piece
    # without a gate, a window clips the pieces: [0.5, 1.5) -> charge / import max now the clipped 0.5 h piece
    rows = pcurves.mode_reps(segs, [[0.5, 1.5]])
    assert [(r["rep_kind"], r["t_start_h"], r["dt_h"]) for r in rows] == [("BESS_CH_MAX;IMPORT_MAX", 0.5, 0.5)]


def test_43m_tie_break_longer_then_earliest():
    """E (question 21): equal extremes -> the longer piece, then the earliest; |P_GRID| plays no part."""
    on = (1, 1, 1, 0)
    p = lambda b, g: (0.0, 0.0, b, 0.0, g, -(b + g), 0.0)   # noqa: E731
    segs = [{"t0": 0.0, "dt": 0.01, "state": "G", "on": on, "p": p(2.0, 3.0), "soc": 0.5},   # short, |P_GRID| big
            {"t0": 1.0, "dt": 0.8, "state": "G", "on": on, "p": p(2.0, 0.1), "soc": 0.5},
            {"t0": 2.0, "dt": 0.8, "state": "G", "on": on, "p": p(2.0, 0.2), "soc": 0.5}]
    rows = pcurves.mode_reps(segs, None)
    dis = next(r for r in rows if "BESS_DIS_MAX" in r["rep_kind"])
    assert (dis["t_start_h"], dis["dt_h"]) == (1.0, 0.8)
    imp = next(r for r in rows if "IMPORT_MAX" in r["rep_kind"])
    assert imp["t_start_h"] == 0.0          # the import maximum is the short piece itself: not filtered without D
