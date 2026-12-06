import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { isDiscussionCitationSource } from '../src/discussion-citations.mjs'
import { discussionEvidenceDraft } from '../src/project.mjs'

async function start(t) {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const root = `http://127.0.0.1:${server.address().port}`
  async function request(path, method = 'GET', body) {
    const response = await fetch(root + path, { method, ...(body === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }) })
    return { status: response.status, body: await response.json() }
  }
  let world = (await request('/api/project')).body
  async function patch(changes, expected = 200) {
    const response = await request('/api/project', 'PATCH', { revision: world.revision, ...changes })
    assert.equal(response.status, expected, JSON.stringify(response.body))
    if (response.status === 200) world = response.body
    return response.body
  }
  return { patch, request, read: () => world }
}

const note = (id, text, extra = {}) => ({ id, text, contextIds: [], ...extra })

test('quoted notes store canonical excerpts separately, survive original deletion, and cannot create an empty Codex request', async t => {
  const { patch, request, read } = await start(t)
  const raw = '证'.repeat(599) + '🐉' + '未截入的结尾'
  await patch({ thread: { id: 'source-topic', title: '原始讨论', contextIds: [] },
    message: note('original', raw, { sender: 'gpt', threadId: 'source-topic' }) })
  const source = read().messages.at(-1)
  const input = note('comment', '这是我的实际观点。', { quoteMessageIds: ['original'] })
  await patch({ message: { ...input, citations: [{ messageId: 'original', excerpt: '伪造' }] } }, 400)
  await patch({ message: { ...input, quoteMessageIds: ['original', 'original'] } }, 400)
  await patch({ message: { ...input, quoteMessageIds: ['comment'] } }, 400)
  await patch({ removeMessages: ['original'], message: input }, 400)
  await patch({ message: input })
  const comment = read().messages.at(-1)
  assert.equal(comment.text, input.text)
  assert.equal(comment.quoteMessageIds, undefined)
  const citations = [{ messageId: 'original', sender: 'gpt', sourceTime: source.ts, sourceRevision: source.contextRevision,
    excerpt: '证'.repeat(599), truncated: true }]
  assert.deepEqual(comment.citations, citations)
  assert.equal(isDiscussionCitationSource(citations[0], source), true)

  const bad = (await request(`/api/projects/${read().id}/export`)).body
  bad.document.messages.at(-1).citations[0].excerpt = '篡改摘录'
  assert.equal((await request('/api/projects', 'POST', { id: 'invalid-copy', title: '失真副本', document: bad })).status, 400)

  await patch({ message: note('quote-only', '', { quoteMessageIds: ['original'] }) })
  assert.equal(read().messages.at(-1).text, '')
  assert.equal(discussionEvidenceDraft(read(), ['quote-only']).sources[0].excerpt, '证'.repeat(599) + '…')
  const enqueue = requestMessageId => ({ type: 'enqueue', id: 'quote-task', capability: 'research', scopeId: null, requestMessageId })
  await patch({ message: note('empty-request', '', { quoteMessageIds: ['original'] }), management: enqueue('empty-request') }, 400)
  assert.equal(read().messages.some(message => message.id === 'empty-request'), false)
  await patch({ message: note('request', '请复核这条材料。', { quoteMessageIds: ['original'] }), management: enqueue('request') })
  assert.deepEqual(read().management.tasks.at(-1).discussion.citations, citations)

  await patch({ removeMessages: ['original', 'request'] })
  await patch({ message: note('unavailable', '过时草稿', { quoteMessageIds: ['original'] }) }, 400)
  await patch({ message: note('original', '这个 ID 现在属于另一条消息。') })
  assert.equal(isDiscussionCitationSource(citations[0], read().messages.at(-1)), false)
  const bundle = (await request(`/api/projects/${read().id}/export`)).body
  const replica = await request('/api/projects', 'POST', { id: 'quote-archive', title: '讨论档案', document: bundle })
  assert.equal(replica.status, 201, JSON.stringify(replica.body))
  assert.deepEqual(replica.body.messages.find(message => message.id === 'comment').citations, citations)
  assert.deepEqual(replica.body.management.tasks.at(-1).discussion.citations, citations)
})

