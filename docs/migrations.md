# 数据库迁移

数据库版本记在 SQLite 的 `user_version` 里。`server/schema.js` 是第 1 版，之后每一版是 `server/migrations.js` 里的一步。服务启动时（`openDb`）自动按版本逐级执行：

- 每一步和版本号的修改在同一个事务里，要么整步完成，要么什么都没变；
- 每一步先检查再改（列或表已存在就跳过），重复执行不会出错；
- 有数据的数据库文件在第一步之前用 `VACUUM INTO` 复制到同目录的 `backups/`，文件名带原版本号和时间；
- 重建表时先把旧行全部复制过去，不删数据。

数据库文件和备份都在 `data/` 下，不进 git。

## 怎么迁移

先在副本上跑，看前后对比，再迁真实库：

```bash
# 1. 副本：复制一份再迁移，原文件不动
node scripts/migrate-db.js --db data/kol-agent.db --copy-to data/migration-test/kol-agent.db

# 2. 确认无误后，停掉服务，迁移真实库（自动备份到 data/backups/）
node scripts/migrate-db.js --db data/kol-agent.db
```

脚本打印每张表迁移前后的行数，并检查五件事：版本是最新的、每天的配额合计不变、ROI 用到的合作合计不变、没有表少了行、备份文件打开后和迁移前一模一样（恢复演练）。任何一项不通过，退出码为 2。

服务启动时（`npm start`）也会迁移，效果相同，只是不打印对比。**备份写不出来时不迁移，服务直接启动失败**，数据库保持原来的版本。

## 从备份恢复

备份是 `backups/` 下的 `<库名>-v<迁移前版本>-<时间>-<随机>.db`，是一个完整的 SQLite 文件。

1. 停掉服务。
2. 把当前的库挪开（不要直接删，万一要对比），连同 `-wal`、`-shm` 两个文件：

   ```powershell
   cd data
   mkdir replaced -Force
   Move-Item kol-agent.db, kol-agent.db-wal, kol-agent.db-shm replaced\ -ErrorAction SilentlyContinue
   ```

3. 把备份复制成库文件：

   ```powershell
   Copy-Item backups\kol-agent-v1-<时间>-<随机>.db kol-agent.db
   ```

4. 检查版本和行数（不迁移，只读）：

   ```powershell
   cd ..
   node scripts/migrate-db.js --db data/kol-agent.db --counts
   ```

   版本应为备份文件名里的版本，行数应和迁移脚本打印的「迁移前」一列一致。

5. 用和这个版本对应的代码启动服务。如果用新代码启动，它会再迁移一次（并再备份一次）。

## 第 2 版：ROI 反哺的数据血缘

| 表 | 改动 | 历史数据怎么处理 |
|---|---|---|
| `channels` | 新增 `found_keyword`、`found_run_id`、`found_at`、`arm` | `arm` 全部填 `legacy`；`found_at` = 原 `created_at`；`found_run_id` 取自发现它的那次搜索；`found_keyword` 只在旧的 `found_by` 记了关键词（「词 [PK]」）时填，旧版只写了 `search` 的留空 |
| `search_hits` | 主键加上 `keyword`、`market`：每个词每次命中一行 | 重建表，原有行全部保留；只有首次发现那次能知道关键词，其余为空字符串 |
| `quota_ledger` | 从每天一行改为每次 API 调用一行：日期、时间、市场、关键词、接口、单位数、run_id | 每天按 `by_endpoint` 拆成每个接口一行（`legacy = 1`），对不上的部分记为 `unknown`，每天合计不变 |
| `score_history` | 新表，只追加：每次打分的完整模型输入、输入哈希、原始输出、版本、分组 | 每个已有的评分补一行（`backfilled = 1`），输入为空 |
| `fx_rates` | 新表：币种、生效日期、汇率；改汇率时新增一行 | 当前汇率作为 2000-01-01 起生效的一行，历史换算结果不变 |
| `deals` | 新增 `excluded`、`excluded_reason`、`tier_at_signing` | `excluded` 全部为 0；`tier_at_signing` 用关联频道当前的档位代替 |
| `keyword_changes` | 新表：每次增删关键词一行，可撤销 | 空表 |
| `settings.agent` | 关键词改为每个市场一份固定词表和一份 Agent 词表 | 原来的关键词列表归到当时选中市场的固定词表，其他市场用默认词表 |

