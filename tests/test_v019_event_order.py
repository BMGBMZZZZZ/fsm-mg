"""v0.19: events.csv lists same-instant transitions in the order the engine committed them (例 36)."""
import copy
import csv
import json
import shutil
from pathlib import Path

from fsm_mg.checks import check_dir
from fsm_mg.config import case_from_dict
from fsm_mg.engine import run
from fsm_mg.io import read_profiles
from fsm_mg.package import build, elements, write

ROOT = Path(__file__).resolve().parents[1]
DAY2 = ROOT / "examples" / "day2"
RAW = json.loads((DAY2 / "case.json").read_text(encoding="utf-8-sig"))
PROF = read_profiles(DAY2 / "profiles.csv")


def _case():
    # no gen, SOC parked above SOC_bs, k16 off: 10 h M01 -> M11 -> M07 at one instant, then M08, M05, M06
    r = copy.deepcopy(RAW)
    r["bess"].update(soc0=0.25, soc_bs=0.2)
    r["gen"] = {"n_duty": 0}
    r["template"] = "storage_first__load_following"
    r["blackstart"] = {"enabled": True, "duration_h": 1.0, "k16_mode": "off"}
    r["events"] = [{"kind": "unplanned_islanding", "t_h": 10.0, "dur_h": 12.0},
                   {"kind": "re_drop", "t_h": 10.0, "dur_h": 2.0, "k": 0.5}]
    return case_from_dict(r, base_dir=DAY2)


def _pkg(tmp_path):
    c = _case()
    res = run(c, PROF)
    assert [h["rule"] for h in res.transitions if h["t_h"] == 10.0] == ["M01", "M11", "M07"]
    pkg = build(c, res, scenario_id="order", elements_=elements(c, [PROF]))
    return pkg, write(pkg, tmp_path)


def test_same_instant_transitions_in_engine_order(tmp_path):
    pkg, _ = _pkg(tmp_path)
    at10 = [e for e in pkg.events if e["t_min"] == 600.0]
    # device event first, then the transitions as committed (was EV01, EV02, TR_M07, TR_M11 by event_id)
    assert [e["type"] for e in at10] == ["RE_DROP", "UNPLANNED_ISLANDING", "M11", "BLACKSTART"]
    tr = [e for e in pkg.events if e["ext__rule"]]
    for p, q in zip(tr, tr[1:]):
        assert p["state_after"].split("_")[0] == q["state_before"].split("_")[0]


def test_x3_detects_broken_chain_and_time_order(tmp_path):
    _, d = _pkg(tmp_path / "a")
    assert next(x for x in check_dir(d)["extras"] if x["id"] == "X3")["passed"] is True
    with open(d / "events.csv", newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    i = next(k for k, r in enumerate(rows) if r["ext__rule"] == "M11")
    rows[i], rows[i + 1] = rows[i + 1], rows[i]          # the v0.18 order: M07 before M11
    b = tmp_path / "b"
    shutil.copytree(d, b)
    with open(b / "events.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)
    x3 = next(x for x in check_dir(b)["extras"] if x["id"] == "X3")
    assert x3["passed"] is False
    assert any("chain" in str(x) for x in x3["first_fail"])