test('an MCP reply links to a specific source message even after import resets the project revision', async t => {
  const { patch, request, read } = await start(t)
  const threadId = 'marked-topic'
  await patch({ thread: { id: threadId, title: '对话目标', contextIds: [] }, message: note('root-source', '根讨论的笔记') })
  await patch({ message: note('original', '明确选中的笔记', { threadId }) })
  const original = read().messages.at(-1)
  const { id: projectId, revision } = read()
  const target = { replyToMessageId: original.id,
    replyToMessageRevision: original.contextRevision, replyToMessageTime: original.ts }
  async function tool(name, args, expectError = false) {
    const response = await request('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    assert.equal(response.status, 200)
    assert.equal(response.body.result.isError, expectError, JSON.stringify(response.body))
    return response.body.result.structuredContent
  }
  const replyInput = { projectId, actor: 'gpt', revision,
    message: note('reply-id', '对原笔记的具体回复。', { threadId, ...target }) }
  await tool('workbench_reply', { ...replyInput, message: { ...replyInput.message, replyToMessageId: 'root-source' } }, true)
  const result = await tool('workbench_reply', replyInput)
  assert.deepEqual(result.message.replyTo, { messageId: original.id, sourceRevision: original.contextRevision,
    sourceTime: original.ts, sender: 'user', excerpt: original.text })
  assert.equal(result.message.replyToMessageId, undefined)
  const url = new URL(result.discussionPath, 'http://127.0.0.1')
  assert.equal(url.searchParams.get('projectId'), projectId)
  assert.equal(url.searchParams.get('message'), result.message.id)
  assert.equal(url.searchParams.get('messageRevision'), String(result.message.contextRevision))
  assert.equal(url.searchParams.get('messageTime'), result.message.ts)
  const exact = await tool('workbench_read', { mode: 'discussion', projectId, threadId, messageId: result.message.id,
    messageRevision: result.message.contextRevision, messageTime: result.message.ts })
  assert.deepEqual(exact.message, result.message)
  assert.equal(exact.discussionPath, result.discussionPath)

  const bundle = (await request(`/api/projects/${projectId}/export`)).body
  const forged = structuredClone(bundle)
  forged.document.messages.at(-1).replyTo.excerpt = '替换了原始正文'
  assert.equal((await request('/api/projects', 'POST', { id: 'invalid-reply', title: '错误档案', document: forged })).status, 400)
  const replicaId = 'reply-archive'
  const replica = await request('/api/projects', 'POST', { id: replicaId, title: '可携带档案', document: bundle })
  assert.equal(replica.status, 201, JSON.stringify(replica.body))
  assert.deepEqual(replica.body.messages.at(-1).replyTo, result.message.replyTo)
  const address = '/api/project?projectId=' + replicaId
  const removed = await request(address, 'PATCH', { revision: replica.body.revision, removeMessages: [original.id] })
  assert.equal(removed.status, 200)
  const reused = await request(address, 'PATCH', { revision: removed.body.revision,
    message: note(original.id, '另存的一条新笔记', { threadId }) })
  assert.equal(reused.status, 200)
  assert.equal(reused.body.messages.at(-1).contextRevision, original.contextRevision)
  assert.equal(isDiscussionCitationSource(result.message.replyTo, reused.body.messages.at(-1)), false)
  await tool('workbench_read', { mode: 'discussion', projectId: replicaId, threadId,
    messageId: original.id, messageRevision: original.contextRevision, messageTime: original.ts }, true)
  await tool('workbench_reply', { ...replyInput, projectId: replicaId, revision: reused.body.revision,
    message: { ...replyInput.message, id: 'stale-reply' } }, true)
  const archived = await tool('workbench_read', { mode: 'discussion', projectId: replicaId, threadId, messageId: result.message.id })
  assert.deepEqual(archived.message.replyTo, result.message.replyTo)
})

test('MCP discussion pagination fits the size budget and resumes without skipping canonical citations', async t => {
  const { patch, request, read: world } = await start(t)
  const title = '带长摘录的讨论'
  const sourceIds = Array.from({ length: 12 }, (_, index) => 'origin-' + index)
  await patch({ thread: { id: 'busy-topic', title, contextIds: [] } })
  for (const id of sourceIds) await patch({ message: note(id, id + '原'.repeat(630), { threadId: 'busy-topic' }) })
  const ids = Array.from({ length: 7 }, (_, index) => 'long-' + index)
  for (const id of ids) await patch({ message: note(id, '文'.repeat(10000), { threadId: 'busy-topic', quoteMessageIds: sourceIds }) })
  const read = async offset => {
    const response = await request('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'workbench_read', arguments: { mode: 'discussion', threadId: 'busy-topic', limit: 12, offset },
    } })
    const result = response.body.result
    assert.equal(result.isError, false, JSON.stringify(result))
    assert.ok(result.content[0].text.length <= 80000)
    return result.structuredContent.messages
  }
  let page = await read(0)
  assert.ok(page.items.length < ids.length)
  const received = []
  while (true) {
    received.push(...page.items.map(item => item.id))
    for (const item of page.items.filter(row => ids.includes(row.id))) {
      assert.deepEqual(item.citations.map(citation => citation.messageId), sourceIds)
      assert.ok(item.citations.every(citation => citation.excerpt.length === 600 && citation.truncated === true))
    }
    if (page.nextOffset === null) break
    assert.equal(page.nextOffset, received.length)
    page = await read(page.nextOffset)
  }
  assert.deepEqual(received, [...ids.toReversed(), ...sourceIds.toReversed()])

  const controlIds = sourceIds.map(id => 'control-' + id)
  for (const id of controlIds) await patch({ message: note(id, '\u0001'.repeat(640), { threadId: 'busy-topic' }) })
  const response = await request('/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workbench_reply', arguments: {
    revision: world().revision, actor: 'gpt', message: note('escaped-note', '\u0001'.repeat(10000),
      { threadId: 'busy-topic', quoteMessageIds: controlIds, replyToMessageId: controlIds[0] }),
  } } })
  const saved = response.body.result
  assert.equal(saved.isError, false, JSON.stringify(saved))
  assert.equal(saved.structuredContent.messagePage.nextTextOffset, 4000)
  assert.match(saved.structuredContent.discussionPath, /message=escaped-note/)
  const escaped = await read(0)
  assert.equal(escaped.items[0].id, 'escaped-note')
  assert.equal(escaped.items[0].textTruncated, true)
  assert.deepEqual(escaped.items[0].citations.map(citation => citation.messageId), controlIds)
  assert.equal(escaped.nextOffset, 1)
})
