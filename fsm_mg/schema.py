"""Front-end panel contract (M6): JSON Schemas for case.json and template.json, and a small
dependency-free validator for the subset of JSON Schema 2020-12 the schemas use.

Two layers (docs/step1-design.md §10.3):
  1. Schema  : per-field type / range / enum / required / unknown keys, per event kind required
               fields. What a front-end form can check while the user types.
  2. Python  : cross-field rules (soc_min < soc_max, start_soc < stop_soc, chain order of
               bess.charge_from_grid, stacking of events, ...) in config.validate_case,
               templates.validate_template, events.check_stacking. The schemas list these rules
               in "x-cross-field" so the panel can show them, but do not enforce them.

Supported keywords: $ref (local "#/$defs/..."), type, enum, const, properties, required,
additionalProperties, patternProperties, items, minItems, maxItems, uniqueItems, minimum,
maximum, exclusiveMinimum, exclusiveMaximum, minLength, pattern, allOf, anyOf, oneOf, not,
if / then / else. Annotations (title, description, default, x-*) are ignored.
"""
from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path

SCHEMA_DIR = Path(__file__).with_name("schemas")
SCHEMAS = ("case", "template", "batch")


class SchemaError(ValueError):
    def __init__(self, errors: list[str]):
        super().__init__("; ".join(errors))
        self.errors = errors


@lru_cache(maxsize=None)
def load_schema(name: str) -> dict:
    if name not in SCHEMAS:
        raise KeyError(f"unknown schema {name!r}; known: {SCHEMAS}")
    return json.loads((SCHEMA_DIR / f"{name}.schema.json").read_text(encoding="utf-8"))


_TYPES = {
    "object": lambda v: isinstance(v, dict),
    "array": lambda v: isinstance(v, list),
    "string": lambda v: isinstance(v, str),
    "boolean": lambda v: isinstance(v, bool),
    "null": lambda v: v is None,
    "integer": lambda v: (isinstance(v, int) and not isinstance(v, bool))
    or (isinstance(v, float) and v.is_integer()),
    "number": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool),
}


def _resolve(root: dict, ref: str) -> dict:
    if not ref.startswith("#/"):
        raise ValueError(f"only local $ref supported: {ref}")
    node = root
    for part in ref[2:].split("/"):
        node = node[part]
    return node


def _errors(inst, sch: dict, root: dict, path: str) -> list[str]:
    if sch is True or sch == {}:
        return []
    if sch is False:
        return [f"{path or '/'}: not allowed"]
    if "$ref" in sch:
        errs = _errors(inst, _resolve(root, sch["$ref"]), root, path)
        rest = {k: v for k, v in sch.items() if k != "$ref"}
        return errs + (_errors(inst, rest, root, path) if rest else [])
    p = path or "/"
    if "type" in sch:
        types = sch["type"] if isinstance(sch["type"], list) else [sch["type"]]
        if not any(_TYPES[t](inst) for t in types):
            return [f"{p}: expected {' or '.join(types)}, got {json.dumps(inst, ensure_ascii=False)}"]
    out: list[str] = []
    if "const" in sch and inst != sch["const"]:
        out.append(f"{p}: must be {json.dumps(sch['const'])}")
    if "enum" in sch and inst not in sch["enum"]:
        out.append(f"{p}: {json.dumps(inst, ensure_ascii=False)} not one of {sch['enum']}")
    if _TYPES["number"](inst):
        if "minimum" in sch and inst < sch["minimum"]:
            out.append(f"{p}: {inst} < minimum {sch['minimum']}")
        if "maximum" in sch and inst > sch["maximum"]:
            out.append(f"{p}: {inst} > maximum {sch['maximum']}")
        if "exclusiveMinimum" in sch and inst <= sch["exclusiveMinimum"]:
            out.append(f"{p}: {inst} <= exclusiveMinimum {sch['exclusiveMinimum']}")
        if "exclusiveMaximum" in sch and inst >= sch["exclusiveMaximum"]:
            out.append(f"{p}: {inst} >= exclusiveMaximum {sch['exclusiveMaximum']}")
    if isinstance(inst, str):
        if "minLength" in sch and len(inst) < sch["minLength"]:
            out.append(f"{p}: shorter than {sch['minLength']}")
        if "pattern" in sch and not re.search(sch["pattern"], inst):
            out.append(f"{p}: {inst!r} does not match {sch['pattern']}")
    if isinstance(inst, dict):
        for k in sch.get("required", []):
            if k not in inst:
                out.append(f"{p}: missing required {k!r}")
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
                    out.append(f"{p}: unknown key {k!r}")
                else:
                    out += _errors(v, ap, root, sub)
    if isinstance(inst, list):
        if "minItems" in sch and len(inst) < sch["minItems"]:
            out.append(f"{p}: fewer than {sch['minItems']} items")
        if "maxItems" in sch and len(inst) > sch["maxItems"]:
            out.append(f"{p}: more than {sch['maxItems']} items")
        if sch.get("uniqueItems"):
            seen = [json.dumps(x, sort_keys=True) for x in inst]
            if len(set(seen)) != len(seen):
                out.append(f"{p}: items must be unique")
        if "items" in sch:
            for i, v in enumerate(inst):
                out += _errors(v, sch["items"], root, f"{path}/{i}")
    for s in sch.get("allOf", []):
        out += _errors(inst, s, root, path)
    if "anyOf" in sch:
        branch = [_errors(inst, s, root, path) for s in sch["anyOf"]]
        if all(branch):
            out.append(f"{p}: matches none of anyOf ({min(branch, key=len)[0]})")
    if "oneOf" in sch:
        branch = [_errors(inst, s, root, path) for s in sch["oneOf"]]
        ok = sum(1 for b in branch if not b)
        if ok == 0:
            out.append(f"{p}: matches none of oneOf ({min(branch, key=len)[0]})")
        elif ok > 1:
            out.append(f"{p}: matches {ok} branches of oneOf")
    if "not" in sch and not _errors(inst, sch["not"], root, path):
        out.append(f"{p}: matches a forbidden schema")
    if "if" in sch:
        if not _errors(inst, sch["if"], root, path):
            out += _errors(inst, sch.get("then", {}), root, path)
        else:
            out += _errors(inst, sch.get("else", {}), root, path)
    return out


def errors(instance, name_or_schema) -> list[str]:
    """All schema violations of `instance` as 'json/pointer: message' strings (empty = valid)."""
    sch = load_schema(name_or_schema) if isinstance(name_or_schema, str) else name_or_schema
    return _errors(instance, sch, sch, "")


def validate(instance, name_or_schema) -> None:
    errs = errors(instance, name_or_schema)
    if errs:
        raise SchemaError(errs)


def defaults(name: str, section: str | None = None) -> dict:
    """Schema defaults of one object section (for the panel's initial values and the drift test)."""
    sch = load_schema(name)
    node = sch if section is None else _resolve(sch, sch["properties"][section]["$ref"]) \
        if "$ref" in sch["properties"][section] else sch["properties"][section]
    return {k: v["default"] for k, v in node.get("properties", {}).items() if "default" in v}
