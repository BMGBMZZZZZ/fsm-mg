"""JSON Schema -> form model for the panel (v0.21, M8; docs/step1-design.md §10.6).

The panel never interprets the schema itself: this module expands it ($ref, oneOf, patternProperties,
nullable types) into a flat list of field descriptors, each with a widget type, and the browser only renders
them. Labels, units, defaults, ranges and enums are copied from the schema; nothing is added here.

Pointers: concrete JSON pointers, except '*' for an array index (events) and the gate keys, which are
expanded from the gate patterns (every action x {'', '@G', '@I'} the pattern accepts).

Widgets (the browser's renderer registry WIDGETS in static/app.js must cover all of them):
  number, integer, text, bool, select, multicheck, chain, oneof, event-list, gate-table, pu-or-symbol
"""
from __future__ import annotations

import re

from ..schema import CONTRACT_VERSION, load_schema

WIDGETS = ("number", "integer", "text", "bool", "select", "multicheck", "chain", "oneof", "event-list",
           "gate-table", "pu-or-symbol")
COMMENT_PATTERN = "^_"
_COPY = ("title", "description", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength",
         "pattern", "enum", "const")


class UnsupportedSchema(ValueError):
    pass


def _deref(root: dict, sch: dict) -> dict:
    """Resolve a local $ref; sibling keys of the $ref (title, default) override the target's."""
    while isinstance(sch, dict) and "$ref" in sch:
        node = root
        for part in sch["$ref"][2:].split("/"):
            node = node[part]
        sch = {**node, **{k: v for k, v in sch.items() if k != "$ref"}}
    return sch


def _types(sch: dict) -> list[str]:
    t = sch.get("type")
    return [] if t is None else t if isinstance(t, list) else [t]


def _base(sch: dict, pointer: str, key: str, group: str | None, required: bool) -> dict:
    d = {"pointer": pointer, "key": key, "group": group, "required": required}
    for k in _COPY:
        if k in sch:
            d[k] = sch[k]
    if "x-unit" in sch:
        d["unit"] = sch["x-unit"]
    if "default" in sch:
        d["has_default"] = True
        d["default"] = sch["default"]
    else:
        d["has_default"] = False
    d.setdefault("title", key)
    return d


