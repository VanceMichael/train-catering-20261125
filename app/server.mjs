// HTTP 服务：纯 Node 内置模块。鉴权采用请求头
//   X-Actor-Id: actors 中登记的人员 id
//   X-Actor-Role: crew | inspector | supplier | dispatcher
// 乘务另需 X-Crew-Id。系统只做最小角色校验，不替代真实认证。
import { createServer } from 'node:http';
import { AppError, parseEventTime } from './lib/time.mjs';
import { freshState, loadState, persist } from './lib/store.mjs';
import * as journey from './domain/journey.mjs';
import * as inventory from './domain/inventory.mjs';
import * as orders from './domain/orders.mjs';
import * as payments from './domain/payments.mjs';
import * as handover from './domain/handover.mjs';

const ROLES = ['crew', 'inspector', 'supplier', 'dispatcher'];

export function createApp(stateFile) {
  const state = loadState(stateFile);

  const save = () => persist(state, stateFile);
  const send = (res, status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  };

  const buildCtx = (req, body) => {
    const actorId = req.headers['x-actor-id'];
    const role = req.headers['x-actor-role'];
    const crewId = req.headers['x-crew-id'] ?? null;
    const actor = actorId
      ? (state.actors[actorId] ?? { id: actorId, role: role || 'crew', crew: crewId })
      : null;
    if (actorId && role && !ROLES.includes(role)) {
      throw new AppError(400, 'BAD_ROLE', `X-Actor-Role 只能是 ${ROLES.join('/')}`);
    }
    if (actor && role && actor.role && actor.role !== role && state.actors[actorId]) {
      throw new AppError(403, 'ROLE_MISMATCH', `人员 ${actorId} 登记角色为 ${actor.role}`);
    }
    return { actor: actor ?? { id: 'anonymous', role: role ?? 'dispatcher', crew: crewId }, time: parseEventTime(body?.at) };
  };

  const requireRole = (ctx, allowed) => {
    if (!allowed.includes(ctx.actor.role)) {
      throw new AppError(403, 'FORBIDDEN', `该操作需要角色：${allowed.join('/')}，当前 ${ctx.actor.role}`);
    }
  };

  // 单进程内同步提交，请求处理器之间没有 await 让出点，状态机 + 幂等键即可
  // 防止两名乘务同时发同一份预订时双扣。
  const handler = async (req, res) => {
    let body = {};
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') {
        return send(res, 200, { status: 'ok', service: 'train-catering', seq: state.seq });
      }
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (Buffer.byteLength(raw) > 2 * 1024 * 1024) throw new AppError(413, 'BODY_TOO_LARGE', '请求体过大');
      }
      body = raw ? JSON.parse(raw) : {};
      const ctx = buildCtx(req, body);
      const idempotencyKey = req.headers['idempotency-key'];
      const route = matchRoute(req.method, url.pathname);
      if (!route) throw new AppError(404, 'NO_ROUTE', `没有对应接口：${req.method} ${url.pathname}`);
      if (route.roles) requireRole(ctx, route.roles);

      const run = () => route.handle({ state, body, query: url.searchParams, ctx, save }, route.params);
      const out = idempotencyKey && req.method !== 'GET'
        ? orders.withIdempotency(state, idempotencyKey, run)
        : { replay: false, result: run() };
      save();
      return send(res, out.replay ? 200 : (route.status ?? 200), out.replay ? { replay: true, ...out.result } : out.result);
    } catch (error) {
      if (error instanceof SyntaxError) return send(res, 400, { error: 'JSON 格式不符', code: 'BAD_JSON' });
      const status = error.status ?? 500;
      const payload = { error: error.message || '服务内部错误', code: error.code || 'INTERNAL' };
      if (error.details) payload.details = error.details;
      return send(res, status, payload);
    }
  };

  return createServer(handler);
}

