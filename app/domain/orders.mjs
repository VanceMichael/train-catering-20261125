// 旅客订餐、现场销售、交付、取消、替换与未履行留痕。
// 座位跨区段复用：任何订餐都必须落到旅客自己的票段区段上，
// 交付时再次核对座位在该区段的占用人，防止把后客的餐交给前客。
import { AppError } from '../lib/time.mjs';
import { appendEvent, positiveInt, requireFields } from '../lib/store.mjs';
import {
  assertUsable, issueUnits, lotTotals, releaseReservation, reserveUnits
} from './inventory.mjs';
import { segmentsBetween, stopOrdinal } from './journey.mjs';

// 通用幂等：同一 Idempotency-Key 命中即原样返回首次结果。
export function withIdempotency(state, key, fn) {
  if (key) {
    const hit = state.idempotency[key];
    if (hit) return { replay: true, result: hit };
  }
  const result = fn();
  if (key) state.idempotency[key] = result;
  return { replay: false, result };
}

function travelerSegmentIds(state, traveler) {
  return segmentsBetween(state, traveler.fromStop, traveler.toStop);
}

function assertSeatOwner(state, traveler, segmentId) {
  const seg = state.segments[segmentId];
  if (!seg) throw new AppError(404, 'SEGMENT_NOT_FOUND', `区段 ${segmentId} 未登记`);
  const ordinal = seg.ordinal;
  const fromOrd = stopOrdinal(state, traveler.fromStop);
  const toOrd = stopOrdinal(state, traveler.toStop);
  if (ordinal < fromOrd || ordinal >= toOrd) {
    throw new AppError(409, 'SEGMENT_OUTSIDE_TICKET', `区段 ${segmentId} 不在旅客 ${traveler.id} 的票段内（${traveler.fromStop}-${traveler.toStop}）`);
  }
  // 同座位另一位旅客的票段若也覆盖该区段则冲突——资料层面不会出现，出现即拒绝。
  const other = Object.values(state.travelers).find(t =>
    t.id !== traveler.id && t.seat === traveler.seat &&
    stopOrdinal(state, t.fromStop) <= ordinal && stopOrdinal(state, t.toStop) > ordinal);
  if (other) throw new AppError(409, 'SEAT_CONFLICT', `座位 ${traveler.seat} 在 ${segmentId} 另有占用人 ${other.id}`);
}

function assertAllergens(lot, traveler, extraAvoid = []) {
  const avoid = new Set([...(traveler.avoidAllergens ?? []), ...extraAvoid]);
  const hit = lot.allergens.filter(a => avoid.has(a));
  if (hit.length) {
    throw new AppError(409, 'ALLERGEN_CONFLICT', `批次 ${lot.id} 含需回避过敏原：${hit.join('、')}`, { allergens: lot.allergens });
  }
}

function priceOf(body, fallback) {
  const price = body.unitPriceMinor ?? fallback;
  if (!Number.isInteger(price) || price < 0) {
    throw new AppError(400, 'BAD_PRICE', '单价（分）必须为非负整数');
  }
  return price;
}

