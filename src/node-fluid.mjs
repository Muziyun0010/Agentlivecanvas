import { localPort, portsOf } from './editor-model.mjs'
import { noteLayout } from './theme.mjs'
import { spring, momentumBoundary } from './wenyan-liquid.mjs'
import { createNodeContour, nodeOutline, surfaceAnchor } from './liquid-contour.mjs'
import { inlineEdgeLabel, arcMetric, nodeBubbleLayers } from './prism.mjs'
import { sampleDotField, paintFieldDot } from './silverwolf/chat-effects.js'
import { advanceBubbleSurface, bubbleSurfaceMatrix, bubbleSurfacePoint, releaseBubbleContact, sinkDepth, startBubbleContact } from './silverwolf/bubble-surface.js'
export { nodeOutline, surfaceAnchor, createNodeContour }

const controllers=new WeakMap()
const restingContours=new WeakMap()
const clamp=(v,a,b)=>Math.min(b,Math.max(a,v))
const len=Math.hypot
const center=n=>({x:n.x+n.w/2,y:n.y+n.h/2})
const smooth=(value,start,end)=>{const t=clamp((value-start)/Math.max(end-start,1),0,1);return t*t*(3-2*t)}
const localVector=(node,x,y)=>{const c=Math.cos(node.angle??0),s=Math.sin(node.angle??0);return {x:x*c+y*s,y:-x*s+y*c}}
function localToWorld(n,p){
  const c=center(n),x=p.x-n.w/2,y=p.y-n.h/2,co=Math.cos(n.angle??0),si=Math.sin(n.angle??0)
  return {x:c.x+x*co-y*si,y:c.y+x*si+y*co}
}
function worldToLocal(n,p){
  const c=center(n),x=p.x-c.x,y=p.y-c.y,co=Math.cos(n.angle??0),si=Math.sin(n.angle??0)
  return {x:n.w/2+x*co+y*si,y:n.h/2-x*si+y*co}
}
function newState(n){
  const p=center(n)
  return {node:n,point:null,pressure:0,held:false,waves:[],lagX:0,lagY:0,shearX:0,shearY:0,
    buoy:{z:0,hrx:0,hry:0,wrx:0,wry:0,vz:0,vrx:0,vry:0,rippleR:0,rippleA:0},foilLevel:0,
    sx:p.x,sy:p.y,vx:0,vy:0,bvx:0,bvy:0,svx:0,svy:0,moving:false,travel:0,
    ax:0,ay:0,curveX:0,curveY:0,cvx:0,cvy:0,cax:0,cay:0,forcePoint:null}
}
export function fluidFor(store){
  if(!store)return null
  let c=controllers.get(store)
  if(!c){c={states:new Map(),portMotions:new Map(),renderers:new Set(),presented:new Set(),hover:null,edgeHover:null,press:null,screen:null,viewport:null,
    last:0,dirty:true,reduced:false,field:{x:0,y:0,tx:0,ty:0,amount:0,inside:false,ripples:[],warp:null,pageX:0,pageY:0,time:0}};controllers.set(store,c)}
  return c
}
function request(c){c.dirty=true;for(const fn of c.renderers)fn()}
function wake(c,n){let s=c.states.get(n.id);if(!s){s=newState(n);c.states.set(n.id,s)}return s}
function impulse(s,point,strength){
  if(!point||strength<=.02)return
  s.waves.push({point:{...point},strength,age:0})
  if(s.waves.length>4)s.waves.shift()
}
// Directional deceleration impulse, adapted from Wenyan drag_liquid.rs.
function decelerate(s,n,dx,dy,immediate){
  const speed=len(dx,dy),rise=smooth(s.travel,immediate?24:42,immediate?150:190)
  const floor=immediate?26:38
  if(speed<=floor||rise<.005)return
  const effective=(speed-floor)*rise*rise
  const soft=smooth(effective,0,immediate?180:260)
  const limit=Math.min(24,Math.min(n.w,n.h)*.17)
  const strength=limit*(immediate?1.16:.58)*soft*(1-Math.exp(-effective/(immediate?620:900)*2.4))*(immediate?3.36:1.216)
  const local=localVector(n,dx/speed,dy/speed)
  s.ax+=local.x*strength;s.ay+=local.y*strength
  // The boundary wave is launched where the fluid meets the leading rim.
  // Releasing after a stationary hold produces no fictional drag impulse.
  if(immediate||strength>limit*.12&&(s.lastDecelWave??-1)<s.time-.10){
    impulse(s,momentumBoundary(n.w,n.h,local.x,local.y),Math.min(2.2,strength*.08))
    s.lastDecelWave=s.time
  }
}
function reset(c){
  c.states.clear();c.portMotions.clear();c.press=null;c.hover=null;c.edgeHover=null;c.screen=null;c.last=0
  if(c.viewport)delete c.viewport.dataset.edgeHover
  c.field.amount=0;c.field.inside=false;c.field.ripples.length=0;c.field.warp=null;c.field.pageX=c.field.pageY=0;request(c)
}
export function bindFluidRenderer(store,fn){
  const c=fluidFor(store);c.renderers.add(fn)
  return ()=>c.renderers.delete(fn)
}
export function surfaceState(store,node){
  return fluidFor(store)?.states.get(node.id)??null
}
const portLayoutKey=ports=>JSON.stringify(ports.map(({id,side,offset})=>[id,side,offset]))
function beginPortMotion(c,node,previous){
  const target=portsOf(node)
  if(c.reduced||portLayoutKey(previous)===portLayoutKey(target))return
  const displayed=c.portMotions.get(node.id)?.ports??previous
  const entries=target.map(port=>{
    const old=displayed.find(p=>p.id===port.id&&p.side===port.side)
    return {from:old??{...port,offset:.5,recess:0},to:{...port,recess:1}}
  })
  for(const port of displayed)if(!target.some(p=>p.id===port.id&&p.side===port.side)){
    entries.push({from:port,to:{...port,id:'closing:'+port.id,recess:0}})
  }
  const motion={entries,progress:0,velocity:0,ports:[]}
  samplePortMotion(motion)
  c.portMotions.set(node.id,motion)
  request(c)
}
function samplePortMotion(motion){
  const t=motion.progress
  motion.ports=motion.entries.map(({from,to})=>({
    ...to,
    offset:clamp(from.offset+(to.offset-from.offset)*t,.05,.95),
    recess:clamp((from.recess??1)+(to.recess-(from.recess??1))*t,0,1),
  }))
  motion.contour=null
}
function visualPorts(store,node){
  return fluidFor(store)?.portMotions.get(node.id)?.ports??portsOf(node)
}
export function visualLocalPort(store,node,point,oriented=false,portId){
  const ports=visualPorts(store,node)
  if(ports!==portsOf(node)){
    const actual=portId===undefined?portsOf(node).find(port=>{
      const p=localPort(node,port)
      return len(p.x-point.x,p.y-point.y)<.0001
    }):portsOf(node).find(port=>port.id===portId)
    const animated=actual&&ports.find(port=>port.id===actual.id&&port.side===actual.side)
    if(animated)point=localPort(node,animated)
  }
  return surfaceAnchor(node,point,surfaceState(store,node),oriented,ports)
}
export function visualWorldPort(store,node,point,oriented=false,portId){
  const anchor=visualLocalPort(store,node,point,oriented,portId), position=localToWorld(node,anchor)
  return oriented?{...position,angle:anchor.angle+(node.angle??0)}:position
}
// Hit targets use the committed, undeformed surface. Only the skin and
// painted wire follow buoyancy, recoil and animated socket recesses.
export function restingWorldPort(node,point){
  return localToWorld(node,surfaceAnchor(node,point,null))
}

