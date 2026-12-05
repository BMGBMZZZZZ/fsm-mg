"""Event library and stacking rule.

Stacking (docs/step1-design.md §8): one mode event (islanding) x at most
`max_device_events` concurrent device events (default 1). No N-2.
Generators (deterministic / sweep / Monte Carlo) are TODO (M5).
"""
from __future__ import annotations

from dataclasses import dataclass

MODE_EVENTS = {"unplanned_islanding", "planned_islanding"}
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
    prep_h: float = 4.0       # planned_islanding: reserve overlay starts prep_h before t_h
    grid_available_during: bool = True   # planned_islanding: grid healthy during the window
                                         # (True: deferral possible, return at t_end without T_enter;
                                         #  False: planned upstream outage, forced at t_h, return t_end + T_enter)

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
        try:
            ev = Event(**{k: v for k, v in r.items() if not k.startswith("_")})
        except TypeError as exc:
            raise EventError(f"event[{i}]: {exc}") from None
        if kind == "bess_derate" and not (0 < ev.fraction < 1):
            raise EventError(f"event[{i}]: bess_derate.fraction must be in (0, 1)")
        if kind == "planned_islanding" and ev.prep_h < 0:
            raise EventError(f"event[{i}]: prep_h must be >= 0")
        out.append(ev)
    return sorted(out, key=lambda e: e.t_h)


def check_stacking(events: list[Event], max_device_events: int = 1) -> None:
    modes = [e for e in events if e.kind in MODE_EVENTS]
    for a, b in zip(modes, modes[1:]):
        if b.t_h < a.t_end:
            raise EventError("mode events (islanding) may not overlap")
    for a in modes:
        if a.kind == "planned_islanding":
            for b in modes:
                if b is not a and b.t_end > a.t_h - a.prep_h and b.t_h < a.t_h:
                    raise EventError("a mode event may not fall inside a planned-islanding prep window")
    devs = [e for e in events if e.kind in DEVICE_EVENTS]
    points = sorted({e.t_h for e in devs})
    for t in points:
        n = sum(1 for e in devs if e.active(t))
        if n > max_device_events:
            raise EventError(f"{n} device events active at t={t} h > max_device_events={max_device_events}")
    derates = [e for e in devs if e.kind == "bess_derate"]
    for t in sorted({e.t_h for e in derates}):
        if sum(e.fraction for e in derates if e.active(t)) >= 1:
            raise EventError(f"concurrent bess_derate fractions sum to >= 1 at t={t} h")


def generate_deterministic(*_a, **_k):   # TODO (M5): evening peak + lowest SOC
    raise NotImplementedError


def generate_sweep(*_a, **_k):           # TODO (M5): every start, envelope
    raise NotImplementedError


def generate_monte_carlo(*_a, **_k):     # TODO (M5, optional): lambda/MTTR sampling
    raise NotImplementedError
