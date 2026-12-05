"""Section tags handed to Step 2 (load flow / short circuit): the extreme operating instants of
the run set, each as a full power snapshot of all elements. docs/step1-design.md §9.2.

Tags (score maximised; on a tie the first one found is kept: per pair the base run, then the event plans
in run order, within one run the earlier instant; across pairs the pair order of the batch):
  peak_load        max served load P_imp + P_non - shed - unserved
  max_import       max P_grid (G)            max_export   max -P_grid (G)
  re_high_load_low max P_RE - served load (光大荷小)
  soc_min / soc_max  min / max total SOC at segment end
  island_max_bess  max BESS discharge in I or B
  island_max_gen   max gen output in I
  n1_<kind>        max served load while a device event <kind> is active (N-1 sections)
"""
from __future__ import annotations

DEVICE_KINDS = ("gen_unit_failure", "grid_derate", "bess_derate", "re_drop")
SNAP_KEYS = ("t_h", "dt_h", "mode", "p_pv", "p_wt", "p_load_imp", "p_load_non", "p_shed_non",
             "p_unserved_imp", "p_bess", "p_grid", "p_gen", "n_gen_on", "p_curt", "soc_total_end",
             "flags", "events")


def _served(r: dict) -> float:
    return r["p_load_imp"] + r["p_load_non"] - r["p_shed_non"] - r["p_unserved_imp"]


def _scores(r: dict) -> dict[str, float]:
    s = {"peak_load": _served(r),
         "re_high_load_low": r["p_pv"] + r["p_wt"] - _served(r),
         "soc_min": -r["soc_total_end"], "soc_max": r["soc_total_end"]}
    if r["mode"] == "G":
        s["max_import"] = r["p_grid"]
        s["max_export"] = -r["p_grid"]
    if r["mode"] in ("I", "B"):
        s["island_max_bess"] = r["p_bess"]
    if r["mode"] == "I":
        s["island_max_gen"] = r["p_gen"]
    ev = r.get("events", "")
    for k in DEVICE_KINDS:
        if k in ev:
            s["n1_" + k] = _served(r)
    return s


def tag_sections(rows: list[dict], combo: str = "", acc: dict | None = None,
                 t_from: float = float("-inf"), t_to: float = float("inf")) -> dict[str, dict]:
    """Update `acc` (tag -> section) with the rows of one run, optionally only rows starting in
    [t_from, t_to). Returns acc."""
    acc = {} if acc is None else acc
    for r in rows:
        if not (t_from - 1e-9 <= r["t_h"] < t_to - 1e-9):
            continue
        for tag, sc in _scores(r).items():
            cur = acc.get(tag)
            if cur is None or sc > cur["score"] + 1e-9:
                acc[tag] = {"tag": tag, "score": sc, "combo": combo, **{k: r.get(k) for k in SNAP_KEYS}}
    return acc


def section_list(acc: dict[str, dict]) -> list[dict]:
    order = ["peak_load", "max_import", "max_export", "re_high_load_low", "soc_min", "soc_max",
             "island_max_bess", "island_max_gen"] + ["n1_" + k for k in DEVICE_KINDS]
    return [acc[t] for t in order if t in acc]
