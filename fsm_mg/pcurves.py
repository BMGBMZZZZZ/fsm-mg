"""8760 h active-power table of key scenarios (v0.20; state / flag / SOC columns, modes list and registry v0.22;
docs/step1-design.md §9.5).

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

v0.22 (input of step 2, typical operating sections): per group 7 more columns after the 7 P columns,
<g>__STATE / MIXED / ON_PV / ON_WT / ON_BESS / ON_DG / SOC (hour_states), the list of operating modes
p_curves_modes.csv (one row per (layer-1 state, on flags) per group, from the engine segments, not hourly
averages; modes) and the self-checks (write). The 7 P columns are written exactly as in v0.21.
"""
from __future__ import annotations

import bisect
import csv
import hashlib
import io
import math
from pathlib import Path

from .events import DEVICE_EVENTS, parse_events
from .package import _split_curtail, check_curtail_split, on_flags

ELEMENTS = ("P_PV", "P_WT", "P_BESS", "P_DG", "P_GRID", "P_LOAD_IMP", "P_LOAD_NON")
DEFAULT_TEMPLATE = "reserve_first__load_following"
WORST_GROUP = "WORST_EVENT"
IMPORT_GROUP = "MAX_IMPORT_EVENT"
STATES = ("G", "I", "D", "B")                 # layer 1; layer-2 codes (G_N1, ...) are reduced to their prefix
ON_KEYS = ("ON_PV", "ON_WT", "ON_BESS", "ON_DG")
STATE_COLS = ("STATE", "MIXED") + ON_KEYS + ("SOC",)
MODES_FILE = "p_curves_modes.csv"
REPS_FILE = "p_curves_mode_reps.csv"           # v0.22, question 21
# representative kinds: (name, element index, direction); a kind is "active" in a mode if some piece has
# direction * P > 1e-9 (e.g. a mode that never charges has no BESS_CH_MAX row)
REP_KINDS = (("BESS_DIS_MAX", 2, 1), ("BESS_CH_MAX", 2, -1), ("IMPORT_MAX", 4, 1), ("EXPORT_MAX", 4, -1))
IDLE_KIND = "IDLE"
REP_COLS = ("group", "state", "on_PV", "on_WT", "on_BESS", "on_DG", "rep_kind", "t_start_h", "dt_h",
            *ELEMENTS, "SOC", "below_min_dt")
MODE_COLS = ("group", "state", "on_PV", "on_WT", "on_BESS", "on_DG", "duration_h", "n_segments",
             "rep_t_start_h", "rep_dt_h", "rep_P_PV", "rep_P_WT", "rep_P_BESS", "rep_P_DG", "rep_P_GRID",
             "rep_P_LOAD_IMP", "rep_P_LOAD_NON", "rep_SOC")
TOL_T = 1e-9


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


# ------------------------------------------------------------------ v0.22: states, flags, SOC, modes
def registry(case) -> dict:
    """Element ratings of the table (one entry per element class), for step 2's per-unit / loading checks."""
    rt, b, g, gr = case.rated, case.bess, case.gen, case.grid
    n = g.n_duty + g.n_standby
    nameplate = lambda a: None if rt is None else float(getattr(rt, a))   # noqa: E731
    return {"PV": {"rated_MW": nameplate("pv_mw"), "source": "nameplate"},
            "WT": {"rated_MW": nameplate("wt_mw"), "source": "nameplate"},
            "BESS": {"rated_MW": b.p_mw, "E_MWh": b.e_mwh, "soc_min": b.soc_min, "soc_max": b.soc_max},
            "DG": {"rated_MW": round(g.p_unit_mw * n, 9), "unit_MW": g.p_unit_mw, "n_units": n},
            "GRID": {"import_max_MW": gr.p_import_max_mw,
                     "export_max_MW": gr.p_export_max_mw if gr.allow_export else 0.0},
            "LOAD_IMP": {"rated_MW": nameplate("load_imp_mw"), "source": "nameplate"},
            "LOAD_NON": {"rated_MW": nameplate("load_non_mw"), "source": "nameplate"}}