另外：

- `scores` 不变，仍然每个频道一行，存当前生效的分数，读取它的地方不用改。
- 导入时被「每用户成本过高」规则剔除的合作，从现在起写进 `deals`，标为 `excluded = 1`。所有现有查询都过滤掉它们，所以 ROI 页面上的数字不变。
- 新增设置项「每日 YouTube 配额上限」，默认 8,000，按太平洋时间零点重置。它比 API 配额低时，以它为准。
- 新增设置项「每次运行的配额」，默认 1,000。目前只保存，从关键词 Agent 那一阶段开始执行。

## 第 3 版：超出上限的频道进待处理队列，配额账本记录 key

| 表 | 改动 | 历史数据怎么处理 |
|---|---|---|
| `channels` | 新增 `queued_at`：频道在待处理队列里等待时有值（Agent 运行搜到、但超出本次 `max_new` 的新频道） | 全部为空：迁移前超出上限的频道没有入库，没有可补的 |
| `channels` | 新增 `processed_run_id`：对它做了找联系方式、打分、写草稿的那次运行 | 有 `found_run_id` 的填 `found_run_id`（以前一次运行只处理它自己入库的频道），其余为空 |
| `quota_ledger` | 新增 `key_id`：这次调用用的是哪个 key。设了 `YOUTUBE_KEY_LABEL` 就记它（比如 Google Cloud 项目名），没设就记 key 的 SHA-256 前 8 位（`key:xxxxxxxx`），不记 key 本身 | 全部为空，统计时显示为 `unknown` |

另外：

- 迁移只加列和索引，不改、不删任何行；迁移前照常自动备份。
- Agent 运行从这一版起不再丢弃搜到的新频道：全部入库，记好关键词、分组（arm）和 run_id。`max_new` 只限制本次运行进入找联系方式、打分、写草稿这几步的数量，超出的进队列；下次同市场的运行先处理队列（最早入队的先处理），再处理自己新搜到的。手动搜索（发现页）不受影响。
- 每日配额检查仍然按当天所有行合计，不分 key，是更严格的口径；按 key 分开的用量在 `quota.status().byKey` 里。

## 第 4 版：Agent 搜索按页往下翻

| 表 | 改动 | 历史数据怎么处理 |
|---|---|---|
| `search_cursors`（新表） | 每个（市场，关键词）一行：下次搜索取第几页（`page`）和 YouTube 给的该页 token（`page_token`），以及最后一次前移它的运行（`run_id`）。关键词按小写、合并空格后保存 | 空表：没有游标的词从第 1 页开始 |
| `quota_ledger` | 新增 `page`：这次 search.list 取的是第几页（1 = 第一页） | 全部为空。以前的搜索都只取第一页，统计时按第 1 页算 |

另外：

- 迁移只加表和列，不改、不删任何行；迁移前照常自动备份。
- Agent 运行的所有搜索（固定组、Agent 组，Agent 关闭时的整表搜索）都从游标指向的那一页取。游标只在这一页的 `search_hits` 写入时前移，两者在同一个事务里：搜索成功、但入库前运行失败，游标不动，下次再取同一页。最后一页（没有下一页的 token）之后回到第 1 页。YouTube 不认存下的 token 时，游标重置到第 1 页（这次的 100 配额不重试）。
- 发现页的手动搜索不受影响：只取第一页，不读也不写游标。
- 关键词的收益按（关键词，页）统计：只计入搜索步骤已经把命中写入库的运行。饱和判断改成"最近两次搜索是两个不同的页、R0 都是 0"，同一页搜两次（比如迁移前两次都取第一页）不算饱和。
- 因饱和下线的词，过了冷却期（Agent 设置 `saturation_cooldown_days`，默认 30 天）重新成为候选，游标在下线时已重置，所以从第 1 页开始。因实质重复或被人、被模型下线的词没有冷却期。
- 回滚到第 3 版：用迁移前的备份恢复即可（见上文"从备份恢复"）。第 3 版的代码不读 `search_cursors` 和 `quota_ledger.page`，留着也不影响。

