# 国际列车跨境餐食供应与乘务交班

本仓库保存该业务的合成登记资料、原始变更资料、餐车支付终端汇总台的本地协议服务，以及车上餐饮业务后端（`app/`）。所有机构、人员、金额和文书均为虚构，不连接真实业务系统。

## 运行环境

使用 Node.js 22.23.4。没有第三方 npm 依赖，package-lock.json 锁定当前依赖清单。

```bash
npm ci --ignore-scripts
npm run build
npm test
```

`npm test` 先跑合作方协议测试，再跑业务服务的 14 项端到端边界核对（封存、座位换人、
冷藏异常、交班后迟到支付、并发发放、退款边界等），无需外部接口、可重复运行。

## 餐饮业务服务（app/）

处理供应点批次与交付、乘务接收库存与旅客订餐、途中补给、封存/报损、冷藏异常、
换班交接与餐费结算。按批次可查可用、封存、报损、预留与实际发放；按旅客可查
各区段餐次与钱款；按交班可查谁负责尚未完成的事项。

```bash
npm start                 # 默认 0.0.0.0:4318，状态文件 .local/catering.json
PORT=4320 APP_STATE=/tmp/catering.json npm start
npm run verify            # 仅跑 14 项边界核对（内存态，不落盘）
```

- 中文运行与手工操作步骤：[`docs/run.md`](docs/run.md)
- HTTP 接口、角色头、查询口径与守恒公式：[`docs/api.md`](docs/api.md)

## 支付终端合作方替身（support/）

```bash
npm run start:partner
```

合作方默认监听 4317 端口，GET /health 可查询存活状态。PORT 可更换端口，PARTNER_STATE 可指定持久状态文件，默认 .local/partner.json。停止进程后用同一状态文件启动会保留合作方流水。业务服务把离线终端凭据视为待核对输入，回执须与原餐次匹配，未查明付款进挂账且不重扣。

也可以使用 Docker 启动合作方：

```bash
docker build -t train-catering:local .
docker run --rm -p 4317:4317 train-catering:local
```

容器要保留状态时，将可写目录挂载到 /app/.local；该目录需允许容器 node 用户写入。测试使用临时目录与随机本地端口，可独立运行。

## 资料

fixtures/records.json 是业务原始资料，sourceChanges 保存后续收到的变更或申请，均没有自动导入成已批准决定。fixtures/relations.json 声明登记资料的关联字段，docs/data.md 解释计量和身份语义。fixtures/partner.json 定义合作方接口名称及字段。support/peer.mjs 提供合作方行为，docs/partner.md 是实际协议；tests 检查该协议和资料关系。业务服务的合成播种数据见 app/seed.mjs，与 fixtures 采用同一组虚构车次与座位复用场景。
