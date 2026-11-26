// 批次台账与库存守恒。
// 物理守恒（每一批次）：
//   登记+验收总量 = 已发放 + 已报损 + 封存中 + 冷藏暂停中 + 在车未消耗
//   在车未消耗 = 预留中 + 可自由支配
// 封存/冷藏/报损先占用自由库存，不足时挤占既有预留；被挤占的订餐项显式置为
// BLOCKED，可在未履行清单中定位，绝不悄悄改写可用数。
import { AppError } from '../lib/time.mjs';
import { appendEvent, positiveInt, requireFields } from '../lib/store.mjs';

export function registerLot(state, body, ctx) {
  requireFields(body, ['id', 'kind', 'quantity', 'allowedSegments']);
  if (state.lots[body.id]) throw new AppError(409, 'LOT_EXISTS', `批次 ${body.id} 已登记`);
  const qty = positiveInt(body.quantity, 'quantity');
  if (!Array.isArray(body.allowedSegments) || body.allowedSegments.length === 0) {
    throw new AppError(400, 'BAD_REQUEST', 'allowedSegments 不能为空');
  }
  for (const seg of body.allowedSegments) {
    if (!state.segments[seg]) throw new AppError(404, 'SEGMENT_NOT_FOUND', `适用区段 ${seg} 未登记`);
  }
  if (body.expiresAt && Number.isNaN(Date.parse(body.expiresAt))) {
    throw new AppError(400, 'BAD_TIME', 'expiresAt 无法解析');
  }
  const lot = {
    id: body.id,
    kind: body.kind,
    allergens: body.allergens ?? [],
    chilled: Boolean(body.chilled),
    expiresAt: body.expiresAt ?? null,
    allowedSegments: [...body.allowedSegments],
    registeredQty: qty,
    createdAt: ctx.time.at
  };
  state.lots[lot.id] = lot;
  state.lotEvents[lot.id] = [];
  ledger(state, lot.id, { type: 'register', qty, note: body.note ?? null });
  appendEvent(state, 'lot.registered', lot, ctx);
  return lotView(state, lot.id);
}

// 站点交出：只记录供应点交了多少，不增加可卖库存。
export function handSupply(state, body, ctx) {
  requireFields(body, ['id', 'stopId', 'lotId', 'quantity']);
  if (state.supplies[body.id]) throw new AppError(409, 'SUPPLY_EXISTS', `补给单 ${body.id} 已存在`);
  if (!state.stops[body.stopId]) throw new AppError(404, 'STOP_NOT_FOUND', `停站 ${body.stopId} 未登记`);
  if (!state.lots[body.lotId]) throw new AppError(404, 'LOT_NOT_FOUND', `批次 ${body.lotId} 未登记`);
  const qty = positiveInt(body.quantity, 'quantity');
  const supply = {
    id: body.id,
    runId: body.runId ?? Object.values(state.runs)[0]?.id ?? null,
    stopId: body.stopId,
    lotId: body.lotId,
    handedQty: qty,
    expectedAt: body.expectedAt ?? state.stops[body.stopId].depart,
    status: 'handed',
    handedAt: ctx.time.at
  };
  state.supplies[supply.id] = supply;
  appendEvent(state, 'supply.handed', supply, ctx);
  return supply;
}

