"""Panel API as plain functions (v0.21, M8; docs/step1-design.md §10.6). server.py only routes HTTP to these;
tests call them directly. Every rule is the engine's own: schema.error_details (layer 1),
validation.cross_field_check (layer 2, = `schema validate`), batch.rated_check, schema.migrate.
"""
from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

from .. import __version__
from ..schema import CONTRACT_VERSION, SCHEMAS, error_details, guess_kind, load_schema, migrate
from . import jsonio
from .formmodel import form_model

EDITABLE_KINDS = ("case", "template")
DRAFT_SUFFIX = ".draft.json"
SKIP_DIRS = {".git", "__pycache__", "node_modules", ".venv", "venv", ".pytest_cache"}
MAX_FILES = 2000
MAX_LIST_BYTES = 2 << 20


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, **extra):
        super().__init__(message)
        self.status, self.code, self.extra = status, code, extra

    def body(self) -> dict:
        return {"error": self.code, "message": str(self), **self.extra}


def _root(root) -> Path:
    """The project directory resolved (Windows 8.3 short names, macOS /var -> /private/var, symbolic links), so
    that it compares equal with the resolved paths inside it."""
    return Path(root).resolve()


def _resolve(root: Path, rel, must_exist: bool = True) -> Path:
    try:
        return jsonio.resolve(root, rel, must_exist)
    except jsonio.PathError as exc:
        raise ApiError(exc.status, "forbidden" if exc.status == 403 else "bad_path" if exc.status == 400
                       else "not_found", str(exc)) from None


# ------------------------------------------------------------------ static data
def version(root: Path) -> dict:
    return {"program": __version__, "contract_version": CONTRACT_VERSION, "dir": str(root),
            "editable_kinds": list(EDITABLE_KINDS), "draft_suffix": DRAFT_SUFFIX}


def schema(kind: str) -> dict:
    if kind not in SCHEMAS:
        raise ApiError(404, "not_found", f"unknown schema {kind!r}; known: {list(SCHEMAS)}")
    return load_schema(kind)


def form(kind: str) -> dict:
    if kind not in EDITABLE_KINDS:
        raise ApiError(404, "not_found", f"no form for {kind!r} in this version (editable: {list(EDITABLE_KINDS)})")
    return form_model(kind)


def defaults(kind: str, section: str | None = None) -> dict:
    from ..schema import defaults as _defaults
    if kind not in SCHEMAS:
        raise ApiError(404, "not_found", f"unknown schema {kind!r}")
    try:
        return _defaults(kind, section)
    except KeyError:
        raise ApiError(404, "not_found", f"unknown section {section!r} of {kind}") from None


def presets() -> list[dict]:
    from ..templates import PRESETS
    return [{"id": t.id, "chain": t.chain, "gate": t.gate, "gen_policy_I": t.gen_policy_I} for t in PRESETS.values()]


def fsm(root: Path, case_rel: str | None = None) -> dict:
    root = _root(root)
    from ..fsmexport import export
    if not case_rel:
        return export()
    doc, _, _ = _read(_resolve(root, case_rel))
    rules = doc.get("disabled_rules", []) if isinstance(doc, dict) else []
    return export(rules if isinstance(rules, list) else [])


# ------------------------------------------------------------------ files
def _read(p: Path):
    try:
        return jsonio.read_json(p)
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise ApiError(422, "parse_error", f"{p.name}: {exc}") from None


def _package_dir(p: Path) -> bool:
    """A balance-output.v1 package directory (written by `package` / `batch`): never edited here."""
    return (p.parent / "manifest.json").is_file() and (p.parent / "elements.json").is_file()


def official_of(rel: str) -> str:
    return rel[: -len(DRAFT_SUFFIX)] + ".json" if rel.endswith(DRAFT_SUFFIX) else rel


def draft_of(rel: str) -> str:
    return official_of(rel)[: -len(".json")] + DRAFT_SUFFIX