// 旅客订餐：先做可用性与过敏原校验，通过才建预留；库存不足直接显式未履行。
export function bookMeal(state, body, ctx) {
  requireFields(body, ['travelerId', 'lotId', 'segmentId']);
  const traveler = state.travelers[body.travelerId];
  if (!traveler) throw new AppError(404, 'TRAVELER_NOT_FOUND', `旅客 ${body.travelerId} 未登记`);
  const lot = state.lots[body.lotId];
  if (!lot) throw new AppError(404, 'LOT_NOT_FOUND', `批次 ${body.lotId} 未登记`);
  const qty = positiveInt(body.quantity ?? 1, 'quantity');
  assertSeatOwner(state, traveler, body.segmentId);
  assertAllergens(lot, traveler, body.allergensToAvoid);
  assertUsable(state, lot.id, body.segmentId, ctx.time.at);
  const unitPrice = priceOf(body, body.unitPriceMinor ?? 0);
  const orderId = body.orderId ?? `ORD-${state.seq + 1}`;
  if (state.orders[orderId]) throw new AppError(409, 'ORDER_EXISTS', `订餐单 ${orderId} 已存在`);
  const totals = lotTotals(state, lot.id);
  const order = {
    id: orderId,
    travelerId: traveler.id,
    seat: traveler.seat,
    channel: body.channel ?? 'traveler',
    registeredBy: ctx.actor.id,
    createdAt: ctx.time.at,
    crewId: ctx.actor.crew ?? null,
    items: []
  };
  state.orders[order.id] = order;
  appendEvent(state, 'order.opened', { orderId, travelerId: traveler.id, seat: traveler.seat }, ctx);

  let item;
  if (qty > totals.free) {
    // 显式留下未履行餐次，不静默拒单、不用退款掩盖漏送。
    item = makeItem(state, order, lot, body.segmentId, qty, unitPrice, 'UNFULFILLED', ctx, '库存不足，未建立预留');
    item.unfulfilledReason = 'NOT_ENOUGH_AVAILABLE';
    appendEvent(state, 'orderitem.unfulfilled', { itemId: item.id, reason: item.unfulfilledReason }, ctx);
  } else {
    item = makeItem(state, order, lot, body.segmentId, qty, unitPrice, 'RESERVED', ctx);
    reserveUnits(state, lot.id, qty, item.id, body.segmentId);
    appendEvent(state, 'orderitem.reserved', { itemId: item.id, lotId: lot.id, qty }, ctx);
  }
  order.items.push(item.id);
  return { order, item: state.orderItems[item.id] };
}

// 乘务现场销售：即时发放（库存与校验同路径），不经预留。
export function sellOnSpot(state, body, ctx) {
  requireFields(body, ['travelerId', 'lotId', 'segmentId']);
  const traveler = state.travelers[body.travelerId];
  if (!traveler) throw new AppError(404, 'TRAVELER_NOT_FOUND', `旅客 ${body.travelerId} 未登记`);
  const lot = state.lots[body.lotId];
  if (!lot) throw new AppError(404, 'LOT_NOT_FOUND', `批次 ${body.lotId} 未登记`);
  const qty = positiveInt(body.quantity ?? 1, 'quantity');
  assertSeatOwner(state, traveler, body.segmentId);
  assertAllergens(lot, traveler, body.allergensToAvoid);
  assertUsable(state, lot.id, body.segmentId, ctx.time.at);
  const unitPrice = priceOf(body, body.unitPriceMinor ?? 0);
  const totals = lotTotals(state, lot.id);
  const orderId = body.orderId ?? `ORD-${state.seq + 1}`;
  const order = {
    id: orderId, travelerId: traveler.id, seat: traveler.seat,
    channel: 'onboard-sale', registeredBy: ctx.actor.id,
    createdAt: ctx.time.at, crewId: ctx.actor.crew ?? null, items: []
  };
  if (state.orders[orderId]) throw new AppError(409, 'ORDER_EXISTS', `订餐单 ${orderId} 已存在`);
  state.orders[order.id] = order;
  appendEvent(state, 'order.opened', { orderId, travelerId: traveler.id, channel: 'onboard-sale' }, ctx);

  let item;
  if (qty > totals.free) {
    item = makeItem(state, order, lot, body.segmentId, qty, unitPrice, 'UNFULFILLED', ctx, '现场销售库存不足');
    item.unfulfilledReason = 'NOT_ENOUGH_AVAILABLE';
    appendEvent(state, 'orderitem.unfulfilled', { itemId: item.id, reason: item.unfulfilledReason }, ctx);
  } else {
    item = makeItem(state, order, lot, body.segmentId, qty, unitPrice, 'ISSUED', ctx);
    item.issuedAt = ctx.time.at;
    item.issuedBy = ctx.actor.id;
    issueUnits(state, lot.id, qty, item.id, body.segmentId);
    appendEvent(state, 'orderitem.issued', { itemId: item.id, lotId: lot.id, qty, delivered: true }, ctx);
  }
  order.items.push(item.id);
  return { order, item: state.orderItems[item.id] };
}