## 第 5 版：评分提案

| 表 | 改动 | 历史数据怎么处理 |
|---|---|---|
| `scoring_proposals`（新表） | 每个提案一行：新版本号、基于哪个版本、标题、理由、完整的系统提示词、用哪个消息构造（`builder`，代码里的白名单）、提出者（人 / Agent）、Agent 读过的校准报告、状态、回测报告、对照组比例、实验 id、批准 / 上线 / 回滚的时间 | 空表 |
| `scoring_proposal_events`（新表） | 提案的每次状态变化：从哪个状态到哪个状态、谁（人 / Agent / 代码）、什么时候、备注 | 空表 |
| `score_history` | 新增 `experiment_id`：这次打分属于哪个实验。组别写在已有的 `arm` 列里（`control` / `treatment`） | 全部为空：迁移前没有实验 |

另外：

- 迁移只加表和列，不改、不删任何行；迁移前照常自动备份。
- 当前生效的版本和进行中的实验存在 `settings` 的 `scoring` 项里；没有这一项时，生效版本是代码内置的 `offerwall-fit-v3`，行为和迁移前完全一样。
- 状态流转：`draft → backtested → approved | rejected → active → rolled_back`。批准、拒绝、回滚只接受人的操作（登录后的页面请求），代码会拒绝其他来源。批准即上线，同时保留对照组（默认 50%）继续用旧版本；同一时间只能有一个实验。
- 回滚到第 4 版：先在评分提案页把在线的版本回滚（恢复 `offerwall-fit-v3`），再用迁移前的备份恢复。第 4 版的代码不读这些新表和新列。

## 第 5 版之后：回复同步记录、噪声底线、模型不可用（表结构不变）

`user_version` 仍是 5，不需要运行迁移脚本，旧数据一行都不改。

- `settings` 新增一项 `reply_sync`：回复同步每次完整读完一个发件邮箱，就记下时间（`ok_at`）、读到的邮件数、回复数、退信数；失败时记下 `error_at` 和错误，`ok_at` 保留上一次成功的时间。没有这一项时，回测用库里最新的一条发信或回复时间当作回复记录的截止时间。
- 回测报告（存在 `scoring_proposals.backtest`）新增：`agreement.kappa` / `chance_agreement`、`noise`（噪声底线）、`errors.noise`、`llm_unavailable`、`replies_observed_until` / `replies_observed_source`、`population.inputs_refresh_unknown` / `inputs_not_refreshed`。旧报告没有这些字段，页面和脚本照常显示，能否批准的判断也照旧。
- `agent_runs.status` 多了一个值 `llm_unavailable`。

## 第 5 版之后：回复同步和回复数据标记（表结构不变）

`user_version` 仍是 5，不需要运行迁移脚本，旧数据一行都不改。

- `settings.reply_sync` 每个账号多记 `first_ok_at`（第一次完整同步成功）和 `markets`（这个账号读的是哪几个国家的邮箱）。
- 分析结果里每个漏斗多了 `reply_before`（10 月 28 日之前发出的邮件的回复率）、`reply_verified`（经我们自己的回复同步核实的回复率）和 `reply_unverified`（未核实的邮件数）；`reply` 仍是全部邮件的回复率。顶层多一项 `reply_verification`。回测报告多了 `sent_before`、`sent_verified`、`reply_by_tier_before`、`tier_gap`、`tier_gap_before`、`gap_vs_current`、`gap_vs_current_before`、`channel_scores`。
- 分析设置可以加 `reply_compare_before`（默认 `2026-10-28`）。
- 曾经加过的设置项 `reply_completeness`（按突变点推断的完整时间段）已经撤回，正式库里的这一项已删除（删除前做了备份）。
- **行为变化**：回复同步默认关闭（`REPLY_SYNC_ENABLED=true` 才开）；读"所有邮件"（SPECIAL-USE `All`），不再只读收件箱；不再有 30 天回溯上限。`.env` 新增 `REPLY_GMAIL_<PK|IN|BD>_USER` / `_PASS`，只用来读回复。

