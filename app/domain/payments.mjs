// 餐费结算。三轨分开：cash（现金）、electronic（电子，含 pending/confirmed/declined）、
// suspense（未查明）。离线终端凭据只是待核对输入；回执必须与原餐次匹配，
// 未查明的付款进 suspense，不触发第二次扣款。
import { AppError } from '../lib/time.mjs';
import { appendEvent, requireFields } from '../lib/store.mjs';

const METHODS = ['cash', 'electronic'];
const E_STATES = ['pending', 'confirmed', 'declined'];

// 登记一笔支付（可来自车上受理，也可来自离线终端上传）。
export function registerPayment(state, body, ctx) {
  requireFields(body, ['id', 'itemId', 'method', 'amountMinor']);
  if (state.payments[body.id]) throw new AppError(409, 'PAYMENT_EXISTS', `支付 ${body.id} 已登记`);
  const item = state.orderItems[body.itemId];
  if (!item) throw new AppError(404, 'ITEM_NOT_FOUND', `订餐项 ${body.itemId} 不存在`);
  if (!METHODS.includes(body.method)) throw new AppError(400, 'BAD_METHOD', `支付方式只能是 ${METHODS.join('/')}`);
  if (!Number.isInteger(body.amountMinor) || body.amountMinor <= 0) {
    throw new AppError(400, 'BAD_AMOUNT', 'amountMinor 必须为正整数（分）');
  }
  const payment = {
    id: body.id,
    orderId: item.orderId,
    itemId: item.id,
    travelerId: item.travelerId,
    segmentId: item.segmentId,
    method: body.method,
    amountMinor: body.amountMinor,
    currency: body.currency ?? 'CNY',
    status: body.method === 'cash' ? 'confirmed' : (body.status ?? 'pending'),
    offline: Boolean(body.offline),
    terminalRef: body.terminalRef ?? null,
    terminalBatch: body.terminalBatch ?? null,
    receiptRef: body.receiptRef ?? null,
    note: body.note ?? null,
    createdAt: ctx.time.at,
    createdBy: ctx.actor.id,
    settledAt: body.method === 'cash' ? ctx.time.at : null,
    history: [{ status: body.method === 'cash' ? 'confirmed' : (body.status ?? 'pending'), at: ctx.time.at, by: ctx.actor.id }]
  };
  if (payment.method === 'electronic' && !E_STATES.includes(payment.status)) {
    throw new AppError(400, 'BAD_STATUS', `电子支付状态只能是 ${E_STATES.join('/')}`);
  }
  state.payments[payment.id] = payment;
  item.paymentIds ??= [];
  item.paymentIds.push(payment.id);
  appendEvent(state, 'payment.registered', payment, ctx);
  return payment;
}

