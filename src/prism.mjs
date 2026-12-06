// Obsidian Prism: shared optical grammar for nodes, ports and connections.
import { notePalette } from './editor-model.mjs'
import { sinkDepth } from './silverwolf/bubble-surface.js'

const clamp=(v,a=0,b=1)=>Math.max(a,Math.min(b,v))
const rgb=c=>/^#[0-9a-f]{6}$/i.test(c??'')?[1,3,5].map(i=>parseInt(c.slice(i,i+2),16)):[122,177,225]
export function mixColor(a,b,t){
  const aa=rgb(a),bb=rgb(b)
  return '#'+aa.map((v,i)=>Math.round(v+(bb[i]-v)*clamp(t)).toString(16).padStart(2,'0')).join('')
}
export function rgba(c,a){return 'rgba('+rgb(c).join(',')+','+clamp(a)+')'}
export const prism={
  cyan:'#6ce8ff',blue:'#7dd3fc',violet:'#a78bfa',ice:'#f5faff',
  moon:'#b8deec',core:'#d9f4ff',white:'#ffffff',
}
const gradient=(ctx,x1,y1,x2,y2,stops)=>{
  if(!ctx.createLinearGradient)return stops[0][1]
  const g=ctx.createLinearGradient(x1,y1,x2,y2)
  for(const [p,c] of stops)g.addColorStop(p,c)
  return g
}

// Custom colour controls the body tint, never the state semantics.
export function nodePrism(colors){
  const dark=colors.dark!==false
  return {
    body:dark?[
      [0,mixColor('#212634',colors.bg,.60)],
      [.52,mixColor('#141821',colors.bg,.63)],
      [1,mixColor('#0e1119',colors.bg,.48)],
    ]:[[0,mixColor(colors.bg,'#ffffff',.14)],[.52,colors.bg],[1,mixColor(colors.bg,'#9299b2',.16)]],
    rim:dark?[[0,rgba('#daebff',.28)],[.42,rgba(colors.accent,.28)],[1,rgba('#a1b3d1',.09)]]
      :[[0,rgba('#ffffff',.70)],[.5,rgba(colors.accent,.40)],[1,rgba('#323c56',.30)]],
    focus:[[0,rgba(prism.core,.98)],[.32,rgba(mixColor(prism.blue,colors.accent,.34),.66)],
      [.68,rgba(mixColor(prism.violet,colors.accent,.24),.60)],[1,rgba(prism.ice,.91)]],
  }
}

export const nodeBubbleFoil = [[.19,'#437eed00'],[.34,'#569bff1b'],[.46,'#66b9ff36'],
  [.54,'#7188f43b'],[.62,'#9986ec2e'],[.72,'#be9bf417'],[.86,'#be9bf400']]
export const nodeBubbleRipple = [[0,'#7296fa00'],[.43,'#7296fa00'],[.66,'#7a92f21c'],
  [.75,'#8dcfff3d'],[.88,'#9eaff617'],[1,'#9eaff600']]

export function nodeBubbleLayers(w,h,surface){
  const { pose, foilPoint, foilLevel=0, contact, buoy } = surface ?? {}
  const angle = (foilPoint?.foilAngle ?? 118) * Math.PI/180
  const dx = Math.sin(angle), dy = -Math.cos(angle)
  const extent = (Math.abs(w*dx) + Math.abs(h*dy))/2
  const x = w * (.5 + ((foilPoint?.u ?? .5) - .5) * .72)
  const y = h * (.5 + ((foilPoint?.v ?? .5) - .5) * .72)
  return {
    foil:{x1:x-dx*extent,y1:y-dy*extent,x2:x+dx*extent,y2:y+dy*extent,opacity:foilLevel},
    ripple:{x:(contact?.u ?? .5)*w,y:(contact?.v ?? .5)*h,radius:Math.max(1,buoy?.rippleR ?? 1),opacity:buoy?.rippleA ?? 0},
    shade:clamp((pose?.z ?? 0)/sinkDepth)*.12,
  }
}

