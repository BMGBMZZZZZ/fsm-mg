"""Event library and stacking rule.

Stacking (docs/step1-design.md §8): one mode event (islanding) x at most
`max_device_events` concurrent device events (default 1). No N-2.
Generators (deterministic / sweep / Monte Carlo) are TODO (M5).
"""
from __future__ import annotations

from dataclasses import dataclass

MODE_EVENTS = {"unplanned_islanding"}            # planned_islanding: TODO (M2)
DEVICE_EVENTS = {"gen_unit_failure", "bess_derate", "re_drop", "grid_derate"}


class EventError(ValueError):
    pass


@dataclass(frozen=True)
class Event:
    kind: str
    t_h: float
    dur_h: float
    units: int = 1            # gen_unit_failure
    fraction: float = 0.0     # bess_derate: fraction of P and E lost
    k: float = 1.0            # re_drop: P_RE multiplier
    import_max_mw: float | None = None   # grid_derate
    export_max_mw: float | None = None

    @property
    def t_end(self) -> float:
        return self.t_h + self.dur_h

    def active(self, t: float) -> bool:
        return self.t_h <= t < self.t_end


def parse_events(raw: list[dict]) -> list[Event]:
    out = []
    for i, r in enumerate(raw):
        kind = r.get("kind")
        if kind not in MODE_EVENTS | DEVICE_EVENTS:
            raise EventError(f"event[{i}]: unknown kind {kind!r}")
        if r.get("dur_h", 0) <= 0:
            raise EventError(f"event[{i}]: dur_h must be > 0")
        out.append(Event(**{k: v for k, v in r.items()}))
    return sorted(out, key=lambda e: e.t_h)


def check_stacking(events: list[Event], max_device_events: int = 1) -> None:
    modes = [e for e in events if e.kind in MODE_EVENTS]
    for a, b in zip(modes, modes[1:]):
        if b.t_h < a.t_end:
            raise EventError("mode events (islanding) may not overlap")
    devs = [e for e in events if e.kind in DEVICE_EVENTS]
    points = sorted({e.t_h for e in devs})
    for t in points:
        n = sum(1 for e in devs if e.active(t))
        if n > max_device_events:
            raise EventError(f"{n} device events active at t={t} h > max_device_events={max_device_events}")


def generate_deterministic(*_a, **_k):   # TODO (M5): evening peak + lowest SOC
    raise NotImplementedError


def generate_sweep(*_a, **_k):           # TODO (M5): every start, envelope
    raise NotImplementedError


def generate_monte_carlo(*_a, **_k):     # TODO (M5, optional): lambda/MTTR sampling
    raise NotImplementedError
