# 发版说明：投放日报合并改版（渠道总体情况与详细数据）（2026-12-23，12-24 更新）

原来的 Google Ads、Adjust 两份日报合并为一份「投放日报」。六个项目各一份，每份三条消息，cron 不变：

1. **综述**：大模型成文，分昨日增长、昨日下降、本周重点关注、本周增长，有重大变化时加月度趋势，规则见下文「综述生成」。
2. **总体情况图** `<项目>-channel-overview-<日期>.png`：十一行渠道分类（Paid 及其下 OEM、DSP、FB、TT、Google Ads-H5、Google Ads-App、iOS，Organic，GP包-Organic，Total），昨日、周环比、月环比。归类依据《最新PT渠道匹配规则.xlsx》（12-24 版）。
3. **详细数据 PDF** `<项目>-channel-detail-<日期>.pdf`：上方为本月每日安装、注册、首充折线图（Total 口径，对数刻度）；下方表格的表头与总体情况图相同，第一层 Paid、Organic、GP包-Organic（三个 GP 包的 Organic，不含在 Organic 内）、Total，第二层为 Paid 下七个渠道（iOS 为 iOS 自然量，另含极少量 GP 包其他付费来源），第三层为 network（Google Ads-H5 为 Campaign）。昨日安装不足 200 的子项（含 Google Ads-H5 的 Campaign）只隐藏不列出，Organic 下只列 web、apk（即 network 为 Organic 的部分，不含 GP 包），第一、二层始终显示，合计不变。

三者来自同一次取数（`loadChannelOverview`）：一条查询读 `adjust_daily_app_metrics`，一条读 Google Ads 事件表（只取该项目的客户账号）。

## 综述生成

程序按规则选出要写的渠道和数字，大模型（`MODEL_GATEWAY_*` 配置的默认模型）只负责成文，见 `lib/server/reports/overview-summary.ts`。

- **以首存为主**（即图与 PDF 中的首充）。昨日增减 ≥20 且涨跌幅 ≥10%，或增减 ≥50 的渠道才写，按增减数量排序，每个板块最多 4 个渠道。安装、注册变化达 30% 而首存没有同向变化时才补充。
- **子渠道**：每个渠道最多 4 个。OEM 按厂商合并广告、自然量和导入设备；Google Ads-H5 与 iOS 不下钻。
- **小基数**：上期不足 30，或涨幅达到 10 倍，只写增减数量，不写百分比。
- **周环比**：增减 ≥20 且涨跌幅 ≥10%。整体下降但有子渠道增长的，在增长板块注明。
- **月环比**：涨跌幅 ≥50%，且增减达到上月同期总首存的 5%，最多 2 个。
- **核对**：模型输出逐行核对渠道、顺序、数字和涨跌幅，不符则重写，最多 3 次、共 90 秒；仍不合格或模型不可用时，用同样格式的规则版发送，日志有提示。

## 按项目发送

- PT Gaming、Nustar、Okada、FBM、Hann、NWR 各是一个独立任务，依次执行，各自取数、发送和去重。一个项目失败不影响其他项目，重跑只补发失败的。
- 综述、图片和 PDF 的标题、PDF 页脚、文件名都带项目名。
- 管理页「报告订阅」中，每个收件人可勾选接收哪些项目，至少一个。**存量收件人默认只收 PT Gaming**，需要其他项目的在页面上勾选。
- Google Ads-H5 都取 Google Ads 后台，按项目取各自的客户账号和注册、首充动作，对应关系见 [doc/sync.md](sync.md) 3.1。Adjust 侧的 H5 不计入。只取服务端回传的动作，不取网页埋点的同类动作。
- 除 PT Gaming 外，H5 不计安装。Okada Play 目前没有投放，不显示 Google Ads-H5 一行，开始投放后自动出现。
- 某项目此前有 H5 数据而昨日没有时，日报照常发送，综述不分析 H5 并注明昨日数据未取到，日志提示核对；所有账号当天都没有数据则视为未同步，不生成日报。
- 这五个项目没有渠道规则表，参照 PT 规则按应用包和 network 名称归类，见 `lib/server/reports/project-channel-rules.ts`。没有数据的渠道不显示；Organic 下按应用包列出。

**报告订阅页**不再区分 Google Ads / Adjust，绑定即收到这份日报。原来只订其中一份的收件人，发版后也会收到合并后的日报；发版前请检查名单，不需要的停用或解绑。`report_subscriptions` 的 `google_report`、`adjust_report` 两列停用但保留，不涉及表结构变更。

「立即发送」改为先受理、后台发送：点击后按钮显示「已发送」且不可再点，「最近发送」列显示发送中及最终结果，失败时按钮恢复可点。`last_status` 新增取值 `sending`，不涉及表结构变更。

原 Google Ads 日报 PDF 不再发送，仍可本地生成：`npx tsx scripts/generate-daily-reports.ts --google`。

## Adjust 同步：六个项目与首次归因

- **六个项目**：同步范围从 PlayMate 一个账户扩大到三个账户，`data.adjust_daily_metrics` 与 `data.adjust_daily_app_metrics` 都增加 `project` 列并纳入主键，取值 `PT Gaming`、`Nustar`、`Okada`、`FBM`、`Hann`、`NWR`。现有 `ADJUST_API_TOKEN` 不用换。
- **首次归因**：注册、首充等事件改按首次归因统计，与 Adjust 管理端一致；安装数不变。改前发出的日报与改后同一天的数字会有差异（12 月 PT Gaming 首充：DSP 约 -11%，iOS 约 +17%，Total 约 +1%）。
- `/api/v1/daily-metrics` 只取 `PT Gaming`，投放日报按项目分别取。**直接写 SQL 查这两张表的地方必须加 `project` 条件**，否则是六个项目的合计。

## 发版步骤

见 [deploy20261224.md](./deploy20261224.md)，含迁移、Adjust 历史重拉、Google Ads 账号登记与分批回补、回滚。

Lark 图片上传使用 `im:resource` 权限。若应用只开通了文件上传，请确认图片上传也可用。

## 出错时

- 截图或图片上传失败：跳过图片并记日志，综述与 PDF 照常发送。
- Adjust 或 Google Ads 所需日期缺数据：该项目的日报不生成，待发收件人记为失败（管理页注明是哪个项目），其他项目照常发送，日志中有补数命令；补数后重跑脚本即可。
- 渠道名单更新：PT Gaming 改 `lib/server/reports/adjust-channel-rules.ts`，其他项目改 `project-channel-rules.ts`。
