# Agentlivecanvas MCP

通过 Streamable HTTP 接入同一实例的客户端共享 SQLite 项目。独立插件可连接 ChatGPT 与 Codex，本文的本机示例使用 `http://127.0.0.1:4317/mcp` 及示例项目 ID `example-project`。 [远程插件部署](plugin/README.md)

工作台在「协作 → MCP 连接」显示当前项目的连接地址。带 `projectId` 的地址只对该项目提供发现和工具调用。使用未指定项目的本机地址时，可以发现多个项目并在调用时选择。项目文件夹由画板顶部的「添加文件夹」管理。

## 独立 Codex 客户端的本机配置

在受信任项目的 `.codex/config.toml` 中登记本机入口。将 `projectId` 换成画布提供的项目 ID，随后在对应目录新建 Codex 会话。

```toml
[mcp_servers.agentlivecanvas]
url = "http://127.0.0.1:4317/mcp?projectId=example-project"
```

在项目目录核对实际生效的服务配置。

```powershell
codex mcp get agentlivecanvas
```

旧版项目若已经注册 `research_workbench` 并指向同一项目，仍可继续使用；自动连接会识别旧名称，不重复注册或覆盖已有配置。新建连接统一使用 `agentlivecanvas`。MCP 工具名 `workbench_*` 保持兼容。

用一次性命令行覆盖值可以检查本机注册参数，无需写入配置文件。下例仅列出本次配置中的 MCP 服务。

```powershell
codex -c 'mcp_servers.agentlivecanvas.url="http://127.0.0.1:4317/mcp"' `
      -c 'mcp_servers.agentlivecanvas.enabled_tools=["workbench_read"]' mcp list
