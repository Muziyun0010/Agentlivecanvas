import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { discussionHandoff } from '../src/discussion-handoff.mjs'
import { discussionCitation } from '../src/discussion-citations.mjs'
import { applyProjectPatch } from '../src/project.mjs'
import { workbenchDiscussionMessage, workbenchNavigation } from '../src/session.mjs'

function fixture() {
  const empty = { schemaVersion: 1, id: 'research-handoff', title: 'Private project title',
    revision: 0, nodes: [], positions: [], messages: [], relations: [] }
  const anchored = applyProjectPatch(empty, {
    nodes: [{ id: 'observations', text: 'Private scope title' }, { id: 'method', text: 'Private method detail' },
      { id: 'method-reference', parentId: 'observations', sourceId: 'method' },
      { id: 'control', parentId: 'observations', text: 'Private control details' },
      { id: 'folded-note', parentId: 'observations', text: 'Private folded detail' }],
    groups: [{ id: 'folded-group', scope: 'observations', name: 'Private folded group', collapsed: true }],
    positions: [{ id: 'method-reference', x: 170, y: 80 }, { id: 'folded-note', groups: ['folded-group'] }],
    relations: [{ id: 'method-link', from: 'method-reference', to: 'control', label: 'Private relation detail' },
      { id: 'folded-link', from: 'control', to: 'folded-note', label: 'Private folded relation' }],
    thread: { id: 'comparison', title: 'Private topic title', contextIds: ['method'] },
  })
  const withRoot = applyProjectPatch(anchored, { message: { id: 'root-note', text: 'Private root note', contextIds: [] } })
  return applyProjectPatch(withRoot, { message: {
    id: 'topic-note', threadId: 'comparison', text: 'Private comparison note', contextIds: ['method'],
  } })
}

function location(text) { return JSON.parse(text.split('\n\n')[1]) }

test('handoff keeps visible instances and relations separate from canonical references and note contents', () => {
  const world = fixture()
  const note = world.messages.at(-1)
  const text = discussionHandoff(world, { threadId: 'comparison', scopeId: 'observations',
    selection: ['method-reference', 'unsaved', 'method', 'method-link', 'folded-note', 'folded-link', 'method-link'],
    messageIds: ['root-note', 'topic-note', 'topic-note', 'deleted'] })
  assert.deepEqual(location(text), {
    discussion: { projectId: world.id, mode: 'discussion', threadId: 'comparison' },
    canvas: { projectId: world.id, mode: 'context', scopeId: 'observations', selectionIds: ['method-reference', 'method-link'] },
    contextIds: ['method'], referenceMessageIds: ['topic-note'],
    messageTarget: { messageId: note.id, messageRevision: note.contextRevision, messageTime: note.ts },
  })
  assert.doesNotMatch(text, /Private|unsaved|deleted|folded-note|folded-link|root-note/)
  assert.match(text, /请等我给出明确任务/)
  assert.match(text, /project\.revision/)
  assert.match(text, /作为 messageId/)
  assert.match(text, /messagePage\.nextTextOffset/)
  assert.match(text, /message\.quoteMessageIds/)
  assert.match(text, /workbench_propose/)
  const citation = discussionCitation(world.messages.at(-1))
  assert.deepEqual(location(discussionHandoff(world, { threadId: 'comparison', citations: [citation] })).referenceMessageIds, ['topic-note'])
  assert.deepEqual(location(discussionHandoff(world, { threadId: 'comparison', citations: [{ ...citation, sourceRevision: -1 }] })).referenceMessageIds, [])
  assert.throws(() => discussionHandoff(world, { threadId: 'deleted' }), /该讨论已不存在/)
  assert.throws(() => discussionHandoff(world, { scopeId: 'deleted' }), /画布空间已切换/)
  assert.deepEqual(location(discussionHandoff(world)).discussion, { projectId: world.id, mode: 'discussion', threadId: null })
  assert.match(discussionHandoff(world), /总讨论的 message 省略 threadId/)
})

