"""Time-sequential main loop: event splitting, L2 mode transitions and guards, L1 allocation.

v0.2 (M2) implements: unplanned islanding (M01/M03, M04/M06 with enter-service delay),
planned islanding (prep overlay, M02 with SOC_isl and deferral), M05, M11 (black-start
reserve), gen commitment guards (start by SOC / by deficit, start-up delay, minimum run,
stop by SOC), load_following / cycle_charging, non-critical shed / restore guard,
energy-conserving BESS derating, and segment cutting at the actual instant of every
event, guard deadline, SOC-limit hit and SOC-threshold crossing. Snapshots are taken at
each such instant.
v0.3 (M3) adds black start B: M07 (D -> B), M08 (fixed duration), M09 (supply insufficient,
committed at the same instant), M10 (grid back during B), retries and the simplified K16
window after a controlled shutdown (M11).
v0.7: after M11 the black-start entry check is a look-ahead by default (blackstart.k16_mode =
"lookahead"): the whole B attempt over T_bs is pre-simulated with the B allocation itself, and M07
fires only if no stage would run short of power or energy (docs §4, §5.7).
v0.9: after a successful black start (M08) of an outage the reserve threshold (discharge floor in I
and M11) is blackstart.soc_min instead of SOC_bs; gen units too small to take over the critical load
keep running (partial takeover, GEN_PARTIAL_TAKEOVER) and while a unit is online a critical
shortfall is recorded (GEN_PARTIAL_SUPPLY) without M05.
v0.12: M05 is committed at the instant the critical shortfall starts (segment start), the I allocation
is dropped and the same instant is evaluated again in D (M06 / M07 may follow at once). Each run also
reports the event-window required SOC per islanding event (RunResult.event_soc, docs §9.4).
v0.23: an on-demand emergency start (GEN_START_DEFICIT, t_start = 0) re-allocates its own segment with the
units committed (gen policy first, minimum load p_min_pu included, BESS the slack), so that the result no
longer depends on the step size (docs §5.1).
"""
from __future__ import annotations

from dataclasses import dataclass, field, fields

from .balance import (Allocation, Bounds, Segment, _allocate_blackstart, allocate_segment, bess_discharge_cap,
                      template_limits)
from .config import Case, ConfigError
from .events import T_TOL, Event, check_stacking, parse_events
from .modes import Mode, ModeMachine
from .templates import Template, resolve_template, with_reserve
from .validation import cycle_charging_check, horizon_steps, profiles_short_message

EPS = 1e-9
T_MIN = T_TOL         # h; shorter cuts are ignored (0.36 ms); also the tolerance of every time comparison
PROBE_H = 1e-6        # h; probe length for power-limited (not energy-limited) allocation


@dataclass
class RunResult:
    rows: list[dict] = field(default_factory=list)
    snapshots: list[dict] = field(default_factory=list)
    transitions: list[dict] = field(default_factory=list)
    e_stored0_mwh: float = 0.0
    eta_ch: float = 1.0
    eta_dis: float = 1.0
    event_soc: list[dict] = field(default_factory=list)   # event-window required SOC (v0.12, §9.4)

    def summary(self) -> dict:
        def e(key):
            return sum(r[key] * r["dt_h"] for r in self.rows)
        dis = sum(max(r["p_bess"], 0) * r["dt_h"] for r in self.rows)
        ch = sum(max(-r["p_bess"], 0) * r["dt_h"] for r in self.rows)
        e_end = self.rows[-1]["e_stored_mwh"] if self.rows else self.e_stored0_mwh
        return {
            "hours": sum(r["dt_h"] for r in self.rows),
            "segments": len(self.rows),
            "energy_mwh": {
                "pv": e("p_pv"), "wt": e("p_wt"),
                "load_imp": e("p_load_imp"), "load_non": e("p_load_non"),
                "grid_import": sum(max(r["p_grid"], 0) * r["dt_h"] for r in self.rows),
                "grid_export": sum(max(-r["p_grid"], 0) * r["dt_h"] for r in self.rows),
                "bess_discharge": dis, "bess_charge": ch,
                "gen": e("p_gen"), "curtail": e("p_curt"),
                "shed_non": e("p_shed_non"), "unserved_imp": e("p_unserved_imp"),
                "overshed": e("p_overshed"),
            },
            "eens_mwh": e("p_unserved_imp"),
            "island_hours": sum(r["dt_h"] for r in self.rows if r["mode"] == "I"),
            "dead_hours": sum(r["dt_h"] for r in self.rows if r["mode"] == "D"),
            "gen_run_hours": sum(r["dt_h"] for r in self.rows if r["n_gen_on"] > 0),
            "max_balance_error_mw": max((abs(r["balance_err"]) for r in self.rows), default=0.0),
            # stored-energy ledger: E_end - E_0 - (eta_ch*charge - discharge/eta_dis), must be ~0
            "bess_energy_residual_mwh": e_end - self.e_stored0_mwh - (self.eta_ch * ch - dis / self.eta_dis),
            "transitions": len(self.transitions),
            "event_soc": self.event_soc,
        }


