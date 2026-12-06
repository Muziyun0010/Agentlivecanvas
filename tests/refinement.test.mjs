import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {applyProjectPatch} from '../src/project.mjs'
import {makeBoard,boardPatch,portEnd} from '../src/board-store.mjs'
import {localPort,portsOf} from '../src/editor-model.mjs'
import {alignSelection} from '../src/workspace-view.mjs'
import {nodeOutline,createNodeContour,surfaceAnchor,surfaceContains,visualContour,fluidFor,advanceFluid,visualEdgeGeometry,visualWorldPort} from '../src/node-fluid.mjs'
import {spring,waveHeight,meniscus,boundaryCoordinate,momentumBoundary} from '../src/wenyan-liquid.mjs'
import {sampleDotField,paintFieldDot} from '../src/silverwolf/chat-effects.js'
const seed=JSON.parse(await readFile(new URL('../examples/reading-lab.json',import.meta.url),'utf8'))
test('free tags survive model, projection and undo',()=>{
  const id='research-question'
  const world=applyProjectPatch(seed,{nodes:[{id,tags:['待验证','阅读']}]})
  const store=makeBoard(world,null)
  assert.deepEqual(store.getNode(id).data.tags,['待验证','阅读'])
  store.updateNode(id,{data:{...store.getNode(id).data,tags:['阅读','已讨论']}})
  const patch=boardPatch(world,null,store)
  assert.deepEqual(applyProjectPatch(world,patch).nodes.find(n=>n.id===id).tags,['阅读','已讨论'])
  store.undo()
  assert.equal(boardPatch(world,null,store),null)
  assert.throws(()=>applyProjectPatch(seed,{nodes:[{id,tags:['a','a']}] }))
})
test('distribution creates equal gaps and preserves undo history',()=>{
  const store=makeBoard(seed,null)
  const ids=['research-question','observation-space','prototype-ir']
  store.setSelection(ids)
  alignSelection(store,'distribute-x')
  const nodes=ids.map(id=>store.getNode(id)).sort((a,b)=>a.x-b.x)
  assert.ok(Math.abs(nodes[1].x-nodes[0].x-nodes[0].w-(nodes[2].x-nodes[1].x-nodes[1].w))<.001)
  assert.ok(store.undo())
  assert.equal(boardPatch(seed,null,store),null)
})
test('Wenyan boundary wave moves along two directions and decays',()=>{
  const w=260,h=160,point={x:130,y:0}
  const source=boundaryCoordinate(w,h,point)
  const wave={point,strength:1,age:.1}
  assert.ok(waveHeight(w,h,source+72,wave)>waveHeight(w,h,source,wave))
  assert.equal(waveHeight(w,h,source+72,wave),waveHeight(w,h,source-72,wave))
  assert.equal(waveHeight(w,h,source,{...wave,age:2.4}),0)
  assert.ok(Math.abs(meniscus(0,81,4)-4)<.00001)
  assert.equal(meniscus(81,81,4),0)
  let value=-7,velocity=126
  for(let i=0;i<160;i++) [value,velocity]=spring(.008,22,.44,0,value,velocity)
  assert.ok(Math.abs(value)<.001&&Math.abs(velocity)<.01)
})
test('sockets sample the same moving contour, including around corners',()=>{
  const ports=[{id:'out',direction:'out',side:'right',offset:.7},{id:'in',direction:'in',side:'top',offset:.05}]
  const n={w:260,h:160,data:{ports}}
  const s={point:{x:260,y:112},pressure:-7,waves:[{point:{x:260,y:112},strength:2,age:.04}],lagX:-7,lagY:3}
  const contour=createNodeContour(n.w,n.h,ports,s)
  const p=surfaceAnchor(n,{x:260,y:112},s)
  assert.ok(Math.abs(p.x-260)>1)
  assert.ok(contour.points.some(q=>Math.hypot(q.x-p.x,q.y-p.y)<.001))
  assert.ok(!contour.path.includes('NaN'))
  assert.notEqual(contour.path,nodeOutline(260,160))
})
test('resting sockets cut symmetric recesses while custom offsets and edge joins remain exact',()=>{
  const id='research-question'
  const store=makeBoard(seed,null)
  const note=store.getNode(id)
  const [input,output]=portsOf(note)
  const left=surfaceAnchor(note,localPort(note,input),null,true)
  const right=surfaceAnchor(note,localPort(note,output),null,true)
  assert.ok(left.x>0&&right.x<note.w)
  assert.ok(Math.abs(left.x+right.x-note.w)<.001)
  assert.ok(Math.abs(left.y-note.h/2)<.001&&Math.abs(left.y-right.y)<.001)
  assert.ok(Math.abs(left.angle+right.angle)<.001)
  const shoulder = surfaceAnchor(note, { x: 0, y: left.y + 12 }, null, true)
  const outsideShoulder = surfaceAnchor(note, { x: 0, y: left.y + 13 }, null, true)
  assert.ok(left.x > 5 && left.x < 6)
  assert.ok(Math.abs(shoulder.x) < .001 && Math.abs(shoulder.angle - outsideShoulder.angle) < .002)
  assert.equal(surfaceContains(store,note,{x:left.x-.5,y:left.y}),false)
  assert.equal(surfaceContains(store,note,{x:left.x+.5,y:left.y}),true)
  assert.ok(visualContour(store,note).points.some(p=>Math.hypot(p.x-left.x,p.y-left.y)<.001))

  const ports=[{...input,offset:.7},{...output,side:'top',offset:.05}]
  const custom=applyProjectPatch(seed,{nodes:[{id,ports}],positions:[{id,angle:.37}]})
  const reloaded=makeBoard(custom,null)
  const rotated=reloaded.getNode(id)
  assert.deepEqual(portsOf(rotated),ports)
  assert.deepEqual(portEnd(rotated,true).localOffset,{x:rotated.w*.05,y:0})
  const edge=reloaded.getAllEdges().find(edge=>edge.source.nodeId===id)
  const drawn=visualEdgeGeometry(reloaded,edge,reloaded.getEdgeGeometry(edge.id))
  const socket=visualWorldPort(reloaded,rotated,edge.source.localOffset)
  assert.ok(Math.hypot(drawn.source.x-socket.x,drawn.source.y-socket.y)<.001)
})
test('motion settles continuously after the pointer stops and releases',()=>{
  const store=makeBoard(seed,null),id='research-question',n=store.getNode(id)
  const c=fluidFor(store)
  c.press={nodeId:id,pointerId:1};c.screen={x:n.x+n.w-12,y:n.y+n.h*.7}
  const draft=new Map([[id,{...n,x:n.x+100}]])
  advanceFluid(store,draft,16)
  const initial=Math.hypot(c.states.get(id).lagX,c.states.get(id).lagY)
  assert.ok(initial>1)
  for(let i=2;i<=45;i++)assert.ok(advanceFluid(store,draft,i*16).running)
  const state=c.states.get(id)
  assert.ok(Math.hypot(state.lagX,state.lagY)<initial*.01)
  store.updateNode(id,{x:n.x+100})
  c.press=null;c.screen=null
  for(let i=46;i<=250;i++)advanceFluid(store,new Map(),i*16)
  assert.equal(c.states.size,0)
  store.undo()
  assert.equal(boardPatch(seed,null,store),null)
})
test('release launches the wave on the leading rim at arbitrary drag and node angles',()=>{
  for(const angle of [0,.47])for(let k=0;k<12;k++){
    const store=makeBoard(seed,null),id='research-question'
    store.updateNode(id,{angle})
    const n=store.getNode(id),c=fluidFor(store)
    const a=k*Math.PI/6,dx=Math.cos(a)*7,dy=Math.sin(a)*7
    c.press={nodeId:id,pointerId:1}
    for(let i=1;i<=32;i++){
      const draft={...n,x:n.x+i*dx,y:n.y+i*dy}
      c.screen={x:draft.x+n.w*.3,y:draft.y+n.h*.4}
      advanceFluid(store,new Map([[id,draft]]),i*16)
    }
    store.updateNode(id,{x:n.x+32*dx,y:n.y+32*dy})
    c.press=null
    advanceFluid(store,new Map(),33*16)
    const s=c.states.get(id),wave=s.waves.at(-1)
    assert.ok(wave,'missing momentum wave at '+a)
    const localX=dx*Math.cos(angle)+dy*Math.sin(angle),localY=-dx*Math.sin(angle)+dy*Math.cos(angle)
    const expect=momentumBoundary(n.w,n.h,localX,localY)
    assert.ok(Math.hypot(wave.point.x-expect.x,wave.point.y-expect.y)<.01,'wrong wave origin at '+a)
    assert.ok(s.ax*localX+s.ay*localY>0)
  }
})
test('rounded rim is continuous, with well-conditioned tangents under opposing forces',()=>{
  for(let i=0;i<24;i++){
    const a=i*Math.PI/12,w=260,h=160
    const state={point:{x:20,y:18},pressure:-6.2,lagX:24*Math.cos(a),lagY:24*Math.sin(a),
      shearX:-18*Math.cos(a),shearY:-18*Math.sin(a),curveX:8*Math.sin(a),curveY:-8*Math.cos(a),
      waves:[{point:momentumBoundary(w,h,Math.cos(a),Math.sin(a)),age:.06,strength:2.2}]}
    const c=createNodeContour(w,h,[],state)
    for(let j=0;j<c.tangents.length;j++){
      const t=c.tangents[j]
      assert.ok(Math.hypot(t.x,t.y)>.5&&Math.hypot(t.x,t.y)<1.6)
      const next=(j+1)%c.tangents.length,v=c.tangents[next]
      const ds=(c.coords[next]-c.coords[j]+c.perimeter)%c.perimeter
      const dot=(t.x*v.x+t.y*v.y)/(Math.hypot(t.x,t.y)*Math.hypot(v.x,v.y))
      // Near the tangent joins the deformation must not introduce a fold.
      if(ds<1)assert.ok(dot>.95)
      assert.ok(Number.isFinite(c.points[j].x+c.points[j].y))
    }
    assert.ok(!/NaN|Infinity/.test(c.path))
  }
})
test('workbench uses Silverwolf four-layer dot response with exact source falloff',()=>{
  const f=sampleDotField(40,60,1000,104,60,1,[])
  assert.equal(f.magPull,.25)
  assert.ok(Math.abs(f.staticOx-64*.25*.11)<1e-9)
  const arcs=[]
  const ctx={beginPath(){},arc(x,y,r){arcs.push({x,y,r,fill:this.fillStyle})},fill(){}}
  paintFieldDot(ctx,40,60,150,100,f,1,true)
  assert.equal(arcs.length,4)
  assert.ok(arcs.every((dot,i)=>i===0||dot.r>arcs[i-1].r))
  assert.ok(Math.abs(arcs.at(-1).x-(40+f.staticOx))<1e-9)
})
test('edge endpoints follow the displaced socket rather than changing stored anchors',()=>{
  const store=makeBoard(seed,null),edge=store.getAllEdges()[0]
  const n=store.getNode(edge.source.nodeId),geom=store.getEdgeGeometry(edge.id)
  const c=fluidFor(store)
  c.states.set(n.id,{point:{...edge.source.localOffset},pressure:-8,waves:[]})
  const next=visualEdgeGeometry(store,edge,geom)
  const p=visualWorldPort(store,n,edge.source.localOffset)
  assert.deepEqual(next.source,p)
  assert.notDeepEqual(next.source,geom.source)
  assert.equal(boardPatch(seed,null,store),null)
})
