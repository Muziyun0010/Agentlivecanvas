import { noteLayout } from './theme.mjs'
import { localPort, portsOf } from './editor-model.mjs'
import { waveHeight } from './wenyan-liquid.mjs'
import { projectBubbleSurface } from './silverwolf/bubble-surface.js'
const clamp=(v,a,b)=>Math.min(b,Math.max(a,v))
const wrap=(v,p)=>((v%p)+p)%p
const fmt=v=>Number(v.toFixed(3))
const mix=(a,b,t)=>a+(b-a)*t
const smooth=v=>{const t=clamp(v,0,1);return t*t*(3-2*t)}
const len=Math.hypot
export function cornerRadius(w,h,r=noteLayout.radius){return Math.min(r,w/4,h/4)}

// Continuous rounded-rectangle arclength. Unlike the previous rectangular
// parameter, the speed and tangent agree on both sides of every corner.
function frame(w,h,r){
  const x=w-2*r,y=h-2*r,a=Math.PI*r/2
  return {x,y,a,p:2*(x+y)+4*a,starts:[0,x+a,x+a+y+a,2*x+3*a+y]}
}
function sample(w,h,r,f,coord){
  let s=wrap(coord,f.p)
  const arc=(cx,cy,angle)=>({x:cx+r*Math.cos(angle),y:cy+r*Math.sin(angle)})
  if(s<f.x)return {x:r+s,y:0};s-=f.x
  if(s<f.a)return arc(w-r,r,-Math.PI/2+s/r);s-=f.a
  if(s<f.y)return {x:w,y:r+s};s-=f.y
  if(s<f.a)return arc(w-r,h-r,s/r);s-=f.a
  if(s<f.x)return {x:w-r-s,y:h};s-=f.x
  if(s<f.a)return arc(r,h-r,Math.PI/2+s/r);s-=f.a
  if(s<f.y)return {x:0,y:h-r-s};s-=f.y
  return arc(r,r,Math.PI+s/r)
}
function logicalCoord(w,h,r,f,p){
  // Map a point on the logical rectangle onto the continuous rounded rim.
  // A socket near a corner follows that corner.
  const d=[Math.abs(p.y),Math.abs(w-p.x),Math.abs(h-p.y),Math.abs(p.x)]
  let side=d.indexOf(Math.min(...d)),t=side===0?p.x:side===1?p.y:side===2?w-p.x:h-p.y
  const size=side%2===0?w:h
  t=clamp(t,0,size)
  const start=f.starts[side]
  if(t<r)return wrap(start-f.a*.5*(1-t/r),f.p)
  if(t>size-r)return wrap(start+size-2*r+f.a*.5*(t-size+r)/r,f.p)
  return wrap(start+t-r,f.p)
}

function socketRecesses(w,h,r,f,ports) {
  const scale=Math.min(1,w/64,h/64)
  const span=12*scale, depth=5.6*scale
  return {span, depth, centers:ports.map(port=>({
    coord:logicalCoord(w,h,r,f,localPort({w,h},port)),
    strength:clamp(port.recess ?? 1,0,1),
  }))}
}

function recessedPoint(w,h,r,f,coord,{span,depth,centers}) {
  const point=sample(w,h,r,f,coord)
  let remainder=1
  for(const {coord:center,strength} of centers) {
    const distance=Math.abs(wrap(coord-center+f.p/2,f.p)-f.p/2)/span
    // Nonzero curvature at the bottom, with smooth shoulders (C2).
    if(distance<1) remainder*=1-strength*(1-distance**2)**3
  }
  if(remainder===1)return point
  const step=Math.min(.05,f.p/128)
  const a=sample(w,h,r,f,coord-step),b=sample(w,h,r,f,coord+step)
  const dx=b.x-a.x,dy=b.y-a.y,length=len(dx,dy)
  if(!length)return point
  const d=depth*(1-remainder)/length
  return {x:point.x-dy*d,y:point.y+dx*d}
}
function transverse(t){
  const shoulder=smooth((Math.abs(t)-.08)/.94),t2=shoulder*shoulder
  return mix(.24,1,1/(1+1.08*t2+.22*t2*t2))
}
// Wenyan liquidField.frag dragFieldResponse: use a Cartesian vector field,
// not separate normal offsets. Evaluate against the continuous base point;
// curvature attenuation is broad so it cannot create a kink at a seam.
function dragVector(x,y,fx,fy,vx,vy,scale){
  const m=len(vx,vy)
  if(m<.05)return {x:0,y:0}
  const dx=vx/m,dy=vy/m,axis=Math.max(.0001,Math.abs(dx)+Math.abs(dy))
  const ux=x-fx,uy=y-fy
  const body=(x*dx+y*dy)/axis,across=(-x*dy+y*dx)/axis
  const force=(ux*dx+uy*dy)/axis,forceAcross=(-ux*dy+uy*dx)/axis
  const longitudinal=smooth((body+1)*.5)
  const trail=smooth((force+.20)/1.20)
  const response=mix(.04,1,longitudinal)*mix(transverse(across),transverse(forceAcross),.28)*
    mix(.38,1,smooth(len(ux,uy)*.62))*mix(1-.18*.45,1+.18,trail)/
    (1+.48*Math.pow(Math.abs(x*y),2))
  return {x:vx*response*scale,y:vy*response*scale}
}
function mergeVector(a,b){
  // Superpose signed forces continuously. Selecting the stronger vector
  // introduces a discontinuity when two opposing forces cross in strength.
  return {x:a.x+b.x,y:a.y+b.y}
}
function mergeHeight(a,b){
  return a+b
}
function softLimit(v,max){return v/Math.sqrt(1+(v/Math.max(.001,max))**2)}
function deform(w,h,r,f,coord,state,recesses){
  const p=recessedPoint(w,h,r,f,coord,recesses)
  if(!state)return p
  const {point,forcePoint,pressure=0,lagX=0,lagY=0,shearX=0,shearY=0,curveX=0,curveY=0,waves=[]}=state
  const min=Math.min(w,h),x=p.x*2/w-1,y=p.y*2/h-1
  const force=forcePoint??point
  const fx=force?clamp(force.x*2/w-1,-1,1):0,fy=force?clamp(force.y*2/h-1,-1,1):0
  const lag=dragVector(x,y,fx,fy,lagX,lagY,.62*1.08)
  const accel=dragVector(x,y,fx,fy,shearX,shearY,.62*.34)
  const bend=dragVector(x,y,fx,fy,curveX,curveY,.62*.26)
  const v=mergeVector(mergeVector(lag,accel),bend),vm=len(v.x,v.y)
  const factor=vm>0?softLimit(vm,min*.18)/vm:1
  // A smooth scalar load expands/compresses the same 2D shape.
  // No independent face displacement, corner gate, or hard per-point clamp.
  let load=0
  if(point){
    const ux=(p.x-point.x)/Math.max(w*.55,30),uy=(p.y-point.y)/Math.max(h*.65,30)
    load=pressure*Math.exp(-1.1*(ux*ux+uy*uy))
  }
  let wave=0
  for(const item of waves){
    const source=logicalCoord(w,h,r,f,item.point)
    wave=mergeHeight(wave,waveHeight(w,h,coord,item,{perimeter:f.p,source}))
  }
  const hgt=softLimit(mergeHeight(load,wave),Math.min(9,min*.085))
  // Radial Cartesian offset preserves the tangent through the straight/arc
  // transition, including under inward load. It cannot collapse the corner
  // by subtracting its radius as a normal offset would.
  return {x:p.x+v.x*factor+x*hgt,y:p.y+v.y*factor+y*hgt}
}
function contourSampler(w,h,r,f,ports,state){
  const recesses=socketRecesses(w,h,r,f,ports)
  const project=projectBubbleSurface(w,h,state?.pose)
  const samplePoint=t=>{
    const p=deform(w,h,r,f,t,state,recesses)
    return project ? project(p) : p
  }
  return { recesses, samplePoint }
}

