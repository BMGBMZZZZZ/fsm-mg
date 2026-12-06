"""Read-only export of the L2 state machine (v0.21, M8; docs/step1-design.md §4, §10.6).

Format "fsm-mg.fsm" version 1: states G/I/D/B and the transitions M01-M11 as they are in modes.TRANSITIONS.
`editable` is false: the structure is code, not configuration. Keys listed in `reserved` are kept free for a
later editable version (guards, actions, same-instant priority, layout); they are NOT emitted, because the
engine has no data form of them yet (the same-instant order lives in engine.py branches and §4 prose).

  python -m fsm_mg fsm [--out fsm.json] [--case case.json]
"""
from __future__ import annotations

from . import __version__
from .modes import STATE_LABELS, TRANSITION_LABELS_ZH, TRANSITIONS, Mode
from .schema import CONTRACT_VERSION

FORMAT = "fsm-mg.fsm"
FORMAT_VERSION = 1
RESERVED = ["guards", "actions", "priority", "layout"]


def export(disabled_rules=None) -> dict:
    """The state machine as plain JSON data. With `disabled_rules` (a case's list), each transition carries
    `disabled`; without it the key is absent (structure only)."""
    off = None if disabled_rules is None else {r for r in disabled_rules if isinstance(r, str)}
    out = {
        "format": FORMAT, "format_version": FORMAT_VERSION,
        "program_version": __version__, "contract_version": CONTRACT_VERSION,
        "editable": False,
        "source": "fsm_mg/modes.py:TRANSITIONS",
        "states": [{"id": m.value, "label": STATE_LABELS[m][0], "label_en": STATE_LABELS[m][1]} for m in Mode],
        "transitions": [],
        "reserved": list(RESERVED),
    }
    for rid, (src, dst, trig) in TRANSITIONS.items():
        t = {"id": rid, "from": src.value, "to": dst.value, "trigger": trig,
             "label": TRANSITION_LABELS_ZH[rid], "disable_via": "/disabled_rules"}
        if off is not None:
            t["disabled"] = rid in off
        out["transitions"].append(t)
    return out
