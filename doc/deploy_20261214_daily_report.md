# 部署引导：每日数据报告 PDF + Lark 定时发送（2026-12-14）

本次新增「给 CEO 的每日数据报告」：每天生成 Google Ads、Adjust 两份 Gartner 风格 PDF，经 Lark 应用机器人私聊发送。收件人在管理页「报告订阅」（`/report-subscriptions`，侧边栏「管理」分组）绑定，每人可分别勾选两份报告，并支持「立即发送」。常规发版流程沿用 [deploy.md](./deploy.md) §4.1，本文只列增量步骤。

## 职责划分

| 系统 | 经 Lark 发什么 | Lark 代码 |
|---|---|---|
| Decision | 转化率**告警**（盯盘） | `pt-ai-decision/lib/server/integrations/lark.ts` |
| Cause | 数据分析**日报**（PDF） | `lib/server/integrations/lark.ts`（复制自 Decision，新增文件上传与文件消息） |

两边各持一份客户端、各自配置凭据，互不调用。可以共用同一个 Lark 应用，也可以给 Cause 单独建一个机器人；单独建应用时，日报和告警会分别出现在两个机器人会话里。

## 报告内容

统计截止日为昨天（UTC+8），统计周期为截止日往前 14 天，并与再往前 14 天对比。明细表以首充数变化为准，增幅超过 +20% 的行标绿，降幅超过 -20% 的行标红；最多列 15 行，其余合并为一行（合计不变）。

**Google Ads**（有花费数据）：

1. 运行中 Campaign 合计的安装、注册、首充日趋势折线图
2. 单个首充花费（总花费 ÷ 总首充数）日趋势折线图
3. 每个 Campaign 的安装、注册、首充、花费、单个首充花费明细表

**Adjust**（未接入成本数据，不展示花费与单个首充花费）：

1. 第 1 页：安装、注册、首充三张独立折线图（各自纵轴）
2. 第 2 页：每个渠道（network）的安装、注册、首充明细表

| 报告 | 数据范围 |
|---|---|
| Google Ads | 近 14 天有数据、且最新状态为 ENABLED 的 Campaign；转化取「所有转化」口径（动作映射见 `google-ads-daily-report.ts` 的 `REPORT_EVENT_MAP`） |
| Adjust | `adjust_daily_metrics`（全量 network）中排除名称包含「google」的渠道（忽略大小写），其余**按渠道（network）汇总**；近 14 天有数据即视为运行中 |

两份报告第 1 页统计周期下方都有一段约 100 字的**报告综述**，突出最值得关注的 2–3 个数据变化。每次生成报告时经统一模型网关（`MODEL_GATEWAY_*`，与问答共用）请求大模型生成：输入为规则事实（总体指标与变化、近 7 天趋势、首充贡献集中度、±20% 增减、有花费零首充）与明细行，综述中出现的每个数字都必须原样出自输入，否则判为不合格。

大模型调用失败、超过 60 秒或两次输出都不合格时，自动改用**规则兜底**（总体指标与变化一句话），报告与发送不受影响；兜底原因会打印在日志里（`… 综述：规则兜底（原因）`）。每份报告多一次模型调用，生成时间增加约 20–30 秒。

每位收件人按订阅的报告逐份收到：**Google Ads 综述文字 → `google-ads-daily-<日期>.pdf`**，**Adjust 综述文字 → `adjust-daily-<日期>.pdf`**。综述文字与 PDF 第 1 页一致。

## 变更文件

- Adjust 同步：`lib/server/integrations/adjust-sync.ts` 取消 `decision.campaigns` 白名单，改为全量 network 同步（`scripts/init-adjust-online.sh` 说明同步更新）
- 报告：`lib/server/reports/`（`daily-report-core.ts` 通用内核与版式、`google-ads-daily-report.ts`、`adjust-daily-report.ts`、`svg-line-chart.ts`、`pdf.ts`、`daily-report-delivery.ts` 投递、`report-subscriptions.ts` 按订阅投递）
- 订阅：`prisma/schema.prisma` 新增 `ReportSubscription`，迁移 `prisma/migrations/20261214100000_report_subscriptions/`（新表 `cause.report_subscriptions`）
- 管理页：`app/(dashboard)/report-subscriptions/`，侧边栏 `sidebar.tsx`；接口 `app/api/v1/report-subscriptions/`（`GET`/`POST` 列表与绑定、`[id]` `PATCH`/`DELETE`、`send` `POST` 立即发送）
- Lark：`lib/server/integrations/lark.ts`；`ApiError` 移到 `lib/server/api-error.ts`，`api-runtime.ts` 原样转出，原有导入路径不变
- 脚本：`scripts/generate-daily-reports.ts`（只生成 PDF）、`scripts/send-daily-reports.ts`（生成后发送，供 cron 调用）
- 配置：`lib/env.ts`、`.env.example`（新增 `LARK_REPORT_ENABLED` / `LARK_APP_ID` / `LARK_APP_SECRET`）
- 镜像：`Dockerfile` 安装 Playwright Chromium 和 `fonts-noto-cjk`（中文字体）
- 测试：`tests/daily-reports.test.ts`、`tests/daily-report-delivery.test.ts`、`tests/report-subscriptions-api.test.ts`、`tests/lark-client.test.ts`、`tests/env-auth.test.ts`

