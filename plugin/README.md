# Agentlivecanvas 插件

**v0.1.0 · 开发中。** 大部分 UI 仍为占位或临时实现，当前重点是验证画布与 Agent 的协作机制。远程部署需要独立配置服务与认证，本机使用不要求额外 OAuth 服务。

ChatGPT 和 Codex 通过同一个 HTTPS MCP 服务读取项目主旨、画布、证据和讨论，运行实验并提交待审改动。研究者在同一个站点编辑画布、审阅提案。每个部署使用一个共享项目库，适合个人或互信的研究小组。多个小组分别部署和授权。

## 构建

在已安装项目依赖的开发环境运行 `npm run build:plugin`。`dist-plugin/` 包含 Node.js 24.14.1+ 服务、编译后的画布和实验 Worker。部署服务时使用 `node dist-plugin/launch.mjs`。服务产物已包含运行依赖，插件使用者仅连接远程服务。

确定对外的 HTTPS 站点地址后，将 `CANVAS_PUBLIC_ORIGIN` 传给同一构建命令。构建同时生成 `dist-plugin/package/agentlivecanvas/`，该目录的 `plugin.json` 和 `mcp.json` 是 ChatGPT 与 Codex 共用的插件包。身份提供方支持 CIMD 时，可在构建时设 `CANVAS_OAUTH_CLIENT_MODE=cimd`，默认使用 DCR。插件包仅保存站点地址和认证声明。 [OpenAI 插件打包格式](https://developers.openai.com/plugins/build/plugins)

## 服务配置

服务只监听 `127.0.0.1`。HTTPS 反向代理与服务运行在同一主机或网络命名空间，转发公开站点根路径并保留公开 `Host`。为画布的事件流关闭代理响应缓冲。来自 ChatGPT、Codex 的 MCP 请求与浏览器使用同一个对外域名。

| 变量 | 用途 |
| --- | --- |
| `CANVAS_PUBLIC_ORIGIN` | 公开 HTTPS 站点根地址。服务在 `/mcp` 提供远程 MCP。 |
| `CANVAS_DATABASE` | 持久存储内 SQLite 文件的绝对路径。首次启动创建空白画布，已有项目可通过导出包导入。 |
| `CANVAS_PORT` | 反向代理连接的内部端口。默认 `4328`。 |
| `CANVAS_WEB_PASSWORD` | 浏览器登录密码，使用随机生成的至少 32 位非空白 ASCII 字符。浏览器用户名为 `canvas`。 |
| `CANVAS_OAUTH_ISSUER` | OAuth 签发方公布的 `issuer`，与令牌内省中的 `iss` 一致。 |
| `CANVAS_OAUTH_INTROSPECTION_URL` | 签发方提供的 HTTPS RFC 7662 令牌内省端点。 |
| `CANVAS_OAUTH_INTROSPECTION_CLIENT_ID`、`CANVAS_OAUTH_INTROSPECTION_CLIENT_SECRET` | 允许服务内省令牌的 `client_secret_basic` 凭据，保存在服务环境。 |

身份提供方需支持授权码与 PKCE S256，并向有权访问此部署的用户授予 `canvas:access`。将 `<公开站点>/mcp` 设为访问令牌的受众。内省成功需返回 `active`、`iss`、`sub`、`aud`、`exp` 和 `scope`。插件宿主使用 OAuth 登录，浏览器使用站点登录，审批画布改动由浏览器端完成。 [OpenAI MCP 认证要求](https://developers.openai.com/plugins/build/auth) · [连接与联调](https://developers.openai.com/plugins/deploy/connect-chatgpt)

独立服务保留项目、证据、版本、讨论、画布协作、实验和管理状态。现有桌面构建另可使用宿主文件夹观察、PDF 文本提取和托管本机 Codex。

## 在会话中领取任务

在画布的「Worker → 执行资源」登记 MCP 会话资源，再从 Manager 或 Worker 详情确认任务分派。打开已连接的 ChatGPT 或 Codex 会话，请 AI 读取该项目的管理状态并领取指定任务。

会话用 `workbench_worker` 领取任务、读取其固定版本的上下文、续期并汇报进度。提交的证据、IR 和实验进入 Worker 详情中的「审阅写回」。在「协作」采纳后，产物才写入项目。
