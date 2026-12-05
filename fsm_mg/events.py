"""Event library and stacking rule.

Stacking (docs/step1-design.md §8): one mode event (islanding) x at most
`max_device_events` concurrent device events (default 1). No N-2.
Generators: deterministic worst case and sweep starts (M5, §8); Monte Carlo not implemented.
"""
from __future__ import annotations

from dataclasses import dataclass

MODE_EVENTS = {"unplanned_islanding", "planned_islanding"}
# Time tolerance (h) shared by the engine and the package mapping: instants closer than this are the same
# instant (cuts are merged, deadlines count as reached, events count as started). 1e-7 h = 0.36 ms.
T_TOL = 1e-7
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

    def on(self, t: float) -> bool:
        """active(t) with the engine's time tolerance T_TOL (an instant within T_TOL of t_h / t_end is t_h / t_end)."""
        return self.t_h - T_TOL <= t < self.t_end - T_TOL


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
        if kind == "planned_islanding" and "grid_available_during" not in r:
            raise EventError(f"event[{i}]: planned_islanding requires 'grid_available_during' "
                             "(true: grid healthy, deferrable, return at t_end; "
                             "false: planned upstream outage, forced at t_h, return at t_end + T_enter)")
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


def event_plan(t_h: float, islanding: dict, device: dict | None = None) -> list[dict]:
    """One mode event at t_h (+ at most one device event, offset inside the islanding window)."""
    ev = [{**islanding, "t_h": t_h}]
    if device:
        d = {k: v for k, v in device.items() if k != "offset_h"}
        off = device.get("offset_h", 0.0)
        if not 0 <= off < islanding["dur_h"]:
            raise EventError("device offset_h must fall inside the islanding window")
        ev.append({**d, "t_h": t_h + off, "dur_h": d.get("dur_h", islanding["dur_h"] - off)})
    return ev


def generate_deterministic(base_rows: list[dict], islanding: dict, device: dict | None = None,
                           step_h: float = 1.0, lead_h: float | None = None, soc0: float | None = None) -> list[dict]:
    """Deterministic worst case: start at the base-run step boundary with the lowest SOC; ties go
    to the larger net load (evening peak). A planned islanding needs its prep window inside the
    horizon, so the start is not earlier than prep_h."""
    lead = islanding.get("prep_h", 4.0) if islanding.get("kind") == "planned_islanding" else 0.0   # Event default
    lead = lead if lead_h is None else lead_h
    horizon = sum(r["dt_h"] for r in base_rows)
    best = None
    soc_start = soc0 if soc0 is not None else (base_rows[0]["soc_total_end"] if base_rows else 0.0)
    for k, r in enumerate(base_rows):
        t = r["t_h"]
        soc_start = base_rows[k - 1]["soc_total_end"] if k else soc_start
        if abs(t / step_h - round(t / step_h)) > 1e-9 or t < lead - 1e-9 or t + islanding["dur_h"] > horizon + 1e-9:
            continue
        net = r["p_load_imp"] + r["p_load_non"] - r["p_pv"] - r["p_wt"]
        key = (round(soc_start, 9), -net, t)
        if best is None or key < best[0]:
            best = (key, t)
    if best is None:
        raise EventError("no admissible start for the deterministic event")
    return event_plan(best[1], islanding, device)


def sweep_starts(horizon_h: float, dur_h: float, step_h: float, lead_h: float = 0.0,
                 t_from: float = 0.0, t_to: float | None = None) -> list[float]:
    """Admissible islanding starts on a grid of step_h (coarse or fine pass)."""
    t_to = horizon_h - dur_h if t_to is None else min(t_to, horizon_h - dur_h)
    out, t = [], max(lead_h, t_from)
    t = step_h * round(t / step_h + 0.4999999)
    while t <= t_to + 1e-9:
        out.append(round(t, 9))
        t += step_h
    return out


def generate_sweep(*_a, **_k):           # see batch.run_batch (coarse-then-fine sweep)
    raise NotImplementedError("use fsm_mg.batch.run_batch with events.mode = 'sweep'")


def generate_monte_carlo(*_a, **_k):     # optional module, not in Step 1 scope yet
    raise NotImplementedError("sequential Monte Carlo (lambda / MTTR sampling) is not implemented")
