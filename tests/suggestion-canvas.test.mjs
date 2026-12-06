import assert from 'node:assert/strict'
import test from 'node:test'
import { paste, serializeSelection } from '@canvas-harness/core'
import { boardPatch, makeBoard } from '../src/board-store.mjs'
import { detachSuggestionCopy, duplicateObjects } from '../src/editor-actions.mjs'
import { applyProjectPatch } from '../src/project.mjs'
import { structureSelection } from '../src/workspace-view.mjs'

test('canvas displays a managed suggestion and its shared view while copies become editable notes', async () => {
  const blank = { id: 'research', schemaVersion: 1, revision: 0, nodes: [], positions: [], relations: [], messages: [] }
  const subject = applyProjectPatch(blank, { revision: 0, nodes: [{ id: 'question', kind: 'question', text: '怎样验证采样间隔？' }] })
  const recorded = applyProjectPatch(subject, { revision: subject.revision, management: { type: 'review', id: 'judgment' } })
  const suggestion = recorded.nodes.find(node => node.kind === 'suggestion')
  assert.equal(suggestion.suggestion.decisionId, 'judgment')
  const world = applyProjectPatch(recorded, { revision: recorded.revision, nodes: [{ id: 'reference', sourceId: suggestion.id }] })
  const store = makeBoard(world, null, undefined, () => null)
  const reference = store.getNode('reference')
  assert.equal(reference.content, suggestion.text)
  assert.deepEqual(reference.data.suggestion, suggestion.suggestion)

  store.setSelection([suggestion.id, 'question'])
  structureSelection(store, 'fact')
  assert.equal(store.getNode(suggestion.id).data.kind, 'suggestion')
  assert.equal(store.getNode('question').data.kind, 'fact')
  structureSelection(store, 'suggestion', undefined, ['question'])
  assert.equal(store.getNode('question').data.kind, 'fact')

  duplicateObjects(store, ['reference'])
  const [copied] = store.getSelection()
  assert.equal(store.getNode(copied).content, suggestion.text)
  assert.equal(store.getNode(copied).data.kind, 'note')
  assert.equal(store.getNode(copied).data.sourceId, undefined)

  store.setSelection(['reference'])
  const clip = serializeSelection(store)
  const [pasted] = await paste(store, { ...clip, nodes: clip.nodes.map(detachSuggestionCopy) })
  assert.equal(store.getNode(pasted).data.kind, 'note')
  assert.equal(store.getNode(pasted).data.suggestion, undefined)

  const saved = applyProjectPatch(world, { revision: world.revision, ...boardPatch(world, null, store) })
  assert.deepEqual(saved.nodes.find(node => node.id === suggestion.id), suggestion)
  const plainCopy = saved.nodes.find(node => node.id === pasted)
  assert.equal(plainCopy.text, suggestion.text)
  assert.equal(plainCopy.suggestion, undefined)
})
