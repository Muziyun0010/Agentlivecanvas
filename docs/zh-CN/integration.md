# MCP 与部署

[项目首页](../../README.zh-CN.md) · [English](../en/integration.md) · [使用指南](guide.md)

## 本机 Codex 连接

先启动本机工作台。在「协作 → MCP 连接」复制当前项目的地址，在受信任项目的 `.codex/config.toml` 中登记：

```toml
[mcp_servers.agentlivecanvas]
url = "http://127.0.0.1:4317/mcp?projectId=example-project"
```

将示例项目 ID 换成实际值，在对应目录新建 Codex 会话，使用 `codex mcp get agentlivecanvas` 核对连接。本机工作台也可以为已添加的项目文件夹配置 MCP。

## Agent 协作流程

| 工具 | 用途 |
| --- | --- |
| `workbench_projects` | 列出项目及 ID |
| `workbench_read` | 读取主旨、空间、对象、上下文、讨论、提案、仓库观察、实验和管理状态 |
| `workbench_search` | 搜索对象正文和标签 |
| `workbench_presence` | 共享 Agent 的选区、视角和活动 |
| `workbench_screenshot` | 读取参与者主动分享的截图 |
| `workbench_run_experiment` | 只读试运行或复现实验 |
| `workbench_reply` | 按项目版本回复讨论 |
| `workbench_propose` | 提交待审的版本化修改或实验证据 |
| `workbench_worker` | 领取已批准的分派任务、读取固定依据、续期、汇报与提交结果 |

先读取项目版本和相关上下文，使用稳定对象 ID，通过提案供研究者审阅。版本冲突时重新读取并判断，不盲目重试。Manager 可以建议等待或推进，实际派工受批准与资源约束。

## 本机 Worker

在「Worker → 执行资源」登记本机 Codex 只读或工作区开发资源，选择绑定仓库和监听模式。讨论监听领取讨论请求，派工监听领取已分配任务。终端也可显式启动只读讨论监听：

```powershell
$codex = (Get-Command codex).Source
node scripts/workbench-worker.mjs listen --url http://127.0.0.1:4317 --project example-project --worker codex-reader --workspace D:\Projects\Example --codex $codex --allow-model
```

先登记匹配的 Worker ID，替换项目 ID 与实际目录。该选项授权本次命令使用本机 Codex 账号。开发任务需要匹配的可写资源与明确写入授权。启动前检查托管钩子策略；工作台启动的监听随服务停止。

## 远程 ChatGPT 与 Codex

云端客户端无法直接访问电脑的回环地址。可复用已有授权网关，或独立部署 HTTPS/OAuth 服务。不要直接将未认证的本机桌面端点暴露到互联网。

在已安装依赖的环境中设置 `CANVAS_PUBLIC_ORIGIN` 后运行：

```sh
npm run build:plugin
```

构建产物位于 `dist-plugin/`，插件包位于 `dist-plugin/package/agentlivecanvas/`。部署后通过 `node dist-plugin/launch.mjs` 启动。服务只监听回环地址，需同主机 HTTPS 反向代理，保留公开 Host 并关闭事件流缓冲。

配置公开地址、SQLite 路径、浏览器凭据及 OAuth 签发方与令牌内省凭据。OAuth 提供方需支持授权码、PKCE S256 和 `canvas:access`，令牌受众为公开 MCP 地址。浏览器与 MCP 分别认证；远程服务不提供本机宿主文件夹观察、PDF 提取及托管本机 Codex 功能。

完整参数、配置变量和操作示例见以下技术参考：

- [MCP 工具与 Worker 详细参考](../../CODEX_MCP.md)
- [插件构建与远程部署详细参考](../../plugin/README.md)
