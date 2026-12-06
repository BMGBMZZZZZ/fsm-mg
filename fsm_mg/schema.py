"""Front-end panel contract (M6): JSON Schemas for case.json, template.json and batch.json, and a
small dependency-free validator for the subset of JSON Schema 2020-12 the schemas use.

Two layers (docs/step1-design.md §10.3):
  1. Schema  : per-field type / range / enum / required / unknown keys, per event kind required
               fields. What a front-end form can check while the user types.
  2. Python  : cross-field rules (soc_min < soc_max, start_soc < stop_soc, chain order of
               bess.charge_from_grid, stacking of events, ...) in config.validate_case,
               templates.validate_template, events.check_stacking. The schemas list these rules
               in "x-cross-field" so the panel can show them, but do not enforce them.

Strict by design (unknown keys are errors). v0.8 safeguards around the strictness (§10.4):
  - contract version `schema_version` (optional; a newer version than this program is refused
    with a clear message instead of a list of unknown keys);
  - retired keys get a migration hint, and `migrate()` rewrites them;
  - non-finite numbers (NaN, Infinity; Python's json accepts them) are rejected;
  - oneOf errors are reported for the branch the instance was meant for (same `kind`, same type);
  - every error carries the JSON pointer and the field's title (`error_details`).

Supported keywords: $ref (local "#/$defs/..."), type, enum, const, properties, required,
additionalProperties, patternProperties, items, minItems, maxItems, uniqueItems, minimum,
maximum, exclusiveMinimum, exclusiveMaximum, minLength, pattern, allOf, anyOf, oneOf, not,
if / then / else. Annotations (title, description, default, x-*) are ignored.
"""
from __future__ import annotations

import copy
import json
import math
import re
from functools import lru_cache
from pathlib import Path

SCHEMA_DIR = Path(__file__).with_name("schemas")
SCHEMAS = ("case", "template", "batch")
CONTRACT_VERSION = 2     # v0.20: batch pxx_pick default nearest -> outward (§10.3)

# retired keys: (schema, parent pointer, key) -> (since, hint, migration(value) -> {new_key: new_value})
RETIRED = {
    ("case", "/blackstart", "k16_after_m11"): (
        "v0.7", "改用 blackstart.k16_mode（true → \"simple\"，false → \"off\"；默认 \"lookahead\"）",
        lambda v: {"k16_mode": "simple" if v else "off"}),
    ("batch", "/package", "rated_mw"): (
        "v0.20", "额定功率改为铭牌值，在 case.json 的 rated 中填写（pv_mw 交流侧、wt_mw、load_imp_mw、load_non_mw）",
        lambda v: {}),
}

# required fields without a default: the error carries the field's description as a hint
REQUIRED_HINT = {"grid_available_during"}


class SchemaError(ValueError):
    def __init__(self, errors: list[str]):
        super().__init__("; ".join(errors))
        self.errors = errors


@lru_cache(maxsize=None)
def load_schema(name: str) -> dict:
    if name not in SCHEMAS:
        raise KeyError(f"unknown schema {name!r}; known: {SCHEMAS}")
    return json.loads((SCHEMA_DIR / f"{name}.schema.json").read_text(encoding="utf-8"))


def _is_num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _canon(v):
    """JSON-Schema equality key: booleans are not numbers (true != 1), 1 and 1.0 are equal, objects by key."""
    if isinstance(v, bool):
        return ("bool", v)
    if _is_num(v):
        return ("num", float(v))
    if isinstance(v, list):
        return ("arr", tuple(_canon(x) for x in v))
    if isinstance(v, dict):
        return ("obj", tuple(sorted((k, _canon(x)) for k, x in v.items())))
    return (type(v).__name__, v)


def json_equal(a, b) -> bool:
    return _canon(a) == _canon(b)


_TYPES = {
    "object": lambda v: isinstance(v, dict),
    "array": lambda v: isinstance(v, list),
    "string": lambda v: isinstance(v, str),
    "boolean": lambda v: isinstance(v, bool),
    "null": lambda v: v is None,
    "integer": lambda v: (isinstance(v, int) and not isinstance(v, bool))
    or (isinstance(v, float) and v.is_integer()),
    "number": _is_num,
}


def _resolve(root: dict, ref: str) -> dict:
    if not ref.startswith("#/"):
        raise ValueError(f"only local $ref supported: {ref}")
    node = root
    for part in ref[2:].split("/"):
        node = node[part]
    return node


def _deref(sch, root):
    while isinstance(sch, dict) and "$ref" in sch and len(sch) == 1:
        sch = _resolve(root, sch["$ref"])
    return sch


def _err(path: str, msg: str, sch) -> dict:
    title = sch.get("title") if isinstance(sch, dict) else None
    return {"pointer": path or "/", "message": msg, "title": title}


