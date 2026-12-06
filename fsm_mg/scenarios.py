"""Scenario set: weather-year selection (TMY / P10 / P90) and stress windows.

Wind, solar and load must come from the same weather year (same hourly series); a scenario
is always a whole year, or months / windows copied *with all columns together* from one year.
Never splice extreme years of wind and solar independently. docs/step1-design.md §7.

Input `weather.csv`: columns year, pv_mw, wt_mw, load_imp_mw, load_non_mw; 365 days per year
(drop Feb 29 beforehand), 24/step rows per day, rows in time order.
"""
from __future__ import annotations

import csv
import math
from pathlib import Path

COLS = ("pv_mw", "wt_mw", "load_imp_mw", "load_non_mw")
MONTH_DAYS = (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)


class ScenarioError(ValueError):
    pass


def read_weather(path: str | Path) -> dict[int, list[dict]]:
    data: dict[int, list[dict]] = {}
    with open(path, newline="", encoding="utf-8-sig") as f:
        for i, r in enumerate(csv.DictReader(f)):
            missing = [c for c in ("year",) + COLS if c not in r]
            if missing:
                raise ScenarioError(f"weather row {i}: missing columns {missing}")
            vals = {c: float(r[c]) for c in COLS}
            if not all(math.isfinite(v) for v in vals.values()):
                raise ScenarioError(f"weather row {i}: non-finite value (NaN / inf not allowed)")
            data.setdefault(int(r["year"]), []).append(vals)
    lens = {len(v) for v in data.values()}
    if len(lens) != 1:
        raise ScenarioError(f"all years must have the same number of rows, got {sorted(lens)}")
    n = lens.pop()
    if n % 365:
        raise ScenarioError(f"rows per year ({n}) must be a multiple of 365 days")
    return data


def annual_energy(rows: list[dict], key: str, step_h: float) -> float:
    if key == "re":
        return sum(r["pv_mw"] + r["wt_mw"] for r in rows) * step_h
    return sum(r[key] for r in rows) * step_h


def quantile(sorted_vals: list[float], q: float) -> float:
    """Linear interpolation between order statistics (position q * (n - 1))."""
    n = len(sorted_vals)
    pos = q * (n - 1)
    lo = int(pos)
    hi = min(lo + 1, n - 1)
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (pos - lo)


PXX_PICKS = ("nearest", "outward")
FEW_YEARS = 10     # below this the empirical P10 / P90 rest on one or two years (§7.1, v0.20)


def select_pxx(data: dict[int, list[dict]], key: str, pxx: float, step_h: float = 1.0,
               pick: str = "outward") -> int:
    """Year for the Pxx value of the annual energy of `key` (pv_mw / wt_mw / re),
    Pxx = energy exceeded with probability xx% (P90 = low year, P10 = high year).
    pick = nearest: the year closest to the Pxx value, ties to the lower-energy year (v0.19 and before).
    pick = outward (v0.20, default since contract version 2): the closest year on the far side of the Pxx value from the median, i.e. for
    xx < 50 (high year) the closest year with energy >= Pxx, for xx > 50 (low year) the closest year with
    energy <= Pxx; P50 stays nearest. A high year is then never below its Pxx value, a low year never above."""
    if not 0 < pxx < 100:
        raise ScenarioError("pxx must be in (0, 100)")
    if pick not in PXX_PICKS:
        raise ScenarioError(f"pxx_pick must be one of {PXX_PICKS}, got {pick!r}")
    energy = {y: annual_energy(rows, key, step_h) for y, rows in data.items()}
    target = quantile(sorted(energy.values()), 1 - pxx / 100)
    if pick == "nearest" or pxx == 50:      # v0.19 rule, unchanged: ties to the lower-energy year
        return min(energy, key=lambda y: (abs(energy[y] - target), energy[y], y))
    side = {y: e for y, e in energy.items() if (e >= target - 1e-9 if pxx < 50 else e <= target + 1e-9)}
    pool = side or energy            # cannot be empty (the extreme year is always on the far side)
    return min(pool, key=lambda y: (abs(energy[y] - target), energy[y] if pxx > 50 else -energy[y], y))


def _month_slices(n_rows: int) -> list[slice]:
    per_day = n_rows // 365
    out, start = [], 0
    for d in MONTH_DAYS:
        out.append(slice(start, start + d * per_day))
        start += d * per_day
    return out


