"""Dispatch templates: ordered allocation chains per mode and direction.

A template only says *which mode, which direction, who first, within which gate*.
The fallback (shed non-critical load -> critical unserved; curtail on surplus) is fixed
and never part of a template. See docs/step1-design.md §6.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from itertools import product

DEFICIT_ACTIONS = {"bess.discharge", "grid.import", "gen"}
SURPLUS_ACTIONS = {"bess.charge", "grid.export"}
GRID_ACTIONS = {"grid.import", "grid.export"}


class TemplateError(ValueError):
    pass


@dataclass(frozen=True)
class Template:
    id: str
    chain: dict = field(default_factory=dict)   # {"G": {"deficit": [...], "surplus": [...]}, "I": {...}}
    gate: dict = field(default_factory=dict)    # {"bess.discharge": {"soc_min": "SOC_isl"}}
    gen_policy_I: str | None = None             # overrides case.gen.policy_I when set

    def actions(self, mode: str, direction: str) -> list[str]:
        return list(self.chain.get(mode, {}).get(direction, []))


_G = {
    "storage_first": ({"deficit": ["bess.discharge", "grid.import", "gen"],
                       "surplus": ["bess.charge", "grid.export"]}, {}),
    "grid_first": ({"deficit": ["grid.import", "bess.discharge", "gen"],
                    "surplus": ["grid.export", "bess.charge"]}, {}),
    "reserve_first": ({"deficit": ["bess.discharge", "grid.import", "gen"],
                       "surplus": ["bess.charge", "grid.export"]},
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