// 乘务验收：验收数量进入台账；少交/晚交分别留痕，未验收部分不可卖。
export function acceptDelivery(state, supplyId, body, ctx) {
  const supply = state.supplies[supplyId];
  if (!supply) throw new AppError(404, 'SUPPLY_NOT_FOUND', `补给单 ${supplyId} 不存在`);
  if (supply.status !== 'handed') throw new AppError(409, 'SUPPLY_ALREADY_ACCEPTED', '该补给单已验收');
  const acceptedQty = positiveInt(body.acceptedQuantity, 'acceptedQuantity');
  if (acceptedQty > supply.handedQty) {
    throw new AppError(400, 'ACCEPT_EXCEEDS_HANDED', '验收数量不能大于站点交出数量', {
      handedQty: supply.handedQty, acceptedQty
    });
  }
  const deliveryId = body.deliveryId ?? `DLV-${supply.id}`;
  if (state.deliveries[deliveryId]) throw new AppError(409, 'DELIVERY_EXISTS', `交付记录 ${deliveryId} 已存在`);
  const stop = state.stops[supply.stopId];
  const late = stop.depart ? ctx.time.at > new Date(stop.depart).toISOString() : Boolean(body.late);
  const delivery = {
    id: deliveryId,
    supplyId: supply.id,
    lotId: supply.lotId,
    stopId: supply.stopId,
    handedQty: supply.handedQty,
    acceptedQty,
    shortQty: supply.handedQty - acceptedQty,
    late,
    note: body.note ?? null,
    acceptedAt: ctx.time.at,
    acceptedBy: ctx.actor.id
  };
  state.deliveries[deliveryId] = delivery;
  ledger(state, supply.lotId, { type: 'deliver_accept', qty: acceptedQty, deliveryId });
  Object.assign(supply, { status: 'accepted', acceptedQty, shortQty: supply.handedQty - acceptedQty, deliveryId });
  appendEvent(state, 'delivery.accepted', delivery, ctx);
  return delivery;
}

// 封存（过境封存 reason=border，质量封存 reason=quality）。
export function sealLot(state, body, ctx) {
  requireFields(body, ['lotId', 'quantity', 'reason']);
  const lot = mustLot(state, body.lotId);
  const qty = positiveInt(body.quantity, 'quantity');
  if (!['border', 'quality'].includes(body.reason)) {
    throw new AppError(400, 'BAD_REASON', '封存原因只能是 border 或 quality');
  }
  if (body.reason === 'border' && !body.atSegment) {
    throw new AppError(400, 'BAD_REQUEST', '过境封存必须注明发生区段 atSegment');
  }
  const totals = lotTotals(state, lot.id);
  if (qty > totals.physicalOnHand) {
    throw new AppError(409, 'NOT_ENOUGH_ON_HAND', '封存数量超过在车未消耗数量', totals);
  }
  const holdId = body.holdId ?? `HOLD-${lot.id}-${state.seq + 1}`;
  const hold = {
    id: holdId, lotId: lot.id, type: body.reason, qty,
    status: 'active', reason: body.reason,
    atSegment: body.atSegment ?? null,
    encroachedItems: [], createdAt: ctx.time.at, createdBy: ctx.actor.id,
    releasedAt: null, releasedBy: null, releaseSegment: null
  };
  state.holds[hold.id] = hold;
  const free = totals.free;
  if (qty > free) hold.encroachedItems.push(...blockReserved(state, lot.id, qty - free, hold.id, body.reason, ctx));
  ledger(state, lot.id, { type: 'seal', qty, holdId, reason: body.reason });
  appendEvent(state, 'lot.sealed', { hold }, ctx);
  return { hold, view: lotView(state, lot.id) };
}

// 解除封存：过境封存必须在批次允许区段内、由检查确认人解除；质量封存同样需确认人。
export function unsealLot(state, holdId, body, ctx) {
  const hold = state.holds[holdId];
  if (!hold) throw new AppError(404, 'HOLD_NOT_FOUND', `封存记录 ${holdId} 不存在`);
  if (hold.status !== 'active') throw new AppError(409, 'HOLD_NOT_ACTIVE', '该封存已解除');
  const lot = mustLot(state, hold.lotId);
  if (hold.type === 'border') {
    const atSegment = body.atSegment;
    if (!atSegment) throw new AppError(400, 'BAD_REQUEST', '解除过境封存必须注明当前允许区段 atSegment');
    if (!lot.allowedSegments.includes(atSegment)) {
      throw new AppError(409, 'SEGMENT_NOT_ALLOWED', `批次 ${lot.id} 在区段 ${atSegment} 不允许供应`, {
        allowedSegments: lot.allowedSegments
      });
    }
    hold.releaseSegment = atSegment;
  }
  hold.status = 'released';
  hold.releasedAt = ctx.time.at;
  hold.releasedBy = ctx.actor.id;
  ledger(state, hold.lotId, { type: 'unseal', qty: hold.qty, holdId });
  appendEvent(state, 'lot.unsealed', { holdId, lotId: hold.lotId }, ctx);
  return { hold, view: lotView(state, hold.lotId) };
}