export function surfaceAnchor(node,point,state,oriented=false,ports=portsOf(node)){
  const {w,h}=node,r=Math.max(.0001,cornerRadius(w,h)),f=frame(w,h,r)
  const { samplePoint: get }=contourSampler(w,h,r,f,ports,state)
  const coord=logicalCoord(w,h,r,f,point)
  const position=get(coord)
  if(!oriented)return position
  const step=Math.min(.12,f.p/128)
  const a=get(coord-step),b=get(coord+step)
  return {...position,angle:Math.atan2(b.y-a.y,b.x-a.x)}
}
export function createNodeContour(w,h,ports=[],state=null,radius=noteLayout.radius){
  const r=Math.max(.0001,cornerRadius(w,h,radius)),f=frame(w,h,r)
  const count=Math.max(28,Math.min(196,Math.ceil(f.p/7)))
  const { recesses,samplePoint:get }=contourSampler(w,h,r,f,ports,state)
  const sockets=recesses.centers.flatMap(({coord:center})=>[-1,-.85,-.65,-.4,0,.4,.65,.85,1].map(factor=>center+factor*recesses.span))
  const joins=f.starts.flatMap((start,i)=>[start,start+(i%2?f.y:f.x),start+(i%2?f.y:f.x)+f.a*.25,start+(i%2?f.y:f.x)+f.a*.5,start+(i%2?f.y:f.x)+f.a*.75])
  const ts=[...joins,...sockets,...Array.from({length:count},(_,i)=>i*f.p/count)]
    .map(v=>wrap(v,f.p)).sort((a,b)=>a-b).filter((v,i,a)=>!i||v-a[i-1]>.00001)
  const points=ts.map(get)
  const tangents=ts.map(t=>{
    const e=.08,a=get(t-e),b=get(t+e)
    return {x:(b.x-a.x)/(2*e),y:(b.y-a.y)/(2*e)}
  })
  let path='M '+fmt(points[0].x)+' '+fmt(points[0].y)
  for(let i=0;i<points.length;i++){
    const j=(i+1)%points.length,u=points[i],v=points[j],du=tangents[i],dv=tangents[j]
    const d=wrap(ts[j]-ts[i],f.p)/3
    path+=' C '+[u.x+du.x*d,u.y+du.y*d,v.x-dv.x*d,v.y-dv.y*d,v.x,v.y].map(fmt).join(' ')
  }
  return {path:path+' Z',points,coords:ts,tangents,perimeter:f.p}
}
export function nodeOutline(w,h,radius=noteLayout.radius,point=null,amplitude=0,ports=[],wave=null,lag=null){
  if(!point&&!wave&&!lag&&!ports.length){
    const r=cornerRadius(w,h,radius),k=.5522847498
    return `M ${r} 0 H ${w-r} C ${w-r+k*r} 0 ${w} ${r-k*r} ${w} ${r} V ${h-r} C ${w} ${h-r+k*r} ${w-r+k*r} ${h} ${w-r} ${h} H ${r} C ${r-k*r} ${h} 0 ${h-r+k*r} 0 ${h-r} V ${r} C 0 ${r-k*r} ${r-k*r} 0 ${r} 0 Z`
  }
  const state=point||wave||lag?{point,pressure:amplitude,waves:wave?[wave]:[],lagX:lag?.x??0,lagY:lag?.y??0}:null
  return createNodeContour(w,h,ports,state,radius).path
}