def _pick_branch(inst, branches: list[dict], root: dict) -> list[int]:
    """Indices of the oneOf / anyOf branches the instance was meant for: same `kind` const if
    the branches are discriminated by kind, else branches whose declared type matches."""
    bs = [_deref(b, root) for b in branches]
    if isinstance(inst, dict) and "kind" in inst:
        hit = [i for i, b in enumerate(bs) if isinstance(b, dict)
               and b.get("properties", {}).get("kind", {}).get("const") == inst["kind"]]
        if hit:
            return hit
    typed = []
    for i, b in enumerate(bs):
        t = b.get("type") if isinstance(b, dict) else None
        if t is None and isinstance(b, dict) and "enum" in b:
            t = sorted({_json_type(x) for x in b["enum"]})
        if t is None:
            continue
        ts = t if isinstance(t, list) else [t]
        if any(_TYPES[x](inst) for x in ts):
            typed.append(i)
    return typed


def _json_type(x) -> str:
    return ("null" if x is None else "boolean" if isinstance(x, bool) else "number" if _is_num(x)
            else "string" if isinstance(x, str) else "array" if isinstance(x, list) else "object")


def _errors(inst, sch, root: dict, path: str) -> list[dict]:
    if sch is True or sch == {}:
        return []
    if sch is False:
        return [_err(path, "not allowed", None)]
    if "$ref" in sch:
        target = _resolve(root, sch["$ref"])
        errs = _errors(inst, target, root, path)
        rest = {k: v for k, v in sch.items() if k != "$ref"}
        if rest:
            errs += _errors(inst, rest, root, path)
        if sch.get("title"):
            for e in errs:
                if e["pointer"] == (path or "/") and not e["title"]:
                    e["title"] = sch["title"]
        return errs
    p = path or "/"
    if _is_num(inst) and not math.isfinite(inst):
        return [_err(path, f"non-finite number {inst} (NaN / Infinity not allowed)", sch)]
    if "type" in sch:
        types = sch["type"] if isinstance(sch["type"], list) else [sch["type"]]
        if not any(_TYPES[t](inst) for t in types):
            return [_err(path, f"expected {' or '.join(types)}, got {json.dumps(inst, ensure_ascii=False)}", sch)]
    out: list[dict] = []
    if "const" in sch and not json_equal(inst, sch["const"]):
        out.append(_err(path, f"must be {json.dumps(sch['const'], ensure_ascii=False)}", sch))
    if "enum" in sch and not any(json_equal(inst, x) for x in sch["enum"]):
        out.append(_err(path, f"{json.dumps(inst, ensure_ascii=False)} not one of "
                              f"{json.dumps(sch['enum'], ensure_ascii=False)}", sch))
    if _is_num(inst):
        if "minimum" in sch and inst < sch["minimum"]:
            out.append(_err(path, f"{inst} < minimum {sch['minimum']}", sch))
        if "maximum" in sch and inst > sch["maximum"]:
            out.append(_err(path, f"{inst} > maximum {sch['maximum']}", sch))
        if "exclusiveMinimum" in sch and inst <= sch["exclusiveMinimum"]:
            out.append(_err(path, f"{inst} <= exclusiveMinimum {sch['exclusiveMinimum']}", sch))
        if "exclusiveMaximum" in sch and inst >= sch["exclusiveMaximum"]:
            out.append(_err(path, f"{inst} >= exclusiveMaximum {sch['exclusiveMaximum']}", sch))
    if isinstance(inst, str):
        if "minLength" in sch and len(inst) < sch["minLength"]:
            out.append(_err(path, f"shorter than {sch['minLength']}", sch))
        if "pattern" in sch and not re.search(sch["pattern"], inst):
            out.append(_err(path, f"{inst!r} does not match {sch['pattern']}", sch))
    if isinstance(inst, dict):
        for k in sch.get("required", []):
            if k not in inst:
                hint = (sch.get("properties", {}).get(k) or {}).get("description")
                msg = f"missing required {k!r}" + (f"（{hint}）" if hint and k in REQUIRED_HINT else "")
                out.append(_err(path, msg, sch))
        props = sch.get("properties", {})
        pats = sch.get("patternProperties", {})
        for k, v in inst.items():
            sub = f"{path}/{k}"
            matched = False
            if k in props:
                matched = True
                out += _errors(v, props[k], root, sub)
            for pat, ps in pats.items():
                if re.search(pat, k):
                    matched = True
                    out += _errors(v, ps, root, sub)
            if not matched and "additionalProperties" in sch:
                ap = sch["additionalProperties"]
                if ap is False:
                    out.append(_err(path, f"unknown key {k!r}", sch))
                else:
                    out += _errors(v, ap, root, sub)
    if isinstance(inst, list):
        if "minItems" in sch and len(inst) < sch["minItems"]:
            out.append(_err(path, f"fewer than {sch['minItems']} items", sch))
        if "maxItems" in sch and len(inst) > sch["maxItems"]:
            out.append(_err(path, f"more than {sch['maxItems']} items", sch))
        if sch.get("uniqueItems"):
            seen = [_canon(x) for x in inst]
            if len(set(seen)) != len(seen):
                out.append(_err(path, "items must be unique", sch))
        if "items" in sch:
            for i, v in enumerate(inst):
                out += _errors(v, sch["items"], root, f"{path}/{i}")
    for s in sch.get("allOf", []):
        out += _errors(inst, s, root, path)
    for key in ("anyOf", "oneOf"):
        if key not in sch:
            continue
        branch = [_errors(inst, s, root, path) for s in sch[key]]
        ok = sum(1 for b in branch if not b)
        if ok == 0:
            meant = _pick_branch(inst, sch[key], root)
            if len(meant) == 1:      # the branch the user meant: report its errors in full
                out += branch[meant[0]]
            else:
                best = min((branch[i] for i in (meant or range(len(branch)))), key=len)
                out.append(_err(path, f"matches none of {key} (closest: {best[0]['pointer']}: "
                                      f"{best[0]['message']})", sch))
        elif key == "oneOf" and ok > 1:
            out.append(_err(path, f"matches {ok} branches of oneOf", sch))
    if "not" in sch and not _errors(inst, sch["not"], root, path):
        out.append(_err(path, "matches a forbidden schema", sch))
    if "if" in sch:
        if not _errors(inst, sch["if"], root, path):
            out += _errors(inst, sch.get("then", {}), root, path)
        else:
            out += _errors(inst, sch.get("else", {}), root, path)
    return out


