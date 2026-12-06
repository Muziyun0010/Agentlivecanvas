import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { createDesktopRuntime } from '../server-host-runtime.mjs'
import { installedPdfPython } from '../server-local-pdf.mjs'
import { createSession } from '../src/session.mjs'
import { sourceEvidencePatch } from '../src/source-evidence.mjs'

async function open(t, hostRuntime) {
  const server = createWorkbench({ database: ':memory:', hostRuntime })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  for (const id of ['reading', 'different-project']) {
    const result = await request('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, title: id }) })
    assert.equal(result.status, 201)
  }
  const session = createSession(() => null, { request })
  await session.sync()
  await session.switchProject('reading')
  return { request, session }
}

async function upload(request, name, type, body) {
  const result = await request('/api/assets', { method: 'POST', body,
    headers: { 'Content-Type': type, 'X-Workbench-Filename': encodeURIComponent(name) } })
  assert.equal(result.status, 201)
  return { type: type === 'application/pdf' ? 'pdf' : 'file', name, ...(await result.json()) }
}

function samplePdf() {
  const streams = ['BT /F1 12 Tf 50 700 Td (Control and baseline) Tj ET', 'BT /F1 12 Tf 50 700 Td (Result on page two) Tj ET', '']
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>',
    ...streams.map((_, index) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> >> /Contents ${7 + index} 0 R >>`),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...streams.map(stream => `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`),
  ]
  let contents = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = contents.length
    contents += `${index + 1} 0 obj\n${object}\nendobj\n`
    return String(offset).padStart(10, '0') + ' 00000 n \n'
  })
  const xref = contents.length
  return contents + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}trailer\n` +
    `<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
}

test('local text reader is project scoped, paged and preserves original bytes and Markdown syntax', async t => {
  const { request, session } = await open(t)
  const first = '🧪'.repeat(11_999) + '\n'
  const last = '**采样**\r\n引用示例\n'
  const attachment = await upload(request, '记录.md', 'text/markdown', first + last)
  await session.mutate(() => ({ nodes: [{ id: 'notes', text: '记录', media: [attachment] }] }))
  const read = attachment.url + '/text'
  for (const [query, status] of [['?projectId=different-project', 404], ['?projectId=missing', 404],
    ['?projectId=reading&page=1.5', 400], ['?projectId=reading&page=3', 416], ['?projectId=reading&kind=pdf', 415]]) {
    assert.equal((await request(read + query)).status, status)
  }
  const pageOne = await request(read + '?projectId=reading').then(response => response.json())
  const pageTwo = await request(read + '?projectId=reading&page=2&kind=text').then(response => response.json())
  assert.deepEqual(pageOne, { kind: 'text', page: 1, pageCount: 2, text: first })
  assert.deepEqual(pageTwo, { kind: 'text', page: 2, pageCount: 2, text: last })
  const original = await request(attachment.url)
  assert.match(original.headers.get('Content-Disposition'), /^attachment/)
  assert.equal(await original.text(), first + last)

  const invalid = await upload(request, '坏编码.txt', 'text/plain', Buffer.from([0xff, 0x03, 0x00]))
  const large = await upload(request, '较大.txt', 'text/plain', 'x'.repeat(1024 * 1024 + 1))
  const unsupported = await upload(request, '文件.bin', 'application/octet-stream', 'not a supported document')
  await session.mutate(() => ({ nodes: [{ id: 'notes', media: [attachment, invalid, large, unsupported] }] }))
  for (const [item, status] of [[invalid, 422], [large, 413], [unsupported, 415]]) {
    assert.equal((await request(item.url + '/text?projectId=reading')).status, status)
  }
  await session.mutate(() => ({ removeNodes: ['notes'] }))
  assert.equal((await request(read + '?projectId=reading')).status, 404)
})

test('PDF page text creates evidence retaining the exact page, excerpt and local asset', { skip: !installedPdfPython() }, async t => {
  const { request, session } = await open(t, createDesktopRuntime)
  const attachment = await upload(request, '实验报告.pdf', 'application/pdf', samplePdf())
  await session.mutate(() => ({ nodes: [{ id: 'paper', text: '实验报告', media: [attachment] }] }))
  const read = page => request(`${attachment.url}/text?projectId=reading&kind=pdf&page=${page}`)
  const first = await read(1).then(response => response.json())
  assert.equal(first.pageCount, 3, first.error)
  assert.match(first.text, /Control and baseline/)
  const second = await read(2).then(response => response.json())
  assert.equal(second.page, 2)
  assert.equal(second.kind, 'pdf')
  assert.match(second.text, /Result on page two/)
  assert.equal((await read(3).then(response => response.json())).text, '')
  assert.equal((await read(4)).status, 416)
  const saved = await session.mutateCanvas(world => sourceEvidencePatch(world, { appearanceId: 'paper', sourceId: 'paper', scope: null,
    evidenceId: 'paper-excerpt', target: { kind: 'attachment', media: attachment }, excerpt: second.text, page: second.page }))
  const evidence = saved.nodes.find(node => node.id === 'paper-excerpt')
  assert.deepEqual(evidence.media, [attachment])
  assert.deepEqual(evidence.sources[0], { id: 'excerpt', label: attachment.name, objectId: 'paper', excerpt: second.text, page: 2 })
  await session.mutate(() => ({ removeNodes: ['paper'] }))
  assert.deepEqual(await read(2).then(response => response.json()), second)
})
