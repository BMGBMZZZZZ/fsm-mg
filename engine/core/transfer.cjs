'use strict';

// §3.5: predicates apply to the single post-event island after loss of all external supply.
// minMW/maxMW are reachable short-time outputs at this event, including current Q and SOC.
const unknown = (reason, detail) => ({ feasible: null, status: 'unresolved', reason, detail });
const tri = value => value === true || value === false || value == null;
const numeric = (value, min = -Infinity) => Number.isFinite(value) && value >= min;
const epsilonMW = 1e-9;
const renewableKinds = ['pv','wind','hydro'];

function compareProfile(evidence, inventory, profile, before) {
  const at = profile.timeMin;
  const timed = ['timeMin','validFromMin','validUntilMin','source'].some(key => evidence[key] !== undefined);
  if (timed && (!numeric(evidence.timeMin,0) || evidence.timeMin !== at ||
      typeof evidence.source !== 'string' || !evidence.source.trim() ||
      (evidence.validFromMin !== undefined && (!numeric(evidence.validFromMin,0) || evidence.validFromMin > at)) ||
      (evidence.validUntilMin !== undefined && (!numeric(evidence.validUntilMin,0) || evidence.validUntilMin < at)))) {
    return unknown('TRANSFER_EVIDENCE_STALE',{timeMin:at,evidenceTimeMin:evidence.timeMin ?? null,
      source:evidence.source ?? null,validFromMin:evidence.validFromMin ?? null,validUntilMin:evidence.validUntilMin ?? null});
  }
  const mismatch = (field, curveMW, transferEvidenceMW, sourceId) => unknown('TRANSFER_PROFILE_MISMATCH',
    {field,curveMW,transferEvidenceMW,...(sourceId === undefined ? {} : {sourceId}),timeMin:at,
      profileSource:profile.source ?? null,evidenceSource:evidence.source ?? null});
  const different = (a,b) => numeric(a) && numeric(b) && Math.abs(a-b) > 1e-8;
  const above = (a,b) => numeric(a) && numeric(b) && a > b + 1e-8;
  for (const [id,mw] of Object.entries(evidence.demandMW ?? {})) if (different(mw,profile.demandMW?.[id]))
    return mismatch('demandMW',profile.demandMW[id],mw,id);
  for (const field of ['acAuxMW','lossMW']) if (different(evidence[field],profile[field]))
    return mismatch(field,profile[field],evidence[field]);

  const sourceById = new Map(inventory.sources.map(s => [s.id,s]));
  const pv = inventory.sources.filter(s => s.kind === 'pv' && s.online && !inventory.outages[s.id]?.length);
  const measured=evidence.postAvailableMW;
  if (measured !== undefined && (!timed || !measured || typeof measured !== 'object' || Array.isArray(measured) ||
      Object.entries(measured).some(([id,mw])=>!renewableKinds.includes(sourceById.get(id)?.kind) || !numeric(mw,0)))) {
    return unknown('TRANSFER_POST_AVAILABILITY_INVALID',{expected:'带时标和来源的分源瞬时可用功率'});
  }
  const ranges = evidence.sources ?? [];
  if (!Array.isArray(ranges)) return null;
  for (const r of ranges) {
    if (!r) continue;
    const source = sourceById.get(r.id);
    const active = source?.online && !inventory.outages[r.id]?.length;
    if (active && renewableKinds.includes(source.kind)) {
      const measuredMW=measured?.[r.id];
      const available=measuredMW ?? profile.renewableAvailableMW?.[r.id];
      if (above(r.maxMW,available)) return mismatch(measuredMW === undefined ? 'renewableAvailableMW' :
        'postAvailableMW',available,r.maxMW,r.id);
    }
    const planned = profile.unitRanges?.[r.id];
    if (planned && (above(r.maxMW,planned.maxMW) || above(planned.minMW,r.minMW)))
      return mismatch('unitRanges',planned.maxMW,r.maxMW,r.id);
    const store = profile.storageLimits?.[r.id];
    if (store && (above(r.maxMW,store.dischargeMaxMW) || above(-r.minMW,store.chargeMaxMW)))
      return mismatch('storageLimits',store.dischargeMaxMW,r.maxMW,r.id);
    // Pre-event setpoints describe the preceding interval. A post-event resource change
    // can force the same source out of its former setpoint.
    if (before && timed) {
      const priorMW = before.renewableMW?.[r.id] ?? before.unitMW?.[r.id] ??
        before.storage?.find(s => s.id === r.id)?.acMW ??
        (source?.kind === 'pv' && before.actual.sources.filter(s => s.kind === 'pv' && s.online).length === 1 ?
          before.pvMW : undefined);
      if (different(r.preMW,priorMW)) return mismatch('preMW',priorMW,r.preMW,r.id);
    }
  }
  if (numeric(profile.pvAvailableMW,0) && pv.some(s=>measured?.[s.id] === undefined)) {
    const sum = pv.filter(s=>measured?.[s.id] === undefined).reduce((v,s) => v + (ranges.find(r => r?.id === s.id)?.maxMW ?? 0),0);
    if (above(sum,profile.pvAvailableMW)) return mismatch('pvAvailableMW',profile.pvAvailableMW,sum);
  }
  return null;
}

