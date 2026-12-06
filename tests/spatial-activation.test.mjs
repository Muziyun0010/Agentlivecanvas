import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { captureExperiment, readExperimentFile, validateExperimentRun } from '../src/experiment.mjs'

const definition = readExperimentFile(await readFile(new URL('../examples/spatial-activation.experiment.json', import.meta.url), 'utf8'))
const choose = (x, y) => ({ type: 'set-many', values: { x, y } })
const stimulate = { type: 'action', id: 'stimulate' }
const advance = { type: 'action', id: 'advance' }

test('the portable spatial example records one sample per location and does not wrap around the boundary', () => {
  const run = captureExperiment(definition, [choose(0, 0), stimulate, advance])
  const { values } = run.series.find(output => output.id === 'field')
  assert.equal(values.length, 4)
  assert.deepEqual(values[1], values[0])
  assert.equal(values[2][0], .8)
  assert.deepEqual(values[3].flatMap((level, index) => level > 0 ? [index] : []), [0, 1, 8])
  const total = run.series.find(output => output.id === 'total').values.at(-1)
  assert.ok(Math.abs(total - .8 * .97) < 1e-12)
  assert.strictEqual(validateExperimentRun(run), run)
})

test('identical current inputs can be reached with two distinct stimulation histories', () => {
  const corner = captureExperiment(definition, [choose(0, 0), stimulate, advance, choose(3, 3)])
  const center = captureExperiment(definition, [choose(3, 4), stimulate, advance, choose(3, 3)])
  assert.deepEqual(corner.inputs, center.inputs)
  const focused = run => run.series.find(output => output.id === 'selected').values.at(-1)
  assert.equal(focused(corner), 0)
  assert.ok(focused(center) > 0)
  assert.strictEqual(validateExperimentRun(corner), corner)
  assert.strictEqual(validateExperimentRun(center), center)
})
