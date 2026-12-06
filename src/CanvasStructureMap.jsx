import { useId } from 'react'
import { computeEdgeGeometry, projectEndToWorld, rotateVecByAngle, sideNormalLocal } from '@canvas-harness/core'
import { portEnd, relationShape } from './board-store.mjs'
import { portById } from './editor-model.mjs'

const harnessSide = { top: 'n', bottom: 's', left: 'w', right: 'e' }

export function structureRoutes(region, focusedRelation) {
  const nodes = new Map(region.nodes.map(row => [row.id, { id: row.id, ports: row.ports, ...row.position }]))
  const getNode = id => nodes.get(id)
  const routes = region.relations.flatMap(relation => {
    const from = getNode(relation.from), to = getNode(relation.to)
    if (!from || !to || !portById(from, 'out', relation.fromPort) || !portById(to, 'in', relation.toPort)) return []
    const geometry = computeEdgeGeometry(relationShape(relation.id, from, to, relation.label, relation, relation.control), getNode)
    return geometry ? [{ ...relation, samples: geometry.samples }] : []
  })
  const [from, to] = focusedRelation?.endpoints ?? []
  if (!from || !to || from.parentId === to.parentId) return routes
  const outgoing = from.parentId === region.scope
  const local = getNode(outgoing ? from.id : to.id)
  const port = local && portById(local, outgoing ? 'out' : 'in', outgoing ? focusedRelation.fromPort : focusedRelation.toPort)
  if (!port) return routes
  const anchor = projectEndToWorld(portEnd(local, outgoing, port.id), getNode)
  if (!anchor) return routes
  const normal = rotateVecByAngle(sideNormalLocal(harnessSide[port.side]), local.angle)
  const tip = { x: anchor.x + normal.x * 44, y: anchor.y + normal.y * 44 }
  const samples = outgoing ? [anchor, tip] : [tip, anchor]
  routes.push({ ...focusedRelation, samples, stub: true })
  return routes
}

export function structureBounds(nodes, groups = [], routes = []) {
  const extent = nodes.map(({position: {x,y,w,h,angle}}) => {
    const width = Math.abs(w * Math.cos(angle)) + Math.abs(h * Math.sin(angle))
    const height = Math.abs(w * Math.sin(angle)) + Math.abs(h * Math.cos(angle))
    return { left: x+(w-width)/2, top: y+(h-height)/2, right: x+(w+width)/2, bottom: y+(h+height)/2 }
  })
  for (const { bounds } of groups) if (bounds) extent.push(bounds)
  for (const { samples } of routes) {
    for (const { x, y } of samples) extent.push({ left: x, top: y, right: x, bottom: y })
  }
  if (!extent.length) return null
  const left = Math.min(...extent.map(box=>box.left)), top = Math.min(...extent.map(box=>box.top))
  const right = Math.max(...extent.map(box=>box.right)), bottom = Math.max(...extent.map(box=>box.bottom))
  return { left, top, right, bottom }
}

export function CanvasStructureMap({ nodes, routes, groups = [], bounds, focusId, focusRelationId, focusGroupId }) {
  const markerId = useId()
  const width = 144, height = 96
  if (!bounds) return null
  const spanX = Math.max(1,bounds.right-bounds.left), spanY = Math.max(1,bounds.bottom-bounds.top)
  const scale = Math.min((width-18)/spanX,(height-18)/spanY)
  const toX = x => (x-bounds.left)*scale+(width-spanX*scale)/2
  const toY = y => (y-bounds.top)*scale+(height-spanY*scale)/2
  const map = new Map(nodes.map(row=>{
    const { x,y,w,h,angle } = row.position
    return [row.id, { x:toX(x+w/2), y:toY(y+h/2),
      w:Math.max(3,w*scale), h:Math.max(3,h*scale), angle:angle*180/Math.PI }]
  }))
  const rows = new Map(nodes.map(row=>[row.id,row]))
  return <svg viewBox={`0 0 ${width} ${height}`} className="canvas-structure-map" aria-hidden="true">
    <defs><marker id={markerId} viewBox="0 0 5 6" refX="5" refY="3" markerWidth="5" markerHeight="6"
      markerUnits="userSpaceOnUse" orient="auto-start-reverse">
      <path d="M0 0 L5 3 L0 6" fill="none" stroke="context-stroke"/>
    </marker></defs>
    {groups.map(group=>{
      const extent = group.bounds ?? structureBounds(group.memberIds.map(id=>rows.get(id)).filter(Boolean))
      if (!extent) return null
      const { left, top, right, bottom } = extent
      return <rect key={group.id} className="canvas-structure-group" x={toX(left)} y={toY(top)}
        width={Math.max(3,(right-left)*scale)} height={Math.max(3,(bottom-top)*scale)}
        data-focus={group.id===focusGroupId} data-operation={group.operation}/>
    })}
    {routes.map(relation=>{
      const points = relation.samples.map(({ x, y }) => `${toX(x)},${toY(y)}`).join(' ')
      const marker = `url(#${markerId})`
      return <polyline key={relation.id} points={points} strokeDasharray={relation.line === 'dash' || relation.stub ? '3 2' : undefined}
        markerStart={relation.direction === 'both' ? marker : undefined}
        markerEnd={['both', 'forward'].includes(relation.direction) ? marker : undefined}
        data-focus={relation.id===focusRelationId || relation.from===focusId || relation.to===focusId} data-operation={relation.operation}/>
    })}
    {nodes.slice().reverse().map(row=>{
      const {x,y,w,h,angle}=map.get(row.id)
      return <g key={row.id} data-focus={row.id===focusId} data-shared={row.shared} data-drawing={row.drawing}
        data-operation={row.operation} data-hidden={row.hidden || undefined}
        transform={`translate(${x} ${y}) rotate(${angle})`}>
        {row.drawing==='ellipse' ? <ellipse rx={w/2} ry={h/2}/> : <rect x={-w/2} y={-h/2} width={w} height={h}/>}
      </g>
    })}
  </svg>
}
