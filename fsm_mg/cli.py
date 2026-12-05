"""Command line: python -m fsm_mg run <case.json> --out <dir> [--template ID]"""
from __future__ import annotations

import argparse
import json
import sys

from .config import load_case
from .engine import run
from .feasibility import check_run
from .io import read_profiles, write_outputs
from .templates import PRESETS, resolve_template


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="fsm_mg")
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="run one case")
    r.add_argument("case")
    r.add_argument("--out", required=True)
    r.add_argument("--template", help="override template (preset id)")
    sub.add_parser("templates", help="list preset templates")
    a = p.parse_args(argv)

    if a.cmd == "templates":
        for tid, t in PRESETS.items():
            print(tid, json.dumps(t.chain, ensure_ascii=False))
        return 0
    case = load_case(a.case)
    if not case.profiles:
        print("case.profiles is required", file=sys.stderr)
        return 1
    profiles = read_profiles(case.base_dir / case.profiles)
    tpl = resolve_template(a.template or case.template)
    res = run(case, profiles, tpl)
    reg = check_run(case, res.rows)
    out = write_outputs(res, a.out, reg)
    s = res.summary()
    print(json.dumps({"out": str(out), "eens_mwh": s["eens_mwh"], "island_hours": s["island_hours"],
                      "max_balance_error_mw": s["max_balance_error_mw"],
                      "feasibility_violations": len(reg.violations)}, ensure_ascii=False))
    return 0
