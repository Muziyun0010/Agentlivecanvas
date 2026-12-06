import { fileURLToPath } from 'node:url'
import { buildWorkbenchUi } from './build-ui.mjs'

await buildWorkbenchUi(fileURLToPath(new URL('../dist/', import.meta.url)), { logLevel: 'info' })