export function prismEdgeState(store,edge){
  const c=fluidFor(store),selection=store.getSelection()
  const interaction=store.getInteractionState()
  return {state:edge.id==='draft'?'draft':selection.includes(edge.id)?'selected':
    c.edgeHover===edge.id?'hover':selection.includes(edge.source?.nodeId)||selection.includes(edge.target?.nodeId)||
    c.hover===edge.source?.nodeId||c.hover===edge.target?.nodeId?'related':'idle',
    editing:interaction.mode==='editing'&&interaction.editingTarget?.kind==='edge'&&interaction.editingTarget.id===edge.id}
}

// All paints sample one frame's state. No project data or undo record changes.
export function advanceFluid(store,drafts=new Map(),now=performance.now()){
  const c=fluidFor(store),wasDirty=c.dirty;c.dirty=false
  if(c.reduced)return {changed:wasDirty,running:false}
  const dt=clamp(c.last?(now-c.last)/1000:.016,.001,.032);c.last=now
  const cam=store.getCamera()
  const pointer=c.screen?{x:cam.x+c.screen.x/cam.z,y:cam.y+c.screen.y/cam.z}:null
  for(const [id,n] of drafts)if(n.type==='research-note')wake(c,store.getNode(id)??n)
  let changed=wasDirty,running=false
  // Use the existing Wenyan spring for the presentation only. The committed
  // port layout stays atomic; all contours and anchors read this frame.
  for(const [id,motion] of c.portMotions){
    if(!store.getNode(id)){c.portMotions.delete(id);changed=true;continue}
    ;[motion.progress,motion.velocity]=spring(dt,24,.78,1,motion.progress,motion.velocity)
    changed=true
    if(Math.abs(motion.progress-1)<.002&&Math.abs(motion.velocity)<.05){
      c.portMotions.delete(id)
    }else{
      samplePortMotion(motion)
      running=true
    }
  }
  for(const [id,s] of c.states){
    const n=drafts.get(id)??store.getNode(id)
    if(!n){c.states.delete(id);changed=true;continue}
    const held=c.press?.nodeId===id,hovered=c.hover===id,moving=drafts.has(id)
    s.time=now/1000
    if((held||hovered)&&pointer){
      const p=worldToLocal(n,pointer)
      p.x=clamp(p.x,0,n.w);p.y=clamp(p.y,0,n.h)
      if(!s.moving&&!moving)s.point=p
      else if(!s.point)s.point=p
    }
    if(held&&!s.held){s.travel=0;s.forcePoint=s.point;impulse(s,s.point,.65)}
    if(s.held&&!held&&s.travel<12&&!s.moving)impulse(s,s.point,Math.min(1.1,Math.abs(s.pressure)*.16))
    const surfacePoint = s.point && bubbleSurfacePoint(s.point.x/n.w,s.point.y/n.h)
    if (held && !moving && surfacePoint) s.contact = surfacePoint
    if (hovered && surfacePoint && !moving) s.foilPoint = surfacePoint
    const foilTarget = hovered && !moving ? 1 : 0
    s.foilLevel += (foilTarget - s.foilLevel) * (1 - Math.exp(-dt * (foilTarget ? 20 : 11)))
    if (moving && !s.moving) {
      s.buoy.rippleA = 0
      s.buoy.unloading = true
    }
    const pose = advanceBubbleSurface(s.buoy, held && !moving && s.contact ? { ...s.contact, start: c.press.start } : null,
      hovered && !moving ? surfacePoint : null, dt, now)
    s.pose = pose
    s.pressure = -pose.z
    s.held=held
    const p=center(n),prev=center(s.node)
    if(moving||s.moving||len(s.lagX,s.lagY)>.025||len(s.vx,s.vy)>.1||len(s.shearX,s.shearY)>.025||len(s.svx,s.svy)>.1||len(s.ax,s.ay,s.curveX,s.curveY,s.cax,s.cay,s.cvx,s.cvy)>.05){
      if(moving){
        if(!s.moving){s.travel=0;s.forcePoint=s.point??{x:n.w*.5,y:n.h*.5}}
        const dx=p.x-prev.x,dy=p.y-prev.y
        s.travel+=len(dx,dy)
        const rawX=dx/dt,rawY=dy/dt,ox=s.bvx,oy=s.bvy
        const before=len(ox,oy),measured=len(rawX,rawY)
        const follow=Math.min(1,dt*(measured>before?34:24))
        s.bvx+=(rawX-ox)*follow;s.bvy+=(rawY-oy)*follow
        const after=len(s.bvx,s.bvy),drop=Math.max(0,before-after)
        if(before>24&&drop>0)decelerate(s,n,ox/before*drop,oy/before*drop,false)
        if(before>35&&after>35){
          const cross=(ox*s.bvy-oy*s.bvx)/(before*after)
          const curve=localVector(n,-s.bvy/after*cross,s.bvx/after*cross)
          const gain=Math.min(10,Math.min(before,after)*.018)
          s.cax+=curve.x*gain;s.cay+=curve.y*gain
        }
      }else if(s.moving){
        const dx=p.x-prev.x,dy=p.y-prev.y
        s.travel+=len(dx,dy)
        if(len(dx,dy)>.1){s.bvx=dx/dt;s.bvy=dy/dt}
        decelerate(s,n,s.bvx,s.bvy,true)
        s.bvx=s.bvy=0
      }
      ;[s.sx,s.vx]=spring(dt,18.5,.78,p.x,s.sx,s.vx)
      ;[s.sy,s.vy]=spring(dt,18.5,.78,p.y,s.sy,s.vy)
      const dx=s.sx-p.x,dy=s.sy-p.y,limit=Math.min(24,Math.min(n.w,n.h)*.17)
      const f=Math.min(1,limit/Math.max(.001,len(dx,dy))),co=Math.cos(n.angle??0),si=Math.sin(n.angle??0)
      s.sx=p.x+dx*f;s.sy=p.y+dy*f
      s.lagX=(dx*co+dy*si)*f;s.lagY=(-dx*si+dy*co)*f
      const accelLimit=limit*.78,curveLimit=limit*.46
      const af=Math.min(1,accelLimit/Math.max(.001,len(s.ax,s.ay))),cf=Math.min(1,curveLimit/Math.max(.001,len(s.cax,s.cay)))
      s.ax*=af;s.ay*=af;s.cax*=cf;s.cay*=cf
      ;[s.shearX,s.svx]=spring(dt,moving?34:26,moving?1.06:1.12,s.ax,s.shearX,s.svx)
      ;[s.shearY,s.svy]=spring(dt,moving?34:26,moving?1.06:1.12,s.ay,s.shearY,s.svy)
      ;[s.curveX,s.cvx]=spring(dt,moving?30:24,moving?1.08:1.14,s.cax,s.curveX,s.cvx)
      ;[s.curveY,s.cvy]=spring(dt,moving?30:24,moving?1.08:1.14,s.cay,s.curveY,s.cvy)
      const decay=Math.exp(-dt*(moving?8:5.4))
      s.ax*=decay;s.ay*=decay;s.cax*=decay;s.cay*=decay
    }else{s.sx=p.x;s.sy=p.y;s.vx=s.vy=s.bvx=s.bvy=s.lagX=s.lagY=s.shearX=s.shearY=0}
    s.node=n;s.moving=moving
    for(const wave of s.waves)wave.age+=dt
    s.waves=s.waves.filter(w=>w.age<Math.min(2.4,(n.w+n.h)/720*1.35))
    s.contour=null
    const active=held||moving||s.waves.length>0||pose.moving||Math.abs(s.foilLevel-foilTarget)>.012||
      len(s.lagX,s.lagY)>.025||len(s.vx,s.vy)>.1||len(s.shearX,s.shearY)>.025||len(s.svx,s.svy)>.1||len(s.ax,s.ay,s.curveX,s.curveY,s.cax,s.cay,s.cvx,s.cvy)>.05
    changed=true
    if(active)running=true
    else if(!hovered){c.states.delete(id)}
  }
  const f=c.field
  f.time=now
  const follow=1-Math.exp(-dt*12)
  f.x+=(f.tx-f.x)*follow;f.y+=(f.ty-f.y)*follow
  const aim=f.inside?1:0
  f.amount+=(aim-f.amount)*(1-Math.exp(-dt*9))
  const width=c.viewport?.clientWidth??1,height=c.viewport?.clientHeight??1
  const aimX=f.inside?clamp((f.tx/width-.5)*2,-1,1):0,aimY=f.inside?clamp((f.ty/height-.5)*2,-1,1):0
  const pageDamp=1-Math.exp(-dt*7)
  f.pageX+=(aimX-f.pageX)*pageDamp;f.pageY+=(aimY-f.pageY)*pageDamp
  for(const wave of f.ripples)wave.age+=dt
  f.ripples=f.ripples.filter(w=>w.age<(w.life??1.38))
  if (f.warp) {
    f.warp.age += dt
    if (f.warp.age >= f.warp.duration) f.warp = null
  }
  if(Math.abs(f.amount-aim)>.005||len(f.tx-f.x,f.ty-f.y)>.2||Math.abs(aimX-f.pageX)+Math.abs(aimY-f.pageY)>.005||f.ripples.length||f.warp){changed=true;running=true}
  else if(f.amount!==aim){f.amount=aim;changed=true}
  if(!running)c.last=0
  return {changed,running}
}

