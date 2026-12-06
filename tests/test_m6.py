"""M6 hand-check cases: front-end contract (JSON Schema for case.json / template.json / batch.json).
docs/step1-design.md §10.3, §12 例 22–25.

Two-layer contract: layer 1 = schema (per field; the panel can check it while typing),
layer 2 = Python cross-field rules. Each bad input below is caught by exactly the layer stated.
"""
import copy
import dataclasses
import glob
import json
from pathlib import Path

import pytest

from fsm_mg import config as cfg
from fsm_mg.config import ConfigError, case_from_dict, load_case, load_template_file
from fsm_mg.engine import run
from fsm_mg.events import EventError, check_stacking, parse_events
from fsm_mg.io import read_profiles
from fsm_mg.schema import defaults, errors, load_schema
from fsm_mg.schemas._build import build, dump
from fsm_mg.templates import PRESETS, TemplateError, resolve_template

ROOT = Path(__file__).resolve().parents[1]
GOOD = {"horizon": {"step_h": 1, "hours": 24}, "bess": {"p_mw": 1, "e_mwh": 4},
        "grid": {"p_import_max_mw": 3}, "rated": {"pv_mw": 10, "wt_mw": 10, "load_imp_mw": 10, "load_non_mw": 10}}


def _with(path: str, value):
    """GOOD with one field set; path 'a/b' (creates sections)."""
    raw = copy.deepcopy(GOOD)
    node = raw
    keys = path.split("/")
    for k in keys[:-1]:
        node = node.setdefault(k, {})
    node[keys[-1]] = value
    return raw


def _tpl_dict(t):
    return {"id": t.id, "chain": t.chain, "gate": t.gate, "gen_policy_I": t.gen_policy_I}


# ------------------------------------------------------------------ 例 22 contract == code
def test_case22a_committed_schemas_equal_generator():
    for name, s in build().items():
        assert (ROOT / "fsm_mg" / "schemas" / f"{name}.schema.json").read_text(encoding="utf-8") == dump(s), \
            f"{name}.schema.json is stale: run python -m fsm_mg.schemas._build"


@pytest.mark.parametrize("section, cls", [("horizon", cfg.Horizon), ("bess", cfg.Bess), ("grid", cfg.Grid),
                                          ("gen", cfg.Gen), ("loads", cfg.Loads),
                                          ("blackstart", cfg.Blackstart)])
def test_case22b_schema_fields_and_defaults_equal_dataclass(section, cls):
    props = load_schema("case")["properties"][section]["properties"]
    fields = {f.name: f for f in dataclasses.fields(cls)}
    assert set(props) == set(fields)
    sd = defaults("case", section)
    for name, f in fields.items():
        if f.default is dataclasses.MISSING:
            assert name not in sd and name in load_schema("case")["properties"][section]["required"]
        else:
            assert sd[name] == pytest.approx(f.default) if isinstance(f.default, float) else sd[name] == f.default


def test_case22c_top_level_fields_equal_case():
    props = set(load_schema("case")["properties"])
    fields = {f.name for f in dataclasses.fields(cfg.Case)} - {"base_dir"}
    assert props - {"schema_version"} == fields        # schema_version: contract metadata, not a Case field
    assert defaults("case")["max_device_events"] == 1
    assert defaults("case")["template"] == "storage_first__load_following"


def test_case22d_every_example_preset_and_batch_spec_validates():
    cases = glob.glob(str(ROOT / "examples" / "*" / "*case*.json"))
    assert len(cases) >= 4
    for p in cases:
        assert errors(json.loads(Path(p).read_text(encoding="utf-8")), "case") == [], p
    for p in glob.glob(str(ROOT / "examples" / "*" / "batch*.json")):
        assert errors(json.loads(Path(p).read_text(encoding="utf-8")), "batch") == [], p
    for t in PRESETS.values():
        assert errors(_tpl_dict(t), "template") == [], t.id
        assert errors(_with("template", t.id), "case") == []


