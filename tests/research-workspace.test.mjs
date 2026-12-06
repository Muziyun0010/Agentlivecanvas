import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { nodeAABB } from '@canvas-harness/core'
import { createWorkbench } from '../server.mjs'
import { addBoardObject, boardPatch, makeBoard } from '../src/board-store.mjs'
import { setObjectColor } from '../src/editor-actions.mjs'
import { applyProjectPatch, InputError } from '../src/project.mjs'
import { groupSelection, layoutSelection, transferObjects } from '../src/research-actions.mjs'
import { createSession } from '../src/session.mjs'
import { taskBasisChange } from '../src/management.mjs'

const empty = () => ({ schemaVersion:1,id:'workspace-test',title:'研究',revision:0,nodes:[],positions:[],relations:[],messages:[] })

test('editing a reusable view writes the canonical text once, preserves its position, and follows undo', () => {
  const world = applyProjectPatch(empty(),{nodes:[{id:'origin',text:'最初的正文'},{id:'other',text:'另一空间'},
    {id:'local-view',sourceId:'origin'},{id:'distant-view',sourceId:'origin',parentId:'other'}],
  positions:[{id:'local-view',x:470},{id:'distant-view',x:-250,y:160}]})
  const board = makeBoard(world,null,null)
  board.updateNode('local-view',{content:'复用位置编辑'})
  assert.equal(board.getNode('origin').content,'复用位置编辑')
  const patch = boardPatch(world,null,board)
  assert.deepEqual(patch.nodes,[{id:'origin',text:'复用位置编辑'}])
  const saved = applyProjectPatch(world,patch)
  assert.equal(saved.nodes.find(node=>node.id==='local-view').text,undefined)
  assert.equal(makeBoard(saved,'other',null).getNode('distant-view').content,'复用位置编辑')
  assert.equal(saved.positions.find(row=>row.id==='distant-view').x,-250)
  assert.throws(()=>applyProjectPatch(saved,{removeNodes:['origin']}),InputError)
  board.undo()
  assert.equal(board.getNode('origin').content,'最初的正文')
  assert.equal(boardPatch(world,null,board),null)
})

test('changing a reused drawing paints both views immediately and preserves their local geometry', () => {
  const world = applyProjectPatch(empty(), { nodes: [{ id: 'drawing', drawing: { type: 'rect' } },
    { id: 'reference', sourceId: 'drawing' }], positions: [{ id: 'drawing', x: 3 }, { id: 'reference', x: 404 }] })
  const board = makeBoard(world, null, null)
  const defaultColor = board.getNode('drawing').style.strokeColor
  const accent = '#f97316'
  const check = (store, color) => {
    for (const [id, x] of [['drawing', 3], ['reference', 404]]) {
      const shape = store.getNode(id)
      assert.equal(shape.style.strokeColor, color)
      assert.equal(shape.style.textColor, color)
      assert.equal(shape.x, x)
    }
  }
  setObjectColor(board, ['reference'], accent)
  check(board, accent)
  const patch = boardPatch(world, null, board)
  assert.deepEqual(patch.nodes, [{ id: 'drawing', color: accent }])
  check(makeBoard(applyProjectPatch(world, patch), null, null), accent)
  setObjectColor(board, ['drawing'], null)
  check(board, defaultColor)
  board.undo()
  check(board, accent)
})

test('native drawings and folds survive project storage, and transfer preserves cross-space links', () => {
  const initial = applyProjectPatch(empty(),{nodes:[{id:'space'},{id:'a'},{id:'b'}],
    relations:[{id:'a-b',from:'a',to:'b',direction:'both',line:'dash',control:[{x:88,y:220},{x:260,y:220}]}]})
  const board = makeBoard(initial,null,null)
  const drawing = addBoardObject(board,{x:85,y:115,w:160,h:92},{drawing:{type:'ellipse'},ports:[]})
  board.setSelection([drawing,'b'])
  const group = groupSelection(board)
  const saved = applyProjectPatch(initial,boardPatch(initial,null,board))
  assert.equal(makeBoard(saved,null,null).getNode(drawing).type,'ellipse')
  const folded = applyProjectPatch(saved,{groups:[{id:group,collapsed:true}]})
  const displayed = makeBoard(folded,null,null)
  assert.equal(displayed.getNode(drawing),undefined)
  assert.equal(boardPatch(folded,null,displayed),null)
  const moved = applyProjectPatch(folded,transferObjects(folded,['b'],'space',false))
  const edge = moved.relations.find(edge=>edge.id==='a-b')
  assert.equal(edge.crossSpace,true)
  assert.equal(edge.direction,'both')
  assert.equal(edge.control[0].y,220)
  assert.deepEqual(moved.positions.find(position=>position.id==='b').groups,[])
  assert.equal(makeBoard(moved,'space',null).getNode('b').id,'b')
})

