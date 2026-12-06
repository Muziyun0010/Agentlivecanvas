import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorkbench } from '../server.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const run = process.env.WORKBENCH_UI_RUN ?? 'acceptance'
assert.match(run, /^[\w-]+$/)
const evidence = join(root, 'evidence', 'workspace-redesign', run)
await mkdir(evidence, { recursive: true })
const scratch = await mkdtemp(join(root, '.acceptance-redesign-'))
const profile = join(scratch, 'profile')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const server = createWorkbench({ database: join(scratch, 'isolated.sqlite') })
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const url = 'http://127.0.0.1:' + server.address().port
const suppliedPort = Number(process.env.WORKBENCH_TEST_CDP_PORT || 0)
const edge = suppliedPort ? null : spawn(process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', [
  '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run',
  '--no-default-browser-check', '--disable-background-networking', '--disable-sync',
  '--disable-gpu-shader-disk-cache', '--noerrdialogs', '--enable-logging=stderr', '--disable-extensions', '--disable-breakpad', '--window-size=1480,940',
  ...(process.env.WORKBENCH_UI_NO_GPU === '1'
    ? ['--disable-gpu', '--disable-webgl', '--disable-gpu-compositing', '--disable-software-rasterizer'] : []),
  'about:blank',
], { cwd: dirname(process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'), windowsHide: true, env: { ...process.env, TMP: scratch, TEMP: scratch }, stdio: ['ignore', 'ignore', 'pipe'] })
let diagnostics = ''
edge?.on('error', error => { diagnostics += error.message })
edge?.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-16000) })
let ws, browserSocket, ownTarget
const errors = [], steps = [], screenshots = [], metrics = {}
async function waitFor(fn, detail, timeout = 7000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    const value = await fn()
    if (value) return value
    await sleep(60)
  }
  throw Error('超时 ' + detail)
}
async function connect(address) {
  const socket = new WebSocket(address)
  await Promise.race([once(socket, 'open'), sleep(5000).then(() => { throw Error('CDP connection timeout') })])
  let id = 0
  const pending = new Map()
  socket.addEventListener('close', () => {
    for (const item of pending.values()) item.reject(Error('CDP socket closed'))
    pending.clear()
  })
  socket.addEventListener('message', event => {
    const m = JSON.parse(event.data)
    if (m.id) {
      const item = pending.get(m.id)
      if (!item) return
      pending.delete(m.id)
      if (m.error) item.reject(Error(JSON.stringify(m.error)))
      else item.resolve(m.result)
    }
    if (m.method === 'Inspector.targetCrashed') console.error('Renderer crashed')
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text)
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map(v => v.value ?? v.description).join(' '))
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text)
  })
  function send(method, params = {}) {
    if (socket.readyState !== WebSocket.OPEN) return Promise.reject(Error("CDP socket closed"))
    return new Promise((resolve, reject) => {
      const requestId = ++id
      const timer = setTimeout(() => { pending.delete(requestId); reject(Error('CDP timeout ' + method)) }, 12000)
      pending.set(requestId, { resolve(result) { clearTimeout(timer); resolve(result) }, reject(error) { clearTimeout(timer); reject(error) } })
      socket.send(JSON.stringify({ id: requestId, method, params }))
    })
  }
  return { socket, send }
}

