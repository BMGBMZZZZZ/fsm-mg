"""L2 mode state machine: G (grid-connected), I (islanded), D (dead), B (black start).

Rule ids M01-M11 follow the legacy model (docs/legacy/model-v1.8.md); only the
energy-level trigger is kept in Step 1. Rules can be disabled per case.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum


class Mode(str, Enum):
    G = "G"
    I = "I"
    D = "D"
    B = "B"


# rule id -> (from, to, Step-1 trigger summary)
TRANSITIONS: dict[str, tuple[Mode, Mode, str]] = {
    "M01": (Mode.G, Mode.I, "unplanned islanding, BESS or online units can pick up"),
    "M02": (Mode.G, Mode.I, "planned islanding, SOC >= SOC_isl"),
    "M03": (Mode.G, Mode.D, "unplanned islanding, nothing can pick up"),
    "M04": (Mode.I, Mode.G, "grid back and enter-service delay elapsed"),
    "M05": (Mode.I, Mode.D, "critical load still unserved after shedding non-critical"),
    "M06": (Mode.D, Mode.G, "grid back and enter-service delay elapsed"),
    "M07": (Mode.D, Mode.B, "black start enabled, SOC > blackstart.soc_min, grid not back"),
    "M08": (Mode.B, Mode.I, "black start fixed duration completed"),
    "M09": (Mode.B, Mode.D, "energy insufficient during black start"),
    "M10": (Mode.B, Mode.G, "grid back during black start (optional)"),
    "M11": (Mode.I, Mode.D, "SOC crosses SOC_bs with no unit able to take over (optional)"),
}

# Labels for the read-only state-machine view (v0.21, M8; fsmexport.py). Text only, no logic: the short
# Chinese summaries follow the table in docs/step1-design.md §4.
STATE_LABELS: dict[Mode, tuple[str, str]] = {
    Mode.G: ("并网", "grid-connected"),
    Mode.I: ("孤网", "islanded"),
    Mode.D: ("失电", "dead"),
    Mode.B: ("黑启动", "black start"),
}
TRANSITION_LABELS_ZH: dict[str, str] = {
    "M01": "非计划离网，储能或在线柴发可接管",
    "M02": "计划离网，SOC ≥ SOC_isl",
    "M03": "非计划离网，无可接管电源",
    "M04": "电网恢复并满足 T_enter（计划离网到时直接合环）",
    "M05": "切除非重要负荷后重要负荷仍缺供",
    "M06": "电网恢复并满足 T_enter",
    "M07": "黑启动启用、SOC > blackstart.soc_min、电网未恢复",
    "M08": "黑启动固定时长 T_bs 结束",
    "M09": "黑启动中功率或电量不足",
    "M10": "黑启动期间电网恢复（可关闭）",
    "M11": "SOC 降到预留门槛且无柴发可立即运行（可关闭）",
}


class TransitionError(RuntimeError):
    pass


@dataclass
class ModeMachine:
    mode: Mode = Mode.G
    disabled: set[str] = field(default_factory=set)
    history: list[dict] = field(default_factory=list)

    def can(self, rule: str) -> bool:
        src, _, _ = TRANSITIONS[rule]
        return rule not in self.disabled and self.mode == src

    def fire(self, rule: str, t_h: float, reason: str = "") -> Mode:
        if rule not in TRANSITIONS:
            raise TransitionError(f"unknown rule {rule}")
        if not self.can(rule):
            raise TransitionError(f"{rule} not allowed from {self.mode.value} (disabled={rule in self.disabled})")
        src, dst, _ = TRANSITIONS[rule]
        self.mode = dst
        self.history.append({"t_h": t_h, "rule": rule, "from": src.value, "to": dst.value, "reason": reason})
        return dst