def _daily(rows: list[dict], key: str, per_day: int) -> list[float]:
    return [sum(r[key] for r in rows[i:i + per_day]) for i in range(0, len(rows), per_day)]


def _cdf(sample: list[float], x: float) -> float:
    return sum(1 for v in sample if v <= x) / len(sample)


def fs_statistic(candidate: list[float], longterm: list[float]) -> float:
    """Finkelstein-Schafer-type statistic: mean |CDF_candidate - CDF_longterm| evaluated at the
    distinct pooled long-term daily values (simplified; see design doc §7.1)."""
    pts = sorted(set(longterm))
    return sum(abs(_cdf(candidate, x) - _cdf(longterm, x)) for x in pts) / len(pts)


def tmy(data: dict[int, list[dict]], weights: dict[str, float] | None = None) -> tuple[list[dict], list[int]]:
    """TMY-like year: for each calendar month pick the year with the smallest weighted FS
    statistic of daily energies, then splice whole months (all columns from that year).
    Ties go to the earlier year. Returns (profile rows, chosen year per month)."""
    weights = weights or {"pv_mw": 0.5, "wt_mw": 0.5}
    years = sorted(data)
    n = len(data[years[0]])
    per_day = n // 365
    out: list[dict] = []
    picks: list[int] = []
    for sl in _month_slices(n):
        daily = {y: {k: _daily(data[y][sl], k, per_day) for k in weights} for y in years}
        pooled = {k: [v for y in years for v in daily[y][k]] for k in weights}
        score = {y: sum(w * fs_statistic(daily[y][k], pooled[k]) for k, w in weights.items()) for y in years}
        best = min(years, key=lambda y: (score[y], y))
        picks.append(best)
        out.extend(dict(r) for r in data[best][sl])
    return out, picks


def find_window(data: dict[int, list[dict]], days: float, key: str = "re", mode: str = "min",
                step_h: float = 1.0) -> tuple[int, int]:
    """Worst contiguous window of `days` over all years (same calendar year only, no wrap).
    key: re | pv_mw | wt_mw | load_imp_mw | load (imp + non); mode: min | max.
    Returns (year, start row index)."""
    length = int(round(days * 24 / step_h))
    if length < 1:
        raise ScenarioError(f"window of {days:g} d is shorter than one step ({step_h:g} h)")
    best = None
    for y, rows in sorted(data.items()):
        vals = [_value(r, key) for r in rows]
        if length > len(vals):
            raise ScenarioError("window longer than a year")
        s = sum(vals[:length])
        cand = [(s, 0)]
        for i in range(1, len(vals) - length + 1):
            s += vals[i + length - 1] - vals[i - 1]
            cand.append((s, i))
        v, i = min(cand) if mode == "min" else max(cand, key=lambda c: (c[0], -c[1]))
        if best is None or (v < best[0] - 1e-12 if mode == "min" else v > best[0] + 1e-12):
            best = (v, y, i)
    return best[1], best[2]


def _value(r: dict, key: str) -> float:
    if key == "re":
        return r["pv_mw"] + r["wt_mw"]
    if key == "load":
        return r["load_imp_mw"] + r["load_non_mw"]
    return r[key]


def embed_window(base: list[dict], donor: list[dict], start: int, length: int) -> list[dict]:
    """Copy rows [start, start+length) of the donor year, all columns together, into the same
    calendar position of the base profile (keeps diurnal and seasonal alignment)."""
    out = [dict(r) for r in base]
    for i in range(start, min(start + length, len(out))):
        out[i] = dict(donor[i])
    return out


def load_growth(rows: list[dict], factor: float) -> list[dict]:
    return [{**r, "load_imp_mw": r["load_imp_mw"] * factor, "load_non_mw": r["load_non_mw"] * factor}
            for r in rows]


