import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { arcMetric, inlineEdgeLabel, edgeSpectrum, nodeBubbleLayers, nodeBubbleFoil, nodePrism, paintNodePrism, paintPrismEdge } from '../src/prism.mjs'
import { localPort, notePalette, portsOf } from '../src/editor-model.mjs'
import { advanceFluid, attachNodeFluid, fluidFor, presentFluid, prismEdgeState, surfaceState, visualContour, visualLocalPort } from '../src/node-fluid.mjs'
import { boardPatch, makeBoard } from '../src/board-store.mjs'
import { projectBubbleSurface, transformBubbleCanvas } from '../src/silverwolf/bubble-surface.js'

const seed=JSON.parse(await readFile(new URL('../examples/reading-lab.json',import.meta.url),'utf8'))

test('optical state distinguishes related edges and direct selection without writing the world',()=>{
  const store=makeBoard(seed,null)
  const edge=store.getAllEdges()[0]
  const n=store.getNode(edge.source.nodeId)
  assert.equal(prismEdgeState(store,edge).state,'idle')
  store.setSelection([n.id])
  assert.equal(prismEdgeState(store,edge).state,'related')
  store.setSelection([])
  fluidFor(store).edgeHover=edge.id
  assert.equal(prismEdgeState(store,edge).state,'hover')
  store.setSelection([edge.id])
  assert.equal(prismEdgeState(store,edge).state,'selected')
  assert.equal(boardPatch(seed,null,store),null)
})