def _schema_name(name_or_schema) -> str | None:
    if isinstance(name_or_schema, str):
        return name_or_schema
    sid = name_or_schema.get("$id", "") if isinstance(name_or_schema, dict) else ""
    return next((n for n in SCHEMAS if sid.endswith(f"/{n}.schema.json")), None)


def error_details(instance, name_or_schema) -> list[dict]:
    """Schema violations as {pointer, message, title} (title = the field's label for the panel)."""
    sch = load_schema(name_or_schema) if isinstance(name_or_schema, str) else name_or_schema
    name = _schema_name(name_or_schema)
    if isinstance(instance, dict):
        v = instance.get("schema_version")
        if isinstance(v, int) and not isinstance(v, bool) and v > CONTRACT_VERSION:
            return [{"pointer": "/schema_version", "title": "契约版本",
                     "message": f"file is for contract version {v}, this program supports up to "
                                f"{CONTRACT_VERSION}; update fsm-mg"}]
    out = _errors(instance, sch, sch, "")
    for e in out:   # retired keys: replace 'unknown key' by a migration hint
        m = re.fullmatch(r"unknown key '(.+)'", e["message"])
        hit = m and RETIRED.get((name, e["pointer"], m.group(1)))
        if hit:
            e["message"] = (f"retired key {m.group(1)!r} (since {hit[0]}): {hit[1]}; "
                            f"run: python -m fsm_mg schema migrate <file>")
    return out


def errors(instance, name_or_schema) -> list[str]:
    """All schema violations of `instance` as 'json/pointer: message' strings (empty = valid)."""
    return [f"{e['pointer']}: {e['message']}" for e in error_details(instance, name_or_schema)]


def validate(instance, name_or_schema) -> None:
    errs = errors(instance, name_or_schema)
    if errs:
        raise SchemaError(errs)


def guess_kind(raw) -> str:
    """case / template / batch from the content (the rule of `schema validate` without --kind)."""
    if not isinstance(raw, dict):
        return "case"
    return "batch" if "case" in raw and "bess" not in raw else "template" if "chain" in raw else "case"


def migrate(instance: dict, name: str = "case") -> tuple[dict, list[str]]:
    """Rewrite retired keys to their replacements. Returns (new instance, notes). An explicit
    new key already present wins over the migrated value."""
    out = copy.deepcopy(instance)
    notes = []
    for (sname, parent, key), (since, hint, fn) in RETIRED.items():
        if sname != name:
            continue
        node = out
        for part in [x for x in parent.split("/") if x]:
            node = node.get(part) if isinstance(node, dict) else None
        if isinstance(node, dict) and key in node:
            val = node.pop(key)
            new = fn(val)
            if not new:
                notes.append(f"{parent}/{key} removed: {hint}")
            for nk, nv in new.items():
                if nk in node:
                    notes.append(f"{parent}/{key} dropped: {parent}/{nk} already set")
                else:
                    node[nk] = nv
                    notes.append(f"{parent}/{key} = {json.dumps(val)} -> {parent}/{nk} = {json.dumps(nv)}")
    if name == "batch" and out.get("schema_version") == 1:
        # contract 1 -> 2: the pxx_pick default changed; write the old rule explicitly so results stay the same
        if "pxx_pick" not in out:
            out["pxx_pick"] = "nearest"
            notes.append('/pxx_pick = "nearest" written (contract 1 default; contract 2 default is "outward")')
        out["schema_version"] = 2
        notes.append("/schema_version = 1 -> 2")
    return out, notes


def defaults(name: str, section: str | None = None) -> dict:
    """Schema defaults of one object section (for the panel's initial values and the drift test)."""
    sch = load_schema(name)
    node = sch if section is None else _resolve(sch, sch["properties"][section]["$ref"]) \
        if "$ref" in sch["properties"][section] else sch["properties"][section]
    return {k: v["default"] for k, v in node.get("properties", {}).items() if "default" in v}
