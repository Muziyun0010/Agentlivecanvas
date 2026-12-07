# Agentlivecanvas

![Agentlivecanvas — a living project canvas for humans and AI agents](docs/assets/banner.jpg)

**English** · [简体中文](README.zh-CN.md)

**A living project canvas for humans and AI agents to work together.**

Agentlivecanvas gives people and AI agents a shared, persistent workspace for research, design and development. Ideas, requirements, constraints, evidence, decisions, experiments and ongoing work live on the same canvas. Agents can read that project state, contribute changes and carry out approved work instead of starting each interaction from a new chat prompt.

## Why Agentlivecanvas?

Most agent workflows start with a prompt or a task queue. In a real project, a new idea may change the design, invalidate an assumption, unblock existing work, or simply be something to revisit later.

Agentlivecanvas treats these inputs as updates to a shared **Project World**. The Manager can assess what matters now, including when to wait, while Workers operate on a known project revision. Humans and agents continue to contribute to the same project throughout its development.

## What you can do

- **Think together on a canvas.** Organize connected notes, questions, hypotheses, sources and nested spaces. Both humans and agents can inspect the same objects and project goals.
- **Collaborate with agents.** Connect compatible MCP clients such as Codex and ChatGPT. Share context and discussion, inspect proposed changes, and decide what to apply.
- **Coordinate ongoing work.** Track dependencies, constraints, task assignments, execution resources and the project revisions on which work is based. Review work when its underlying assumptions change.
- **Run reproducible experiments.** Create interactive numerical experiments, record inputs and outcomes, replay runs, compare branches and attach evidence to research questions.
- **Keep a project history.** Store the project in SQLite, inspect previous revisions, recover selected changes, and explore alternatives in research branches.

## Development status

**v0.1.0 — early development.** Most of the UI is still placeholder or provisional implementation. The current focus is validating the shared project model and human–agent collaboration mechanisms. Features, interfaces and visuals may change; back up important projects.

The application supports English and Simplified Chinese UI localization. Open **Preferences → Interface language** to change the language or follow the system. Switching language reloads the interface without translating your project content. Some backend diagnostics and legacy generated content remain in Chinese.

## Quick start

Requires Node.js 24.14.1 or later.

```sh
npm ci
npm run build
npm start
```

Open [http://127.0.0.1:4317](http://127.0.0.1:4317/). Use `npm run status`, `npm restart` and `npm stop` to manage the local service.

On Windows, opt in to login startup and automatic recovery with `npm run autostart:enable`. The current-user scheduled task checks once a minute and restarts an unexpectedly exited backend; it does not force-kill an unresponsive process. `npm stop` pauses recovery, including across logins, until `npm start` or `npm restart`. Use `npm run autostart:status` to inspect the task and `npm run autostart:disable` to remove it without stopping the backend.

Local projects are stored in `data/project.sqlite`. Local Codex can connect to the built-in MCP endpoint; remote ChatGPT and Codex connections require an appropriately configured HTTPS/OAuth deployment or an existing authorized gateway.

## Documentation

- [English user guide](docs/en/guide.md)
- [English MCP and deployment guide](docs/en/integration.md)
- [简体中文使用指南](docs/zh-CN/guide.md)
- [简体中文 MCP 与部署说明](docs/zh-CN/integration.md)
- [Third-party acknowledgements](THIRD_PARTY.md) (Chinese)

Built with Canvas Harness, React and SQLite.