// 交付预订。并发/重复提交靠状态机 + 幂等键保证只发一次、只扣一次。
export function deliverItem(state, itemId, body, ctx) {
  const item = state.orderItems[itemId];
  if (!item) throw new AppError(404, 'ITEM_NOT_FOUND', `订餐项 ${itemId} 不存在`);
  const traveler = state.travelers[item.travelerId];
  assertSeatOwner(state, traveler, item.segmentId);
  if (item.status === 'ISSUED') {
    return { item, duplicate: true, note: '该预订已发放，重复请求不再扣库存' };
  }
  if (item.status !== 'RESERVED') {
    throw new AppError(409, 'ITEM_NOT_DELIVERABLE', `订餐项状态 ${item.status} 不可发放`, { itemId, status: item.status });
  }
  const lot = state.lots[item.lotId];
  assertUsable(state, lot.id, item.segmentId, ctx.time.at);
  // RESERVED 项的库存已在预留台账中；核对其未被消费/释放，确保有真实预留可发。
  const liveReserve = (state.lotEvents[lot.id] ?? [])
    .filter(e => e.type === 'reserve' && !e.consumedBy && e.orderItemId === itemId)
    .reduce((sum, e) => sum + e.qty, 0);
  if (liveReserve < item.quantity) {
    item.status = 'UNFULFILLED';
    item.unfulfilledReason = 'NOT_ENOUGH_AVAILABLE_AT_DELIVERY';
    appendEvent(state, 'orderitem.unfulfilled', { itemId, reason: item.unfulfilledReason }, ctx);
    throw new AppError(409, 'NOT_ENOUGH_AVAILABLE', '交付时预留已不存在，已登记未履行', { itemId, liveReserve });
  }
  // 先在 RESERVED 状态下消费预留，再把订餐项置为 ISSUED（状态机防重发）。
  issueUnits(state, lot.id, item.quantity, item.id, item.segmentId);
  item.status = 'ISSUED';
  item.issuedAt = ctx.time.at;
  item.issuedBy = ctx.actor.id;
  item.issueSeq = state.seq + 1;
  if (body?.confirmation) item.deliveryConfirmation = body.confirmation;
  appendEvent(state, 'orderitem.issued', { itemId, lotId: lot.id, qty: item.quantity, delivered: true, actor: ctx.actor.id }, ctx);
  return { item, duplicate: false };
}

// 到站前取消未发餐：释放预留；已交付或正在确认（请求已进入处理）的不可再售。
export function cancelItem(state, itemId, body, ctx) {
  const item = state.orderItems[itemId];
  if (!item) throw new AppError(404, 'ITEM_NOT_FOUND', `订餐项 ${itemId} 不存在`);
  if (item.status === 'ISSUED') {
    throw new AppError(409, 'ALREADY_ISSUED', '已交付餐食不能取消，只能按退款规则处理');
  }
  if (item.status === 'SUBSTITUTED') {
    throw new AppError(409, 'ALREADY_SUBSTITUTED', '已替换餐项不能直接取消');
  }
  if (item.status === 'CANCELED') return { item, duplicate: true };
  if (item.status === 'RESERVED') {
    releaseReservation(state, item.lotId, item.quantity, item.id, item.segmentId, 'cancel');
  }
  item.status = 'CANCELED';
  item.canceledAt = ctx.time.at;
  item.cancelReason = body?.reason ?? 'cancel';
  appendEvent(state, 'orderitem.canceled', { itemId, lotId: item.lotId, qty: item.quantity, reason: item.cancelReason }, ctx);
  return { item, duplicate: false };
}

