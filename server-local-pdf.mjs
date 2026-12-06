import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { existsSync } from 'node:fs'
import { delimiter, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { attachmentBytes, attachmentClosing, attachmentPageLength, attachmentPageOutside } from './server-attachment-text.mjs'
import { CollaborationError } from './server-collaboration.mjs'

const pdfOutputLimit = 192 * 1024
const pdfTimeout = 7_000
const pdfExtractor = fileURLToPath(new URL('./scripts/read-pdf-page.py', import.meta.url))

export function installedPdfPython(env = process.env) {
  const configured = env.WORKBENCH_PDF_PYTHON
  if (configured) return isAbsolute(configured) && existsSync(configured) ? configured : null
  if (process.platform !== 'win32') return null
  const trustedRuntime = /^[a-z]:[\\/]Program Files[\\/]WindowsApps[\\/]OpenAI\.CodexPrimaryRuntime\.[^\\/]+[\\/]dependencies[\\/]node[\\/]bin[\\/]?$/i
  for (const entry of (env.PATH ?? '').split(delimiter)) {
    if (!trustedRuntime.test(entry)) continue
    const python = resolve(entry, '..', '..', 'python', 'python.exe')
    if (existsSync(python)) return python
  }
  return null
}

function extractPdfPage(python, bytes, page, trackChild, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', '-B', pdfExtractor, String(page), String(attachmentPageLength)], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    })
    trackChild?.('pdf-reader', child)
    const output = []
    let size = 0
    let error
    function stop(reason) {
      error ??= reason
      child.kill('SIGKILL')
    }
    const timeout = setTimeout(() => stop(new CollaborationError(422, 'PDF 单页读取超时，可下载原附件。')), pdfTimeout)
    const abort = signal && addAbortListener(signal, () => stop(attachmentClosing()))
    child.once('error', () => { error ??= new CollaborationError(503, '本机 PDF 文字提取器不可用。') })
    child.stdin.on('error', () => {})
    child.stdout.on('data', buffer => {
      if (error) return
      size += buffer.length
      if (size > pdfOutputLimit) stop(new CollaborationError(422, 'PDF 页面文字超过读取上限。'))
      else output.push(buffer)
    })
    child.once('close', code => {
      clearTimeout(timeout)
      abort?.[Symbol.dispose]()
      if (error) return reject(error)
      if (code === 3) return reject(attachmentPageOutside())
      if (code === 4) return reject(new CollaborationError(503, '本机 PDF 文字提取器不可用。'))
      if (code === 5) return reject(new CollaborationError(422, '无法读取受密码保护的 PDF。'))
      if (code !== 0) return reject(new CollaborationError(422, '无法读取此 PDF 的页面文字。'))
      try {
        const result = JSON.parse(Buffer.concat(output, size).toString('utf8'))
        resolve({ kind: 'pdf', page, ...result })
      } catch {
        reject(new CollaborationError(422, '无法读取此 PDF 的页面文字。'))
      }
    })
    child.stdin.end(bytes)
  })
}

export function createPdfAttachmentReader({ python = installedPdfPython(), trackChild, signal } = {}) {
  let running = 0
  return async (asset, page) => {
    const bytes = attachmentBytes(asset, signal)
    if (!/%PDF-\d\.\d/.test(bytes.subarray(0, 1024).toString('latin1'))) {
      throw new CollaborationError(422, '此附件没有有效的 PDF 文件头。')
    }
    if (!python) throw new CollaborationError(503, '本机 PDF 文字提取器不可用。')
    if (running >= 2) throw new CollaborationError(429, '正在读取其他 PDF，请稍后重试。')
    running += 1
    try {
      return await extractPdfPage(python, bytes, page, trackChild, signal)
    } finally {
      running -= 1
    }
  }
}