function restingContour(node){
  let contour=restingContours.get(node)
  if(!contour){
    contour=createNodeContour(node.w,node.h,portsOf(node))
    restingContours.set(node,contour)
  }
  return contour
}
export function visualContour(store,node){
  const s=surfaceState(store,node), ports=visualPorts(store,node)
  const motion=fluidFor(store)?.portMotions.get(node.id)
  if(!s){
    if(motion){
      if(!motion.contour||motion.w!==node.w||motion.h!==node.h){
        motion.contour=createNodeContour(node.w,node.h,ports)
        motion.w=node.w;motion.h=node.h
      }
      return motion.contour
    }
    return restingContour(node)
  }
  if(!s.contour||s.contourW!==node.w||s.contourH!==node.h||s.contourPorts!==ports){
    s.contour=createNodeContour(node.w,node.h,ports,s)
    s.contourW=node.w;s.contourH=node.h;s.contourPorts=ports
  }
  return s.contour
}
// The route is still calculated from the logical anchors. Only the painted
// samples are bent by the endpoint displacements; exact socket joins survive.
function surfaceEdgeGeometry(edge,geom,getNode,anchor){
  if(!edge||!geom)return geom
  const delta=(end,point,portId)=>{
    if(!end?.nodeId||!end.localOffset)return {x:0,y:0}
    const n=getNode(end.nodeId)
    if(!n||n.type!=='research-note')return {x:0,y:0}
    const p=anchor(n,end.localOffset,portId)
    return {x:p.x-point.x,y:p.y-point.y}
  }
  const a=delta(edge.source,geom.source,edge.data?.fromPort),b=delta(edge.target,geom.target,edge.data?.toPort)
  if(len(a.x,a.y,b.x,b.y)<.001)return geom
  const samples=geom.samples.map((p,i)=>{
    const t=i/Math.max(1,geom.samples.length-1),u=1-t
    const wa=u*u*(1+2*t),wb=t*t*(3-2*t)
    return {x:p.x+a.x*wa+b.x*wb,y:p.y+a.y*wa+b.y*wb}
  })
  return {...geom,source:samples[0],target:samples.at(-1),samples,workbenchSurface:true}
}
export function visualEdgeGeometry(store,edge,geom,getNode=id=>store.getNode(id)){
  return surfaceEdgeGeometry(edge,geom,getNode,(node,point,portId)=>visualWorldPort(store,node,point,false,portId))
}
export function restingEdgeGeometry(store,edge,geom){
  return surfaceEdgeGeometry(edge,geom,id=>store.getNode(id),restingWorldPort)
}
export function surfaceContains(store,node,local){
  const contour=restingContour(node)
  if(!contour)return null
  let inside=false
  const ps=contour.points
  for(let i=0,j=ps.length-1;i<ps.length;j=i++){
    const a=ps[i],b=ps[j]
    if((a.y>local.y)!==(b.y>local.y)&&local.x<(b.x-a.x)*(local.y-a.y)/(b.y-a.y)+a.x)inside=!inside
  }
  return inside
}

