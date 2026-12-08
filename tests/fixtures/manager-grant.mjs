// A deliberately proposal-only registration in disposable integration tests.
export async function reviewOnlyManager(origin) {
  const response=await fetch(origin+'/api/management/manager-grant',{method:'POST',
    headers:{origin,'sec-fetch-site':'same-origin','sec-fetch-mode':'cors','sec-fetch-dest':'empty','content-type':'application/json'},
    body:JSON.stringify({action:'grant',managerId:'fixture',model:'default',mode:'listener',goal:'Review only',
      actions:[],capabilities:[],workerIds:[],workerModels:[],bindingIds:[],maxCalls:20,maxTaskTokens:0,expiresAt:Date.now()+600000})})
  if(!response.ok) throw Error(await response.text())
  return (await response.json()).token
}
