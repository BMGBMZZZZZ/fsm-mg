"""Read profiles, write outputs (timeseries.csv, snapshots.json, summary.json, feasibility.csv)."""
from __future__ import annotations

import csv
import json
import math
from pathlib import Path

PROFILE_COLUMNS = ("pv_mw", "wt_mw", "load_imp_mw", "load_non_mw")


def read_profiles(path: str | Path) -> list[dict]:
    rows = []
    with open(path, newline="", encoding="utf-8-sig") as f:
        for i, r in enumerate(csv.DictReader(f)):
            missing = [c for c in PROFILE_COLUMNS if c not in r]
            if missing:
                raise ValueError(f"profiles row {i}: missing columns {missing}")
            vals = {c: float(r[c]) for c in PROFILE_COLUMNS}
            bad = [c for c, v in vals.items() if not math.isfinite(v)]
            if bad:
                raise ValueError(f"profiles row {i}: non-finite value in {bad} (NaN / inf not allowed)")
            rows.append(vals)
    return rows


def write_outputs(result, out_dir: str | Path, region=None, rated_check: dict | None = None) -> Path:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    if result.rows:
        with open(out / "timeseries.csv", "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=list(result.rows[0]))
            w.writeheader()
            w.writerows(result.rows)
    (out / "snapshots.json").write_text(json.dumps(result.snapshots, ensure_ascii=False, indent=2), encoding="utf-8")
    summary = result.summary()
    if region is not None:
        summary["feasibility"] = region.summary()
        if region.rows:
            with open(out / "feasibility.csv", "w", newline="", encoding="utf-8") as f:
                w = csv.DictWriter(f, fieldnames=list(region.rows[0]))
                w.writeheader()
                w.writerows(region.rows)
    if rated_check is not None:
        summary["rated_check"] = rated_check
    summary["transitions_log"] = result.transitions
    (out / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    return out