test('a canvas node follows the bubble pointer, sinks under contact and settles after release', t => {
  const store = makeBoard(seed,null)
  const node = store.getAllNodes()[0]
  const other = store.getNode('observation-space')
  store.setCamera({x:node.x-180,y:node.y-180,z:1})
  const camera = store.getCamera()
  const viewport = new EventTarget(), win = new EventTarget(), doc = new EventTarget()
  const rect = {left:0,top:0,right:1200,bottom:800}
  Object.assign(viewport,{dataset:{},clientWidth:1200,clientHeight:800,getBoundingClientRect:()=>rect,contains:()=>true})
  const cardStyle = new Map()
  const contourPath = {setAttribute(name, value) { this[name] = value }}
  const sheen = {setAttribute(name, value) { this[name] = value }}
  const handles = new Map(portsOf(node).map(port => [port.id, {style:{}}]))
  const card = {
    dataset:{noteId:node.id},
    querySelector: selector => selector === '.node-foil-field' ? sheen : handles.get(selector.match(/^\[data-port-id="(.*)"\]$/)?.[1]),
    querySelectorAll: selector => selector === '[data-node-contour]' ? [contourPath] : [],
    style:{setProperty:(key,value)=>cardStyle.set(key,value),removeProperty:key=>cardStyle.delete(key)},
  }
  viewport.querySelector = selector => selector === `[data-note-id="${node.id}"]` ? card : null
  viewport.querySelectorAll = () => []
  const target = {closest:selector=>selector==='.research-note'?card:null}
  for (const [name,value] of Object.entries({window:win,document:doc,CSS:{escape:value=>value},
    matchMedia:()=>Object.assign(new EventTarget(),{matches:false})})) {
    const original = Object.getOwnPropertyDescriptor(globalThis,name)
    Object.defineProperty(globalThis,name,{value,configurable:true})
    t.after(()=>original?Object.defineProperty(globalThis,name,original):delete globalThis[name])
  }
  const dispose = attachNodeFluid(viewport,store)
  t.after(dispose)
  const pointer = (host,type,u,v,current=node) => {
    const event = Object.assign(new Event(type),{button:0,pointerType:'mouse',pointerId:1,
      clientX:(current.x+current.w*u-camera.x)*camera.z,clientY:(current.y+current.h*v-camera.y)*camera.z})
    Object.defineProperty(event,'target',{value:target})
    host.dispatchEvent(event)
  }
  let time = performance.now()
  const tick = count => {for(let frame=0;frame<count;frame++) advanceFluid(store,new Map(),time+=16)}
  const layers = () => nodeBubbleLayers(node.w,node.h,surfaceState(store,node))
  const port = {x:0,y:node.h/2}
  const rest = visualContour(store,node).path
  const restingPort = visualLocalPort(store,node,port)
  assert.equal(layers().foil.opacity,0)
  pointer(win,'pointermove',0,0)
  tick(3)
  assert.equal(layers().foil.opacity,0)
  pointer(win,'pointermove',.30,.24)
  tick(32)
  const hover = layers()
  assert.ok(hover.foil.opacity>.95)
  assert.equal(hover.ripple.opacity,0)
  assert.notEqual(visualContour(store,node).path,rest)
  assert.notDeepEqual(visualLocalPort(store,node,port),restingPort)
  presentFluid(store)
  assert.equal(contourPath.d, visualContour(store,node).path)
  for (const position of ['x1','y1','x2','y2']) assert.equal(sheen[position],hover.foil[position])
  const contentTransform = cardStyle.get('--note-surface-transform')
  assert.match(contentTransform, /^matrix3d\(/)
  const matrix = contentTransform.slice(9,-1).split(',').map(Number)
  const project = projectBubbleSurface(node.w, node.h, surfaceState(store,node).pose)
  const sample = {x:node.w*.22,y:node.h*.32}
  const u = sample.x - node.w/2, v = sample.y - node.h/2
  const scale = matrix[3]*u + matrix[7]*v + matrix[15]
  assert.deepEqual({
    x:node.w/2+(matrix[0]*u+matrix[4]*v+matrix[12])/scale,
    y:node.h/2+(matrix[1]*u+matrix[5]*v+matrix[13])/scale,
  }, project(sample))
  for (const socket of portsOf(node)) {
    const handle = handles.get(socket.id)
    const p = visualLocalPort(store,node,localPort(node,socket))
    assert.equal(handle.style.left, p.x+'px')
    assert.equal(handle.style.top, p.y+'px')
  }
  pointer(win,'pointermove',.32,.28,other)
  tick(5)
  assert.ok(layers().foil.opacity<hover.foil.opacity)
  assert.ok(surfaceState(store,other).foilLevel>.5)
  pointer(win,'pointermove',.74,.61)
  tick(12)
  const swept = layers().foil
  assert.ok(swept.x1+swept.x2>hover.foil.x1+hover.foil.x2)
  assert.notEqual(swept.y2-swept.y1,hover.foil.y2-hover.foil.y1)
  pointer(viewport,'pointerdown',.74,.61)
  tick(24)
  const pressed = layers()
  assert.ok(surfaceState(store,node).pressure < -3)
  assert.ok(pressed.shade > .04)
  assert.ok(pressed.ripple.opacity > .3)
  assert.ok(Math.abs(pressed.ripple.x-node.w*.74)<.001)
  pointer(win,'pointerup',.74,.61)
  tick(5)
  assert.ok(layers().ripple.radius>pressed.ripple.radius)
  store.setCamera({x:8000,y:8000,z:1})
  assert.equal(fluidFor(store).hover,null)
  tick(200)
  presentFluid(store)
  assert.equal(cardStyle.has('--note-surface-transform'),false)
  assert.equal(contourPath.d, rest)
  assert.equal(layers().foil.opacity,0)
  assert.equal(layers().ripple.opacity,0)
  assert.equal(visualContour(store,node).path,rest)
  assert.equal(boardPatch(seed,null,store),null)
})

test('Canvas paints the blue-violet sweep with the same endpoints as the SVG and without a radial hover layer', () => {
  const gradients = []
  const ctx = {
    save(){},restore(){},fill(){},stroke(){},
    createLinearGradient: (...points) => {
      const stops = []
      gradients.push({points,stops})
      return {addColorStop: (...stop) => stops.push(stop)}
    },
    createRadialGradient: () => assert.fail('Only a press should create radial paint'),
  }
  const colors = notePalette('decision')
  paintNodePrism(ctx,260,144,null,colors)
  assert.equal(gradients.length,2)
  gradients.length = 0
  const surface = {foilPoint:{u:.66,v:.35,foilAngle:125},foilLevel:.85}
  const {foil} = nodeBubbleLayers(260,144,surface)
  paintNodePrism(ctx,260,144,null,colors,{surface})
  assert.equal(gradients.length,3)
  assert.deepEqual(gradients[1],{points:[foil.x1,foil.y1,foil.x2,foil.y2],stops:nodeBubbleFoil})
})

test('Canvas labels use the same surface tangent around the card center', () => {
  const pose = {rx:2.4, ry:-3.7, z:4}
  const width = 280, height = 180
  const calls = []
  transformBubbleCanvas({
    translate: (...args) => calls.push(args),
    transform: (...args) => calls.push(args),
  }, width, height, pose)
  const cx = width/2, cy = height/2
  const [[x,y],[a,b,c,d,tx,ty],after] = calls
  assert.deepEqual([x,y], [cx,cy])
  assert.deepEqual(after, [-cx,-cy])
  const project = projectBubbleSurface(width, height, pose)
  assert.deepEqual(project({x:cx,y:cy}), {x:cx+tx,y:cy+ty})
  const step = .001
  const exact = project({x:cx+step,y:cy-step})
  assert.ok(Math.abs(exact.x - (cx+tx+a*step-c*step)) < 1e-8)
  assert.ok(Math.abs(exact.y - (cy+ty+b*step-d*step)) < 1e-8)
})

test('prism guide uses the same endpoints in all states without arrows',()=>{
  const points=[{x:0,y:0},{x:10,y:0},{x:30,y:80},{x:-10,y:80}]
  const edge={id:'edge',data:{color:'#55aa99'}}
  assert.equal(edgeSpectrum(edge,null,null).mid,'#55aa99')
  const trace=[]
  let path=[]
  const ctx={
    save(){},restore(){},beginPath(){path=[]},moveTo(x,y){path.push({x,y})},
    lineTo(x,y){path.push({x,y})},closePath(){assert.fail('arrow shape')},fill(){assert.fail('filled marker')},
    stroke(){trace.push({path:[...path],alpha:this.globalAlpha,width:this.lineWidth})},
    createLinearGradient(){return {addColorStop(){}}},
  }
  for(const state of ['idle','related','hover','selected','draft']){
    trace.length=0
    paintPrismEdge(ctx,points,edge,null,null,{zoom:1,state,reduced:true,time:900})
    assert.equal(trace.length,5)
    for(const stroke of trace){
      assert.deepEqual(stroke.path[0],points[0])
      assert.deepEqual(stroke.path.at(-1),points.at(-1))
      assert.ok(stroke.alpha>=0&&stroke.alpha<=1&&stroke.width>0)
    }
  }
  const material=nodePrism(notePalette('decision','#dce1f0'))
  assert.equal(material.body[1][1],'#dce1f0')
})

test('connection lettering replaces the line without a badge or an arrow',()=>{
  const points=[{x:0,y:50},{x:80,y:50},{x:200,y:50}]
  const edge={id:'label',content:'支持证据',style:{labelBackground:'none',labelArcLength:.5}}
  const layout=inlineEdgeLabel(edge,arcMetric(points),1)
  assert.equal(layout.text,edge.content)
  assert.deepEqual(layout.point,{x:100,y:50})
  assert.equal(inlineEdgeLabel(edge,arcMetric(points),.2),null)
  let path=[],strokes=[],texts=[]
  const ctx={
    save(){},restore(){},beginPath(){path=[]},
    moveTo(x,y){path.push({op:'M',x,y})},lineTo(x,y){path.push({op:'L',x,y})},
    stroke(){strokes.push([...path])},
    closePath(){assert.fail('arrow shape')},fill(){assert.fail('filled background')},
    fillText(text,x,y){texts.push({text,x,y})},
    createLinearGradient(){return {addColorStop(){}}},
  }
  paintPrismEdge(ctx,points,edge,null,null,{zoom:1,state:'selected'})
  assert.deepEqual(texts,[{text:edge.content,x:layout.point.x,y:layout.point.y}])
  assert.equal(strokes.length,5)
  for(const path of strokes){
    assert.equal(path.filter(p=>p.op==='M').length,2)
    assert.equal(path[0].x,0)
    assert.equal(path.at(-1).x,200)
    assert.ok(path.every(p=>p.x<layout.box.x||p.x>layout.box.x+layout.box.w))
  }
  const store=makeBoard(seed,null)
  assert.ok(store.getAllEdges().every(e=>e.style.targetArrowhead==='none'&&e.style.sourceArrowhead==='none'))
  const directed = { ...seed, relations: seed.relations.map((r,i)=>({...r,direction:i%2?'forward':'both'})) }
  const directedStore=makeBoard(directed,null)
  assert.ok(directedStore.getAllEdges().every(e=>e.style.targetArrowhead==='none'&&e.style.sourceArrowhead==='none'))
  assert.deepEqual(directedStore.getAllEdges().map(e=>e.data.direction), directed.relations.filter(r=>seed.nodes.find(n=>n.id===r.from)?.parentId===null&&seed.nodes.find(n=>n.id===r.to)?.parentId===null).map(r=>r.direction))
  // Check the actual custom optical renderer, not just the upstream style.
  const baseline = JSON.stringify(strokes)
  for (const direction of ['forward','both','none']) {
    strokes=[];texts=[]
    paintPrismEdge(ctx,points,{...edge,data:{direction}},null,null,{zoom:1,state:'selected'})
    assert.equal(JSON.stringify(strokes),baseline,'Direction must not change the visible guide or add arrow strokes')
  }
})
