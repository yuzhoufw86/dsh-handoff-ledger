# dsh-handoff-ledger

**超长会话的「交接台账」：压缩之后，工作还在。**

一个只面向 Host 的 DSH 插件。它不改你的压缩后端、不动压缩阈值或摘要模型，也不改任何现有压缩插件的配置——只是在工作区里为每个会话留一份普通的 Markdown 台账（`.dsh/handoff/<session>/HANDOFF.md`），把跨阶段真正要保留的东西先写下来：目标、硬约束、已定决策、持久产物、失败教训、未决问题和下一步。压缩会折叠对话历史，但不会折叠这份文件。

## 为什么选它

- **压缩之后不用重读整段历史。** 恢复时先读 `brief` 简报：按七类栏位各取最新的 active 条目（goal 2 / constraint 6 / open 5 / next 5 / decision 6 / artifact 8 / deadend 3），排除已被替代的旧条目，输出硬上限 4000 字符；放不下的条目会明确报出数量，不静默丢弃，也不整篇回灌。
- **引用可以被验证。** `handoff_append` 在记录时对指向工作区文件的引用（`path:行号`）计算 SHA-256 锚点；`handoff_read view:"verify"` 重新哈希并给出 `fresh` / `changed` / `missing` / `unanchored` / `stale` 状态行。它只输出状态，不把目标文件内容带进上下文，也不执行目标文件——引用的文件变了就是变了，不靠记忆猜。
- **修订不删历史，也不堆近重复。** 一条新记录可以用 `supersedes:["E0001"]` 替代旧条目：旧条目仍留在磁盘上作历史，只从简报里隐藏；支持链式替代，指向不存在的 ID 会直接报错且不写盘。
- **不只记「下一步」，还记「怎么算没做到」。** `goal` / `constraint` / `next` 可以带 1–6 条可证伪的 `checks`，随条目一起保存并显示在简报里，让台账不至于写成口号。
- **零第三方依赖、零模型调用、零锁死。** 两个有界工具（`handoff_append` / `handoff_read`）加一段常驻提示；不开后台服务，不监听压缩事件，不调用任何模型；台账是你可以直接打开阅读、备份、进 git 的普通文件。

## 0.2.0：为减少压缩后的重读与返工而增强

- **恢复用状态简报 `view:"brief"`**：按类型只取最新的 active 条目（goal 2 / constraint 6 / open 5 / next 5 / decision 6 / artifact 8 / deadend 3），排除已被替代的旧条目，输出硬上限 4000 字符；超出的 active 条目会显式报告，不静默丢弃。
- **可验证引用 `view:"verify"`**：`handoff_append` 记录时对指向工作区内文件的 `refs`（`path:行号`、`path:12-14`、`path#L12`、工作区内的绝对路径）计算 SHA-256 锚点；`view:"verify"` 重新哈希并报告 `fresh` / `changed` / `missing` / `unanchored` / `stale`（`scope:"all"` 可看含已替代条目的全量）。只输出状态，不把目标文件内容带进上下文，不执行目标文件。
- **追加式替代 `supersedes`**：修订事实时追加新条目并写 `supersedes:["E0001"]`；旧条目仍留在盘上作历史，但不再出现在简报里。支持链式替代；`supersedes` 指向不存在的条目会明确报错。
- **可证伪检查项 `checks`**：`goal` / `constraint` / `next` 可带 1–6 条单行检查项（每条 ≤300 字符），记下"若没做到会怎样失败"，防止台账写成口号；简报中随条目显示。
- 旧台账文件与旧调用方式完全兼容：`view` 缺省仍为 `recent`，不写新字段时落盘格式不变。

## 安装后提供什么

- 常驻提示段：阶段完成时记录稳定事实；修订用 `supersedes`；需要恢复时先读简报并按需取页。
- `handoff_append`：按七类栏位追加一条记录（goal / constraint / decision / artifact / deadend / open / next），可选 `supersedes`、`checks`；返回台账路径、行号、条目 ID 及替代/检查项提示；完全相同的条目不会重复写入。
- `handoff_read`：`view:"recent"`（默认）按 `kind`、`afterSeq`、`beforeSeq`、`limit` 读取有界窗口；`view:"brief"` 读压缩后恢复用简报；`view:"verify"` 校验引用；新会话没有自己的台账时，如果工作区只有一个台账会自动读取，否则列出可用的会话 ID。

台账是工作区内的普通 Markdown 文件：`.dsh/handoff/<session>/HANDOFF.md`。每条记录有编号、UTC 时间、类型和一段带定位引用的事实。文件与压缩摘要、聊天日志相互独立。

## 安装与范围

这是一个只面向 Host 的本地 bundle，无第三方依赖，安装到哪个 profile 就只对哪个 profile 生效。先在隔离 profile 验证，再决定是否装入日常 profile。安装其它 profile 前先备份该 profile 的配置；不要用本插件替换或停用 `billion-context` 等现有压缩插件。

从 GitHub Release 的预构建包安装（未发布到 npm）：

```sh
dsh plugin --profile <profile> add "https://github.com/yuzhoufw86/dsh-handoff-ledger/releases/download/v0.2.0/dsh-handoff-ledger-0.2.0.tgz"
```

或从仓库源码安装：

```sh
dsh plugin --profile <profile> add github:yuzhoufw86/dsh-handoff-ledger
```

## 边界

- 同一 JavaScript 进程内的追加是顺序执行的；本版不是多个进程同时编辑同一台账的锁。
- 记录内容由模型按规则筛选，写入前会校验类型、长度和引用格式；不会把日志或全文自动导入。不要把密钥、凭据或无关隐私写进台账。
- 哈希锚点是字节级快照，不知道行号是否漂移（只改前面几行也会显示 `changed`），也不识别语义等价改动；非文件定位（URL、`[seq a–b]`、裸名称）与记录时不存在或超过 2 MiB 的文件标为 `unanchored`/`missing`，不会在之后自动补锚。`changed` 只表示文件内容变了，不等于事实已失效。
- 仅做状态交接，不承诺减少压缩耗时或 token 的固定比例；减少重读、让当轮上下文更干净是使用目标，不是性能保证。

详细设计和工具参数见 [docs/DETAIL.md](docs/DETAIL.md)。
