# Agentlivecanvas

![Agentlivecanvas 项目宣传图](docs/assets/banner.jpg)

[English](README.md) · **简体中文**

**让人类与 AI Agent 在同一张持续演化的项目画布上共同工作。**

Agentlivecanvas 是面向研究、设计与开发的人机协作工作台。想法、需求、约束、证据、决定、实验和正在进行的工作共同构成项目状态。Agent 可以读取这些状态、提出修改并执行已经确认的工作，人与 AI 无需每次都从一段新的聊天提示重新开始。

## 为什么做 Agentlivecanvas？

大多数 Agent 工作流以提示词或任务队列为起点。但在真实项目中，一个新想法可能改变设计、推翻旧假设、解除已有工作的阻塞，也可能只是暂时值得保留的信息。

Agentlivecanvas 将这些输入视为共享 **Project World（项目世界）** 的变化。Manager 根据项目整体状态判断当下值得推进什么，也可以选择等待；Worker 在明确的项目版本上执行工作。人与 AI 可以贯穿项目的发展过程持续参与。

## 能做什么？

- **在画布上共同思考。** 组织相互关联的笔记、问题、假设、来源和嵌套空间。人与 Agent 可以读取相同的对象和项目目标。
- **与 Agent 协作。** 通过 MCP 接入 Codex、ChatGPT 等兼容客户端，共享上下文与讨论，审阅并采纳修改提案。
- **协调持续进行的工作。** 跟踪依赖、约束、任务分配、执行资源及任务依据的项目版本。当上游依据改变时，提示复核相关工作。
- **运行可复现的实验。** 创建交互式数值实验，记录输入和结果，回放运行过程、对照研究分支，并将结果关联为研究证据。
- **保留项目历史。** 使用 SQLite 持久化项目，查看历史版本、按字段恢复修改，或通过研究分支探索不同方案。

## 开发状态

**v0.1.0 · 早期开发中。** 大部分 UI 仍为占位或临时实现。目前主要验证共享项目模型和人机协作机制，功能、接口与视觉设计都可能调整。请独立备份重要项目。

应用已支持英语和简体中文界面。通过**使用偏好 → 界面语言**可切换语言或跟随系统。切换时重新加载界面，不会翻译项目正文。部分后端诊断信息和旧版生成内容仍为中文。

## 快速开始

需要 Node.js 24.14.1 或更新版本。

```sh
npm ci
npm run build
npm start
```

打开 [http://127.0.0.1:4317](http://127.0.0.1:4317/)。使用 `npm run status`、`npm restart` 和 `npm stop` 管理本机服务。

Windows 用户可执行 `npm run autostart:enable`，启用登录自启动及自动恢复。当前用户的计划任务每分钟检查一次，后端意外退出时重新启动，不会强制结束无响应的进程。主动执行 `npm stop` 后暂停自动恢复（包括下次登录），直到执行 `npm start` 或 `npm restart`。使用 `npm run autostart:status` 查看任务，`npm run autostart:disable` 移除任务但不停止正在运行的后端。

本地项目保存在 `data/project.sqlite`。本机 Codex 可连接内置 MCP 入口；远程 ChatGPT 与 Codex 需要配置 HTTPS/OAuth 部署或已有授权网关。

## 文档

- [简体中文使用指南](docs/zh-CN/guide.md)
- [简体中文 MCP 与部署说明](docs/zh-CN/integration.md)
- [English user guide](docs/en/guide.md)
- [English MCP and deployment guide](docs/en/integration.md)
- [第三方依赖与来源](THIRD_PARTY.md)

基于 Canvas Harness、React 和 SQLite 构建。
