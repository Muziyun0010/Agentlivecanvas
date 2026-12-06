import assert from 'node:assert/strict'
import test from 'node:test'
import { navigationMatches } from '../src/navigation-model.mjs'

const world={
  title:'研究空间',
  nodes:[
    {id:'root',text:'基础概念',parentId:null},
    {id:'child',text:'激活\n具体定义',parentId:'root'},
    {id:'tag',text:'结构',tags:['激活机制'],parentId:null},
    {id:'body',text:'假设\n当前激活改变后续活动',parentId:'child'},
    {id:'prefix',text:'激活历史',parentId:'root'},
  ],
}

test('search prioritizes object identity, tags and body and shows actual ancestry',()=>{
  const hits=navigationMatches(world,' 激活 ')
  assert.deepEqual(hits.map(h=>h.node.id),['child','prefix','tag','body'])
  assert.deepEqual(hits[0].path,['研究空间','基础概念'])
  assert.deepEqual(hits.at(-1).path,['研究空间','基础概念','激活'])
  assert.equal(hits[2].excerpt,'#激活机制')
  assert.match(hits[3].excerpt,/当前激活改变/)
  assert.equal(hits[0].node,world.nodes[1])
  assert.deepEqual(navigationMatches(world,' '),[])
  assert.deepEqual(navigationMatches(world,'不存在'),[])
})