## 第 5 版之后：一个 Gmail 读所有市场的回复（表结构不变）

`user_version` 仍是 5，不需要运行迁移脚本，旧数据一行都不改。

- `.env` 新增 `REPLY_GMAIL_USER` / `REPLY_GMAIL_PASS`：一个 Gmail 读三个市场的回复，按博主地址匹配。`settings.reply_sync` 里它的键是 `inbox`，`markets` 是三个市场。
- 已经填在 `REPLY_GMAIL_PK_USER` / `_PASS` 里、其实三个市场共用的邮箱，改名为 `REPLY_GMAIL_USER` / `_PASS` 即可。按国家分开的键仍然可用，只负责该国。
- 回滚到之前的代码：`REPLY_GMAIL_USER` 不会被读取，要把它改回某个国家的键。

## 第 5 版之后：提案状态"暂缓"（表结构不变）

`scoring_proposals.status` 多了一个值 `deferred`（暂缓）。这一列没有约束，不需要迁移。回滚到之前的代码：它不认识这个状态，页面上显示原始值，这个提案在旧代码里不能再做任何操作，要先用新代码恢复或拒绝。

## 第 6 版：模型调用按前缀缓存命中分开计费

DeepSeek 会自动缓存提示词的前缀，命中缓存的输入 token 价格低得多。这一版把命中和未命中分开记账。

- `llm_ledger` 新增两列：`cache_hit_tokens`（命中前缀缓存的输入 token）、`cache_miss_tokens`（其余输入 token）。旧行这两列为 NULL（当时没有记录），`cost_usd` 不变，月度花费和上限照旧按 `cost_usd` 累计。
- 只加列，不改、不删任何行。打开数据库时自动迁移，迁移前自动备份；正式库按"怎么迁移"一节，先用 `scripts/migrate-db.js` 在副本上试。
- `.env` 新增 `LLM_PRICE_INPUT_CACHE_HIT`（美分 / 百万 token）。不填时命中也按普通输入价计，只会多算、不会少算。`LLM_MONTHLY_CAP_USD` 的示例值改为 3。
- **行为变化**（不涉及表结构）：
  - 发信暂停的市场，Agent 运行跳过"写邮件"这一步，不调用模型；频道保留，市场开启后可在邮件外联页补写。
  - 写邮件的提示词把固定说明放在最前面，市场、收款方式、档位语气放在最后，让不同博主的调用共用同一段前缀。
  - 运行记录里打分和写邮件两步多了 `input_tokens`、`cache_hit_tokens`，页面显示缓存命中率。
- 回滚到之前的代码：旧代码不认识这两列，但读写都不受影响（插入时不填这两列）。数据库不用降级。

## 第 6 版之后：同一个收件邮箱只发一封（表结构不变）

`user_version` 仍是 6，不需要运行迁移脚本，旧数据一行都不改。

- 排队发送时，收件地址（忽略大小写和首尾空格）已经有一封发送成功（`sent_at` 有值，或状态为 `sent` / `replied`）的邮件，这封草稿就跳过，仍是草稿；同一批里、或已在发送队列里的同一地址只排一封。接口 `/outreach/send` 的返回多了 `skipped_duplicates` 和 `skipped`。
- 邮件外联页的草稿上标"不发送：这个邮箱已经发过一封（日期）"。这个标记每次打开页面时现算，不写进数据库，所以编辑草稿也不会把它清掉。
- Agent 的写邮件一步不再给已发过的地址写草稿，运行记录里 `not_drafted.already_emailed` 是跳过的个数。
- 发信队列（`send-queue.js`）没有改。