class _Walker:
    def __init__(self, root: dict):
        self.root = root
        self.fields: list[dict] = []
        self.sections: list[dict] = []

    # -------------------------------------------------------------- objects
    def obj(self, sch: dict, pointer: str, group: str | None, title_key: str, variant: str | None = None,
            required: bool = False) -> None:
        sch = _deref(self.root, sch)
        group = sch.get("x-group", group)
        sec = {"pointer": pointer or "/", "key": title_key, "title": sch.get("title", title_key), "group": group,
               "description": sch.get("description"), "cross_field": sch.get("x-cross-field", []),
               "required": required, "required_fields": sch.get("required", []),
               "comments": COMMENT_PATTERN in sch.get("patternProperties", {})}
        if variant:
            sec["variant"] = variant
        self.sections.append(sec)
        req = set(sch.get("required", []))
        for key, sub in sch.get("properties", {}).items():
            self.prop(sub, f"{pointer}/{key}", key, group, key in req, variant)
        pats = {p: s for p, s in sch.get("patternProperties", {}).items() if p != COMMENT_PATTERN}
        if pats:
            raise UnsupportedSchema(f"{pointer}: patternProperties outside a gate block")

    # -------------------------------------------------------------- one property
    def prop(self, sch: dict, pointer: str, key: str, group: str | None, required: bool,
             variant: str | None = None) -> None:
        sch = _deref(self.root, sch)
        ts = _types(sch)
        add = self._add
        if "oneOf" in sch and any(_deref(self.root, b).get("type") == "object" for b in sch["oneOf"]):
            self.oneof(sch, pointer, key, group, required)
        elif "const" in sch and key == "kind":
            add(_base(sch, pointer, key, group, required), "select", variant, enum=[sch["const"]])
        elif "oneOf" in sch or "anyOf" in sch and not self._pu_or_symbol(sch):
            raise UnsupportedSchema(f"{pointer}: oneOf / anyOf of this shape")
        elif "anyOf" in sch:
            num, sym = self._pu_or_symbol(sch)
            d = _base(sch, pointer, key, group, required)
            d.update({k: num[k] for k in ("minimum", "maximum") if k in num})
            d["symbols"] = sym["enum"]
            add(d, "pu-or-symbol", variant)
        elif "enum" in sch:
            add(_base(sch, pointer, key, group, required), "select", variant, nullable=None in sch["enum"])
        elif ts and set(ts) - {"null"} == {"object"} or ("properties" in sch and not ts):
            if "patternProperties" in sch and set(sch["patternProperties"]) - {COMMENT_PATTERN}:
                self.gate(sch, pointer, key, group, required)
            else:
                self.obj(sch, pointer, group, key, variant, required)
        elif "array" in ts:
            self.array(sch, pointer, key, group, required, variant)
        elif set(ts) - {"null"} in ({"number"}, {"integer"}, {"boolean"}, {"string"}):
            w = {"number": "number", "integer": "integer", "boolean": "bool", "string": "text"}[
                (set(ts) - {"null"}).pop()]
            add(_base(sch, pointer, key, group, required), w, variant, nullable="null" in ts)
        else:
            raise UnsupportedSchema(f"{pointer}: no widget for {sch}")

    def _add(self, d: dict, widget: str, variant: str | None, **extra) -> None:
        d["widget"] = widget
        d.setdefault("nullable", False)
        if variant:
            d["variant"] = variant
        d.update({k: v for k, v in extra.items() if v is not None})
        self.fields.append(d)

    def _pu_or_symbol(self, sch: dict):
        br = [_deref(self.root, b) for b in sch.get("anyOf", [])]
        num = next((b for b in br if b.get("type") == "number"), None)
        sym = next((b for b in br if "enum" in b), None)
        return (num, sym) if len(br) == 2 and num and sym else None

    # -------------------------------------------------------------- arrays
    def array(self, sch: dict, pointer: str, key: str, group, required: bool, variant) -> None:
        items = _deref(self.root, sch.get("items", {}))
        d = _base(sch, pointer, key, group, required)
        if "enum" in items and sch.get("uniqueItems"):
            d["options"] = items["enum"]
            self._add(d, "chain" if sch.get("x-ordered") else "multicheck", variant)
        elif "oneOf" in items:
            variants = []
            for b in items["oneOf"]:
                b = _deref(self.root, b)
                kind = b.get("properties", {}).get("kind", {}).get("const")
                if kind is None:
                    raise UnsupportedSchema(f"{pointer}: array of oneOf without a kind discriminator")
                variants.append({"kind": kind, "title": b.get("title", kind), "required": b.get("required", [])})
                self.obj(b, f"{pointer}/*", group, kind, variant=kind)
            d["variants"] = variants
            d["cross_field"] = items.get("x-cross-field", [])
            d["item_title"] = items.get("title")
            self._add(d, "event-list", variant)
        else:
            raise UnsupportedSchema(f"{pointer}: array items of this shape")

    # -------------------------------------------------------------- oneOf (template: preset | file | inline)
    def oneof(self, sch: dict, pointer: str, key: str, group, required: bool) -> None:
        d = _base(sch, pointer, key, group, required)
        opts = []
        for b in sch["oneOf"]:
            b = _deref(self.root, b)
            if "enum" in b:
                opts.append({"type": "enum", "title": b.get("title"), "values": b["enum"]})
            elif b.get("type") == "string":
                opts.append({"type": "string", "title": b.get("title"), "pattern": b.get("pattern")})
            elif b.get("type") == "object":
                opts.append({"type": "object", "title": b.get("title"), "prefix": pointer})
                self.obj(b, pointer, group or key, key)
            else:
                raise UnsupportedSchema(f"{pointer}: oneOf branch {b}")
        d["options"] = opts
        self._add(d, "oneof", None)

    # -------------------------------------------------------------- gate (patternProperties)
    def gate(self, sch: dict, pointer: str, key: str, group, required: bool) -> None:
        d = _base(sch, pointer, key, group, required)
        actions = sorted({a for f in self.fields if f["widget"] == "chain"
                          and f["pointer"].startswith(pointer.rsplit("/", 1)[0]) for a in f["options"]})
        entries = []
        for pat, sub in sch["patternProperties"].items():
            if pat == COMMENT_PATTERN:
                continue
            sub = _deref(self.root, sub)
            keys = [a + s for a in actions for s in ("", "@G", "@I") if re.search(pat, a + s)]
            if not keys:
                raise UnsupportedSchema(f"{pointer}: gate pattern {pat} matches no action")
            (fname, fsch), = sub["properties"].items()
            entries.append({"pattern": pat, "title": sub.get("title"), "keys": keys, "field": fname})
            for k in keys:
                self.prop(fsch, f"{pointer}/{k}/{fname}", fname, group, False)
                self.fields[-1]["title"] = f"{sub.get('title', k)}（{k}）"
        d["entries"] = entries
        self._add(d, "gate-table", None)


def form_model(kind: str) -> dict:
    """Form model of the case or template schema (batch: not in the first version)."""
    if kind not in ("case", "template"):
        raise KeyError(kind)
    sch = load_schema(kind)
    w = _Walker(sch)
    w.obj(sch, "", None, kind)
    return {"kind": kind, "contract_version": CONTRACT_VERSION, "title": sch.get("title") or sch.get("x-title"),
            "widgets": list(WIDGETS), "sections": w.sections, "fields": w.fields}
