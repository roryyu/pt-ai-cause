# Cause MCP 服务（任务问答 / 深度研究）

> 版本 v1（2026-11-05）· 状态：已实现，协议层本地冒烟通过；真实问答/研究联调待模型网关与数据库就绪后验证。

把 pt-ai-cause 的两个核心能力作为 MCP 工具对外提供，供 DeepSeek Harness 的 `dsh-cause` 插件
（`pt-ai-dsh-stack/plugins/cause`）经子 agent 调用：

| MCP 工具 | 能力 | 对应应用接口 | 典型耗时 |
|---|---|---|---|
| `ask` | 任务问答（数据分析 / 研究 / 直接回答自动路由） | `POST /api/v1/ask` | 10 秒～2 分钟 |
| `deep_research` | 深度研究（规划 → 检索深读 → 成稿） | `POST /api/v1/research` | 2～10 分钟 |

## 1. 架构

```
dsh 主 agent ── run_cause_task ──> dsh-cause 插件 ── 启动子 agent ──> mcp__cause__ask / mcp__cause__deep_research
                                                                        │ streamable-http + Bearer
                                                                        ▼
                                                          mcp/server.ts（本服务，默认 3101）
                                                                        │ 直接调用（不经 HTTP/SSE 路由）
                                                                        ▼
                                              runAgentWorkflow / runDeepResearch + Prisma 落库
```

- 独立进程：`npm run mcp`（`tsx mcp/server.ts`），与 Next.js 应用（3100）分开运行，共用 `.env` 与数据库。
  长耗时研究不受 Next 路由 `maxDuration` 与反向代理超时约束；单请求超时由 `CAUSE_MCP_REQUEST_TIMEOUT_MS` 控制（默认 15 分钟）。
- 无状态 streamable-http：每个 `POST /mcp` 请求独立处理，无会话 ID；`GET /mcp` 返回 405。
- SSE 流式响应（同 `/ask` 页面模式）：工具调用阻塞到工作流完成才给出最终结果，但响应以 `text/event-stream`
  持续输出——SDK 每 15 秒自动发 keep-alive 注释帧，连接始终有数据流动，ALB 等按「空闲时长」计时的代理
  （默认 60 秒 idle）不会掐断长调用。客户端带 `_meta.progressToken` 时，phase 事件另转为
  `notifications/progress` 进度通知；stderr 运维日志恒开。
  **不要用 `enableJsonResponse`**：一次性 JSON 会让 POST 静默挂起数分钟，必被 idle 超时掐断
  （曾导致 Next 代理 30 秒 / ALB 60 秒处 500 + socket hang up，后端任务却照常跑完落库）。
- 落库口径与两个 API 路由一致：MCP 产生的问答/研究出现在平台历史列表，可回看、可被洞察画布引用，
  `context.via = "mcp"` 标明来源。差异：MCP 任务问答不写 Agent 轨迹明细（`research_tasks` 的 supervisor/worker/critic 行），
  深度研究的子任务照常落库。**修改任一侧持久化结构时须同步另一侧**（`mcp/tasks.ts` ↔ `app/api/v1/{ask,research}/route.ts`；
  会话上下文逻辑已抽到 `lib/server/agents/conversation.ts` 共用）。
- 调用日志：每次工具调用经 `mcp/call-log.ts` 落 `mcp_call_logs` 表（工具名 ask / deep_research、输入、输出、
  成败与耗时；执行前先落 running 行，日志写入失败不阻断业务）。平台「MCP 日志」页（`/mcp-logs`，
  API `/api/v1/mcp-logs`）可按工具/状态筛选并查看完整输入输出 JSON，供外部系统调用排障。

## 2. 鉴权（专用 Key，不走浏览器登录）

- 所有 `POST /mcp` 必须带 `Authorization: Bearer <CAUSE_MCP_API_KEY>`；恒定时间比较，缺失/不符一律 401。
- `CAUSE_MCP_API_KEY` 至少 32 字符（`openssl rand -hex 32` 生成），缺失时服务**拒绝启动**（fail-closed），不开放匿名调用。
- 调用落库为服务用户（`CAUSE_MCP_ACTOR_ID`，默认 `user_mcp_service`，首次调用自动创建），与浏览器登录用户隔离。
- `GET /health` 探活无需鉴权。默认只监听 `127.0.0.1`；跨机部署显式改 `CAUSE_MCP_HOST` 并置于内网/网关之后。
- 密钥只放环境变量（`.env` 不提交）；调用方 dsh-stack 侧的 `CAUSE_MCP_TOKEN` 填同一个值。

