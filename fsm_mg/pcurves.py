"""8760 h active-power table of key scenarios (v0.20, docs/step1-design.md §9.5).

One CSV, one row per hour, one column per (scenario group, element). Sign: + delivers power into the
system, - absorbs it, 0 neither. Elements and their mapping from the engine rows:

  P_PV        p_pv - curtailment share of PV                (>= 0)
  P_WT        p_wt - curtailment share of wind              (>= 0)
  P_BESS      p_bess          (discharge +, charge -)
  P_DG        p_gen           (>= 0)
  P_GRID      p_grid          (import +, export -)
  P_LOAD_IMP  -(p_load_imp - p_unserved_imp)                (<= 0, served critical load)
  P_LOAD_NON  -(p_load_non - p_shed_non)                    (<= 0, served non-critical load)

The seven columns of one group sum to the engine balance error (~0) in every segment; the hourly value is
the energy average of the segments overlapping the hour (linear, so the hourly sum stays ~0).
Topology-free: aggregated per element type, no bus, no reactive power.
"""
from __future__ import annotations

import csv
import math
from pathlib import Path

from .package import _split_curtail, check_curtail_split

ELEMENTS = ("P_PV", "P_WT", "P_BESS", "P_DG", "P_GRID", "P_LOAD_IMP", "P_LOAD_NON")
DEFAULT_TEMPLATE = "reserve_first__load_following"
WORST_GROUP = "WORST_EVENT"


def element_powers(r: dict, split="pro_rata") -> tuple[float, ...]:
    c_pv, c_wt = _split_curtail(r["p_pv"], r["p_wt"], r["p_curt"], split)
    return (r["p_pv"] - c_pv, r["p_wt"] - c_wt, r["p_bess"], r["p_gen"], r["p_grid"],
            -(r["p_load_imp"] - r["p_unserved_imp"]), -(r["p_load_non"] - r["p_shed_non"]))


def hourly(rows: list[dict], hours: int, split="pro_rata") -> list[list[float]]:
    """Energy average per 1 h bin: hours x len(ELEMENTS)."""
    acc = [[0.0] * len(ELEMENTS) for _ in range(hours)]
    for r in rows:
        t0, t1 = r["t_h"], r["t_h"] + r["dt_h"]
        p = element_powers(r, split)
        h = int(math.floor(t0 + 1e-9))
        while h < hours and h < t1 - 1e-9:
            ov = min(t1, h + 1.0) - max(t0, float(h))
            if ov > 1e-12:
                a = acc[h]
                for k, v in enumerate(p):
                    a[k] += v * ov
            h += 1
    return acc


def config(spec: dict, template_ids: list[str]) -> dict | None:
    pc = spec.get("p_curves")
    if pc is None:
        return None
    tpl = pc.get("template", DEFAULT_TEMPLATE)
    if tpl not in template_ids:
        from .batch import BatchError
        raise BatchError(f"p_curves.template {tpl!r} is not among the batch templates {template_ids}")
    split = pc.get("curtail_split", "pro_rata")
    check_curtail_split(split)
    return {"template": tpl, "worst_event": pc.get("worst_event", True), "curtail_split": split}


def _fmt(v: float) -> str:
    v = round(v, 6)
    return "0" if v == 0 else repr(v)   # also turns -0.0 into 0


def write(groups: list[dict], hours: int, path: Path) -> dict:
    """groups: [{"name", "cols": hours x 7, ...meta}] -> CSV; returns the check summary."""
    header = ["hour"] + [f"{g['name']}__{e}" for g in groups for e in ELEMENTS]
    max_sum = 0.0
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(header)
        for h in range(hours):
            row = [str(h)]
            for g in groups:
                vals = g["cols"][h]
                max_sum = max(max_sum, abs(sum(vals)))
                row.extend(_fmt(v) for v in vals)
            w.writerow(row)
    return {"file": path.name, "rows": hours, "columns": len(header), "max_abs_row_sum_mw": max_sum}
