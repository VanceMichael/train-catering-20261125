# 本地运行说明（中文）

业务服务在 `app/` 下，全部使用 Node.js 22 内置模块，不需要 `npm install` 任何第三方包。
资料均为虚构旅客与合成餐食，不连接真实铁路或支付接口。

## 1. 一键自检（推荐先跑）

```bash
npm run build     # 语法检查
npm test          # 既有合作方协议测试 + 业务 14 项边界核对
# 或只跑业务端到端核对：
npm run verify
node app/verify.mjs
```

`app/verify.mjs` 会在随机端口启动一个**内存态**服务（不落盘），用合成资料把以下边界
放在同一条链路里核对，全部通过会打印 `核对完成：14 项通过，全部通过。`：

1. 补给未验收不能先卖；少交（交 12 验 8）留痕，验收后可用恰为 8
2. 座位跨区段复用：后客不能订前客票段之外的餐
3. 部分封存 + 报损后剩余可用不失真、物理账守恒
4. 过境封存不可供应；越权解封 403、错误区段 409、允许区段+确认人可解封
5. 冷藏异常只暂停未发部分，已发出的保留交付事实；解除必须人工确认
6. 冷藏挤占预留时受影响订餐显式 `BLOCKED` 且可定位
7. 替换餐食必须过敏原核对 + 旅客明确同意，价格相同也不自动替换
8. 两名乘务并发发同一份预订：幂等键 + 状态机保证只扣一次、只记一次履行
9. 到站前取消未发餐释放预留；已交付不能取消再售
10. 乘务交班：未完成事项转乙班，已完成销售只汇总不重录
11. 交班后迟到的离线支付：回执匹配原餐次，未查明进 suspense 不重扣
12. 现金/拒付/电子待定分轨；退款仅限未履行且实际已付部分
13. 库存不足显式 `UNFULFILLED`，不用退款掩盖漏送
14. 事件同时保留 UTC、站点当地时间、时区与全局顺序号

## 2. 启动 HTTP 服务

```bash
npm start
# 等价于：node app/index.mjs
# 默认端口 4318，状态文件 .local/catering.json
PORT=4320 APP_STATE=/tmp/my-catering.json npm start
```

启动后：

- 存活探针：`curl http://127.0.0.1:4318/health`
- 状态文件采用“写临时文件再改名”的原子落盘；删除状态文件即得到一个空库，
  用同一文件重启会保留全部事件与台账。
- 接口字段、角色与查询口径见 [`docs/api.md`](./api.md)。

## 3. 手工串一个最小流程

```bash
B=http://127.0.0.1:4318
D='-H Content-Type:application/json -H X-Actor-Id:d1 -H X-Actor-Role:dispatcher'

# 停站（含时区）与车次
curl -s $D -X POST $B/api/stops -d '{"id":"BJ","timezone":"Asia/Shanghai","depart":"2026-12-01T07:27:00+08:00"}'
curl -s $D -X POST $B/api/stops -d '{"id":"UB","timezone":"Asia/Ulaanbaatar","border":true}'
curl -s $D -X POST $B/api/runs  -d '{"id":"RUN-1","stopIds":["BJ","UB"],"borderAfter":"UB"}'

# 班组、人员、旅客
curl -s $D -X POST $B/api/crews  -d '{"id":"CREW-A","segmentIds":["BJ-UB"]}'
curl -s $D -X POST $B/api/actors -d '{"id":"c1","role":"crew","crewId":"CREW-A"}'
curl -s $D -X POST $B/api/actors -d '{"id":"sp","role":"supplier"}'
curl -s $D -X POST $B/api/travelers -d '{"id":"TR-1","seat":"C1-12","fromStop":"BJ","toStop":"UB"}'

# 批次登记 -> 站点交出 -> 乘务验收（未验收前 free=0）
curl -s -H Content-Type:application/json -H X-Actor-Id:sp -H X-Actor-Role:supplier \
  -X POST $B/api/lots -d '{"id":"FD-1","kind":"rice","quantity":5,"allowedSegments":["BJ-UB"],"chilled":true}'
curl -s -H Content-Type:application/json -H X-Actor-Id:sp -H X-Actor-Role:supplier \
  -X POST $B/api/supplies -d '{"id":"S1","stopId":"BJ","lotId":"FD-1","quantity":5}'
curl -s -H Content-Type:application/json -H X-Actor-Id:c1 -H X-Actor-Role:crew -H X-Crew-Id:CREW-A \
  -X POST $B/api/supplies/S1/accept -d '{"acceptedQuantity":5}'

# 查批次台账与区段可用
curl -s $B/api/lots/FD-1
curl -s $B/api/segments/BJ-UB/availability
curl -s $B/api/conservation
```

## 4. 与支付终端合作方的关系

`support/peer.mjs`（端口 4317，`npm run start:partner`）是独立的支付终端汇总台替身，
只做凭据受理与终态确认。本业务服务把离线终端凭据当作**待核对输入**：
联网后的回执走 `POST /api/receipts/match` 与原餐次匹配，受理不等于到账，
查无实据的回执进 `suspense`，不会重扣。两套服务各自独立持久化、可分别启动。

## 5. 目录

```
app/
  index.mjs            启动入口（端口/状态文件可用环境变量覆盖）
  server.mjs           HTTP 路由、角色校验、统一错误与幂等
  seed.mjs             虚构车次播种（北京-乌兰巴托-伊尔库茨克，复用座位 C1-12）
  verify.mjs           14 项端到端边界核对（内存态，可重复运行）
  lib/time.mjs         时区换算、当地时间/UTC/顺序依据
  lib/store.mjs        内存态、事件追加、原子落盘
  domain/journey.mjs   车次/停站/区段/班组/旅客票段
  domain/inventory.mjs 批次台账、补给验收、封存/报损/冷藏、预留与发放守恒
  domain/orders.mjs    订餐、现场销售、交付、取消、替换、未履行
  domain/payments.mjs  现金/电子三轨、离线凭据、回执匹配、挂账与退款
  domain/handover.mjs  交班快照、责任接续、守恒核对
```