export function presentFluid(store){
  const c=fluidFor(store),v=c.viewport
  if(!v)return
  const next=new Set()
  for(const id of new Set([...c.presented,...c.states.keys(),...c.portMotions.keys()])){
    const el=v.querySelector('[data-note-id="'+CSS.escape(id)+'"]'),n=store.getNode(id)
    if(!el||!n)continue
    const s=c.states.get(id)
    // Canvas owns the moving draft; never apply draft geometry to old DOM.
    const contour=!s?.moving&&(s||c.portMotions.has(id))?visualContour(store,n):null
    const d=contour?.path??nodeOutline(n.w,n.h,noteLayout.radius,null,0,portsOf(n))
    for(const path of el.querySelectorAll('[data-node-contour]'))path.setAttribute('d',d)
    const matrix = contour && bubbleSurfaceMatrix(n.w, n.h, s?.pose)
    if (matrix) el.style.setProperty('--note-surface-transform', `matrix3d(${matrix.join(',')})`)
    else el.style.removeProperty('--note-surface-transform')
    const { foil, ripple, shade } = nodeBubbleLayers(n.w, n.h, contour ? s : null)
    const foilField = el.querySelector('.node-foil-field')
    for (const name of ['x1', 'y1', 'x2', 'y2']) foilField?.setAttribute(name, foil[name])
    const pressField = el.querySelector('.node-press-field')
    pressField?.setAttribute('cx', ripple.x)
    pressField?.setAttribute('cy', ripple.y)
    pressField?.setAttribute('r', ripple.radius)
    el.style.setProperty('--node-foil-opacity', foil.opacity)
    el.style.setProperty('--node-press-opacity', ripple.opacity)
    el.style.setProperty('--node-sink-opacity', shade)
    for(const port of portsOf(n)){
      const handle=el.querySelector('[data-port-id="'+CSS.escape(port.id)+'"]')
      if(!handle)continue
      const p=surfaceAnchor(n,localPort(n,port),null)
      handle.style.left=p.x+'px';handle.style.top=p.y+'px'
    }
    if(contour)next.add(id)
  }
  for(const handle of v.querySelectorAll('.lod-port[data-port-id]')){
    const n=store.getNode(handle.dataset.portNode)
    const port=n&&portsOf(n).find(p=>p.id===handle.dataset.portId)
    if(!port)continue
    const p=restingWorldPort(n,localPort(n,port))
    handle.style.setProperty('--world-x',p.x+'px')
    handle.style.setProperty('--world-y',p.y+'px')
  }
  c.presented=next
}