def segments(rows: list[dict], case, events: list[dict], split="pro_rata") -> list[dict]:
    """Engine segments with the layer-1 state, the on flags (same rule as the package's on__X, package.on_flags),
    the 7 powers and the end SOC. events: the event plan of the run (device events matter: re_drop k = 0)."""
    dev = [e for e in parse_events(events) if e.kind in DEVICE_EVENTS]
    rt = case.rated
    has_pv = rt is None or float(rt.pv_mw) > 0
    has_wt = rt is None or float(rt.wt_mw) > 0
    out = []
    for r in rows:
        on_re, on_ess, on_dg = on_flags(r, case, dev)
        out.append({"t0": r["t_h"], "dt": r["dt_h"], "state": r["mode"][0],
                    "on": (on_re if has_pv else 0, on_re if has_wt else 0, on_ess, on_dg),
                    "p": element_powers(r, split), "soc": r["soc_total_end"]})
    return out


def hour_states(segs: list[dict], hours: int, soc0: float) -> list[tuple]:
    """Per hour: (STATE, MIXED, ON_PV, ON_WT, ON_BESS, ON_DG, SOC).
    STATE: layer-1 state with the longest total time in the hour (tie: the one met first). ON_*: of the
    (STATE, flags) combination with the longest time among those with STATE (tie: first met). MIXED = 1 if more
    than one (state, flags) combination occurs in the hour. SOC: total SOC at the hour end (segment end; linear
    interpolation if a segment crossed the hour end, which a whole-hour step grid never does)."""
    acc: list[dict] = [{} for _ in range(hours)]
    soc_end = [math.nan] * hours
    prev = soc0
    for sg in segs:
        t0, t1 = sg["t0"], sg["t0"] + sg["dt"]
        key = (sg["state"], sg["on"])
        h = max(0, int(math.floor(t0 + TOL_T)))
        while h < hours and h < t1 - TOL_T:
            ov = min(t1, h + 1.0) - max(t0, float(h))
            if ov > 1e-12:
                a = acc[h].setdefault(key, [0.0, t0])
                a[0] += ov
            he = h + 1.0
            if t0 + TOL_T < he <= t1 + TOL_T:
                soc_end[h] = sg["soc"] if abs(he - t1) <= TOL_T else prev + (sg["soc"] - prev) * (he - t0) / sg["dt"]
            h += 1
        prev = sg["soc"]
    out = []
    for h in range(hours):
        a = acc[h]
        if not a:
            raise ValueError(f"p_curves: no engine segment covers hour {h}")
        by_state: dict[str, list] = {}
        for (st, _), (d, t) in a.items():
            x = by_state.setdefault(st, [0.0, t])
            x[0] += d
            x[1] = min(x[1], t)
        st = min(by_state, key=lambda k: (-round(by_state[k][0], 9), by_state[k][1]))
        on = min((k for k in a if k[0] == st), key=lambda k: (-round(a[k][0], 9), a[k][1]))[1]
        out.append((st, int(len(a) > 1), *on, soc_end[h]))
    return out


def modes(segs: list[dict], windows: list[list[float]] | None) -> list[dict]:
    """Operating modes of one group: every (layer-1 state, on flags) combination met in the segments inside
    `windows` ([[h0, h1), ...]; None = whole run). duration_h: total time; n_segments: engine segments
    (pieces inside the windows); representative: max P_BESS, then max |P_GRID|, then earliest."""
    out: dict[tuple, dict] = {}
    spans = windows if windows is not None else [[-math.inf, math.inf]]
    for sg in segs:
        t0, t1 = sg["t0"], sg["t0"] + sg["dt"]
        for a, b in spans:
            lo, hi = max(t0, a), min(t1, b)
            if hi - lo <= 1e-12:
                continue
            key = (sg["state"], sg["on"])
            m = out.setdefault(key, {"duration_h": 0.0, "n_segments": 0, "rep": None})
            m["duration_h"] += hi - lo
            m["n_segments"] += 1
            p = sg["p"]
            rank = (-round(p[2], 9), -round(abs(p[4]), 9), lo)
            if m["rep"] is None or rank < m["rep"][0]:
                m["rep"] = (rank, lo, hi - lo, p, sg["soc"])
    rows = []
    for (st, on), m in sorted(out.items(), key=lambda kv: (STATES.index(kv[0][0]), [-x for x in kv[0][1]])):
        _, lo, dt, p, soc = m["rep"]
        rows.append({"state": st, "on_PV": on[0], "on_WT": on[1], "on_BESS": on[2], "on_DG": on[3],
                     "duration_h": m["duration_h"], "n_segments": m["n_segments"], "rep_t_start_h": lo,
                     "rep_dt_h": dt, **{f"rep_{e}": v for e, v in zip(ELEMENTS, p)}, "rep_SOC": soc,
                     "_rep_sum": sum(p)})
    return rows