def _classify(p: Path, doc) -> tuple[str | None, bool, str | None]:
    """(kind, editable, reason_if_readonly)."""
    if _package_dir(p):
        return None, False, "交付包目录中的文件（只读）"
    if not isinstance(doc, dict):
        return None, False, "不是 JSON 对象"
    from ..package import SCHEMA as PACKAGE_SPEC
    if doc.get("schema") == PACKAGE_SPEC:
        return None, False, "交付包导出规格（package 命令的输入；第一版不编辑）"
    looks = any(k in doc for k in ("bess", "grid", "rated", "chain", "case")) or (
        "template" in doc and "events" in doc)
    if not looks:
        return None, False, "不是 case / template / batch 文件"
    kind = guess_kind(doc)
    if kind == "batch":
        return kind, False, "第一版不编辑 batch.json（只读查看与校验）"
    return kind, True, None


def list_files(root: Path) -> list[dict]:
    root = _root(root)
    out = []
    for p in sorted(root.rglob("*.json")):
        rel_parts = p.relative_to(root).parts
        if any(x in SKIP_DIRS or x.startswith(".") for x in rel_parts[:-1]) or p.name.startswith("."):
            continue
        if not jsonio.inside(root, p.resolve()) or not p.is_file():
            continue
        rel = jsonio.relpath(root, p)
        item = {"path": rel, "draft": rel.endswith(DRAFT_SUFFIX), "size": p.stat().st_size}
        if item["size"] > MAX_LIST_BYTES:
            item.update(kind=None, editable=False, reason="文件过大")
        else:
            try:
                doc, _, _ = jsonio.read_json(p)
                kind, ed, why = _classify(p, doc)
                item.update(kind=kind, editable=ed, reason=why)
            except (json.JSONDecodeError, UnicodeDecodeError) as exc:
                item.update(kind=None, editable=False, reason=f"JSON 解析失败：{exc}")
        if not item["draft"]:
            item["has_draft"] = (root / draft_of(rel)).is_file()
        out.append(item)
        if len(out) >= MAX_FILES:
            break
    return out


def read_file(root: Path, rel: str) -> dict:
    root = _root(root)
    p = _resolve(root, rel)
    data = p.read_bytes()
    etag = jsonio.etag_of(data)
    try:
        text = data.decode("utf-8-sig")
        doc = json.loads(text)
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        return {"path": rel, "doc": None, "etag": etag, "parse_error": str(exc),
                "text": data.decode("utf-8", "replace"), "kind": None, "editable": False}
    kind, ed, why = _classify(p, doc)
    out = {"path": jsonio.relpath(root, p), "kind": kind, "doc": doc, "etag": etag, "editable": ed,
           "readonly_reason": why, "draft": rel.endswith(DRAFT_SUFFIX), "bom": data.startswith(b"\xef\xbb\xbf")}
    if out["draft"]:
        op = root / official_of(out["path"])
        out["official"] = official_of(out["path"])
        out["official_etag"] = jsonio.file_etag(op)
    else:
        dp = root / draft_of(out["path"])
        out["draft_path"] = draft_of(out["path"])
        out["draft_etag"] = jsonio.file_etag(dp)
    return out


# ------------------------------------------------------------------ validation
_PROFILE_CACHE: dict = {}


def _profiles(p: Path) -> list[dict]:
    from ..io import read_profiles
    st = p.stat()
    key = (str(p), st.st_mtime_ns, st.st_size)
    if key not in _PROFILE_CACHE:
        _PROFILE_CACHE.clear()
        _PROFILE_CACHE[key] = read_profiles(p)
    return _PROFILE_CACHE[key]


def _rated(root: Path, base_dir: Path, doc: dict) -> dict:
    """Nameplate check of case.profiles with the existing batch.rated_check (warnings only, never errors)."""
    from ..batch import rated_check
    from ..config import ConfigError, Rated, _build
    prof = doc.get("profiles")
    if not isinstance(doc.get("rated"), dict):
        return {"status": "no_rated", "warnings": []}
    if not prof:
        return {"status": "no_profiles", "warnings": [], "message": "case 未指定 profiles，未做铭牌检查"}
    p = (base_dir / prof).resolve()
    if not jsonio.inside(root, p):
        return {"status": "profiles_outside_dir", "warnings": [],
                "message": f"profiles 在项目目录之外（{prof}），未读取，未做铭牌检查"}
    try:
        rated = _build(Rated, doc["rated"], "rated")
        rows = _profiles(p)
    except (OSError, ValueError, ConfigError) as exc:
        return {"status": "read_error", "warnings": [], "message": str(exc)}
    rc = rated_check(SimpleNamespace(rated=rated), {"profiles": rows})
    return {"status": "warnings" if rc["warnings"] else "ok", **rc}


