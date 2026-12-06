import { lookup as dnsLookup } from 'node:dns/promises'
import { addAbortListener } from 'node:events'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { CollaborationError } from './server-collaboration.mjs'
import { webUrl } from './src/research-markdown.mjs'

const byteLimit = 1024 * 1024
const redirectLimit = 4
const reserved = new BlockList()
for (const [network, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) {
  reserved.addSubnet(network, prefix)
}
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  reserved.addSubnet(network, prefix, 'ipv6')
}
const ipv6Unicast = new BlockList()
ipv6Unicast.addSubnet('2000::', 3, 'ipv6')

function publicAddress(address, family) {
  if (isIP(address) !== family) return false
  if (family === 4) return !reserved.check(address)
  return ipv6Unicast.check(address, 'ipv6') && !reserved.check(address, 'ipv6')
}

function checkedUrl(value) {
  const valid = webUrl(value)
  const url = valid && new URL(valid)
  if (!url || url.port || url.href.length > 2048) throw new CollaborationError(400, '网页阅读只支持标准端口的公开 HTTP 或 HTTPS 地址。')
  return url
}

async function targetAddress(url, lookup, signal) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const family = isIP(hostname)
  const addresses = family ? [{ address: hostname, family }] : await new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const abort = addAbortListener(signal, () => reject(signal.reason))
    Promise.resolve().then(() => lookup(hostname, { all: true })).then(resolve, reject).finally(() => abort[Symbol.dispose]())
  })
  if (!addresses.length || addresses.some(({ address, family }) => !publicAddress(address, family))) {
    throw new CollaborationError(400, '工作台只读取公开网页。')
  }
  return addresses.find(row => row.family === 4) ?? addresses[0]
}

function openResponse(url, { address, family }, signal) {
  const get = url.protocol === 'https:' ? httpsGet : httpGet
  return new Promise((resolve, reject) => {
    const request = get(url, { agent: false, autoSelectFamily: false, signal,
      lookup: (_hostname, _options, callback) => callback(null, address, family),
      headers: { Accept: 'text/html, text/plain, text/markdown', 'Accept-Encoding': 'identity' },
    }, resolve)
    request.once('error', reject)
  })
}

async function readPage(response, url) {
  const type = response.headers['content-type'] ?? ''
  const mime = type.split(';')[0].trim().toLowerCase()
  const format = ['text/html', 'application/xhtml+xml'].includes(mime) ? 'html'
    : ['text/plain', 'text/markdown'].includes(mime) ? 'text' : null
  if (!format || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
    throw new CollaborationError(415, '此地址没有可在工作台阅读的网页文字。')
  }
  if (Number(response.headers['content-length']) > byteLimit) throw new CollaborationError(413, '网页超过 1 MiB，请打开原网页阅读。')
  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > byteLimit) throw new CollaborationError(413, '网页超过 1 MiB，请打开原网页阅读。')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks, size)
  const declared = /;\s*charset\s*=\s*["']?([\w.-]+)/i.exec(type)?.[1]
  const meta = format === 'html' && /<meta\b[^>]{0,512}\bcharset\s*=\s*["']?([\w.-]+)/i.exec(bytes.toString('latin1', 0, 4096))?.[1]
  let decoder
  try { decoder = new TextDecoder(declared || meta || 'utf-8') }
  catch { throw new CollaborationError(422, '网页声明的文字编码无法读取。') }
  return { format, text: decoder.decode(bytes), url: url.href, accessedAt: new Date().toISOString() }
}

export function createWebAttachmentReader({ signal: shutdown, lookup = dnsLookup, open = openResponse } = {}) {
  let running = 0
  return async (value, cancelled) => {
    let url = checkedUrl(value)
    if (running >= 3) throw new CollaborationError(429, '正在读取其他网页，请稍后重试。')
    const deadline = AbortSignal.timeout(7_000)
    const signal = AbortSignal.any([deadline, shutdown, cancelled].filter(Boolean))
    running += 1
    try {
      for (let redirects = 0; redirects <= redirectLimit; redirects += 1) {
        signal.throwIfAborted()
        const address = await targetAddress(url, lookup, signal)
        const response = await open(url, address, signal)
        try {
          const status = response.statusCode
          if (status >= 200 && status < 300) return await readPage(response, url)
          const location = response.headers.location
          if (![301, 302, 303, 307, 308].includes(status) || !location || redirects === redirectLimit) {
            throw new CollaborationError(422, '无法读取网页，请在浏览器里打开原地址。')
          }
          const next = URL.parse(location, url)
          url = checkedUrl(next?.href)
        } finally { response.destroy() }
      }
    } catch (error) {
      if (deadline.aborted) throw new CollaborationError(504, '网页读取超时。')
      if (shutdown?.aborted) throw new CollaborationError(503, '工作台正在退出。')
      if (error instanceof CollaborationError) throw error
      throw new CollaborationError(422, '无法读取网页，请在浏览器里打开原地址。')
    } finally { running -= 1 }
  }
}
