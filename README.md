# Agent 收件箱 (`orca-agent-inbox`)

一个适用于 **Orca** 的右侧边栏（Right Sidebar）随身工单收件箱插件，用于统一聚合各 Bot 会话、工作区会话及外部 **MCP** 会话中等待你阅览的交付文件与等待回复的提问。

An Orca right-sidebar inbox plugin to triage unread agent output files and pending replies across Orca bots, worktrees, and custom MCP servers.

## Features / 核心特性

- **双数据源模式（Dual Data Sources）**：
  - **Orca 原生模式（默认）**：内置扫描器直接调用 `orca bot list / chats` 与 `orca worktree ps`，零外部脚本依赖，开箱即用。
  - **自定义 MCP 模式**：内置标准 MCP stdio JSON-RPC 客户端，可在面板「⚙ 设置」中配置接入任意会话 MCP Server（或与原生模式合并使用）。
- **文件直达与防漏单队列**：全量保存待办工单不设上限，支持一键在主区/系统打开产出文件。
- **跨 Bot 路由回复**：支持将回复原路发回原会话，或转派给任意指定 Bot 处理（外部会话自动复制到剪贴板）。

## Install / 安装

在 Orca 中通过 GitHub 仓库安装：

```sh
orca plugin install https://github.com/pzjyyds666/orca-agent-inbox
```

或在 Orca 客户端进入 **Settings → Plugins** 搜索/添加仓库地址。

## Configuration / 配置说明

打开插件顶部「⚙ 设置」即可切换：
- 数据源模式：`Orca 原生` / `自定义 MCP` / `Orca + MCP 合并`
- 静默触发时间（默认 20 分钟）与活跃时间窗（默认 48 小时）
- 自定义 MCP 启动命令、参数、工具名及「测试连接」

## Development / 开发与测试

```sh
orca plugin validate .
orca plugin check .
orca plugin test .
```