// 终端重新联网后的回执：必须能匹配到原餐次（itemId 或原离线 terminalRef）。
export function matchReceipt(state, body, ctx) {
  requireFields(body, ['receiptRef', 'status']);
  if (!['confirmed', 'declined', 'returned'].includes(body.status)) {
    throw new AppError(400, 'BAD_STATUS', '回执状态只能是 confirmed/declined/returned');
  }
  const fingerprint = {
    terminalRef: body.terminalRef ?? null,
    terminalBatch: body.terminalBatch ?? null,
    paymentId: body.paymentId ?? null,
    itemId: body.itemId ?? null,
    amountMinor: body.amountMinor ?? null,
    status: body.status
  };
  const receipt = {
    id: body.receiptRef,
    ...fingerprint,
    raw: body.raw ?? null,
    receivedAt: ctx.time.at,
    requestFingerprint: fingerprint
  };
  if (state.receipts[receipt.id]) {
    const prev = state.receipts[receipt.id];
    const same = JSON.stringify(prev.requestFingerprint) === JSON.stringify(fingerprint);
    if (!same) throw new AppError(409, 'RECEIPT_CONFLICT', '同一回执编号对应不同资料，需人工核查，不重扣', {
      previous: prev.requestFingerprint, incoming: fingerprint
    });
    return { receipt: prev, replay: true };
  }
  state.receipts[receipt.id] = receipt;

  // 路径一：直接带 paymentId。
  let payment = receipt.paymentId ? state.payments[receipt.paymentId] : null;
  // 路径二：按离线 terminalRef 找原餐次支付。
  if (!payment && receipt.terminalRef) {
    payment = Object.values(state.payments).find(p => p.terminalRef === receipt.terminalRef) ?? null;
  }
  // 路径三：按订餐项 + 金额匹配唯一电子待定支付。
  if (!payment && receipt.itemId) {
    const candidates = Object.values(state.payments).filter(
      p => p.itemId === receipt.itemId && p.method === 'electronic' && p.status === 'pending'
        && (receipt.amountMinor == null || p.amountMinor === receipt.amountMinor)
    );
    if (candidates.length === 1) payment = candidates[0];
    if (candidates.length > 1) {
      appendEvent(state, 'receipt.suspense', { receipt, reason: 'AMBIGUOUS_PAYMENT' }, ctx);
      return { receipt, matched: false, suspense: true, reason: 'AMBIGUOUS_PAYMENT' };
    }
  }

  if (!payment) {
    // 未查明：挂账，绝不重扣。
    appendEvent(state, 'receipt.suspense', { receipt, reason: 'NO_MATCH' }, ctx);
    return { receipt, matched: false, suspense: true, reason: 'NO_MATCH' };
  }
  receipt.paymentId = payment.id;
  receipt.itemId = payment.itemId;
  applyTerminalStatus(state, payment, receipt.status, receipt, ctx);
  appendEvent(state, 'receipt.matched', { receiptRef: receipt.id, paymentId: payment.id, status: receipt.status }, ctx);
  return { receipt, matched: true, payment: state.payments[payment.id] };
}

// 直接更新电子支付状态（车上终端状态同步）。
export function updateElectronicStatus(state, paymentId, body, ctx) {
  const payment = state.payments[paymentId];
  if (!payment) throw new AppError(404, 'PAYMENT_NOT_FOUND', `支付 ${paymentId} 不存在`);
  if (payment.method !== 'electronic') throw new AppError(409, 'NOT_ELECTRONIC', '现金支付不走电子状态更新');
  requireFields(body, ['status']);
  if (!E_STATES.includes(body.status)) throw new AppError(400, 'BAD_STATUS', `状态只能是 ${E_STATES.join('/')}`);
  applyTerminalStatus(state, payment, body.status, { note: body.note ?? null }, ctx);
  return payment;
}

function applyTerminalStatus(state, payment, status, source, ctx) {
  if (payment.status === status) {
    payment.history.push({ status, at: ctx.time.at, by: ctx.actor.id, replay: true });
    return;
  }
  // 已确认/已拒付的终态互斥，冲突终态拒绝而不是覆盖。
  if (payment.status === 'confirmed' && status === 'declined') {
    throw new AppError(409, 'TERMINAL_STATE_CONFLICT', '已确认支付不能直接改拒付，需走更正/退款流程', { paymentId: payment.id });
  }
  if (payment.status === 'declined' && status === 'confirmed') {
    throw new AppError(409, 'TERMINAL_STATE_CONFLICT', '已拒付支付不能直接改确认，需重新受理并人工核对', { paymentId: payment.id });
  }
  payment.status = status;
  payment.settledAt = status === 'pending' ? null : ctx.time.at;
  payment.history.push({ status, at: ctx.time.at, by: ctx.actor.id, source });
  appendEvent(state, 'payment.status', { paymentId: payment.id, status }, ctx);
}

