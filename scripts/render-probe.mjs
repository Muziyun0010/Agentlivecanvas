// Independent engine measurement. Supply an existing @napi-rs/canvas module path.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { createRenderer } from '@canvas-harness/core'
import { accent, canvasBackground, makeBoard, portEnd } from '../src/board-store.mjs'
import { attachThreadField } from '../src/silverwolf/chat-effects.js'

const { createCanvas } = createRequire(import.meta.url)(process.argv[2] || '@napi-rs/canvas')
const world = JSON.parse(await readFile(new URL('../examples/reading-lab.json', import.meta.url)))
const pending = new Map()
let token = 0, time = performance.now()
globalThis.requestAnimationFrame = cb => { pending.set(++token, cb); return token }
globalThis.cancelAnimationFrame = id => pending.delete(id)
function tick() {
  const jobs = [...pending.values()]
  pending.clear()
  time += 1000 / 60
  for (const job of jobs) job(time)
}
function canvas(w, h) {
  const result = createCanvas(w, h)
  result.style = {}
  return result
}
globalThis.window = Object.assign(new EventTarget(), { devicePixelRatio: 1.5, innerWidth: 1200, innerHeight: 840 })
globalThis.document = Object.assign(new EventTarget(), { hidden: false, documentElement: { dataset: {theme:'dark'} },
  createElement: tag => { assert.equal(tag,'canvas'); return canvas(1, 1) } })
const board = makeBoard(world, null, {x:-430,y:-340,z:1}, () => null)
const front = canvas(1,1)
const renderer = createRenderer({store:board, staticCanvas:canvas(1,1),interactiveCanvas:front,width:860,height:660,
  background:canvasBackground,selectionColor:accent})
renderer.start(); tick()
const observed = { backing:[front.width, front.height], mounted:renderer.getOverlaySet().length }
assert.equal(observed.mounted,4)
const source = portEnd(board.getNode('research-question'),true)
let commits = 0
board.subscribe('change',()=>commits++)
const before = renderer.stats().frames
for (let i=0;i<24;i++) {
  board.setInteractionState({mode:'creating-edge',draftEdge:{source,target:{worldPoint:{x:80+3*i,y:i}},
    reconnectingId:null,snapTargetNodeId:null}})
  tick()
}
observed.preview = {frames:renderer.stats().frames-before,commits,lastDrawMs:renderer.stats().lastMs}
assert.equal(commits,0); assert.equal(observed.preview.frames,24)
board.resetInteractionState(); tick()
board.setCamera({x:-430,y:-340,z:.35}); tick()
observed.lowZoom = { mounted:renderer.getOverlaySet().length,drawn:renderer.lastDrawCount() }
assert.equal(observed.lowZoom.mounted,0)
board.setCamera({x:6000,y:6000,z:1}); tick()
observed.offscreenDrawn = renderer.lastDrawCount()
assert.equal(observed.offscreenDrawn,0)
const idle = renderer.stats().frames
for(let i=0;i<30;i++) tick()
observed.idlePaints = renderer.stats().frames - idle
assert.equal(observed.idlePaints,0)
renderer.dispose()

globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
}
const wide = process.argv[3] === 'workspace'
const width = wide ? 1480 : 290, height = wide ? 887 : 510
const rect = {left:0,top:0,right:width,bottom:height,width,height}
const shell = { getBoundingClientRect:()=>rect }
const depth = {...shell,dataset:{},style:{setProperty(){}}}
const field = canvas(1,1)
const motion = Object.assign(new EventTarget(),{matches:false})
const thread = new EventTarget()
const controller = attachThreadField(shell,depth,field,thread,{panelCovered:()=>false,onPanelReveal(){},motionPreference:motion})
tick()
const ctx = field.getContext('2d')
const previous = () => new Uint8Array(ctx.getImageData(0,0,field.width,field.height).data)
let prev = previous()
const samples = []
for(let i=0;i<6;i++) {
  window.dispatchEvent(Object.assign(new Event('pointermove'),{pointerType:'mouse',clientX:50+18*i,clientY:122+i*9}))
  tick()
  const next = previous()
  let changed = 0
  for(let j=0;j<next.length;j+=4) if(next[j+3]!==prev[j+3] || next[j]!==prev[j]) changed++
  samples.push(changed)
  prev = next
}
assert.ok(samples.slice(1).every(n=>n>0))
document.hidden=true; document.dispatchEvent(new Event('visibilitychange'))
tick()
assert.equal(pending.size,0)
const pendingWhileHidden = pending.size
document.hidden=false; document.dispatchEvent(new Event('visibilitychange'))
tick()
window.dispatchEvent(new Event('pointerleave'))
let settle=0
while(pending.size && settle<900){tick();settle++}
assert.equal(pending.size,0)
motion.matches = true
motion.dispatchEvent(new Event('change'))
assert.equal(depth.dataset.field, undefined)
assert.equal(pending.size, 0)
controller.disconnect()
assert.equal(pending.size,0)
const result = {backend:'@napi-rs/canvas, in-process Skia, synthetic frame clock; engine measurement only',
  board:observed,thread:{size:[width,height],changedPixels:samples,settlingFrames:settle,pendingWhileHidden,
    reducedMotionCleared:depth.dataset.field === undefined,pendingOnDisconnect:pending.size}}
const dir=new URL(wide ? '../evidence/workspace-redesign/' : '../evidence/rework/',import.meta.url)
await mkdir(dir,{recursive:true})
await writeFile(new URL('renderer.json',dir),JSON.stringify(result,null,2))
console.log(JSON.stringify(result,null,2))