test('moving a complete group preserves its identity through canvas history, and reusable views get their own group', async t => {
  const initial = applyProjectPatch(empty(), {
    nodes: [{ id: 'space' }, { id: 'member-a' }, { id: 'member-b' }, { id: 'neighbor' }],
    groups: [{ id: 'draft-group', name: '对照方案', color: '#678acd', collapsed: true }],
    positions: [{ id: 'member-a', x: 20, groups: ['draft-group'] }, { id: 'member-b', x: 270, groups: ['draft-group'] }],
    relations: [{ id: 'within-group', from: 'member-a', to: 'member-b' }, { id: 'outside-group', from: 'member-a', to: 'neighbor' }],
  })
  const server = createWorkbench({ database: ':memory:', seed: initial })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  const session = createSession(() => null, { request: (path, options) => fetch(base + path, options) })
  await session.sync()
  const members = ['member-a', 'member-b']
  const moved = await session.mutateCanvas(world => transferObjects(world, members, 'space', false))
  assert.deepEqual(moved.groups, [{ ...initial.groups[0], scope: 'space' }])
  assert.deepEqual(moved.positions, initial.positions)
  assert.equal(moved.relations.find(row => row.id === 'outside-group').crossSpace, true)
  assert.equal(moved.relations.find(row => row.id === 'within-group').crossSpace, undefined)
  assert.equal(makeBoard(moved, 'space').getGroup('draft-group').collapsed, true)
  assert.equal(makeBoard(moved, null).getGroup('draft-group'), undefined)
  await session.read().applyCanvasHistory('undo')
  assert.deepEqual(session.read().world.groups, initial.groups)
  assert.deepEqual(session.read().world.relations, initial.relations)
  await session.read().applyCanvasHistory('redo')
  assert.deepEqual(session.read().world.groups, moved.groups)

  const reused = await session.mutateCanvas(world => transferObjects(world, members, null, true))
  const copyGroup = reused.groups.find(row => row.id !== 'draft-group')
  assert.deepEqual(copyGroup, { ...initial.groups[0], id: copyGroup.id })
  for (const sourceId of members) {
    const appearance = reused.nodes.find(row => row.sourceId === sourceId)
    assert.equal(appearance.parentId, null)
    assert.deepEqual(reused.positions.find(row => row.id === appearance.id).groups, [copyGroup.id])
  }
  const expanded = await session.mutateCanvas(() => ({ groups: [{ id: copyGroup.id, collapsed: false }] }))
  assert.equal(makeBoard(expanded, null).getGroup(copyGroup.id).collapsed, false)
  assert.equal(makeBoard(expanded, 'space').getGroup('draft-group').collapsed, true)
})

test('workflow keeps feedback together and ranks later steps by one-way arrows', () => {
  const ids = ['start', 'cycle-a', 'cycle-b', 'review', 'finish', 'related', 'legacy', 'unselected']
  const world = applyProjectPatch(empty(), {
    nodes: ids.map(id => ({ id, text: id })),
    positions: ids.map((id, index) => ({ id, x: index * 48, y: 260 - index * 21 })),
    relations: [
      { id: 'begin', from: 'start', to: 'cycle-a', direction: 'forward' },
      { id: 'feedback-a', from: 'cycle-a', to: 'cycle-b', direction: 'forward' },
      { id: 'feedback-b', from: 'cycle-b', to: 'cycle-a', direction: 'forward' },
      { id: 'evaluate', from: 'cycle-b', to: 'review', direction: 'forward' },
      { id: 'complete', from: 'review', to: 'finish', direction: 'forward' },
      { id: 'skip', from: 'start', to: 'finish', direction: 'forward' },
      { id: 'discussion', from: 'review', to: 'related', direction: 'both' },
      { id: 'reference', from: 'finish', to: 'related', direction: 'none' },
      { id: 'old-link', from: 'finish', to: 'legacy' },
      { id: 'outside', from: 'unselected', to: 'start', direction: 'forward' },
    ],
  })
  const board = makeBoard(world, null, null)
  const originalPosition = board.getNode('unselected')
  board.setSelection(ids.slice(0, -1).reverse())
  layoutSelection(board, 'workflow')
  const x = id => board.getNode(id).x
  assert.ok(x('start') < x('cycle-a'))
  assert.equal(x('cycle-a'), x('cycle-b'))
  assert.ok(x('cycle-b') < x('review') && x('review') < x('finish'))
  assert.equal(x('related'), x('start'))
  assert.equal(x('legacy'), x('start'))
  assert.deepEqual(board.getNode('unselected'), originalPosition)
  const patch = boardPatch(world, null, board)
  assert.ok(patch.positions.length > 1)
  assert.deepEqual(patch.nodes, [])
  assert.deepEqual(patch.relations, [])
  board.undo()
  assert.equal(boardPatch(world, null, board), null)

  layoutSelection(board)
  assert.ok(x('finish') < x('legacy'))
})