# ------------------------------------------------------------------ 例 23 layer 1 rejects (with JSON pointer)
BAD_L1 = [
    ("horizon/step_h", 0.5, "/horizon/step_h"),                 # only 1 h or 15 min
    ("bess/soc_min", 1.2, "/bess/soc_min: 1.2 > maximum 1"),
    ("bess/eta_ch", 0, "/bess/eta_ch: 0 <= exclusiveMinimum 0"),
    ("bess/p_kw", 1.0, "/bess: unknown key 'p_kw'"),           # typo of a field name
    ("grid", {"p_export_max_mw": 1}, "/grid: missing required 'p_import_max_mw'"),
    ("gen/n_duty", 1.5, "/gen/n_duty: expected integer"),
    ("gen/policy_I", "peak_shaving", "/gen/policy_I"),
    ("gen", {"n_duty": 2}, "/gen: missing required 'p_unit_mw'"),                    # units installed but no unit rating
    ("disabled_rules", ["M12"], "/disabled_rules/0"),
    ("events", [{"kind": "islanding", "t_h": 1, "dur_h": 2}], "/events/0: matches none of oneOf"),
    ("events", [{"kind": "bess_derate", "t_h": 1, "dur_h": 2, "fraction": 1.0}], "/events/0"),
    ("events", [{"kind": "re_drop", "t_h": 1, "dur_h": 2}], "/events/0"),   # k is required
    ("events", [{"kind": "unplanned_islanding", "dur_h": 2}], "/events/0"),  # t_h is required
    ("template", "storage_first", "/template: matches none of oneOf"),       # not a preset id
    ("template", {"chain": {"I": {"deficit": ["grid.import"]}}}, "/template"),
    ("template", {"chain": {"D": {"deficit": ["bess.discharge"]}}}, "/template"),
    ("template", {"gate": {"gen": {"soc_min": 0.3}}}, "/template"),   # gate on an action without SOC gate
    ("template", {"gate": {"bess.discharge": {"soc_min": "SOC_foo"}}}, "/template"),
]


@pytest.mark.parametrize("path, value, msg", BAD_L1)
def test_case23_schema_rejects(path, value, msg):
    raw = _with(path, value)
    errs = errors(raw, "case")
    assert errs and any(e.startswith(msg) or msg in e for e in errs), errs
    with pytest.raises(ConfigError, match="schema"):
        case_from_dict(raw)


def test_case23b_comment_keys_allowed_everywhere():
    raw = _with("bess/_why", "厂家样本 2026-10")
    raw["_note"] = "x"
    raw["events"] = [{"_src": "调度令", "kind": "unplanned_islanding", "t_h": 1, "dur_h": 2}]
    assert errors(raw, "case") == []
    case_from_dict(raw)


# ------------------------------------------------------------------ 例 24 layer 2 (cross-field) rejects
def test_case24_cross_field_rules_pass_schema_but_fail_python():
    bad = [
        (_with("bess", {"p_mw": 1, "e_mwh": 4, "soc_min": 0.5, "soc_max": 0.4}), ConfigError, "soc_min < soc_max"),
        (_with("gen", {"p_unit_mw": 1, "n_duty": 1, "start_soc": 0.6, "stop_soc": 0.5}), ConfigError, "start_soc"),
        (_with("loads", {"soc_restore": 0.3, "soc_shed": 0.25}), ConfigError, "hysteresis"),
        (_with("blackstart", {"enabled": True, "soc_min": 0.2}), ConfigError, "blackstart.soc_min"),
    ]
    for raw, exc, msg in bad:
        assert errors(raw, "case") == []
        with pytest.raises(exc, match=msg):
            case_from_dict(raw)
    # template chain rule: charge_from_grid must be last
    t = {"chain": {"G": {"deficit": ["bess.charge_from_grid", "bess.discharge", "grid.import"]}}}
    assert errors(t, "template") == []
    with pytest.raises(TemplateError, match="must be last"):
        resolve_template(t)
    # I: gen before grid-forming BESS
    t = {"chain": {"I": {"deficit": ["gen", "bess.discharge"]}}}
    assert errors(t, "template") == []
    with pytest.raises(TemplateError, match="slack"):
        resolve_template(t)
    # events: two islandings overlap
    ev = [{"kind": "unplanned_islanding", "t_h": 1, "dur_h": 4}, {"kind": "planned_islanding", "t_h": 3, "dur_h": 2, "grid_available_during": True}]
    raw = _with("events", ev)
    assert errors(raw, "case") == []
    c = case_from_dict(raw)
    with pytest.raises(EventError, match="overlap"):
        check_stacking(parse_events(c.events), c.max_device_events)


