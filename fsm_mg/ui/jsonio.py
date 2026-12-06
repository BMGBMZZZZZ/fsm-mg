"""Safe file access for the panel: paths confined to the project directory, UTF-8 (BOM tolerant on read),
atomic writes with LF line ends, and a serializer that keeps every unchanged value exactly as in the file.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path

from ..schema import json_equal

_DRIVE = re.compile(r"^[A-Za-z]:")


class PathError(Exception):
    def __init__(self, message: str, status: int = 403):
        super().__init__(message)
        self.status = status


def _norm(p: Path) -> str:
    return os.path.normcase(str(p))     # case-insensitive on Windows, unchanged elsewhere


def inside(root: Path, p: Path) -> bool:
    r, q = _norm(root), _norm(p)
    return q == r or q.startswith(r.rstrip(os.sep) + os.sep)


def same_file(a: Path, b: Path) -> bool:
    return _norm(a.resolve()) == _norm(b.resolve())


def resolve(root: Path, rel, must_exist: bool = True) -> Path:
    """Project-relative path -> absolute path inside `root` (403 otherwise). Rejects absolute paths, drive
    letters, UNC, '..' and NUL before resolving, then checks the resolved path (symbolic links followed)."""
    if not isinstance(rel, str) or not rel.strip():
        raise PathError("path required", 400)
    if "\x00" in rel:
        raise PathError("NUL in path")
    s = rel.replace("\\", "/")
    if s.startswith("/") or _DRIVE.match(s):
        raise PathError(f"absolute path not allowed: {rel!r}")
    parts = [x for x in s.split("/") if x not in ("", ".")]
    if not parts or any(x == ".." for x in parts):
        raise PathError(f"path outside the project directory: {rel!r}")
    p = root.joinpath(*parts).resolve()
    if not inside(root, p):
        raise PathError(f"path outside the project directory: {rel!r}")
    if must_exist and not p.is_file():
        raise PathError(f"not found: {rel}", 404)
    return p


def relpath(root: Path, p: Path) -> str:
    return p.relative_to(root).as_posix()


def etag_of(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def read_json(p: Path) -> tuple[object, str, str]:
    """(doc, text, etag). Raises json.JSONDecodeError / UnicodeDecodeError on bad content."""
    data = p.read_bytes()
    text = data.decode("utf-8-sig")
    return json.loads(text), text, etag_of(data)


def file_etag(p: Path) -> str | None:
    return etag_of(p.read_bytes()) if p.is_file() else None


def keep_unchanged(old, new):
    """`new` with every subtree equal to the one in `old` (JSON equality: 2 == 2.0) taken from `old`, so a
    form round trip does not turn 2.0 into 2 or reorder untouched objects. Key order follows `new`."""
    if json_equal(old, new):
        return old
    if isinstance(old, dict) and isinstance(new, dict):
        return {k: keep_unchanged(old[k], v) if k in old else v for k, v in new.items()}
    if isinstance(old, list) and isinstance(new, list):
        return [keep_unchanged(old[i], v) if i < len(old) else v for i, v in enumerate(new)]
    return new


def _scalar(v) -> str:
    return json.dumps(v, ensure_ascii=False, allow_nan=False)


def dumps(doc, width: int = 120) -> str:
    """indent 1 (as `schema migrate`); an object / array without nested containers stays on one line when it
    fits in `width` characters (the style of examples/*.json). Ends with a newline."""
    def flat(v) -> bool:
        items = v.values() if isinstance(v, dict) else v
        return all(not isinstance(x, (dict, list)) for x in items)

    def one_line(v) -> str:
        if isinstance(v, dict):
            return "{" + ", ".join(f"{_scalar(k)}: {_scalar(x)}" for k, x in v.items()) + "}"
        return "[" + ", ".join(_scalar(x) for x in v) + "]"

    def emit(v, ind: int, lead: int) -> str:
        if not isinstance(v, (dict, list)):
            return _scalar(v)
        if not v:
            return "{}" if isinstance(v, dict) else "[]"
        if flat(v):
            s = one_line(v)
            if lead + len(s) <= width:
                return s
        pad = " " * (ind + 1)
        if isinstance(v, dict):
            rows = [f"{pad}{_scalar(k)}: " for k in v]
            rows = [r + emit(x, ind + 1, len(r)) for r, x in zip(rows, v.values())]
            return "{\n" + ",\n".join(rows) + "\n" + " " * ind + "}"
        rows = [pad + emit(x, ind + 1, len(pad)) for x in v]
        return "[\n" + ",\n".join(rows) + "\n" + " " * ind + "]"

    return emit(doc, 0, 0) + "\n"


def atomic_write(p: Path, text: str) -> str:
    """Write UTF-8 (no BOM), LF line ends, via a temporary file in the same directory + os.replace.
    Returns the new etag."""
    data = text.encode("utf-8")
    tmp = p.with_name(f".{p.name}.{os.getpid()}.tmp")
    try:
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, p)
    finally:
        if tmp.exists():
            tmp.unlink()
    return etag_of(data)
