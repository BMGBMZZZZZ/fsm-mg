'use strict';

function summarizeLoadRestoration(transitions, startMin = 0, endMin = Infinity) {
  const pending = new Map(), groups = new Map();
  function counters(id) {
    if (!groups.has(id)) groups.set(id, { restoreCount: 0, reshedCount: 0, firstReshed: null });
    return groups.get(id);
  }
  for (const event of transitions) {
    if (event.timeMin >= endMin || event.status !== 'committed') continue;
    if (event.before?.mode !== 'D' && event.after?.mode === 'D') pending.clear();
    if (event.rule === 'X01') pending.delete(event.action?.id);
    if (event.rule === 'L02') {
      for (const id of event.ids ?? []) {
        pending.set(id, event);
        if (event.timeMin >= startMin) counters(id).restoreCount++;
      }
    }
    if (event.rule !== 'L01') continue;
    for (const id of event.ids ?? []) {
      const restore = pending.get(id);
      pending.delete(id);
      if (!restore || event.timeMin < startMin) continue;
      const group = counters(id);
      group.reshedCount++;
      group.firstReshed ??= {
        restoreTimeMin: restore.timeMin,
        reshedTimeMin: event.timeMin,
        elapsedMin: event.timeMin - restore.timeMin,
        cause: event.action?.cause ?? null,
        restoreEventId: restore.eventId,
        reshedEventId: event.eventId
      };
    }
  }
  return Object.fromEntries(groups);
}

module.exports = { summarizeLoadRestoration };