```

## 远程连接

部署插件后，ChatGPT 与 Codex 通过同一个公开 HTTPS 地址进行 OAuth 授权。远程客户端在工具参数中指定 `projectId`，可通过 `workbench_projects` 查询。截图由研究者主动分享，AI 对项目的改动通过提案审阅。 [服务配置及会话 Worker](plugin/README.md)

## 协作流程

| 工具 | 用途 |
| --- | --- |
| `workbench_projects` | 列出项目和对应的 `projectId` |
| `workbench_read` | `overview` 看全局和项目大纲，`outline` 只读取大纲。以 `mode:"space", scopeId` 查看局部空间，以 `mode:"node", nodeId` 查看对象、复用位置和相关讨论 |
| `workbench_search` | 按正文或标签检索，使用 `scopeId` 限定空间 |
| `workbench_presence` | 以稳定的参与者 ID 发布自己的空间、选区、视角及工作状态，用户可决定是否跟随 |
| `workbench_screenshot` | 以 `participantId` 读取用户主动分享的画布截图，结果附有截图对应的项目版本与视角 |
| `workbench_reply` | 使用读到的 `revision`、`actor` 与 `message` 回复总讨论或指定 `threadId`，并返回回帖链接 `discussionPath` |
| `workbench_propose` | 用 `{id, actor, patch}` 提交项目改动。画布中可查看对象和字段变化，并选择应用或忽略 |
| `workbench_worker` | 领取已批准的 MCP 会话任务，用租约获取上下文、续期、报告进度和提交结果 |

`workbench_read` 的 `context` 模式提供各参与者所在空间、当前选区及待审提案。仅在未指定 `participantId`、`scopeId` 和 `nodeId` 时，默认读取在线研究者的视角。指定 `participantId` 可读取该参与者的视角。仅指定 `scopeId` 可独立查看空间，传 `null` 查看根空间。指定 `nodeId` 会把该对象作为选区，未指定参与者或空间时以该对象所在空间为范围。复用对象在选区中保留当前实例 ID，在研究上下文中使用原对象 ID。

直接读取一组选区时，同时传 `scopeId` 和 `selectionIds`，最多 200 个不重复的画布实例或连线 ID。这次读取使用指定选区，不必指定 `participantId` 或 `nodeId`。对象在 `selection`，连线在 `selectedRelations`。已移出空间、折叠或删除的选区项会列入 `unavailableSelectionIds`。讨论的「复制定位给 ChatGPT」会生成这组参数，并单独保留用于回贴的原对象 ID。

研究者共享视角尺寸时，`viewport` 返回画布像素尺寸、画布坐标范围与按离视口中心距离排列的可见对象。`space` 仍可读取整个空间，已选中的连线单独列在 `selectedRelations`。未选中对象时，研究上下文优先纳入可见对象。`workbench_screenshot` 返回截图拍摄当时的尺寸、相机和选区，之后移动视角只更新实时上下文。

AI 用 `workbench_presence` 提供 `scope`、`selection` 和 `camera:{x,y,z}` 后，研究者可在「协作」主动跟随。30 秒没有更新时，在线和活动标记结束，已分享的视角保留至 `cameraExpiresAt`。再次用同一参与者 ID 发布相机可续留 5 分钟。用相同的 `projectId`、`id`、`actor` 发送 `action:"leave"` 可立即撤回。跟随结束后，研究者留在当前画面。

`context.project` 提供项目主旨和已记录的仓库修订、运行环境与入口摘要。其 `state` 包含项目级需求、约束和决定，已确认记录及其时效，已否定或已取代的记录，开放或待复核的问题，以及正在执行、暂停和待分配的工作。`context.local` 提供选区对象、直接相关的证据与 IR、引用和讨论摘要。Worker 领取任务时也按这套规则读取任务依据。摘要包含对象 ID，需要原文时可继续按对应对象或讨论 ID 读取。

`workbench_read` 使用 `mode:"discussion", projectId, threadId, messageId` 精确读取一条已保存笔记。总讨论传 `threadId:null`。已有笔记身份时，同传 `messageRevision`（原笔记的 `contextRevision`）和 `messageTime`（`ts`），可以识别已删除或重用 ID 的笔记。返回的 `message` 包含原文、引用与已记录的 Codex 来源，`discussionPath` 可在工作台打开该笔记。长正文每次读取最多 4000 个 UTF-16 单元。用 `messagePage.nextTextOffset` 作为下次的 `textOffset`，用 `contextPage.nextOffset` 作为 `offset` 续读引用的画布对象 ID。

用户明确要求回贴时，用刚读到的项目版本作为 `workbench_reply.revision`。`message.contextIds` 引用画布对象，`message.quoteMessageIds` 引用历史笔记。针对同一讨论的具体笔记回贴时，在 `message` 中给出 `replyToMessageId`，并传已知的 `replyToMessageRevision` 和 `replyToMessageTime`。服务保存原笔记身份和摘录，供回帖定位与后续核对。讨论的「复制定位给 ChatGPT」会保留交接所需的消息参数。收到回帖结果后，可将 `discussionPath` 交给用户在工作台打开。超出工具响应大小的回帖仍会保存完整内容，按返回的 `messagePage` 续读。

### 协助 Manager 判断

用 `workbench_read` 的 `manager` 模式读取项目主旨、候选行动、关键依据、执行中的任务、资源余量和近期建议评价。需要核对某个候选的全文时，用其 `contextIds` 继续读取对象。判断应以返回的项目 `revision` 为依据。

用 `workbench_propose` 单独提交管理判断。例如 `patch.management` 可设为 `{"type":"review","id":"wait-for-baseline","judgment":{"action":"wait","reason":"现有基准还缺一次同条件对照。","contextIds":["baseline"]}}`。替换判断 ID、依据对象 ID 和外层 `patch.revision` 后提交。建议推进时用 `action:"suggest"`，并给出候选的 `candidateKey`。发现新机会时，用 `opportunity:{id,title,capability}` 代替 `candidateKey`，并附有效的 `contextIds`。

工作台在「协作」中展示理由、依据和项目版本。采纳后进入 Manager 的判断历史。后续如需执行，可从历史中的建议另行排入任务。

首次采纳某一候选建议时，预览中的 `managementReview.suggestionId` 对应将发布到画布的对象。通过 `workbench_read` 的 `node` 模式读取它时，`suggestion` 指向原项目和判断。属于当前项目管理记录的对象还会返回 `suggestionDecision`。使用其 ID 可从 `management_history` 查询原始依据。

#### 登记可替换 Manager

普通 MCP 客户端继续使用上面的议程和提案，不需要任何后台授权。需要自动推进时，先开启项目持续观察，再由本机工作台登记一个 Manager。示例是在工作台页面的开发者控制台中执行，只授权同一模型评估三次并自动记录等待，其他有效动作仅生成待审提案：

```js
const projectId = 'example-project'
const endpoint = '/api/management/manager-grant?projectId=' + encodeURIComponent(projectId)
const grant = await fetch(endpoint, {method:'POST', headers:{'Content-Type':'application/json'},
  body:JSON.stringify({action:'grant', managerId:'reviewer', model:'default', mode:'listener',
    goal:'核对项目证据并判断是否值得继续', actions:['wait'], capabilities:[], workerIds:[],
    workerModels:[], bindingIds:[], maxCalls:3, maxTaskTokens:0, expiresAt:Date.now()+3600000})}).then(r=>r.json())