export function pulseWorkspaceField(store, worldPoint, options = {}) {
  const c = fluidFor(store)
  if (!c || c.reduced || !worldPoint) return
  const cam = store.getCamera()
  const hw = options.hw ?? 12 / Math.max(.15, cam.z)
  const hh = options.hh ?? 12 / Math.max(.15, cam.z)
  const cr = options.cr ?? Math.min(hw, hh, 16 / Math.max(.15, cam.z))
  c.field.ripples.push({
    x: worldPoint.x,
    y: worldPoint.y,
    hw,
    hh,
    cr,
    age: 0,
    strength: options.strength ?? .95,
    life: options.life ?? 1.15,
    hue: options.hue ?? 'sw',
  })
  if (c.field.ripples.length > 5) c.field.ripples.shift()
  request(c)
}

export function warpSpaceField(store, { cx, cy, direction = 'enter', duration = 420 } = {}) {
  const c = fluidFor(store)
  if (!c || c.reduced) return
  c.field.warp = {
    cx: Number.isFinite(cx) ? cx : (c.viewport?.clientWidth ?? 800) * 0.5,
    cy: Number.isFinite(cy) ? cy : (c.viewport?.clientHeight ?? 600) * 0.5,
    direction,
    age: 0,
    duration: Math.max(0.12, duration / 1000),
  }
  request(c)
}