test('hierarchy follows research dependencies and constraints from top to bottom', () => {
  const world = applyProjectPatch(empty(), {
    nodes: ['design', 'assumption', 'constraint', 'test', 'untyped'].map(id => ({ id })),
    positions: [{ id: 'design', x: 80, y: -40, w: 130, h: 130, angle: Math.PI / 4 }],
    relations: [
      { id: 'needs', from: 'design', to: 'assumption', meaning: 'dependsOn', direction: 'none' },
      { id: 'limit', from: 'constraint', to: 'design', meaning: 'constrains', direction: 'both' },
      { id: 'test-uses', from: 'test', to: 'design', meaning: 'dependsOn' },
      { id: 'generic', from: 'test', to: 'untyped', direction: 'forward' },
    ],
  })
  const board = makeBoard(world, null, null)
  board.setSelection(world.nodes.map(node => node.id))
  layoutSelection(board, 'hierarchy')
  const bounds = id => nodeAABB(board.getNode(id))
  const { y, h } = bounds('design')
  assert.equal(bounds('assumption').y, bounds('constraint').y)
  assert.equal(bounds('untyped').y, bounds('constraint').y)
  assert.ok(bounds('assumption').y + bounds('assumption').h < y)
  assert.ok(y + h < bounds('test').y)
  assert.equal(board.getNode('design').angle, Math.PI / 4)
})

test('relationship layout keeps components contiguous, even with unmarked or bidirectional links', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'off']
  const world = applyProjectPatch(empty(), {
    nodes: ids.map(id => ({ id })),
    positions: ids.map((id, index) => ({ id, x: 500 - 90 * index, y: 80 * index, w: 130 + 40 * index, h: 95,
      angle: id === 'a' ? Math.PI / 4 : 0 })),
    relations: [
      { id: 'a-c', from: 'a', to: 'c', direction: 'both' },
      { id: 'c-e', from: 'c', to: 'e', direction: 'none' },
      { id: 'b-d', from: 'b', to: 'd' },
      { id: 'off-a', from: 'off', to: 'a' },
      { id: 'off-b', from: 'off', to: 'b' },
    ],
  })
  const selected = ids.slice(0, -1)
  const forward = makeBoard(world, null, null), reverse = makeBoard(world, null, null)
  forward.setSelection(selected)
  reverse.setSelection([...selected].reverse())
  layoutSelection(forward, 'relation')
  layoutSelection(reverse, 'relation')
  const bounds = id => nodeAABB(forward.getNode(id))
  assert.ok(Math.max(...['a', 'c', 'e'].map(id => bounds(id).y + bounds(id).h)) < bounds('b').y)
  assert.equal(bounds('b').y, bounds('d').y)
  assert.ok(bounds('b').x < bounds('d').x)
  const firstLayout = boardPatch(world, null, forward)
  assert.deepEqual(firstLayout, boardPatch(world, null, reverse))
  layoutSelection(forward, 'relation')
  assert.deepEqual(boardPatch(world, null, forward), firstLayout)
  for (const id of selected) for (const other of selected.filter(item => item > id)) {
    const a = bounds(id), b = bounds(other)
    assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y)
  }
})

test('project purpose is shared by HTTP and MCP and coalesced management history records it', async t => {
  const initial = empty()
  delete initial.revision
  const server = createWorkbench({database:':memory:',seed:initial,reviewDelay:75})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const request = async (path,method='GET',payload) => {
    const res = await fetch(origin+path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)})
    return {status:res.status,body:await res.json()}
  }
  const write = async payload => {
    const row=await request('/api/project','PATCH',payload)
    assert.equal(row.status,200,row.body.error)
    return row.body
  }
  await write({revision:0,management:{type:'observe',enabled:true}})
  await write({revision:1,outline:{title:'研究主旨',text:'以同一份纲要协作。\n\n## 当前约束'}})
  const finalWrite=await write({revision:2,nodes:[{id:'q',kind:'question',text:'未决问题'}]})
  let after = finalWrite
  for(let index=0;index<50&&!after.management.decisions.length;index++) {
    await new Promise(resolve=>setTimeout(resolve,30))
    after=(await request('/api/project')).body
  }
  assert.equal(after.revision,4)
  assert.equal(after.management.decisions.length,1)
  assert.equal(after.management.decisions[0].purpose.title,'研究主旨')
  assert.equal(after.management.decisions[0].observation.outlineChanged,true)
  assert.deepEqual(after.management.decisions[0].observation.objectIds,['q'])
  assert.equal(after.management.tasks.length,0)
  const mcp = await request('/mcp','POST',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'workbench_read',arguments:{mode:'outline'}}})
  assert.equal(mcp.body.result.structuredContent.outline.text,after.outline.text)
})

