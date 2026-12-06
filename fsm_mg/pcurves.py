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

import bisect
import csv
import math
from pathlib import Path

from .package import _split_curtail, check_curtail_split

ELEMENTS = ("P_PV", "P_WT", "P_BESS", "P_DG", "P_GRID", "P_LOAD_IMP", "P_LOAD_NON")
DEFAULT_TEMPLATE = "reserve_first__load_following"
WORST_GROUP = "WORST_EVENT"
IMPORT_GROUP = "MAX_IMPORT_EVENT"


def element_powers(r: dict, split="pro_rata") -> tuple[float, ...]:
    c_pv, c_wt = _split_curtail(r["p_pv"], r["p_wt"], r["p_curt"], split)
    return (r["p_pv"] - c_pv, r["p_wt"] - c_wt, r["p_bess"], r["p_gen"], r["p_grid"],
            -(r["p_load_imp"] - r["p_unserved_imp"]), -(r["p_load_non"] - r["p_shed_non"]))


def hourly(rows: list[dict], hours: int, split="pro_rata", h0: int = 0) -> list[list[float]]:
    """Energy average per 1 h bin over hours [h0, hours): (hours - h0) x len(ELEMENTS).
    Rows outside the range are ignored; the caller supplies every row overlapping it."""
    acc = [[0.0] * len(ELEMENTS) for _ in range(hours - h0)]
    for r in rows:
        t0, t1 = r["t_h"], r["t_h"] + r["dt_h"]
        if t1 <= h0 + 1e-9 or t0 >= hours - 1e-9:
            continue
        p = element_powers(r, split)
        h = max(h0, int(math.floor(t0 + 1e-9)))
        while h < hours and h < t1 - 1e-9:
            ov = min(t1, h + 1.0) - max(t0, float(h))
            if ov > 1e-12:
                a = acc[h - h0]
                for k, v in enumerate(p):
                    a[k] += v * ov
            h += 1
    return acc


GRID = ELEMENTS.index("P_GRID")


class ImportPeak:
    """Hourly P_GRID peak of an event plan = max(peak inside the hours its window touches,
    base peak outside them); prefix / suffix maxima of the base make it O(window)."""

    def __init__(self, base_rows: list[dict], base_hourly: list[list[float]], split) -> None:
        self.rows, self.starts = base_rows, [r["t_h"] for r in base_rows]
        g = [r[GRID] for r in base_hourly]
        n = len(g)
        self.n, self.split = n, split
        self.pre = [-math.inf] * (n + 1)          # pre[h] = max over hours < h
        for h in range(n):
            self.pre[h + 1] = max(self.pre[h], g[h])
        self.suf = [-math.inf] * (n + 1)          # suf[h] = max over hours >= h
        for h in range(n - 1, -1, -1):
            self.suf[h] = max(self.suf[h + 1], g[h])

    def peak(self, win_rows: list[dict], t0: float, t_conv: float) -> float:
        """win_rows cover [t0, t_conv) exactly (run_window); base rows fill the rest of the hours touched."""
        h0 = int(math.floor(t0 + 1e-9))
        h1 = min(self.n, int(math.ceil(t_conv - 1e-9)))
        st = self.starts
        i = max(0, bisect.bisect_right(st, h0 + 1e-9) - 1)         # base row overlapping hour h0
        edge = [r for r in self.rows[i:bisect.bisect_left(st, t0 - 1e-9)] if r["t_h"] + r["dt_h"] > h0 + 1e-9]
        edge += self.rows[bisect.bisect_left(st, t_conv - 1e-9):bisect.bisect_left(st, h1 - 1e-9)]
        inside = max((x[GRID] for x in hourly(edge + win_rows, h1, self.split, h0)), default=-math.inf)
        return max(inside, self.pre[h0], self.suf[h1])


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
    return {"template": tpl, "worst_event": pc.get("worst_event", True),
            "max_import_event": pc.get("max_import_event", True), "curtail_split": split}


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
