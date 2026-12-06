"""Layer-2 (cross-field) validation entry shared by `schema validate` (cli.py) and the panel (ui/api.py), so
both run exactly the same checks (docs/step1-design.md §10.3, §10.6).

Layer 1 (JSON Schema) is schema.error_details; layer 2 runs only once layer 1 passes.

v0.21 question 20 (decided): of the two checks engine.run used to make on its own,
  - cycle_charging needs bess.charge in I.surplus -> layer-2 ERROR (cycle_charging_check, here and in run);
  - profiles rows >= horizon steps                -> WARNING only (profiles_check), never blocks a save:
    the profiles file is external and is often produced after the case. engine.run still refuses to run.
"""
from __future__ import annotations

from pathlib import Path


def cross_field_check(kind: str, raw: dict, base_dir: Path | str) -> None:
    """Raise ValueError / OSError on the first failing cross-field rule (the engine's own checks)."""
    if kind == "case":
        from .config import case_from_dict
        from .events import check_stacking, parse_events
        from .templates import resolve_template
        c = case_from_dict(raw, base_dir)
        cycle_charging_check(c, resolve_template(c.template))
        check_stacking(parse_events(c.events), c.max_device_events)
    elif kind == "template":
        from .templates import resolve_template
        resolve_template({k: v for k, v in raw.items() if not k.startswith("_")})   # = config.load_template_file
    elif kind == "batch":
        from .batch import enumerate_combinations
        enumerate_combinations(raw, Path(base_dir))
    else:
        raise ValueError(f"unknown kind {kind!r}")


def cycle_charging_check(case, tpl) -> None:
    """Island cycle_charging runs the committed gen above the load to charge the BESS; without bess.charge in
    I.surplus that surplus has nowhere to go and the gen output is curtailed against RE. Pointers are case
    pointers (/template/... is mapped to /template for a preset id or file in cross_field_details)."""
    from .config import ConfigError
    if (tpl.gen_policy_I or case.gen.policy_I) == "cycle_charging" and case.gen.n_duty + case.gen.n_standby > 0 \
            and "bess.charge" not in tpl.actions("I", "surplus"):
        msg = (f"template {tpl.id!r}: cycle_charging needs bess.charge in I.surplus "
               "(otherwise the committed gen output is curtailed against RE)")
        src = "/template/gen_policy_I" if tpl.gen_policy_I else "/gen/policy_I"
        raise ConfigError(msg, [{"message": msg, "pointers": [src, "/template/chain/I/surplus", "/gen/n_duty"]}])


def horizon_steps(case) -> int:
    return int(round(case.horizon.hours / case.horizon.step_h))


def profiles_short_message(rows: int, case) -> str:
    """The text engine.run raises with (and profiles_check warns with)."""
    dt = case.horizon.step_h
    return f"profiles have {rows} rows, horizon needs {horizon_steps(case)} ({case.horizon.hours:g} h at step {dt:g} h)"


def profiles_check(raw: dict, base_dir: Path | str, root: Path | None = None, reader=None) -> dict:
    """Warning-level check: does case.profiles have at least the horizon's number of rows?

    status: ok | short (warning) | no_profiles (batch base cases get their profiles from the weather file) |
            outside_dir (panel: not read) | read_error | not_checked (the case itself does not load).
    Rows beyond the horizon are ignored by the engine, so only "fewer" is reported.
    """
    from .config import ConfigError, case_from_dict
    from .io import read_profiles
    try:
        case = case_from_dict(raw, base_dir)
    except (ValueError, OSError) as exc:
        return {"status": "not_checked", "message": f"case 未通过加载，未核对曲线行数（{exc}）"}
    need = horizon_steps(case)
    if not case.profiles:
        return {"status": "no_profiles", "needed": need,
                "message": "未指定 profiles（批量计算由气象数据生成曲线），未核对行数"}
    p = (Path(base_dir) / case.profiles).resolve()
    if root is not None:
        from .ui.jsonio import inside
        if not inside(root, p):
            return {"status": "outside_dir", "needed": need,
                    "message": f"profiles 在项目目录之外（{case.profiles}），未读取，未核对行数"}
    try:
        n = len((reader or read_profiles)(p))
    except (OSError, ValueError, ConfigError) as exc:
        return {"status": "read_error", "needed": need, "message": f"profiles 读取失败：{exc}",
                "pointers": ["/profiles"]}
    if n < need:
        return {"status": "short", "rows": n, "needed": need, "message": profiles_short_message(n, case),
                "pointers": ["/profiles", "/horizon/hours"]}
    return {"status": "ok", "rows": n, "needed": need}


def cross_field_details(exc: BaseException, kind: str, raw: dict) -> list[dict]:
    """[{message, pointers}] of a layer-2 error, pointers absolute in the document of `kind`."""
    from .templates import TemplateError
    det = getattr(exc, "details", None) or [{"message": str(exc), "pointers": []}]
    if kind == "case" and isinstance(exc, TemplateError):
        if isinstance(raw.get("template"), dict):        # inline template: pointers are relative to it
            det = [{**d, "pointers": ["/template" + p for p in d["pointers"]] or ["/template"]} for d in det]
        else:                                            # preset id or template.json: the reference itself
            det = [{**d, "pointers": ["/template"]} for d in det]
    elif kind == "case" and not isinstance(raw.get("template"), dict):   # case pointers into a referenced template
        det = [{**d, "pointers": list(dict.fromkeys("/template" if p.startswith("/template/") else p
                                                     for p in d["pointers"]))} for d in det]
    return [{"message": d["message"], "pointers": list(d["pointers"])} for d in det]