def build_scenarios(data: dict[int, list[dict]], names: list[str], step_h: float = 1.0,
                    stress: list[dict] | None = None, tmy_weights: dict | None = None,
                    pxx_pick: str = "outward") -> dict[str, dict]:
    """Named weather scenarios -> {name: {"profile": rows, "meta": {...}}}.
    names: TMY, P50_<k>, P10_<k>, P90_<k>, Y<year>, with k in wind | solar | re.
    stress: [{"kind": "low_re" | "heat", "days": d, "into": "TMY", "growth": f?}] -> extra
    scenarios '<into>+<kind><d>d' with the worst window of all years embedded."""
    keymap = {"wind": "wt_mw", "solar": "pv_mw", "re": "re"}
    n_rows = len(next(iter(data.values()))) if data else 0
    per_day = 24 / step_h
    if abs(n_rows - 365 * per_day) > 1e-9:
        raise ScenarioError(f"weather has {n_rows} rows per year, the case step {step_h:g} h needs "
                            f"{365 * per_day:g} (365 d x {per_day:g}); resample the weather or change horizon.step_h")
    if tmy_weights is not None and (not tmy_weights or sum(tmy_weights.values()) <= 0
                                    or any(v < 0 for v in tmy_weights.values())):
        raise ScenarioError("tmy_weights: weights must be >= 0 and not all 0")
    out: dict[str, dict] = {}
    for name in names:
        if name == "TMY":
            prof, picks = tmy(data, tmy_weights)
            out[name] = {"profile": prof, "meta": {"method": "TMY-FS", "month_years": picks}}
        elif name.startswith("Y"):
            y = int(name[1:])
            if y not in data:
                raise ScenarioError(f"year {y} not in weather data")
            out[name] = {"profile": [dict(r) for r in data[y]], "meta": {"year": y}}
        else:
            try:
                p, k = name.split("_")
                pxx = float(p[1:])
                key = keymap[k]
            except (ValueError, KeyError):
                raise ScenarioError(f"unknown scenario {name!r}") from None
            y = select_pxx(data, key, pxx, step_h, pxx_pick)
            energy = sorted(annual_energy(r, key, step_h) for r in data.values())
            out[name] = {"profile": [dict(r) for r in data[y]], "meta": {
                "year": y, "key": key, "pxx": pxx, "pick": pxx_pick, "n_years": len(data),
                "target_mwh": quantile(energy, 1 - pxx / 100), "energy_mwh": annual_energy(data[y], key, step_h)}}
    _pxx_warnings(out, step_h)
    for st in stress or []:
        into = st.get("into", "TMY")
        if into not in out:
            raise ScenarioError(f"stress target {into!r} must be listed in scenarios")
        kind, days = st["kind"], st["days"]
        key, mode = {"low_re": ("re", "min"), "heat": ("load", "max")}[kind]
        y, i = find_window(data, days, key, mode, step_h)
        length = int(round(days * 24 / step_h))
        if length < 1:
            raise ScenarioError(f"stress window of {days:g} d is shorter than one step ({step_h:g} h)")
        prof = embed_window(out[into]["profile"], data[y], i, length)
        if st.get("growth"):
            prof = load_growth(prof, st["growth"])
        out[f"{into}+{kind}{days:g}d"] = {"profile": prof, "meta": {"from_year": y, "start_h": i * step_h,
                                                                    "length_h": length * step_h,
                                                                    "into": into, "kind": kind}}
    return out


def _pxx_warnings(out: dict[str, dict], step_h: float) -> None:
    """v0.20: flag Pxx years that are not ordered as their names say (meta 'warnings')."""
    tmy_rows = out.get("TMY", {}).get("profile")
    for name, sc in out.items():
        m = sc["meta"]
        if "pxx" not in m:
            continue
        w = []
        if m["n_years"] < FEW_YEARS:
            w.append(f"only {m['n_years']} weather years (< {FEW_YEARS}): the P{m['pxx']:g} value rests on one or "
                     "two years; use a longer record")
        if tmy_rows is not None and m["pxx"] != 50:
            e_tmy = annual_energy(tmy_rows, m["key"], step_h)
            m["tmy_energy_mwh"] = e_tmy
            if (m["pxx"] < 50 and m["energy_mwh"] < e_tmy) or (m["pxx"] > 50 and m["energy_mwh"] > e_tmy):
                w.append(f"{name} {m['key']} energy {m['energy_mwh']:.0f} MWh is on the wrong side of TMY "
                         f"{e_tmy:.0f} MWh (pick = {m['pick']})")
        if w:
            m["warnings"] = w


def select_weather_year(data, key, pxx, step_h=1.0):   # v0.1 name kept
    return select_pxx(data, key, pxx, step_h)


def apply_stress_window(base, donor, start, length):   # v0.1 name kept
    return embed_window(base, donor, start, length)