test('handoff read parameters work on native MCP, and an explicitly requested reply preserves its topic and citation', async t => {
  const longText = '长'.repeat(3999) + '🔭' + '余'.repeat(4000)
  const world = applyProjectPatch(fixture(), { message: { id: 'long-note', threadId: 'comparison', text: longText,
    contextIds: ['method', 'observations'], quoteMessageIds: ['topic-note'] } })
  const server = createWorkbench({ database: ':memory:', seed: world })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const origin = `http://127.0.0.1:${server.address().port}`
  async function tool(name, args, expectError = false) {
    const response = await fetch(origin + '/mcp', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.result.isError, expectError, JSON.stringify(payload))
    return payload.result.structuredContent
  }

  const target = location(discussionHandoff(world, { threadId: 'comparison', scopeId: 'observations',
    selection: ['method-reference', 'method-link'], messageIds: ['long-note'] }))
  const topic = await tool('workbench_read', target.discussion)
  const presence = await fetch(origin + '/api/collaboration/presence', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'live-researcher', actor: 'user', scope: null, selection: ['method'] }) })
  assert.equal(presence.status, 200)
  const canvas = await tool('workbench_read', target.canvas)
  assert.equal(canvas.project.id, world.id)
  assert.equal(canvas.participant, undefined)
  assert.deepEqual(canvas.selection.items.map(row => [row.id, row.sourceId, row.position.x]), [['method-reference', 'method', 170]])
  assert.deepEqual(canvas.context.local.selectionIds, ['method'])
  assert.deepEqual(canvas.selectedRelations.items.map(row => [row.id, row.from, row.to]), [['method-link', 'method-reference', 'control']])
  const stale = await tool('workbench_read', { ...target.canvas,
    selectionIds: [...target.canvas.selectionIds, 'folded-note', 'folded-link', 'method', 'missing'] })
  assert.deepEqual(stale.unavailableSelectionIds.items, ['folded-note', 'folded-link', 'method', 'missing'])
  assert.deepEqual(stale.selection.items.map(row => row.id), ['method-reference'])
  assert.doesNotMatch(JSON.stringify(stale), /Private folded detail|Private folded relation/)
  assert.match((await tool('workbench_read', { ...target.canvas, participantId: 'live-researcher' }, true)).error, /selectionIds/)
  assert.match((await tool('workbench_read', { ...target.canvas, scopeId: undefined }, true)).error, /scopeId/)
  const live = await tool('workbench_read', { projectId: world.id, mode: 'context' })
  assert.equal(live.participant.id, 'live-researcher')
  assert.deepEqual(live.selection.items.map(row => row.id), ['method'])
  assert.deepEqual(topic.messages.items.map(row => row.id), ['long-note', 'topic-note'])
  assert.equal(topic.project.revision, world.revision)
  const lookup = { ...target.discussion, ...target.messageTarget }
  const first = await tool('workbench_read', { ...lookup, textLength: 20_000, limit: 1 })
  const second = await tool('workbench_read', { ...lookup, textOffset: first.messagePage.nextTextOffset,
    textLength: 1, offset: first.contextPage.nextOffset, limit: 1 })
  const third = await tool('workbench_read', { ...lookup, textOffset: second.messagePage.nextTextOffset })
  assert.equal(first.message.id, 'long-note')
  assert.equal(first.message.citations[0].messageId, 'topic-note')
  assert.deepEqual(first.message.contextIds, ['method'])
  assert.deepEqual(second.message.contextIds, ['observations'])
  assert.equal(first.messagePage.nextTextOffset, 3999)
  assert.equal(second.message.text, '🔭')
  assert.equal(third.messagePage.nextTextOffset, null)
  assert.equal(first.message.text + second.message.text + third.message.text, longText)
  assert.equal(third.project.revision, topic.project.revision)
  assert.match((await tool('workbench_read', { ...lookup, threadId: null }, true)).error, /没有该讨论笔记/)
  assert.match((await tool('workbench_read', { ...lookup, messageId: 'removed' }, true)).error, /没有该讨论笔记/)
  assert.match((await tool('workbench_read', { ...lookup, mode: 'outline' }, true)).error, /messageId/)
  assert.match((await tool('workbench_read', { ...lookup, textOffset: -1 }, true)).error, /textOffset/)
  const reply = await tool('workbench_reply', { projectId: world.id, actor: 'gpt', revision: topic.project.revision,
    message: { id: 'allowed-reply', text: 'Verified follow-up', threadId: target.discussion.threadId,
      contextIds: target.contextIds, quoteMessageIds: target.referenceMessageIds,
      replyToMessageId: target.messageTarget.messageId, replyToMessageRevision: target.messageTarget.messageRevision,
      replyToMessageTime: target.messageTarget.messageTime },
  })
  assert.equal(reply.message.threadId, 'comparison')
  assert.equal(reply.message.citations[0].messageId, 'long-note')
  assert.equal(reply.message.replyTo.messageId, 'long-note')
  const address = workbenchNavigation(new URL(reply.discussionPath, origin).search)
  const current = await fetch(`${origin}/api/project?projectId=${address.projectId}`).then(response => response.json())
  assert.deepEqual(workbenchDiscussionMessage(current, address), reply.message)
  const removed = await fetch(`${origin}/api/project?projectId=${address.projectId}`, { method: 'PATCH',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: current.revision, removeMessages: [reply.message.id] }) })
  assert.equal(removed.status, 200)
  const replacement = await tool('workbench_reply', { projectId: world.id, actor: 'gpt', revision: (await removed.json()).revision,
    message: { id: reply.message.id, text: 'Different follow-up', threadId: 'comparison', contextIds: [] } })
  const final = await fetch(`${origin}/api/project?projectId=${address.projectId}`).then(response => response.json())
  assert.equal(workbenchDiscussionMessage(final, address), undefined)
  assert.deepEqual(workbenchDiscussionMessage(final, workbenchNavigation(new URL(replacement.discussionPath, origin).search)), replacement.message)
  const root = await tool('workbench_read', location(discussionHandoff(world)).discussion)
  assert.deepEqual(root.messages.items.map(row => row.id), ['root-note'])
})
