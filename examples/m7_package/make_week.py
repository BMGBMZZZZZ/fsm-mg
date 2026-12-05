"""Synthetic one-week profiles for the balance-output.v1 sample packages (M7a, §10.5).

Synthetic data only: it exercises the pipeline and the delivery checks, it is not a weather
record and must not be used for engineering conclusions.

  profiles_typical.csv  typical week, 168 h, step 1 h
  profiles_lowre.csv    same week with a 2-day low-wind & low-solar spell embedded at
                        84-132 h (day 4 12:00 to day 6 12:00): PV x 0.15, WT x 0.10, loads
                        unchanged; all other rows are byte-identical to the typical week
"""
from __future__ import annotations

import argparse
import math
from pathlib import Path

HERE = Path(__file__).resolve().parent
COLS = ("pv_mw", "wt_mw", "load_imp_mw", "load_non_mw")


def typical(hours: int = 168) -> list[dict]:
    rows = []
    for t in range(hours):
        h, d = t % 24, t // 24
        cloud = (1.0, 0.85, 0.95, 0.7, 1.0, 0.9, 0.8)[d % 7]
        pv = 5.0 * cloud * max(0.0, math.sin(math.pi * (h - 6) / 12)) if 6 <= h <= 18 else 0.0
        wt = 1.5 + 1.0 * math.sin(2 * math.pi * t / 37.0)
        imp = 2.0 + 0.6 * max(0.0, math.sin(math.pi * (h - 7) / 14)) if 7 <= h <= 21 else 2.0
        non = 0.8 if 8 <= h <= 20 else 0.4
        rows.append({"pv_mw": pv, "wt_mw": wt, "load_imp_mw": imp, "load_non_mw": non})
    return rows


def low_re(rows: list[dict], start_h: int = 84, end_h: int = 132) -> list[dict]:
    out = [dict(r) for r in rows]
    for t in range(start_h, end_h):
        out[t]["pv_mw"] = rows[t]["pv_mw"] * 0.15
        out[t]["wt_mw"] = rows[t]["wt_mw"] * 0.10
    return out


def write(path: Path, rows: list[dict]) -> None:
    lines = [",".join(COLS)] + [",".join(f"{r[c]:.4f}" for c in COLS) for r in rows]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def main(argv=None) -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--out", default=str(HERE))
    a = p.parse_args(argv)
    base = typical()
    write(Path(a.out) / "profiles_typical.csv", base)
    write(Path(a.out) / "profiles_lowre.csv", low_re(base))


if __name__ == "__main__":
    main()
