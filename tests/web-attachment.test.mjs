import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createWorkbench } from '../server.mjs'
import { createWebAttachmentReader } from '../server-web-attachment.mjs'
import { sourceEvidencePatch } from '../src/source-evidence.mjs'

function page(statusCode, headers, ...parts) {
  return Object.assign(Readable.from(parts.map(part => Buffer.from(part))), { statusCode, headers })
}

test('web reading pins DNS and checks every redirect, including mixed-answer and IPv6 destinations', async () => {
  const requested = []
  const reader = createWebAttachmentReader({
    lookup: async host => host === 'mixed.example' ? [{ address: '8.8.8.8', family: 4 }, { address: 'fd00::1', family: 6 }]
      : [{ address: '2606:4700::1111', family: 6 }],
    open: async (url, address) => {
      requested.push({ href: url.href, address })
      return page(302, { location: 'https://mixed.example/private' })
    },
  })
  for (const address of ['http://127.1/', 'http://169.254.169.254/', 'http://[::ffff:127.0.0.1]/',
    'http://[::1]/', 'http://[2002:7f00:1::1]/', 'https://mixed.example/', 'http://example.org:8081/']) {
    await assert.rejects(() => reader(address), { status: 400 })
  }
  assert.deepEqual(requested, [])
  await assert.rejects(() => reader('https://public.example/'), { status: 400 })
  assert.deepEqual(requested, [{ href: 'https://public.example/', address: { address: '2606:4700::1111', family: 6 } }])
})

test('reader bounds streamed bytes and rejects non-text payloads at the linked URL', async () => {
  const reader = createWebAttachmentReader({
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    open: async url => url.pathname === '/large' ? page(200, { 'content-type': 'text/plain' }, 'a'.repeat(900_000), 'b'.repeat(200_000))
      : page(200, { 'content-type': 'application/pdf' }, '%PDF-1.7'),
  })
  await assert.rejects(() => reader('https://public.example/large'), { status: 413 })
  await assert.rejects(() => reader('https://public.example/pdf'), { status: 415 })
})

test('object reuse can read an attached webpage and persist a citation to the actual page with its access time', async t => {
  const visited = []
  const server = createWorkbench({ database: ':memory:', webAttachmentOptions: {
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    open: async url => {
      visited.push(url.href)
      return url.pathname === '/short' ? page(308, { location: '/research' })
        : page(200, { 'content-type': 'text/html; charset=UTF-8' }, '<title>研究资料</title><main><p>实验保留了原始轨迹。</p></main>')
    },
  } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.shutdown())
  const origin = `http://127.0.0.1:${server.address().port}`
  const send = (path, body, headers = {}, method = body ? 'POST' : 'GET') => fetch(origin + path, {
    method, headers: { ...headers, ...(body && { 'Content-Type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }),
  })
  const body = response => response.json()
  let world = await send('/api/project').then(body)
  const attachment = { type: 'link', url: 'https://public.example/short', name: '研究链接' }
  world = await send('/api/project', { revision: world.revision, nodes: [
    { id: 'research-link', kind: 'research', text: '研究链接', media: [attachment] },
    { id: 'research-link-view', parentId: 'observation-space', sourceId: 'research-link' },
  ] }, {}, 'PATCH').then(body)
  const route = `/api/attachments/read-link?projectId=${world.id}`
  const browserHeaders = { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }
  const read = { objectId: 'research-link-view', url: attachment.url }
  assert.equal((await send(route, read)).status, 403)
  assert.equal((await send(route, { ...read, url: 'https://public.example/other' }, browserHeaders)).status, 404)
  assert.equal((await send(route, { ...read, objectId: 'unrelated' }, browserHeaders)).status, 404)
  assert.deepEqual(visited, [])
  const response = await send(route, read, browserHeaders)
  assert.equal(response.status, 200)
  const snapshot = await body(response)
  assert.match(snapshot.text, /实验保留了原始轨迹。/)
  assert.deepEqual(visited, ['https://public.example/short', 'https://public.example/research'])
  assert.equal((await send('/api/project').then(body)).revision, world.revision)
  const patch = sourceEvidencePatch(world, { appearanceId: read.objectId, sourceId: 'research-link', scope: 'observation-space',
    evidenceId: 'captured-web-evidence', target: { kind: 'attachment', media: attachment, snapshot: { ...snapshot, title: '研究资料' } },
    excerpt: '实验保留了原始轨迹。' })
  const saved = await send('/api/project', { revision: world.revision, ...patch }, {}, 'PATCH')
  assert.equal(saved.status, 200)
  const evidence = (await body(saved)).nodes.find(node => node.id === 'captured-web-evidence')
  assert.deepEqual(evidence.sources, [{ id: 'excerpt', label: '研究资料', objectId: 'research-link', excerpt: '实验保留了原始轨迹。',
    url: 'https://public.example/research', accessedAt: snapshot.accessedAt }])
  assert.equal(evidence.parentId, 'observation-space')
})
