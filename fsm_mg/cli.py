"""Command line:
  python -m fsm_mg run <case.json> --out <dir> [--template ID]
  python -m fsm_mg batch <batch.json> --out <dir> [--workers N]
  python -m fsm_mg templates
"""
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
    bt = sub.add_parser("batch", help="combination enumeration: scenarios x event plans x templates")
    bt.add_argument("spec")
    bt.add_argument("--out", required=True)
    bt.add_argument("--workers", type=int, default=1)
    sub.add_parser("templates", help="list preset templates")
    a = p.parse_args(argv)

    if a.cmd == "templates":
        for tid, t in PRESETS.items():
            print(tid, json.dumps(t.chain, ensure_ascii=False))
        return 0
    if a.cmd == "batch":
        from pathlib import Path

        from .batch import run_batch, write_batch
        spec_path = Path(a.spec)
        spec = json.loads(spec_path.read_text(encoding="utf-8"))
        res = run_batch(spec, spec_path.parent, a.workers)
        out = write_batch(res, a.out)
        print(json.dumps({"out": str(out), **res.timing}, ensure_ascii=False))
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

