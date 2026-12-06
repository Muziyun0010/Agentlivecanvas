import { resolveObject, titleOf } from './project.mjs'

// Search across the world while keeping the original object identity and
// ancestry. A name hit ranks ahead of tags, followed by body matches.
export function navigationMatches(world,query){
  const keyword=query.trim().toLocaleLowerCase()
  if(!keyword)return []
  const byId=new Map(world.nodes.map(n=>[n.id,n]))
  function ancestry(node){
    const names=[world.title], trail=[], seen=new Set([node.id])
    for(let id=node.parentId;id&&!seen.has(id);){
      const parent=byId.get(id)
      if(!parent)break
      seen.add(id);trail.unshift(titleOf(parent));id=parent.parentId
    }
    return names.concat(trail)
  }
  const result=[]
  for(const stored of world.nodes){
    const node=resolveObject(stored,byId)
    const title=titleOf(node),name=title.toLocaleLowerCase(),body=node.text??''
    const tag=(node.tags??[]).find(t=>t.toLocaleLowerCase().includes(keyword))
    const at=body.toLocaleLowerCase().indexOf(keyword)
    if(!name.includes(keyword)&&!tag&&at<0)continue
    const rank=name===keyword?0:name.startsWith(keyword)?1:name.includes(keyword)?2:tag?3:4
    const start=Math.max(0,at-20)
    const excerpt=rank===3?'#'+tag:rank===4?(start?'…':'')+body.slice(start,start+96).replace(/\s+/g,' ')+(body.length>start+96?'…':''):''
    result.push({node,path:ancestry(node),rank,excerpt})
  }
  return result.sort((a,b)=>a.rank-b.rank)
}
