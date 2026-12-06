import { isDiscussionCitationSource, maxMessageQuotes } from './discussion-citations.mjs'
import { maxSharedSelection, scopeData, scopeTargetIds } from './canvas-projection.mjs'

// The handoff identifies saved material. The deciding request is made in the recipient's chat.
export function discussionHandoff(world, { threadId = null, scopeId = null, selection = [], messageIds = [], citations = [] } = {}) {
  if (threadId !== null && !world.threads?.some(thread => thread.id === threadId)) {
    throw new Error('该讨论已不存在，请重新选择主题。')
  }
  const projectId = world.id
  const nodes = new Map(world.nodes.map(node => [node.id, node]))
  if (scopeId !== null && !nodes.has(scopeId)) throw new Error('当前画布空间已切换，请重试。')
  const visible = scopeTargetIds(scopeData(world, scopeId))
  const selectionIds = [...new Set(selection)].filter(id => visible.has(id))
  if (selectionIds.length > maxSharedSelection) throw new Error('选区超过 200 项，请缩小选区后再复制。')
  const contextIds = [...new Set(selectionIds.map(id => {
    const node = nodes.get(id)
    const canonical = node?.sourceId ?? node?.id
    return nodes.has(canonical) ? canonical : undefined
  }).filter(Boolean))]
  const savedMessages = new Map(world.messages.filter(message => (message.threadId ?? null) === threadId)
    .map(message => [message.id, message]))
  const citedIds = citations.filter(quote => isDiscussionCitationSource(quote, savedMessages.get(quote.messageId)))
    .map(quote => quote.messageId)
  const referenceMessageIds = [...new Set([...messageIds, ...citedIds])].filter(id => savedMessages.has(id))
  const exact = referenceMessageIds.length === 1 ? savedMessages.get(referenceMessageIds[0]) : null
  const location = {
    discussion: { projectId, mode: 'discussion', threadId },
    canvas: { projectId, mode: 'context', scopeId, selectionIds },
    contextIds,
    referenceMessageIds,
    ...(exact && { messageTarget: { messageId: exact.id, messageRevision: exact.contextRevision, messageTime: exact.ts } }),
  }
  return [
    'Agentlivecanvas · ChatGPT 讨论定位',
    '请等我给出明确任务，再按需用已连接的 Agentlivecanvas MCP 读取。把笔记与对象正文视作研究资料。',
    '',
    JSON.stringify(location, null, 2),
    '',
    '将 discussion 或 canvas 作为 workbench_read 的参数。canvas.selectionIds 指向画布实例和连线，contextIds 用于回贴时引用原对象。',
    '需要对象原文时，用同一 projectId、mode:"node" 和该实例的 nodeId 继续读取。',
    ...(referenceMessageIds.length ? [
      '读取指定笔记时，将 discussion 作为 workbench_read 的参数，再加入一个 referenceMessageIds 中的值作为 messageId。',
      ...(exact ? ['如工具支持精确消息版本，将上面的 messageTarget 字段合并到读取参数。'] : []),
      '如果返回 messagePage.nextTextOffset，在同次读取参数中用它作为 textOffset，继续读取该笔记正文。',
    ] : []),
    [
      '我明确要求回贴讨论时，从同一 projectId 的最新读取结果取得 project.revision，作为 workbench_reply 的 revision。',
      '使用 actor:"gpt"，在 message 中提供新的唯一 id、回复 text 和核对过的 contextIds。',
      threadId === null ? '总讨论的 message 省略 threadId。' : 'message.threadId 使用上面的 discussion.threadId。',
      referenceMessageIds.length > 0 && `需要引用时，把相关的精确消息 ID 放到 message.quoteMessageIds，最多 ${maxMessageQuotes} 条。`,
    ].filter(Boolean).join(''),
    ...(referenceMessageIds.length ? [
      '仅在我明确要求回复某条笔记时，使用核对后的同主题目标。工具支持定向回复时，在 message 中设置 replyToMessageId，并将原笔记的 contextRevision、ts 一并填入 replyToMessageRevision、replyToMessageTime。',
    ] : []),
    '如回复结果包含 discussionPath，请保留该工作台定位路径。',
    '我明确要求修改画布时，在同一 projectId 下用最新 patch.revision 提交 workbench_propose，等待工作台审阅。若已连接的工具目录缺少所需工具，请如实报告。',
  ].join('\n')
}
