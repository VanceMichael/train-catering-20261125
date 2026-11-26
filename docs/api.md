# 列车餐饮业务服务（HTTP 接口说明）

纯 Node.js 内置模块实现，无第三方依赖。所有金额单位为分（`*Minor`），所有写接口
接收 JSON，统一用请求头表明操作人：

| 请求头 | 含义 |
| --- | --- |
| `X-Actor-Id` | 人员编号（需与 `/api/actors` 登记一致，也可与下面的角色头一起使用） |
| `X-Actor-Role` | `crew` 乘务 / `inspector` 检查确认人 / `supplier` 地面供应点 / `dispatcher` 调度 |
| `X-Crew-Id` | 乘务所属班组（乘务操作建议携带） |
| `Idempotency-Key` | 可选。写请求的稳定幂等键，同键重放返回首次结果，不重复扣库存、不重复记账 |

写请求体可带 `at`：带偏移的 ISO 瞬时（如 `2026-12-02T01:00:00Z`），或
`{"local":"2026-12-02T09:00:00","timezone":"Asia/Ulaanbaatar"}` 的当地公布时间。
服务同时保存 UTC、时区、当地时间，并以全局递增 `seq` 作为内部顺序依据，
不依赖跨时区墙上时钟字符串排序。

## 一、基础资料（调度）

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/stops` | 停站：`id/timezone/depart/arrive/border`，`border:true` 表示跨境节点 |
| `POST /api/runs` | 车次：`id/stopIds/borderAfter`，自动按相邻停站生成区段 `前站-后站` |
| `POST /api/crews` | 班组：`id/segmentIds` 声明负责区段 |
| `POST /api/actors` | 人员：`id/role/crewId`，乘务必须带 `crewId` |
| `POST /api/travelers` | 旅客票段：`id/seat/fromStop/toStop/avoidAllergens` |

## 二、批次与补给（供应点 / 检查确认人 / 乘务）

| 方法与路径 | 角色 | 说明 |
| --- | --- | --- |
| `POST /api/lots` | supplier/inspector/dispatcher | 登记批次：品类、过敏原、`expiresAt` 保质时间、`allowedSegments` 适用区段、`chilled` 是否需冷藏。登记量是物理在车量，**未验收不可卖** |
| `POST /api/supplies` | supplier | 站点交出：`id/stopId/lotId/quantity`，只记录交出，不增加可供应量 |
| `POST /api/supplies/{id}/accept` | crew | 乘务验收：`acceptedQuantity`，可少于交出量（少交），晚于停站发车记 `late`；只有验收量进入可支配库存 |
| `POST /api/seals` | inspector | 封存：`lotId/quantity/reason`，`reason=border` 过境封存须带 `atSegment`；`reason=quality` 质量封存 |
| `POST /api/seals/{holdId}/release` | inspector | 解封：过境封存须在批次 `allowedSegments` 内的 `atSegment` 解封，且只能由检查确认人 |
| `POST /api/damages` | inspector/crew | 报损：永久退出物理库存，先占自由库存、不足时挤占预留并把订餐项置 `BLOCKED` |
| `POST /api/cold-events` | crew/inspector | 冷藏异常：只登记并暂停未发部分，**系统不作食品检测结论**；已发出的餐食保留 `ISSUED` 事实，返回受影响订单 |
| `POST /api/cold-events/{holdId}/release` | inspector | 解除冷藏暂停：必须附 `confirmation` 人工确认意见 |

## 三、订餐与交付（乘务 / 调度）

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/orders` | 旅客订餐：`travelerId/lotId/segmentId/quantity/unitPriceMinor`。校验票段覆盖、座位占用人、过敏原、批次适用区段与保质期；库存不足返回 `UNFULFILLED` 项而非静默拒单 |
| `POST /api/onboard-sales` | 乘务现场销售：同一套校验，直接 `ISSUED` |
| `POST /api/order-items/{id}/deliver` | 发放预订：状态机 + 幂等键保证并发/重复请求只扣一次、只记一次履行；重复发放返回 `duplicate:true` |
| `POST /api/order-items/{id}/cancel` | 取消未发餐：释放预留回自由库存；`ISSUED` 拒绝取消 |
| `POST /api/order-items/{id}/substitute` | 替换：必须 `travelerConsent:true` 且 `allergenAcknowledged:true`，重新核对过敏原；价格相同也不能自动替换 |
| `GET /api/orders/{id}` | 订餐单及全部餐项（含替换前后历史） |
| `GET /api/unfulfilled` | 未履行清单：`UNFULFILLED`（库存不足/交付时不足）与 `BLOCKED`（被封存、报损、冷藏挤占） |

座位 `C1-12` 这类号码跨区段复用：订餐与发放都按旅客票段校验区段占用人，
后一位旅客不能占用前一位旅客区段的餐，反之亦然。

## 四、结算（乘务 / 调度）

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/payments` | 登记支付：`method=cash` 现金直接 `confirmed`；`method=electronic` 电子支付初始 `pending/confirmed/declined`，可标 `offline:true` 与 `terminalRef` |
| `POST /api/payments/{id}/status` | 电子支付状态同步；已确认与已拒付互为冲突终态，拒绝直接覆盖 |
| `POST /api/receipts/match` | 终端联网回执：按 `paymentId`、离线 `terminalRef` 或“餐次+金额唯一待定支付”匹配原餐次；查无实据进 `suspense`，**不触发第二次扣款**；同回执重放返回 `replay` |
| `GET /api/suspense` | 未查明付款清单，需人工核查 |
| `POST /api/refunds` | 退款：仅限订餐项**未实际交付**且支付**已 confirmed**、未退的金额；已交付项默认拒绝（须更正流程）。退款独立存于 `state.refunds`，不与支付混表 |
| `GET /api/travelers/{id}/account` | 旅客分区段账单：餐次、应收、现金已收、电子待定/已确认、拒付、已退、欠款 |

## 五、乘务交班与查询

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/handovers` | 交班：生成不可变快照（开放订餐项、电子待定支付、生效封存、已完成销售汇总）；开放事项责任改挂接班班组，已完成销售不重录 |
| `GET /api/handovers` / `GET /api/handovers/{id}` | 交班记录列表与快照详情 |
| `GET /api/responsibilities` | 责任看板：按班组列出当前谁负责哪些未完成订餐、待结支付、生效封存 |
| `GET /api/lots` / `GET /api/lots/{id}` | 批次台账：登记/验收/待交、自由 `free`、预留 `reserved`、封存 `sealed`、冷藏暂停 `coldHeld`、报损 `damaged`、已发 `issued`、守恒标记 `conservationHolds` 与逐条台账 |
| `GET /api/segments/{id}/availability` | 区段可用视图：适用批次的可用/封存/暂停/报损/已发 |
| `GET /api/conservation` | 全部批次物理守恒核对 |
| `GET /api/events` | 全局事件流（含 `seq/at/local/timezone/actor`） |
| `GET /api/state` | 完整内部状态（排障用） |
| `GET /health` | 存活探针 |

## 守恒口径（每个批次）

```
验收量 accepted = 已发 issued + 报损 damaged + 封存 sealed + 冷藏暂停 coldHeld
                 + 预留 reserved + 可自由支配 free
登记量 registered = 验收量 accepted + 已登记未交付 pendingDelivery
```

部分封存、部分报损只作用于指定数量；挤占预留时对应订餐项显式变为 `BLOCKED`
并记录 `blockingRef/blockingReason`，可在未履行清单与受影响订单中定位，
剩余可用数量不会因此失真。