_ALLOC_OUT = [f.name for f in fields(Allocation) if f.name not in ("flags", "tau_limit_h")]


@dataclass
class _BsState:
    t0: float = 0.0               # start of the current B attempt
    attempts: int = 0             # attempts in the current outage
    t_fail: float | None = None   # last M09 instant
    controlled: bool = False      # D reached by M11 (controlled shutdown) -> K16 window check
    restored: bool = False        # a black start of this outage succeeded (M08): reserve -> blackstart.soc_min
    partial: bool = False         # gen units hold the island at the reserve without full takeover (logged once)
    wait: str | None = None       # last BLACKSTART_WAITING reason (logged on change)


@dataclass
class _GenState:
    state: str = "OFF"            # OFF | STARTING | ON
    t_ready: float | None = None
    t_on: float | None = None


def run(case: Case, profiles: list[dict], template: Template | None = None) -> RunResult:
    tpl = template or resolve_template(case.template)
    tpl_res = with_reserve(tpl)
    events = parse_events(case.events)
    check_stacking(events, case.max_device_events)
    dt = case.horizon.step_h
    n_steps = horizon_steps(case)
    if len(profiles) < n_steps:     # a warning in validation (profiles_check), an error here
        raise ConfigError(profiles_short_message(len(profiles), case), [{
            "message": profiles_short_message(len(profiles), case), "pointers": ["/profiles", "/horizon/hours"]}])
    cycle_charging_check(case, tpl)  # also layer 2 of schema validate / the panel (validation.py)
    tpl_policy = _policy(case, tpl)
    horizon = n_steps * dt
    bc, gc = case.bess, case.gen

    static = {i * dt for i in range(n_steps + 1)}
    for ev in events:
        static.update({ev.t_h, ev.t_end})
        if ev.kind == "planned_islanding":
            static.add(max(0.0, ev.t_h - ev.prep_h))
    static = sorted(c for c in static if 0 <= c <= horizon + EPS)
    event_instants = {round(x, 9) for ev in events for x in (ev.t_h, ev.t_end)}

    fsm = ModeMachine(Mode.G, disabled=set(case.disabled_rules))
    soc = bc.soc0                     # SOC of the available (non-derated) part
    pools: dict[int, float] = {}      # frozen energy (MWh) of derated parts, keyed by event index
    f_prev = 0.0
    non_on, t_shed = True, None
    gen = _GenState()
    handled: set[int] = set()         # mode events already acted on
    plan_state: dict[int, str] = {}   # planned event -> pending | islanded | cancelled | done
    src: Event | None = None          # mode event that caused current I/D
    t_dead: float | None = None
    bs = _BsState()
    lim_cache: dict = {}
    res = RunResult(e_stored0_mwh=bc.soc0 * bc.e_mwh, eta_ch=bc.eta_ch, eta_dis=bc.eta_dis)
    dyn: set[float] = set()
    t = 0.0
    si = 0
    carry: list[str] = []             # L2 codes of a same-instant re-evaluation (M05, v0.12)

    while t < horizon - T_MIN:
        codes, carry = carry, []
        n_hist = len(fsm.history)
        key = round(t, 9)
        step = min(int((t + T_MIN) // dt), n_steps - 1)
        prof = profiles[step]
        active = [e for e in events if e.on(t)]
        idx = {id(e): i for i, e in enumerate(events)}

        # ---- BESS derating: energy-conserving repartition (frozen pools per event)
        f_now = sum(e.fraction for e in active if e.kind == "bess_derate")
        act_ids = {idx[id(e)]: e for e in active if e.kind == "bess_derate"}
        if f_now != f_prev or set(act_ids) != set(pools):
            e_av = soc * bc.e_mwh * (1 - f_prev)
            f_tmp = f_prev
            for i in [i for i in pools if i not in act_ids]:
                e_av += pools.pop(i)
                f_tmp -= events[i].fraction
                codes.append("BESS_DERATE_END")
            soc_tmp = e_av / (bc.e_mwh * (1 - f_tmp)) if f_tmp < 1 else soc
            for i, ev in act_ids.items():
                if i not in pools:
                    pools[i] = soc_tmp * bc.e_mwh * ev.fraction
                    e_av -= pools[i]
                    codes.append("BESS_DERATE_START")
            soc = e_av / (bc.e_mwh * (1 - f_now))
            f_prev = f_now

        b = _bounds(case, fsm.mode, active, non_on, gen, f_now)
        n_avail = b.gen_units_total

        # ---- L2: mode transitions at segment start
        if fsm.mode == Mode.G:
            for ev in events:
                i = idx[id(ev)]
                if i in handled or ev.kind not in ("unplanned_islanding", "planned_islanding"):
                    continue
                if not (ev.t_h - T_MIN <= t < ev.t_end - T_MIN):
                    continue
                if ev.kind == "planned_islanding" and ev.grid_available_during:
                    if soc >= bc.soc_isl - 1e-9 and fsm.can("M02"):
                        fsm.fire("M02", t, "planned islanding, SOC >= SOC_isl")
                        handled.add(i)
                        plan_state[i] = "islanded"
                        src = ev
                    elif not fsm.can("M02"):
                        handled.add(i)
                        plan_state[i] = "cancelled"
                        codes.append("PLAN_ISLAND_RULE_DISABLED")
                    elif plan_state.get(i) != "pending":
                        plan_state[i] = "pending"
                        codes.append("PLAN_ISLAND_SOC_INSUFFICIENT")
                    break
                # unplanned, or planned with the grid going away at t_h (forced)
                handled.add(i)
                src = ev
                if ev.kind == "planned_islanding" and soc >= bc.soc_isl - 1e-9 and fsm.can("M02"):
                    fsm.fire("M02", t, "planned islanding (grid outage), SOC >= SOC_isl")
                    break
                if ev.kind == "planned_islanding":
                    codes.append("PLAN_ISLAND_SOC_INSUFFICIENT_FORCED")
                # pick-up judged with the island bounds (grid-forming headroom applies after the switch)
                cap = bess_discharge_cap(case, _bounds(case, Mode.I, active, non_on, gen, f_now), soc, bc.soc_min,
                                         PROBE_H)
                can_pick_up = cap > EPS or (n_avail > 0 and gc.t_start_h <= EPS)
                rule = "M01" if can_pick_up else "M03"
                if fsm.can(rule):
                    fsm.fire(rule, t, ev.kind)
                    if rule == "M03":
                        t_dead = t
                else:
                    codes.append(f"{rule}_DISABLED")
                break
            # deferred planned islanding whose window has closed
            for ev in events:
                i = idx[id(ev)]
                if plan_state.get(i) == "pending" and t >= ev.t_end - T_MIN:
                    plan_state[i] = "cancelled"
                    handled.add(i)
                    codes.append("PLAN_ISLAND_CANCELLED")
        # ---- black start: B exits (M10 > M09 > M08; M09 is committed at the same instant, below)
        bsc = case.blackstart
        if fsm.mode == Mode.B and len(fsm.history) == n_hist:
            t_ret = _return_time(case, src, Mode.B, None)
            t_done = bs.t0 + bsc.duration_h
            dyn.update({t_ret, t_done})
            if t >= t_ret - T_MIN and fsm.can("M10"):
                fsm.fire("M10", t, "grid available during black start")
                src, t_dead, bs = None, None, _BsState()
            elif t >= t_done - T_MIN and fsm.can("M08"):
                fsm.fire("M08", t, "black-start fixed duration completed")
                t_dead = None
                bs.restored = True
        # ---- return to grid (M04 / M06); may follow M08 at the same instant
        if fsm.mode in (Mode.I, Mode.D) and src is not None:
            t_ret = _return_time(case, src, fsm.mode, t_dead)
            dyn.add(t_ret)
            if t >= t_ret - T_MIN:
                rule = "M04" if fsm.mode == Mode.I else "M06"
                if fsm.can(rule):
                    fsm.fire(rule, t, "grid available" + ("" if _is_planned_soft(src) and rule == "M04"
                                                           else " + enter-service delay"))
                    if src.kind == "planned_islanding":
                        plan_state[idx[id(src)]] = "done"
                    src, t_dead, bs = None, None, _BsState()
        # ---- black start entry (M07): M06 has priority; only while the grid is still down
        if fsm.mode == Mode.D and bsc.enabled and src is not None and len(fsm.history) == n_hist:
            grid_down = not _is_planned_soft(src) and t < src.t_end - T_MIN
            wait = None
            if not grid_down or not fsm.can("M07"):
                wait = "GRID_RESTORE_PRIORITY" if not grid_down else None
            elif bs.attempts >= bsc.max_attempts:
                wait = "RETRY_LIMIT_REACHED"
            elif bs.t_fail is not None and t < bs.t_fail + bsc.retry_interval_h - T_MIN:
                wait = "RETRY_INTERVAL_PENDING"
                dyn.add(bs.t_fail + bsc.retry_interval_h)
            elif soc <= case.bs_soc_min + 1e-9:
                wait = "BLACKSTART_RESERVE_INSUFFICIENT"
            elif bs.controlled and bsc.k16_mode == "simple" and \
                    (prof["pv_mw"] + prof["wt_mw"]) * b.re_factor < prof["load_imp_mw"] - EPS:
                wait = "K16_WINDOW_PENDING"
            elif bs.controlled and bsc.k16_mode == "lookahead" and \
                    (la := bs_lookahead(case, profiles, n_steps, t, soc,
                                        _bounds(case, Mode.B, active, False, gen, f_now)))[0] is not None:
                wait = la[0]
            else:
                if bs.controlled and bsc.k16_mode == "lookahead":
                    codes.append(f"K16_LOOKAHEAD_PASS:soc_end={la[1]:.6f}")
                fsm.fire("M07", t, f"black start attempt {bs.attempts + 1}")
                bs.t0, bs.attempts = t, bs.attempts + 1
                non_on, t_shed = False, t
                n = bsc.stages
                dyn.update({t + case.grid.t_enter_h} | {t + k * bsc.duration_h / n for k in range(1, n + 1)})
            if wait is not None and wait != bs.wait:
                codes.append("BLACKSTART_WAITING:" + wait)
            bs.wait = wait
        # reserve threshold: SOC_bs; blackstart.soc_min after a successful black start of this outage (v0.9)
        # or while a gen unit holds the island (v0.13)
        rsv = _reserve(case, bs, fsm.mode, gen, n_avail)
        # M11 may follow M08 at the same instant (B ended at / below the reserve; v0.7 fix) and, v0.18, also
        # M01 / M02: islanding with the SOC already at the reserve (e.g. parked at SOC_bs by storage_first in G)
        # is a controlled shutdown (M11, K16 entry check), not M05 at the first segment
        if fsm.mode == Mode.I and case.blackstart.enabled and soc <= rsv + 1e-9 \
                and (len(fsm.history) == n_hist or fsm.history[-1]["rule"] in ("M08", "M01", "M02")):
            p_need = max(0.0, prof["load_imp_mw"] - (prof["pv_mw"] + prof["wt_mw"]) * b.re_factor)
            gen_ready = gen.state == "ON" or gc.t_start_h <= EPS
            if gen_ready and n_avail > 0 and n_avail * gc.p_unit_mw >= p_need - EPS:
                if gen.state != "ON":
                    gen.state, gen.t_on = "ON", t
                    codes.append("GEN_TAKEOVER_SOC_BS")
            elif gen_ready and n_avail > 0 and gc.p_unit_mw > 0:
                # v0.9: units keep the island alive with partial supply; the shortfall is critical unserved
                if gen.state != "ON":
                    gen.state, gen.t_on = "ON", t
                if not bs.partial:
                    codes.append("GEN_PARTIAL_TAKEOVER")
                    bs.partial = True
            elif fsm.can("M11"):
                fsm.fire("M11", t, "SOC at SOC_bs, no unit can take over")
                t_dead = t
                bs.controlled = True
                # v0.17 (item 16): like M05, evaluate the same instant again in D so that M07 / M06 can
                # follow at once instead of waiting for the next segment start (step-size independent)
                carry = [c for c in codes if c not in ("SOC_LIMIT_CUT", "SOC_THRESHOLD_CUT")] + \
                    [h["rule"] for h in fsm.history[n_hist:]]
                continue
            else:
                codes.append("BLACKSTART_RESERVE_HELD")

        codes += [h["rule"] for h in fsm.history[n_hist:]]

        # ---- L2 guards: gen commitment (I only)
        if fsm.mode != Mode.I:
            if gen.state != "OFF":
                codes.append("GEN_STOP_MODE")
            gen = _GenState()
        else:
            if gen.state == "STARTING" and t >= gen.t_ready - T_MIN:
                gen.state, gen.t_on = "ON", t
                codes.append("GEN_READY")
            if gen.state == "ON":
                stop_thr = gc.soc_set if tpl_policy == "cycle_charging" else gc.stop_soc
                if t - gen.t_on >= gc.min_run_h - T_MIN and soc >= stop_thr - 1e-9:
                    gen = _GenState()
                    codes.append("GEN_STOP_SOC")
                else:
                    dyn.add(gen.t_on + gc.min_run_h)
            if gen.state == "OFF" and n_avail > 0 and soc <= gc.start_soc + 1e-9:
                codes.append("GEN_START_SOC")
                _start(gen, gc, t, dyn)

        # ---- guard: non-critical restore
        if not non_on:
            if fsm.mode == Mode.G:
                non_on = True
                codes.append("RESTORE_NON_CRITICAL")
            elif fsm.mode == Mode.I and t_shed is not None:
                if t - t_shed >= case.loads.t_off_min_h - T_MIN:
                    b = _bounds(case, fsm.mode, active, non_on, gen, f_now)
                    margin = (bess_discharge_cap(case, b, soc, bc.soc_min, PROBE_H)
                              + b.gen_units_avail * gc.p_unit_mw
                              - (prof["load_imp_mw"] - (prof["pv_mw"] + prof["wt_mw"]) * b.re_factor))
                    if soc >= case.loads.soc_restore - EPS and margin >= prof["load_non_mw"] - EPS:
                        non_on = True
                        codes.append("RESTORE_NON_CRITICAL")
                else:
                    dyn.add(t_shed + case.loads.t_off_min_h)
        b = _bounds(case, fsm.mode, active, non_on, gen, f_now)
        if fsm.mode == Mode.B:
            n = bsc.stages
            k = min(n - 1, max(0, int((t - bs.t0) / (bsc.duration_h / n) + 1e-6)))
            b.bs_restore_frac = (k + 0.5) / n
            b.re_available = t >= bs.t0 + case.grid.t_enter_h - T_MIN

        # template in force: reserve overlay inside a planned-islanding prep window / deferral
        reserve = fsm.mode == Mode.G and any(
            ev.kind == "planned_islanding" and idx[id(ev)] not in handled
            and ev.t_h - ev.prep_h - T_MIN <= t < ev.t_end - T_MIN for ev in events)
        tpl_now = tpl_res if reserve else tpl

        # ---- segment end: next static cut or dynamic deadline
        while si < len(static) and static[si] <= t + T_MIN:
            si += 1
        t1 = min([static[si]] if si < len(static) else [horizon])
        later = [x for x in dyn if x > t + T_MIN]
        if later:
            t1 = min(t1, min(later))
        dyn = {x for x in dyn if x > t + T_MIN}

        # ---- L1: allocate, then cut at SOC-limit hits and guard-threshold crossings
        def set_limits() -> float:
            r = _reserve(case, bs, fsm.mode, gen, n_avail)
            lk = (id(tpl_now), fsm.mode, r)
            if lk not in lim_cache:
                lim_cache[lk] = template_limits(case, tpl_now, fsm.mode, r)
            b.lim = lim_cache[lk]
            return r

        def alloc(dt_seg: float) -> Allocation:
            seg = Segment(prof["pv_mw"], prof["wt_mw"], prof["load_imp_mw"], prof["load_non_mw"], dt_seg)
            return allocate_segment(case, tpl_now, b, seg, soc)

        def alloc_cut(t_end: float) -> tuple[float, Allocation, bool]:
            a_ = alloc(t_end - t)
            if a_.bess_energy_limited or a_.tau_limit_h <= (t_end - t) + EPS:
                # energy-limited over the whole segment: run at the power-limited set-point until the limit
                tau = alloc(PROBE_H).tau_limit_h
                if T_MIN < tau < (t_end - t) - T_MIN:
                    return t + tau, alloc(tau), True
            return t_end, a_, False

        rsv = set_limits()
        t1_seg = t1
        t1, a, cut = alloc_cut(t1_seg)
        if fsm.mode == Mode.I and gen.state == "OFF" and a.p_gen > EPS:
            gen.state, gen.t_on = "ON", t           # on-demand emergency start (t_start = 0)
            codes.append("GEN_START_DEFICIT")
            # v0.23: the units are online from this instant, so the same segment is allocated again with the
            # committed-unit bounds (gen policy first, BESS the slack) and the lowered reserve (v0.13). Before,
            # it kept the chain order (BESS first, gen fills the gap, no minimum load) until the next segment
            # start, so the result depended on the step size (docs §5.1, case 44).
            b = _bounds(case, fsm.mode, active, non_on, gen, f_now)
            rsv = set_limits()
            t1, a, cut = alloc_cut(t1_seg)
        if cut:
            codes.append("SOC_LIMIT_CUT")
        tx = _threshold_crossing(case, tpl, fsm.mode, gen, non_on, t_shed, events, plan_state, idx,
                                 n_avail, soc, a.soc_end, t, t1)
        if tx is not None:
            t1 = tx
            a = alloc(t1 - t)
            codes.append("SOC_THRESHOLD_CUT")

        # ---- B fails as soon as it cannot carry the restored load: M09 at the same instant
        if fsm.mode == Mode.B and "BS_SUPPLY_INSUFFICIENT" in a.flags and fsm.can("M09"):
            fsm.fire("M09", t, "supply insufficient during black start")
            t_dead, bs.t_fail = t, t
            codes = [c for c in codes if c not in ("SOC_LIMIT_CUT", "SOC_THRESHOLD_CUT")] + ["M09"]
            t1 = t1_seg
            if bsc.retry_interval_h > T_MIN:
                dyn.add(t + bsc.retry_interval_h)
                t1 = min(t1, t + bsc.retry_interval_h)
            b = _bounds(case, fsm.mode, active, non_on, gen, f_now)
            a = alloc(t1 - t)

        # ---- L2 post-guards
        post: list[str] = []
        if fsm.mode == Mode.I and gen.state == "OFF" and n_avail > 0 and gc.t_start_h > EPS \
                and ("SHED_NON_CRITICAL" in a.flags or "CRITICAL_UNSERVED" in a.flags):
            post.append("GEN_START_DEFICIT")
            _start(gen, gc, t, dyn)
            if gen.t_ready < t1 - T_MIN:
                t1 = gen.t_ready
                a = alloc(t1 - t)
        if "SHED_NON_CRITICAL" in a.flags and non_on:
            non_on, t_shed = False, t
        mode_seg = b.mode
        # M05 only when no gen unit holds the island (v0.9: with units online the shortfall is recorded).
        # v0.12: committed at the instant the shortfall starts (segment start t, not t1), then the same
        # instant is evaluated again in D so that M06 / M07 can follow at once; the I allocation is dropped.
        if "CRITICAL_UNSERVED" in a.flags and fsm.mode == Mode.I and "GEN_PARTIAL_SUPPLY" not in a.flags \
                and fsm.can("M05"):
            fsm.fire("M05", t, "critical unserved after shedding")
            t_dead = t
            carry = [c for c in codes + post if c not in ("SOC_LIMIT_CUT", "SOC_THRESHOLD_CUT")] + ["M05"]
            continue

        all_codes = codes + post
        if key in event_instants or all_codes:
            res.snapshots.append({"t_h": t, "mode": mode_seg.value, "soc": soc,
                                  "soc_total": _e_stored(case, soc, f_now, pools) / bc.e_mwh,
                                  "active_events": [e.kind for e in active], "codes": all_codes,
                                  "gen_state": gen.state, "gen_units_avail": n_avail,
                                  "bess_p_max": b.bess_p_max, "non_critical_on": non_on,
                                  "template": tpl_now.id})
        seg = Segment(prof["pv_mw"], prof["wt_mw"], prof["load_imp_mw"], prof["load_non_mw"], t1 - t)
        row = {"t_h": t, "dt_h": t1 - t, "mode": mode_seg.value,
               "p_pv": seg.p_pv * b.re_factor, "p_wt": seg.p_wt * b.re_factor,
               "p_load_imp": seg.p_load_imp, "p_load_non": seg.p_load_non}
        row.update({k: getattr(a, k) for k in _ALLOC_OUT})
        soc = a.soc_end
        row["soc_total_end"] = _e_stored(case, soc, f_now, pools) / bc.e_mwh
        row["e_stored_mwh"] = _e_stored(case, soc, f_now, pools)
        row["gen_state"] = gen.state
        row["events"] = "|".join(e.kind for e in active)
        # boundaries L2 wrote for this segment (used by the feasible region B, feasibility.py)
        gen_phys = mode_seg == Mode.I or (mode_seg == Mode.G and gc.allow_in_G)
        row.update({"b_bess_p_max": b.bess_p_max, "b_bess_e_mwh": b.bess_e_mwh,
                    "b_grid_import_max": b.grid_import_max,
                    "b_grid_export_max": b.grid_export_max if case.grid.allow_export else 0.0,
                    "b_gen_cap_mw": b.gen_units_total * gc.p_unit_mw if gen_phys else 0.0,
                    "b_bs_lambda": b.bs_restore_frac if mode_seg == Mode.B else 1.0,
                    "b_re_available": b.re_available if mode_seg == Mode.B else True})
        row["flags"] = "|".join(a.flags)
        row["l2_codes"] = "|".join(all_codes)
        row["balance_err"] = a.balance_error(seg, b.re_factor)
        res.rows.append(row)
        t = t1

    res.transitions = fsm.history
    res.event_soc = _event_soc(case, profiles[:n_steps], events, res)
    return res


def _event_soc(case: Case, profiles: list[dict], events: list[Event], res: RunResult) -> list[dict]:
    """Required SOC per islanding window (§9.4) next to the SOC A actually had at the event start."""
    from .feasibility import event_soc_requirement
    out = []
    for r in event_soc_requirement(case, profiles, events):
        e0 = res.e_stored0_mwh
        for row in res.rows:
            if row["t_h"] + row["dt_h"] <= r["t_h"] + EPS:
                e0 = row["e_stored_mwh"]
        soc_start = e0 / case.bess.e_mwh
        out.append({**r, "soc_start": soc_start, "margin": soc_start - r["soc_req"]})
    return out


def _reserve(case: Case, bs: _BsState, mode: Mode, gen: _GenState, n_units: int) -> float:
    """Reserve threshold (discharge floor in G / I and the M11 threshold), used when black start is enabled:
    SOC_bs normally; blackstart.soc_min after a successful black start of this outage (v0.9) or, in I,
    while a gen unit is online (v0.13: the island cannot go dark while a unit holds it; if the units
    trip later, M11 at SOC_bs applies again and the black start may find too little energy)."""
    if bs.restored or (mode == Mode.I and gen.state == "ON" and n_units > 0):
        return case.bs_soc_min
    return case.bess.soc_bs


def _e_stored(case: Case, soc: float, f: float, pools: dict[int, float]) -> float:
    return soc * case.bess.e_mwh * (1 - f) + sum(pools.values())


def _policy(case: Case, tpl: Template) -> str:
    return tpl.gen_policy_I or case.gen.policy_I


def _start(gen: _GenState, gc, t: float, dyn: set[float]) -> None:
    if gc.t_start_h <= EPS:
        gen.state, gen.t_on = "ON", t
    else:
        gen.state, gen.t_ready = "STARTING", t + gc.t_start_h
        dyn.add(gen.t_ready)


def _is_planned_soft(ev: Event) -> bool:
    return ev.kind == "planned_islanding" and ev.grid_available_during


def _return_time(case: Case, ev: Event, mode: Mode, t_dead: float | None) -> float:
    """Earliest re-connection instant (§4 M04/M06)."""
    te = case.grid.t_enter_h
    if _is_planned_soft(ev):
        # grid healthy all along: planned re-close at t_end; after a collapse, enter service after T_enter
        if mode == Mode.I:
            return ev.t_end
        return min(ev.t_end, (t_dead if t_dead is not None else ev.t_h)) + te
    t_back = ev.t_end                      # D and B: grid back, then enter-service delay
    if mode == Mode.D and t_dead is not None:
        t_back = max(t_back, t_dead)
    return t_back + te


def _threshold_crossing(case, tpl, mode, gen, non_on, t_shed, events, plan_state, idx,
                        n_avail, soc0, soc1, t0, t1) -> float | None:
    """Earliest instant in (t0, t1) where SOC crosses an armed guard threshold (linear SOC)."""
    gc = case.gen
    th: list[tuple[float, int]] = []          # (threshold, -1 down / +1 up)
    if mode == Mode.I:
        if gen.state == "OFF" and n_avail > 0:
            th.append((gc.start_soc, -1))
        if gen.state == "ON" and t0 - gen.t_on >= gc.min_run_h - T_MIN:
            th.append((gc.soc_set if _policy(case, tpl) == "cycle_charging" else gc.stop_soc, +1))
        if not non_on and t_shed is not None and t0 - t_shed >= case.loads.t_off_min_h - T_MIN:
            th.append((case.loads.soc_restore, +1))
    if mode == Mode.G and any(plan_state.get(idx[id(e)]) == "pending" for e in events):
        th.append((case.bess.soc_isl, +1))
    best = None
    for v, d in th:
        if (d < 0 and soc0 > v + 1e-12 and soc1 <= v) or (d > 0 and soc0 < v - 1e-12 and soc1 >= v):
            tx = t0 + (v - soc0) / (soc1 - soc0) * (t1 - t0)
            if t0 + T_MIN < tx < t1 - T_MIN and (best is None or tx < best):
                best = tx
    return best


def _bounds(case: Case, mode: Mode, active: list[Event], non_on: bool, gen: _GenState, f: float) -> Bounds:
    imp, exp = case.grid.p_import_max_mw, case.grid.p_export_max_mw
    failed, k = 0, 1.0
    for ev in active:
        if ev.kind == "grid_derate":
            imp = ev.import_max_mw if ev.import_max_mw is not None else imp
            exp = ev.export_max_mw if ev.export_max_mw is not None else exp
        elif ev.kind == "gen_unit_failure":
            failed += ev.units
        elif ev.kind == "re_drop":
            k *= ev.k
    g = case.gen
    units = max(0, g.n_duty - failed) + min(failed, g.n_standby)   # standby only replaces failed duty units
    instant = g.t_start_h <= EPS
    if mode == Mode.I:
        usable = units if (gen.state == "ON" or instant) else 0
    elif mode == Mode.G:
        usable = units if instant else 0
    else:
        usable = 0
    # off-grid the BESS is the only grid-forming source (v0.15/v0.16): it keeps gf_headroom_mw out of the dispatch
    hr = case.bess.gf_headroom_mw if mode in (Mode.I, Mode.B) else 0.0
    b = Bounds(mode=mode, grid_import_max=imp if mode == Mode.G else 0.0,
               grid_export_max=exp if mode == Mode.G else 0.0,
               bess_p_max=max(0.0, case.bess.p_mw * (1 - f) - hr), bess_e_mwh=case.bess.e_mwh * (1 - f),
               gen_units_avail=usable, gen_on=(mode == Mode.I and gen.state == "ON"),
               re_factor=k, non_critical_on=non_on, gen_units_total=units)
    return b


def bs_lookahead(case: Case, profiles: list[dict], n_steps: int, t: float, soc: float,
                 b: Bounds) -> tuple[str | None, float]:
    """Look-ahead K16 (v0.7): pre-simulate a black-start attempt starting at t over T_bs with the
    same B allocation as the engine (stages, RE joining after T_enter, charging from RE surplus),
    using the profile itself as a perfect forecast and the device bounds in force at t.
    Returns (None, soc_end) if every stage is supplied, else (wait reason, soc at the shortfall):
    K16_LOOKAHEAD_POWER_SHORT  a stage needs more BESS power than available
    K16_LOOKAHEAD_ENERGY_SHORT the BESS would reach SOC_min before T_bs ends
    K16_LOOKAHEAD_END_SOC_LOW  B is supplied but ends with SOC <= blackstart.soc_min (the reserve
                               after a successful black start, v0.9): M11 would trip again at M08
    K16_LOOKAHEAD_HOLD_SHORT   (hold, default T_bs) after M08 the island cannot hold P_imp in full for hold_h
                               with the BESS above blackstart.soc_min, RE and the gen units that start at once."""
    bsc, dt = case.blackstart, case.horizon.step_h
    n = bsc.stages
    t_end = min(t + bsc.duration_h, n_steps * dt)
    cuts = {t_end, t + case.grid.t_enter_h} | {t + k * bsc.duration_h / n for k in range(1, n)}
    k0 = int((t + T_MIN) // dt) + 1
    cuts |= {i * dt for i in range(k0, n_steps + 1)}
    pts = [t] + sorted(c for c in cuts if t + T_MIN < c < t_end - T_MIN) + [t_end]
    for t0, t1 in zip(pts, pts[1:]):
        pr = profiles[min(int((t0 + T_MIN) // dt), n_steps - 1)]
        k = min(n - 1, max(0, int((t0 - t) / (bsc.duration_h / n) + 1e-6)))
        b.bs_restore_frac = (k + 0.5) / n
        b.re_available = t0 >= t + case.grid.t_enter_h - T_MIN
        seg = Segment(pr["pv_mw"], pr["wt_mw"], pr["load_imp_mw"], pr["load_non_mw"], t1 - t0)
        p_re = (pr["pv_mw"] + pr["wt_mw"]) * b.re_factor
        a = _allocate_blackstart(case, b, seg, soc, p_re, Allocation(soc_end=soc))
        if "BS_SUPPLY_INSUFFICIENT" in a.flags:
            need = b.bs_restore_frac * pr["load_imp_mw"] - (p_re if b.re_available else 0.0)
            return ("K16_LOOKAHEAD_POWER_SHORT" if need > b.bess_p_max + EPS else "K16_LOOKAHEAD_ENERGY_SHORT"), soc
        soc = a.soc_end
    rsv = case.bs_soc_min
    if soc <= rsv + 1e-9:
        return "K16_LOOKAHEAD_END_SOC_LOW", soc
    hold_end = min(t_end + case.bs_hold_h, n_steps * dt)
    g = case.gen
    gen_cap = b.gen_units_total * g.p_unit_mw if g.t_start_h <= EPS else 0.0
    pts = [t_end] + sorted({i * dt for i in range(int((t_end + T_MIN) // dt) + 1, n_steps + 1)
                            if t_end + T_MIN < i * dt < hold_end - T_MIN}) + [hold_end]
    e = b.bess_e_mwh
    for t0, t1 in zip(pts, pts[1:]):
        if t1 - t0 <= T_MIN:
            continue
        pr = profiles[min(int((t0 + T_MIN) // dt), n_steps - 1)]
        net = pr["load_imp_mw"] - (pr["pv_mw"] + pr["wt_mw"]) * b.re_factor - gen_cap
        h = t1 - t0
        if net > EPS:
            if net > b.bess_p_max + EPS or soc - net * h / (case.bess.eta_dis * e) < rsv - 1e-9:
                return "K16_LOOKAHEAD_HOLD_SHORT", soc
            soc -= net * h / (case.bess.eta_dis * e)
        elif net < -EPS:
            soc = min(case.bess.soc_max, soc + min(-net, b.bess_p_max) * h * case.bess.eta_ch / e)
    return None, soc
