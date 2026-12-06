import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { harnessRendering } from './harness-rendering.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

export async function buildWorkbenchUi(directory, { logLevel = 'silent' } = {}) {
  const { outputFiles, metafile } = await build({
    absWorkingDir: root,
    entryPoints: { app: 'src/main.jsx', 'experiment-worker': 'src/experiment-worker.mjs' },
    outdir: directory,
    bundle: true,
    write: false,
    metafile: true,
    plugins: [harnessRendering],
    jsx: 'automatic',
    format: 'esm',
    target: 'es2022',
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel,
  })
  // Pin the client and its worker to the same asset version, including for an installed PWA.
  const outputs = new Map(outputFiles.map(file => [basename(file.path), file.contents]))
  const hash = createHash('sha256')
  for (const file of ['app.js', 'app.css', 'experiment-worker.js']) hash.update(outputs.get(file))
  const buildId = hash.digest('hex').slice(0, 8)
  const html = (await readFile(join(root, 'index.html'), 'utf8'))
    .replace('href="/app.css"', `href="/app.css?v=${buildId}"`)
    .replace('src="/app.js"', `src="/app.js?v=${buildId}"`)
  await mkdir(directory, { recursive: true })
  for (const file of outputFiles) await writeFile(file.path, file.contents)
  await writeFile(join(directory, 'index.html'), html)
  if (logLevel === 'info') console.log('UI build:', buildId)
  return metafile
}