// 退款：仅限确实未履行（非 ISSUED）且实际支付（confirmed）的部分；按确认金额，部分退。
export function refund(state, body, ctx) {
  requireFields(body, ['paymentId', 'amountMinor', 'reason']);
  const payment = state.payments[body.paymentId];
  if (!payment) throw new AppError(404, 'PAYMENT_NOT_FOUND', `支付 ${body.paymentId} 不存在`);
  if (!Number.isInteger(body.amountMinor) || body.amountMinor <= 0) {
    throw new AppError(400, 'BAD_AMOUNT', '退款金额必须为正整数（分）');
  }
  const item = state.orderItems[payment.itemId];
  if (item.status === 'ISSUED' && !body.force) {
    throw new AppError(409, 'PERFORMED_NO_REFUND', '已实际交付的餐食不自动退款；确需退差须凭更正流程 force=true', { itemId: item.id });
  }
  payment.refundedMinor ??= 0;
  const refundable = payment.status === 'confirmed' ? payment.amountMinor - payment.refundedMinor : 0;
  if (refundable <= 0) {
    throw new AppError(409, 'NOTHING_REFUNDABLE', '没有已确认且未退的金额', {
      amountMinor: payment.amountMinor, refundedMinor: payment.refundedMinor, status: payment.status
    });
  }
  if (body.amountMinor > refundable) {
    throw new AppError(409, 'REFUND_EXCEEDS', '退款超过可退金额', { refundable });
  }
  payment.refundedMinor += body.amountMinor;
  state.refunds ??= {};
  const record = {
    id: body.id ?? `RFD-${state.seq + 1}`,
    paymentId: payment.id,
    itemId: payment.itemId,
    travelerId: payment.travelerId,
    amountMinor: body.amountMinor,
    reason: body.reason,
    method: payment.method,
    at: ctx.time.at,
    by: ctx.actor.id
  };
  if (state.refunds[record.id]) throw new AppError(409, 'REFUND_EXISTS', `退款记录 ${record.id} 已存在`);
  state.refunds[record.id] = record;
  if (!payment.refundIds) payment.refundIds = [];
  payment.refundIds.push(record.id);
  appendEvent(state, 'payment.refunded', record, ctx);
  return record;
}

export function suspenseList(state) {
  return state.events
    .filter(e => e.type === 'receipt.suspense')
    .map(e => e.data)
    .filter(e => !state.receipts[e.receipt.id]?.paymentId);
}

// 旅客按区段的餐次与钱款视图。
export function travelerAccount(state, travelerId) {
  const traveler = state.travelers[travelerId];
  if (!traveler) throw new AppError(404, 'TRAVELER_NOT_FOUND', `旅客 ${travelerId} 未登记`);
  const items = Object.values(state.orderItems).filter(i => i.travelerId === travelerId);
  const bySegment = {};
  for (const item of items) {
    const seg = bySegment[item.segmentId] ??= {
      segmentId: item.segmentId,
      meals: [],
      billedMinor: 0,
      cashConfirmedMinor: 0,
      electronicPendingMinor: 0,
      electronicConfirmedMinor: 0,
      declinedMinor: 0,
      refundedMinor: 0,
      outstandingMinor: 0
    };
    seg.meals.push({
      itemId: item.id, lotId: item.lotId, kind: item.kind, quantity: item.quantity,
      status: item.status, amountMinor: item.amountMinor, unitPriceMinor: item.unitPriceMinor
    });
    seg.billedMinor += item.status === 'CANCELED' || item.status === 'SUBSTITUTED' ? 0 : item.amountMinor;
  }
  for (const payment of Object.values(state.payments).filter(p => p.travelerId === travelerId)) {
    const seg = bySegment[payment.segmentId];
    if (!seg) continue;
    if (payment.method === 'cash' && payment.status === 'confirmed') seg.cashConfirmedMinor += payment.amountMinor;
    if (payment.method === 'electronic') {
      if (payment.status === 'pending') seg.electronicPendingMinor += payment.amountMinor;
      if (payment.status === 'confirmed') seg.electronicConfirmedMinor += payment.amountMinor;
      if (payment.status === 'declined') seg.declinedMinor += payment.amountMinor;
    }
    seg.refundedMinor += payment.refundedMinor ?? 0;
  }
  for (const seg of Object.values(bySegment)) {
    const paid = seg.cashConfirmedMinor + seg.electronicConfirmedMinor - seg.refundedMinor;
    seg.outstandingMinor = Math.max(0, seg.billedMinor - paid);
  }
  return {
    traveler: { id: traveler.id, seat: traveler.seat, fromStop: traveler.fromStop, toStop: traveler.toStop },
    segments: Object.values(bySegment).sort((a, b) =>
      (state.segments[a.segmentId]?.ordinal ?? 0) - (state.segments[b.segmentId]?.ordinal ?? 0))
  };
}