// Project the shared discussion field into the canvas coordinates.
export function paintWorkspaceField(ctx,store,view,zoom,region=view){
  const c=fluidFor(store),f=c.field,cam=store.getCamera()
  let gap=24
  while(gap*zoom<18)gap*=2
  while(gap*zoom>48)gap/=2
  const width=view.w*zoom,height=view.h*zoom
  const vpX=width*.5+f.pageX*width*.024,vpY=height*.46+f.pageY*height*.024
  const now=f.time||performance.now()
  const ripples=f.ripples.map(w=>{
    const hw=Math.max(4,(w.hw??4/zoom)*zoom),hh=Math.max(4,(w.hh??4/zoom)*zoom)
    return {x:(w.x-cam.x)*zoom,y:(w.y-cam.y)*zoom,hw,hh,
      cr:Math.min(hw,hh,(w.cr??4/zoom)*zoom),strength:w.strength,life:w.life??1.38,birth:now-w.age*1000,hue:w.hue??'sw'}
  })
  const wState = f.warp
  let warpVel = 0, warpDir = 1
  if (wState) {
    const p = clamp(wState.age / wState.duration, 0, 1)
    if (wState.direction === 'depart-enter') { warpVel = Math.pow(p, 1.25) * 0.85; warpDir = 1 }
    else if (wState.direction === 'enter') { warpVel = Math.pow(1 - p, 1.85) * 0.85; warpDir = 1 }
    else if (wState.direction === 'depart-exit') { warpVel = Math.pow(p, 1.25) * 0.85; warpDir = -1 }
    else if (wState.direction === 'exit') { warpVel = Math.pow(1 - p, 1.85) * 0.85; warpDir = -1 }
  }
  const warpMaxR = Math.max(1, Math.hypot(width, height) * 0.55)
  const minX=Math.floor((region.x-24/zoom)/gap)*gap,minY=Math.floor((region.y-24/zoom)/gap)*gap
  ctx.save()
  ctx.translate(cam.x,cam.y);ctx.scale(1/zoom,1/zoom)
  for(let y=minY;y<=region.y+region.h+gap;y+=gap)for(let x=minX;x<=region.x+region.w+gap;x+=gap){
    const gx=(x-cam.x)*zoom,gy=(y-cam.y)*zoom
    if (warpVel > 0.015) {
      const dx = gx - wState.cx, dy = gy - wState.cy
      const dist = Math.hypot(dx, dy)
      const rNorm = dist / warpMaxR
      const streak = warpVel * Math.pow(rNorm, 1.1) * 145
      if (streak > 2.2 && dist > 6) {
        const ux = dx / dist, uy = dy / dist
        const hx = gx + ux * streak * 0.55 * warpDir
        const hy = gy + uy * streak * 0.55 * warpDir
        const tx = hx - ux * streak * warpDir
        const ty = hy - uy * streak * warpDir
        const alpha = Math.min(0.72, 0.22 + warpVel * 0.44 * Math.min(1, rNorm * 1.5))
        if (ctx.createLinearGradient) {
          const grad = ctx.createLinearGradient(tx, ty, hx, hy)
          grad.addColorStop(0, 'rgba(130, 212, 232, 0)')
          grad.addColorStop(0.65, `rgba(130, 212, 232, ${(alpha * 0.65).toFixed(3)})`)
          grad.addColorStop(1, `rgba(222, 244, 255, ${alpha.toFixed(3)})`)
          ctx.strokeStyle = grad
        } else {
          ctx.strokeStyle = `rgba(180, 228, 248, ${alpha.toFixed(3)})`
        }
        ctx.lineWidth = 1.05 + warpVel * 1.15 * Math.min(1, rNorm * 1.4)
        ctx.beginPath()
        ctx.moveTo(tx, ty)
        ctx.lineTo(hx, hy)
        ctx.stroke()
        continue
      }
    }
    const sample=sampleDotField(gx,gy,now,f.x,f.y,f.amount,ripples)
    const rx=(gx/Math.max(1,width)-.5)*2,ry=(gy/Math.max(1,height)-.45)*2
    const radialFade=Math.max(.46,1-(rx*rx*.28+ry*ry*.24))
    paintFieldDot(ctx,gx,gy,vpX,vpY,sample,radialFade,true)
  }
  ctx.restore()
}
export function attachNodeFluid(viewport,store,motion=true){
  const c=fluidFor(store),abort=new AbortController(),{signal}=abort
  c.viewport=viewport
  const reduced=matchMedia('(prefers-reduced-motion: reduce)')
  const syncMotion=()=>{c.reduced=!motion||reduced.matches;reset(c)}
  c.reduced=!motion||reduced.matches
  function point(e){
    const b=viewport.getBoundingClientRect(),node=e.target?.closest?.('.research-note')
    const canvas=Boolean(e.target?.closest?.('[data-canvas-host]'))
    return {x:e.clientX-b.left,y:e.clientY-b.top,inside:e.clientX>=b.left&&e.clientX<=b.right&&e.clientY>=b.top&&e.clientY<=b.bottom,
      canvas, scene:canvas||Boolean(node&&viewport.contains(node)), hoverable:e.pointerType!=='touch'}
  }
  function nodeAt(p){
    if(!p.inside||!p.scene)return null
    const cam=store.getCamera()
    const world={x:cam.x+p.x/cam.z,y:cam.y+p.y/cam.z}
    const candidates=store.querySpatial({rect:{x:world.x-24,y:world.y-24,w:48,h:48}}).nodes
    let best
    for(const id of candidates){
      const n=store.getNode(id)
      if(!n||n.hidden||n.type!=='research-note')continue
      const q=worldToLocal(n,world),hit=surfaceContains(store,n,q)
      if(!(hit??(q.x>=0&&q.y>=0&&q.x<=n.w&&q.y<=n.h)))continue
      if(!best||n.z>best.z||n.z===best.z&&n.id>best.id)best=n
    }
    return best?.id??null
  }
  function edgeAt(p){
    const cam=store.getCamera(),world={x:cam.x+p.x/cam.z,y:cam.y+p.y/cam.z},slop=7/cam.z
    const spanX=Math.max(slop,120/cam.z)+24,spanY=Math.max(slop,16/cam.z)+24
    const candidates=store.querySpatial({rect:{x:world.x-spanX,y:world.y-spanY,w:2*spanX,h:2*spanY}}).edges
    let nearest=null,distance=slop
    for(const id of candidates){
      const edge=store.getEdge(id),geom=restingEdgeGeometry(store,edge,store.getEdgeGeometry(id))
      if(!geom||edge.hidden)continue
      const samples=geom.samples
      const b=inlineEdgeLabel(edge,arcMetric(samples),cam.z)?.box
      if(b&&world.x>=b.x&&world.x<=b.x+b.w&&world.y>=b.y&&world.y<=b.y+b.h)return id
      for(let i=1;i<samples.length;i++){
        const a=samples[i-1],b=samples[i],dx=b.x-a.x,dy=b.y-a.y
        const t=clamp(((world.x-a.x)*dx+(world.y-a.y)*dy)/Math.max(dx*dx+dy*dy,.00001),0,1)
        const d=len(world.x-a.x-dx*t,world.y-a.y-dy*t)
        if(d<distance){nearest=id;distance=d}
      }
    }
    return nearest
  }
  function sample(e){
    if(c.reduced||e.isPrimary===false||e.pointerType==='touch'&&!c.press)return
    if(store.getInteractionState().mode==='erasing-ink'){
      clearHover()
      return
    }
    const p=point(e)
    if(!p.inside&&!c.press){
      clearHover()
      return
    }
    c.screen=p
    const f=c.field
    if(p.inside&&!f.inside){f.x=p.x;f.y=p.y}
    f.tx=p.x;f.ty=p.y;f.inside=p.inside
    if(p.hoverable)refreshHover(p)
    request(c)
  }
  function clearHover(){
    if(!c.hover&&!c.edgeHover&&!c.field.inside)return
    c.hover=null;c.edgeHover=null;c.field.inside=false;delete viewport.dataset.edgeHover;request(c)
  }
  function refreshHover(p){
    const id=nodeAt(p)
    c.hover=id
    c.edgeHover=!id&&p.inside&&p.canvas&&store.getInteractionState().mode==='idle'?edgeAt(p):null
    if(c.edgeHover)viewport.dataset.edgeHover='true';else delete viewport.dataset.edgeHover
    const n=id&&store.getNode(id)
    if(n)wake(c,n)
  }
  viewport.addEventListener('pointerdown',e=>{
    if(c.reduced||e.button!==0||e.target?.closest?.('button,input,select,textarea,summary,[data-port],.canvas-context-menu,.board-bottom,.board-overview'))return
    if(viewport.dataset.hand==='true'||viewport.dataset.drawing)return
    const p=point(e),cam=store.getCamera(),id=nodeAt(p)
    c.screen=p;c.field.x=c.field.tx=p.x;c.field.y=c.field.ty=p.y;c.field.inside=true
    const n=id&&store.getNode(id)
    if(n){
      const s = wake(c,n)
      const local = worldToLocal(n, { x:cam.x+p.x/cam.z, y:cam.y+p.y/cam.z })
      s.point = {x:clamp(local.x,0,n.w),y:clamp(local.y,0,n.h)}
      s.contact = bubbleSurfacePoint(s.point.x/n.w,s.point.y/n.h)
      startBubbleContact(s.buoy,s.contact)
      c.press={nodeId:id,pointerId:e.pointerId,start:performance.now()}
    }else{
      c.field.ripples.push({x:cam.x+p.x/cam.z,y:cam.y+p.y/cam.z,hw:4/cam.z,hh:4/cam.z,cr:4/cam.z,age:0,strength:.65,life:1.2})
      if(c.field.ripples.length>4)c.field.ripples.shift()
    }
    request(c)
  },{capture:true,passive:true,signal})
  window.addEventListener('pointermove',sample,{passive:true,signal})
  viewport.addEventListener('pointerleave',clearHover,{signal})
  const release=e=>{
    if(c.press?.pointerId!==e.pointerId)return
    const n=store.getNode(c.press.nodeId),s=c.states.get(c.press.nodeId)
    if(s?.contact&&!s.moving)releaseBubbleContact(s.buoy,s.contact,e.type!=='pointercancel')
    if(n&&e.type!=='pointercancel'){
      const p=center(n),cam=store.getCamera()
      const strength=.26+clamp(Math.abs(s?.pressure??0)/sinkDepth,0,1)*1.12
      const hw=Math.max(22/cam.z,n.w*.5),hh=Math.max(16/cam.z,n.h*.5)
      const cr=Math.min(16/cam.z,Math.max(10/cam.z,Math.min(hw,hh)*.85))
      c.field.ripples.push({x:p.x,y:p.y,hw,hh,cr,age:0,strength,life:.9+.5*Math.min(1.35,strength),hue:'user'})
      if(c.field.ripples.length>4)c.field.ripples.shift()
    }
    c.press=null;request(c)
  }
  window.addEventListener('pointerup',release,{passive:true,signal})
  window.addEventListener('pointercancel',release,{passive:true,signal})
  window.addEventListener('blur',()=>reset(c),{signal})
  document.addEventListener('visibilitychange',()=>{if(document.hidden)reset(c)},{signal})
  reduced.addEventListener('change',syncMotion,{signal})
  const unsubscribeCamera=store.subscribe('camera',()=>{
    if(c.reduced||!c.field.inside||!c.screen?.scene||!c.screen.hoverable)return
    refreshHover(c.screen)
    request(c)
  })
  const unsubscribePorts=store.subscribe('change',batch=>{
    for(const op of batch.ops){
      if(op.type!=='node.update'||!Object.hasOwn(op.patch,'data')||!Object.hasOwn(op.prev??{},'data'))continue
      const node=store.getNode(op.id)
      if(node?.type==='research-note')beginPortMotion(c,node,portsOf({data:op.prev.data}))
    }
  })
  request(c)
  return ()=>{unsubscribeCamera();unsubscribePorts();reset(c);c.viewport=null;c.presented.clear();abort.abort()}
}
