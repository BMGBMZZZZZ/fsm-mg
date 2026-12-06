"""Case configuration: dataclasses, loading and validation.

Units: MW, MWh, h, per-unit SOC. See docs/step1-design.md §10.1.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field, fields
from pathlib import Path
from typing import Any


class ConfigError(ValueError):
    """Raised when a case file is invalid. `details` (v0.21, M8): [{message, pointers}] with the JSON pointers of
    the fields each violation involves, for the panel; str(exc) is unchanged ("; "-joined messages)."""

    def __init__(self, message: str = "", details: list[dict] | None = None):
        super().__init__(message)
        self.details = details if details is not None else [{"message": message, "pointers": []}]


@dataclass
class Horizon:
    step_h: float = 1.0          # 1 h default, 0.25 h optional
    hours: float = 8760.0


@dataclass
class Bess:
    """Aggregated equivalent BESS (all units lumped into one)."""
    p_mw: float
    e_mwh: float
    soc0: float = 0.5
    soc_min: float = 0.1
    soc_max: float = 0.95
    soc_isl: float = 0.5         # reserve kept for islanding (reserve_first template)
    soc_bs: float = 0.15         # black-start reserve (M11, optional)
    eta_ch: float = 0.95
    eta_dis: float = 0.95
    gf_headroom_mw: float = 0.0  # grid-forming headroom (v0.16): off-grid (I, B) the BESS is the only grid-forming
                                 # source and keeps this much P in both directions out of the dispatch


@dataclass
class Grid:
    p_import_max_mw: float
    p_export_max_mw: float = 0.0
    allow_export: bool = True
    t_enter_h: float = 300.0 / 3600.0   # IEEE 1547-2018 enter-service delay, default 300 s


@dataclass
class Gen:
    """N identical diesel units: duty units dispatch on demand, standby only replaces failed duty units."""
    p_unit_mw: float = 0.0
    n_duty: int = 0
    n_standby: int = 0
    p_min_pu: float = 0.3
    allow_in_G: bool = True
    policy_I: str = "load_following"     # load_following | cycle_charging
    soc_set: float = 0.8                 # cycle_charging: charge target and stop threshold
    start_soc: float = 0.3               # L2 guard (I): start when SOC <= start_soc
    stop_soc: float = 0.5                # L2 guard (I, load_following): stop when SOC >= stop_soc after min run
    min_run_h: float = 1.0               # L2 guard: station minimum run time
    t_start_h: float = 0.0               # start-up delay; 0 = available at once (on-demand emergency start allowed)


@dataclass
class Loads:
    soc_restore: float = 0.6
    soc_shed: float = 0.2                # informative; hysteresis check
    dsoc_min: float = 0.1
    t_off_min_h: float = 1.0


@dataclass
class Blackstart:
    """B mode (M07-M10): fixed duration, critical load restored on a linear ramp (staged midpoints)."""
    enabled: bool = False                # also arms the SOC_bs reserve floor in G/I and M11
    duration_h: float = 1.0              # fixed black-start duration T_bs
    soc_min: float | None = None         # M07 needs SOC > soc_min; None -> bess.soc_min
    stages: int = 4                      # ramp discretisation: stage k serves (k - 0.5) / stages of critical load
    max_attempts: int = 1                # attempts per outage (M09 -> D -> M07 retry)
    retry_interval_h: float = 1.0 / 6.0  # min time between M09 and the next M07 (legacy typical 10 min)
    k16_mode: str = "lookahead"          # entry check after a controlled shutdown (M11):
                                         #  lookahead: pre-simulate B over T_bs, start only if no stage runs short
                                         #  simple   : P_RE >= P_imp at the current step (v0.3-v0.6 behaviour)
                                         #  off      : no extra check (start as soon as the other M07 conditions hold)
    hold_h: float | None = None          # lookahead: after M08 the island must also hold P_imp this long in full
                                         # (BESS >= blackstart.soc_min); None -> duration_h (T_bs), v0.10 default


@dataclass
class Rated:
    """Nameplate ratings (v0.20, required in case.json): the element registry of the delivery package uses them,
    the engine does not. pv_mw is the AC-side rating (inverter, MWac), not MWp; loads are the design maximum
    demand of each class. 0 = not installed. Profiles above rating + RATED_TOL_MW give warnings only."""
    pv_mw: float
    wt_mw: float
    load_imp_mw: float
    load_non_mw: float


RATED_TOL_MW = 1e-6     # = checks.TOL_P: warn exactly when package self-check C04 (|P| <= rated_MW) would fail
RATED_COLS = (("PV", "pv_mw", "pv_mw"), ("WIND", "wt_mw", "wt_mw"),
              ("LOAD_IMP", "load_imp_mw", "load_imp_mw"), ("LOAD_NONIMP", "load_non_mw", "load_non_mw"))


def rated_warnings(rated: "Rated", profile_sets: dict[str, list[dict]]) -> list[dict]:
    """Curve maximum above nameplate + RATED_TOL_MW, per element and profile set (warnings, never errors)."""
    out = []
    for tid, attr, col in RATED_COLS:
        mw = getattr(rated, attr)
        for name, rows in profile_sets.items():
            cmax = max((r[col] for r in rows), default=0.0)
            if cmax > mw + RATED_TOL_MW:
                out.append({"element": tid, "profile": name, "rated_mw": mw, "curve_max_mw": cmax,
                            "over_pct": None if mw <= 0 else round((cmax / mw - 1) * 100, 3)})
    return out


@dataclass
class Case:
    horizon: Horizon
    bess: Bess
    grid: Grid
    gen: Gen
    loads: Loads
    blackstart: Blackstart
    template: Any = "storage_first__load_following"   # preset id or inline dict
    events: list[dict] = field(default_factory=list)
    profiles: str | None = None
    disabled_rules: list[str] = field(default_factory=list)
    max_device_events: int = 1           # stacking: islanding x at most this many concurrent device events
    base_dir: Path = Path(".")
    rated: Rated | None = None           # required in case.json (v0.20); None only for cases built in code

    @property
    def bs_hold_h(self) -> float:
        """Look-ahead hold after M08: blackstart.hold_h, or T_bs when not set (v0.10)."""
        return self.blackstart.duration_h if self.blackstart.hold_h is None else self.blackstart.hold_h

    @property
    def bs_soc_min(self) -> float:
        return self.bess.soc_min if self.blackstart.soc_min is None else self.blackstart.soc_min

    def param(self, name: str) -> float:
        """Resolve a symbolic threshold used in template gates (e.g. 'SOC_isl')."""
        table = {
            "SOC_min": self.bess.soc_min,
            "SOC_max": self.bess.soc_max,
            "SOC_isl": self.bess.soc_isl,
            "SOC_bs": self.bess.soc_bs,
            "SOC_restore": self.loads.soc_restore,
        }
        if name not in table:
            raise ConfigError(f"unknown symbolic parameter {name!r}")
        return table[name]


def _build(cls, data: dict | None, section: str):
    data = {k: v for k, v in (data or {}).items() if not k.startswith("_")}   # '_' keys are comments
    ints = {f.name for f in fields(cls) if f.type in ("int", int)}
    for k in ints & set(data):      # JSON 2.0 is a valid integer (JSON Schema); store it as int
        if isinstance(data[k], float) and data[k].is_integer():
            data[k] = int(data[k])
    try:
        return cls(**data)
    except TypeError as exc:
        raise ConfigError(f"[{section}] {exc}", [{"message": f"[{section}] {exc}", "pointers": [f"/{section}"]}]) from None


def load_case(path: str | Path) -> Case:
    path = Path(path)
    raw = json.loads(path.read_text(encoding="utf-8-sig"))
    return case_from_dict(raw, base_dir=path.parent)


def case_from_dict(raw: dict, base_dir: Path | str = ".", check_schema: bool = True) -> Case:
    """Build and validate a case. Layer 1: JSON Schema (fsm_mg/schemas/case.schema.json, the
    front-end contract, per-field); layer 2: validate_case (cross-field). docs §10.3."""
    if check_schema:
        from .schema import error_details
        det = error_details(raw, "case")
        if det:
            errs = [f"{e['pointer']}: {e['message']}" for e in det]
            raise ConfigError("schema: " + "; ".join(errs),
                              [{"message": m, "pointers": [e["pointer"]]} for m, e in zip(errs, det)])
    if "bess" not in raw or "grid" not in raw:
        raise ConfigError("case needs 'bess' and 'grid' sections")
    if "rated" not in raw:
        raise ConfigError("case needs a 'rated' section (nameplate ratings: pv_mw AC side, wt_mw, "
                          "load_imp_mw, load_non_mw = design maximum demand), v0.20")
    template = raw.get("template", "storage_first__load_following")
    if isinstance(template, str) and template.endswith(".json"):
        try:
            template = load_template_file(Path(base_dir) / template)
        except ConfigError as exc:   # the error is in another file: point at the reference
            raise ConfigError(str(exc), [{"message": str(exc), "pointers": ["/template"]}]) from None
    case = Case(
        horizon=_build(Horizon, raw.get("horizon"), "horizon"),
        bess=_build(Bess, raw["bess"], "bess"),
        grid=_build(Grid, raw["grid"], "grid"),
        gen=_build(Gen, raw.get("gen"), "gen"),
        loads=_build(Loads, raw.get("loads"), "loads"),
        blackstart=_build(Blackstart, raw.get("blackstart"), "blackstart"),
        template=template,
        events=list(raw.get("events", [])),
        profiles=raw.get("profiles"),
        disabled_rules=list(raw.get("disabled_rules", [])),
        max_device_events=int(raw.get("max_device_events", 1)),   # 2.0 -> 2 (valid JSON Schema integer)
        base_dir=Path(base_dir),
        rated=_build(Rated, raw["rated"], "rated"),
    )
    validate_case(case)
    return case


def load_template_file(path: str | Path) -> dict:
    """template.json -> inline template dict (schema-checked; chain rules in templates.validate_template)."""
    from .schema import errors
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ConfigError(f"template file {path}: {exc}") from None
    errs = errors(raw, "template")
    if errs:
        raise ConfigError(f"template file {path}: schema: " + "; ".join(errs))
    return {k: v for k, v in raw.items() if not k.startswith("_")}


def validate_case(case: Case) -> None:
    b, h, l = case.bess, case.horizon, case.loads
    errs: list[str] = []
    details: list[dict] = []

    def add(msg: str, *pointers: str) -> None:     # message text unchanged since v0.20; pointers for the panel
        errs.append(msg)
        details.append({"message": msg, "pointers": list(pointers)})

    if h.step_h not in (1.0, 0.25):
        add("horizon.step_h must be 1 or 0.25", "/horizon/step_h")
    if case.rated is not None:
        bad = [a for _, a, _ in RATED_COLS
               if not isinstance(getattr(case.rated, a), (int, float)) or not getattr(case.rated, a) >= 0]
        if bad:
            add(f"rated: {bad} must be >= 0", *(f"/rated/{a}" for a in bad))
    if not (0 <= b.soc_min < b.soc_max <= 1):
        add("bess: need 0 <= soc_min < soc_max <= 1", "/bess/soc_min", "/bess/soc_max")
    if not (b.soc_min <= b.soc0 <= b.soc_max):
        add("bess.soc0 outside [soc_min, soc_max]", "/bess/soc0", "/bess/soc_min", "/bess/soc_max")
    if not (b.soc_min <= b.soc_isl <= b.soc_max):
        add("bess.soc_isl outside [soc_min, soc_max]", "/bess/soc_isl", "/bess/soc_min", "/bess/soc_max")
    if b.p_mw < 0 or b.e_mwh <= 0:
        add("bess: p_mw >= 0 and e_mwh > 0 required", "/bess/p_mw", "/bess/e_mwh")
    if b.gf_headroom_mw < 0 or (b.p_mw > 0 and b.gf_headroom_mw >= b.p_mw):
        add("bess: need 0 <= gf_headroom_mw < p_mw (grid-forming headroom)", "/bess/gf_headroom_mw", "/bess/p_mw")
    if not (0 < b.eta_ch <= 1 and 0 < b.eta_dis <= 1):
        add("bess: efficiencies must be in (0, 1]", "/bess/eta_ch", "/bess/eta_dis")
    if case.gen.n_duty < 0 or case.gen.n_standby < 0:
        add("gen: unit counts must be >= 0", "/gen/n_duty", "/gen/n_standby")
    if case.gen.policy_I not in ("load_following", "cycle_charging"):
        add("gen.policy_I must be load_following or cycle_charging", "/gen/policy_I")
    g = case.gen
    if not (0 <= g.p_min_pu <= 1):
        add("gen.p_min_pu must be in [0, 1]", "/gen/p_min_pu")
    if g.min_run_h < 0 or g.t_start_h < 0:
        add("gen: min_run_h and t_start_h must be >= 0", "/gen/min_run_h", "/gen/t_start_h")
    if g.n_duty + g.n_standby > 0:
        if g.p_unit_mw <= 0:
            add("gen: p_unit_mw > 0 required when units are installed", "/gen/p_unit_mw", "/gen/n_duty", "/gen/n_standby")
        if not (b.soc_min <= g.start_soc < g.stop_soc <= b.soc_max):
            add("gen: need soc_min <= start_soc < stop_soc <= soc_max",
                "/gen/start_soc", "/gen/stop_soc", "/bess/soc_min", "/bess/soc_max")
        if not (g.start_soc < g.soc_set <= b.soc_max):
            add("gen: need start_soc < soc_set <= soc_max", "/gen/start_soc", "/gen/soc_set", "/bess/soc_max")
    bs = case.blackstart
    if bs.enabled:
        if not (b.soc_min <= b.soc_bs < b.soc_isl):
            add("blackstart enabled: need soc_min <= soc_bs < soc_isl",
                "/bess/soc_bs", "/bess/soc_min", "/bess/soc_isl", "/blackstart/enabled")
        if bs.soc_min is not None and not (b.soc_min <= bs.soc_min < b.soc_bs):
            add("blackstart.soc_min must be in [bess.soc_min, bess.soc_bs)",
                "/blackstart/soc_min", "/bess/soc_min", "/bess/soc_bs")
        if bs.duration_h <= 0 or bs.stages < 1 or bs.max_attempts < 1 or bs.retry_interval_h < 0:
            add("blackstart: need duration_h > 0, stages >= 1, max_attempts >= 1, retry_interval_h >= 0",
                "/blackstart/duration_h", "/blackstart/stages", "/blackstart/max_attempts",
                "/blackstart/retry_interval_h")
        if bs.hold_h is not None and bs.hold_h < 0:
            add("blackstart.hold_h must be >= 0", "/blackstart/hold_h")
        if bs.k16_mode not in ("lookahead", "simple", "off"):
            add("blackstart.k16_mode must be lookahead, simple or off", "/blackstart/k16_mode")
    if case.max_device_events < 0:
        add("max_device_events must be >= 0", "/max_device_events")
    if l.soc_restore - l.soc_shed < l.dsoc_min:
        add("loads: soc_restore - soc_shed must be >= dsoc_min (hysteresis)",
            "/loads/soc_restore", "/loads/soc_shed", "/loads/dsoc_min")
    if errs:
        raise ConfigError("; ".join(errs), details)