def _pieces(segs: list[dict], windows: list[list[float]] | None):
    """(mode key, piece start, piece length, segment) of every segment piece inside `windows` (None = all)."""
    spans = windows if windows is not None else [[-math.inf, math.inf]]
    for sg in segs:
        t0, t1 = sg["t0"], sg["t0"] + sg["dt"]
        for a, b in spans:
            lo, hi = max(t0, a), min(t1, b)
            if hi - lo > 1e-12:
                yield (sg["state"], sg["on"]), lo, hi - lo, sg


def mode_reps(segs: list[dict], windows: list[list[float]] | None, min_dt_h: float | None = None) -> list[dict]:
    """Representatives of every mode (question 21, v0.22), long format, for p_curves_mode_reps.csv.
    Per mode and per active kind (REP_KINDS): the piece with the extreme P in the kind's direction; tie (1e-9 MW):
    the longer piece, then the earliest. Pieces shorter than min_dt_h (optional) do not compete; if a kind has no
    piece long enough, the shortcut falls back to all pieces of the mode and the row is flagged below_min_dt = 1.
    A mode with no active kind gets one IDLE row (its longest piece, then earliest). One piece that represents
    several kinds is one row, the kinds joined by ';' in REP_KINDS order. Rows sorted like modes()."""
    by_mode: dict[tuple, list] = {}
    for key, lo, dt, sg in _pieces(segs, windows):
        by_mode.setdefault(key, []).append((lo, dt, sg))
    rows = []
    for key in sorted(by_mode, key=lambda k: (STATES.index(k[0]), [-x for x in k[1]])):
        pcs = by_mode[key]
        long_ = lambda x: min_dt_h is None or x[1] >= min_dt_h - 1e-9   # noqa: E731
        picked: dict[tuple, list] = {}          # (lo, dt, below) -> [kinds, piece]
        for name, k, d in REP_KINDS:
            act = [x for x in pcs if d * x[2]["p"][k] > 1e-9]
            if not act:
                continue
            pool = [x for x in act if long_(x)]
            below = int(not pool)
            best = min(pool or act, key=lambda x: (-round(d * x[2]["p"][k], 9), -round(x[1], 9), x[0]))
            picked.setdefault((best[0], best[1], below), [[], best])[0].append(name)
        if not picked:
            pool = [x for x in pcs if long_(x)]
            best = min(pool or pcs, key=lambda x: (-round(x[1], 9), x[0]))
            picked[(best[0], best[1], int(not pool))] = [[IDLE_KIND], best]
        for (lo, dt, below), (kinds, (_, _, sg)) in sorted(picked.items(), key=lambda kv: kv[0][0]):
            rows.append({"state": key[0], "on_PV": key[1][0], "on_WT": key[1][1], "on_BESS": key[1][2],
                         "on_DG": key[1][3], "rep_kind": ";".join(kinds), "t_start_h": lo, "dt_h": dt,
                         **dict(zip(ELEMENTS, sg["p"])), "SOC": sg["soc"], "below_min_dt": below,
                         "_sum": sum(sg["p"])})
    return rows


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
    min_dt = pc.get("rep_min_dt_h")
    if min_dt is not None and not (isinstance(min_dt, (int, float)) and not isinstance(min_dt, bool) and min_dt > 0):
        from .batch import BatchError
        raise BatchError(f"p_curves.rep_min_dt_h must be a positive number of hours or null, got {min_dt!r}")
    return {"template": tpl, "worst_event": pc.get("worst_event", True),
            "max_import_event": pc.get("max_import_event", True), "curtail_split": split,
            "rep_min_dt_h": None if min_dt is None else float(min_dt)}