## 第 6 版之后：当天手动跑完的市场，定时任务不再重复跑（表结构不变）

不需要迁移。定时任务每天给每个市场跑一次；现在同一个 UTC 日里，这个市场如果已经有一次手动运行跑完（状态 `done`），定时任务当天就跳过它。手动运行失败或因模型不可用停下的，不算。

## 第 6 版之后：回复数据来源改为"旧邮箱记录 / 已同步核实"（表结构不变）

`user_version` 仍是 6，不需要运行迁移脚本，旧数据一行都不改。来源每次现算，不写进数据库。

- `reply_unverified` 这个标签不再使用。没有本应用 SMTP 消息 id（`smtp_message_id`）的已发邮件是旧邮箱记录（`legacy_mailbox`，经运营本人确认）；本应用发出、回复同步读到的是 `synced`；7 天窗口还没读满的是 `awaiting_sync`。
- 回复率的算法不变，一直是全部邮件。分析结果里每个漏斗的 `reply_verified`、`reply_unverified` 换成 `reply_sources`（各来源的邮件数）；回测报告里的 `sent_verified` 换成 `sent_legacy` 和 `sent_synced`。旧报告照常显示。
- 邮件外联页的"为 N 位达人写邮件"只算发信已开启的市场，并且不再挡住发送按钮；每批不超过 3 封时，按钮下面写明这次发给谁。

## 第 7 版：草稿审核标记，各市场单独的联系人

- `drafts` 新增一列 `approved_at`：人在页面上标"审核通过"的时间。旧行全部为 NULL（未审核），不改、不删任何行；迁移前自动备份。模型重写草稿时清空；人改过并保存的草稿算已审核。
- 邮件外联设置新增两项，都不需要迁移：
  - `contacts_by_market`：每个市场自己的联系人（姓名、签名、WhatsApp、Telegram、发件人显示名）。没设的市场为 `null`，沿用默认联系人；设了就整套按填的用，留空的项不写进邮件，不会用默认联系人补上。邮箱地址不变。
  - `require_review`（默认关；后来改成按市场，见文末）：打开后，只有已审核的草稿才能排队发送；已审核的草稿也不会被"重写草稿"改掉。
- 有自己联系人的市场，草稿里如果出现别的 WhatsApp 号码、别的 Telegram、默认联系人的名字，或者缺少本市场的号码，页面标"联系方式不是这个国家的"，不能排队发送。
- 已经写好的草稿用 `scripts/update-draft-contacts.js` 换联系方式：不调用模型，只换签名块和正文里的"WhatsApp or Telegram"；默认只预览，加 `--apply` 才写入，写入前备份。
- 发信队列只多传一个发件人显示名，其他不变。
- 回滚到之前的代码：新列和新设置不会被读取，但旧代码会用默认联系人，也不检查审核标记；回滚前要先暂停已开启的市场。

## 第 8 版　合作决策

保存候选证据和复核历史、P3 试投批次、签约与最终结算记录以及推荐权重版本。已有市场的外联配置保持不变。

## 第 9 版　周度反馈和成本风控

- `cost_rules` 按市场、投放目标保存月预算、单位成本上限和组内最少博主数。迁移不预填业务额度。
- `cost_holds` 保存异常分组、触发证据和恢复原因。同一分组只允许一个未解除的暂停事件。
- `policy_notices` 保存分级事件和投递状态。Lark 默认关闭。凭据不入库。
- `placements` 新增累计费用、反馈和推广视频三个可空字段。已有合作不回填联系来源或评分实验。完整使用流程见[合作决策](creator-decisions.md)。

## 通用邮箱过滤（不改表结构）

- `customercare@`、`support@`、`info@`、`help@`、`noreply@`、`no-reply@` 这类通用邮箱不再当作博主邮箱，另存在联系方式的 `generic_emails` 里。只看 @ 前面的完整名字：`info.creator@` 仍算博主自己的。
- 只找到通用邮箱的博主，页面标"通用邮箱，需人工找联系方式"，不写草稿；之前写好的草稿也不能排队发送。操作者手动填的地址不受限制。
- 旧数据不会自动改。旧记录里的通用邮箱在读取时同样会被跳过。

