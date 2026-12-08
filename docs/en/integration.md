# MCP and deployment

[Project home](../../README.md) · [简体中文](../zh-CN/integration.md) · [User guide](guide.md)

## Local Codex connection

Start the local workbench first. In Collaboration → MCP Connection (协作 → MCP 连接), copy the current project's endpoint. Register it in a trusted project's `.codex/config.toml`, replacing the example project ID:

```toml
[mcp_servers.agentlivecanvas]
url = "http://127.0.0.1:4317/mcp?projectId=example-project"
```

Open a new Codex session in that directory. Check the configured service with `codex mcp get agentlivecanvas`.

The endpoint uses Streamable HTTP. A project-specific endpoint restricts discovery and calls to that project; the unscoped local endpoint can list projects. The workbench can also configure the MCP entry for an attached local project folder.

## Agent workflow

| Tool | Purpose |
| --- | --- |
| `workbench_projects` | List projects and IDs. |
| `workbench_read` | Read the outline, spaces, objects, context, discussions, proposals, repository observations, experiments or management state. |
| `workbench_search` | Search object text and tags. |
| `workbench_presence` | Share an agent's current selection, view and activity. |
| `workbench_screenshot` | Read a screenshot intentionally shared by a participant. |
| `workbench_run_experiment` | Preview a definition or rerun archived conditions without writing evidence. |
| `workbench_reply` | Reply to a project discussion with the current revision. |
| `workbench_propose` | Submit revision-based changes or experimental evidence for review. |
| `workbench_worker` | Claim approved assignments, read the pinned context, renew the lease, report progress and submit results. |

Read the project revision and relevant context first. Use stable object IDs and submit proposals for the researcher to review. Re-read after a revision conflict instead of blindly retrying. Manager judgments may recommend waiting or acting; actual dispatch is subject to approval and resource checks.

## Local Workers

In Worker → Execution Resources (Worker → 执行资源), register a local Codex read-only or workspace-development resource. Attach a repository and choose a listener mode. A discussion listener processes approved discussion requests; an assignment listener processes tasks assigned to that Worker.

A terminal-based read-only listener can also be launched explicitly:

```powershell
$codex = (Get-Command codex).Source
node scripts/workbench-worker.mjs listen --url http://127.0.0.1:4317 --project example-project --worker codex-reader --workspace D:\Projects\Example --codex $codex --allow-model
```

Register the matching Worker ID first. Replace the project ID and workspace with the actual ones. The flag authorizes use of the local Codex account for that run. Workspace development requires a matching write-enabled resource and explicit write authorization. Managed hook policies are checked before launching. The workbench's managed listeners stop with its service.

## Remote ChatGPT and Codex

A cloud-hosted client cannot connect directly to the computer's loopback address. Use an existing authorized gateway, or deploy a standalone service with HTTPS and OAuth. Do not expose the unauthenticated local desktop endpoint directly to the internet.

In a development environment with project dependencies installed, configure the public HTTPS origin and build:

```sh
npm run build:plugin
```

Set `CANVAS_PUBLIC_ORIGIN` when building the plugin package. The build produces the standalone service in `dist-plugin/` and, when the public origin is set, the plugin package in `dist-plugin/package/agentlivecanvas/`. Run the deployed service with `node dist-plugin/launch.mjs`.

The service binds to loopback. Configure a same-host HTTPS reverse proxy that preserves the public Host header and does not buffer the canvas event stream. Configure the following service environment variables:

| Variable | Purpose |
| --- | --- |
| `CANVAS_PUBLIC_ORIGIN` | Public HTTPS origin; remote MCP is at `/mcp`. |
| `CANVAS_DATABASE` | Absolute path to the persistent SQLite database. |
| `CANVAS_PORT` | Internal port, default 4328. |
| `CANVAS_WEB_PASSWORD` | Random browser password, at least 32 non-whitespace ASCII characters; user name is `canvas`. |
| `CANVAS_OAUTH_ISSUER` | OAuth issuer matching the introspection response. |
| `CANVAS_OAUTH_INTROSPECTION_URL` | HTTPS RFC 7662 token introspection endpoint. |
| `CANVAS_OAUTH_INTROSPECTION_CLIENT_ID`, `CANVAS_OAUTH_INTROSPECTION_CLIENT_SECRET` | Service credentials for token introspection. Keep them private. |

The provider must support authorization code flow with PKCE S256 and grant `canvas:access` to authorized users. The token audience must include the public MCP URL; introspection returns `active`, `iss`, `sub`, `aud`, `exp` and `scope`. DCR is the default plugin client mode; set `CANVAS_OAUTH_CLIENT_MODE=cimd` when the provider supports CIMD. Browser and MCP authorization are separate.

The portable deployment provides the shared project, evidence, discussions, experiments, collaboration and management state. Host-folder observation, local PDF extraction and managed local Codex are desktop-host capabilities.

For the complete, currently Chinese, parameter-level references, see [MCP and Worker reference](../../CODEX_MCP.md) and [plugin deployment reference](../../plugin/README.md).

## Inline canvas candidates

`GET /api/collaboration/proposals/:id/candidate` returns the pending review token, historical basis, and full changed rows in `before` and `after` (nodes, positions, edges in `relations`, groups). A row on only one side is an addition or deletion. These rows overlay the **basis**, not the current project when stale. Draw them in a separate layer; never use them as task inputs. One proposal is one atomic change set, not separate approvals for each row.

For editable canvas proposals, copy the returned graph `patch`, adjust a candidate's position, text, properties or connections, and POST `{reviewId, basisRevision, patch}` to that same URL from the workbench. Submit the complete patch. Keep the reviewed subjects and operation types; new unrelated changes require a new proposal. Source attribution, recorded runs, Manager decisions and Worker results are not editable here. The server returns a new review ID without writing the project. Follow `previousReviewId` with `GET .../candidate?reviewId=...` to inspect earlier revisions, including after settlement.

After a stale-basis conflict, use the existing `/renewal` comparison. For an overlapping edit, read the live rows and submit an explicitly reconciled patch at the current revision with `rebase: true`. Review it before POSTing `{action: "apply" | "dismiss", reviewId, basisRevision}` to the proposal itself; old tabs cannot settle an edited review.

## Read a canvas context

`GET /api/project/context?projectId=…` accepts `nodeId` for a single object, `scopeId` for a space (omit for root), or `scopeId` with repeated `selectionId` for a selection in that space. Selecting an edge also reads its endpoint objects. `workbench_read` with `mode: "context"` exposes the same `address`, `context`, and `work` blocks alongside its existing preview fields.

`context` carries canonical research objects, semantic links, citations and discussions. `work` contains bounded lists of related pending proposals, Manager suggestions, Worker tasks/progress/results, experiment definitions/runs and review state. Rows refer to existing IDs; they are not extra canvas objects. Results indicate their counts and show up to six entries per list; read the original object/record through its dedicated endpoint for detail. A related Manager authorization summary is informational; it never replaces permission checks on an action. No alternate write/approval channel is provided.