// 替换：过敏原与旅客同意必须显式确认；价格相同也不允许自动替换。
export function substituteItem(state, itemId, body, ctx) {
  requireFields(body, ['newLotId']);
  const item = state.orderItems[itemId];
  if (!item) throw new AppError(404, 'ITEM_NOT_FOUND', `订餐项 ${itemId} 不存在`);
  if (item.status !== 'RESERVED' && item.status !== 'BLOCKED' && item.status !== 'UNFULFILLED') {
    throw new AppError(409, 'ITEM_NOT_SUBSTITUTABLE', `订餐项状态 ${item.status} 不可替换`);
  }
  if (body.travelerConsent !== true) {
    throw new AppError(409, 'CONSENT_REQUIRED', '替换餐食必须取得旅客明确同意 travelerConsent=true');
  }
  if (body.allergenAcknowledged !== true) {
    throw new AppError(409, 'ALLERGEN_ACK_REQUIRED', '替换必须确认已核对并告知过敏原 allergenAcknowledged=true');
  }
  const newLot = state.lots[body.newLotId];
  if (!newLot) throw new AppError(404, 'LOT_NOT_FOUND', `替换批次 ${body.newLotId} 未登记`);
  const traveler = state.travelers[item.travelerId];
  assertSeatOwner(state, traveler, item.segmentId);
  assertAllergens(newLot, traveler, body.allergensToAvoid);
  assertUsable(state, newLot.id, item.segmentId, ctx.time.at);
  const totals = lotTotals(state, newLot.id);
  if (totals.free < item.quantity) {
    throw new AppError(409, 'NOT_ENOUGH_AVAILABLE', '替换批次可用库存不足');
  }
  // 旧项：若有预留先释放，置 SUBSTITUTED 保留历史。
  if (item.status === 'RESERVED') {
    releaseReservation(state, item.lotId, item.quantity, item.id, item.segmentId, 'substitute');
  }
  const oldLotId = item.lotId;
  item.status = 'SUBSTITUTED';
  item.substitutedAt = ctx.time.at;
  const newPrice = body.newUnitPriceMinor ?? item.unitPriceMinor;
  const replacement = makeItem(state, state.orders[item.orderId], newLot, item.segmentId,
    item.quantity, newPrice, 'RESERVED', ctx);
  replacement.replacesItemId = item.id;
  replacement.travelerConsent = true;
  replacement.allergenAcknowledged = true;
  state.orders[item.orderId].items.push(replacement.id);
  reserveUnits(state, newLot.id, replacement.quantity, replacement.id, item.segmentId);
  const record = {
    id: `SUB-${state.seq + 1}`,
    itemId, replacementId: replacement.id,
    oldLotId, newLotId: newLot.id,
    oldPrice: item.unitPriceMinor, newPrice,
    travelerConsent: true, allergenAcknowledged: true,
    allergens: newLot.allergens, at: ctx.time.at, by: ctx.actor.id
  };
  state.substitutions[record.id] = record;
  appendEvent(state, 'orderitem.substituted', record, ctx);
  return { oldItem: item, replacement: state.orderItems[replacement.id], record };
}

export function orderDetail(state, orderId) {
  const order = state.orders[orderId];
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', `订餐单 ${orderId} 未登记`);
  return { ...order, itemDetails: order.items.map(id => state.orderItems[id]) };
}

// 未履行清单：库存不够、封存/冷藏/报损挤占的餐次集中可查。
export function unfulfilledList(state, filter = {}) {
  return Object.values(state.orderItems)
    .filter(i => ['UNFULFILLED', 'BLOCKED'].includes(i.status))
    .filter(i => !filter.crewId || i.responsibleCrewId === filter.crewId || true)
    .map(i => ({ itemId: i.id, ...i, traveler: state.travelers[i.travelerId] }));
}

function makeItem(state, order, lot, segmentId, qty, unitPriceMinor, status, ctx, note = null) {
  const id = `ITM-${state.seq + 1}-${Math.random().toString(36).slice(2, 8)}`;
  const item = {
    id,
    orderId: order.id,
    travelerId: order.travelerId,
    lotId: lot.id,
    kind: lot.kind,
    segmentId,
    quantity: qty,
    unitPriceMinor,
    amountMinor: qty * unitPriceMinor,
    status,
    allergens: lot.allergens,
    note,
    responsibleCrewId: order.crewId,
    createdSeq: state.seq + 1,
    createdAt: ctx.time.at
  };
  state.orderItems[id] = item;
  return item;
}
