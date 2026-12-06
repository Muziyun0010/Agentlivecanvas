import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { isAbsolute } from 'node:path'
import { createWorkbench, projectDocument } from './server.mjs'
import { canvasScope, httpsUrl, pluginConnection } from './connection.mjs'

const protectedResourcePath = '/.well-known/oauth-protected-resource'
const discoveryMethods = new Set(['initialize', 'server/discover', 'ping', 'tools/list'])

function required(env, name) {
  const value = env[name]
  if (!value?.trim()) throw new Error(`请配置 ${name}。`)
  return value
}

function basic(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`
}

function sameCredential(value, expected) {
  const received = Buffer.from(value ?? '')
  const known = Buffer.from(expected)
  return received.length === known.length && timingSafeEqual(received, known)
}

function respond(res, status, body, headers) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers })
  res.end(JSON.stringify(body))
  return false
}

function authorization(env, connection) {
  const issuer = httpsUrl(env.CANVAS_OAUTH_ISSUER, 'CANVAS_OAUTH_ISSUER')
  const issuerId = issuer.pathname === '/' && !env.CANVAS_OAUTH_ISSUER.endsWith('/') ? issuer.origin : issuer.href
  const endpoint = httpsUrl(env.CANVAS_OAUTH_INTROSPECTION_URL, 'CANVAS_OAUTH_INTROSPECTION_URL')
  const introspectionUser = required(env, 'CANVAS_OAUTH_INTROSPECTION_CLIENT_ID')
  const introspectionSecret = required(env, 'CANVAS_OAUTH_INTROSPECTION_CLIENT_SECRET')
  const formValue = value => new URLSearchParams({ v: value }).toString().slice(2)
  const providerCredential = basic(formValue(introspectionUser), formValue(introspectionSecret))
  const browserPassword = required(env, 'CANVAS_WEB_PASSWORD')
  if (browserPassword.length < 32 || /[^\x21-\x7e]/.test(browserPassword)) {
    throw new Error('CANVAS_WEB_PASSWORD 须使用至少 32 个非空白 ASCII 字符。')
  }
  const browserCredential = basic('canvas', browserPassword)
  const { origin, host, resource, metadata } = connection
  const challenge = `Bearer resource_metadata="${metadata}", scope="${canvasScope}"`
  let pending = 0

  function requestAccess(req, res) {
    const url = URL.parse(req.url, origin)
    const incomingOrigin = req.headers.origin
    if (req.headers.host !== host || url?.origin !== origin || (incomingOrigin && incomingOrigin !== origin)) {
      return respond(res, 403, { error: '来源与画布服务地址不匹配。' })
    }
    if (url.pathname === protectedResourcePath || url.pathname === `${protectedResourcePath}/mcp`) {
      if (req.method !== 'GET') return respond(res, 405, { error: 'OAuth 元数据支持 GET。' }, { Allow: 'GET' })
      return respond(res, 200, { resource, authorization_servers: [issuerId], scopes_supported: [canvasScope],
        bearer_methods_supported: ['header'] })
    }
    if (url.pathname === '/mcp') {
      if (url.search) return respond(res, 400, { error: '请在 MCP 工具参数中指定项目 ID。' })
      if (req.method === 'POST') return origin
      if (req.method === 'GET' && !req.headers.authorization) {
        return respond(res, 401, { error: '请授权访问画布。' }, { 'WWW-Authenticate': challenge })
      }
      return respond(res, 405, { error: 'MCP 端点支持 POST。' }, { Allow: 'POST' })
    }
    const browserSite = req.headers['sec-fetch-site']
    const safeMethod = req.method === 'GET' || req.method === 'HEAD'
    if (!safeMethod && (incomingOrigin !== undefined || browserSite !== undefined) && incomingOrigin !== origin) {
      return respond(res, 403, { error: '画布写入需要同源请求。' })
    }
    if (sameCredential(req.headers.authorization, browserCredential)) return origin
    return respond(res, 401, { error: '请输入画布登录凭据。' }, { 'WWW-Authenticate': 'Basic realm="Canvas", charset="UTF-8"' })
  }

  async function checkToken(token) {
    const response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000),
      headers: { Authorization: providerCredential, Accept: 'application/json' },
      body: new URLSearchParams({ token, token_type_hint: 'access_token' }) })
    if (!response.ok) throw new Error('OAuth introspection error')
    const claims = await response.json()
    const audiences = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud]
    const now = Math.floor(Date.now() / 1000)
    if (claims?.active !== true || claims.iss !== issuerId || typeof claims.sub !== 'string' || !claims.sub ||
        !audiences.includes(resource) || !Number.isFinite(claims.exp) || claims.exp <= now ||
        (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now))) return 'invalid_token'
    if (typeof claims.scope !== 'string' || !claims.scope.split(' ').includes(canvasScope)) return 'insufficient_scope'
    return null
  }

  async function authorize(req, res, message) {
    if (discoveryMethods.has(message.method) || !Object.hasOwn(message, 'id')) return true
    const token = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(req.headers.authorization ?? '')?.[1]
    let failure = 'invalid_token'
    if (token) {
      if (pending >= 16) return respond(res, 503, { error: '身份服务繁忙。' }, { 'Retry-After': '2' })
      pending += 1
      try { failure = await checkToken(token) }
      catch { return respond(res, 503, { error: '身份服务暂不可用。' }, { 'Retry-After': '5' }) }
      finally { pending -= 1 }
      if (!failure) return true
    }
    const description = 'Authorize this canvas in your plugin host to continue.'
    const header = `${challenge}, error="${failure}", error_description="${description}"`
    if (message.method === 'tools/call' && !req.headers.authorization) {
      return respond(res, 200, { jsonrpc: '2.0', id: message.id, result: { isError: true,
        content: [{ type: 'text', text: description }], _meta: { 'mcp/www_authenticate': [header] } } },
      { 'WWW-Authenticate': header })
    }
    return respond(res, failure === 'insufficient_scope' ? 403 : 401,
      { error: description }, { 'WWW-Authenticate': header })
  }

  return { requestAccess, mcpAccess: { scope: canvasScope, authorize } }
}

async function main(env) {
  const connection = pluginConnection(env.CANVAS_PUBLIC_ORIGIN)
  const database = required(env, 'CANVAS_DATABASE')
  if (!isAbsolute(database)) throw new Error('CANVAS_DATABASE 须指向独立数据目录中的绝对文件路径。')
  const port = Number(env.CANVAS_PORT ?? 4328)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('CANVAS_PORT 无效。')
  const access = authorization(env, connection)
  const server = createWorkbench({ database, seed: projectDocument({ id: 'canvas', title: '研究画布' }),
    canvasOrigin: connection.origin, ...access })
  function stop() {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    void server.shutdown().catch(error => { console.error(error.message); process.exitCode = 1 })
  }
  process.title = 'Agentlivecanvas'
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    console.log(`CollaborativeCanvas ${server.address().port} ${connection.origin}`)
  } catch (error) { stop(); throw error }
}

main(process.env).catch(error => { console.error(error.message); process.exitCode = 1 })