def validate(root: Path, rel: str | None, kind: str | None, doc) -> dict:
    """Layer 1 + layer 2 (only when layer 1 passes, as `schema validate`) + nameplate check and profiles row
    count (case; warnings, never change `valid`)."""
    root = _root(root)
    from ..validation import cross_field_check, cross_field_details
    if rel:
        p = _resolve(root, rel, must_exist=False)
        base_dir = p.parent
    else:
        base_dir = root
    kind = kind or guess_kind(doc)
    if kind not in SCHEMAS:
        raise ApiError(400, "bad_kind", f"unknown kind {kind!r}")
    det = error_details(doc, kind)
    declared = doc.get("schema_version") if isinstance(doc, dict) else None
    status = ("missing" if declared is None else "newer" if isinstance(declared, int) and not isinstance(
        declared, bool) and declared > CONTRACT_VERSION else "ok" if declared in range(1, CONTRACT_VERSION + 1)
              and not isinstance(declared, bool) else "invalid")
    schema_errors = [{**e, "retired": e["message"].startswith("retired key")} for e in det]
    cross, checked = [], False
    if not det:
        checked = True
        try:
            cross_field_check(kind, doc, base_dir)
        except (ValueError, OSError) as exc:
            cross = cross_field_details(exc, kind, doc)
    out = {"kind": kind,
           "schema_version": {"declared": declared, "supported": CONTRACT_VERSION, "status": status},
           "schema_errors": schema_errors, "cross_field_errors": cross, "cross_field_checked": checked,
           "valid": not det and not cross}
    if kind == "case" and isinstance(doc, dict) and status != "newer":
        out["rated_check"] = _rated(root, base_dir, doc)
        if not det:                   # warning only: does not change `valid` (v0.21 question 20)
            from ..validation import profiles_check
            out["profiles_check"] = profiles_check(doc, base_dir, root, _profiles)
    return out


# ------------------------------------------------------------------ save / migrate
def _check_etag(p: Path, etag) -> None:
    cur = jsonio.file_etag(p)
    if cur != etag:
        if cur is None:
            raise ApiError(409, "conflict", f"{p.name} 已不存在（被移动或删除），请重新载入", current_etag=None)
        if etag is None:
            raise ApiError(409, "exists", f"{p.name} 已存在；不能覆盖未载入的文件", current_etag=cur)
        raise ApiError(409, "conflict", f"{p.name} 已在别处修改，请重新载入后再保存", current_etag=cur)


def _writable(root: Path, rel: str) -> Path:
    if not isinstance(rel, str) or not rel.endswith(".json"):
        raise ApiError(403, "forbidden", "只能写 .json 文件")
    p = _resolve(root, rel, must_exist=False)
    if not p.parent.is_dir():
        raise ApiError(404, "not_found", f"目录不存在：{jsonio.relpath(root, p.parent)}")
    if _package_dir(p):
        raise ApiError(403, "forbidden", "交付包目录中的文件不能在面板中修改")
    return p


def changes(old, new, ptr: str = "") -> list[dict]:
    """Field-level differences old -> new (JSON equality, so 2 == 2.0): [{pointer, old?, new?}]."""
    from ..schema import json_equal
    if json_equal(old, new):
        return []
    if isinstance(old, dict) and isinstance(new, dict):
        out = []
        for k in list(old) + [k for k in new if k not in old]:
            p = f"{ptr}/" + k.replace("~", "~0").replace("/", "~1")
            if k not in new:
                out.append({"pointer": p, "old": old[k]})
            elif k not in old:
                out.append({"pointer": p, "new": new[k]})
            else:
                out += changes(old[k], new[k], p)
        return out
    return [{"pointer": ptr or "/", "old": old, "new": new}]