try {
  const [page, bundle, css, state] = await Promise.all(['/', '/app.js', '/app.css','/api/project'].map(path => fetch(url + path)))
  assert.deepEqual([page,bundle,css,state].map(r=>r.status),[200,200,200,200])
  assert.ok((await page.text()).includes('data-theme="dark"'))
  const seed = await state.json()
  assert.equal(seed.revision, 0)
  steps.push({ action:'隔离服务 HTTP 入口', result:{ origin:url, revision:seed.revision, nodes:seed.nodes.length, assets:3 } })
  const port = suppliedPort || await waitFor(async () => {
    if (!edge.pid || edge.exitCode != null) throw Error('Edge ' + edge.exitCode + ' ' + diagnostics)
    try { return Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]) } catch { return false }
  }, 'Edge DevTools ' + profile, 18000)
  const debug = 'http://127.0.0.1:' + port
  const version = await (await fetch(debug + '/json/version')).json()
  metrics.browser = version.Browser
  metrics.browserGpuDisabled = process.env.WORKBENCH_UI_NO_GPU === '1'
  metrics.stage = 'browser CDP'
  browserSocket = await connect(version.webSocketDebuggerUrl)
  const { targetId } = await browserSocket.send('Target.createTarget', { url:'about:blank' })
  ownTarget = targetId
  const target = await waitFor(async () => (await (await fetch(debug + '/json/list')).json()).find(t => t.id === targetId), '新测试页')
  ws = await connect(target.webSocketDebuggerUrl)
  console.log('CDP target', target.url, version.Browser)
  const send = ws.send
  metrics.stage = 'renderer CDP'
  await send('Runtime.enable')
  await send('Page.enable')
  await send('Log.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1480, height: 940, deviceScaleFactor: 1.5, mobile: false })
  // Test-only counters on the real draw and scheduling paths, installed before the bundle.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.draws = {gl:0, board:0, scene:0, thread:0, raf:0};
    const draw = WebGLRenderingContext.prototype.drawArrays;
    WebGLRenderingContext.prototype.drawArrays = function(...args) {
      if (this.canvas.matches?.('.composer-fluid')) draws.gl++;
      return draw.apply(this,args);
    };
    const clear = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function(...args) {
      if (this.canvas.matches?.('.workspace-field')) draws.scene++;
      else if (this.canvas.matches?.('.thread-field')) draws.thread++;
      else if (this.canvas.closest?.('[data-canvas-host]')) draws.board++;
      return clear.apply(this,args);
    };
    const frame = window.requestAnimationFrame;
    window.requestAnimationFrame = cb => frame.call(window,t => {draws.raf++; cb(t)});
  ` })
  async function evaluate(expression) {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }
  async function project() { return (await fetch(url + '/api/project')).json() }
  async function patch(fields) {
    const r = await fetch(url + '/api/project', { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: (await project()).revision, ...fields }) })
    assert.equal(r.status, 200)
    return r.json()
  }
  const query = sel => 'document.querySelector(' + JSON.stringify(sel) + ')'
  const note = id => '[data-note-id="' + id + '"]'
  async function box(sel) {
    return waitFor(() => evaluate(`(()=>{const e=${query(sel)};if(!e)return null;const r=e.getBoundingClientRect();return r.width&&r.height?{x:r.x,y:r.y,w:r.width,h:r.height}:null})()`), sel)
  }
  async function xy(sel, fx = .5, fy = .5) {
    const r = await box(sel)
    return { x: r.x + r.w * fx, y: r.y + r.h * fy }
  }
  const mouse = (type, p, params = {}) => send('Input.dispatchMouseEvent', { type, ...p, ...params })
  const move = (p, held = 0) => mouse('mouseMoved', p, { buttons: held })
  const down = (p, count = 1, modifiers = 0, button = 'left') => mouse('mousePressed', p, { button, clickCount: count, modifiers, buttons: button === 'middle' ? 4 : 1 })
  const up = (p, count = 1, modifiers = 0, button = 'left') => mouse('mouseReleased', p, { button, clickCount: count, modifiers })
  async function click(p, count = 1, modifiers = 0) {
    await move(p)
    await down(p, 1, modifiers); await up(p, 1, modifiers)
    if (count === 2) { await down(p, 2); await up(p, 2) }
  }
  async function press(key, modifiers = 0, type) {
    const codes = { Enter: 13, Escape: 27, Delete: 46, Backspace: 8, ' ': 32, Tab: 9 }
    const params = { key, code: key === ' ' ? 'Space' : key.length === 1 ? 'Key' + key.toUpperCase() : key,
      windowsVirtualKeyCode: codes[key] ?? key.toUpperCase().charCodeAt(0), modifiers }
    if (!type || type === 'down') await send('Input.dispatchKeyEvent', { ...params, type: 'rawKeyDown' })
    if (!type || type === 'up') await send('Input.dispatchKeyEvent', { ...params, type: 'keyUp' })
  }
  const insert = text => send('Input.insertText', { text })
  async function drag(a, b, button = 'left') {
    await move(a); await down(a, 1, 0, button)
    for (let i = 1; i <= 7; i++) await move({ x: a.x + (b.x - a.x) * i / 7, y: a.y + (b.y - a.y) * i / 7 }, button === 'middle' ? 4 : 1)
    await up(b, 1, 0, button)
  }
  async function shot(file) {
    const { data } = await send('Page.captureScreenshot', { format: 'png' })
    await writeFile(join(evidence, file + '.png'), Buffer.from(data, 'base64'))
    screenshots.push(file + '.png')
  }
  const record = (action, result) => { steps.push({ action, result }); console.log(action, JSON.stringify(result)) }
  async function saved(fn, detail) { return waitFor(async () => { const p = await project(); return fn(p) && p }, detail) }

  const editor = '.canvas-editor textarea'
  const viewport = '[data-canvas-host]'
  const firstId = 'research-question'
  const secondId = 'observation-space'
  const input = '.composer-card textarea'
  const contextButton = '.header-actions button:first-child'
  const discussionButton = '.header-actions button:last-child'
  const panel = '#workspace-context'
  const label = name => '[aria-label="' + name + '"]'
  const mode = () => evaluate("document.querySelector('.inspector-body')?.dataset.context")
  const tier = () => evaluate("document.querySelector('.viewport').dataset.tier")
  const camera = () => evaluate(query(viewport) + ".querySelector('canvas + div').style.transform")
  const pos = (world, id) => world.positions.find(node => node.id === id)
  const pointerOn = async (selector, point) => {
    assert.ok(await evaluate('!!document.elementFromPoint(' + point.x + ',' + point.y + ')?.closest(' + JSON.stringify(selector) + ')'), selector)
  }
  async function use(selector) {
    const point = await xy(selector)
    await pointerOn(selector, point)
    await click(point)
  }
  async function beginLink(id, end) {
    await move(await xy(note(id), .27, .47))
    const port = await xy(note(id) + ' [data-port="out"]')
    await move(port); await down(port)
    await move({ x: port.x + 8, y: port.y }, 1)
    await move(end, 1)
    await waitFor(() => evaluate("document.querySelector('.viewport').dataset.linking"), '拖线预览')
  }
  async function setTier(wanted, selector) {
    for (let n = 0; n < 8 && await tier() !== wanted; n++) await use(selector)
    assert.equal(await tier(), wanted)
  }

  metrics.stage = 'page navigation'
  await send('Page.navigate', { url })
  await box(note(firstId))
  await sleep(320)
  assert.equal(await mode(), 'overview')
  assert.equal(await tier(), 'relations')
  assert.equal(await evaluate("document.querySelectorAll('[data-canvas-host] > canvas').length"), 2)
  assert.equal(await evaluate("document.querySelectorAll('.workspace-field').length"), 1)
  assert.equal(await evaluate("!!document.querySelector('.composer-card')"), false)
  await shot('01-overview')
  const boardBox = await box(viewport)
  assert.equal(boardBox.w, 1480)
  metrics.stage = 'page interaction'
  record('桌面画布和默认空间概览', { board: boardBox, tier: await tier(), revision: (await project()).revision })

  await use(label('空间导航'))
  await box('.navigator .outline')
  await sleep(220)
  await shot('02-navigation')
  await use(label('关闭空间导航'))
  await use('.quiet-dock')
  assert.ok((await box(viewport)).w < boardBox.w)
  await shot('03-docked')
  await use('.quiet-dock')
  assert.equal((await box(viewport)).w, boardBox.w)
  record('导航收起与面板停靠', { floatingWidth: boardBox.w })

  await click(await xy(note(firstId), .35, .42))
  assert.equal(await mode(), 'node')
  assert.ok(await evaluate("document.querySelector('.inspector-body').textContent.includes('观察')"))
  await shot('04-selection')
  await click(await xy(note(secondId), .40, .4), 1, 8)
  assert.equal(await mode(), 'selection')
  await shot('05-comparison')
  await use('.inspector-properties .inspector-actions .quiet')
  await saved(world => pos(world, firstId).y === pos(world, secondId).y, '批量对齐')
  await use(label('撤销'))
  await saved(world => pos(world, firstId).y !== pos(world, secondId).y, '对齐一次撤销')
  record('单选详情、多选比较及对齐历史', await mode())

  await click(await xy(viewport, .44, .80), 2)
  await box(editor)
  await waitFor(() => evaluate("document.activeElement.matches('.canvas-editor textarea')"), '编辑输入焦点')
  await insert('现场记录\n回到上次停止阅读的位置。')
  const draft = await evaluate(query(editor) + '.value')
  const beforeEditZoom = await camera()
  const editorPoint = await xy(editor)
  await mouse('mouseWheel', editorPoint, {deltaX: 0, deltaY: 155, modifiers: 2})
  await sleep(120)
  assert.equal(await camera(), beforeEditZoom)
  assert.equal(await evaluate(query(editor) + '.value'), draft)
  assert.equal(await evaluate("document.activeElement.matches('.canvas-editor textarea')"), true)
  assert.equal((await project()).nodes.some(node => node.text === draft), false)
  await shot('06-inline-edit')
  await press('Enter', 2)
  const created = await saved(world => world.nodes.some(node => node.text === draft), '提交新便签')
  const newId = created.nodes.find(node => node.text === draft).id
  await click(await xy(note(newId), .42, .40), 2)
  await box(editor)
  await press('a', 2); await insert('取消的内容'); await press('Escape')
  assert.equal((await project()).nodes.find(node => node.id === newId).text, draft)
  record('双击新建与编辑、焦点、编辑期间锁定缩放、保存与取消', { id: newId })

  const dest = await xy(note(secondId), .65, .42)
  const previous = await project()
  await beginLink(newId, dest)
  assert.equal(await evaluate(query(note(secondId)) + '.dataset.snap'), 'true')
  assert.equal((await project()).revision, previous.revision)
  await shot('07-port-snap')
  await up(dest)
  const linked = await saved(world => world.relations.some(edge => edge.from === newId && edge.to === secondId), '端口吸附连接')
  const newEdge = linked.relations.find(edge => edge.from === newId && edge.to === secondId)
  assert.equal(await mode(), 'edge')
  const targetEnd = await xy(note(secondId), 0, .70)
  await move({ x: targetEnd.x - 40, y: targetEnd.y })
  const handle = { x: targetEnd.x - 4, y: targetEnd.y }
  await down(handle)
  const replacement = await xy(note('prototype-ir'), .6, .34)
  await move(replacement, 1); await up(replacement)
  await saved(world => world.relations.find(edge => edge.id === newEdge.id)?.to === 'prototype-ir', '重接边端点')
  await press('z', 2)
  await saved(world => world.relations.find(edge => edge.id === newEdge.id)?.to === secondId, '撤销重接')
  const blank = await xy(viewport, .11, .78)
  const beforeDrop = await project()
  await beginLink(newId, blank); await press('Escape'); await up(blank)
  assert.equal((await project()).revision, beforeDrop.revision)
  await beginLink(newId, blank); await up(blank)
  await saved(world => world.nodes.length === beforeDrop.nodes.length + 1 && world.relations.length === beforeDrop.relations.length + 1, '落空建点')
  await press('z', 2)
  await saved(world => world.nodes.length === beforeDrop.nodes.length && world.relations.length === beforeDrop.relations.length, '落空一步撤销')
  record('吸附、重接、取消、落空建点与原子撤销', { id: newEdge.id })

  const beforeMove = pos(await project(), firstId)
  const start = await xy(note(firstId), .35, .43)
  await drag(start, { x: start.x - 23, y: start.y - 19 })
  await saved(world => pos(world, firstId).x !== beforeMove.x, '拖动对象')
  await press('z', 2); await saved(world => pos(world, firstId).x === beforeMove.x, '撤销拖动')
  await press('y', 2); await saved(world => pos(world, firstId).x !== beforeMove.x, '重做拖动')

  const beforeZoom = (await project()).revision
  await setTier('structure', label('缩小'))
  await waitFor(() => evaluate("!document.querySelector('.research-note')"), '远景卸载 DOM 卡片')
  assert.ok(await evaluate("document.querySelector('.space-marker').textContent.includes('2')"))
  await shot('08-structure')
  await use('.fit-button')
  await waitFor(() => tier().then(value => value === 'relations'), '关系视图')
  await box(note(firstId))
  assert.equal(await evaluate("!!document.querySelector('.research-note p')"), false)
  const anchor = await xy(note(firstId), .5, .5)
  await mouse('mouseWheel', anchor, { deltaX: 0, deltaY: -100, modifiers: 2 })
  await waitFor(() => tier().then(value => value === 'detail'), '滚轮进入细节视图')
  const after = await xy(note(firstId), .5, .5)
  assert.ok(Math.hypot(anchor.x - after.x, anchor.y - after.y) < 2)
  assert.ok(await evaluate(query(note(firstId) + ' p') + ".textContent.includes('区分两种情形')"))
  await shot('09-detail')
  assert.equal((await project()).revision, beforeZoom)
  record('远、中、近级别、群组计数、滚轮锚点和版本', { anchor, after, revision: beforeZoom })

  await use('.fit-button')
  await box(note(secondId))
  const rootCamera = await camera()
  const rootSelection = await evaluate("[...document.querySelectorAll('[data-selected=true]')].map(n=>n.dataset.noteId)")
  const scopeAction = note(secondId) + ' .space-action'
  let childCamera
  for (let i = 0; i < 3; i++) {
    await use(scopeAction)
    await box(note('observation-template'))
    assert.equal(await evaluate("document.querySelector('.board').dataset.spaceTransition"), 'enter')
    if (i === 0) {
      const pin = await xy(viewport, .43, .77)
      await drag(pin, { x: pin.x + 24, y: pin.y + 16 }, 'middle')
      await sleep(250)
      childCamera = await camera()
      await shot('10-subspace')
    } else assert.equal(await camera(), childCamera)
    await use(label('返回上一级'))
    await box(note(firstId))
    await sleep(300)
    assert.equal(await evaluate("document.querySelector('.board').dataset.spaceTransition"), 'exit')
    assert.equal(await camera(), rootCamera)
    assert.deepEqual(await evaluate("[...document.querySelectorAll('[data-selected=true]')].map(n=>n.dataset.noteId)"), rootSelection)
  }
  assert.equal((await project()).revision, beforeZoom)
  record('三次进入与返回，相机、选区、历史版本', { rootCamera, childCamera, revision: beforeZoom })

  await click(await xy(note(firstId), .36, .4))
  await use('.inspector-actions .quiet')
  await box(input)
  assert.equal(await evaluate("document.querySelector('.context-panel').dataset.mode"), 'discussion')
  assert.equal(await evaluate("document.querySelectorAll('.composer-card .chip').length"), 1)
  await sleep(240); await use(input)
  await insert('记录恢复线索。\n保留问题作为引用。')
  const discussionDraft = await evaluate(query(input) + '.value')
  await use(contextButton)
  await use(discussionButton)
  assert.equal(await evaluate(query(input) + '.value'), discussionDraft)
  await sleep(240); await use(input)
  metrics.composer = []
  for (const x of [.16, .40, .78]) {
    await move(await xy('.composer-card', x, .12)); await sleep(70)
    metrics.composer.push(await evaluate('({...draws,t:performance.now()})'))
  }
  metrics.composerWebGL = await evaluate("document.querySelector('.composer-card').hasAttribute('data-fluid')")
  if (metrics.composerWebGL) assert.ok(metrics.composer.at(-1).gl > metrics.composer[0].gl)
  await shot('11-discussion')
  await press('Enter')
  const posted = await saved(world => world.messages.length === 1, '讨论写入 SQLite')
  assert.deepEqual(posted.messages[0].contextIds, [firstId])
  await use(contextButton)
  assert.ok(await evaluate("document.querySelector('.reference-list').textContent.includes('记录恢复线索')"))
  record('主动进入讨论、切换面板保留草稿、引用持久化', { contextIds: posted.messages[0].contextIds, webgl: metrics.composerWebGL })

  await patch({ nodes: [{id:'external', text:'程序侧记录'}], positions:[{id:'external',x:0,y:0}] })
  await box(note('external'))
  assert.equal(await camera(), rootCamera)
  await move(await xy(viewport, .28, .18))
  const moving = await evaluate('draws.scene')
  await sleep(150)
  assert.ok(await evaluate('draws.scene') > moving)
  await move(await xy('.brand'))
  await sleep(2200)
  const idle = await evaluate('({...draws})')
  await sleep(400)
  metrics.idle = { start: idle, end: await evaluate('({...draws})') }
  for (const key of ['board', 'scene', 'thread', 'gl']) assert.equal(metrics.idle.start[key], metrics.idle.end[key])
  await send('Emulation.setEmulatedMedia', { features: [{name:'prefers-reduced-motion',value:'reduce'}] })
  await waitFor(() => evaluate("!document.querySelector('.workspace-depth').hasAttribute('data-field')"), '减少动态')
  await send('Page.reload', { ignoreCache:true })
  await box(note('external'))
  assert.ok((await project()).relations.some(edge => edge.id === newEdge.id))
  assert.equal((await project()).messages.length, 1)
  record('外部 API 同步、动态场收敛、减少动态、刷新', metrics.idle)

  await send('Emulation.setDeviceMetricsOverride', {width:390, height:844, deviceScaleFactor:1, mobile:true})
  await send('Page.reload', { ignoreCache:true })
  await box(viewport)
  await waitFor(() => evaluate("document.querySelector('.context-panel')?.hidden"), '窄屏默认折叠')
  const narrow = await evaluate("({screen:innerWidth,page:document.documentElement.scrollWidth,board:document.querySelector('.viewport').clientWidth})")
  assert.deepEqual(narrow, { screen:390, page:390, board:390 })
  const toolbar = await box('.toolbar'), zoom = await box('.zoom-controls')
  assert.ok(toolbar.x + toolbar.w <= zoom.x)
  await shot('12-mobile-canvas')
  await use(discussionButton)
  await box(input)
  await shot('13-mobile-discussion')
  await use(label('折叠面板'))
  assert.equal(await evaluate("document.activeElement.matches('.header-actions button:last-child')"), true)
  record('390 像素下工具不重叠、画布占全宽，讨论可打开与关闭', narrow)
  assert.deepEqual(errors, [])
  metrics.stage = 'complete'
} catch (error) {
  metrics.failure = error.message
  metrics.browserDiagnostics = diagnostics.trim().split('\n').filter(Boolean).slice(-16)
  metrics.browserDiagnostics = metrics.browserDiagnostics.map(line => line.replace(/ws:\/\/\S+/, '[local CDP]'))
  console.error(error.stack, diagnostics, errors)
  process.exitCode = 1
} finally {
  if (browserSocket && (!suppliedPort || ownTarget)) {
    const close = suppliedPort ? browserSocket.send('Target.closeTarget', {targetId:ownTarget}) : browserSocket.send('Browser.close')
    await Promise.race([close.catch(() => {}), sleep(600)])
  }
  ws?.socket.close(); browserSocket?.socket.close()
  if (edge?.pid && edge.exitCode == null) await Promise.race([once(edge, 'exit'), sleep(1500)])
  if (edge?.pid && edge.exitCode == null) edge.kill()
  await new Promise(resolve => server.close(resolve))
  await writeFile(join(evidence, 'acceptance.json'), JSON.stringify({ steps, metrics, screenshots, errors }, null, 2))
  // Only remove the fresh profile and database this run created inside this workspace.
  const inside = relative(await realpath(root), await realpath(scratch))
  if (dirname(inside) === '.' && inside.startsWith('.acceptance-redesign-')) {
    await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  }
}