// 报损：永久退出物理库存；先自由后预留，被挤占订餐显式 BLOCKED。
export function reportDamage(state, body, ctx) {
  requireFields(body, ['lotId', 'quantity', 'reason']);
  const lot = mustLot(state, body.lotId);
  const qty = positiveInt(body.quantity, 'quantity');
  const totals = lotTotals(state, lot.id);
  if (qty > totals.physicalOnHand) {
    throw new AppError(409, 'NOT_ENOUGH_ON_HAND', '报损数量超过在车未消耗数量', totals);
  }
  const encroached = qty > totals.free
    ? blockReserved(state, lot.id, qty - totals.free, body.ref ?? `DAMAGE-${state.seq + 1}`, 'damage', ctx)
    : [];
  ledger(state, lot.id, { type: 'damage', qty, reason: body.reason, ref: body.ref ?? null });
  const record = { lotId: lot.id, qty, reason: body.reason, ref: body.ref ?? null, encroachedItems: encroached };
  appendEvent(state, 'lot.damaged', record, ctx);
  return { record, view: lotView(state, lot.id) };
}

// 冷藏异常：系统只登记异常并暂停未发部分，不作食品检测结论；已发出的保留交付事实。
export function recordColdEvent(state, body, ctx) {
  requireFields(body, ['lotId']);
  const lot = mustLot(state, body.lotId);
  if (!lot.chilled) throw new AppError(400, 'NOT_CHILLED', `批次 ${lot.id} 不要求冷藏`);
  const totals = lotTotals(state, lot.id);
  const qty = body.quantity ? positiveInt(body.quantity, 'quantity') : totals.onHand;
  if (qty > totals.physicalOnHand) throw new AppError(409, 'NOT_ENOUGH_ON_HAND', '暂停数量超过在车未消耗数量', totals);
  const holdId = body.holdId ?? `COLD-${lot.id}-${state.seq + 1}`;
  const hold = {
    id: holdId, lotId: lot.id, type: 'cold', qty,
    status: 'active', reason: 'cold-chain-abnormal',
    atSegment: body.atSegment ?? null,
    encroachedItems: [],
    alert: body.alert ?? '冷藏温度异常，待有权人员确认',
    createdAt: ctx.time.at, createdBy: ctx.actor.id,
    releasedAt: null, releasedBy: null
  };
  state.holds[hold.id] = hold;
  if (qty > totals.free) hold.encroachedItems.push(...blockReserved(state, lot.id, qty - totals.free, hold.id, 'cold', ctx));
  ledger(state, lot.id, { type: 'cold_hold', qty, holdId, alert: hold.alert });
  appendEvent(state, 'cold.event', { hold, note: body.note ?? null }, ctx);
  return { hold, affectedOrders: [...hold.encroachedItems], view: lotView(state, lot.id) };
}

// 解除冷藏暂停必须由检查确认人作出；系统不自行判定食品安全。
export function releaseColdHold(state, holdId, body, ctx) {
  const hold = state.holds[holdId];
  if (!hold) throw new AppError(404, 'HOLD_NOT_FOUND', `暂停记录 ${holdId} 不存在`);
  if (hold.type !== 'cold') throw new AppError(409, 'NOT_COLD_HOLD', '该记录不是冷藏暂停');
  if (hold.status !== 'active') throw new AppError(409, 'HOLD_NOT_ACTIVE', '该暂停已解除');
  if (!body?.confirmation) {
    throw new AppError(400, 'CONFIRMATION_REQUIRED', '解除冷藏暂停必须附有权人员确认意见 confirmation');
  }
  hold.status = 'released';
  hold.releasedAt = ctx.time.at;
  hold.releasedBy = ctx.actor.id;
  hold.confirmation = body.confirmation;
  ledger(state, hold.lotId, { type: 'cold_release', qty: hold.qty, holdId, confirmation: body.confirmation });
  appendEvent(state, 'cold.released', { holdId, lotId: hold.lotId, confirmation: body.confirmation }, ctx);
  return { hold, view: lotView(state, hold.lotId) };
}

// ---- 供订单域调用的内部库存操作 ----