def _fmt(v: float) -> str:
    v = round(v, 6)
    return "0" if v == 0 else repr(v)   # also turns -0.0 into 0


def _p_table(groups: list[dict], hours: int) -> str:
    """The v0.21 table (hour + 7 P columns per group), byte for byte; v0.22 interleaves the new columns."""
    buf = io.StringIO(newline="")
    w = csv.writer(buf)
    w.writerow(["hour"] + [f"{g['name']}__{e}" for g in groups for e in ELEMENTS])
    for h in range(hours):
        w.writerow([str(h)] + [_fmt(v) for g in groups for v in g["cols"][h]])
    return buf.getvalue()


def write(groups: list[dict], hours: int, path: Path, soc_lim: tuple[float, float] | None = None) -> dict:
    """groups: [{"name", "cols": hours x 7, "states": hours x 7, "modes": [...], "windows_h", "scenario_class",
    ...meta}] -> p_curves.csv + p_curves_modes.csv; returns the summary incl. the self-checks (§9.5)."""
    header = ["hour"] + [f"{g['name']}__{e}" for g in groups for e in ELEMENTS + STATE_COLS]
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
                st = g["states"][h]
                row.extend([st[0], *(str(x) for x in st[1:6]), _fmt(st[6])])
            w.writerow(row)
    mpath = path.parent / MODES_FILE
    with open(mpath, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(MODE_COLS)
        for g in groups:
            for m in g["modes"]:
                w.writerow([g["name"]] + [m[k] if isinstance(m[k], (str, int)) else _fmt(m[k])
                                          for k in MODE_COLS[1:]])
    with open(path.parent / REPS_FILE, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(REP_COLS)
        for g in groups:
            for m in g["reps"]:
                w.writerow([g["name"]] + [m[k] if isinstance(m[k], (str, int)) else _fmt(m[k])
                                          for k in REP_COLS[1:]])
    checks = run_checks(groups, hours, path, soc_lim)
    return {"file": path.name, "rows": hours, "columns": len(header), "max_abs_row_sum_mw": max_sum,
            "modes_file": MODES_FILE, "reps_file": REPS_FILE, "checks": checks}


TOL_P = 1e-6     # MW; also the rounding of a CSV cell


def run_checks(groups: list[dict], hours: int, path: Path, soc_lim: tuple[float, float] | None) -> dict:
    """§9.5 v0.22 self-checks, on the files as written (read back)."""
    with open(path, newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    with open(path.parent / MODES_FILE, newline="", encoding="utf-8") as f:
        mrows = list(csv.DictReader(f))
    lo, hi = soc_lim if soc_lim else (0.0, 1.0)
    items = []

    def item(cid, desc, bad):
        items.append({"id": cid, "desc": desc, "passed": not bad, "n_fail": len(bad), "first": bad[:5]})

    bad = []
    for r in rows:
        for g in groups:
            n = g["name"]
            v = {c: r.get(f"{n}__{c}") for c in STATE_COLS}
            if any(x in (None, "") for x in v.values()):
                bad.append({"hour": r["hour"], "group": n, "why": "empty"})
                continue
            if v["STATE"] not in STATES or v["MIXED"] not in ("0", "1") or any(v[k] not in ("0", "1") for k in ON_KEYS):
                bad.append({"hour": r["hour"], "group": n, "why": "domain"})
            elif not lo - 1e-9 <= float(v["SOC"]) <= hi + 1e-9:
                bad.append({"hour": r["hour"], "group": n, "why": f"SOC {v['SOC']} outside [{lo}, {hi}]"})
    item("P1", "new columns: no empty cell; STATE in {G,I,D,B}; MIXED, ON_* in {0,1}; SOC in [soc_min, soc_max]", bad)
    bad = []
    for r in rows:
        for g in groups:
            n = g["name"]
            if r[f"{n}__STATE"] == "D" and r[f"{n}__MIXED"] == "0":
                if any(r[f"{n}__{k}"] != "0" for k in ON_KEYS) or \
                        any(abs(float(r[f"{n}__{e}"])) > TOL_P for e in ELEMENTS):
                    bad.append({"hour": r["hour"], "group": n})
    item("P2", "STATE = D and MIXED = 0: all ON_* = 0 and all 7 P = 0", bad)
    bad = []
    for r in rows:
        for g in groups:
            n = g["name"]
            if r[f"{n}__STATE"] in ("I", "B") and r[f"{n}__MIXED"] == "0" and abs(float(r[f"{n}__P_GRID"])) > TOL_P:
                bad.append({"hour": r["hour"], "group": n, "P_GRID": r[f"{n}__P_GRID"]})
    item("P3", "STATE in {I, B} and MIXED = 0: P_GRID = 0", bad)
    bad = []
    for g in groups:
        want = hours if g["scenario_class"] == "year" else sum(b - a for a, b in g["windows_h"])
        got = sum(float(m["duration_h"]) for m in mrows if m["group"] == g["name"])
        if abs(got - want) > 1e-6 or not any(m["group"] == g["name"] for m in mrows):
            bad.append({"group": g["name"], "sum_duration_h": got, "expected_h": want})
    item("P4", "p_curves_modes.csv: sum of duration_h = 8760 (year) / window hours (window) per group", bad)
    bad = [{"group": g["name"], "state": m["state"], "sum": m["_rep_sum"]}
           for g in groups for m in g["modes"] if abs(m["_rep_sum"]) > TOL_P]
    item("P5", "p_curves_modes.csv: |sum of the 7 rep_P| <= 1e-6 MW on every row (before rounding)", bad)
    ref = _p_table(groups, hours)
    keep = ["hour"] + [f"{g['name']}__{e}" for g in groups for e in ELEMENTS]
    buf = io.StringIO(newline="")
    w = csv.writer(buf)
    w.writerow(keep)
    for r in rows:
        w.writerow([r[k] for k in keep])
    proj = buf.getvalue()
    item("P6", "the hour + 7 P columns, projected out of p_curves.csv, equal the v0.21 table byte for byte",
         [] if proj == ref else [{"why": "projection differs from the v0.21 writer"}])
    with open(path.parent / REPS_FILE, newline="", encoding="utf-8") as f:
        rrows = list(csv.DictReader(f))
    mk = lambda r: (r["group"], r["state"], r["on_PV"], r["on_WT"], r["on_BESS"], r["on_DG"])   # noqa: E731
    bad = []
    in_modes, in_reps = {mk(r) for r in mrows}, {mk(r) for r in rrows}
    bad += [{"mode": list(k), "why": "no representative"} for k in sorted(in_modes - in_reps)]
    bad += [{"mode": list(k), "why": "not in p_curves_modes.csv"} for k in sorted(in_reps - in_modes)]
    names = {n for n, _, _ in REP_KINDS} | {IDLE_KIND}
    for r in rrows:
        kinds = r["rep_kind"].split(";")
        if not kinds or any(k not in names for k in kinds) or len(set(kinds)) != len(kinds) or \
                r["below_min_dt"] not in ("0", "1"):
            bad.append({"mode": list(mk(r)), "why": f"rep_kind {r['rep_kind']!r} / below_min_dt"})
        for n, k, d in REP_KINDS:
            if n in kinds and not d * float(r[ELEMENTS[k]]) > 0:
                bad.append({"mode": list(mk(r)), "why": f"{n} with {ELEMENTS[k]} = {r[ELEMENTS[k]]}"})
    seen: dict[tuple, set] = {}
    for r in rrows:
        for k in r["rep_kind"].split(";"):
            if k in seen.setdefault(mk(r), set()):
                bad.append({"mode": list(mk(r)), "why": f"{k} twice"})
            seen[mk(r)].add(k)
    item("P7", "p_curves_mode_reps.csv: every mode of p_curves_modes.csv has >= 1 row and no other mode; "
               "kinds known, each at most once per mode, P in the kind's direction", bad)
    bad = [{"group": g["name"], "state": m["state"], "rep_kind": m["rep_kind"], "sum": m["_sum"]}
           for g in groups for m in g["reps"] if abs(m["_sum"]) > TOL_P]
    item("P8", "p_curves_mode_reps.csv: |sum of the 7 P| <= 1e-6 MW on every row (before rounding)", bad)
    return {"passed": all(i["passed"] for i in items), "items": items,
            "p_columns_sha256": hashlib.sha256(proj.encode("utf-8")).hexdigest()}
