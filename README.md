# dsh-persistent-memory

给 DeepSeek Harness 插件的两个能力：

1. **持续打磨（Persistent / Goal）** —— 在宿主自带 goal 子系统上补上 Codex 式目标引导和 `/persistent` 快捷命令，长任务不用每轮说「继续」。
2. **长期记忆（Saved memories）** —— ChatGPT 式「显式保存、可检索、可删除」的跨对话记忆。

> **说明**：本仓库和插件由 AI 自主完成。用户只提出需求并授权，建仓、写代码、测试、安装到 profile、推送全部由 AI（DeepSeek Harness agent）独立完成，没有人工逐行编写或修改。

## 功能

- `/persistent <目标描述>`：创建持久目标，自动多轮推进；建议写清 Outcome / Constraints / Verification。
- `/goal ...`（宿主自带）：查看、暂停、修改、清除目标。
- `/memory [list|add <内容>|search <关键词>|forget <id>|help]`：管理长期记忆。
- 工具 `memory_save`、`memory_search`、`memory_list`、`memory_forget`：模型在对话中保存和检索记忆。
- 系统提示引导：告诉模型何时创建目标、何时保存/检索记忆、完成前必须用工具验证。

## 安装

```bash
dsh plugin --profile web add /path/to/dsh-persistent-memory
```

若 profile 的 `package.json` 里 `dsh.profile.bundles` 没有自动加入 `dsh-persistent-memory`，手动把它追加进该数组即可。

## 记忆存储

`$DSH_HOME/dsh-persistent-memory/memories.json`（默认 `~/.dsh/...`），JSON 格式，可手工备份或编辑。只保存显式记忆，不记录完整对话历史；重复保存同一内容会合并标签并刷新时间。文件损坏时会改名备份为 `memories.json.corrupt-<时间戳>` 并从空开始。

## 与其他插件的关系

- 不与灵枢（`@furongjun1999/dsh-memory`）冲突：不注册 `mdcg_*` 工具。
- 不与 fish-memory 的 `remember` 工具冲突，也不写它的分区。
- 命令名被占用时自动换备用名：`/persistent` → `/persist`，`/memory` → `/memo`。

## 限制

- 记忆检索是关键词/子串 + 中文二元切片匹配，不是向量检索。
- 不自动记录聊天历史（区别于 ChatGPT 的 reference chat history）。
- 目标多轮推进依赖宿主已启用的 goal 子系统（`@deepseek-ai/dsh-goal`、`dsh-goal-round-driver`、`dsh-tool-goal`、`dsh-command-goal`）。


## 开发过程（AI 自主）

- 用户需求：参考 ChatGPT 的持续打磨（Goal）和长期记忆，做成 DSH 插件。
- AI 完成：方案设计、代码实现、隔离测试（mock ctx / goals 服务）、安装进 `web` profile、建 GitHub 仓库并推送。
- 验证：`dsh --profile web --dump-config` 可见 `# == dsh-persistent-memory` 条目；会话系统提示已加载记忆摘要。

## License

MIT
