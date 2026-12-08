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

## 画布中的候选修改

`GET /api/collaboration/proposals/:id/candidate` 返回审阅标识、依据版本，以及 `before`、`after` 中发生变化的完整行（对象、位置、连线、编组）。只在一侧出现的行就是新增或删除。前端把它们叠在**依据版本**的画布上；依据过期时不能直接叠在当前图上。整个提案是一组原子修改，候选行不能作为正式任务依据。

普通画布提案可在对象原位调整：复制返回的完整 `patch`，修改候选位置、文字、属性或连线，再向同一地址 POST `{reviewId, basisRevision, patch}`。保留原来审阅的对象和操作类型；新增无关改动须另建提案。来源、实验运行记录、管理判断与 Worker 回写不在这里改。修改只会生成新的审阅版本，不会写入正式项目。按 `previousReviewId` 调用 `GET .../candidate?reviewId=...` 可逐版查看历史，结案后仍可凭标识读取。

依据变化时先用既有的 `/renewal` 检查冲突。如修改重叠，读取最新对象后人工合并：用当前项目版本生成修改补丁，显式加上 `rebase: true` 再提交。核对后向提案本身 POST `{action: "apply" | "dismiss", reviewId, basisRevision}` 原子采纳或拒绝；旧页面不能处理已修改的审阅版本。

## 按画布位置读取上下文

`GET /api/project/context?projectId=…` 可通过 `nodeId` 读取单个对象，通过 `scopeId` 读取一个空间（省略为空间根部），或随 `scopeId` 加若干 `selectionId` 读取选区。选中连线时也读取两端对象。MCP 的 `workbench_read(mode: "context")` 保留原预览字段，同时返回相同的 `address`、`context` 和 `work`。

`context` 复用正式对象、语义关系、引用和讨论；`work` 按关联返回候选提案、Manager 建议、Worker 任务/进度/结果、实验定义/记录及待复核状态。引用的是已有项目 ID，不另建画布对象。各列表带总数，最多返回六条；细节仍从对应对象或记录读取。显示的 Manager 授权摘要只作参考，每次执行仍由原权限机制校验。此接口不提供额外写入或审批权限。
