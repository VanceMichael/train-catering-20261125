// 内存态 + 可选 JSON 落盘。所有写操作都追加事件（events），
// 实体表是事件投影，便于按顺序重放与核对。
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function freshState() {
  return {
    meta: { schema: 1, createdAt: new Date().toISOString() },
    seq: 0,
    events: [],
    runs: {},
    stops: {},
    segments: {},
    crews: {},
    actors: {},
    travelers: {},
    lots: {},
    supplies: {},
    deliveries: {},
    lotEvents: {},
    holds: {},
    orders: {},
    orderItems: {},
    substitutions: {},
    payments: {},
    refunds: {},
    receipts: {},
    handovers: {},
    idempotency: {}
  };
}

export function loadState(stateFile) {
  if (!stateFile) return freshState();
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return freshState();
  }
}

export function persist(state, stateFile) {
  if (!stateFile) return;
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile + '.tmp', JSON.stringify(state));
  renameSync(stateFile + '.tmp', stateFile);
}

export function nextSeq(state) {
  state.seq += 1;
  return state.seq;
}

// 追加一条领域事件。seq 是全局顺序依据；at 是真实发生瞬时（UTC）。
export function appendEvent(state, type, data, ctx) {
  const event = {
    seq: nextSeq(state),
    type,
    at: ctx.time.at,
    local: ctx.time.local,
    timezone: ctx.time.timezone,
    actorId: ctx.actor?.id ?? null,
    actorRole: ctx.actor?.role ?? null,
    crewId: ctx.actor?.crew ?? null,
    data
  };
  state.events.push(event);
  return event;
}

export function requireFields(body, fields) {
  const missing = fields.filter(f => body[f] === undefined || body[f] === null || body[f] === '');
  if (missing.length) {
    const err = new Error(`缺少字段：${missing.join('、')}`);
    err.status = 400; err.code = 'BAD_REQUEST';
    throw err;
  }
}

export function positiveInt(value, field) {
  if (!Number.isInteger(value) || value <= 0) {
    const err = new Error(`${field} 必须为正整数`);
    err.status = 400; err.code = 'BAD_REQUEST';
    throw err;
  }
  return value;
}
