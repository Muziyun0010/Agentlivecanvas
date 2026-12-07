import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { CollaborationError } from './server-collaboration.mjs'

const pickerCommand = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.ShowInTaskbar = $false
$owner.TopMost = $true
$owner.Opacity = 0
$picker = New-Object System.Windows.Forms.FolderBrowserDialog
$picker.Description = '请选择要绑定到 Agentlivecanvas 的本机文件夹'
$picker.ShowNewFolderButton = $false
try {
  $owner.Show()
  if ($picker.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Write((ConvertTo-Json -InputObject $picker.SelectedPath -Compress))
  } else {
    [Console]::Write('null')
  }
} finally {
  $picker.Dispose()
  $owner.Dispose()
}
`

function unavailable() {
  return new CollaborationError(503, '无法打开本机文件夹选择器。也可输入文件夹绝对路径。')
}

function windowsDirectory(signal, trackChild) {
  if (process.platform !== 'win32' || !process.env.SystemRoot) throw unavailable()
  const deadline = AbortSignal.timeout(120_000)
  const executable = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const command = Buffer.from(pickerCommand, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', command], {
      windowsHide: true, signal: AbortSignal.any([signal, deadline]), stdio: ['ignore', 'pipe', 'ignore'],
    })
    trackChild?.('directory-picker', child)
    const output = []
    let size = 0, failure = false
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size <= 8192) output.push(chunk)
      else { failure = true; child.kill() }
    })
    child.once('error', () => { failure = true })
    child.once('close', code => {
      if (signal.aborted) return reject(signal.reason)
      if (deadline.aborted) return reject(new CollaborationError(503, '目录选择超时，可以重新选择文件夹。'))
      if (failure || code !== 0) return reject(unavailable())
      try {
        const result = JSON.parse(Buffer.concat(output).toString('utf8'))
        if (result !== null && typeof result !== 'string') throw unavailable()
        resolve(result)
      } catch { reject(unavailable()) }
    })
  })
}

function exclusivePicker(select) {
  let open = false
  return async (signal, trackChild) => {
    signal.throwIfAborted()
    if (open) throw new CollaborationError(409, '本机已打开一个文件夹选择器，请先完成或取消。')
    open = true
    try { return await select(signal, trackChild) }
    finally { open = false }
  }
}

const selectWindowsDirectory = exclusivePicker(windowsDirectory)
export function localDirectoryPicker(select, trackChild) {
  const pick = select ? exclusivePicker(select) : selectWindowsDirectory
  return signal => pick(signal, trackChild)
}
