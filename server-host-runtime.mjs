import { codexWorkspaces, connectCodexWorkspace } from './server-codex-setup.mjs'
import { localDirectoryPicker } from './server-local-directory.mjs'
import { createPdfAttachmentReader } from './server-local-pdf.mjs'
import { createLocalWorkerSupervisor } from './server-local-worker.mjs'
import { createRepositorySources, resolveRepositoryDirectory } from './server-repository-sources.mjs'
import { inspectLocalWorkerRuntime } from './server-worker-diagnostics.mjs'

export function createDesktopRuntime({ db, readProject, commit, transact, trackChild, signal }, {
  workerRuntimeDiagnostic, localWorkerOptions, selectDirectory,
} = {}) {
  const repositorySources = createRepositorySources(db, { readProject, commit, transact })
  const localWorkers = createLocalWorkerSupervisor({ ...localWorkerOptions, trackChild,
    isRepositoryCurrent: (projectId, repository) => repositorySources.attached(projectId)
      .some(row => row.id === repository.id && row.directory === repository.directory && row.bindingId === repository.bindingId) })
  return {
    repositorySources, localWorkers, codexWorkspaces, connectCodexWorkspace, resolveRepositoryDirectory,
    pickDirectory: localDirectoryPicker(selectDirectory, trackChild),
    readPdf: createPdfAttachmentReader({ trackChild, signal }),
    workerDiagnostic: workerRuntimeDiagnostic ?? (() => inspectLocalWorkerRuntime({
      inspectHooks: localWorkerOptions?.inspectHooks,
      inspectCodex: localWorkerOptions?.findCodex && (async () => Boolean(await localWorkerOptions.findCodex())),
    })),
  }
}