```

返回的 `grant.token` 只发给受信任的连接器，切勿放在画布、日志或仓库里。新登记替换原授权，同一项目同时只有一个活动 Manager；不会重置项目历史。用 `{action:'revoke',grantId:grant.id}` POST 至同一接口撤销。授权不会随分支、导入或历史回滚迁移。使用工作台外部暴露的 MCP 端点不能颁发授权。

ChatGPT、Claude、Gemini 或其他执行端使用同一个协议：GET `/api/management/model-review?projectId=…` 检查状态；POST 同一路由时通过请求头 `X-Manager-Token` 传入凭据。自带轮询的连接器看到 `ready` 后提交 `{action:'claim'}`，领取包含项目议程、授权目标、模型标识和到期时间的执行租约。代理自行调用其配置的模型。返回 `{action:'complete',id,leaseId,choice}` 或 `{action:'fail',id,leaseId}`。交互式资源用 `mode:'interactive'` 登记；用户主动访问时显式传 `{action:'claim',interactive:true}`，没有唤醒或隐式调用。附带的 Codex CLI 是一种具体连接器，设置环境变量 `WORKBENCH_MANAGER_TOKEN` 后可使用：

```powershell
$managerCodex = (Get-Command codex).Source
node scripts/workbench-worker.mjs listen-manager --project example-project --workspace D:\Projects\Example --codex $managerCodex --allow-model
```

`actions` 可含 `candidate, wait, suggest, enqueue, assign, unassign, cancel, task-pause, task-review`；未列出的操作保留人工处理。`suggest` 生成可追溯的管理建议，有 `enqueue` 且能力匹配时在同一次提交排入任务；不批准证据解释为结论。限制还包括可选依据对象列表 `scopeIds`（空为项目范围）、任务能力、Worker 标识和模型、可写目录的确切绑定 ID。目标文字只给模型方向，机械边界由这些限制执行。判断可用 `basisIds` 声明额外引用的对象。采用或作废研究结果始终需要人工确认。

`maxCalls` 按成功领取次数预扣，包括失败的评估；`maxTaskTokens` 是每项任务的预计额度，项目/Worker 仍按其并发、累计用量与预留规则检查。服务不代管第三方模型账号，不能替模型提供商保证实际账单。过期、撤销和替换均阻止旧身份提交管理动作，阻止旧授权分配的 Worker 新开工或续租。已开始且租约仍有效的工作仍可报告本次客观执行记录，不能借此自动发布结论。按 Ctrl+C 可以停止本机监听，但不会代替撤销项目授权。

授权 `candidate` 后的 Manager 可在 `complete.choice` 中返回 `{action:"candidate",reason,anchorIds,patch}`。`anchorIds` 必须是正式依据对象；每个新增研究对象都要通过连线或层级连到其中之一。此路径只起草研究节点、位置和连线，无运行代码、修改权限或声称已有实验结果的字段。提交返回候选 ID；正式 World 仍不变。候选/收据中的 `managerOrigin` 记录与来源项目对象的关联，不含调用凭据。

若有意让同一 Manager 修订自己的待审结构，向 `model-review` POST `{action:"claim-edit",proposalId,reviewId}`。每次成功领取消耗一次评估额度，返回当前候选全文、独立 `leaseId` 和截止时间；不会因用户编辑自动唤起模型。用 `{action:"complete-edit",proposalId,reviewId,leaseId,patch}` 交回修订。用户先修改会使旧稿拒写；Manager 必须重读并领取新版本，不能替用户 rebase、接受、拒绝。画布由人采纳当前整组修改后才会产生新的正式依据，启动 Worker 仍需另一项执行授权。这里的授权界线在合作的客户端和受信任的本机工作台之间，不是对拥有本机访问权的其他程序的操作系统隔离。

用 `mode:"management_history"` 按时间倒序读取管理判断，使用 `decisions.nextOffset` 续读。增加 `decisionId` 后，`decision` 返回当时记录的行动与理由，`recordedRevision` 是判断写入版本，后续评价另见 `feedback`。`basis.revision` 是该判断使用的项目版本。`basis.context` 以判断当时的时间读取证据、IR 与讨论。管理观察中明确记录的讨论见 `basis.observedDiscussion`。若旧版或导入项目缺少同一项目的原始快照，`basis.available` 为 `false`。

判断依据默认显示当时的项目主旨。增加 `nodeId` 可查看该版本中的对象正文与位置，包括后来删除的对象和复用实例。长正文可用 `textOffset` 和 `textLength` 续读，每次最多 4000 字符。观察记录的对象、讨论和其他变更 ID 可用 `offset` 和 `limit` 分页。

任务依据变化时，`manager` 返回任务的 `basisChange.revision` 和 `basisOptions`。可用 `workbench_propose` 提交独立的任务复核，将 `patch.management` 设为 `{"type":"taskReview","id":"task-id","decisionId":"review-id","observedRevision":17,"disposition":"pause","reason":"原依据变更，暂停核对"}`。填入任务和依据的真实版本、选用给出的处置选项，并在外层填写读取时的 `patch.revision`。复核由工作台用户采纳后生效。

`manager` 给出待分配任务的 `availableWorkerIds`。可用 `workbench_propose` 提交 `{"type":"assign","id":"task-id","decisionId":"assignment-id","workerId":"worker-id","reason":"选择该执行资源的理由"}`，同样使用读取时的项目版本。用户采纳后，指定 Worker 才能领取。

用 `mode:"repository"` 列出项目观测过的仓库。加上观察对象的 `nodeId` 可读取文件列表，再传列表中返回的 `repositoryPath` 以获取该文件已保存的摘录、可定位的标题或代码声明和既有 IR 映射。`location` 可放入提案的 `semantic.ir.code`。其中 `revision:"working-tree"` 表示定位来自工作树，`observed` 指明摘录依据。此模式只读取已入库的证据。

仓库明细还返回根目录结构 `layout` 和从 `package.json` 观察到的 `npmScripts` 名称。目录结构和文件列表各自使用 `offset`、`limit` 分页，`layout.truncated` 表示扫描只记录了前一部分根条目。

在 `repository` 模式下选定观察对象后，`dependencies` 按 `dependencyOffset`、`dependencyLimit` 单独分页，提供已保存的声明与锁定、安装版本，以及对应路径。用 `mode:"sdk", nodeId` 读取指定 IR 的 API 与 SDK 绑定。`sdkBindings.items` 逐项返回完整的 `binding` 和当前 `status`，可按 `nextOffset` 续读。更新 IR 的绑定使用 `semantic.ir.bindings`。`current` 表示已核验的绑定与现有观察版本匹配，`changed` 表示超出核验版本范围，`unknown` 表示缺少或无法比较证据，`unverified` 表示待核验。

用 `mode:"comparison", projectId:"研究分支ID"` 读取当前原项目与分支的版本、分支画布改动，以及两边保存的实验记录。用 `nextExperimentOffset` 和 `changes.nextOffset` 分别续读实验和画布改动，参数为 `offset` 和 `changeOffset`。指定 `experimentId` 后可以用 `runOffset` 读取较早的运行记录。需要逐步轨迹或原始定义时，使用相应记录的项目 ID 和证据 ID 调用 `mode:"node"`。

用 `mode:"discussion", threadId` 读取该讨论，传 `threadId:null` 读取总讨论。AI 来源可声明为 `gpt`、`codex` 或 `agent`。操作其他项目时传入 `projectId`，默认使用最初的项目。大纲更新使用 `patch.outline` 的 `title` 和 `text` 字段。较长的大纲根据 `outlinePage.nextTextOffset` 续读，传入 `textOffset`。

通过工作台发给 Codex 的用户请求和实际生成的回帖可在 `messages.items[].codexRun` 查看对应任务。请求显示最新尝试，回帖显示生成那条回帖的尝试。`status`、`lastTransition` 和 `lastPhase` 来自已保存的任务记录，当前活动仍从 `context` 中查看。`basisRevision` 是执行依据，笔记的 `contextRevision` 是写入版本。`requestMessageId`、`requestAvailable` 和可选的 `replyMessageId` 说明讨论两端是否还能定位。`retryOf` 链接上次尝试，`basisChangedAtResult` 与 `currentBasisChange` 分别表示回写时留下的依据变更与当前记录中的变更。

`patch.revision` 来自读取的项目版本。普通画布提案可基于仍保留的历史版本提交，并在当前画布上按对象 ID 和字段投影；已存在的对象以更新形式呈现，已体现在正式画布的修改不重复审阅。待审提案和原始预览随项目保存，重启后可继续审阅。重试原提交使用原 ID；补充或修订同一普通待审候选时使用原 ID、当前 `reviewId` 和最新项目 `revision`，只提交要更新的字段，其他候选改动保留。真正改变的同一字段或引用依据需要用户核对；不可核验的历史候选仍可查看，但不直接采纳。Worker 回写、管理判断、讨论和重跑实验须依据最新项目重新提交。实时视角和分享的截图随在线会话过期。

用 `workbench_read` 的 `mode:"proposal", projectId, proposalId` 查询提案状态。`proposal.status` 为 `pending`（待审）、`applied`（已采纳）或 `dismissed`（已忽略）。已处理的回执记录 `basedOnRevision`、`resolvedRevision` 和 `resolvedAt`。处理后仍可用同一 ID 提交新的提案。要查某次审阅，请把提交时返回的 `reviewId` 与 `proposalId` 一起传入。`proposal.reviewPath` 可在工作台打开该审阅。省略两者可读取当前项目的处理回执，默认每页 12 条、最多 30 条。用 `receipts.nextOffset` 作为下次请求的 `offset`。

通过 `experimentRun` 提交的实验在待审时可查看计划的 `experimentEvidence`。采纳回执里的 `experimentEvidence.id` 指向当次记录的证据。对于参数扫描，该 ID 指向扫描汇总，各轮运行的证据 ID 按顺序列在 `experimentEvidence.trials`。用 `workbench_read` 传入 `mode:"experiment_run"`、同一 `projectId`、单轮证据 ID 作为 `nodeId`，以及 `resolvedRevision` 作为 `revision`，可分页读取采纳时的实验轨迹，即使该证据后来已移出画布。关闭提案后只保留审阅记录。

### 创建参数实验

例如用同一提案新增一个有参数、状态和曲线的刺激响应实验。把 0 替换为读到的项目版本，并按现有组选取位置。

```json
{
  "id": "stimulus-experiment",
  "actor": "codex",
  "patch": {
    "revision": 0,
    "nodes": [{
      "id": "stimulus-response",
      "kind": "experiment",
      "text": "刺激响应",
      "experiment": {
        "version": 1,
        "parameters": [{"id":"stimulus","label":"刺激强度","min":0,"max":2,"step":0.1,"default":1}],
        "steps": 48,
        "states": [{"id":"activity","initial":0,"update":["+",["*",0.8,"activity"],["if",["<","step",8],"stimulus",0]]}],
        "outputs": [{"id":"activation","label":"活动强度","value":"activity"}]
      }
    }],
    "positions": [{"id":"stimulus-response","x":0,"y":0,"w":360,"h":430}]
  }
}
```

表达式使用数字、变量和运算数组，支持基本四则运算、比较和条件。`experiment` 对象也是可单独分享的 `.experiment.json` 文件格式。`presentation.view` 可选 `trace`、`table` 或 `summary`。打开实验调节参数，选择「记录为证据」即可把定义、输入和输出存入项目。完整定义和运算约束见 [实验运行器](src/experiment.mjs)。

便携的 `version: 2` 定义支持事件驱动组件。用 `parameters`、`states`、`actions` 和 `outputs` 声明输入、初始状态、按钮动作和输出，再用 `ui.layout` 的 `stack` 或 `grid` 排列 `ui.items`。参数调整和按钮动作按顺序写入证据，重放同一份事件记录时会重建同样的状态和输出样本。 [完整组件定义与回放示例](tests/experiment.test.mjs#L88)

`version: 3` 复用同样的控件和事件格式，并允许作者编写数值过程。用 `['let', 'name', value, body]` 定义局部变量，可在 `functions` 声明 `{id, args, body}` 并用 `['call', 'functionId', ...args]` 调用。函数通过显式参数接收数据。`['fold', count, seed, 'index', 'result', body]` 从 `seed` 开始逐次计算，索引从 0 开始，最多迭代 512 次。整次运行的求值次数上限是 200,000。浏览器与服务端使用同一解释器和回放规则。 [牛顿迭代组件示例](tests/experiment.test.mjs#L156)

`version: 4` 将计算逻辑放入 `program: {language: "workbench/1", source: "..."}`，界面仍通过 `parameters`、`actions`、`outputs` 和 `ui` 声明。程序可用 `(state activity 32 expression)` 声明向量状态，用 `(action advance (activity expression))` 在按钮事件中更新状态，用 `(output units 32 activity)` 声明向量输出并配置 `vector` 控件。`generate` 生成向量，`at` 从 0 开始索引，`length` 读取长度，`random` 按显式种子和索引返回确定性的数值。工作台的受限解释器负责运行和逐项重放。 [完整的可导入实验](examples/activity-ring.experiment.json)

用 `workbench_run_experiment` 传入 `projectId`、`revision` 和 `nodeId` 运行已保存的实验，也可用 `definition` 代替 `nodeId` 来试运行刚编写的便携实验。`definition` 直接传 `.experiment.json` 的完整 JSON 对象，上限 128 KiB，支持版本 1 至 4。定步实验用 `inputs` 提供参数，交互实验用 `events` 提供动作和参数修改。返回最终输出及可用 `offset`、`limit` 续读的样本。草稿结果带有 `draft: true`，可以修改定义后重新试运行。

交互事件可使用 `{"type":"action","id":"stimulate"}` 执行动作，或用 `{"type":"set","id":"x","value":5}` 改一个参数。`{"type":"set-many","values":{"x":5,"y":2}}` 同时设置 2 至 12 个不同参数。所有数值都须满足各自参数范围，归档与回放只记录一步和一个样本。

试运行不写入画布或证据。确认草稿后，通过 `workbench_propose` 的 `patch.nodes[].experiment` 把定义交给协作审阅。采纳后可直接在画布上使用控件，也可以通过 `nodeId` 运行。

要留下实验证据，在 `workbench_propose` 的 `experimentRun` 提供相同的运行条件。可加 `question: {id, meaning}`，其中 `meaning` 为 `supports` 或 `contradicts`。服务按指定版本重跑并生成待审证据。返回的 `reviewPath` 是相对于工作台地址的审阅入口，可直接打开对应项目的提案。采纳后的轨迹可用 `workbench_read` 的 `experiment_run` 模式按证据节点 ID 分页读取。

按原证据重跑时，将证据 ID 放入 `referenceEvidenceId`，工作台按记录恢复输入和交互步骤。原证据关联候选解释时，可在 `question.targetId` 指定该候选解释。只有目标、支持或反驳关系与原记录一致，且条件保持一致，这次复验才会解决对应的复核提醒。

扫描一个参数时，同时提供 `nodeId`、`referenceEvidenceId` 和 `sweep: {parameterId, outputId, values, sampleIndex?}`，其中 `values` 有 2 至 6 个不同的数值。工作台用基线存档里的定义和操作顺序运行各轮。指定 `sampleIndex` 时，各轮的 `measured` 为该样本的测量值。序号 0 为初始状态，后面的序号对应步骤或交互。省略时沿用各轮的 `final` 末值。试运行省略 `offset` 和 `limit`。将同样的条件交给 `workbench_propose` 的 `experimentRun` 后，可一次审阅汇总、各轮轨迹以及可选的研究问题关联。采纳回执的 `experimentEvidence.id` 指向汇总，`experimentEvidence.trials` 提供各轮证据。使用各轮 ID 与 `resolvedRevision` 可读取原始轨迹。

向量控件可用 `{"type":"vector","id":"units","select":"target"}` 将点选绑定到参数 `target`。参数须声明 `integer: true`、`min: 0`、`max: 分量数减 1` 和 `step: 1`。点选或按方向键会生成普通参数事件，可以和按钮动作一起归档、重放。已存证据保留当次选中的单元。

版本 4 的空间场控件可用 `{"type":"field","id":"field","columns":8,"select":{"x":"x","y":"y"},"range":[0,1]}` 将向量按行显示。列数须整除向量长度，且至少有两行两列。点选格子或用键盘移动会按一次 `set-many` 更新坐标。两轴各绑定一个整数参数，从 0 到该轴长度减 1，步进为 1。省略 `select` 可只读查看。可选的 `range` 用两个有限的递增值固定各帧色阶。 [可导入的空间场实验](examples/spatial-activation.experiment.json)

## 从本机运行单项 Codex Worker

「Worker → 执行资源」可选择已登记的 Codex Worker、绑定仓库和监听模式，直接启停派工或讨论监听。启动允许监听领取相应任务并使用本机 Codex 账号。工作台核对版本和执行权，保存状态及结果。工作区开发需要明确允许写入，工作台启动的监听会随服务停止。

终端仍可运行指定任务或直接开启监听。`--allow-model` 授权本次命令使用当前 Codex 账号调用模型。

### 登记资源

在工作台打开「Worker → 执行资源」，选择「登记执行资源」。执行方式可选「本机 Codex · 只读研究」或「本机 Codex · 工作区开发」。登记后可在资源条目中找到启动命令所需的 Worker ID。

只读资源适合研究、设计和评审。开发资源增加编码与测试能力，执行时使用原生 `workspace-write` 沙箱。用命令行登记开发资源或运行开发任务时，须显式传入 `--allow-workspace-write`。本次调用的审批策略由命令设置，额外权限请求会被拒绝。 [Codex 沙箱与审批](https://learn.chatgpt.com/docs/sandboxing)

```powershell
$workerUrl = 'http://127.0.0.1:4317'
$workerProject = 'example-project'
node scripts/workbench-worker.mjs register --url $workerUrl --project $workerProject --worker codex-reader
node scripts/workbench-worker.mjs register --url $workerUrl --project $workerProject --worker codex-developer --allow-workspace-write
```

使用其他工作台实例时替换地址和项目 ID。可通过 `--model` 登记具体模型，并在执行时传入相同值。重复传入 `--scope` 可登记该资源适用的空间 ID。

「Worker → 执行资源」会分别显示派工与讨论监听的实时状态。监听空闲表示已有进程在等待领取，实际领取仍须满足项目依据、权限和配额。监听未连接时可以先确认分配，也可以在终端用 `run` 单次执行。

MCP 的 `manager` 模式会在排队任务中返回 `readyWorkerIds`，列出当前有对应空闲监听且满足领取条件的 Worker。普通任务的 `availableWorkerIds` 还可包含需要等监听接入或由终端单次启动的资源。

### 托管钩子

在 Windows 上，Worker 和 Manager 监听器在领取工作前及启动 Codex 前检查本机的 `%ProgramData%\OpenAI\Codex\requirements.toml`。发现其中配置或强制启用钩子时，启动和恢复默认停止。管理员强制的钩子在临时会话中仍然生效。 [Codex 托管钩子说明](https://learn.chatgpt.com/docs/hooks#managed-hooks-in-local-codex)

只有确实授权本次命令期间的钩子及其外部影响时，才在对应的 `run`、`resume`、`listen`、`listen-assigned` 或 `listen-manager` 命令加上 `--allow-managed-hooks`。该选项每次单独指定，模型调用仍需要 `--allow-model`。执行器遵守 Codex 的托管策略。检查范围是本机 Windows 系统策略文件，云端策略还应在对应的管理界面核对。

### 领取已确认的任务

在 Worker 的任务详情确认分配，或在「协作」采纳 Manager 的分配建议。用任务指定的 Worker ID 启动监听。

```powershell
$assignedCodex = (Get-Command codex).Source
node scripts/workbench-worker.mjs listen-assigned --project example-project --worker codex-reader --workspace D:\Projects\Example --codex $assignedCodex --allow-model
```

示例使用只读 Worker。登记为工作区开发的 Worker 需使用其自己的 ID，并显式传入 `--allow-workspace-write`。`listen-assigned` 接收分配给指定资源的任务。执行器领取前会核对当前分配、任务依据和资源配额。任务详情可撤回尚未领取的分配。导入项目会保留历史理由，待领取任务须在新项目中重新确认。按 Ctrl+C 停止监听。

对已添加文件夹的项目，分配可写 Worker 时由用户确认工作目录。MCP 提案可从 `manager.executionRepositories` 读取目录的 `id` 和 `bindingId`，提交为 `repositoryId` 和 `repositoryBindingId` 供用户审阅。执行端实际工作目录须与获准目录一致，重新关联后需要重新批准。

### 从讨论发起研究

登记 `codex-reader` 后，在本机终端启动讨论监听。

```powershell
$workerCodex = (Get-Command codex).Source
node scripts/workbench-worker.mjs listen --url $workerUrl --project $workerProject --worker codex-reader --workspace D:\Projects\Example --codex $workerCodex --allow-model
```

在任意项目讨论中输入问题并选择「交给 Codex」。同一次保存会写入原消息和只读任务，消息下方显示适用的只读资源和讨论监听是否就绪。`listen` 只领取本项目中符合其登记空间、并发和额度的讨论请求，会给模型当前画板依据、原始请求及该讨论此前的相关消息。成功结果和回复在同一项目版本中保存。过长结果可在「查看任务」中读全。失败或取消可在任务状态中查看。按 Ctrl+C 停止监听并暂停当前执行。

### 开始与继续

在工作台安排任务并保持「待分配」。将 `TASK_ID` 替换为任务详情中的 ID。脚本先校验项目版本并取得执行权，再启动 Codex，传入项目主旨、任务范围和关联对象摘要。

```powershell
$workerCodex = (Get-Command codex).Source
node scripts/workbench-worker.mjs run --url $workerUrl --project $workerProject --worker codex-reader --task TASK_ID --workspace D:\Projects\Example --codex $workerCodex --allow-model
```

开发任务使用 `codex-developer`，并选择您授权修改的工作目录。

```powershell
node scripts/workbench-worker.mjs run --url $workerUrl --project $workerProject --worker codex-developer --task TASK_ID --workspace D:\Projects\Example --codex $workerCodex --allow-model --allow-workspace-write
```

工作台暂停或取消任务、终端收到 Ctrl+C、执行权失效或达到运行时限时，脚本会结束当前 Codex 进程。工作区已经产生的编辑可继续检查。默认时限为 20 分钟，可用 `--timeout` 指定秒数。

执行端报告的阶段会出现在「协作」「Worker」及相关讨论内。打开任务可以查看命令和工具调用计数，以及 Codex 文件变更事件报告的工作区相对路径。暂停、中断、取消或完成时，最近的进度与任务历史同版本保存。过程记录只保存结构化阶段、计数和路径，命令正文、终端输出和模型推理不随进度发布。

普通任务的最终报告可使用 `workbench-worker-result/v1`，在 `summary` 里保留 Markdown，在 `writeback.evidence` 给出证据，在 `writeback.ir` 给出任务已有 IR 对象的 SDK 绑定或代码映射。新证据的 `key` 可通过绑定的 `evidenceKey` 引用。`writeback.experiments` 可用 `{key, title, definition, contextIds?}` 新建实验，或用 `{key, objectId, definition}` 修订任务已捕获的实验定义。运行器把草案和执行报告一起保存。您在「Worker」打开「审阅写回」后，可从「协作」试运行拟议定义或采纳指定版本的提案。纯 Markdown 报告、讨论回复以及有原报告但缺少本地执行历史的导入项目都可以继续查阅。

项目主旨、任务对象或其上游依据变化时，Manager 会显示受影响的任务及变更版本。可选择沿用原依据、暂停或采用当前依据重新安排。沿用原依据保留当前执行权和原始版本。重新安排会暂停当前执行，复核后由原 Worker 启动新进程。旧依据产生的结果会带着原始版本和影响范围回写，供 Manager 决定留档或作废。

执行端约每 8 秒续期一次。工作台连续 30 秒未收到续期时会暂停任务并记录中断。从界面主动暂停或取消会撤销写回权，名额保留到执行端确认原进程退出或租约到期。服务重启后仍按已保存的到期时间处理。

使用同一工作台数据库的项目可在「Worker → 执行资源 → 全局执行池」设定共享的外部执行并发。名额用满时，监听模式会继续等待，单次运行会收到并发占满提示。名额释放后，可用原 Worker 继续已暂停的任务，新进程会读取当前项目资料和本地文件。下例用于开发资源，只读资源使用 `codex-reader`，省略写权限选项。

```powershell
node scripts/workbench-worker.mjs resume --url $workerUrl --project $workerProject --worker codex-developer --task TASK_ID --workspace D:\Projects\Example --codex $workerCodex --allow-model --allow-workspace-write
```

任务详情保存最终报告，以及客户端回报的输入、输出 token 总用量。Worker 与工作台的交互已用隔离项目和模拟执行器验证。 [Codex 非交互执行](https://learn.chatgpt.com/docs/non-interactive-mode)

## 画布卡片与排版指南

向画布提交节点或位置提案（`workbench_propose` 中的 `nodes` / `positions` / `groups`）时，完整规范见 [画布卡片与空间排版指南](docs/CANVAS_LAYOUT_GUIDE.md)：

- **增量加卡默认不重排**：向已有画布或子空间添加新卡片时，除非用户明确要求「重排 / 整理排版」，否则严禁改动既有卡片的位置与尺寸；只需为新卡片选定最合适的尺寸与就近无重叠位置。
- **4 档尺度与全文容纳**：Hero 锚点 `400–440×240–280`、支柱/枢纽 `360–400×200–225`、核心推演 `320–360×175–196`、轻证据 `260–300×135–158`，并按正文字符数与换行计算高度防止文字截断。
- **尺度表达语义**：四档是参考范围，不是配额；同级候选、对照实验和并列分支可保持相近尺寸及对齐，小型或同级空间不必凑够三档。
- **留白分组优先**：同簇间距 `64–96px`，跨簇留白 `140–240px`；优先用空间留白分段，除非用户明确要求可折叠容器，否则不要主动创建 `groups` 框。
- **连线标注完整显示**：带文字标注的连线须保证弧长 `L >= (labelWidthPx + 36) / 0.78`（4 字 `>= 110px`、6 字 `>= 140px`、8 字 `>= 170px`、10 字 `>= 200px`、12 字 `>= 230px`），避免画布渲染成 `…` 截断或压到邻卡。
