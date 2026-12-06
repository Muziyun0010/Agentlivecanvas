import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const canvasScope = 'canvas:access'

export function httpsUrl(value, label) {
  const url = URL.parse(value ?? '')
  if (url?.protocol !== 'https:' || url.username || url.password || url.hash || url.search) {
    throw new Error(`${label} 须为 HTTPS 地址，且不含账号、查询参数或片段。`)
  }
  return url
}

export function pluginConnection(value) {
  const url = httpsUrl(value, 'CANVAS_PUBLIC_ORIGIN')
  if (url.pathname !== '/' || url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]') {
    throw new Error('CANVAS_PUBLIC_ORIGIN 须为可从 ChatGPT 和 Codex 访问的 HTTPS 站点根地址。')
  }
  return { origin: url.origin, host: url.host, resource: `${url.origin}/mcp`,
    metadata: `${url.origin}/.well-known/oauth-protected-resource/mcp` }
}

export function connectionManifest(publicOrigin, clientMode = 'dcr') {
  if (!['dcr', 'cimd'].includes(clientMode)) throw new Error('OAuth 客户端注册方式须为 dcr 或 cimd。')
  return {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: {
      agentlivecanvas: {
        type: 'streamable-http', url: pluginConnection(publicOrigin).resource,
        extensions: { 'com.openai': { auth: { type: 'oauth', client: { mode: clientMode }, defaultScopes: [canvasScope] } } },
      },
    },
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { console.log(JSON.stringify(connectionManifest(process.argv[2], process.argv[3]), null, 2)) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