## 3. 工具契约

返回均为 JSON 文本（`content[0].text`）；失败时 `isError: true` + `{ code, message }`（`ASK_FAILED` / `RESEARCH_FAILED`）。

### ask

入参：`question`（必填，1～2000 字）、`parentQuestionId`（追问：上一轮 questionId）、`dataSourceIds`、`workspaceId`；可选 `includeDailyChart`、`includeTables`、`responseSchema`、`googleAdsReport`、`googleAdsDetail`（见下）。

返回：

```json
{
  "questionId": "question_…", "status": "completed",
  "route": "direct | data_analysis | research",
  "answer": "Markdown 全文",
  "chartCount": 1, "tableCount": 1,
  "citations": [{ "no": 1, "title": "…", "url": "…" }],
  "critique": { "score": 85, "passed": true },
  "elapsedMs": 12345
}
```

图表和表格全量数据落库。默认只返回图表及表格数量。数据分析调用可传 `includeDailyChart: true`，复用本次生成的日期折线图或柱状图，从相同查询表格核对每个数值后返回 `dailyChart`。只投影一张图、最多 31 个日期和两个序列。不支持的计量格式或无法核对的图表省略，正文照常返回。这一步不发起新查询或模型调用。

自然语言问答与 /ask 页面共用同一 supervisor，可分析 Google Ads 全部 6 张本地同步表：日报 `google_ads_daily_metrics`、转化事件 `google_ads_daily_event_metrics`、关键词 `google_ads_daily_keyword_metrics`、素材 `google_ads_daily_asset_metrics`、搜索词 `google_ads_daily_searchkey_metrics`（须带日期、聚合、LIMIT ≤ 300）、tCPA `google_ads_daily_campaign_tcpa_metrics`。MCP 调用把查询结果登记为表格的行数上限从页面的 60 放宽到 300；传 `includeTables: true` 时随结果返回原始查询表格 `tables`（`{title, columns, rows, note}[]`），也供 `responseSchema` 抽取使用。

#### Google Ads 明细直查（googleAdsDetail）

需要逐行取全量明细时传 `googleAdsDetail: {table, startDate, endDate, customerId?, campaignIds?, limit?, offset?}`，不经 LLM、直接读本地同步表。`question` 仍必填，只用于记录。

- `table`：`daily` / `event` / `keyword` / `asset` / `searchkey` / `tcpa`。
- 日期 `YYYY-MM-DD`，首尾包含，最多 366 天；`searchkey` 最多 31 天。`customerId` 为 10 位数字，`campaignIds` 最多 50 个。
- 按表主键排序分页：`limit` 缺省 500、上限 2000；返回 `nextOffset`，非 null 时带上它再调，直到为 null 即取完。
- 返回 `googleAdsDetail`：`status`（`complete` / `incomplete` 区间超出已同步日期 / `empty`）、`coverage`、`columns`（物理表除 `synced_at` 外全部列，数值为原值）、`rows`、`totalRows`、`offset`、`returnedRows`、`nextOffset`、`notes`（币种与表特有口径）。
- 不能与 `googleAdsReport`、`responseSchema`、`dataSourceIds`、`workspaceId`、`parentQuestionId` 同用。问答记录照常落库，答案只存摘要与分页信息，不重复存明细行。

实现：`lib/server/integrations/google-ads-detail-scope.ts`（入参 zod，纯）、`lib/server/integrations/google-ads-detail.ts`（读取器）。

#### Google Ads 明确日期报表

在现有 `ask` 上可传 `googleAdsReport: {customerId, campaignId, startDate, endDate}`。保留必填的 `question`。使用去连字符的 Google 客户号和单一系列编号。日期为 `YYYY-MM-DD`，以广告账户时区为准，首尾包含，最多 366 天。此分支可同时使用 `includeDailyChart`，禁止一并指定 `responseSchema`、`dataSourceIds`、`workspaceId` 或 `parentQuestionId`。已有 `responseSchema` 和 `structured.rows` 原样供 Decision 等调用方使用。

由服务管理员设置 `CAUSE_MCP_GOOGLE_ADS_REPORT_SOURCE_ID` 绑定一个已注册的 Google Ads 数据源。启用前核对该 MCP 服务的调用方及账户授权。连接器从绑定中读取客户和经理账户配置，入参客户 ID 必须匹配。没有配置或不匹配时通过 `ASK_FAILED` 返回，且不会查询 Google。