function rowMap(rows) {
  if (!Array.isArray(rows)) return null;
  const map = new Map();
  for (const row of rows) {
    if (typeof row?.id !== 'string' || !row.id.trim() || map.has(row.id)) return null;
    map.set(row.id, row);
  }
  return map;
}

function assessTransfer(evidence, inventory, profile = null, before = null) {
  if (!evidence || !inventory) return unknown('TRANSFER_INPUT_MISSING');
  const sources = rowMap(inventory.sources), units = rowMap(inventory.units), loads = rowMap(inventory.loads);
  const ranges = rowMap(evidence.sources), shed = rowMap(evidence.shed ?? []);
  if (!sources || !units || !loads || !ranges || !shed || !inventory.outages) return unknown('TRANSFER_INVENTORY_INVALID');
  const masked = id => Boolean(inventory.outages[id]?.length);
  const live = new Set();
  for (const [id, src] of sources) {
    if (units.has(id) || !['ess',...renewableKinds].includes(src.kind) || typeof src.online !== 'boolean') {
      return unknown('TRANSFER_SOURCE_INVALID', id);
    }
    if (src.online && !masked(id)) live.add(id);
  }
  for (const [id, unit] of units) {
    if (['ONLINE','UNLOADING'].includes(unit.phase) && unit.online !== false && !masked(id)) live.add(id);
  }
  for (const id of ranges.keys()) {
    if (!sources.has(id) && !units.has(id)) return unknown('TRANSFER_SOURCE_UNKNOWN', id);
  }
  // A retained external connection has a different boundary. It cannot produce an isolated M01.
  if (evidence.retainedPccMW !== undefined && evidence.retainedPccMW !== 0) {
    return unknown('EXTERNAL_PATH_RETAINED');
  }
  if (!numeric(evidence.acAuxMW, 0) || !numeric(evidence.lossMW, 0)) {
    return unknown('TRANSFER_DEMAND_INCOMPLETE');
  }
  const profileIssue = profile && compareProfile(evidence,inventory,profile,before);
  if (profileIssue) {
    const missing = ['localReference','qCurrent','response','bridge','steady'].filter(key => evidence.checks?.[key] == null);
    if (missing.length && !['demandMW','acAuxMW','lossMW'].includes(profileIssue.detail?.field) &&
        profileIssue.reason !== 'TRANSFER_EVIDENCE_STALE') return unknown('TRANSFER_CHECKS_INCOMPLETE',missing);
    return profileIssue;
  }
  let demandMW = evidence.acAuxMW + evidence.lossMW, frozenMW = 0, upMW = 0, downMW = 0;
  let shedMW = 0, possibleShedMW = 0, curtailMW = 0, possibleCurtailMW = 0;
  let deniedShedMW = 0, deniedCurtailMW = 0;
  for (const id of shed.keys()) if (!loads.has(id)) return unknown('TRANSFER_LOAD_UNKNOWN', id);
  for (const [id, load] of loads) {
    if (typeof load.served !== 'boolean') return unknown('TRANSFER_SERVICE_UNKNOWN', id);
    if (!load.served || masked(id)) continue;
    const mw = evidence.demandMW?.[id];
    if (!numeric(mw, 0)) return unknown('TRANSFER_LOAD_MW_MISSING', id);
    demandMW += mw;
    const option = shed.get(id);
    if (!option) {
      // An omitted candidate has no approved headroom. Unless the list is explicitly
      // exhaustive it may still prevent proof of physical impossibility.
      if (![0,'never'].includes(load.stage) && evidence.controlsComplete !== true) possibleShedMW += mw;
      continue;
    }
    if (!numeric(option.mw, 0) || option.mw > mw || !tri(option.approved) ||
        (option.mw > 0 && [0,'never'].includes(load.stage))) return unknown('TRANSFER_SHED_INVALID', id);
    possibleShedMW += option.mw;
    if (option.approved === true) shedMW += option.mw;
    if (option.approved === false) deniedShedMW += option.mw;
  }
  for (const id of live) {
    const r = ranges.get(id);
    if (!r || ![r.preMW,r.minMW,r.maxMW].every(x => numeric(x))) return unknown('TRANSFER_RANGE_MISSING', id);
    const resourceChange = renewableKinds.includes(sources.get(id)?.kind) && (
      numeric(evidence.postAvailableMW?.[id],0) || numeric(profile?.renewableAvailableMW?.[id],0) ||
      (sources.get(id)?.kind === 'pv' && numeric(profile?.pvAvailableMW,0)));
    if (r.minMW > r.maxMW || (!resourceChange && (r.preMW < r.minMW || r.preMW > r.maxMW)))
      return unknown('FROZEN_SETPOINT_OUTSIDE_FAST_RANGE', id);
    const postMW = Math.min(r.maxMW,Math.max(r.minMW,r.preMW));
    if (sources.get(id)?.kind !== 'ess' && r.minMW < 0) return unknown('NEGATIVE_GENERATOR_RANGE', id);
    frozenMW += postMW;
    upMW += r.maxMW - postMW;
    const lower = postMW - r.minMW;
    downMW += lower;
    if (r.curtailMW === undefined) {
      if (renewableKinds.includes(sources.get(id)?.kind) && evidence.controlsComplete !== true) possibleCurtailMW += r.minMW;
      continue;
    }
    if (!renewableKinds.includes(sources.get(id)?.kind) || !numeric(r.curtailMW, 0) || r.curtailMW > postMW ||
        !tri(r.curtailApproved)) return unknown('TRANSFER_CURTAIL_INVALID', id);
    const extra = Math.max(0, r.curtailMW - lower);
    possibleCurtailMW += extra;
    if (r.curtailApproved === true) curtailMW += extra;
    if (r.curtailApproved === false) deniedCurtailMW += extra;
  }
  const residualMW = demandMW - frozenMW;
  const up = residualMW >= 0, needed = Math.abs(residualMW);
  const headroom = up ? upMW : downMW;
  const available = headroom + (up ? shedMW : curtailMW);
  const potential = headroom + (up ? possibleShedMW : possibleCurtailMW);
  const facts = { demandMW, frozenMW, residualMW, upMW, downMW, shedMW, curtailMW,
    possibleShedMW, possibleCurtailMW, liveIds: [...live].sort() };
  const give = (feasible, status, reason, detail) => ({ feasible, status, reason, detail, ...facts });
  const checks = evidence.checks ?? {};
  const physical = ['localReference','qCurrent','response','bridge','steady'];
  for (const key of [...physical,'pathApproved','takeover','noImmediateSupply']) {
    if (!tri(checks[key])) return give(null,'unresolved','INVALID_TRANSFER_CHECK',key);
  }
  const impossible = needed > potential + epsilonMW;
  const noReference = ![...live].some(id => units.has(id) || sources.get(id)?.kind === 'ess');
  const active = checks.takeover === true;
  if (checks.noImmediateSupply === true || impossible || noReference) {
    if (active) return give(null,'unresolved','CONFLICTING_TRANSFER_FACTS');
    return give(false,'no_physical_solution',impossible ? (up ? 'FAST_DEFICIT' : 'FAST_SURPLUS') :
      noReference ? 'NO_SURVIVING_REFERENCE' : 'NO_IMMEDIATE_SUPPLY');
  }
  if (needed > available + epsilonMW) {
    if (needed > available + (up ? deniedShedMW : deniedCurtailMW) + epsilonMW) {
      return give(null,'unresolved',up ? 'FAST_SHED_EVIDENCE_MISSING' : 'FAST_CURTAIL_EVIDENCE_MISSING');
    }
    return give(null,'permission_required',up ? 'FAST_SHED_NOT_APPROVED' : 'FAST_CURTAIL_NOT_APPROVED');
  }
  // These checks can refer to one candidate, including a reserve deficit. A failed or
  // absent candidate check alone does not prove that all immediate supply has been lost.
  const gaps = physical.filter(key => checks[key] !== true);
  if (gaps.length) return give(null,'unresolved','TRANSFER_CHECKS_INCOMPLETE',gaps);
  if (!active) {
    if (checks.pathApproved === false) return give(null,'permission_required','TRANSFER_PATH_NOT_APPROVED');
    return give(null,'unresolved','TAKEOVER_NOT_CONFIRMED');
  }
  if (checks.pathApproved !== true) {
    return give(true,checks.pathApproved === false ? 'supplied_with_violation' : 'supplied_permission_unknown',
      checks.pathApproved === false ? 'TRANSFER_PATH_NOT_APPROVED' : 'TRANSFER_PERMISSION_UNKNOWN');
  }
  return give(true,'feasible','TRANSFER_CONFIRMED');
}

module.exports = { assessTransfer };