## 自动发送前的四道检查（不改表结构）

- **提到的视频必须存在**：草稿里用引号引用的视频标题，要能在该频道的 `recent_titles` 里找到（忽略大小写、空格和标点，允许部分匹配）；没加引号、但提到"提现 / 收款证明视频"而标题里没有的，同样处理。找不到就标 `unverified_title`，不自动发送。标题为空的频道，任何引用都算找不到。
- **崩溃后不重发**：卡在 `sending` 超过 15 分钟的邮件改为新状态 `needs_check`（以前改回 `scheduled`）。它可能已经发出，所以不再自动发送，它的地址也不会再收到第二封，并计入当天上限。操作者在页面上确认后，变为 `sent` 或 `draft`。
- SMTP 确认接收后，写库失败只重试本地写入一次。仍失败时保留发送记录，按崩溃恢复流程核查。SMTP 连接中断且结果未知时直接进入 `needs_check`。明确拒收或确定在提交前失败的邮件才可自动重试。发件账号不可用则直接报告失败。
- **退信自动停发**：同一市场在同一个 UTC 日内有 2 封不同的邮件退信，就移出 `send_markets`，已排队的退回草稿，原因记在外联设置的 `auto_paused` 里，页面顶部提示。人工恢复该市场后提示消失。
- **只有一个服务进程**：端口被占用时，第二个进程在启动任何后台任务之前就退出。
- 没有自动跟进：每位博主最多收到一封邮件。
- 新增"当日发送摘要"（`GET /api/outreach/daily-summary`）：从已发送的邮件现算，不另外存储。
- 回滚到之前的代码：旧代码不认识 `needs_check`，这些邮件不会被发送，但页面上没有说明；回滚前先处理完。
- 旧草稿用 `scripts/recheck-drafts.js` 按新规则重查；默认只看，加 `--apply` 才把结果存到草稿上。
- Windows 计划任务：`scripts/windows/install-tasks.ps1`（每 5 分钟检查服务、每天 11:50 唤醒），`-Remove` 卸载。

## 自动发送与审核改为按市场设置（不改表结构）

- 外联设置里的 `auto_send` / `require_review`（所有市场共用一个开关）改为 `auto_send_by_market` / `require_review_by_market`，例如 `{"IN": true}`。没写到的市场按谨慎的一侧算：不自动发送、必须审核。
- 旧的共用开关只算给当时允许发送的市场；其他市场一律"不自动发送、必须审核"。第一次保存设置时写成按市场的值，同时把旧开关改成谨慎的一侧（`auto_send: false`、`require_review: true`），这样回滚到旧代码也不会自动发送。
- 某个市场改为"必须审核"时，它已排队但没审核过的邮件退回草稿。
- 接口不再接受旧的共用开关（返回 `PER_MARKET_ONLY`）。
- **疑似地址笔误**：`gmail.co`、`gmial.com`、`gmai.com` 这类域名（`gmail.` 后面不是 `com`，或与 Gmail、Yahoo、Hotmail、Outlook、iCloud 只差一个字母）不自动改正、不写草稿、不发送，存到联系方式的 `typo_emails`，等人填写正确地址。之前已存的联系方式在读取时按同样的规则判断，不用改数据。

## 发送前再查一次上限和间隔（不改表结构）

- 以前每日上限和 3 分钟间隔只在排队时计算。服务停了几天再启动，积压的邮件会在一两分钟内全部发出，并超过上限。
- 现在每次发送前都按当时的情况检查：晚于计划 30 分钟以上的邮件先用 `planSendTimes` 从现在起重新排期；该 Gmail 当天已到上限，就排到以后的日子；距离它上一次发送不足 3 分钟，就等下一轮。暂停的市场不受影响，邮件留在原处。