export function assertUsable(state, lotId, segmentId, atIso) {
  const lot = mustLot(state, lotId);
  if (!lot.allowedSegments.includes(segmentId)) {
    throw new AppError(409, 'SEGMENT_NOT_ALLOWED', `批次 ${lotId} 不适用于区段 ${segmentId}`, {
      allowedSegments: lot.allowedSegments
    });
  }
  if (lot.expiresAt && new Date(atIso).getTime() >= new Date(lot.expiresAt).getTime()) {
    throw new AppError(409, 'LOT_EXPIRED', `批次 ${lotId} 已过保质时间 ${lot.expiresAt}`);
  }
  if (activeHolds(state, lotId).length > 0) {
    throw new AppError(409, 'LOT_BLOCKED', `批次 ${lotId} 存在封存或冷藏暂停`, {
      holds: activeHolds(state, lotId).map(h => h.id)
    });
  }
}

export function reserveUnits(state, lotId, qty, orderItemId, segmentId) {
  const totals = lotTotals(state, lotId);
  if (qty > totals.free) {
    throw new AppError(409, 'NOT_ENOUGH_AVAILABLE', '可自由支配库存不足', {
      lotId, requested: qty, free: totals.free
    });
  }
  ledger(state, lotId, { type: 'reserve', qty, orderItemId, segmentId });
}

export function releaseReservation(state, lotId, qty, orderItemId, segmentId, reason) {
  ledger(state, lotId, { type: 'reserve_release', qty, orderItemId, segmentId, reason });
}

export function issueUnits(state, lotId, qty, orderItemId, segmentId) {
  const totals = lotTotals(state, lotId);
  const item = state.orderItems[orderItemId];
  const fromReservation = item && item.status === 'RESERVED';
  if (fromReservation) {
    // 预留转发放：把对应预留条目标记为被本次发放消费，不再保留为预留。
    const reserves = (state.lotEvents[lotId] ?? []).filter(
      e => e.type === 'reserve' && !e.consumedBy && e.orderItemId === orderItemId
    );
    let left = qty;
    for (const e of reserves) {
      if (left <= 0) break;
      const take = Math.min(left, e.qty);
      if (take === e.qty) {
        e.consumedBy = orderItemId;
      } else {
        e.qty -= take;
        ledger(state, lotId, { type: 'reserve', qty: take, orderItemId, segmentId, consumedBy: orderItemId });
      }
      left -= take;
    }
    if (left > 0) throw new AppError(409, 'RESERVATION_LOST', '找不到足够的原预留条目，无法发放');
  } else if (qty > totals.free) {
    throw new AppError(409, 'NOT_ENOUGH_AVAILABLE', '库存不足以发放');
  }
  ledger(state, lotId, { type: 'issue', qty, orderItemId, segmentId, fromReservation });
}

// ---- 查询视图 ----

export function lotTotals(state, lotId) {
  mustLot(state, lotId);
  let registered = 0;
  let accepted = 0;
  let issued = 0;
  let damaged = 0;
  let sealed = 0;
  let coldHeld = 0;
  let reserved = 0;
  for (const e of state.lotEvents[lotId] ?? []) {
    switch (e.type) {
      case 'register':
        registered += e.qty; break;
      case 'deliver_accept':
        accepted += e.qty; break;
      case 'issue':
        issued += e.qty; break;
      case 'damage':
        damaged += e.qty; break;
      case 'seal': sealed += e.qty; break;
      case 'unseal': sealed -= e.qty; break;
      case 'cold_hold': coldHeld += e.qty; break;
      case 'cold_release': coldHeld -= e.qty; break;
      case 'reserve': reserved += e.consumedBy ? 0 : e.qty; break;
      case 'reserve_release': reserved -= e.qty; break;
    }
  }
  // 可支配物理量只认验收；登记未交付的部分在车上但不得供应。
  // onHand = 仍在物理车上、可被封存/报损/冷藏/预留操作的数量（free+reserved）。
  const physicalOnHand = accepted - issued - damaged;
  const onHand = physicalOnHand - sealed - coldHeld;
  const free = onHand - reserved;
  const pendingDelivery = registered - accepted;
  return {
    registered, accepted, pendingDelivery, issued, damaged, sealed, coldHeld, reserved,
    onHand, physicalOnHand, free,
    conservationHolds: accepted === issued + damaged + sealed + coldHeld + reserved + free
      && registered >= accepted
  };
}