test('continuous management reviews newly expired evidence without project edits', async t => {
  const initial = empty()
  initial.nodes.push({ id: 'measurement', parentId: null, kind: 'evidence', text: '限期观测',
    semantic: { observedAt: '2026-01-01T00:00:00.000Z', expiresAt: new Date(Date.now()+250).toISOString() } })
  initial.management = { reviewEnabled: true, resources: { concurrency: 2, tokenBudget: null }, workers: [], tasks: [], decisions: [] }
  const server = createWorkbench({ database: ':memory:', seed: initial })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  const readProject = async () => (await fetch(`http://127.0.0.1:${server.address().port}/api/project`)).json()
  let world = await readProject()
  for(let index=0;index<50&&!world.management.decisions.length;index++) {
    await new Promise(resolve=>setTimeout(resolve,30))
    world = await readProject()
  }
  assert.equal(world.revision,1)
  assert.equal(world.management.decisions[0].proposal.key,'expiry:measurement')
  assert.deepEqual(world.management.decisions[0].observation.expiredIds,['measurement'])
  await new Promise(resolve=>setTimeout(resolve,30))
  assert.equal((await readProject()).revision,1)
})

test('task basis expires through typed dependencies even while Manager observation is off', async t => {
  const server = createWorkbench({ database: ':memory:', seed: empty() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = `http://127.0.0.1:${server.address().port}/api/project`
  const state = async () => (await fetch(url)).json()
  let world = await state()
  const patch = async payload => {
    const response = await fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: world.revision, ...payload }) })
    world = await response.json()
    assert.equal(response.status, 200, world.error)
  }
  const command = (type, fields) => patch({ management: { type, ...fields } })
  const expiresAt = new Date(Date.now() + 1000).toISOString()
  await patch({ nodes: [{ id: 'sample', kind: 'evidence', text: '有时效的实验样本',
    semantic: { observedAt: new Date().toISOString(), expiresAt } },
  { id: 'ir', kind: 'ir', text: '读取实验结果的接口' }, { id: 'other', text: '另一条依据' }],
  relations: [{ id: 'reads', from: 'ir', to: 'sample', meaning: 'dependsOn' }] })
  await command('worker', { id: 'local', name: '本地研究', model: 'manual', environment: 'local', capabilities: ['test'], concurrency: 2 })
  const enqueue = (id, basis) => command('enqueue', { id, title: id, capability: 'test', contextIds: [basis] })
  await enqueue('archived-output', 'ir')
  await command('start', { id: 'archived-output' })
  await command('complete', { id: 'archived-output', result: '有效期内获得的结果' })
  await enqueue('current-run', 'ir')
  await command('start', { id: 'current-run' })
  await enqueue('unrelated-run', 'other')
  await command('start', { id: 'unrelated-run' })

  const before = world
  for (let attempt = 0; attempt < 100 && world.revision === before.revision; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 25))
    world = await state()
  }
  assert.equal(world.revision, before.revision + 1)
  assert.deepEqual(world.management.decisions, [])
  const [completed, running, unrelated] = world.management.tasks
  const change = { revision: world.revision, contextIds: ['sample'], purposeChanged: false, expiredIds: ['sample'] }
  assert.deepEqual(taskBasisChange(completed), change)
  assert.deepEqual(taskBasisChange(running), change)
  assert.deepEqual(completed.result, before.management.tasks[0].result)
  assert.equal(running.status, 'running')
  assert.equal(taskBasisChange(unrelated), undefined)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal((await state()).revision, world.revision)

  await command('review', { id: 'expiry-review' })
  const decision = world.management.decisions[0]
  assert.equal(decision.proposal.taskId, 'archived-output')
  assert.match(decision.reason, /有效期/)
  assert.deepEqual(decision.observation.expiredIds, ['sample'])
})
