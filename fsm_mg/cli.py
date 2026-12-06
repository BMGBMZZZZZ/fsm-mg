"""Command line:
  python -m fsm_mg run <case.json> --out <dir> [--template ID] [--package [--scenario-id ID]]
  python -m fsm_mg package <package.json> --out <dir>
  python -m fsm_mg check <package dir> [--write]
  python -m fsm_mg batch <batch.json> --out <dir> [--workers N]
  python -m fsm_mg templates
  python -m fsm_mg schema validate <file.json> [--kind case|template|batch]
  python -m fsm_mg schema dump --out <dir>
  python -m fsm_mg schema migrate <file.json> --out <new.json> [--kind ...]
  python -m fsm_mg fsm [--out fsm.json] [--case case.json]
  python -m fsm_mg ui [--dir DIR] [--port PORT] [--no-browser]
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


def _utf8_stdio() -> None:
    # Reports carry Chinese text (ensure_ascii=False). On Windows a redirected stdout defaults to the ANSI
    # code page (cp1252 on CI runners), which cannot encode it; always emit UTF-8.
    for s in (sys.stdout, sys.stderr):
        if hasattr(s, "reconfigure") and (s.encoding or "").lower().replace("-", "") != "utf8":
            s.reconfigure(encoding="utf-8")


def main(argv=None) -> int:
    _utf8_stdio()
    p = argparse.ArgumentParser(prog="fsm_mg")
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="run one case")
    r.add_argument("case")
    r.add_argument("--out", required=True)
    r.add_argument("--template", help="override template (preset id)")
    r.add_argument("--package", nargs="?", const="", default=None, metavar="DIR",
                   help="also write a balance-output.v1 year package to DIR/<scenario_id> "
                        "(DIR defaults to <out>/package)")
    r.add_argument("--scenario-id", help="scenario_id of the package (default: the case folder name)")
    pk = sub.add_parser("package", help="balance-output.v1: export a group of packages from a package spec")
    pk.add_argument("spec")
    pk.add_argument("--out", required=True)
    ck = sub.add_parser("check", help="balance-output.v1: self-check a written package directory")
    ck.add_argument("dir")
    ck.add_argument("--write", action="store_true", help="(re)write checks.json")
    bt = sub.add_parser("batch", help="combination enumeration: scenarios x event plans x templates")
    bt.add_argument("spec")
    bt.add_argument("--out", required=True)
    bt.add_argument("--workers", type=int, default=1)
    sub.add_parser("templates", help="list preset templates")
    sc = sub.add_parser("schema", help="front-end contract: validate a json file or dump the JSON Schemas")
    sc.add_argument("action", choices=["validate", "dump", "migrate"])
    sc.add_argument("file", nargs="?")
    sc.add_argument("--kind", choices=["case", "template", "batch"])
    sc.add_argument("--out")
    fm = sub.add_parser("fsm", help="read-only export of the L2 state machine (G/I/D/B, M01-M11) as JSON")
    fm.add_argument("--out", help="write to this file (default: stdout)")
    fm.add_argument("--case", help="mark the rules this case disables (disabled_rules)")
    ui = sub.add_parser("ui", help="local parameter panel (browser) for case.json / template.json")
    ui.add_argument("--dir", default=".", help="project directory; files are read and written only inside it")
    ui.add_argument("--port", type=int, default=8765, help="port on 127.0.0.1 (0 = any free port)")
    ui.add_argument("--no-browser", action="store_true", help="do not open the browser")
    a = p.parse_args(argv)

    if a.cmd == "templates":
        for tid, t in PRESETS.items():
            print(tid, json.dumps(t.chain, ensure_ascii=False))
        return 0
    if a.cmd == "schema":
        return _schema_cmd(a)
    if a.cmd == "ui":
        from .ui.server import serve
        return serve(a.dir, a.port, not a.no_browser)
    if a.cmd == "fsm":
        from pathlib import Path

        from .fsmexport import export
        rules = None
        if a.case:
            raw = json.loads(Path(a.case).read_text(encoding="utf-8-sig"))
            rules = raw.get("disabled_rules", []) if isinstance(raw, dict) else []
        text = json.dumps(export(rules), ensure_ascii=False, indent=1) + "\n"
        if a.out:
            with open(a.out, "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
            print(json.dumps({"out": a.out}))
        else:
            sys.stdout.write(text)
        return 0
    if a.cmd == "package":
        from .package import run_spec
        rep = run_spec(a.spec, a.out)
        print(json.dumps(rep, ensure_ascii=False, indent=1))
        for r in rep:
            _warn_rated(r.get("rated_check"))
        return 0 if all(r["passed"] for r in rep) else 1
    if a.cmd == "check":
        from .checks import check_dir
        chk = check_dir(a.dir, write=a.write)
        print(json.dumps({"dir": a.dir, "passed": chk["passed"],
                          "items": {i["id"]: i["passed"] for i in chk["items"]},
                          "extras": {x["id"]: x["passed"] for x in chk["extras"]}}, ensure_ascii=False))
        return 0 if chk["passed"] else 1
    if a.cmd == "batch":
        from pathlib import Path

        from .batch import run_batch, write_batch
        spec_path = Path(a.spec)
        spec = json.loads(spec_path.read_text(encoding="utf-8-sig"))
        pkg_dir = Path(a.out) / "package" if "package" in spec else None
        res = run_batch(spec, spec_path.parent, a.workers, pkg_dir)
        out = write_batch(res, a.out)
        _warn_rated(res.rated_check)
        print(json.dumps({"out": str(out), **res.timing}, ensure_ascii=False))
        # a failed package self-check disqualifies the delivery (balance-output.v1): non-zero exit;
        # likewise a failed p_curves self-check (§9.5, v0.22)
        if not res.p_curves_passed:
            print("p_curves self-check failed: see batch_summary.json p_curves.checks", file=sys.stderr)
        return 0 if res.timing.get("package", {}).get("all_passed", True) and res.p_curves_passed else 1
    case = load_case(a.case)
    if not case.profiles:
        print("case.profiles is required", file=sys.stderr)
        return 1
    profiles = read_profiles(case.base_dir / case.profiles)
    tpl = resolve_template(a.template or case.template)
    res = run(case, profiles, tpl)
    reg = check_run(case, res.rows)
    from .batch import rated_check
    rc = rated_check(case, {"profiles": profiles})
    out = write_outputs(res, a.out, reg, rc)
    _warn_rated(rc)
    s = res.summary()
    pkg = None
    if a.package is not None:
        from pathlib import Path

        from .package import run_case
        pkg = run_case(a.case, a.package or Path(a.out) / "package", a.scenario_id, a.template)
    print(json.dumps({"out": str(out), **({"package": pkg} if pkg else {}), "eens_mwh": s["eens_mwh"], "island_hours": s["island_hours"],
                      "max_balance_error_mw": s["max_balance_error_mw"],
                      "feasibility_violations": len(reg.violations),
                      "event_soc": [{k: x[k] for k in ("kind", "t_h", "soc_req", "soc_start", "margin", "status")}
                                    for x in s["event_soc"]]}, ensure_ascii=False))
    return 0 if pkg is None or pkg["passed"] else 1


def _warn_rated(rc: dict | None) -> None:
    """v0.20: curve maximum above the nameplate rating -> warning on stderr (the run goes on)."""
    for w in (rc or {}).get("warnings", []):
        print(f"warning: {w['element']} curve max {w['curve_max_mw']:.4g} MW in '{w['profile']}' exceeds the "
              f"nameplate rated {w['rated_mw']:.4g} MW (check AC/DC side, units; package self-check C04 will fail)",
              file=sys.stderr)


def _schema_cmd(a) -> int:
    from pathlib import Path

    from .schema import SCHEMAS, errors, load_schema
    if a.action == "dump":
        out = Path(a.out or ".")
        out.mkdir(parents=True, exist_ok=True)
        for name in SCHEMAS:
            (out / f"{name}.schema.json").write_text(
                json.dumps(load_schema(name), ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        print(json.dumps({"out": str(out), "schemas": list(SCHEMAS)}))
        return 0
    if not a.file:
        print(f"schema {a.action} needs a file", file=sys.stderr)
        return 2
    path = Path(a.file)
    raw = json.loads(path.read_text(encoding="utf-8-sig"))
    from .schema import guess_kind
    kind = a.kind or guess_kind(raw)
    if a.action == "migrate":
        from .schema import migrate
        if not a.out:
            print("schema migrate needs --out (the input file is never overwritten implicitly)", file=sys.stderr)
            return 2
        new, notes = migrate(raw, kind)
        Path(a.out).write_text(json.dumps(new, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        print(json.dumps({"in": str(path), "out": a.out, "kind": kind, "changes": notes,
                          "remaining_schema_errors": errors(new, kind)}, ensure_ascii=False, indent=1))
        return 0
    errs = errors(raw, kind)
    layer2 = None
    if not errs:   # layer 2: the cross-field rules the engine enforces (same entry as the panel, validation.py)
        from .validation import cross_field_check
        try:
            cross_field_check(kind, raw, path.parent)
        except (ValueError, OSError) as exc:
            layer2 = str(exc)
    ok = not errs and layer2 is None
    out = {"file": str(path), "kind": kind, "valid": ok, "schema_errors": errs, "cross_field_error": layer2}
    if kind == "case" and not errs:   # warning only: never changes valid / the exit code (v0.21 question 20)
        from .validation import profiles_check
        out["profiles_check"] = pc = profiles_check(raw, path.parent)
        if pc["status"] in ("short", "read_error"):
            print(f"warning: {pc['message']} (run will refuse this case)", file=sys.stderr)
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0 if ok else 1
