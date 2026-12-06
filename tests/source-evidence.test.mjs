import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { createSession } from '../src/session.mjs'
import { canvasEvidenceReference, citeCanvasEvidencePatch, researchBody, sourceEvidencePatch } from '../src/source-evidence.mjs'

test('capture from a shared PDF keeps its canonical source, page and asset through undo and export', async t => {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  const request = (path, options) => fetch(base + path, options)
  const json = { 'Content-Type': 'application/json' }
  const created = await request('/api/projects', { method: 'POST', headers: json, body: JSON.stringify({ id: 'source-lab', title: '引用练习' }) })
  assert.equal(created.status, 201)
  const session = createSession(() => null, { request })
  await session.sync()
  await session.switchProject('source-lab')

  const pdf = '%PDF-1.4\n% fixture\n%%EOF\n'
  const upload = await request('/api/assets', { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdf })
  assert.equal(upload.status, 201)
  const attachment = { type: 'pdf', name: '观察报告.pdf', ...(await upload.json()) }
  await session.mutate(() => ({ nodes: [
    { id: 'report', kind: 'reference', text: '观察报告', media: [attachment] },
    { id: 'reading-room', text: '阅读空间' },
    { id: 'reading-copy', sourceId: 'report', parentId: 'reading-room' },
  ], positions: [{ id: 'reading-copy', x: 140, y: 400, w: 200, h: 164 }] }))
  await session.open('reading-room', 'reading-copy')

  const excerpt = '  两组实验先在同一条件下运行。\n其次更改采样间隔。  '
  const capture = { appearanceId: 'reading-copy', sourceId: 'report', evidenceId: 'pdf-evidence', scope: 'reading-room',
    target: { kind: 'attachment', media: attachment }, excerpt, page: 17, reasoning: '比对实验结果时核对取样算法。' }
  const saved = await session.mutateCanvas(world => sourceEvidencePatch(world, capture))
  const evidence = saved.nodes.find(node => node.id === capture.evidenceId)
  assert.equal(evidence.kind, 'evidence')
  assert.equal(evidence.parentId, 'reading-room')
  assert.deepEqual(evidence.media, [attachment])
  assert.deepEqual(evidence.sources, [{ id: 'excerpt', label: attachment.name, objectId: 'report', excerpt, page: 17, reasoning: capture.reasoning }])
  assert.match(evidence.text, /\[@excerpt\]/)
  const { x, y } = saved.positions.find(position => position.id === evidence.id)
  assert.deepEqual({ x, y }, { x: 404, y: 400 })

  const invalid = await request('/api/project?projectId=source-lab', { method: 'PATCH', headers: json, body: JSON.stringify({
    revision: saved.revision, nodes: [{ id: evidence.id, sources: [{ ...evidence.sources[0], page: 0 }] }],
  }) })
  assert.equal(invalid.status, 400)
  await session.read().applyCanvasHistory('undo')
  assert.equal(session.read().world.nodes.some(node => node.id === evidence.id), false)
  await session.read().applyCanvasHistory('redo')
  assert.deepEqual(session.read().world.nodes.find(node => node.id === evidence.id), evidence)

  const exportPath = '/api/projects/source-lab/export'
  assert.equal((await request(exportPath).then(response => response.json())).assets.length, 1)
  await session.mutate(() => ({ removeNodes: ['reading-copy', 'report'] }))
  const bundle = await request(exportPath).then(response => response.json())
  assert.equal(bundle.assets.length, 1)
  const restored = await request('/api/projects', { method: 'POST', headers: json, body: JSON.stringify({
    id: 'evidence-copy', title: '证据备份', document: bundle,
  }) })
  const imported = await restored.json()
  assert.equal(restored.status, 201, imported.error)
  const restoredEvidence = imported.nodes.find(node => node.id === evidence.id)
  assert.deepEqual(restoredEvidence.sources, evidence.sources)
  assert.notEqual(restoredEvidence.media[0].url, attachment.url)
  const download = await request(restoredEvidence.media[0].url)
  assert.match(download.headers.get('Content-Disposition'), /^attachment/)
  assert.equal(await download.text(), pdf)
})

test('provenance comes from the live attachment or body, with pasted text kept intact', () => {
  const attachment = { type: 'link', name: '研究文档', url: 'https://example.test/report?version=3' }
  const text = '研究文档\n\n原文使用 **粗体**。'
  const source = { id: 'report', parentId: null, text, format: 'markdown', media: [attachment] }
  const world = { nodes: [source], positions: [] }
  const capture = { appearanceId: 'report', sourceId: 'report', scope: null, evidenceId: 'web-evidence', excerpt: '  引文 \n',
    target: { kind: 'attachment', media: attachment } }
  const [web] = sourceEvidencePatch(world, capture).nodes
  assert.deepEqual(web.sources, [{ id: 'excerpt', label: attachment.name, objectId: source.id, excerpt: capture.excerpt, url: attachment.url }])
  assert.equal(web.media, undefined)
  assert.throws(() => sourceEvidencePatch(world, { ...capture, page: 3 }), /PDF 页码/)
  assert.throws(() => sourceEvidencePatch(world, { ...capture, target: { kind: 'attachment', media: { ...attachment, url: 'https://different.test/' } } }), /附件已变化/)

  const body = { ...capture, evidenceId: 'text-evidence', target: { kind: 'body', text: researchBody(text), format: 'markdown' },
    excerpt: '原文使用 粗体。' }
  const [written] = sourceEvidencePatch(world, body).nodes
  assert.deepEqual(written.sources, [{ id: 'excerpt', label: attachment.name, objectId: source.id, excerpt: body.excerpt }])
  assert.throws(() => sourceEvidencePatch({ ...world, nodes: [{ ...source, text: '研究文档\n其他文本' }] }, body), /正文已变化/)
  assert.throws(() => sourceEvidencePatch({ ...world, nodes: [{ ...source, format: 'plain' }] }, body), /正文已变化/)
  assert.throws(() => sourceEvidencePatch(world, { ...body, excerpt: ' \n ' }), /请输入原文摘录/)
  assert.throws(() => sourceEvidencePatch(world, { ...body, excerpt: '文'.repeat(4001) }), /长度最多/)
})

