"""M8 parameter panel over HTTP (例 39a, 40): every endpoint, the local-server protections, static files.
A real server on 127.0.0.1 (port 0) in a background thread; no browser.
"""
import http.client
import json
import shutil
import threading
from pathlib import Path
from urllib.parse import unquote

import pytest

from fsm_mg.ui.server import PanelServer

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module")
def srv(tmp_path_factory):
    d = tmp_path_factory.mktemp("proj") / "p"
    shutil.copytree(ROOT / "examples", d, ignore=shutil.ignore_patterns("weather*.csv"))
    s = PanelServer(d, 0)
    t = threading.Thread(target=s.serve_forever, daemon=True)
    t.start()
    yield s
    s.shutdown()
    s.server_close()


def req(srv, method, path, body=None, token=True, host=None, ctype="application/json", raw=None):
    c = http.client.HTTPConnection("127.0.0.1", srv.port, timeout=30)
    h = {"Host": host or f"127.0.0.1:{srv.port}"}
    if token:
        h["X-FSM-Token"] = srv.token if token is True else token
    data = raw if raw is not None else None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
    if data is not None:
        h["Content-Type"] = ctype
    c.request(method, path, body=data, headers=h)
    r = c.getresponse()
    payload = r.read()
    c.close()
    try:
        out = json.loads(payload.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        out = payload
    return r.status, out, r


def test_static_and_token(srv):
    st, body, r = req(srv, "GET", "/", token=False)
    assert st == 200 and srv.token.encode() in body and b"{{TOKEN}}" not in body
    assert "script-src 'self'" in r.getheader("Content-Security-Policy")
    assert r.getheader("X-Content-Type-Options") == "nosniff"
    for n, ct in (("app.js", "text/javascript"), ("app.css", "text/css")):
        st, body, r = req(srv, "GET", "/static/" + n, token=False)
        assert st == 200 and r.getheader("Content-Type").startswith(ct)
    for bad in ("/static/../server.py", "/static/api.py", "/x", "/static/%2e%2e/server.py"):
        assert req(srv, "GET", bad, token=False)[0] == 404, bad


def test_protections(srv):
    assert req(srv, "GET", "/api/version", token=False)[1]["error"] == "bad_token"
    assert req(srv, "GET", "/api/version", token="x" * 32)[0] == 403
    for host in ("evil.example:%d" % srv.port, "127.0.0.1", "localhost:1", "127.0.0.1.nip.io:%d" % srv.port):
        st, b, _ = req(srv, "GET", "/api/version", host=host)
        assert st == 403 and b["error"] == "bad_host", host
    assert req(srv, "GET", "/api/version", host=f"localhost:{srv.port}")[0] == 200
    st, b, _ = req(srv, "POST", "/api/validate", raw=b'{"doc": {}}', ctype="text/plain")
    assert st == 415
    st, b, _ = req(srv, "PUT", "/api/file?path=day2/case.json", raw=b"{", ctype="application/json")
    assert st == 400 and b["error"] == "bad_json"
    assert req(srv, "DELETE", "/api/file?path=day2/case.json")[0] == 404


@pytest.mark.parametrize("q", ["../secret.json", "..%2Fsecret.json", "%2e%2e/secret.json", "/etc/passwd",
                               "C:%5Cwindows%5Cwin.ini", "%5C%5Cserver%5Cshare%5Cx.json", "day2/../../x.json",
                               "x%00.json"])
def test_path_traversal_refused(srv, q):
    st, b, _ = req(srv, "GET", "/api/file?path=" + q)
    assert st in (400, 403), (q, b)
    st, b, _ = req(srv, "PUT", "/api/file?path=" + q, {"doc": {"a": 1}, "kind": "case", "etag": None})
    assert st in (400, 403), (q, b)
    st, b, _ = req(srv, "POST", "/api/migrate", {"path": "day2/case.json", "out": unquote(q)})   # JSON body: not URL-encoded
    assert st in (400, 403), (q, b)


def test_every_endpoint(srv):
    st, v, _ = req(srv, "GET", "/api/version")
    assert st == 200 and v["contract_version"] == 2 and v["program"] == "0.22.0"
    for k in ("case", "template", "batch"):
        st, s, _ = req(srv, "GET", f"/api/schema/{k}")
        assert st == 200 and s["$id"].endswith(f"/{k}.schema.json")
    assert req(srv, "GET", "/api/schema/nope")[0] == 404
    st, f, _ = req(srv, "GET", "/api/form/case")
    assert st == 200 and any(x["pointer"] == "/rated/pv_mw" for x in f["fields"])
    assert req(srv, "GET", "/api/form/template")[0] == 200
    assert req(srv, "GET", "/api/form/batch")[0] == 404
    st, d, _ = req(srv, "GET", "/api/defaults/case?section=bess")
    assert st == 200 and d["soc_min"] == 0.1
    assert req(srv, "GET", "/api/defaults/case?section=nope")[0] == 404
    st, p, _ = req(srv, "GET", "/api/presets")
    assert st == 200 and len(p) == 6 and {"id", "chain", "gate", "gen_policy_I"} <= set(p[0])
    st, fsm, _ = req(srv, "GET", "/api/fsm")
    assert st == 200 and len(fsm["transitions"]) == 11
    st, files, _ = req(srv, "GET", "/api/files")
    assert st == 200 and any(x["path"] == "day2/case.json" and x["editable"] for x in files)
    st, rd, _ = req(srv, "GET", "/api/file?path=day2%2Fcase.json")
    assert st == 200 and rd["kind"] == "case" and len(rd["etag"]) == 64
    assert req(srv, "GET", "/api/file?path=day2/nothere.json")[0] == 404
    st, val, _ = req(srv, "POST", "/api/validate", {"path": "day2/case.json", "kind": "case", "doc": rd["doc"]})
    assert st == 200 and val["valid"] and val["rated_check"]["status"] == "ok"
    st, fm, _ = req(srv, "POST", "/api/format", {"path": "day2/case.json", "doc": rd["doc"]})
    assert st == 200 and fm["changes"] == []
    doc = dict(rd["doc"], _note="HTTP 保存")
    st, sv, _ = req(srv, "PUT", "/api/file?path=day2/case.json", {"doc": doc, "kind": "case", "etag": rd["etag"]})
    assert st == 200 and sv["etag"] != rd["etag"]
    st, b, _ = req(srv, "PUT", "/api/file?path=day2/case.json", {"doc": doc, "kind": "case", "etag": rd["etag"]})
    assert st == 409 and b["current_etag"] == sv["etag"]
    bad = json.loads(json.dumps(doc))
    bad["bess"]["soc_min"] = 2
    st, b, _ = req(srv, "PUT", "/api/file?path=day2/case.json", {"doc": bad, "kind": "case", "etag": sv["etag"]})
    assert st == 422 and b["validation"]["schema_errors"][0]["pointer"] == "/bess/soc_min"
    st, b, _ = req(srv, "PUT", "/api/file?path=day2/case.json", {"doc": bad, "kind": "case", "etag": None, "mode": "draft"})
    assert st == 200 and b["path"] == "day2/case.draft.json"
    st, mg, _ = req(srv, "POST", "/api/migrate", {"path": "day2/case.json", "out": "day2/case.migrated.json"})
    assert st == 200 and mg["changes"] == [] and mg["out"] == "day2/case.migrated.json"
    st, b, _ = req(srv, "POST", "/api/run", {"path": "day2/case.json"})
    assert st == 501 and b["planned"] == "M9"
    assert req(srv, "GET", "/api/results")[0] == 501
    assert req(srv, "GET", "/api/jobs/1")[0] == 501


def test_serve_bad_dir_and_busy_port(srv, tmp_path, capsys):
    from fsm_mg.ui.server import serve
    assert serve(tmp_path / "nope", 0, open_browser=False) == 2
    assert serve(tmp_path, srv.port, open_browser=False) == 1          # port taken by the module server
    err = capsys.readouterr().err
    assert "not a directory" in err and "--port 0" in err