def format_doc(root: Path, rel: str | None, doc) -> dict:
    """Exactly what save would write (unchanged values kept from the file on disk); the file on disk in the
    same format (for a line diff without formatting noise) and the field-level changes."""
    root = _root(root)
    old = old_text = None
    merged = doc
    if rel:
        p = _resolve(root, rel, must_exist=False)
        if p.is_file():
            try:
                old, old_text, _ = jsonio.read_json(p)
                merged = jsonio.keep_unchanged(old, doc)
            except (json.JSONDecodeError, UnicodeDecodeError):
                old = None
    try:
        text = jsonio.dumps(merged)
        orig = jsonio.dumps(old) if old is not None else None
    except ValueError as exc:
        raise ApiError(400, "bad_doc", f"不能写出：{exc}") from None
    return {"text": text, "orig_text": orig, "disk_text": old_text,
            "reformat": old_text is not None and orig != old_text.replace("\r\n", "\n"),
            "changes": changes(old, merged) if old is not None else None}


def save(root: Path, rel: str, doc, kind: str | None, etag, mode: str = "save", promote_from: str | None = None) -> dict:
    """mode 'save': the official file, only when valid (layer 1 + 2); mode 'draft': <name>.draft.json, any
    content. `promote_from` (mode 'save'): the draft the content came from, removed after the write."""
    root = _root(root)
    if mode not in ("save", "draft"):
        raise ApiError(400, "bad_mode", "mode must be save or draft")
    if not isinstance(doc, dict):
        raise ApiError(400, "bad_doc", "doc must be a JSON object")
    rel = official_of(rel) if mode == "save" else draft_of(rel)
    p = _writable(root, rel)
    kind = kind or guess_kind(doc)
    if kind not in EDITABLE_KINDS:
        raise ApiError(403, "forbidden", f"第一版不编辑 {kind}")
    _check_etag(p, etag)
    res = validate(root, rel, kind, doc)
    if mode == "save" and not res["valid"]:
        raise ApiError(422, "invalid", "校验未通过，不能写入正式文件；可另存为草稿（*.draft.json）",
                       validation=res)
    base = p if p.is_file() else root / official_of(rel)   # a new draft keeps the number forms of the official file
    try:
        old, _, _ = jsonio.read_json(base) if base.is_file() else (None, None, None)
    except (json.JSONDecodeError, UnicodeDecodeError):
        old = None
    from ..schema import json_equal
    if p.is_file() and old is not None and json_equal(old, doc):
        new_etag, written = etag, False          # nothing changed: the file (and its bytes) stay as they are
    else:
        text = jsonio.dumps(jsonio.keep_unchanged(old, doc) if old is not None else doc)
        new_etag, written = jsonio.atomic_write(p, text), True
    removed = None
    if promote_from and mode == "save":
        dp = _resolve(root, promote_from)
        if not promote_from.endswith(DRAFT_SUFFIX) or official_of(jsonio.relpath(root, dp)) != rel:
            raise ApiError(400, "bad_promote", "promote_from must be the draft of the saved file")
        dp.unlink()
        removed = jsonio.relpath(root, dp)
    return {"path": rel, "etag": new_etag, "mode": mode, "written": written, "validation": res,
            "draft_removed": removed}


def migrate_file(root: Path, rel: str, kind: str | None, out_rel: str) -> dict:
    """schema migrate into a new file (never the input, never an existing file)."""
    root = _root(root)
    p = _resolve(root, rel)
    doc, _, _ = _read(p)
    if not isinstance(doc, dict):
        raise ApiError(400, "bad_doc", "not a JSON object")
    kind = kind or guess_kind(doc)
    q = _writable(root, out_rel)
    if jsonio.same_file(p, q):
        raise ApiError(409, "exists", "迁移结果不能覆盖原文件")
    if q.exists():
        raise ApiError(409, "exists", f"{out_rel} 已存在；迁移结果只写入新文件")
    new, notes = migrate(doc, kind)
    etag = jsonio.atomic_write(q, jsonio.dumps(new))
    return {"in": jsonio.relpath(root, p), "out": jsonio.relpath(root, q), "kind": kind, "changes": notes,
            "remaining_schema_errors": error_details(new, kind), "etag": etag}


def not_implemented(what: str) -> ApiError:
    return ApiError(501, "not_implemented", f"{what}：第一版不提供（M9 运行与结果查看）", planned="M9")
