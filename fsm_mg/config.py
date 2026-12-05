"""Case configuration: dataclasses, loading and validation.

Units: MW, MWh, h, per-unit SOC. See docs/step1-design.md §10.1.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


class ConfigError(ValueError):
    """Raised when a case file is invalid."""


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
    policy_I: str = "load_following"     # load_following | cycle_charging (TODO)
    soc_set: float = 0.8                 # cycle_charging target
    start_soc: float = 0.3               # guard (TODO M2)
    min_run_h: float = 1.0               # guard (TODO M2)


@dataclass
class Loads:
    soc_restore: float = 0.6
    soc_shed: float = 0.2                # informative; hysteresis check
    dsoc_min: float = 0.1
    t_off_min_h: float = 1.0


@dataclass
class Blackstart:
    enabled: bool = False
    duration_h: float = 1.0
    soc_min: float = 0.2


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
    base_dir: Path = Path(".")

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
    data = dict(data or {})
    try:
        return cls(**data)
    except TypeError as exc:
        raise ConfigError(f"[{section}] {exc}") from None


def load_case(path: str | Path) -> Case:
    path = Path(path)
    raw = json.loads(path.read_text(encoding="utf-8"))
    return case_from_dict(raw, base_dir=path.parent)


def case_from_dict(raw: dict, base_dir: Path | str = ".") -> Case:
    if "bess" not in raw or "grid" not in raw:
        raise ConfigError("case needs 'bess' and 'grid' sections")
    case = Case(
        horizon=_build(Horizon, raw.get("horizon"), "horizon"),
        bess=_build(Bess, raw["bess"], "bess"),
        grid=_build(Grid, raw["grid"], "grid"),
        gen=_build(Gen, raw.get("gen"), "gen"),
        loads=_build(Loads, raw.get("loads"), "loads"),
        blackstart=_build(Blackstart, raw.get("blackstart"), "blackstart"),
        template=raw.get("template", "storage_first__load_following"),
        events=list(raw.get("events", [])),
        profiles=raw.get("profiles"),
        disabled_rules=list(raw.get("disabled_rules", [])),
        base_dir=Path(base_dir),
    )
    validate_case(case)
    return case


def validate_case(case: Case) -> None:
    b, h, l = case.bess, case.horizon, case.loads
    errs: list[str] = []
    if h.step_h not in (1.0, 0.25):
        errs.append("horizon.step_h must be 1 or 0.25")
    if not (0 <= b.soc_min < b.soc_max <= 1):
        errs.append("bess: need 0 <= soc_min < soc_max <= 1")
    if not (b.soc_min <= b.soc0 <= b.soc_max):
        errs.append("bess.soc0 outside [soc_min, soc_max]")
    if not (b.soc_min <= b.soc_isl <= b.soc_max):
        errs.append("bess.soc_isl outside [soc_min, soc_max]")
    if b.p_mw < 0 or b.e_mwh <= 0:
        errs.append("bess: p_mw >= 0 and e_mwh > 0 required")
    if not (0 < b.eta_ch <= 1 and 0 < b.eta_dis <= 1):
        errs.append("bess: efficiencies must be in (0, 1]")
    if case.gen.n_duty < 0 or case.gen.n_standby < 0:
        errs.append("gen: unit counts must be >= 0")
    if case.gen.policy_I not in ("load_following", "cycle_charging"):
        errs.append("gen.policy_I must be load_following or cycle_charging")
    if l.soc_restore - l.soc_shed < l.dsoc_min:
        errs.append("loads: soc_restore - soc_shed must be >= dsoc_min (hysteresis)")
    if errs:
        raise ConfigError("; ".join(errs))
