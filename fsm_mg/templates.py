"""Dispatch templates: ordered allocation chains per mode and direction.

A template only says *which mode, which direction, who first, within which gate*.
The fallback (shed non-critical load -> critical unserved; curtail on surplus) is fixed
and never part of a template. See docs/step1-design.md §6.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from itertools import product

CHARGE_FROM_GRID = "bess.charge_from_grid"   # post action: recharge BESS from spare import headroom (G only)
DEFICIT_ACTIONS = {"bess.discharge", "grid.import", "gen", CHARGE_FROM_GRID}
SURPLUS_ACTIONS = {"bess.charge", "grid.export", CHARGE_FROM_GRID}
GRID_ACTIONS = {"grid.import", "grid.export", CHARGE_FROM_GRID}


class TemplateError(ValueError):
    pass


@dataclass(frozen=True)
class Template:
    id: str
    chain: dict = field(default_factory=dict)   # {"G": {"deficit": [...], "surplus": [...]}, "I": {...}}
    gate: dict = field(default_factory=dict)    # {"bess.discharge": {"soc_min": "SOC_isl"}}
    gen_policy_I: str | None = None             # overrides case.gen.policy_I when set

    def actions(self, mode: str, direction: str) -> list[str]:
        """Balancing actions in chain order (the post action bess.charge_from_grid is excluded)."""
        return [a for a in self.chain.get(mode, {}).get(direction, []) if a != CHARGE_FROM_GRID]

    def has_charge_from_grid(self, mode: str) -> bool:
        return any(CHARGE_FROM_GRID in v for v in self.chain.get(mode, {}).values())


_G = {
    "storage_first": ({"deficit": ["bess.discharge", "grid.import", "gen"],
                       "surplus": ["bess.charge", "grid.export"]}, {}),
    "grid_first": ({"deficit": ["grid.import", "bess.discharge", "gen"],
                    "surplus": ["grid.export", "bess.charge"]}, {}),
    "reserve_first": ({"deficit": ["bess.discharge", "grid.import", "gen", CHARGE_FROM_GRID],
                       "surplus": ["bess.charge", "grid.export", CHARGE_FROM_GRID]},
                      {"bess.discharge@G": {"soc_min": "SOC_isl"}}),
}
_I = {
    "load_following": {"deficit": ["bess.discharge", "gen"], "surplus": ["bess.charge"]},
    "cycle_charging": {"deficit": ["bess.discharge", "gen"], "surplus": ["bess.charge"]},
}


def _presets() -> dict[str, Template]:
    out = {}
    for (g, (gch, ggate)), (i, ich) in product(_G.items(), _I.items()):
        tid = f"{g}__{i}"
        out[tid] = Template(id=tid, chain={"G": gch, "I": ich}, gate=dict(ggate), gen_policy_I=i)
    return out


PRESETS: dict[str, Template] = _presets()


def validate_template(t: Template) -> None:
    errs = []
    for mode, dirs in t.chain.items():
        if mode not in ("G", "I"):
            errs.append(f"mode {mode!r}: only G and I have allocatable resources")
            continue
        for direction, acts in dirs.items():
            allowed = DEFICIT_ACTIONS if direction == "deficit" else SURPLUS_ACTIONS if direction == "surplus" else None
            if allowed is None:
                errs.append(f"{mode}.{direction}: direction must be deficit or surplus")
                continue
            if len(set(acts)) != len(acts):
                errs.append(f"{mode}.{direction}: duplicate action")
            for a in acts:
                if a not in allowed:
                    errs.append(f"{mode}.{direction}: illegal action {a!r}")
                if mode == "I" and a in GRID_ACTIONS:
                    errs.append(f"I.{direction}: grid action {a!r} not allowed in island mode")
            if CHARGE_FROM_GRID in acts and acts[-1] != CHARGE_FROM_GRID:
                errs.append(f"{mode}.{direction}: {CHARGE_FROM_GRID} is a post action and must be last")
            if mode == "I" and direction == "deficit" and "gen" in acts and "bess.discharge" in acts \
                    and acts.index("gen") < acts.index("bess.discharge"):
                errs.append("I.deficit: grid-forming BESS is the slack and may not be ranked after gen")
    for key, gate in t.gate.items():
        action = key.split("@")[0]
        if action not in DEFICIT_ACTIONS | SURPLUS_ACTIONS:
            errs.append(f"gate {key!r}: unknown action")
        if not isinstance(gate, dict):
            errs.append(f"gate {key!r}: must be a dict")
    if t.gen_policy_I not in (None, "load_following", "cycle_charging"):
        errs.append("gen_policy_I must be load_following or cycle_charging")
    if errs:
        raise TemplateError("; ".join(errs))


def resolve_template(spec) -> Template:
    """Accept a preset id or an inline dict {id, chain, gate, gen_policy_I}."""
    if isinstance(spec, str):
        if spec not in PRESETS:
            raise TemplateError(f"unknown preset {spec!r}; known: {sorted(PRESETS)}")
        t = PRESETS[spec]
    elif isinstance(spec, dict):
        t = Template(id=spec.get("id", "custom"), chain=spec.get("chain", {}),
                     gate=spec.get("gate", {}), gen_policy_I=spec.get("gen_policy_I"))
    else:
        raise TemplateError("template must be a preset id or a dict")
    validate_template(t)
    return t


def gate_for(t: Template, action: str, mode: str) -> dict:
    """Mode-specific gate ('action@mode') overrides the generic one ('action')."""
    g = dict(t.gate.get(action, {}))
    g.update(t.gate.get(f"{action}@{mode}", {}))
    return g


def with_reserve(t: Template) -> Template:
    """Planned-islanding preparation overlay (written by L2 during the prep window):
    G-mode BESS discharge only above SOC_isl, and recharge from grid up to SOC_isl."""
    chain = {m: {d: list(v) for d, v in dirs.items()} for m, dirs in t.chain.items()}
    g = chain.setdefault("G", {})
    for d in ("deficit", "surplus"):
        acts = g.setdefault(d, [])
        if CHARGE_FROM_GRID not in acts:
            acts.append(CHARGE_FROM_GRID)
    gate = dict(t.gate)
    cur = gate_for(t, "bess.discharge", "G").get("soc_min")
    if cur is None or cur in ("SOC_min", "SOC_bs") or not isinstance(cur, str):
        gate["bess.discharge@G"] = {**gate.get("bess.discharge@G", {}), "soc_min": "SOC_isl"}
    return Template(id=t.id + "+reserve", chain=chain, gate=gate, gen_policy_I=t.gen_policy_I)
