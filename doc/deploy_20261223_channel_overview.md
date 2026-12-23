# 发版说明：投放日报合并改版（渠道总体情况与详细数据）（2026-12-23）

原来的 Google Ads、Adjust 两份日报合并为一份「投放日报」。每位收件人依次收到三条消息，cron 不变：

1. **综述**：Total、Organic、GP包-Organic、Paid 昨日较前日的升降；Organic 与 Paid 下按安装、注册、首充说明升降原因，如「安装下降是因为 web 下降 4.0%」（只列与大类同方向的细分渠道，按增减数量排序，最多 3 个；百分比为该渠道自身较前日的升降；GP包-Organic 按应用包说明）。不再用大模型。
2. **总体情况图** `channel-overview-<日期>.png`：十行渠道分类，昨日、周环比、月环比。
3. **详细数据 PDF** `channel-detail-<日期>.pdf`：上方为本月每日安装、注册、首充折线图（Total 口径，对数刻度）；下方表格的表头与总体情况图相同，第一层 Paid、Organic、GP包-Organic（三个 GP 包的 Organic，不含在 Organic 内）、Total，第二层为 Paid 下六个渠道和「iOS」（不属于六个渠道的付费来源：iOS 自然量，另含极少量 GP 包其他付费），第三层为 network（Google Ads-H5 为 Campaign）。昨日安装不足 200 的子项（含 Google Ads-H5 的 Campaign）只隐藏不列出，Organic 下只列 web、apk（即 network 为 Organic 的部分，不含 GP 包），第一、二层始终显示，合计不变。

三者来自同一次取数（`loadChannelOverview`）：一条查询读 `adjust_daily_app_metrics`，一条读 Google Ads 事件表。

**报告订阅页**不再区分 Google Ads / Adjust，绑定即收到这份日报。原来只订其中一份的收件人，发版后也会收到合并后的日报；发版前请检查名单，不需要的停用或解绑。`report_subscriptions` 的 `google_report`、`adjust_report` 两列停用但保留，不涉及表结构变更。

「立即发送」改为先受理、后台发送：点击后按钮显示「已发送」且不可再点，「最近发送」列显示发送中及最终结果，失败时按钮恢复可点。`last_status` 新增取值 `sending`，不涉及表结构变更。

原 Google Ads 日报 PDF 不再发送，仍可本地生成：`npx tsx scripts/generate-daily-reports.ts --google`。

## 发版步骤

1. 执行迁移，新建表 `data.adjust_daily_app_metrics`（日 × 应用包 × 渠道）：

   ```bash
   npx prisma migrate deploy
   ```

2. 补数（只需一次，80 多天约 1 分钟；起始日须早于上月 1 号且覆盖近 60 天）：

   ```bash
   npx tsx scripts/sync-adjust-data.ts --days 90 --app-only
   ```

   之后由现有的 Adjust 每日同步自动写入。

3. 预览，不发送。图片与 PDF 写到 `.reports/`：

   ```bash
   npx tsx scripts/send-daily-reports.ts --dry-run
   ```

Lark 图片上传使用 `im:resource` 权限。若应用只开通了文件上传，请确认图片上传也可用。

## 出错时

- 截图或图片上传失败：跳过图片并记日志，综述与 PDF 照常发送。
- Adjust 或 Google Ads 所需日期缺数据：日报不生成，待发收件人当天都不发送、记为失败，日志中有补数命令；补数后重跑脚本即可。
- 渠道名单更新：修改 `lib/server/reports/adjust-channel-rules.ts`。
