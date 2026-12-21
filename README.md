# AGY Memory · 0.5.2

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

面向 Google Antigravity 的本机 Codex v2 长期记忆插件（纯 Node.js 22.13+ 零外部依赖，MITNC-1.0 源码可用）。完整保留 6 层对话与工具输出解析、临时 `HOME` 零工具沙箱 `agy.exe` 两阶段语义沉淀、SQLite Top-256 引用保活、事务级 `workspace_baseline` 增量对比以及 `SessionStart` 单点稳定注入，同时提供会话级隐私前缀、`/memories` 交互入口与本机 CLI 管理工具。

## 安装与试用

### 前置条件
1. **[Node.js](https://nodejs.org/) 22.13 或更高版本**（推荐 Node.js 24 LTS，需内置 `node:sqlite`）。用 `node --version` 检查。
2. **已安装并登录 Antigravity CLI（`agy` / `agy.exe`）**，供后台两阶段语义提取复用账号登录态（无需额外配置 API Key；会消耗账号模型额度，默认使用 `gemini-4-hydrogen-low` / `medium`）。官方安装说明见 [Antigravity CLI 文档](https://antigravity.google/docs/install/)。

### 安装步骤
1. 获取插件文件（任选其一）：
   - 克隆本仓库：`git clone https://github.com/jiaohuangsusu/agy-memory.git`
   - 或从 [GitHub Releases](https://github.com/jiaohuangsusu/agy-memory/releases) 下载发布压缩包 `agy-memory-0.5.2.zip` 并**完整解压到一个新文件夹**。
2. **Windows**：直接双击插件目录里的 `Install.cmd`（已装旧版会提示备份并升级）。
   **macOS / Linux / 命令行**：在插件目录执行 `node install.mjs`（升级加 `--upgrade`，卸载加 `--uninstall`，卸载不会删除 `~/.gemini/memories/` 里的个人记忆数据）。
   也可直接使用官方 CLI 安装：`agy plugin install <插件目录路径>`。
3. **从系统托盘完全退出并重新启动 Antigravity**。
4. 打开 **Plugins → Installed → AGY Memory**（旧版入口为 Customizations）确认插件已启用，且 MCP 页显示 5 个工具（`memory_status`、`search_memories`、`remember`、`forget`、`consolidate_now`）。
5. （可选）在终端运行零额度沙箱体检，确认隔离环境与登录态正常：
   ```powershell
   node (Join-Path $HOME '.gemini\config\plugins\agy-memory\src\manage.mjs') check-agy
   ```
6. 新开一个对话说一句 `请记住：我的单元测试默认使用 pytest`，再另开一个新对话提问验证是否立即生效；也可以通过 `/memories` 查看状态。

## 工作流程

```mermaid
flowchart TD
    NewChat["新开 Antigravity 对话"] --> SS["SessionStart 启动钩子（单点触发）"]
    SS --> Ctrl{"检查全局开关与首条消息前缀\n#nomemory · #no-read · #no-write"}

    Ctrl -- "#nomemory / #no-read\n或 useMemories=false" --> Skip["跳过摘要注入\n（仅给出一行禁用提示）"]
    Ctrl -- "正常对话或 #no-write" --> Inject["注入稳定 memory_summary.md\n（保护 Prompt Cache）"]

    Inject --> Chat["正常对话与执行任务"]
    Skip --> Chat

    Chat -. "按需精读细节（~7ms）" .-> DirectRead["内置 read_file\n读取 rollout_summaries/*.md"]
    Chat -. "状态检查 / 检索 / 显式记忘\n（/memories）" .-> MCP["MCP 工具（Eager 直出）\nmemory_status · search_memories\nremember · forget · consolidate_now"]
    MCP -- "remember / forget" --> AdHoc["extensions/ad_hoc/notes/\n（权威手工笔记）"]

    SS -. "异步后台拉起\n（generateMemories=true）" .-> Worker["后台 worker.mjs"]
    MCP -. "consolidate_now" .-> Worker

    Worker --> Usage["离线 usage-scan.mjs\n（统计 read_file 真实精读，跳过 #nomemory）"]
    Worker --> Parse["6-Tier 解析 transcript.jsonl\n（含工具输出/报错 · 剔除 #no-write 轮次 · 强脱敏）"]

    Parse --> P1["Phase 1（agy.exe 后台提取）\n生成结构化 rollout_summary + slug"]
    P1 --> DB[("SQLite memories.db\nstage1_outputs · jobs · usage")]
    Usage --> DB

    DB -- "Top-256 引用排序\n+ 30 天未用淘汰" --> Sync["原子同步\nrollout_summaries/*.md"]
    Sync --> Baseline["SQLite workspace_baseline 增量 Diff\n（只提交 S1 快照，绝不吞并发笔记）"]
    AdHoc --> Baseline
    AdHoc -. "冷却期未合笔记\n轻量露出" .-> Inject
    Baseline --> P2["Phase 2（临时 HOME 零工具 agy.exe · 6h 冷却）\n内联增量 Diff 全局去重压缩"]
    P2 -- "反幻觉校验 + 原子写盘" --> Summary["memory_summary.md"]
    Summary --> Inject
```

## 在聊天里使用

| 输入 | 效果 |
| --- | --- |
| `/memories` | 查看当前记忆状态、摘要容量、后台任务状态、检索历史和来源 |
| `#nomemory 这次我们讨论……` | 当前会话彻底关闭记忆读取、写入与引用统计 |
| `#no-write 这次我们讨论……` | 正常注入旧记忆，但禁止将当前及后续轮次沉淀为新记忆 |
| `#no-read 这次我们讨论……` | 首条消息跳过旧记忆注入，仍允许本会话后续沉淀新记忆 |
| `#memory-on 继续刚才的工作` | 恢复当前会话后续轮次的记忆写入 |
| `请记住：……` | 调用 `remember` 写入 `extensions/ad_hoc/notes/`，下次整合自动并入摘要 |
| `忘掉关于……的记忆` | 先调用 `forget(dryRun=true)` 预览命中内容，确认后再写入删除笔记 |
| `立刻整理记忆` | 调用 `consolidate_now`，绕过 6 小时冷却立即执行提取与全局整理 |
| `/btw ……` | Antigravity 原生旁白，不进入主对话历史与记忆系统 |

> **隐私边界提示**：涉及敏感内容时，请在**新会话的第一条消息开头**使用 `#nomemory `（前缀与正文用空格隔开）。已经随 `SessionStart` 注入模型上下文的摘要无法在中途撤回；中途输入 `#no-write` / `#nomemory` 会立即屏蔽该轮及后续关闭期间的后台提取。只有在句子**最开头**出现前缀才会触发，正文中正常讨论 `#nomemory` 不会误触发。

## 本机管理命令（PowerShell）

所有操作仅作用于插件自身数据目录（默认 `~/.gemini/memories/`），不修改 Antigravity 原始对话记录。破坏性命令（`forget`、`reset`）默认只做预览，添加 `--confirm` 才实际执行。

```powershell
$m = Join-Path $HOME '.gemini\config\plugins\agy-memory\src\manage.mjs'

# 查看运行状态、开关、摘要字节占比、任务统计与近期日志
node $m status

# 零额度体检后台 agy.exe 临时 HOME 隔离沙箱与 stream-json 握手
node $m check-agy

# 列出当前 Top-N 活跃纪要与手工笔记（加 --all 查看全部，加 --notes 仅看笔记）
node $m list
node $m list --all

# 本地检索记忆（支持 any / all_on_same_line / all_within_lines 与 --normalized）
node $m search "FastAPI timeout"
node $m search "SQLite WAL" --mode all_within_lines

# 全局读/写开关（原子写回 config.json）
node $m set useMemories false
node $m set useMemories true
node $m set generateMemories false
node $m set generateMemories true

# 手工新增 / 遗忘笔记（forget 默认预览，加 --confirm 生效）
node $m remember "默认代码格式化使用 Prettier"
node $m remember "本项目测试用 pytest" --project "E:\Project\Demo"
node $m forget "旧配置关键词"
node $m forget "旧配置关键词" --confirm

# 手动干跑预览或立即触发一轮提取与整理
node $m consolidate --dry-run
node $m consolidate --force

# 清空记忆数据库与生成物（保留 config.json；默认预览，加 --confirm 生效）
node $m reset
node $m reset --confirm
```

## 核心机制与配置

配置文件位于 `~/.gemini/memories/config.json`，常用参数说明：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `useMemories` | `true` | 全局记忆读取开关；设为 `false` 时 `SessionStart` 不注入摘要 |
| `generateMemories` | `true` | 全局记忆生成开关；设为 `false` 时不拉起后台提取与整理 |
| `agyPath` | `""` | 可选自定义 `agy` / `agy.exe` 绝对路径；留空时依次自动查找 `AGY_CLI_PATH`、`~/.gemini/bin/` 与系统 `PATH` |
| `model` | `gemini-4-hydrogen-medium` | 后台 `agy.exe` Phase 1/2 使用的模型（Phase 1 默认 `low`，Phase 2 默认 `medium`） |
| `minRolloutIdleHours` | `6` | 对话静默满指定小时后才进入 Phase 1 自动提取 |
| `phase2SuccessCooldownSeconds` | `21600` | Phase 2 成功后冷却秒数（默认 6 小时），`consolidate_now` 可手动绕过 |
| `maxRawMemoriesForConsolidation` | `256` | 磁盘投影 `rollout_summaries/` 与 Phase 2 参与合并的 Top-N 上限 |
| `maxUnusedDays` | `30` | 未被引用且不在 Top-N 的旧纪要自动淘汰天数 |
| `summaryMaxBytes` | `10000` | `memory_summary.md` UTF-8 字节硬上限（超限时自动触发压缩重试） |
| `ignorePaths` | `[]` | 永久跳过记忆提取的工作区目录白名单 |

### 安全与性能设计

- **单点注入与零热路径开销**：仅注册 `SessionStart` 一个生命周期钩子，常态跳过重复初始化与子代理并发踩踏；6 小时冷却期间新写入的 `ad_hoc/notes` 会在注入尾部轻量露出，待下轮合并后自动收敛，保护 Prompt Cache 前缀稳定。
- **内置 `read_file` 快路径**：精读 `rollout_summaries/*.md` 走内置 `read_file`（~7ms 零云审），后台 `usage-scan.mjs` 离线扫描阅读记录以驱动 Top-256 引用保活与自动回升。
- **零工具临时 `HOME` 沙箱与非交互登录预检**：Phase 1、Phase 2 与压缩重试统一在独立临时目录中以零工具 `memory-worker` + `stream-json` stdin 运行，白名单透传系统基础与代理/TLS 变量（并按需同步 0 字节 `antigravity-unified-session` 标记以兼容新版统一会话），彻底隔离全局人设、插件、MCP 与宿主机 API Key，且零会话残留；单次沉淀前先执行一次非交互 `agy login --status` 预检，避免未登录或切换账号时后台弹出浏览器登录页。
- **事务级 SQLite 基线与反幻觉门禁**：使用 `memories.db` 的 `workspace_baseline` 表替代 `.git` 并在 Phase 2 成功后仅提交前置快照 `S1`（并发 `remember`/`forget` 永不被吞且零额度浪费）；对摘要强校验结构、`## What's in Memory` 路由/`thread_id` 一致性、注入分隔符与高置信真实凭据。

## 数据目录与排查

```text
~/.gemini/memories/
├── config.json                 # 插件运行配置
├── memories.db                 # SQLite 状态机（stage1_outputs / jobs / usage_events）
├── memory_summary.md           # 全局浓缩记忆（SessionStart 注入源，勿手改）
├── rollout_summaries/          # Top-N 活跃会话详细纪要（勿手改）
├── extensions/ad_hoc/notes/    # 显式 remember / forget 权威笔记
└── logs/worker.log             # 后台提取与整理日志
```

- **排查未更新**：运行 `node $m status` 检查 `toggles.generateMemories`、`db.stage1Jobs.error`、`db.phase2.cooldownRemainingSec` 与 `recentWorkerLog`；刚结束的新对话默认需静默 6 小时后自动提取，或直接说“立刻整理记忆” / 运行 `node $m consolidate --force`。
- **排查未注入**：确认 `toggles.useMemories` 为 `true`、首条消息未带 `#nomemory`/`#no-read`、且 `Plugins -> Installed -> AGY Memory`（旧版入口为 `Customizations`）已启用。
- **运行内置回归测试**（全隔离临时目录，不触碰现网数据）：
  ```powershell
  node (Join-Path $HOME '.gemini\config\plugins\agy-memory\tests\smoke-test.mjs')
  ```

## 许可与致谢

本项目整体及原创部分采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)（[the-shop/mitnc](https://github.com/the-shop/mitnc)）源码可用协议授权，详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。`templates/` 目录下的 V2 提示词模板改编自 [OpenAI Codex](https://github.com/openai/codex)（上游采用 Apache-2.0，协议全文保留于 [LICENSE-APACHE-2.0](LICENSE-APACHE-2.0)）。本项目为独立社区插件，与 OpenAI 或 Google 无官方关联。