test('extracting from a shared note preserves a selected Markdown article and its exact quoted text in the project archive', async t => {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  const request = (path, options) => fetch(base + path, options)
  const session = createSession(() => null, { request })
  await session.sync()
  const { id: projectId } = session.read().world
  const url = 'https://article.example/report?edition=3&lang=zh#methods'
  const text = `背景笔记\n\n原方法参见 **[实验方法](${url})**。`
  await session.mutate(() => ({ nodes: [
    { id: 'reading-note', text, format: 'markdown' },
    { id: 'article-space', text: '阅读间' },
    { id: 'article-view', sourceId: 'reading-note', parentId: 'article-space' },
  ] }))
  await session.open('article-space', 'article-view')
  const body = { kind: 'body', text: researchBody(text), format: 'markdown' }
  const capture = { appearanceId: 'article-view', sourceId: 'reading-note', evidenceId: 'selected-web-evidence', scope: 'article-space',
    target: { ...body, url }, excerpt: '  两次采样间隔相同。\n  原文保留这些空格。  ' }
  const saved = await session.mutateCanvas(world => sourceEvidencePatch(world, capture))
  const evidence = saved.nodes.find(node => node.id === capture.evidenceId)
  assert.equal(evidence.parentId, 'article-space')
  assert.equal(evidence.kind, 'evidence')
  assert.match(evidence.text, /实验方法[^]*\[@excerpt\]/)
  assert.deepEqual(evidence.sources, [{ id: 'excerpt', label: '实验方法', objectId: 'reading-note', excerpt: capture.excerpt, url }])
  assert.equal(evidence.media, undefined)
  for (const fake of ['https://not-in-note.example', 'https://user:secret@article.example/report', 'file:///local/text']) {
    assert.throws(() => sourceEvidencePatch(saved, { ...capture, target: { ...body, url: fake } }), /不在当前正文/)
  }
  const plain = sourceEvidencePatch(saved, { ...capture, target: body }).nodes[0]
  assert.equal(plain.sources[0].url, undefined)

  const changed = await session.mutate(() => ({ nodes: [{ id: 'reading-note', text: text.replace('edition=3', 'edition=4') }] }))
  assert.throws(() => sourceEvidencePatch(changed, capture), /正文已变化/)
  await session.mutate(() => ({ removeNodes: ['article-view', 'reading-note'] }))
  const bundle = await request(`/api/projects/${projectId}/export`).then(response => response.json())
  const response = await request('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'web-excerpt-archive', title: '文章摘录存档', document: bundle }) })
  const restored = await response.json()
  assert.equal(response.status, 201, restored.error)
  assert.deepEqual(restored.nodes.find(node => node.id === evidence.id).sources, evidence.sources)
})

test('a cross-space evidence citation saves a frozen source and its inline reference together through an alias', async t => {
  const server = createWorkbench({ database: ':memory:' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  const session = createSession(() => null, { request: (path, options) => fetch(base + path, options) })
  await session.sync()

  const source = { id: 'pdf-portion', label: '采样方法', page: 12, excerpt: '  只改变采样间隔。\n保留标题原文。  ' }
  const evidence = { id: 'sample', kind: 'evidence', parentId: 'papers', text: '复现实验资料',
    sources: [{ id: 'link', label: '论文网页', url: 'https://papers.example/study' }, source] }
  const text = '实验笔记\n\n现有正文保留。'
  await session.mutate(() => ({ nodes: [{ id: 'papers', text: '文章' }, evidence,
    { id: 'writing-room', text: '写作空间' }, { id: 'report', format: 'markdown', text },
    { id: 'report-view', sourceId: 'report', parentId: 'writing-room' }] }))
  await session.open('writing-room', 'report-view')
  const capture = { appearanceId: 'report-view', noteId: 'report', scope: 'writing-room', evidenceId: evidence.id,
    sourceId: source.id, expected: canvasEvidenceReference(evidence, source), insert: true }
  const note = world => world.nodes.find(node => node.id === 'report')
  const saved = await session.mutateCanvas(world => citeCanvasEvidencePatch(world, capture))
  const expected = { id: 'source-1', objectId: evidence.id, label: source.label, page: source.page, excerpt: source.excerpt }
  assert.deepEqual(note(saved).sources, [expected])
  assert.equal(note(saved).text, `${text}\n\n[@source-1]`)
  assert.equal(saved.nodes.find(node => node.id === 'report-view').sources, undefined)
  assert.equal(citeCanvasEvidencePatch(saved, capture), null)

  await session.read().applyCanvasHistory('undo')
  assert.equal(note(session.read().world).sources, undefined)
  assert.equal(note(session.read().world).text, text)
  await session.read().applyCanvasHistory('redo')
  assert.deepEqual(note(session.read().world).sources, [expected])

  const changed = await session.mutate(() => ({ nodes: [{ id: evidence.id, sources: [{ ...source, excerpt: '新摘录。' }] }] }))
  assert.throws(() => citeCanvasEvidencePatch(changed, capture), /所选来源已变化/)
  assert.deepEqual(note(changed).sources, [expected])
})