# ------------------------------------------------------------------ 例 25 template.json file round trip
def test_case25_template_json_file_equals_preset(tmp_path):
    src = ROOT / "examples" / "day2"
    t = PRESETS["reserve_first__load_following"]
    (tmp_path / "my_template.json").write_text(json.dumps({"_note": "同 reserve_first__load_following",
                                                           **_tpl_dict(t), "id": "my"}), encoding="utf-8")
    raw = json.loads((src / "case.json").read_text(encoding="utf-8"))
    raw["template"] = "my_template.json"
    raw["profiles"] = str(src / "profiles.csv")
    assert errors(raw, "case") == []
    c = case_from_dict(raw, tmp_path)
    tpl = resolve_template(c.template)
    assert tpl.chain == t.chain and tpl.gate == t.gate and tpl.id == "my"
    ref = load_case(src / "case.json")
    prof = read_profiles(src / "profiles.csv")
    a, b = run(c, prof, tpl).rows, run(ref, prof, resolve_template(ref.template)).rows
    assert [(r["t_h"], r["p_bess"], r["p_grid"], r["p_gen"]) for r in a] == \
        [(r["t_h"], r["p_bess"], r["p_grid"], r["p_gen"]) for r in b]
    (tmp_path / "bad.json").write_text(json.dumps({"chain": {"I": {"surplus": ["grid.export"]}}}), encoding="utf-8")
    with pytest.raises(ConfigError, match="/chain/I/surplus/0"):
        load_template_file(tmp_path / "bad.json")


def test_case25b_cli_schema_validate(tmp_path, capsys):
    from fsm_mg.cli import main
    assert main(["schema", "validate", str(ROOT / "examples" / "m3_blackstart" / "case.json")]) == 0
    p = tmp_path / "c.json"
    p.write_text(json.dumps(_with("bess", {"p_mw": 1, "e_mwh": 4, "soc_min": 0.5, "soc_max": 0.4})), encoding="utf-8")
    capsys.readouterr()
    assert main(["schema", "validate", str(p)]) == 1
    out = json.loads(capsys.readouterr().out)
    assert out["schema_errors"] == [] and "soc_min < soc_max" in out["cross_field_error"]
    assert main(["schema", "dump", "--out", str(tmp_path / "s")]) == 0
    assert (tmp_path / "s" / "template.schema.json").exists()


# ------------------------------------------------------------------ 例 27 safeguards around strictness (v0.8)
FIXTURES = json.loads((ROOT / "tests" / "fixtures" / "contract.json").read_text(encoding="utf-8"))["fixtures"]


@pytest.mark.parametrize("fx", FIXTURES, ids=[f["name"] for f in FIXTURES])
def test_case27a_shared_fixtures_same_verdict(fx):
    """Same fixtures are run through Ajv in CI (tools/contract/ajv_check.mjs): both must agree."""
    assert (errors(fx["data"], fx["schema"]) == []) is fx["valid"], errors(fx["data"], fx["schema"])


def test_case27b_retired_key_hint_and_migrate(tmp_path):
    from fsm_mg.schema import migrate
    raw = _with("blackstart", {"enabled": True, "k16_after_m11": False})
    (e,) = errors(raw, "case")
    assert e.startswith("/blackstart: retired key 'k16_after_m11' (since v0.7)") and "k16_mode" in e
    new, notes = migrate(raw)
    assert new["blackstart"] == {"enabled": True, "k16_mode": "off"} and errors(new, "case") == []
    assert notes == ['/blackstart/k16_after_m11 = false -> /blackstart/k16_mode = "off"']
    assert "k16_after_m11" in raw["blackstart"]                        # input not modified
    both = _with("blackstart", {"k16_after_m11": True, "k16_mode": "lookahead"})
    new, notes = migrate(both)
    assert new["blackstart"] == {"k16_mode": "lookahead"} and "already set" in notes[0]
    # CLI: migrate writes a new file, never overwrites the input unless asked
    from fsm_mg.cli import main
    src = tmp_path / "old.json"
    src.write_text(json.dumps(raw), encoding="utf-8")
    assert main(["schema", "migrate", str(src), "--out", str(tmp_path / "new.json")]) == 0
    assert json.loads((tmp_path / "new.json").read_text(encoding="utf-8"))["blackstart"]["k16_mode"] == "off"
    assert "k16_after_m11" in json.loads(src.read_text(encoding="utf-8"))["blackstart"]


