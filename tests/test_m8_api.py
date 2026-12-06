"""M8 parameter panel, backend functions (no browser, no HTTP). docs/step1-design.md §10.6, §12 例 39–42.

例 39: every validation the panel shows is the engine's own (same verdict as `schema validate`), layer-2
       errors carry field pointers and keep their text, migrate never overwrites, rated_check is shown.
例 41: the form model covers every field of the schemas (checked against fsm_mg/schemas/_build.py), the
       browser's renderer registry covers every widget, the state-machine export matches modes.TRANSITIONS.
例 42: examples load, validate, save and read back with the same meaning and the same number forms.
"""
import copy
import json
import re
import shutil
from pathlib import Path

import pytest

from fsm_mg import cli
from fsm_mg.config import ConfigError, case_from_dict
from fsm_mg.events import EventError
from fsm_mg.fsmexport import export
from fsm_mg.modes import TRANSITION_LABELS_ZH, TRANSITIONS, Mode
from fsm_mg.schema import CONTRACT_VERSION, json_equal
from fsm_mg.schemas._build import build
from fsm_mg.ui import api, jsonio
from fsm_mg.ui.formmodel import WIDGETS, form_model
from fsm_mg.validation import cross_field_check, cross_field_details

ROOT = Path(__file__).resolve().parents[1]
GOOD = {"horizon": {"step_h": 1, "hours": 24}, "bess": {"p_mw": 1, "e_mwh": 4},
        "grid": {"p_import_max_mw": 3}, "rated": {"pv_mw": 10, "wt_mw": 10, "load_imp_mw": 10, "load_non_mw": 10}}
EXAMPLE_FILES = sorted(p.relative_to(ROOT / "examples").as_posix() for p in (ROOT / "examples").rglob("*.json")
                       if "out" not in p.parts and p.name not in ("package.json",) and not p.name.startswith("batch"))


@pytest.fixture
def proj(tmp_path):
    """A copy of examples/ (the panel's project directory)."""
    d = tmp_path / "proj"
    shutil.copytree(ROOT / "examples", d, ignore=shutil.ignore_patterns("out", "weather*.csv"))
    return d


