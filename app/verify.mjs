// 端到端边界核对：启动内存态服务（不落盘），用虚构旅客与合成餐食逐条验证。
// 运行：node app/verify.mjs
import assert from 'node:assert/strict';
import { createApp } from './server.mjs';
import { seedDemo } from './seed.mjs';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));

const CREW_A = { 'X-Actor-Id': 'crew-a', 'X-Actor-Role': 'crew', 'X-Crew-Id': 'CREW-A' };
const CREW_B = { 'X-Actor-Id': 'crew-b', 'X-Actor-Role': 'crew', 'X-Crew-Id': 'CREW-B' };
const INSPECTOR = { 'X-Actor-Id': 'food-check', 'X-Actor-Role': 'inspector' };
const SUPPLIER = { 'X-Actor-Id': 'supplier', 'X-Actor-Role': 'supplier' };

let passed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`  ✔ ${name}`);
  } catch (error) {
    console.error(`  ✘ ${name}\n    ${error.message}`);
    process.exitCode = 1;
  }
};

async function main() {
  const server = createApp(null);
  const base = await listen(server);
  const call = async (method, path, body, headers = {}, key = null) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const json = await res.json();
    return { status: res.status, json };
  };
  const ok = async (method, path, body, headers, key) => {
    const r = await call(method, path, body, headers, key);
    assert.equal(r.status, 200, `${method} ${path} 期望 200，实际 ${r.status}：${JSON.stringify(r.json)}`);
    return r.json;
  };
  const fail = async (status, method, path, body, headers, key) => {
    const r = await call(method, path, body, headers, key);
    assert.equal(r.status, status, `${method} ${path} 期望 ${status}，实际 ${r.status}：${JSON.stringify(r.json)}`);
    return r.json;
  };

  console.log('播种虚构车次与合成资料…');
  await seedDemo(base, {});

  console.log('\n[1] 补给：未验收不能先卖；少交与晚到留痕');
  {
    // SUPPLY-2 只交出未验收：FD-2 登记 12 但验收为 0，可自由支配应为 0。
    const lotBefore = (await call('GET', '/api/lots/FD-2')).json;
    assert.equal(lotBefore.registered, 12);
    assert.equal(lotBefore.free, 0);
    assert.equal(lotBefore.issued + lotBefore.reserved, 0);
    const premature = await ok('POST', '/api/orders', {
      orderId: 'ORD-PRE', travelerId: 'TR-2', lotId: 'FD-2', segmentId: 'UB-IRK', unitPriceMinor: 4000
    }, CREW_B);
    assert.equal(premature.item.status, 'UNFULFILLED');
    assert.equal(premature.item.unfulfilledReason, 'NOT_ENOUGH_AVAILABLE');
    // 站点交 12，乘务只验收 8（少交 4）。
    const delivery = await ok('POST', '/api/supplies/SUPPLY-2/accept', { acceptedQuantity: 8 }, CREW_B);
    assert.equal(delivery.shortQty, 4);
    const lotAfter = (await call('GET', '/api/lots/FD-2')).json;
    assert.equal(lotAfter.registered, 12);
    assert.equal(lotAfter.accepted, 8);
    assert.equal(lotAfter.pendingDelivery, 4);
    assert.equal(lotAfter.free, 8);
    check('未验收批次不可预订；验收 8 后可用恰为 8，少交 4 留痕', () => {});
  }

  console.log('\n[2] 订餐与区段：座位跨区段复用，后客订不到前客区段');
  {
    await ok('POST', '/api/orders', {
      orderId: 'ORD-1', travelerId: 'TR-1', lotId: 'FD-1', segmentId: 'BJ-UB',
      quantity: 2, unitPriceMinor: 4000
    }, CREW_A);
    await fail(409, 'POST', '/api/orders', {
      orderId: 'ORD-X', travelerId: 'TR-2', lotId: 'FD-1', segmentId: 'BJ-UB', unitPriceMinor: 4000
    }, CREW_A);
    const booked = await ok('POST', '/api/orders', {
      orderId: 'ORD-2', travelerId: 'TR-2', lotId: 'FD-2', segmentId: 'UB-IRK',
      quantity: 3, unitPriceMinor: 4000
    }, CREW_B);
    assert.equal(booked.item.status, 'RESERVED');
    check('TR-2（同座位后客）不能占用 BJ-UB；在自己票段 UB-IRK 可正常预留', () => {});
  }

  console.log('\n[3] 部分封存 + 报损：剩余可用数量不失真，物理守恒');
  let holdId;
  {
    // FD-1 总量20，已预留2。封存 6（先用自由库存），再报损 3。
    const seal = await ok('POST', '/api/seals', {
      lotId: 'FD-1', quantity: 6, reason: 'border', atSegment: 'UB-IRK'
    }, INSPECTOR);
    holdId = seal.hold.id;
    await ok('POST', '/api/damages', {
      lotId: 'FD-1', quantity: 3, reason: '包装破损'
    }, CREW_A);
    const view = (await call('GET', '/api/lots/FD-1')).json;
    assert.equal(view.registered, 20);
    assert.equal(view.sealed, 6);
    assert.equal(view.damaged, 3);
    assert.equal(view.reserved, 2);
    assert.equal(view.free, 9);
    assert.equal(view.conservationHolds, true);
    const report = (await call('GET', '/api/conservation')).json;
    assert.ok(report.lots.every(l => l.balanced), '所有批次物理账守恒');
    check('封存6、报损3、预留2后自由=9，登记20=发放0+报损3+封存6+暂停0+预留2+自由9', () => {});
  }

  console.log('\n[4] 过境封存的批次不能供应；解除封存需允许区段与确认人');
  {
    // 乘务角色无权解封。
    await fail(403, 'POST', `/api/seals/${holdId}/release`, { atSegment: 'BJ-UB' }, CREW_A);
    // 检查人在不允许区段解封也被拒绝。
    await fail(409, 'POST', `/api/seals/${holdId}/release`, { atSegment: 'UB-IRK' }, INSPECTOR);
    // 在允许区段 BJ-UB 由检查确认人解封成功。
    await ok('POST', `/api/seals/${holdId}/release`, { atSegment: 'BJ-UB' }, INSPECTOR);
    const view = (await call('GET', '/api/lots/FD-1')).json;
    assert.equal(view.sealed, 0);
    assert.equal(view.free, 15);
    check('越权解封 403、错误区段解封 409、允许区段+确认人解封后数量还原', () => {});
  }

  console.log('\n[5] 冷藏异常：已发出的保留交付事实，未发暂停并能定位受影响订单');
  {
    // 先把 ORD-1 的 2 份发掉。
    const items = (await call('GET', '/api/orders/ORD-1')).json.itemDetails;
    await ok('POST', `/api/order-items/${items[0].id}/deliver`, {}, CREW_A);
    // 再对 FD-1 登记冷藏异常，暂停剩余 15。
    const cold = await ok('POST', '/api/cold-events', {
      lotId: 'FD-1', alert: '冷藏厢温度高于阈值'
    }, CREW_A);
    assert.equal(cold.hold.qty, 15);
    // 已交付项仍为 ISSUED，交付事实不被改写。
    const after = (await call('GET', '/api/orders/ORD-1')).json.itemDetails;
    assert.equal(after[0].status, 'ISSUED');
    // 系统不得自行解除：无确认意见 400；非检查人 403。
    await fail(400, 'POST', `/api/cold-events/${cold.hold.id}/release`, {}, INSPECTOR);
    await fail(403, 'POST', `/api/cold-events/${cold.hold.id}/release`,
      { confirmation: '复检合格' }, CREW_A);
    await ok('POST', `/api/cold-events/${cold.hold.id}/release`,
      { confirmation: '有权人员复检：温度恢复且样品检查合格（人工结论，非系统判定）' }, INSPECTOR);
    check('冷藏暂停只作用于未发部分，已发保留 ISSUED；解除必须人工确认', () => {});
  }

  console.log('\n[6] 冷藏异常挤占预留：受影响订餐显式 BLOCKED 且可定位');
  {
    // FD-2 共 8，预留 3。新订 5 份把自由用到 0，再制造一次挤占：
    await ok('POST', '/api/orders', {
      orderId: 'ORD-3', travelerId: 'TR-2', lotId: 'FD-2', segmentId: 'UB-IRK',
      quantity: 5, unitPriceMinor: 4000
    }, CREW_B);
    const cold = await ok('POST', '/api/cold-events', { lotId: 'FD-2', quantity: 8 }, CREW_B);
    assert.ok(cold.affectedOrders.length >= 2);
    const unfulfilled = (await call('GET', '/api/unfulfilled')).json.items;
    assert.ok(unfulfilled.some(i => i.blockingReason === 'cold'));
    // 守恒仍平：coldHeld 8，预留被挤占部分转为 blocked（预留数下降）。
    const view = (await call('GET', '/api/lots/FD-2')).json;
    assert.equal(view.conservationHolds, true);
    await ok('POST', `/api/cold-events/${cold.hold.id}/release`,
      { confirmation: '检查确认人复核合格' }, INSPECTOR);
    check('被挤占预订进入 BLOCKED 并出现在未履行清单，批次账依然守恒', () => {});
  }

  console.log('\n[7] 替换餐食：价格相同也必须过敏原核对与旅客同意');
  {
    // 注册一个替代批次，量足够覆盖受阻餐次，适用于 UB-IRK。
    await call('POST', '/api/lots', {
      id: 'FD-3', kind: 'noodle', quantity: 20, allergens: ['wheat'], chilled: false,
      allowedSegments: ['UB-IRK'], expiresAt: '2026-12-04T00:00:00Z'
    }, SUPPLIER);
    await ok('POST', '/api/supplies', {
      id: 'SUPPLY-3', stopId: 'UB', lotId: 'FD-3', quantity: 20
    }, SUPPLIER);
    await ok('POST', '/api/supplies/SUPPLY-3/accept', { acceptedQuantity: 20 }, CREW_B);
    const blocked = (await call('GET', '/api/unfulfilled')).json.items;
    assert.ok(blocked.length > 0, '应至少有一项受阻/未履行餐次');
    const blockedItem = blocked[0];
    await fail(409, 'POST', `/api/order-items/${blockedItem.itemId}/substitute`,
      { newLotId: 'FD-3' }, CREW_B);
    await fail(409, 'POST', `/api/order-items/${blockedItem.itemId}/substitute`,
      { newLotId: 'FD-3', travelerConsent: true }, CREW_B);
    // FD-3 含 wheat；TR-2 只忌 soy，同意且告知过敏原后可替换。
    const sub = await ok('POST', `/api/order-items/${blockedItem.itemId}/substitute`, {
      newLotId: 'FD-3', travelerConsent: true, allergenAcknowledged: true
    }, CREW_B);
    assert.equal(sub.oldItem.status, 'SUBSTITUTED');
    assert.equal(sub.replacement.status, 'RESERVED');
    check('无同意/无过敏原告知一律拒绝；双确认后替换成功且旧项保留历史', () => {});
  }

  console.log('\n[8] 并发/重复发放：同一预订只扣一次、只记一次履行（幂等键+状态机）');
  {
    // 取任意一张仍处于 RESERVED 的订餐项（替换项也是合法预留）。
    const allOrders = (await call('GET', '/api/state')).json.orders;
    let target;
    for (const orderId of Object.keys(allOrders)) {
      const detail = (await call('GET', `/api/orders/${orderId}`)).json;
      target = detail.itemDetails.find(i => i.status === 'RESERVED');
      if (target) break;
    }
    assert.ok(target, '应至少存在一张 RESERVED 订餐项用于并发发放核对');
    const beforeLot = (await call('GET', `/api/lots/${target.lotId}`)).json;
    const key = 'deliver-key-001';
    const [r1, r2] = await Promise.all([
      call('POST', `/api/order-items/${target.id}/deliver`, {}, CREW_B, key),
      call('POST', `/api/order-items/${target.id}/deliver`, {}, CREW_B, key)
    ]);
    assert.ok([r1.status, r2.status].includes(200));
    // 无幂等键的重复发放也被状态机挡住，不再扣库存。
    const again = await call('POST', `/api/order-items/${target.id}/deliver`, {}, CREW_B);
    assert.equal(again.json.duplicate, true);
    const lot = (await call('GET', `/api/lots/${target.lotId}`)).json;
    assert.equal(lot.issued, beforeLot.issued + target.quantity);
    assert.equal(lot.reserved, beforeLot.reserved - target.quantity);
    check('两次并发请求最终只一份 ISSUED、库存只扣一次、重复发放返回 duplicate', () => {});
  }

  console.log('\n[9] 取消未发餐释放预留；已交付不能再售');
  {
    // 新订一份可取消的预留（FD-3 余量充足），独立于前面的受阻/替换状态。
    const cancelOrder = await ok('POST', '/api/orders', {
      orderId: 'ORD-CANCEL', travelerId: 'TR-2', lotId: 'FD-3', segmentId: 'UB-IRK',
      quantity: 2, unitPriceMinor: 3500
    }, CREW_B);
    assert.equal(cancelOrder.item.status, 'RESERVED');
    const before = (await call('GET', '/api/lots/FD-3')).json.free;
    await ok('POST', `/api/order-items/${cancelOrder.item.id}/cancel`, { reason: '到站前取消' }, CREW_B);
    const after = (await call('GET', '/api/lots/FD-3')).json.free;
    assert.equal(after, before + 2);
    // 任意已发放项取消都应被拒。
    const state = (await call('GET', '/api/state')).json;
    const issuedId = Object.values(state.orderItems).find(i => i.status === 'ISSUED').id;
    await fail(409, 'POST', `/api/order-items/${issuedId}/cancel`, {}, CREW_B);
    check('取消后预留数量回到自由库存；ISSUED 项取消被拒', () => {});
  }

  console.log('\n[10] 乘务交班：未完成事项转给乙班，已完成销售不重录');
  {
    const snap = await ok('POST', '/api/handovers', {
      id: 'HO-1', fromCrewId: 'CREW-A', toCrewId: 'CREW-B', atSegment: 'UB-IRK'
    }, CREW_A);
    assert.ok(snap.openItems.length >= 1);
    assert.ok(snap.completedSales.count >= 2);
    const board = (await call('GET', '/api/responsibilities')).json.board;
    const crewB = board.find(b => b.crewId === 'CREW-B');
    assert.ok(crewB.openItems.length >= 1);
    const crewA = board.find(b => b.crewId === 'CREW-A');
    assert.equal(crewA.openItems.length, 0);
    check('甲班开放订餐/待结支付挂到乙班；甲班已发销售只在快照汇总，不成为新待办', () => {});
  }

  console.log('\n[11] 交班后迟到的离线支付：回执匹配原餐次，未查明不重扣');
  {
    // 选一份已发放餐次，模拟其电子支付在甲班期间离线挂起。
    const state = (await call('GET', '/api/state')).json;
    const issued = Object.values(state.orderItems).find(i => i.status === 'ISSUED');
    assert.ok(issued, '应存在已发放餐次用于离线支付核对');
    await ok('POST', '/api/payments', {
      id: 'PAY-1', itemId: issued.id, method: 'electronic', amountMinor: 12000,
      status: 'pending', offline: true, terminalRef: 'TREF-1'
    }, CREW_A);
    // 交班后终端联网：先到一张查无实据的回执。
    const mystery = await ok('POST', '/api/receipts/match', {
      receiptRef: 'RCP-UNKNOWN', itemId: 'TR-999', amountMinor: 12000, status: 'confirmed'
    }, CREW_B);
    assert.equal(mystery.suspense, true);
    const suspense = (await call('GET', '/api/suspense')).json.receipts;
    assert.equal(suspense.length, 1);
    // 正确回执按 terminalRef 匹配到原餐次并确认，不产生第二笔扣款。
    const matched = await ok('POST', '/api/receipts/match', {
      receiptRef: 'RCP-1', terminalRef: 'TREF-1', status: 'confirmed'
    }, CREW_B);
    assert.equal(matched.matched, true);
    assert.equal(matched.payment.status, 'confirmed');
    const pays = (await call('GET', '/api/state')).json.payments;
    assert.equal(Object.values(pays).filter(p => p.itemId === issued.id).length, 1);
    // 同一回执重放返回 replay，不重复入账。
    const replay = await ok('POST', '/api/receipts/match', {
      receiptRef: 'RCP-1', terminalRef: 'TREF-1', status: 'confirmed'
    }, CREW_B);
    assert.equal(replay.replay, true);
    check('未查明回执进 suspense 不扣款；迟到回执匹配原支付确认且可幂等重放', () => {});
  }

  console.log('\n[12] 现金、拒付、电子待定分轨；退款仅限未履行且实际支付部分');
  {
    const accountBefore = (await call('GET', '/api/travelers/TR-2/account')).json;
    assert.ok(accountBefore.segments.length >= 1);
    // 拒付一笔电子支付。
    const reservedItem = (await call('GET', '/api/unfulfilled')).json.items[0];
    await ok('POST', '/api/payments', {
      id: 'PAY-2', itemId: reservedItem.itemId, method: 'electronic',
      amountMinor: reservedItem.amountMinor, status: 'pending'
    }, CREW_B);
    await ok('POST', '/api/payments/PAY-2/status', { status: 'declined' }, CREW_B);
    // 未确认支付不能退。
    await fail(409, 'POST', '/api/refunds', {
      paymentId: 'PAY-2', amountMinor: 100, reason: '测试'
    }, CREW_B);
    // 对一笔未履行餐次登记一笔已确认电子支付，再按“未履行且实际支付”退款。
    const unfulfilledItem = (await call('GET', '/api/unfulfilled')).json.items
      .find(i => i.amountMinor > 0) ?? reservedItem;
    await ok('POST', '/api/payments', {
      id: 'PAY-3', itemId: unfulfilledItem.itemId, method: 'electronic',
      amountMinor: unfulfilledItem.amountMinor, status: 'confirmed'
    }, CREW_B);
    // 已确认支付可以退，但不能超过可退金额。
    await fail(409, 'POST', '/api/refunds', {
      paymentId: 'PAY-3', amountMinor: 999999, reason: '多退'
    }, CREW_B);
    const refundAmount = Math.min(4000, unfulfilledItem.amountMinor);
    const refund = await ok('POST', '/api/refunds', {
      paymentId: 'PAY-3', amountMinor: refundAmount, reason: '该餐未履行，按实付部分退款'
    }, CREW_B);
    assert.equal(refund.amountMinor, refundAmount);
    // 已交付餐次（PAY-1 对应 ISSUED 项）的退款默认被拒，须走更正流程。
    await fail(409, 'POST', '/api/refunds', {
      paymentId: 'PAY-1', amountMinor: 100, reason: '已交付不应自动退'
    }, CREW_B);
    const account = (await call('GET', '/api/travelers/TR-2/account')).json;
    const seg = account.segments.find(s => s.segmentId === 'UB-IRK');
    assert.ok(seg.electronicConfirmedMinor >= 8000);
    assert.ok(seg.declinedMinor >= 1);
    assert.equal(seg.refundedMinor, refundAmount);
    check('拒付/待定/现金分列；退款受“未履行+已确认且未退”额度约束，旅客账单分区段可见', () => {});
  }

  console.log('\n[13] 库存不足显式未履行，不用退款掩盖漏送');
  {
    // 单独准备一个已验收 5 份的小批次，尝试订 9 份。
    await call('POST', '/api/lots', {
      id: 'FD-4', kind: 'bread', quantity: 5, allergens: [], chilled: false,
      allowedSegments: ['UB-IRK'], expiresAt: '2026-12-04T00:00:00Z'
    }, SUPPLIER);
    await ok('POST', '/api/supplies', {
      id: 'SUPPLY-4', stopId: 'UB', lotId: 'FD-4', quantity: 5
    }, SUPPLIER);
    await ok('POST', '/api/supplies/SUPPLY-4/accept', { acceptedQuantity: 5 }, CREW_B);
    const r = await ok('POST', '/api/orders', {
      orderId: 'ORD-4', travelerId: 'TR-2', lotId: 'FD-4', segmentId: 'UB-IRK',
      quantity: 9, unitPriceMinor: 3500
    }, CREW_B);
    assert.equal(r.item.status, 'UNFULFILLED');
    const list = (await call('GET', '/api/unfulfilled')).json.items;
    assert.ok(list.some(i => i.itemId === r.item.id && i.unfulfilledReason === 'NOT_ENOUGH_AVAILABLE'));
    const lot = (await call('GET', '/api/lots/FD-4')).json;
    assert.equal(lot.conservationHolds, true);
    check('超量订单显式 UNFULFILLED 进未履行清单，库存数字不变、账仍平', () => {});
  }

  console.log('\n[14] 时区与顺序：事件同时保留 UTC、站点当地时间与全局序号');
  {
    const events = (await call('GET', '/api/events')).json.events;
    const seqs = events.map(e => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
    const border = events.find(e => e.type === 'lot.sealed');
    assert.ok(border.at && border.timezone && typeof border.local === 'string');
    assert.ok(border.seq > 0);
    check('事件流 seq 全局单调；每条事件带 at(UTC)/timezone/local 三种时间依据', () => {});
  }

  await close(server);
  console.log(`\n核对完成：${passed} 项通过${process.exitCode ? '，存在失败项' : '，全部通过'}。`);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
