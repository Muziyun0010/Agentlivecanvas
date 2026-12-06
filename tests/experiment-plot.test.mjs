import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { captureExperiment, formatExperimentFile, readExperimentFile, validateExperiment, validateExperimentRun } from '../src/experiment.mjs'
import { experimentPlotPoints, nearestPlotSample } from '../src/experiment-plot.mjs'

const readDefinition = async name => readExperimentFile(await readFile(new URL(`../examples/${name}.experiment.json`, import.meta.url), 'utf8'))

test('portable plots retain only references to output series in their replayable definition', async () => {
  const definition = await readDefinition('damped-phase')
  const events = [{ type: 'action', id: 'advance' }, { type: 'set', id: 'damping', value: .2 }, { type: 'action', id: 'advance' }]
  const parsed = readExperimentFile(formatExperimentFile(definition))
  assert.deepEqual(parsed, definition)
  const run = captureExperiment(parsed, events)
  assert.deepEqual(validateExperimentRun(JSON.parse(JSON.stringify(run))), run)
  const { displacement, speed, potential, kinetic } = Object.fromEntries(run.series.map(({ id, values }) => [id, values]))
  assert.notEqual(displacement[1], displacement[3])
  assert.notEqual(speed[0], speed[1])
  assert.notEqual(kinetic[0], kinetic[1])
  const { points } = experimentPlotPoints(undefined, [potential, kinetic])
  assert.equal(points[0].length, events.length + 1)
  assert.equal(points[0][2].x, points[1][2].x)
})

test('plot schema rejects invalid coordinates, incompatible units and unsupported customization', async () => {
  const definition = await readDefinition('damped-phase')
  const scatter = definition.ui.items.find(item => item.geometry === 'scatter')
  const withPlot = plot => ({ ...definition, ui: { layout: 'stack', items: [plot] } })
  assert.equal(validateExperiment(withPlot(scatter)).ui.items.length, 1)
  assert.throws(() => validateExperiment(withPlot({ ...scatter, geometry: 'canvas' })), /line 或 scatter/)
  assert.throws(() => validateExperiment(withPlot({ ...scatter, id: '<script>' })), /图表 ID/)
  assert.throws(() => validateExperiment(withPlot({ ...scatter, x: 'missing' })), /横轴须引用标量/)
  assert.throws(() => validateExperiment(withPlot({ ...scatter, series: ['speed', 'speed'] })), /互不重复的标量/)
  assert.throws(() => validateExperiment(withPlot({ ...scatter, series: ['speed', 'potential'] })), /相同单位/)
  assert.throws(() => validateExperiment(withPlot({ ...scatter, series: Array(1) })), /互不重复的标量/)
  assert.throws(() => validateExperiment(withPlot({ ...scatter, onClick: 'network()' })), /未知字段 onClick/)
  const ring = await readDefinition('activity-ring')
  assert.throws(() => validateExperiment({ ...ring, ui: { layout: 'stack', items: [
    { ...scatter, x: 'units', series: ['total'] },
  ] } }), /横轴须引用标量/)
  assert.throws(() => validateExperiment({ ...ring, ui: { layout: 'stack', items: [
    { ...scatter, x: 'total', series: ['units'] },
  ] } }), /互不重复的标量/)
})

test('plot coordinates stay finite for extreme output ranges and stable for flat or repeated samples', () => {
  const limit = Number.MAX_VALUE
  const { points } = experimentPlotPoints([limit, -limit, 0], [[-limit, limit, 0], [limit, 0, -limit]])
  assert.deepEqual(points[0], [{ x: 316, y: 71 }, { x: 4, y: 5 }, { x: 160, y: 38 }])
  assert.deepEqual(experimentPlotPoints(undefined, [[2]]).points, [[{ x: 160, y: 38 }]])
  const overlap = experimentPlotPoints([4, 4, 4], [[2, 2, 2]]).points
  assert.equal(nearestPlotSample(overlap, { x: 160, y: 38, scaleX: 1, scaleY: 1 }), 2)
  assert.equal(nearestPlotSample(points, { x: 4, y: 5, scaleX: 2, scaleY: 1 }), 1)
})
