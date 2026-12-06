// Short isolated rendering check against a disposable project and a test browser.
// Never navigate a pre-existing tab or modify the live project.
import { readFile,writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createWorkbench } from '../server.mjs'
const port=Number(process.env.WORKBENCH_TEST_CDP_PORT)
if(!port)throw Error('Specify the port of an isolated Edge test instance')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function connect(url){
 const socket=new WebSocket(url);await once(socket,'open')
 let id=0;const pending=new Map(),errors=[]
 socket.addEventListener('message',e=>{const m=JSON.parse(e.data);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}else if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.text)})
 return {socket,errors,send:(method,params={})=>new Promise((resolve,reject)=>{
 const n=++id,t=setTimeout(()=>{pending.delete(n);reject(Error('CDP timeout '+method))},5000)
 pending.set(n,m=>{clearTimeout(t);if(m.error)reject(Error(JSON.stringify(m.error)));else resolve(m.result)})
 socket.send(JSON.stringify({id:n,method,params}))
 })}
}
const seed=process.env.WORKBENCH_GLASS_LIVE_SAMPLE==='1'
 ? await (await fetch('http://127.0.0.1:4317/api/project')).json()
 : JSON.parse(await readFile(new URL('../examples/reading-lab.json',import.meta.url)))
const server=createWorkbench({database:':memory:',seed});server.listen(0,'127.0.0.1');await once(server,'listening')
let browser,page,targetId,contextId
try{
 const debug='http://127.0.0.1:'+port
 browser=await connect((await(await fetch(debug+'/json/version')).json()).webSocketDebuggerUrl)
 // New target in a new context; existing test pages remain untouched.
 const ctx=await browser.send('Target.createBrowserContext')
 contextId=ctx.browserContextId
 const target=await browser.send('Target.createTarget',{url:'about:blank',browserContextId:contextId})
 targetId=target.targetId
 const entries=await(await fetch(debug+'/json/list')).json()
 page=await connect(entries.find(t=>t.id===targetId).webSocketDebuggerUrl)
 const {send}=page
 async function ev(expression){
 const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value
 }
 await send('Runtime.enable')
 await send('Emulation.setDeviceMetricsOverride',{width:1180,height:760,deviceScaleFactor:1,mobile:false})
 await send('Page.navigate',{url:'http://127.0.0.1:'+server.address().port})
 for(let i=0;i<60;i++){if(await ev('Boolean(document.querySelector(".workspace-hud"))'))break;if(i===59)throw Error('App not ready: '+page.errors.join('; '));await sleep(100)}
 const capture=async name=>writeFile(new URL('../evidence/'+name,import.meta.url),Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'))
 // Actual scene and current right-panel geometry.
 await send('Input.dispatchMouseEvent',{type:'mouseWheel',x:590,y:365,deltaX:0,deltaY:-580,modifiers:2})
 await sleep(260)
 await ev(`document.querySelector('[aria-label="检查"]').click();true`)
 await sleep(450)
 const geometry=await ev(`(()=>{const g=document.querySelector('.workspace-glass'),p=document.querySelector('.context-panel'),r=g.getBoundingClientRect(),q=p.getBoundingClientRect(),s=getComputedStyle(g);return {count:document.querySelectorAll('.workspace-glass').length,open:g.dataset.open,filter:s.backdropFilter,mask:s.maskImage,delta:[r.left-q.left,r.top-q.top,r.width-q.width,r.height-q.height],rect:{x:r.x,y:r.y,w:r.width,h:r.height}}})()`)
 console.log('Actual layer',JSON.stringify(geometry))
 assert.equal(geometry.count,1);assert.equal(geometry.open,'true');assert.ok(geometry.filter.includes('blur(24px)'));assert.equal(geometry.mask,'none')
 assert.ok(geometry.delta.every(d=>Math.abs(d)<1))
 await capture('glass-actual.png')
 // Exact uniform test. No node lights, text, gradients or UI in the source.
 // Keep the real viewport and compositing layer, replace only its scene.
 await ev(`(()=>{const viewport=document.querySelector('.viewport'),glass=document.querySelector('.workspace-glass');document.querySelector('.workspace-hud').style.display='none';document.querySelector('.context-panel').style.display='none';for(const child of viewport.children)child.style.display='none';viewport.style.background='#263344';const canvas=document.createElement('canvas');canvas.id='uniform-glass-source';canvas.width=viewport.clientWidth;canvas.height=viewport.clientHeight;canvas.style.cssText='position:absolute;inset:0;width:100%;height:100%;z-index:0;pointer-events:none';const ctx=canvas.getContext('2d');ctx.fillStyle='#263344';ctx.fillRect(0,0,canvas.width,canvas.height);viewport.append(canvas);return true})()`)
 async function sample(name){
   const png=(await send('Page.captureScreenshot',{format:'png'})).data
   await writeFile(new URL('../evidence/'+name,import.meta.url),Buffer.from(png,'base64'))
   return ev(`(async()=>{const image=new Image();image.src='data:image/png;base64,${png}';await image.decode();const c=document.createElement('canvas');c.width=image.naturalWidth;c.height=image.naturalHeight;const ctx=c.getContext('2d',{willReadFrequently:true});ctx.drawImage(image,0,0);const r=document.querySelector('.workspace-glass').getBoundingClientRect(),left=Math.ceil(r.left)+3,top=Math.ceil(r.top)+3,w=Math.floor(r.width)-6,h=Math.floor(r.height)-6;const data=ctx.getImageData(left,top,w,h).data,lo=[255,255,255],hi=[0,0,0];for(let i=0;i<data.length;i+=4)for(let k=0;k<3;k++){lo[k]=Math.min(lo[k],data[i+k]);hi[k]=Math.max(hi[k],data[i+k])}return {min:lo,max:hi,range:hi.map((n,i)=>n-lo[i]),pixels:w*h}})()`)
 }
 await sleep(180)
 const uniform=await sample('glass-uniform.png')
 await ev("document.querySelector('.workspace-glass').style.setProperty('--glass-filter','none');true")
 await sleep(180)
 const control=await sample('glass-uniform-control.png')
 console.log('Uniform canvas',JSON.stringify({blur:uniform,control}))
 // Allow the intentional, low-opacity monochrome grain, not broad light patches.
 assert.ok(uniform.range.every(n=>n<=14),'Uniform source must not develop spatial spots')
 assert.ok(control.range.every(n=>n<=14),'Control must stay within the grain range')
 assert.ok(uniform.min.every((n,i)=>Math.abs(n-control.min[i])<=2),'Blur must preserve constant colour')
 // A high-contrast edge must actually blur in the rendered output, not merely
 // report a valid computed filter. Use the same viewport/compositor.
 const edge=await ev(`(()=>{const c=document.querySelector('#uniform-glass-source'),g=document.querySelector('.workspace-glass'),r=g.getBoundingClientRect(),v=c.getBoundingClientRect(),x=Math.round(r.left-v.left+r.width/2),ctx=c.getContext('2d');ctx.fillStyle='#111111';ctx.fillRect(0,0,x,c.height);ctx.fillStyle='#cccccc';ctx.fillRect(x,0,c.width-x,c.height);g.style.removeProperty('--glass-filter');return Math.round(v.left+x)})()`)
 async function edgeContrast(){
   const png=(await send('Page.captureScreenshot',{format:'png'})).data
   return ev(`(async()=>{const im=new Image();im.src='data:image/png;base64,${png}';await im.decode();const c=document.createElement('canvas');c.width=im.naturalWidth;c.height=im.naturalHeight;const ctx=c.getContext('2d');ctx.drawImage(im,0,0);const g=document.querySelector('.workspace-glass').getBoundingClientRect(),y=Math.round(g.top+g.height/2);return Math.abs(ctx.getImageData(${edge}+6,y,1,1).data[0]-ctx.getImageData(${edge}-6,y,1,1).data[0])})()`)
 }
 await sleep(120)
 const blurred=await edgeContrast()
 await ev("document.querySelector('.workspace-glass').style.setProperty('--glass-filter','none');true")
 await sleep(120)
 const sharp=await edgeContrast()
 console.log('Rendered edge contrast',JSON.stringify({blurred,sharp}))
 assert.ok(sharp>100&&blurred<sharp*.65,'Backdrop must genuinely blur the underlying scene')
 // Opening the centre locator must not create a second edge surface.
 await ev(`(()=>{document.querySelector('.workspace-hud').style.display='';document.querySelector('.context-panel').style.display='';document.querySelector('[aria-label="检查"]').click();document.querySelector('button[aria-controls="space-navigator"]').click();return true})()`)
 await sleep(450)
 const locator=await ev(`({visible:!!document.querySelector('.project-locator'),glass:document.querySelectorAll('.workspace-glass[data-open="true"]').length})`)
 assert.equal(locator.visible,true);assert.equal(locator.glass,0)
 console.log('Locator',JSON.stringify(locator),'Runtime errors',page.errors)
 assert.equal(page.errors.length,0)

}finally{
 page?.socket.close()
 if(browser&&contextId)await browser.send('Target.disposeBrowserContext',{browserContextId:contextId}).catch(()=>{})
 else if(browser&&targetId)await browser.send('Target.closeTarget',{targetId}).catch(()=>{})
 browser?.socket.close();server.close()
}
