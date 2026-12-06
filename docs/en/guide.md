# User guide

[Project home](../../README.md) · [简体中文](../zh-CN/guide.md) · [MCP and deployment](integration.md)

> The interface supports English and Simplified Chinese. Choose Preferences → Interface language to switch or follow the system language. Chinese menu labels are included below for reference. Some backend diagnostics and legacy generated content remain untranslated.

## Start the application

Install Node.js 24.14.1 or later, then run the following in the repository:

```sh
npm ci
npm run build
npm start
```

Open [http://127.0.0.1:4317](http://127.0.0.1:4317/). The local database is `data/project.sqlite`. Use the project name at the top left to create, switch or import projects. Standalone project JSON files and export packages containing attachments are supported.

The local service runs in a separate background process:

```sh
npm run status
npm restart
npm stop
```

Save pending edits before restarting. The launcher controls only its authenticated local instance, waits for the old process to release the database, and refuses to terminate an unrelated process occupying the port. Logs are in `data/service-4317.log`; do not share the ignored local service credentials. For foreground debugging, stop the service first and run `npm run start:foreground`, then use Ctrl+C to exit.

The Local Runtime panel (本机运行), under the additional workspace menu, displays the application PID, active runtime services and temporary child processes.

## Research spaces

- Double-click empty canvas space to create a note. The first line is its title. Markdown notes support in-place editing, formulas, code, lists, tables and inline citations. Use Content and Evidence (正文与证据引用) in the object inspector to manage excerpts and sources.
- Drop images, PDFs, local files or web links onto the canvas. Open Read (阅读) in the attachment row to inspect extractable text and save selected excerpts as evidence. PDF excerpts retain page numbers; web excerpts retain the accessed URL and time. Local PDF reading uses an existing `pypdf` installation; set `WORKBENCH_PDF_PYTHON` to the absolute Python executable path if necessary.
- The drawing menu provides freehand, pen, eraser, fill, rectangles, ellipses, text and area frames. Adjust brush stabilization and colors near the top of the canvas. Alt-click samples colors; the bracket keys change brush or eraser radius. Shift constrains lines and shape proportions. Escape cancels drawing.
- Group, collapse, align or distribute selected objects, or arrange them by relation, hierarchy or flow. Move objects into another space or reuse an object through Space and Reuse (空间与复用). Reused views retain independent positions.
- Connect objects by dragging ports. Use Manage Ports (管理端口) in the context menu to add, remove and arrange ports. The relationship inspector controls direction, line style and path. Cross-space relationships and supporting or contradicting evidence are also supported.
- Use the minimap, view bookmarks, quick navigation and return-to-view controls at the bottom. Preferences (使用偏好) includes fonts, node templates and motion settings.
- Undo and redo use persisted canvas history. In Versions and Branches (版本与分支), inspect revisions and selectively restore fields. A research branch can be created from a selection and selected changes can be merged back.
- Branch comparison shows positions, spaces, links, experiment definitions and recorded outputs side by side. Compare complete run trajectories, record differences as evidence and replay archived runs.

## Collaboration and experiments

Open Discussions (研究讨论) to create topic-specific conversations or refer to selected objects. Messages can be copied, quoted and saved as canvas evidence; preserved excerpts remain available even if the original message is deleted.

Send to Codex (交给 Codex) creates a read-only research task. A registered local Codex listener can claim it, report progress and return a reply in the same discussion. Failed or canceled attempts can be retried without deleting their history. See [MCP and deployment](integration.md) for connection and worker setup.

The Collaboration panel (协作) displays shared selections and views, optional shared screenshots, and agent proposals. Review a proposal before applying or dismissing it. Proposal authors can query the recorded decision.

Experiment nodes support both numeric trajectories and interactive controls. Create an experiment draft (新建实验), edit or import the definition, run it, and add the confirmed component to the canvas. A portable `.experiment.json` file can be imported directly. Version 4 definitions support vectors, bounded iteration and reproducible random seeds.

Record as Evidence (记录为证据) archives the definition, inputs, outputs and interaction events. Reuse an experiment from another project without moving its original evidence. An agent can propose an experiment definition or a reproducible run for review.

Examples:

- [32-unit activity propagation](../../examples/activity-ring.experiment.json)
- [Delayed credit assignment](../../examples/delayed-credit.experiment.json)
- [8×8 spatial activation](../../examples/spatial-activation.experiment.json)
- [Damped oscillator phase space](../../examples/damped-phase.experiment.json)

Rerun recorded conditions from the evidence inspector. Parameter scans vary one parameter across two to six values while preserving other conditions and operation order. Compare values at a selected sample (sample 0 is the initial state) or the final sample. Save the scan summary and replayable runs together, and attach them to a question or hypothesis.

When an associated question needs review, compare archived scans with the current experiment definition under the original conditions. Preserve the previous evidence and make supporting or contradicting conclusions explicit.

Interactive experiment plots use `ui.items` entries of type `plot`, with a unique ID, line or scatter geometry and one to four scalar output series sharing a unit. An optional scalar output defines the x-axis; otherwise the axis is the interaction sequence.

## Project World and management

Project World (项目世界) collects facts, hypotheses, constraints, decisions, evidence and intermediate representations (IR). It records information freshness and how changes affect related questions and work. Project purpose (项目主旨) links goals to canvas objects and provides shared context to the Manager and Workers.

Attach local project folders using the folder control by the project name. Repository Cognition (仓库认知) records repository layout, entry points, dependency versions and selected file excerpts. Repository observations are read-only and can be refreshed, paused or resumed. The workbench preserves previous evidence when an observation is updated or detached.

The IR inspector records interfaces, behavior, data flow, invariants, acceptance criteria and file mappings. SDK bindings include version constraints, calling signatures, imports, conditions and verification evidence. Changed files or dependencies can invalidate an earlier basis for work.

For explicit repository observation, run:

```sh
node scripts/observe-repository.mjs . --file src/project.mjs
```

Use `--project` and `--observation` to save into a chosen project; `--bind` registers a persistent directory observation; `--onboard` captures a bounded set of linked Markdown documents; `--watch` observes during the terminal session. See the [Chinese technical reference](../../CODEX_MCP.md) for detailed usage.

The Manager may evaluate the current project manually or observe changes continuously. Its role is to determine whether to act or wait, based on goals, evidence, dependencies and available resources. Previous judgments are preserved. Model-assisted judgments require a configured listener and are submitted for review.

When a task's basis changes, review whether to continue with the earlier basis, pause or reassign based on the current one. Select a registered execution resource in Worker details and confirm the assignment. MCP sessions or local Codex Workers can then claim eligible tasks, read the assigned revision, report progress and submit results. Repository write access requires explicit approval and an attached directory.

The workbench records assignments, progress and results. Review structured evidence, IR and experiments before applying them to the project. Per-resource token budgets and an optional shared execution-pool limit constrain external work. Registration does not by itself start an agent.

## API and verification

`GET /api/project` reads a project, `GET /api/projects` lists projects, and `PATCH /api/project` applies ID-based changes using the revision read by the caller. Conflicts return HTTP 409; re-read the project before deciding whether to retry. The native MCP service at `/mcp` shares validation, revision tracking and persistence with the HTTP API.

```sh
node --test tests/*.test.mjs
```

Tests cover project persistence, recovery, branches, MCP, experiment replay, management judgments and canvas projection. See [third-party acknowledgements](../../THIRD_PARTY.md) (Chinese).
