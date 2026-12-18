# Agent 收件箱 (`orca-agent-inbox`)

一个适用于 **Orca** 的右侧边栏（Right Sidebar）随身工单收件箱插件，用来集中处理各会话中等待你阅览的交付文件与等待回复的提问。

An Orca right-sidebar inbox plugin to triage unread agent output files and pending replies across Orca sessions and magpie records.

## Features / 核心特性

- **统一巡检**：面板「巡检」按钮与定时 automation 共用仓库里的同一个脚本 `scripts/patrol.py`：
  Python 取候选（Orca 会话检索 + magpie 记录，按 `sessionId` 精确去重）→ 调用你在设置里选定的 Orca 已装 Agent
  （headless 一次性调用）做语义判定 → 只把需要处理的写入工单池 `~/.orca/inbox/tickets.json`。
- **增量窗口**：状态存 `~/.orca/inbox/state.json` 的 `covered_through`（上次检索覆盖到的时间点）；
  自动巡检只看上次之后的新活动且已静默的会话，手动巡检看最近 48 小时全部。
- **文件直达**：一键在主区/系统打开产出文件。
- **跨会话回复**：支持把回复原路发回 / 转派给任意 Bot / 复制到剪贴板。
- **清爽列表**：摘要预览两行（省略号，悬浮看全文），支持一键删除工单。

## Install / 安装

在 Orca 中通过 GitHub 仓库安装：

```sh
orca plugin install https://github.com/pzjyyds666/orca-agent-inbox
```

或在 Orca 客户端进入 **Settings → Plugins** 搜索/添加仓库地址。

## Configuration / 配置说明

打开插件顶部「⚙ 设置」即可调整：
- **巡检用的 Agent**：由哪个 Orca 已装 Agent 做判断（跟随 Orca 默认 / claude / codebuddy / codex / opencode / antigravity）
- 待办延时（分钟）、只看最近几小时、每次最多送多少条会话、Agent 响应超时
- 忽略包含某些词的会话；magpie 可执行文件路径（留空从 PATH 找）

## Development / 开发与测试

```sh
orca plugin validate .
orca plugin check .
orca plugin test .
```
