// 乘务交班。交班快照不可变：记录当时尚未完成的订餐、封存、未结支付；
// 新班组接续这些事项的责任，历史已完成销售保持原班组归属、不重录。
import { AppError } from '../lib/time.mjs';
import { appendEvent, requireFields } from '../lib/store.mjs';
import { lotTotals, lotView } from './inventory.mjs';

export function handover(state, body, ctx) {
  requireFields(body, ['id', 'fromCrewId', 'toCrewId']);
  if (state.handovers[body.id]) throw new AppError(409, 'HANDOVER_EXISTS', `交班记录 ${body.id} 已存在`);
  if (!state.crews[body.fromCrewId]) throw new AppError(404, 'CREW_NOT_FOUND', `交班班组 ${body.fromCrewId} 未登记`);
  if (!state.crews[body.toCrewId]) throw new AppError(404, 'CREW_NOT_FOUND', `接班班组 ${body.toCrewId} 未登记`);

  const openItems = Object.values(state.orderItems)
    .filter(i => ['RESERVED', 'BLOCKED', 'UNFULFILLED'].includes(i.status))
    .map(i => ({
      itemId: i.id, orderId: i.orderId, travelerId: i.travelerId, segmentId: i.segmentId,
      lotId: i.lotId, quantity: i.quantity, status: i.status,
      blockingRef: i.blockingRef ?? null, blockingReason: i.blockingReason ?? null,
      amountMinor: i.amountMinor
    }));

  const openPayments = Object.values(state.payments)
    .filter(p => p.method === 'electronic' && p.status === 'pending')
    .map(p => ({
      paymentId: p.id, itemId: p.itemId, travelerId: p.travelerId,
      segmentId: p.segmentId, amountMinor: p.amountMinor, offline: p.offline,
      terminalRef: p.terminalRef
    }));

  const activeHolds = Object.values(state.holds)
    .filter(h => h.status === 'active')
    .map(h => ({ holdId: h.id, lotId: h.lotId, type: h.type, qty: h.qty, reason: h.reason, atSegment: h.atSegment }));

  // 已完成销售只做汇总计数，不把明细当成新班组的待办重新录入。
  const completedSales = Object.values(state.orderItems)
    .filter(i => i.status === 'ISSUED')
    .reduce((acc, i) => {
      acc.count += i.quantity;
      acc.amountMinor += i.amountMinor;
      acc.byCrew[i.responsibleCrewId ?? 'unknown'] ??= { count: 0, amountMinor: 0 };
      acc.byCrew[i.responsibleCrewId ?? 'unknown'].count += i.quantity;
      acc.byCrew[i.responsibleCrewId ?? 'unknown'].amountMinor += i.amountMinor;
      return acc;
    }, { count: 0, amountMinor: 0, byCrew: {} });

  const snapshot = {
    id: body.id,
    runId: body.runId ?? Object.values(state.runs)[0]?.id ?? null,
    fromCrewId: body.fromCrewId,
    toCrewId: body.toCrewId,
    atSegment: body.atSegment ?? null,
    seq: state.seq + 1,
    at: ctx.time.at,
    openItems,
    openPayments,
    activeHolds,
    completedSales
  };
  state.handovers[snapshot.id] = snapshot;

  // 责任转移：开放订餐项与电子待定支付改挂新班组；已 ISSUED/CANCELED 的不动。
  for (const ref of openItems) {
    const item = state.orderItems[ref.itemId];
    item.responsibleCrewId = body.toCrewId;
    item.transferredByHandover = snapshot.id;
  }
  for (const ref of openPayments) {
    const payment = state.payments[ref.paymentId];
    payment.responsibleCrewId = body.toCrewId;
    payment.transferredByHandover = snapshot.id;
  }
  appendEvent(state, 'crew.handover', {
    handoverId: snapshot.id, fromCrewId: body.fromCrewId, toCrewId: body.toCrewId,
    openItemCount: openItems.length, openPaymentCount: openPayments.length, activeHoldCount: activeHolds.length
  }, ctx);
  return snapshot;
}

// 谁负责尚未完成的事项：按班组聚合当前开放项。
export function responsibilityBoard(state) {
  const board = {};
  for (const crew of Object.values(state.crews)) {
    board[crew.id] = { crewId: crew.id, openItems: [], openPayments: [], activeHolds: [] };
  }
  for (const item of Object.values(state.orderItems)) {
    if (!['RESERVED', 'BLOCKED', 'UNFULFILLED'].includes(item.status)) continue;
    const crewId = item.responsibleCrewId ?? 'UNASSIGNED';
    board[crewId] ??= { crewId, openItems: [], openPayments: [], activeHolds: [] };
    board[crewId].openItems.push({
      itemId: item.id, travelerId: item.travelerId, segmentId: item.segmentId,
      lotId: item.lotId, quantity: item.quantity, status: item.status,
      blockingReason: item.blockingReason ?? null, amountMinor: item.amountMinor,
      transferredByHandover: item.transferredByHandover ?? null
    });
  }
  for (const payment of Object.values(state.payments)) {
    if (!(payment.method === 'electronic' && payment.status === 'pending')) continue;
    const crewId = payment.responsibleCrewId ?? 'UNASSIGNED';
    board[crewId] ??= { crewId, openItems: [], openPayments: [], activeHolds: [] };
    board[crewId].openPayments.push({
      paymentId: payment.id, itemId: payment.itemId, travelerId: payment.travelerId,
      amountMinor: payment.amountMinor, offline: payment.offline,
      transferredByHandover: payment.transferredByHandover ?? null
    });
  }
  for (const hold of Object.values(state.holds)) {
    if (hold.status !== 'active') continue;
    const crewId = currentCrewForSegment(state, hold.atSegment) ?? 'UNASSIGNED';
    board[crewId] ??= { crewId, openItems: [], openPayments: [], activeHolds: [] };
    board[crewId].activeHolds.push({ holdId: hold.id, lotId: hold.lotId, type: hold.type, qty: hold.qty, reason: hold.reason });
  }
  return Object.values(board);
}

function currentCrewForSegment(state, segmentId) {
  if (!segmentId) return null;
  for (const crew of Object.values(state.crews)) {
    if (crew.segmentIds.includes(segmentId)) return crew.id;
  }
  return null;
}

export function handoverDetail(state, handoverId) {
  const h = state.handovers[handoverId];
  if (!h) throw new AppError(404, 'HANDOVER_NOT_FOUND', `交班记录 ${handoverId} 未登记`);
  return h;
}

// 全局守恒核对：每个批次物理账必须平。
export function conservationReport(state) {
  return Object.values(state.lots).map(lot => {
    const view = lotView(state, lot.id);
    const t = lotTotals(state, lot.id);
    return {
      lotId: lot.id,
      registered: t.registered,
      accepted: t.accepted,
      pendingDelivery: t.pendingDelivery,
      issued: t.issued,
      damaged: t.damaged,
      sealed: t.sealed,
      coldHeld: t.coldHeld,
      reserved: t.reserved,
      free: t.free,
      balanced: t.conservationHolds
    };
  });
}
