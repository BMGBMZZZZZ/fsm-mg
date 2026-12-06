"""HTTP front of the panel (v0.21, M8): standard library http.server, bound to 127.0.0.1 only.

  python -m fsm_mg ui [--dir DIR] [--port PORT] [--no-browser]

Binding to localhost does not stop other web pages in the same browser from sending requests to it
(cross-site request forgery, DNS rebinding). Every /api request therefore needs
  1. a Host header equal to 127.0.0.1:<port> or localhost:<port>        (DNS rebinding)
  2. the X-FSM-Token header with the random token of this server run   (only the panel page knows it)
  3. Content-Type application/json on PUT / POST                        (forces a CORS preflight, never answered)
"""
from __future__ import annotations

import json
import secrets
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from . import api

STATIC = Path(__file__).with_name("static")
STATIC_FILES = {"index.html": "text/html", "app.js": "text/javascript", "app.css": "text/css"}
MAX_BODY = 16 << 20
TOKEN_HEADER = "X-FSM-Token"
CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; "
       "base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


class PanelServer(ThreadingHTTPServer):
    daemon_threads = True
    # On Windows SO_REUSEADDR lets a second server bind a port already in use (no error, requests split
    # between the two); keep it only where it means "reuse a TIME_WAIT port".
    allow_reuse_address = sys.platform != "win32"

    def __init__(self, root: Path, port: int = 0, quiet: bool = True):
        self.root = Path(root).resolve()
        if not self.root.is_dir():
            raise NotADirectoryError(str(root))
        self.token = secrets.token_urlsafe(24)
        self.quiet = quiet
        super().__init__(("127.0.0.1", port), Handler)

    @property
    def port(self) -> int:
        return self.server_address[1]

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/"


class Handler(BaseHTTPRequestHandler):
    server: PanelServer
    server_version = "fsm-mg-ui"
    sys_version = ""

    # ------------------------------------------------------------------ plumbing
    def log_message(self, fmt, *args):   # noqa: N802 (http.server API)
        if not self.server.quiet:
            sys.stderr.write("ui: " + fmt % args + "\n")

    def _send(self, status: int, body: bytes, ctype: str, extra: dict | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP)
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, status: int, obj) -> None:
        self._send(status, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def _error(self, exc: api.ApiError) -> None:
        self._json(exc.status, exc.body())

    def _host_ok(self) -> bool:
        host = (self.headers.get("Host") or "").strip().lower()
        return host in (f"127.0.0.1:{self.server.port}", f"localhost:{self.server.port}")

    def _body(self) -> dict:
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if ctype != "application/json":
            raise api.ApiError(415, "unsupported_media_type", "Content-Type must be application/json")
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = -1
        if n < 0 or n > MAX_BODY:
            raise api.ApiError(413, "too_large", f"body must be 0..{MAX_BODY} bytes")
        raw = self.rfile.read(n)
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise api.ApiError(400, "bad_json", f"request body: {exc}") from None
        if not isinstance(body, dict):
            raise api.ApiError(400, "bad_json", "request body must be a JSON object")
        return body

    # ------------------------------------------------------------------ verbs
    def do_GET(self):    # noqa: N802
        self._dispatch("GET")

    def do_HEAD(self):   # noqa: N802
        self._dispatch("GET")

    def do_PUT(self):    # noqa: N802
        self._dispatch("PUT")

    def do_POST(self):   # noqa: N802
        self._dispatch("POST")

    def do_DELETE(self):  # noqa: N802
        self._dispatch("DELETE")

    def _dispatch(self, method: str) -> None:
        if not self._host_ok():
            return self._json(403, {"error": "bad_host", "message": "Host must be 127.0.0.1:<port> or localhost:<port>"})
        url = urlsplit(self.path)
        path = unquote(url.path)
        q = {k: v[0] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
        try:
            if path.startswith("/api/"):
                if not secrets.compare_digest(self.headers.get(TOKEN_HEADER) or "", self.server.token):
                    raise api.ApiError(403, "bad_token", f"missing or wrong {TOKEN_HEADER}")
                return self._api(method, path[len("/api/"):], q)
            if method != "GET":
                raise api.ApiError(405, "method_not_allowed", method)
            return self._static(path)
        except api.ApiError as exc:
            return self._error(exc)
        except Exception as exc:     # noqa: BLE001 -- report, keep serving
            return self._json(500, {"error": "internal", "message": f"{type(exc).__name__}: {exc}"})

    def _static(self, path: str) -> None:
        name = "index.html" if path in ("/", "/index.html") else path[len("/static/"):] \
            if path.startswith("/static/") else None
        if name not in STATIC_FILES:
            raise api.ApiError(404, "not_found", path)
        data = (STATIC / name).read_bytes()
        if name == "index.html":
            data = data.replace(b"{{TOKEN}}", self.server.token.encode("ascii"))
        self._send(200, data, STATIC_FILES[name] + "; charset=utf-8")

    def _api(self, method: str, route: str, q: dict) -> None:
        root = self.server.root
        parts = route.split("/")
        head = parts[0]
        arg = parts[1] if len(parts) > 1 else None
        if (method, head) == ("GET", "version"):
            return self._json(200, api.version(root))
        if (method, head) == ("GET", "schema") and arg:
            return self._json(200, api.schema(arg))
        if (method, head) == ("GET", "form") and arg:
            return self._json(200, api.form(arg))
        if (method, head) == ("GET", "defaults") and arg:
            return self._json(200, api.defaults(arg, q.get("section")))
        if (method, head) == ("GET", "presets"):
            return self._json(200, api.presets())
        if (method, head) == ("GET", "fsm"):
            return self._json(200, api.fsm(root, q.get("case")))
        if (method, head) == ("GET", "files"):
            return self._json(200, api.list_files(root))
        if (method, head) == ("GET", "file"):
            return self._json(200, api.read_file(root, q.get("path")))
        if (method, head) == ("PUT", "file"):
            b = self._body()
            return self._json(200, api.save(root, q.get("path"), b.get("doc"), b.get("kind"), b.get("etag"),
                                            b.get("mode", "save"), b.get("promote_from")))
        if (method, head) == ("POST", "validate"):
            b = self._body()
            return self._json(200, api.validate(root, b.get("path"), b.get("kind"), b.get("doc")))
        if (method, head) == ("POST", "format"):
            b = self._body()
            return self._json(200, api.format_doc(root, b.get("path"), b.get("doc")))
        if (method, head) == ("POST", "migrate"):
            b = self._body()
            return self._json(200, api.migrate_file(root, b.get("path"), b.get("kind"), b.get("out")))
        if head == "run" and method == "POST":
            raise api.not_implemented("POST /api/run")
        if head in ("results", "jobs") and method == "GET":
            raise api.not_implemented(f"GET /api/{head}")
        raise api.ApiError(404, "not_found", f"{method} /api/{route}")


def serve(root, port: int = 8765, open_browser: bool = True, quiet: bool = True) -> int:
    try:
        srv = PanelServer(Path(root), port, quiet)
    except NotADirectoryError:          # (a subclass of OSError: first)
        print(f"ui: --dir {root} is not a directory", file=sys.stderr)
        return 2
    except OSError as exc:
        print(f"ui: cannot listen on 127.0.0.1:{port}: {exc}; try --port 0 (any free port)", file=sys.stderr)
        return 1
    print(f"fsm-mg panel: {srv.url}  (project directory {srv.root}; Ctrl+C to stop)", flush=True)
    if open_browser:
        import webbrowser
        threading.Timer(0.3, lambda: webbrowser.open(srv.url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0
