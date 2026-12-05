"""Generate a synthetic multi-year weather file (seeded, pure Python) for the M5 batch example.

    python examples/m5_batch/make_weather.py [--years 6] [--out examples/m5_batch/weather.csv]

Synthetic data only (合成数据), for exercising the pipeline; never for engineering conclusions.
Each year has its own wind / solar scale and day-to-day weather, and the load reacts to the same
weather (heat raises load), so pv, wt and load of one year stay coherent.
"""
import argparse
import math
import random


def make(years: int, seed: int = 7):
    rows = []
    for y in range(years):
        rnd = random.Random(seed * 1000 + y)
        k_wind, k_sun = 0.75 + 0.5 * rnd.random(), 0.85 + 0.3 * rnd.random()
        wind_state, cloud = 0.5, 0.0
        for d in range(365):
            cloud = min(1.0, max(0.0, 0.7 * cloud + 0.3 * rnd.random() * 1.4 - 0.1))
            season = math.cos(2 * math.pi * (d - 172) / 365)          # +1 mid-summer
            heat = max(0.0, season - 0.6) * (1 + rnd.random())
            for h in range(24):
                wind_state = min(1.2, max(0.0, wind_state + rnd.gauss(0, 0.08) + 0.02 * (0.5 - wind_state)))
                pv = max(0.0, math.sin(math.pi * (h - 6) / 12)) * (2.2 + 0.6 * season) * k_sun * (1 - 0.8 * cloud) \
                    if 6 <= h <= 18 else 0.0
                wt = 1.2 * k_wind * wind_state ** 2
                imp = 1.5 + 0.3 * math.exp(-((h - 19) / 2.5) ** 2) + 0.4 * heat * (1 if 11 <= h <= 20 else 0.3)
                non = 0.5 if 8 <= h < 22 else 0.3
                rows.append((2001 + y, round(pv, 4), round(wt, 4), round(imp, 4), non))
    return rows


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--years", type=int, default=6)
    ap.add_argument("--out", default="examples/m5_batch/weather.csv")
    a = ap.parse_args()
    with open(a.out, "w", encoding="utf-8") as f:
        f.write("year,pv_mw,wt_mw,load_imp_mw,load_non_mw\n")
        for r in make(a.years):
            f.write(",".join(map(str, r)) + "\n")