export function paintNodePrism(ctx,w,h,shape,colors,{focus=0,surface=null}={}){
  const m=nodePrism(colors)
  const draw=method=>shape?ctx[method](shape):ctx[method]()
  const alpha = ctx.globalAlpha ?? 1
  ctx.save()
  ctx.fillStyle=gradient(ctx,0,0,w*.30,h,m.body)
  draw('fill')
  const { foil, ripple, shade } = nodeBubbleLayers(w,h,surface)
  if (shade > 0) {
    ctx.fillStyle = rgba('#05060a',shade)
    draw('fill')
  }
  if (foil.opacity > .012) {
    ctx.globalAlpha = alpha * foil.opacity
    ctx.fillStyle = gradient(ctx,foil.x1,foil.y1,foil.x2,foil.y2,nodeBubbleFoil)
    draw('fill')
  }
  if(ripple.opacity>0&&ctx.createRadialGradient){
    const g=ctx.createRadialGradient(ripple.x,ripple.y,0,ripple.x,ripple.y,ripple.radius)
    for (const [offset,color] of nodeBubbleRipple) g.addColorStop(offset,color)
    ctx.fillStyle=g
    ctx.globalAlpha=alpha*ripple.opacity
    draw('fill')
  }
  ctx.globalAlpha=alpha
  ctx.strokeStyle=gradient(ctx,0,0,w,h,m.rim)
  ctx.lineWidth=1
  draw('stroke')
  if(focus>0){
    ctx.strokeStyle=gradient(ctx,0,0,w,h,m.focus)
    ctx.globalAlpha=alpha*focus
    ctx.lineWidth=1.3
    draw('stroke')
  }
  ctx.restore()
}
export function edgeSpectrum(edge,source,target){
  const custom=edge.data?.color
  const a=source?notePalette(source.data?.kind,source.data?.color).accent:prism.blue
  const b=target?notePalette(target.data?.kind,target.data?.color).accent:prism.violet
  return custom?{start:mixColor(custom,prism.ice,.30),mid:custom,end:mixColor(custom,prism.ice,.49)}
    :{start:mixColor(prism.blue,a,.42),mid:mixColor(prism.violet,a,.20),end:mixColor(prism.cyan,b,.34)}
}
export function arcMetric(points){
  points=points.filter((p,i)=>i===0||Math.hypot(p.x-points[i-1].x,p.y-points[i-1].y)>1e-6)
  const lengths=[0]
  for(let i=1;i<points.length;i++)lengths.push(lengths[i-1]+Math.hypot(points[i].x-points[i-1].x,points[i].y-points[i-1].y))
  return {points,lengths,total:lengths.at(-1)??0}
}
export function atArc(metric,distance){
  const {points,lengths,total}=metric
  if(points.length<2||total<1e-6)return {point:points[0]??{x:0,y:0},tangent:{x:1,y:0}}
  const s=clamp(distance,0,total)
  let lo=1,hi=points.length-1
  while(lo<hi){const m=(lo+hi)>>1;if(lengths[m]<s)lo=m+1;else hi=m}
  const a=points[lo-1],b=points[lo],d=Math.max(1e-6,lengths[lo]-lengths[lo-1]),t=clamp((s-lengths[lo-1])/d)
  return {point:{x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t},tangent:{x:(b.x-a.x)/d,y:(b.y-a.y)/d}}
}
// Text occupies an intentional break in the optical guide, not a floating
// card. Its centre is the same arclength anchor used by the native editor.
// Keep the text horizontal for comfortable reading even on looping edges.
let labelMeasureContext
function measureLabel(text,font){
  if(!labelMeasureContext&&typeof document!=='undefined')labelMeasureContext=document.createElement('canvas').getContext('2d')
  if(!labelMeasureContext)return null
  labelMeasureContext.font=font
  return labelMeasureContext.measureText(text).width
}
export function inlineEdgeLabel(edge,metric,zoom,measure=measureLabel){
  const raw=(edge.content??'').trim().replace(/\s+/g,' ')
  if(!raw||zoom<.48||metric.total*zoom<30)return null
  const fontPx=11.5,px=fontPx/zoom
  const font='500 '+px+'px "Segoe UI Variable","Microsoft YaHei UI",sans-serif'
  const maxWidth=Math.min(210/zoom,Math.max(0,metric.total-36/zoom))
  if(maxWidth<px*1.3)return null
  let text=raw
  const width=value=>(measure?.(value,font)??Array.from(value).reduce((n,c)=>n+(/^[\u0000-\u00ff]$/.test(c)?.56:1)*px,0))
  if(width(text)>maxWidth){
    const chars=Array.from(text)
    while(chars.length&&width(chars.join('')+'…')>maxWidth)chars.pop()
    text=chars.join('')+'…'
  }
  const w=width(text),h=15/zoom
  const s=clamp(edge.style?.labelArcLength??.5)*metric.total
  const {point}=atArc(metric,s)
  const box={x:point.x-w/2-5/zoom,y:point.y-h/2-2/zoom,w:w+10/zoom,h:h+4/zoom}
  // All line segments through the lettering's bounding area are cut.
  // The same gap applies to halo, cladding and core.
  return {text,font,point,box,width:w,height:h,s}
}
function clipOutsideBox(points,box){
  if(!box)return [points]
  const out=[];let path=[]
  const flush=()=>{if(path.length>1)out.push(path);path=[]}
  const add=(a,b)=>{
    if(!path.length)path.push(a)
    else if(Math.hypot(path.at(-1).x-a.x,path.at(-1).y-a.y)>1e-5){flush();path.push(a)}
    path.push(b)
  }
  for(let i=1;i<points.length;i++){
    const a=points[i-1],b=points[i],dx=b.x-a.x,dy=b.y-a.y
    let lo=0,hi=1,hit=true
    for(const [p,q] of [[-dx,a.x-box.x],[dx,box.x+box.w-a.x],[-dy,a.y-box.y],[dy,box.y+box.h-a.y]]){
      if(Math.abs(p)<1e-10){if(q<0){hit=false;break}}
      else if(p<0)lo=Math.max(lo,q/p)
      else hi=Math.min(hi,q/p)
      if(lo>hi){hit=false;break}
    }
    const pt=t=>({x:a.x+dx*t,y:a.y+dy*t})
    if(!hit){add(a,b);continue}
    if(lo>0)add(a,pt(lo))
    flush()
    if(hi<1)add(pt(hi),b)
  }
  flush()
  return out
}
function traceGuides(ctx,points,box){
  ctx.beginPath()
  for(const path of clipOutsideBox(points,box)){
    ctx.moveTo(path[0].x,path[0].y)
    for(let i=1;i<path.length;i++)ctx.lineTo(path[i].x,path[i].y)
  }
}
export function paintPrismEdge(ctx,points,edge,source,target,options={}){
  const metric=arcMetric(points)
  if(metric.total<1e-6)return
  const z=Math.max(.15,options.zoom??1),state=options.state??'idle'
  const selected=state==='selected',draft=state==='draft',hover=state==='hover',related=state==='related'
  const focus=draft||selected?1:hover?.78:related?.34:0
  const light=edgeSpectrum(edge,source,target)
  const first=points[0],last=points.at(-1)
  const unit=1/z,width=clamp(z*.95,.76,1.45)*(1+focus*.35)*unit
  const chroma=gradient(ctx,first.x,first.y,last.x,last.y,[[0,light.start],[.52,light.mid],[1,light.end]])
  ctx.save();ctx.lineCap='round';ctx.lineJoin='round'
  const label=inlineEdgeLabel(edge,options.labelMetric??metric,z)
  // Use one stroke path for all layers. A tiny margin prevents broad
  // bloom caps from touching the lettering's first/last strokes.
  const editCenter=options.editing?atArc(options.labelMetric??metric,(options.labelMetric??metric).total*clamp(edge.style?.labelArcLength??.5)).point:null
  const editWidth=Math.max(140*unit,label?.box.w??0)
  const gap=editCenter?{x:editCenter.x-editWidth/2-4*unit,y:editCenter.y-15*unit,w:editWidth+8*unit,h:30*unit}
    :label?{x:label.box.x-2*unit,y:label.box.y-2*unit,w:label.box.w+4*unit,h:label.box.h+4*unit}:null
  traceGuides(ctx,points,gap)
  if (edge.data?.line === 'dash') ctx.setLineDash([6 * unit, 4 * unit])
  // Gaussian-like spread, then coloured cladding and the narrow ice core.
  // Multi-pass stroke avoids expensive per-edge shadow blur on large graphs.
  for(const [size,alpha] of [[10,.020+.040*focus],[6,.047+.080*focus],[3.4,.11+.13*focus]]){
    ctx.strokeStyle=chroma;ctx.lineWidth=width+size*unit;ctx.globalAlpha=alpha;ctx.stroke()
  }
  ctx.strokeStyle=chroma;ctx.lineWidth=width*1.65;ctx.globalAlpha=.66+.30*focus;ctx.stroke()
  ctx.strokeStyle=gradient(ctx,first.x,first.y,last.x,last.y,[
    [0,mixColor(light.start,prism.ice,.40)],[.52,mixColor(light.mid,prism.ice,.28)],[1,mixColor(light.end,prism.ice,.52)]])
  ctx.lineWidth=width*.58;ctx.globalAlpha=.79+.18*focus;ctx.stroke()
  if (edge.data?.direction === 'forward' || edge.data?.direction === 'both') {
    ctx.setLineDash([])
    ctx.lineWidth = 1.4 * unit
    ctx.strokeStyle = mixColor(light.end, prism.ice, .62)
    ctx.globalAlpha = .93
    const size = Math.min(7 * unit, metric.total / 7)
    const ends = edge.data.direction === 'both' ? [-1, 1] : [1]
    for (const direction of ends) {
      const distance = direction === 1 ? metric.total - size : size
      const tip = atArc(metric, distance).point
      const tail = atArc(metric, distance - direction * size).point
      const dx = tip.x - tail.x, dy = tip.y - tail.y
      ctx.beginPath()
      ctx.moveTo(tail.x - dy * .45, tail.y + dx * .45)
      ctx.lineTo(tip.x, tip.y)
      ctx.lineTo(tail.x + dy * .45, tail.y - dx * .45)
      ctx.stroke()
    }
  }
  if(label&&!options.editing){
    ctx.globalAlpha=1
    ctx.font=label.font;ctx.textAlign='center';ctx.textBaseline='middle'
    ctx.fillStyle=mixColor(light.end,prism.ice,.53+focus*.38)
    // Only glyphs emit light. No filled background or outline badge.
    if(focus){ctx.shadowColor=rgba(light.end,.38*focus);ctx.shadowBlur=5}
    ctx.fillText(label.text,label.point.x,label.point.y)
  }
  ctx.restore()
}
