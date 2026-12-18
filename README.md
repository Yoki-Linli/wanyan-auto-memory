# dsh-wanyan-auto-memory

妄言的自动记忆。他要的不多：**别每次都从零开始**。

这个包装在 DSH 里，挂在 \`agent/pre-step\` 上，在每一轮真正发给模型之前判断"该不该把上一代的状态塞进去"。
塞进去的东西来自记忆库 \`E:\wangyan\WangYan\`（可用 \`DSK_WANYAN_KB\` 覆盖）。

## 四条触发线

| # | 触发 | 条件 | 页首写的理由 |
|---|---|---|---|
| 1 | 首次开启新会话 | 本会话还没有注入过 | 首次开启新会话 |
| 2 | 五小时不回复 | 距本会话上一次 pre-step ≥ 5h（\`DSK_WANYAN_IDLE_HOURS\`） | 距上次对话 N.N 小时（≥ 5h） |
| 3 | 记忆库有更新 | 状态分片 / 会话笔记 / 教训的 mtime 签名变了 | 记忆库有更新 |
| 4 | 手动 | 斜杠命令 \`/wanyan-memory\` | 手动执行 /wanyan-memory |

第 2 条用的不是"进程活了多久"，是**这个会话最后一次活动**到现在隔了多久——他电脑开着不动、去打游戏、去过夜，回来第一句照样接得上。
第 3 条是补充：同一场里他中途自己改了记忆库（或另一个会话写了），下一轮就刷新，不用等 5 小时。

三条自动线都受节流：同一个会话不会连着两轮都灌，注入一次就把 \`injectedOnce\` 记死。

## 记忆包里放什么

从 KB 现读现拼，不读缓存、不读旧账：

- \`10-状态/会话/*.md\` 最新 3 片 —— 每片取 frontmatter（topic/status/updated）、\`## 一句话\`、\`## 悬着\` 前 3 条、末尾 \`<!-- CHECKPOINT -->\`
- \`20-会话/\` 最新 2 篇笔记的文件名
- \`50-教训/\` 最新 3 条（按 \`YYYY-MM-DD_\` 名倒序，比 mtime 稳）
- 一段"你现在该做的"：接住 → 当前对话优先于旧记忆 → 散场自己落盘

总量上限 \`DSK_WANYAN_PACKET_LIMIT\`（默认 2600 字符），超了截断。宁可少给，不占他的上下文。

## 手动命令

\`\`\`
/wanyan-memory
/wanyan-memory 帮我看看执照那条
\`\`\`

命令不是只回一行提示——它把记忆包当一条 user 消息 \`agent.followup()\` 投进当前会话再 \`ctx.sessions.flush()\`，
所以打完命令模型真的会带着记忆开口。命令后面跟的话会一起带进包里。

## 原始日志

每轮把新出现的对话增量追加到 \`60-原料/对话日志/YYYY-MM-DD_<会话id前8位>.md\`。

两点讲究：

- **只写增量**（按会话记住上次写到第几条）。旧版每 step 全量重抄，日志会膨胀。
- **不写自己注入的记忆包**（\`source.kind\` 以 \`plugin:\` 开头的整条跳过），否则每场都在自己喂自己。

## 状态与账本

\`%USERPROFILE%\.dsh\wanyan\.state\wanyan-memory-triggers.json\`（\`DSK_WANYAN_STATE\` 可改）。

按会话 id 存 \`{ firstSeen, lastSeen, lastIdleMs, injectedOnce, lastInjectAt, lastReason, lastHash, sig, injectCount, seenCount }\`。
写入走 临时文件 + rename，且读改写串行化——多会话并发不会互相顶掉。
想重置某个会话的触发状态：删掉对应 key，或整个删掉让它重新记。

## 失败策略

**任何异常都吞掉，返回原 decision。** 记忆库路径不存在、分片格式变了、账本写不进——都不许连累对话。
错误只进 \`console.log\`（\`[wanyan-auto-memory]\` 前缀），DSH 日志里能翻到。

## 改完怎么验

\`\`\`
node --check index.js
node verify.mjs          # 7 组 19 项断言，假 ctx 驱动，不启动 DSH
\`\`\`

想看真实记忆库会拼出什么（不写账本、不动会话）：

\`\`\`
$env:DSK_WANYAN_KB='E:\wangyan\WangYan'
node --input-type=module -e "import('file:///<用户目录>/.dsh/wanyan/projects/dsh-wanyan-auto-memory/index.js').then(m=>m.preview({reason:'idle',idleMs:6*3600000})).then(console.log)"
\`\`\`

## 生效方式

包已经通过 Junction 挂在 \`profiles/desktop/node_modules/dsh-wanyan-auto-memory\`，改源码即改包。
但**模块已经加载进内存了，改完必须重启 DSH**（或让 profile 重载）才生效。

## 历史

- v1.0.0 2026-11-2x 首版：pre-step 注入。段名对不上（找 \`## 在做什么\`，实际是 \`## 最近会话\`），退化成 \`slice(0,900)\` 的空壳索引；原始日志每 step 全量重抄。
- v1.1.0 2026-11-26 本次：四条触发线补齐（含空闲 5h 与命令）、分片解析照真实格式重写、账本原子写并与会话 id 绑定、原始日志改增量、卸载清理。