沿用问答记录和 Google Ads 只读报表模板。结果增加 `googleAdsReport`，包含 `scope`（原四项）、`currency`（ISO 币种）、`timeZone`（账户时区）和 `status`。

- `complete` 附 `totals: {spendMicros, impressions, clicks}`，均为十进制整数字符串，花费以账户币种微单位累加。
- `empty` 表示该范围成功返回零条记录。
- `incomplete` 表示数据分页或字段不齐，省略总计。账户或报表范围无法核对、上游失败和超时走 `ASK_FAILED`。

明细随原问答落库。指定 `includeDailyChart` 时，从同次完整结果投影 2 至 31 天的花费趋势，沿用 `dailyChart` 格式。同时返回可选的 `googleAdsDaily`（`{date, spendMicros, impressions, clicks}[]`），覆盖 1 至 31 天的明确报表范围。计量值使用与总计相同的十进制整数字符串，日期升序且唯一。Google 可能省略零活动日，按原样保留日期缺口。空结果、部分结果或超出展示窗口时省略该字段，完整总计的旧有接口继续适用。该字段复用同次查询，不触发新增调用或数据库迁移。

### deep_research

入参：`question`（必填，4～2000 字）、`depth`（`standard` 默认 / `deep`）、`sourceQuestionId`（来源问答，其结论注入研究背景）、`workspaceId`。

返回：

```json
{
  "questionId": "question_…", "taskId": "task_…", "status": "completed",
  "objective": "研究目标", "report": "Markdown 全文",
  "subQuestionCount": 4,
  "citations": [{ "no": 1, "title": "…", "url": "…" }],
  "elapsedMs": 240000
}
```

## 4. 运行与联调

```bash
# .env：应用变量照常（DATABASE_URL / MODEL_GATEWAY_* / AUTH_SECRET），另加 MCP 一节（见 .env.example）
CAUSE_MCP_API_KEY=$(openssl rand -hex 32)   # 写入 .env，勿提交

npm run mcp                                  # 监听 http://127.0.0.1:3101/mcp

# 冒烟（协议层，不触 DB/模型）
curl -s http://127.0.0.1:3101/health
curl -s -X POST http://127.0.0.1:3101/mcp \
  -H "authorization: Bearer $CAUSE_MCP_API_KEY" \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

dsh 侧接入：在 `pt-ai-dsh-stack` 根目录 `.env` 设

```bash
CAUSE_MCP_URL=http://127.0.0.1:3101/mcp
CAUSE_MCP_TOKEN=<与 CAUSE_MCP_API_KEY 同值>
# CAUSE_MCP_TIMEOUT_MS=900000   # 客户端单次工具调用超时，默认 15 分钟，须覆盖深研耗时
```

真实 `tools/call` 会创建问答/研究记录并调用模型网关（计费），联调时注意。

## 5. 代码与测试

| 文件 | 职责 |
|---|---|
| `mcp/config.ts` | MCP 专属环境变量 zod 校验（fail fast） |
| `mcp/auth.ts` | Bearer 恒定时间比较、服务身份 |
| `mcp/protocol.ts` | 工具入参形状与返回 payload 类型（纯 zod） |
| `mcp/tasks.ts` | 两个工具的业务实现与落库 |
| `mcp/call-log.ts` | 调用日志包装器（工具名/输入/输出/成败落 `mcp_call_logs`，故障不阻断业务） |
| `mcp/app.ts` | McpServer 装配（与传输解耦，可 InMemoryTransport 直连测试） |
| `mcp/server.ts` | streamable-http 入口（node:http，无状态） |
| `tests/mcp-service.test.ts` | env/鉴权/落库口径/协议装配/Google Ads 明细直查（不连 DB、模型、网络） |
| `tests/google-ads-detail.test.ts` | 明细直查入参校验、排序主键与迁移一致、分页与完整性口径 |
| `tests/mcp-call-log.test.ts` | 调用日志单测：成功/失败回写与日志故障不阻断业务 |

```bash
npx vitest run tests/mcp-service.test.ts
npm run typecheck
```

依赖：`@modelcontextprotocol/sdk`（已显式声明，^1.30.0）。

## 6. 已验证 / 待验证

- 已验证：单测 16 过；`tsc --noEmit` 无错误；本地启动后 `/health` 200、无令牌/错令牌 401、
  `initialize` 与 `tools/list` 正常（ask / deep_research，question 必填）。
- 待验证（需数据库与模型网关就绪）：真实 `tools/call ask` / `deep_research` 全链路、
  追问上下文注入、dsh 插件经子 agent 的端到端调用。