## 上线步骤

### 1. Lark 应用（开发者后台）

开通以下应用身份权限，然后发布新版本：

| 权限 | 用途 |
|---|---|
| `im:message:send_as_bot` | 以机器人身份发消息 |
| `im:resource` | 上传 PDF（`POST /im/v1/files`） |
| `contact:user.id:readonly` | 按邮箱换取 open_id |
| `contact:contact.base:readonly` + `contact:user.employee:readonly` | 仅当收件人用企业邮箱时需要 |

同时要把收件人（CEO 等）加入应用的可用范围（Availability）。收件人用企业邮箱时，还要把他们加入通讯录数据范围。

### 2. 环境变量（`/srv/cause/.env`）

```bash
LARK_REPORT_ENABLED=true
LARK_APP_ID=cli_xxx
LARK_APP_SECRET=xxx
```

- `LARK_REPORT_ENABLED` 只控制每日定时发送；`LARK_REPORT_ENABLED=true` 时必须配置 `LARK_APP_ID` 和 `LARK_APP_SECRET`，否则应用启动时报错（fail fast）。
- 管理页「立即发送」只需要两项凭据，不受开关影响；未配置凭据时页面会提示，发送按钮不可用。
- 收件人不再写在环境变量里，统一在管理页绑定。

### 3. 重建镜像与迁移

`Dockerfile` 新增了 Chromium 和中文字体，必须重新 build。镜像会增大约 400MB，首次构建多出几分钟。

新表 `report_subscriptions` 由发版流程中的 `npx prisma migrate deploy` 创建（迁移 `20261214100000_report_subscriptions`，`CREATE TABLE IF NOT EXISTS`，可重复执行）。

### 4. Adjust 全量回补

Adjust 同步原先只落 `decision.campaigns` 白名单内的计划（全是 Google Ads 计划），Adjust 日报排除 Google 后几乎为空。改为全量 network 后，需要回补历史（单日约 9,000 行、20–30 秒，按天幂等 upsert，无需 reset）：

```bash
docker compose exec app npx tsx scripts/sync-adjust-data.ts --from 2026-10-01 --to <昨天>
```

每日增量 cron（`--days 3`）不用改，自动按全量同步。

### 5. 绑定收件人

打开 `/report-subscriptions`，输入企业邮箱、勾选 Google Ads / Adjust 报告后点「绑定」。每行可随时修改订阅的报告，「每日定时发送」取消勾选即暂停该邮箱的定时发送（仍可单独立即发送）。

### 6. 联调：先只发给自己

```bash
docker compose exec app npx tsx scripts/send-daily-reports.ts --dry-run
docker compose exec app npx tsx scripts/send-daily-reports.ts --to me@company.com
```

`--dry-run` 只在 `.reports/` 生成 PDF 并打印两条综述文字（标明「大模型生成」或「规则兜底」及原因），用来检查中文字体和排版。`--to` 只发给指定邮箱（两份报告都发，不读写订阅表），不受 `LARK_REPORT_ENABLED` 开关限制。

也可以在管理页先只绑定自己的邮箱，点该行的「立即发送」。立即发送与定时发送走同一条链路，会忽略「当天已发送」标记强制重发，结果回写在「最近发送」列（失败时显示错误码）。一次发送需要生成 PDF，通常 5～20 秒。

### 7. cron

把发送任务排在两个数据同步之后：

```cron
0  10 * * * <现有 Google Ads 同步>
0  10 * * * <现有 Adjust 同步>
30 10 * * * cd /srv/cause && docker compose exec -T app npx tsx scripts/send-daily-reports.ts >> /var/log/cause-daily-report.log 2>&1
```

## 幂等与重试

- 定时发送的收件人为管理页中「每日定时发送」已启用的订阅。
- 发送成功后，在 `.deliveries/lark-reports/<日期>/` 下落标记文件（该目录已持久化）。同一天重跑时会跳过已送达的收件人；用 `--force` 或管理页「立即发送」强制重发。
- 可重试错误（网络、限流、5xx）每条消息最多尝试 3 次，重试复用同一个 uuid，Lark 在 1 小时内会自动去重。不可重试错误（收件人找不到、缺权限）会直接失败，并在日志中给出错误码。
- 单个收件人失败不影响其他收件人。只要有失败，脚本就以退出码 1 结束，便于告警。

## 验收

- ① `--dry-run` 生成的两份 PDF 中文显示正常，各 2 页
- ② 管理页绑定自己的邮箱，只勾 Adjust，点「立即发送」：先收到 1 条 Adjust 综述文字，再收到 1 个 Adjust PDF，PDF 能在 Lark 内直接打开；「最近发送」显示「已发送」
- ③ 再勾上 Google Ads，执行 `send-daily-reports.ts`（定时入口）：日志显示该邮箱「已发送过，跳过」（同日标记生效）
- ④ 次日 10:30 后，CEO 收到当天的日报

## 回滚

删掉 cron 行或设 `LARK_REPORT_ENABLED=false`，即停止定时发送，其余功能不受影响；单个收件人可在管理页停用或解绑。镜像回退到上一版本也可以；`report_subscriptions` 表可保留，旧版本不读取它。