def test_case27c_newer_contract_version_refused_with_clear_message():
    (e,) = errors({**GOOD, "schema_version": 3, "new_field_from_future": 1}, "case")
    assert e.startswith("/schema_version: file is for contract version 3") and "update fsm-mg" in e
    assert errors({**GOOD, "schema_version": 1}, "case") == []
    assert errors({**GOOD, "schema_version": 2}, "case") == []
    from fsm_mg.schema import CONTRACT_VERSION
    from fsm_mg.schemas import _build
    assert _build.CONTRACT_VERSION == CONTRACT_VERSION


def test_case27d_non_finite_numbers_rejected():
    # Python's json accepts NaN / Infinity; every comparison with NaN is False, so range checks alone pass it
    for v in (float("nan"), float("inf"), -float("inf")):
        errs = errors(_with("bess/soc0", v), "case")
        assert errs and "non-finite" in errs[0]
    assert errors(json.loads('{"bess": {"p_mw": NaN, "e_mwh": 4}, "grid": {"p_import_max_mw": 3}}'), "case")


def test_case27e_oneof_reports_the_meant_branch():
    from fsm_mg.schema import error_details
    raw = _with("events", [{"kind": "bess_derate", "t_h": 1, "dur_h": 2, "fraction": 1.0, "unit": 1}])
    errs = errors(raw, "case")
    assert "/events/0/fraction: 1.0 >= exclusiveMaximum 1" in errs and "/events/0: unknown key 'unit'" in errs
    d = error_details(_with("bess/soc_min", 1.2), "case")
    assert d == [{"pointer": "/bess/soc_min", "message": "1.2 > maximum 1", "title": "SOC 下限"}]
    errs = errors(_with("template", {"chain": {"I": {"deficit": ["grid.import"]}}}), "case")
    assert errs == ['/template/chain/I/deficit/0: "grid.import" not one of ["bess.discharge", "gen"]']


def test_case27f_bom_and_integer_float(tmp_path):
    src = ROOT / "examples" / "day2"
    raw = json.loads((src / "case.json").read_text(encoding="utf-8"))
    raw["profiles"] = "p.csv"
    raw["gen"]["n_duty"] = 3.0                                         # a form serialising 3 as 3.0
    (tmp_path / "case.json").write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8-sig")   # Notepad BOM
    (tmp_path / "p.csv").write_text((src / "profiles.csv").read_text(encoding="utf-8"), encoding="utf-8-sig")  # Excel
    c = load_case(tmp_path / "case.json")
    assert c.gen.n_duty == 3 and isinstance(c.gen.n_duty, int)
    assert read_profiles(tmp_path / "p.csv") == read_profiles(src / "profiles.csv")


# ------------------------------------------------------------------ 例 30 planned islanding: grid_available_during required (v0.12)
def test_case30_planned_islanding_requires_grid_available_during():
    from fsm_mg.events import EventError, parse_events
    ev = {"kind": "planned_islanding", "t_h": 3, "dur_h": 2}
    (e,) = errors(_with("events", [ev]), "case")
    assert e.startswith("/events/0: missing required 'grid_available_during'") and "T_enter" in e
    with pytest.raises(EventError, match="grid_available_during"):
        parse_events([ev])                                   # Python path without schema check also refuses
    for v in (True, False):
        assert errors(_with("events", [{**ev, "grid_available_during": v}]), "case") == []
        assert parse_events([{**ev, "grid_available_during": v}])[0].grid_available_during is v