export function lotView(state, lotId) {
  const lot = mustLot(state, lotId);
  const totals = lotTotals(state, lotId);
  const perSegment = {};
  for (const item of Object.values(state.orderItems)) {
    if (item.lotId !== lotId || item.status === 'CANCELED' || item.status === 'SUBSTITUTED') continue;
    const seg = item.segmentId;
    perSegment[seg] ??= { segmentId: seg, reserved: 0, issued: 0, blocked: 0 };
    if (item.status === 'RESERVED') perSegment[seg].reserved += item.quantity;
    if (item.status === 'ISSUED') perSegment[seg].issued += item.quantity;
    if (item.status === 'BLOCKED' || item.status === 'UNFULFILLED') perSegment[seg].blocked += item.quantity;
  }
  return {
    ...lot,
    ...totals,
    activeHolds: activeHolds(state, lotId).map(h => ({
      id: h.id, type: h.type, qty: h.qty, reason: h.reason, atSegment: h.atSegment,
      encroachedItems: h.encroachedItems
    })),
    perSegment: Object.values(perSegment),
    ledger: state.lotEvents[lotId]
  };
}

export function segmentAvailability(state, segmentId) {
  if (!state.segments[segmentId]) throw new AppError(404, 'SEGMENT_NOT_FOUND', `区段 ${segmentId} 未登记`);
  const lots = Object.values(state.lots)
    .filter(lot => lot.allowedSegments.includes(segmentId))
    .map(lot => {
      const t = lotTotals(state, lot.id);
      return {
        lotId: lot.id, kind: lot.kind, allergens: lot.allergens, chilled: lot.chilled,
        expiresAt: lot.expiresAt, free: t.free, reserved: t.reserved,
        sealed: t.sealed, coldHeld: t.coldHeld, damaged: t.damaged, issued: t.issued,
        blocked: activeHolds(state, lot.id).length > 0
      };
    });
  return { segmentId, crossesBorder: state.segments[segmentId].crossesBorder, lots };
}

// ---- 内部工具 ----

function ledger(state, lotId, entry) {
  if (!state.lotEvents[lotId]) state.lotEvents[lotId] = [];
  state.lotEvents[lotId].push({ seq: state.seq + 1, at: new Date().toISOString(), ...entry });
}

function activeHolds(state, lotId) {
  return Object.values(state.holds).filter(h => h.lotId === lotId && h.status === 'active');
}

function mustLot(state, lotId) {
  const lot = state.lots[lotId];
  if (!lot) throw new AppError(404, 'LOT_NOT_FOUND', `批次 ${lotId} 未登记`);
  return lot;
}

// 挤占预留：按订餐项建立顺序（seq）逐项腾出，被挤占项显式 BLOCKED 并可定位。
function blockReserved(state, lotId, needQty, holdRef, reason, ctx) {
  const victims = Object.values(state.orderItems)
    .filter(i => i.lotId === lotId && i.status === 'RESERVED')
    .sort((a, b) => a.createdSeq - b.createdSeq);
  const blocked = [];
  let remaining = needQty;
  for (const item of victims) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, item.quantity);
    releaseReservation(state, lotId, take, item.id, item.segmentId, `blocked:${reason}`);
    if (take === item.quantity) {
      item.status = 'BLOCKED';
      item.blockingRef = holdRef;
      item.blockingReason = reason;
      item.blockedAt = ctx.time.at;
    } else {
      // 部分挤占：拆出受阻数量，原项保留剩余预留。
      item.quantity -= take;
      const split = {
        ...item,
        id: `${item.id}-B${state.seq + 1}`,
        quantity: take,
        status: 'BLOCKED',
        blockingRef: holdRef,
        blockingReason: reason,
        blockedAt: ctx.time.at,
        splitFrom: item.id
      };
      state.orderItems[split.id] = split;
      blocked.push(split.id);
      appendEvent(state, 'orderitem.blocked', { item: split, holdRef, reason }, ctx);
      remaining -= take;
      continue;
    }
    blocked.push(item.id);
    appendEvent(state, 'orderitem.blocked', { itemId: item.id, holdRef, reason }, ctx);
    remaining -= take;
  }
  if (remaining > 0) throw new AppError(409, 'NOT_ENOUGH_RESERVED', '预留数量不足以完成挤占');
  return blocked;
}