// ---- 路由表 ----
const routes = [
  ['POST', /^\/api\/stops$/, (d) => journey.defineStop(d.state, d.body, d.ctx), ['dispatcher']],
  ['POST', /^\/api\/runs$/, (d) => withSegments(d, journey.defineRun(d.state, d.body, d.ctx)), ['dispatcher']],
  ['POST', /^\/api\/crews$/, (d) => journey.defineCrew(d.state, d.body, d.ctx), ['dispatcher']],
  ['POST', /^\/api\/actors$/, (d) => journey.defineActor(d.state, d.body, d.ctx), ['dispatcher']],
  ['POST', /^\/api\/travelers$/, (d) => journey.defineTraveler(d.state, d.body, d.ctx), ['dispatcher', 'crew']],

  ['POST', /^\/api\/lots$/, (d) => inventory.registerLot(d.state, d.body, d.ctx), ['supplier', 'inspector', 'dispatcher']],
  ['POST', /^\/api\/supplies$/, (d) => inventory.handSupply(d.state, d.body, d.ctx), ['supplier']],
  ['POST', /^\/api\/supplies\/([^/]+)\/accept$/,
    (d, p) => inventory.acceptDelivery(d.state, p[0], d.body, d.ctx), ['crew']],
  ['POST', /^\/api\/seals$/, (d) => inventory.sealLot(d.state, d.body, d.ctx), ['inspector']],
  ['POST', /^\/api\/seals\/([^/]+)\/release$/,
    (d, p) => inventory.unsealLot(d.state, p[0], d.body, d.ctx), ['inspector']],
  ['POST', /^\/api\/damages$/, (d) => inventory.reportDamage(d.state, d.body, d.ctx), ['inspector', 'crew']],
  ['POST', /^\/api\/cold-events$/, (d) => inventory.recordColdEvent(d.state, d.body, d.ctx), ['crew', 'inspector']],
  ['POST', /^\/api\/cold-events\/([^/]+)\/release$/,
    (d, p) => inventory.releaseColdHold(d.state, p[0], d.body, d.ctx), ['inspector']],

  ['POST', /^\/api\/orders$/, (d) => orders.bookMeal(d.state, d.body, d.ctx), ['crew', 'dispatcher']],
  ['POST', /^\/api\/onboard-sales$/, (d) => orders.sellOnSpot(d.state, d.body, d.ctx), ['crew']],
  ['POST', /^\/api\/order-items\/([^/]+)\/deliver$/,
    (d, p) => orders.deliverItem(d.state, p[0], d.body, d.ctx), ['crew'], 200],
  ['POST', /^\/api\/order-items\/([^/]+)\/cancel$/,
    (d, p) => orders.cancelItem(d.state, p[0], d.body, d.ctx), ['crew']],
  ['POST', /^\/api\/order-items\/([^/]+)\/substitute$/,
    (d, p) => orders.substituteItem(d.state, p[0], d.body, d.ctx), ['crew']],
  ['GET', /^\/api\/orders\/([^/]+)$/, (d, p) => orders.orderDetail(d.state, p[0]), null],
  ['GET', /^\/api\/unfulfilled$/, (d) => ({ items: orders.unfulfilledList(d.state) }), null],

  ['POST', /^\/api\/payments$/, (d) => payments.registerPayment(d.state, d.body, d.ctx), ['crew']],
  ['POST', /^\/api\/payments\/([^/]+)\/status$/,
    (d, p) => payments.updateElectronicStatus(d.state, p[0], d.body, d.ctx), ['crew']],
  ['POST', /^\/api\/receipts\/match$/, (d) => payments.matchReceipt(d.state, d.body, d.ctx), ['crew']],
  ['POST', /^\/api\/refunds$/, (d) => payments.refund(d.state, d.body, d.ctx), ['crew', 'dispatcher']],
  ['GET', /^\/api\/suspense$/, (d) => ({ receipts: payments.suspenseList(d.state) }), null],
  ['GET', /^\/api\/travelers\/([^/]+)\/account$/,
    (d, p) => payments.travelerAccount(d.state, p[0]), null],

  ['POST', /^\/api\/handovers$/, (d) => handover.handover(d.state, d.body, d.ctx), ['crew', 'dispatcher']],
  ['GET', /^\/api\/handovers$/, (d) => ({ handovers: Object.values(d.state.handovers) }), null],
  ['GET', /^\/api\/handovers\/([^/]+)$/, (d, p) => handover.handoverDetail(d.state, p[0]), null],
  ['GET', /^\/api\/responsibilities$/, (d) => ({ board: handover.responsibilityBoard(d.state) }), null],

  ['GET', /^\/api\/lots\/([^/]+)$/, (d, p) => inventory.lotView(d.state, p[0]), null],
  ['GET', /^\/api\/lots$/, (d) => ({ lots: Object.values(d.state.lots).map(l => inventory.lotView(d.state, l.id)) }), null],
  ['GET', /^\/api\/segments\/([^/]+)\/availability$/,
    (d, p) => inventory.segmentAvailability(d.state, p[0]), null],
  ['GET', /^\/api\/conservation$/, (d) => ({ lots: handover.conservationReport(d.state) }), null],
  ['GET', /^\/api\/events$/, (d) => ({ events: d.state.events }), null],
  ['GET', /^\/api\/state$/, (d) => d.state, ['dispatcher', 'crew', 'inspector']]
];

function withSegments(d, run) {
  journey.buildSegments(run.id, d.state);
  return run;
}

function matchRoute(method, pathname) {
  for (const [m, pattern, handle, roles, status] of routes) {
    if (m !== method) continue;
    const match = pattern.exec(pathname);
    if (match) return { handle, roles, status, params: match.slice(1) };
  }
  return null;
}
