import { formatExperimentFile, readExperimentFile, runExperiment, validateExperiment } from './experiment.mjs'
import { rerunExperiment } from './experiment-workflow.mjs'

const operations = { run: runExperiment, rerun: rerunExperiment,
  import: readExperimentFile, export: formatExperimentFile, validate: validateExperiment }

globalThis.addEventListener('message', ({ data: { id, operation, args } }) => {
  try {
    if (!Object.hasOwn(operations, operation)) throw Error('未知的实验操作。')
    const value = operations[operation](...args)
    globalThis.postMessage({ id, value })
  } catch (error) {
    globalThis.postMessage({ id, error: error.message })
  }
})
