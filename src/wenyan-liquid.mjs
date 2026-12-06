// Web adaptation of Wenyan's rust/vibe_core/src/recoil.rs,
// boundary_wave.rs, drag_liquid.rs and shaders/liquidField.frag.
// All coordinates here are decorative offsets in node-local world units.
// The board remains the sole authority for node geometry and port anchors.
const clamp = (x,a,b) => Math.max(a,Math.min(b,x))
export function spring(dt, omega, dampingRatio, target, value, velocity) {
  // Same semi-implicit spring as Wenyan, with substeps for browser frames.
  const count = Math.max(1,Math.ceil(dt/.008))
  const h = dt/count
  for(let i=0;i<count;i++){
    velocity += (omega*omega*(target-value)-2*dampingRatio*omega*velocity)*h
    value += velocity*h
  }
  return [value,velocity]
}
export function compactSupport(q) {
  const x = clamp(q,0,1)
  if(x>=1)return 0
  const x2=x*x
  return Math.exp(-x2/Math.max(1-x2*x2,.0001))
}
export function meniscus(distance, width, height) {
  const h=Math.abs(height)
  if(h<=.001||width<=.001||distance>=width)return 0
  const w2=width*width,h2=h*h
  const radius=(w2+h2)/(2*h),edge=(w2-h2)/(2*h)
  const arc=Math.max(w2-distance*distance,0)/Math.max(Math.sqrt(Math.max(radius*radius-distance*distance,0))+edge,.0001)
  return Math.sign(height)*arc*compactSupport(distance/width)
}
export function boundaryCoordinate(w,h,p) {
  const x=clamp(p.x,0,w),y=clamp(p.y,0,h)
  const d=[y,w-x,h-y,x]
  switch(d.indexOf(Math.min(...d))){
    case 0:return x
    case 1:return w+y
    case 2:return w+h+w-x
    default:return 2*w+h+h-y
  }
}
export function waveHeight(w,h,coord,wave,frame=null) {
  if(!wave||wave.age<0||wave.age>=2.4)return 0
  const perimeter=frame?.perimeter??2*(w+h)
  if(perimeter<=0)return 0
  // Preserve Wenyan's perimeter-dependent meeting time, sixth-power envelope,
  // two travelling fronts and meniscus profile. Speed is reduced for the
  // smaller, zoomable board nodes so the wave remains perceptible.
  const speed=720, meet=Math.max(.001,Math.min(2.4,perimeter*.5/speed))
  const age=wave.age, tail=clamp((age-meet)/Math.max(2.4-meet,.001),0,1)
  const peak=wave.strength*1.92*Math.pow(.10,Math.pow(age/meet,6))*(1-tail*tail)
  if(Math.abs(peak)<.001)return 0
  const width=Math.min(perimeter*.19,81+33*Math.pow(age/2.4,2))
  const start=frame?.source??boundaryCoordinate(w,h,wave.point)
  const wrap=t=>((t%perimeter)+perimeter)%perimeter
  let height=0
  for(const sign of [-1,1]){
    const delta=Math.abs(wrap(start+sign*speed*age)-wrap(coord))
    height+=meniscus(Math.min(delta,perimeter-delta),width,peak)
  }
  return height
}
export function surfaceResponse(pressure,w,h) {
  const limit=Math.max(Math.min(w,h)*.70,48)
  const scaled=pressure/limit
  return pressure/Math.sqrt(1+scaled*scaled)
}
// The leading rim of a moving node is found from the actual momentum vector.
export function momentumBoundary(w,h,vx,vy){
  const d=Math.max(Math.abs(vx)/(w*.5),Math.abs(vy)/(h*.5))
  if(d<.00001)return null
  return {x:w*.5+vx/d,y:h*.5+vy/d}
}
