// 车次、停站（含当地公布时间与跨境节点）、区段、乘务班组、旅客票段。
import { AppError } from '../lib/time.mjs';
import { appendEvent, positiveInt, requireFields } from '../lib/store.mjs';

export function defineRun(state, body, ctx) {
  requireFields(body, ['id', 'stopIds']);
  if (state.runs[body.id]) throw new AppError(409, 'RUN_EXISTS', `车次 ${body.id} 已存在`);
  if (!Array.isArray(body.stopIds) || body.stopIds.length < 2) {
    throw new AppError(400, 'BAD_REQUEST', 'stopIds 至少两个停站');
  }
  for (const stopId of body.stopIds) {
    if (!state.stops[stopId]) throw new AppError(404, 'STOP_NOT_FOUND', `停站 ${stopId} 未登记`);
  }
  const run = { id: body.id, stopIds: [...body.stopIds], borderAfter: body.borderAfter ?? null };
  state.runs[run.id] = run;
  appendEvent(state, 'run.defined', { run: run.id, stopIds: run.stopIds, borderAfter: run.borderAfter }, ctx);
  return run;
}

export function defineStop(state, body, ctx) {
  requireFields(body, ['id', 'timezone']);
  if (state.stops[body.id]) throw new AppError(409, 'STOP_EXISTS', `停站 ${body.id} 已存在`);
  const stop = {
    id: body.id,
    name: body.name ?? body.id,
    timezone: body.timezone,
    arrive: body.arrive ?? null,
    depart: body.depart ?? null,
    border: Boolean(body.border)
  };
  state.stops[stop.id] = stop;
  appendEvent(state, 'stop.defined', stop, ctx);
  return stop;
}

export function defineCrew(state, body, ctx) {
  requireFields(body, ['id']);
  if (state.crews[body.id]) throw new AppError(409, 'CREW_EXISTS', `班组 ${body.id} 已存在`);
  const crew = { id: body.id, name: body.name ?? body.id, segmentIds: body.segmentIds ?? [] };
  state.crews[crew.id] = crew;
  appendEvent(state, 'crew.defined', crew, ctx);
  return crew;
}

export function defineActor(state, body, ctx) {
  requireFields(body, ['id', 'role']);
  if (!['crew', 'inspector', 'supplier', 'dispatcher'].includes(body.role)) {
    throw new AppError(400, 'BAD_ROLE', `角色 ${body.role} 不在允许范围`);
  }
  if (body.role === 'crew' && !body.crewId) {
    throw new AppError(400, 'BAD_REQUEST', '乘务角色必须带 crewId');
  }
  if (body.crewId && !state.crews[body.crewId]) throw new AppError(404, 'CREW_NOT_FOUND', `班组 ${body.crewId} 未登记`);
  const actor = { id: body.id, name: body.name ?? body.id, role: body.role, crew: body.crewId ?? null };
  state.actors[actor.id] = actor;
  appendEvent(state, 'actor.defined', actor, ctx);
  return actor;
}

// 停站按顺序两两组成区段；区段 id 默认为 前站-后站。
export function buildSegments(runId, state) {
  const run = state.runs[runId];
  if (!run) throw new AppError(404, 'RUN_NOT_FOUND', `车次 ${runId} 未登记`);
  const result = [];
  for (let i = 0; i < run.stopIds.length - 1; i += 1) {
    const from = run.stopIds[i];
    const to = run.stopIds[i + 1];
    const id = `${from}-${to}`;
    if (!state.segments[id]) {
      state.segments[id] = {
        id, runId, ordinal: i, fromStop: from, toStop: to,
        crossesBorder: run.borderAfter === from
      };
    }
    result.push(state.segments[id]);
  }
  return result;
}

export function defineTraveler(state, body, ctx) {
  requireFields(body, ['id', 'seat', 'fromStop', 'toStop']);
  if (state.travelers[body.id]) throw new AppError(409, 'TRAVELER_EXISTS', `旅客 ${body.id} 已存在`);
  if (!state.stops[body.fromStop] || !state.stops[body.toStop]) {
    throw new AppError(404, 'STOP_NOT_FOUND', '票段端点停站未登记');
  }
  const traveler = {
    id: body.id,
    name: body.name ?? body.id,
    seat: body.seat,
    fromStop: body.fromStop,
    toStop: body.toStop,
    avoidAllergens: body.avoidAllergens ?? []
  };
  state.travelers[traveler.id] = traveler;
  appendEvent(state, 'traveler.defined', traveler, ctx);
  return traveler;
}

export function segmentOrdinal(state, segmentId) {
  const seg = state.segments[segmentId];
  if (!seg) throw new AppError(404, 'SEGMENT_NOT_FOUND', `区段 ${segmentId} 未登记`);
  return seg.ordinal;
}

export function segmentsBetween(state, fromStop, toStop) {
  const ids = Object.values(state.segments)
    .filter(s => s.ordinal >= stopOrdinal(state, fromStop) && s.ordinal < stopOrdinal(state, toStop))
    .sort((a, b) => a.ordinal - b.ordinal)
    .map(s => s.id);
  if (!ids.length) throw new AppError(400, 'BAD_SEGMENT', `${fromStop} 到 ${toStop} 没有有效区段`);
  return ids;
}

export function stopOrdinal(state, stopId) {
  for (const run of Object.values(state.runs)) {
    const idx = run.stopIds.indexOf(stopId);
    if (idx >= 0) return idx;
  }
  throw new AppError(404, 'STOP_NOT_FOUND', `停站 ${stopId} 不在任何车次上`);
}

export function assertQuantity(qty, field = 'quantity') {
  return positiveInt(qty, field);
}
