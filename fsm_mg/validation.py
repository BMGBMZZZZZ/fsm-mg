"""Layer-2 (cross-field) validation entry shared by `schema validate` (cli.py) and the panel (ui/api.py), so
both run exactly the same checks (docs/step1-design.md §10.3, §10.6).

Layer 1 (JSON Schema) is schema.error_details; layer 2 runs only once layer 1 passes.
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
        resolve_template(c.template)
        check_stacking(parse_events(c.events), c.max_device_events)
    elif kind == "template":
        from .templates import resolve_template
        resolve_template({k: v for k, v in raw.items() if not k.startswith("_")})   # = config.load_template_file
    elif kind == "batch":
        from .batch import enumerate_combinations
        enumerate_combinations(raw, Path(base_dir))
    else:
        raise ValueError(f"unknown kind {kind!r}")


def cross_field_details(exc: BaseException, kind: str, raw: dict) -> list[dict]:
    """[{message, pointers}] of a layer-2 error, pointers absolute in the document of `kind`."""
    from .templates import TemplateError
    det = getattr(exc, "details", None) or [{"message": str(exc), "pointers": []}]
    if kind == "case" and isinstance(exc, TemplateError):
        if isinstance(raw.get("template"), dict):        # inline template: pointers are relative to it
            det = [{**d, "pointers": ["/template" + p for p in d["pointers"]] or ["/template"]} for d in det]
        else:                                            # preset id or template.json: the reference itself
            det = [{**d, "pointers": ["/template"]} for d in det]
    return [{"message": d["message"], "pointers": list(d["pointers"])} for d in det]