def strict_eq(a, b) -> bool:
    """Equality that also tells 2 from 2.0 (the number forms of the file)."""
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return list(a) == list(b) and all(strict_eq(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(strict_eq(x, y) for x, y in zip(a, b))
    return a == b


def cli_valid(path: Path, kind: str, capsys) -> bool:
    rc = cli.main(["schema", "validate", str(path), "--kind", kind])
    capsys.readouterr()
    return rc == 0


# ====================================================================== 例 39 validation = the engine's own
def test_39a_examples_are_editable_files():
    assert len(EXAMPLE_FILES) == 7      # 6 case.json (incl. m5 base_case) + 1 template.json
    kinds = {f: api._classify(ROOT / "examples" / f, json.loads((ROOT / "examples" / f).read_text("utf-8-sig")))
             for f in EXAMPLE_FILES}
    assert all(ed for _, ed, _ in kinds.values())
    assert [f for f, (k, _, _) in kinds.items() if k == "template"] == ["m6_contract/template.json"]


def test_39b_same_verdict_as_cli_on_every_fixture_and_example(tmp_path, capsys):
    fixtures = json.loads((ROOT / "tests" / "fixtures" / "contract.json").read_text("utf-8"))["fixtures"]
    assert len(fixtures) >= 41
    for i, f in enumerate(fixtures):
        p = tmp_path / f"fx{i}.json"
        p.write_text(json.dumps(f["data"], ensure_ascii=False), encoding="utf-8")
        res = api.validate(tmp_path, p.name, f["schema"], f["data"])
        assert res["valid"] == cli_valid(p, f["schema"], capsys), f["name"]
        if not f["valid"]:            # a schema-invalid fixture is reported by layer 1, layer 2 not run
            assert res["schema_errors"] and not res["cross_field_checked"]
    for rel in EXAMPLE_FILES:
        p = ROOT / "examples" / rel
        doc = json.loads(p.read_text("utf-8-sig"))
        kind = "template" if rel.endswith("template.json") else "case"
        res = api.validate(ROOT / "examples", rel, kind, doc)
        assert res["valid"] and cli_valid(p, kind, capsys), rel


def _cross(doc, base="."):
    try:
        cross_field_check("case", doc, base)
    except (ValueError, OSError) as exc:
        return exc, cross_field_details(exc, "case", doc)
    return None, []


def test_39c_cross_field_errors_carry_pointers_and_keep_their_text():
    raw = copy.deepcopy(GOOD)
    raw["bess"].update(soc_min=0.6, soc_max=0.5)
    raw["loads"] = {"soc_restore": 0.3, "soc_shed": 0.25}
    exc, det = _cross(raw)
    assert isinstance(exc, ConfigError)
    # text of the exception unchanged (v0.20 wording), details = the same messages in the same order
    assert str(exc) == "; ".join(d["message"] for d in det)
    assert str(exc).startswith("bess: need 0 <= soc_min < soc_max <= 1; bess.soc0 outside [soc_min, soc_max]")
    assert det[0]["pointers"] == ["/bess/soc_min", "/bess/soc_max"]
    assert det[-1] == {"message": "loads: soc_restore - soc_shed must be >= dsoc_min (hysteresis)",
                       "pointers": ["/loads/soc_restore", "/loads/soc_shed", "/loads/dsoc_min"]}
    # every rule of validate_case names at least one field
    with pytest.raises(ConfigError) as ei:
        case_from_dict({**raw, "gen": {"n_duty": 1, "p_unit_mw": 1, "start_soc": 0.9, "stop_soc": 0.5},
                        "blackstart": {"enabled": True, "duration_h": 1}}, check_schema=False)
    assert all(d["pointers"] and all(p.startswith("/") for p in d["pointers"]) for d in ei.value.details)
    assert str(ei.value) == "; ".join(d["message"] for d in ei.value.details)


def test_39c_event_and_template_pointers():
    # events: index in the file's list, not the sorted order the engine uses
    raw = {**copy.deepcopy(GOOD), "events": [
        {"kind": "re_drop", "t_h": 1, "dur_h": 1, "k": 0.5},
        {"kind": "unplanned_islanding", "t_h": 10, "dur_h": 5},
        {"kind": "unplanned_islanding", "t_h": 2, "dur_h": 9}]}
    exc, det = _cross(raw)
    assert isinstance(exc, EventError) and str(exc) == "mode events (islanding) may not overlap"
    assert sorted(det[0]["pointers"]) == ["/events/1", "/events/2"]
    raw["events"] = [{"kind": "gen_unit_failure", "t_h": 3, "dur_h": 2},
                     {"kind": "re_drop", "t_h": 3.5, "dur_h": 2, "k": 0.5}]
    exc, det = _cross(raw)
    assert det[0]["pointers"] == ["/events/0", "/events/1"] and "max_device_events=1" in det[0]["message"]
    # inline template: pointer inside /template
    raw = {**copy.deepcopy(GOOD), "template": {"id": "x", "chain": {
        "G": {"deficit": ["bess.charge_from_grid", "bess.discharge"]}, "I": {"deficit": ["gen", "bess.discharge"]}}}}
    exc, det = _cross(raw)
    assert [d["pointers"] for d in det] == [["/template/chain/G/deficit"], ["/template/chain/I/deficit"]]
    assert str(exc) == "; ".join(d["message"] for d in det)
    # template.json reference with a broken file: the reference itself
    _, det = _cross({**copy.deepcopy(GOOD), "template": "nothere.json"})
    assert det[0]["pointers"] == ["/template"]


def test_39d_versions_retired_keys_migrate(proj, capsys):
    raw = copy.deepcopy(GOOD)
    raw["blackstart"] = {"enabled": False, "k16_after_m11": True}
    (proj / "old.json").write_text(json.dumps(raw), encoding="utf-8")
    res = api.validate(proj, "old.json", "case", raw)
    assert [e["retired"] for e in res["schema_errors"]] == [True]
    assert "schema migrate" in res["schema_errors"][0]["message"]
    before = (proj / "old.json").read_bytes()
    out = api.migrate_file(proj, "old.json", None, "old.migrated.json")
    assert (proj / "old.json").read_bytes() == before                        # input untouched
    new = json.loads((proj / "old.migrated.json").read_text("utf-8"))
    assert new["blackstart"] == {"enabled": False, "k16_mode": "simple"} and not out["remaining_schema_errors"]
    with pytest.raises(api.ApiError) as ei:                                   # never over an existing file
        api.migrate_file(proj, "old.json", None, "old.migrated.json")
    assert ei.value.status == 409
    with pytest.raises(api.ApiError) as ei:
        api.migrate_file(proj, "old.json", None, "old.json")
    assert ei.value.status == 409
    # batch contract 1 -> 2 (reading a batch is allowed, writing the result to a new file)
    b = json.loads((proj / "m5_batch" / "batch_ci.json").read_text("utf-8-sig"))
    b["schema_version"] = 1
    (proj / "m5_batch" / "b1.json").write_text(json.dumps(b), encoding="utf-8")
    out = api.migrate_file(proj, "m5_batch/b1.json", "batch", "m5_batch/b2.json")
    assert json.loads((proj / "m5_batch" / "b2.json").read_text("utf-8"))["pxx_pick"] == "nearest"
    assert cli_valid(proj / "m5_batch" / "b2.json", "batch", capsys) or out["remaining_schema_errors"] == []
    # a newer contract: one error only
    res = api.validate(proj, None, "case", {**GOOD, "schema_version": CONTRACT_VERSION + 1})
    assert res["schema_version"]["status"] == "newer" and len(res["schema_errors"]) == 1
    assert "rated_check" not in res
    # rated cannot be migrated: still reported after migrate
    nor = {k: v for k, v in GOOD.items() if k != "rated"}
    (proj / "norated.json").write_text(json.dumps(nor), encoding="utf-8")
    out = api.migrate_file(proj, "norated.json", "case", "norated2.json")
    assert any("rated" in e["message"] for e in out["remaining_schema_errors"])


def test_39e_rated_check(proj):
    doc = json.loads((proj / "day2" / "case.json").read_text("utf-8-sig"))
    assert api.validate(proj, "day2/case.json", "case", doc)["rated_check"]["status"] == "ok"
    doc["rated"]["pv_mw"] = 2.5                     # PV curve max 3.0 MW (例 38 end-to-end)
    rc = api.validate(proj, "day2/case.json", "case", doc)["rated_check"]
    assert rc["status"] == "warnings" and [w["element"] for w in rc["warnings"]] == ["PV"]
    assert rc["warnings"][0]["curve_max_mw"] == 3.0 and rc["tolerance_mw"] == 1e-6
    res = api.validate(proj, "day2/case.json", "case", doc)
    assert res["valid"]                              # a warning never blocks
    doc["profiles"] = "../../outside.csv"
    assert api.validate(proj, "day2/case.json", "case", doc)["rated_check"]["status"] == "profiles_outside_dir"
    doc["profiles"] = None
    assert api.validate(proj, "day2/case.json", "case", doc)["rated_check"]["status"] == "no_profiles"
    doc["profiles"] = "missing.csv"
    assert api.validate(proj, "day2/case.json", "case", doc)["rated_check"]["status"] == "read_error"


def _cc_inline(policy_in_template: bool) -> dict:
    """Inline template = preset storage_first__load_following with an empty island surplus chain."""
    from fsm_mg.templates import PRESETS
    t = PRESETS["storage_first__load_following"]
    chain = copy.deepcopy(t.chain)
    chain["I"]["surplus"] = []
    out = {"id": "no_island_charge", "chain": chain, "gate": dict(t.gate)}
    if policy_in_template:
        out["gen_policy_I"] = "cycle_charging"
    return out


def test_39f_cycle_charging_chain_is_a_layer2_error(proj, capsys):
    """Question 20 (decided): cycle_charging without bess.charge in I.surplus is refused at validation, with the
    same text engine.run raises; pointers name the policy, the chain and the gen."""
    from fsm_mg.engine import run
    from fsm_mg.io import read_profiles
    from fsm_mg.templates import resolve_template
    doc = json.loads((proj / "day2" / "case.json").read_text("utf-8-sig"))      # 3 + 1 gens
    doc["template"] = _cc_inline(False)
    doc["gen"]["policy_I"] = "cycle_charging"                                    # policy from the case
    v = api.validate(proj, "day2/case.json", "case", doc)
    assert not v["valid"] and v["schema_errors"] == []
    msg = ("template 'no_island_charge': cycle_charging needs bess.charge in I.surplus "
           "(otherwise the committed gen output is curtailed against RE)")
    assert v["cross_field_errors"] == [{"message": msg,
                                        "pointers": ["/gen/policy_I", "/template/chain/I/surplus", "/gen/n_duty"]}]
    with pytest.raises(ConfigError) as ei:                                       # the engine says the same
        c = case_from_dict(doc, proj / "day2")
        run(c, read_profiles(proj / "day2" / "profiles.csv"), resolve_template(c.template))
    assert str(ei.value) == msg
    doc["gen"]["policy_I"] = "load_following"                                    # policy from the template
    doc["template"] = _cc_inline(True)
    assert api.validate(proj, "day2/case.json", "case", doc)["cross_field_errors"][0]["pointers"][0] == \
        "/template/gen_policy_I"
    (proj / "day2" / "tpl.json").write_text(json.dumps(doc["template"]), encoding="utf-8")
    doc["template"] = "tpl.json"                                                 # referenced file: /template
    assert api.validate(proj, "day2/case.json", "case", doc)["cross_field_errors"][0]["pointers"] == \
        ["/template", "/gen/n_duty"]
    f = proj / "day2" / "cc.json"
    f.write_text(json.dumps(doc), encoding="utf-8")
    assert not cli_valid(f, "case", capsys)                                      # schema validate: invalid
    with pytest.raises(api.ApiError) as ei:                                      # not saved as official
        api.save(proj, "day2/cc.json", doc, "case", api.read_file(proj, "day2/cc.json")["etag"])
    assert ei.value.status == 422
    doc["gen"]["n_duty"] = doc["gen"]["n_standby"] = 0                           # no gen: nothing to curtail
    assert api.validate(proj, "day2/case.json", "case", doc)["valid"]
    # batch: checked for every template before any run
    doc["gen"]["n_duty"] = 3
    doc["template"] = "storage_first__load_following"
    f.write_text(json.dumps(doc), encoding="utf-8")
    spec = {"case": "cc.json", "templates": [_cc_inline(True)], "events": {"mode": "none"}}
    with pytest.raises(ConfigError) as ei:
        cross_field_check("batch", spec, proj / "day2")
    assert str(ei.value) == msg and cross_field_details(ei.value, "batch", spec)[0]["pointers"] == \
        ["/templates", "/case"]
    spec["templates"] = "*"                                                      # every preset has bess.charge
    cross_field_check("batch", spec, proj / "day2")


def test_39g_profiles_rows_are_a_warning(proj, capsys):
    """Question 20 (decided): fewer profile rows than the horizon needs is a warning (save allowed,
    `schema validate` still valid with exit 0); engine.run keeps refusing with the same text."""
    doc = json.loads((proj / "day2" / "case.json").read_text("utf-8-sig"))      # 48 h, 48 rows
    pc = api.validate(proj, "day2/case.json", "case", doc)["profiles_check"]
    assert pc == {"status": "ok", "rows": 48, "needed": 48}
    doc["horizon"]["hours"] = 72
    v = api.validate(proj, "day2/case.json", "case", doc)
    msg = "profiles have 48 rows, horizon needs 72 (72 h at step 1 h)"
    assert v["valid"] and v["profiles_check"] == {"status": "short", "rows": 48, "needed": 72, "message": msg,
                                                  "pointers": ["/profiles", "/horizon/hours"]}
    r = api.read_file(proj, "day2/case.json")
    assert api.save(proj, "day2/case.json", doc, "case", r["etag"])["written"]   # a warning never blocks
    rc = cli.main(["schema", "validate", str(proj / "day2" / "case.json"), "--kind", "case"])
    out = capsys.readouterr()
    assert rc == 0 and json.loads(out.out)["profiles_check"]["status"] == "short"
    assert "warning: " + msg in out.err
    from fsm_mg.engine import run
    from fsm_mg.io import read_profiles
    with pytest.raises(ConfigError) as ei:
        run(case_from_dict(doc, proj / "day2"), read_profiles(proj / "day2" / "profiles.csv"))
    assert str(ei.value) == msg
    doc["horizon"]["hours"] = 24                                                 # more rows than needed: fine
    assert api.validate(proj, "day2/case.json", "case", doc)["profiles_check"]["status"] == "ok"
    for prof, st in ((None, "no_profiles"), ("../../outside.csv", "outside_dir"), ("missing.csv", "read_error")):
        doc["profiles"] = prof
        v = api.validate(proj, "day2/case.json", "case", doc)
        assert v["profiles_check"]["status"] == st and v["valid"], prof
    base = json.loads((proj / "m5_batch" / "base_case.json").read_text("utf-8-sig"))   # batch base: no profiles
    assert api.validate(proj, "m5_batch/base_case.json", "case", base)["profiles_check"]["status"] == "no_profiles"
    doc["bess"]["soc_min"] = 2                                                   # layer 1 fails: not reported
    assert "profiles_check" not in api.validate(proj, "day2/case.json", "case", doc)


# ====================================================================== 例 40 paths (unit level)
@pytest.mark.parametrize("bad", ["../x.json", "a/../../x.json", "..", "/etc/passwd", "C:\\x.json", "c:x.json",
                                 "\\\\server\\share\\x.json", "//server/share/x.json", "a\\..\\..\\x.json",
                                 "x\x00.json", "", "   "])
def test_40a_paths_outside_refused(proj, bad):
    with pytest.raises(jsonio.PathError) as ei:
        jsonio.resolve(proj, bad, must_exist=False)
    assert ei.value.status in (400, 403)


def test_40a_symlink_out_refused(proj, tmp_path):
    (tmp_path / "secret.json").write_text("{}", encoding="utf-8")
    try:
        (proj / "link.json").symlink_to(tmp_path / "secret.json")
        (proj / "linkdir").symlink_to(tmp_path, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symbolic links not permitted here")
    for rel in ("link.json", "linkdir/secret.json"):
        with pytest.raises(jsonio.PathError):
            jsonio.resolve(proj, rel)
    assert "link.json" not in [f["path"] for f in api.list_files(proj)]


def test_40b_write_rules(proj):
    doc = json.loads((proj / "day2" / "case.json").read_text("utf-8-sig"))
    rd = api.read_file(proj, "day2/case.json")
    for rel, status in (("day2/case.txt", 403), ("m7_package/out/x.json", 404), ("nodir/x.json", 404)):
        with pytest.raises(api.ApiError) as ei:
            api.save(proj, rel, doc, "case", None)
        assert ei.value.status == status, rel
    (proj / "pk").mkdir()
    for n in ("manifest.json", "elements.json"):
        (proj / "pk" / n).write_text("{}", encoding="utf-8")
    with pytest.raises(api.ApiError) as ei:
        api.save(proj, "pk/case.json", doc, "case", None)
    assert ei.value.status == 403
    with pytest.raises(api.ApiError) as ei:                    # batch is read-only in this version
        api.save(proj, "m5_batch/batch_ci.json", {"case": "x"}, "batch", None)
    assert ei.value.status == 403
    with pytest.raises(api.ApiError) as ei:                    # stale etag
        api.save(proj, "day2/case.json", doc, "case", "0" * 64)
    assert ei.value.status == 409 and ei.value.code == "conflict"
    with pytest.raises(api.ApiError) as ei:                    # new file over an existing one
        api.save(proj, "day2/case.json", doc, "case", None)
    assert ei.value.status == 409 and ei.value.code == "exists"
    r = api.save(proj, "day2/case.json", doc, "case", rd["etag"])     # unchanged: not rewritten, same bytes
    assert r["etag"] == rd["etag"] and r["written"] is False


def test_40c_save_draft_promote(proj, capsys):
    rel = "day2/case.json"
    rd = api.read_file(proj, rel)
    bad = copy.deepcopy(rd["doc"])
    bad["bess"]["soc_min"] = 0.99
    before = (proj / rel).read_bytes()
    with pytest.raises(api.ApiError) as ei:                    # invalid: never the official file
        api.save(proj, rel, bad, "case", rd["etag"])
    assert ei.value.status == 422 and not ei.value.extra["validation"]["valid"]
    assert (proj / rel).read_bytes() == before
    d = api.save(proj, rel, bad, "case", rd["draft_etag"], mode="draft")
    assert d["path"] == "day2/case.draft.json" and (proj / d["path"]).is_file()
    assert not cli_valid(proj / d["path"], "case", capsys)
    files = {f["path"]: f for f in api.list_files(proj)}
    assert files["day2/case.json"]["has_draft"] and files["day2/case.draft.json"]["draft"]
    dr = api.read_file(proj, d["path"])
    assert dr["official"] == rel and dr["official_etag"] == rd["etag"]
    with pytest.raises(api.ApiError):                          # draft etag must be given once the draft exists
        api.save(proj, rel, bad, "case", None, mode="draft")
    fixed = copy.deepcopy(dr["doc"])
    fixed["bess"]["soc_min"] = 0.15
    s = api.save(proj, rel, fixed, "case", dr["official_etag"], promote_from=d["path"])
    assert s["draft_removed"] == "day2/case.draft.json" and not (proj / d["path"]).exists()
    assert cli_valid(proj / rel, "case", capsys)
    assert json.loads((proj / rel).read_text("utf-8"))["bess"]["soc_min"] == 0.15


# ====================================================================== 例 41 form model / widgets / fsm
def _deref(root, s):
    while isinstance(s, dict) and "$ref" in s:
        node = root
        for part in s["$ref"][2:].split("/"):
            node = node[part]
        s = {**node, **{k: v for k, v in s.items() if k != "$ref"}}
    return s


def _expected(root):
    """Naive enumeration of every field of a schema built by _build.py: {(pointer, variant): schema node}."""
    out, actions = {}, set()

    def obj(s, ptr, variant=None):
        s = _deref(root, s)
        for k, sub in s.get("properties", {}).items():
            prop(sub, f"{ptr}/{k}", variant)

    def prop(s, ptr, variant):
        s = _deref(root, s)
        branches = [_deref(root, b) for b in s.get("oneOf", [])]
        items = _deref(root, s.get("items", {}))
        pats = {p: v for p, v in s.get("patternProperties", {}).items() if p != "^_"}
        if any(b.get("type") == "object" for b in branches):           # template: preset | file | inline
            out[(ptr, variant)] = s
            for b in branches:
                if b.get("type") == "object":
                    obj(b, ptr)
        elif "oneOf" in items:                                         # events
            out[(ptr, variant)] = s
            for b in items["oneOf"]:
                b = _deref(root, b)
                obj(b, ptr + "/*", b["properties"]["kind"]["const"])
        elif pats:                                                     # gate
            out[(ptr, variant)] = s
            for pat, ps in pats.items():
                ps = _deref(root, ps)
                (fname, fs), = ps["properties"].items()
                for a in sorted(actions):
                    for suf in ("", "@G", "@I"):
                        if re.search(pat, a + suf):
                            out[(f"{ptr}/{a}{suf}/{fname}", variant)] = _deref(root, fs)
        elif s.get("type") == "object" or ("properties" in s and "type" not in s):
            obj(s, ptr, variant)
        else:
            if "enum" in items:
                actions.update(x for x in items["enum"] if isinstance(x, str) and "." in x or x == "gen")
            out[(ptr, variant)] = s

    obj(root, "")
    return out


@pytest.mark.parametrize("kind", ["case", "template"])
def test_41a_form_model_covers_every_schema_field(kind):
    sch = build()[kind]                         # the generator, not the committed file (drift guard)
    exp = _expected(sch)
    m = form_model(kind)
    got = {(f["pointer"], f.get("variant")): f for f in m["fields"]}
    assert len(got) == len(m["fields"])         # no duplicate descriptor
    assert set(got) == set(exp)
    for key, f in got.items():
        s = exp[key]
        assert f["widget"] in WIDGETS
        if "title" in s:
            assert f["title"].startswith(s["title"]) or key[0].endswith("/" + f["key"]) and "（" in f["title"]
        for a, b in (("x-unit", "unit"), ("minimum", "minimum"), ("maximum", "maximum"), ("enum", "enum"),
                     ("exclusiveMinimum", "exclusiveMinimum"), ("exclusiveMaximum", "exclusiveMaximum")):
            if a in s:
                assert f[b] == s[a], (key, a)
        assert f["has_default"] == ("default" in s) and (not f["has_default"] or f["default"] == s["default"]), key
    # spot checks of the widget choice
    w = {k[0]: f["widget"] for k, f in got.items()}
    pre = "/template" if kind == "case" else ""
    assert w[f"{pre}/chain/G/deficit"] == "chain" and w[f"{pre}/gate"] == "gate-table"
    assert w[f"{pre}/gate/bess.discharge@G/soc_min"] == "pu-or-symbol"
    assert f"{pre}/gate/bess.charge_from_grid@I/soc_max" not in w            # pattern allows only @G
    if kind == "case":
        assert w["/disabled_rules"] == "multicheck" and w["/template"] == "oneof" and w["/events"] == "event-list"
        assert got[("/blackstart/soc_min", None)]["nullable"] and got[("/rated/pv_mw", None)]["required"]
        secs = {s["pointer"]: s for s in m["sections"]}
        assert secs["/bess"]["cross_field"] and secs["/rated"]["required"] and secs["/rated"]["comments"]


def test_41a_chain_is_marked_ordered_and_contract_unchanged():
    from fsm_mg.schema import load_schema
    for kind in ("case", "template", "batch"):
        txt = json.dumps(load_schema(kind))
        assert txt.count('"x-ordered": true') == 4
    s = load_schema("case")
    assert "x-ordered" not in json.dumps(s["properties"]["disabled_rules"])
    assert CONTRACT_VERSION == 2


def test_41b_renderer_registry_covers_widgets():
    js = (ROOT / "fsm_mg" / "ui" / "static" / "app.js").read_text("utf-8")
    block = re.search(r"const WIDGETS = \{(.*?)\};", js, re.S).group(1)
    keys = set(re.findall(r'"([a-z-]+)":', block))
    assert keys == set(WIDGETS)
    for kind in ("case", "template"):
        assert {f["widget"] for f in form_model(kind)["fields"]} <= keys
    # the page carries no business rule: no SOC thresholds or rule ids hard-coded in the script
    assert not re.search(r"soc_(min|max|isl|bs)\s*[<>]=?", js)
    assert "charge_from_grid" not in js


def test_41c_fsm_export(tmp_path, capsys):
    e = export()
    assert e["format"] == "fsm-mg.fsm" and e["format_version"] == 1 and e["editable"] is False
    assert [s["id"] for s in e["states"]] == [m.value for m in Mode]
    assert [(t["id"], t["from"], t["to"], t["trigger"]) for t in e["transitions"]] == \
        [(k, a.value, b.value, c) for k, (a, b, c) in TRANSITIONS.items()]
    assert set(TRANSITION_LABELS_ZH) == set(TRANSITIONS) and all(t["label"] for t in e["transitions"])
    assert all("disabled" not in t for t in e["transitions"])
    assert not set(e["reserved"]) & set(e)
    marked = export(["M11", "M02"])
    assert [t["id"] for t in marked["transitions"] if t["disabled"]] == ["M02", "M11"]
    # CLI = API
    assert cli.main(["fsm", "--out", str(tmp_path / "f.json"), "--case", str(ROOT / "examples/day2/case.json")]) == 0
    capsys.readouterr()
    assert json.loads((tmp_path / "f.json").read_text("utf-8")) == api.fsm(ROOT / "examples", "day2/case.json")


# ====================================================================== 例 42 round trip
@pytest.mark.parametrize("rel", EXAMPLE_FILES)
def test_42a_examples_load_validate_save_read_back(proj, rel, capsys):
    orig_text = (proj / rel).read_text("utf-8-sig")
    rd = api.read_file(proj, rel)
    assert rd["editable"] and rd["kind"] in ("case", "template")
    form = json.loads(json.dumps(rd["doc"]))        # what a browser would send back (2.0 may come back as 2)
    form = json.loads(json.dumps(form).replace(".0,", ",").replace(".0}", "}").replace(".0]", "]"))
    form["_m8_check"] = "x"                         # one real change, so the file is rewritten
    res = api.save(proj, rel, form, rd["kind"], rd["etag"])
    assert res["validation"]["valid"] and res["written"]
    back = json.loads((proj / rel).read_text("utf-8"))
    assert back.pop("_m8_check") == "x"
    assert json_equal(back, json.loads(orig_text))
    assert strict_eq(back, json.loads(orig_text))   # number forms kept from the file (2.0 stays 2.0)
    assert cli_valid(proj / rel, rd["kind"], capsys)
    assert all(k in json.dumps(back, ensure_ascii=False) for k in re.findall(r'"(_\w+)"', orig_text))


def test_42b_one_change_only_that_field(proj, capsys):
    rel = "m3_blackstart/case.json"
    rd = api.read_file(proj, rel)
    doc = copy.deepcopy(rd["doc"])
    doc["_note"] = "改了注释"
    doc["bess"]["soc0"] = 0.65
    fd = api.format_doc(proj, rel, doc)
    assert fd["changes"] == [{"pointer": "/_note", "old": rd["doc"]["_note"], "new": "改了注释"},
                             {"pointer": "/bess/soc0", "old": 0.7, "new": 0.65}]
    api.save(proj, rel, doc, "case", rd["etag"])
    back = json.loads((proj / rel).read_text("utf-8"))
    assert api.changes(rd["doc"], back) == fd["changes"]
    assert fd["text"] == (proj / rel).read_text("utf-8")      # the preview is exactly what was written


def test_42b_comment_edit_does_not_change_results(proj, tmp_path, capsys):
    rel = "day2/case.json"
    assert cli.main(["run", str(proj / rel), "--out", str(tmp_path / "a")]) == 0
    rd = api.read_file(proj, rel)
    doc = copy.deepcopy(rd["doc"])
    doc["_note"] = "只改注释"
    doc["rated"]["_note"] = "铭牌值来源：测试"
    api.save(proj, rel, doc, "case", rd["etag"])
    assert cli.main(["run", str(proj / rel), "--out", str(tmp_path / "b")]) == 0
    capsys.readouterr()
    for n in ("timeseries.csv", "summary.json", "feasibility.csv", "snapshots.json"):
        assert (tmp_path / "a" / n).read_bytes() == (tmp_path / "b" / n).read_bytes(), n


def test_42c_bom_utf8_lf(proj):
    rel = "day2/case.json"
    p = proj / rel
    p.write_bytes(b"\xef\xbb\xbf" + p.read_text("utf-8-sig").replace("\n", "\r\n").encode("utf-8"))
    rd = api.read_file(proj, rel)
    assert rd["bom"] and rd["doc"]["_note"].startswith("合成数据")
    before = p.read_bytes()
    assert api.save(proj, rel, rd["doc"], "case", rd["etag"])["written"] is False    # unchanged: not rewritten
    assert p.read_bytes() == before
    doc = copy.deepcopy(rd["doc"])
    doc["bess"]["soc0"] = 0.55
    assert api.save(proj, rel, doc, "case", rd["etag"])["written"] is True
    data = p.read_bytes()
    assert not data.startswith(b"\xef\xbb\xbf") and b"\r\n" not in data and data.endswith(b"}\n")
    assert "合成数据" in data.decode("utf-8")


def test_42d_list_files(proj):
    files = {f["path"]: f for f in api.list_files(proj)}
    assert files["m5_batch/batch_ci.json"]["kind"] == "batch" and not files["m5_batch/batch_ci.json"]["editable"]
    assert files["m7_package/package.json"]["kind"] is None
    assert all(f["editable"] for r, f in files.items() if r in EXAMPLE_FILES)


def test_42e_keep_unchanged_and_dumps():
    old = {"a": 2.0, "b": [1.0, {"c": 3.0}], "d": "x"}
    new = {"d": "x", "a": 2, "b": [1, {"c": 4}], "e": 5}
    m = jsonio.keep_unchanged(old, new)
    assert strict_eq(m, {"d": "x", "a": 2.0, "b": [1.0, {"c": 4}], "e": 5})
    txt = jsonio.dumps({"s": {"x": 1, "y": [1, 2]}, "t": [], "u": {}})
    assert json.loads(txt) == {"s": {"x": 1, "y": [1, 2]}, "t": [], "u": {}} and txt.endswith("\n")
    with pytest.raises(ValueError):
        jsonio.dumps({"x": float("nan")})


def test_42f_packaging_includes_static():
    py = (ROOT / "pyproject.toml").read_text("utf-8")
    assert '"fsm_mg.ui"' in py and '"static/*"' in py
    for n in ("index.html", "app.js", "app.css"):
        assert (ROOT / "fsm_mg" / "ui" / "static" / n).is_file()


def test_40d_project_dir_given_through_a_link(proj, tmp_path):
    """The --dir path may differ from its resolved form (Windows 8.3 short names, macOS /var, links)."""
    link = tmp_path / "via_link"
    try:
        link.symlink_to(proj, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("symbolic links not permitted here")
    assert any(f["path"] == "day2/case.json" for f in api.list_files(link))
    rd = api.read_file(link, "day2/case.json")
    doc = copy.deepcopy(rd["doc"])
    doc["_note"] = "via link"
    assert api.save(link, "day2/case.json", doc, "case", rd["etag"])["written"]
    assert api.validate(link, "day2/case.json", "case", doc)["rated_check"]["status"] == "ok"
