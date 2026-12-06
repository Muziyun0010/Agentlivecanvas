const maxSteps = 240
const maxTerms = 256
const maxDepth = 24
const maxFoldIterations = 512
const maxEvaluationVisits = 200_000
const maxVectorLength = 128
const maxRecordedCells = 32_768
const maxSourceLength = 32_768
const symbolPattern = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/
const numberPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const approximateMath = new Set(['pow', 'sqrt', 'exp', 'log', 'sin', 'cos'])
export const experimentFileLimit = 128 * 1024
export const experimentEventLimit = 240

const operators = new Map([
  ['+', [2, (a, b) => a + b]], ['-', [2, (a, b) => a - b]],
  ['*', [2, (a, b) => a * b]], ['/', [2, (a, b) => a / b]],
  ['%', [2, (a, b) => a % b]], ['pow', [2, Math.pow]],
  ['min', [2, Math.min]], ['max', [2, Math.max]],
  ['<', [2, (a, b) => Number(a < b)]], ['<=', [2, (a, b) => Number(a <= b)]],
  ['>', [2, (a, b) => Number(a > b)]], ['>=', [2, (a, b) => Number(a >= b)]],
  ['=', [2, (a, b) => Number(a === b)]],
  ['abs', [1, Math.abs]], ['floor', [1, Math.floor]], ['ceil', [1, Math.ceil]],
  ['sqrt', [1, Math.sqrt]], ['exp', [1, Math.exp]], ['log', [1, Math.log]],
  ['sin', [1, Math.sin]], ['cos', [1, Math.cos]],
])

export const defaultExperiment = {
  version: 1,
  parameters: [
    { id: 'retention', label: '保留系数', min: 0, max: 1, step: 0.02, default: 0.8 },
    { id: 'stimulus', label: '刺激强度', min: 0, max: 2, step: 0.1, default: 1 },
  ],
  steps: 48,
  states: [
    { id: 'activity', initial: 0,
      update: ['+', ['*', 'retention', 'activity'], ['if', ['<', 'step', 8], 'stimulus', 0]] },
  ],
  outputs: [{ id: 'activation', label: '活动强度', value: 'activity' }],
}

export class ExperimentError extends Error {}

export function isInteractiveExperiment(experiment) {
  return experiment?.version === 2 || experiment?.version === 3 || experiment?.version === 4
}

function expect(condition, message) {
  if (!condition) throw new ExperimentError(message)
}

function fields(value, allowed, context) {
  expect(value !== null && typeof value === 'object' && !Array.isArray(value), `${context}须为 JSON 对象。`)
  for (const key of Object.keys(value)) expect(allowed.includes(key), `${context}包含未知字段 ${key}。`)
}

function requireList(value, min, max, context) {
  expect(Array.isArray(value) && value.length >= min && value.length <= max, `${context}须有 ${min} 至 ${max} 项。`)
}

function validateLabel(label, max, context) {
  expect(typeof label === 'string' && label.trim().length > 0 && label.length <= max && !/[\r\n]/.test(label),
    `${context}须为 ${max} 字符以内的非空单行文本。`)
}

function addSymbol(entry, allowed, ids, context) {
  fields(entry, allowed, context)
  expect(typeof entry.id === 'string' && symbolPattern.test(entry.id), `${context} ID 无效。`)
  expect(!ids.has(entry.id), `${context} ID ${entry.id} 重复或已保留。`)
  ids.add(entry.id)
}

function vectorLength(length) {
  return Number.isInteger(length) && length >= 1 && length <= maxVectorLength
}

function readProgram(program) {
  fields(program, ['language', 'source'], '组件程序')
  const { language, source } = program
  expect(language === 'workbench/1', '组件程序语言须为 workbench/1。')
  expect(typeof source === 'string' && source.length <= maxSourceLength && new TextEncoder().encode(source).byteLength <= maxSourceLength,
    '组件源码须在 32 KiB 以内。')
  const tokens = source.replace(/;[^\r\n]*/g, '').match(/[()]|[^\s()]+/g) ?? []
  expect(tokens.length <= 2048, '组件源码超出词元上限。')
  let index = 0
  function read(depth) {
    expect(depth <= maxDepth + 4, '组件源码嵌套过深。')
    const token = tokens[index++]
    expect(token !== undefined && token !== ')', '组件源码括号不匹配。')
    if (token === '(') {
      const form = []
      while (tokens[index] !== ')') form.push(read(depth + 1))
      index += 1
      return form
    }
    return numberPattern.test(token) ? Number(token) : token
  }
  const forms = []
  while (index < tokens.length) forms.push(read(0))
  return forms
}

function expandProgram(definition) {
  const declarations = new Map([['state', new Map()], ['fn', new Map()], ['action', new Map()], ['output', new Map()]])
  for (const form of readProgram(definition.program)) {
    expect(Array.isArray(form), '组件源码需要带括号的声明。')
    const [type, id, ...parts] = form
    const declarationsForType = declarations.get(type)
    expect(declarationsForType && typeof id === 'string' && symbolPattern.test(id) && !declarationsForType.has(id),
      '组件程序声明类型无效、ID 无效或重复。')
    if (type === 'action') {
      const stateIds = new Set()
      const updates = parts.map(update => {
        expect(Array.isArray(update) && update.length === 2 && typeof update[0] === 'string' &&
          symbolPattern.test(update[0]) && !stateIds.has(update[0]), `动作 ${id} 的状态更新无效或重复。`)
        stateIds.add(update[0])
        return update
      })
      declarationsForType.set(id, { update: Object.fromEntries(updates) })
    } else if (type === 'fn') {
      expect(parts.length === 2, `函数 ${id} 需要参数列表和公式体。`)
      declarationsForType.set(id, { id, args: parts[0], body: parts[1] })
    } else {
      expect(parts.length === 1 || (parts.length === 2 && vectorLength(parts[0])),
        `声明 ${id} 需要公式，或长度 1 至 ${maxVectorLength} 的向量及公式。`)
      declarationsForType.set(id, { id, ...(parts.length === 2 ? { length: parts[0] } : {}),
        [type === 'state' ? 'initial' : 'value']: parts.at(-1) })
    }
  }
  function attachMetadata(items, type, allowed, min, max) {
    requireList(items, min, max, type === 'action' ? '组件动作' : '实验输出')
    const bodies = declarations.get(type)
    expect(bodies.size === items.length, '组件源码中的动作和输出须与界面声明一一对应。')
    return items.map(item => {
      fields(item, allowed, '组件界面声明')
      expect(bodies.has(item.id), `组件源码缺少 ${typeof item.id === 'string' ? item.id : ''} 声明。`)
      return { ...item, ...bodies.get(item.id) }
    })
  }
  return {
    states: [...declarations.get('state').values()],
    functions: [...declarations.get('fn').values()],
    actions: attachMetadata(definition.actions, 'action', ['id', 'label'], 0, 12),
    outputs: attachMetadata(definition.outputs, 'output', ['id', 'label', 'unit'], 1, 4),
  }
}

function compareSymbol(left, right) {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

export function canonicalExperimentJson(value) {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
  })
}

export function experimentComputation(definition) {
  const { version, parameters } = definition
  const { states, functions, actions, outputs } = version === 4 ? expandProgram(definition) : definition
  return {
    version, states, functions: [...(functions ?? [])].sort(compareSymbol),
    parameters: parameters.map(({ id }) => id).sort(),
    actions: actions?.map(({ id, update }) => ({ id, update })).sort(compareSymbol),
    outputs: outputs.map(({ id, length, value }) => ({ id, length, value })).sort(compareSymbol),
  }
}

export function experimentConditions({ definition, events, inputs }) {
  const interactive = isInteractiveExperiment(definition)
  return {
    mode: interactive ? 'interactive' : 'timed', steps: definition.steps,
    events: interactive ? events : [],
    initial: Object.fromEntries(definition.parameters.map(({ id, default: initial }) => [id, interactive ? initial : inputs[id]])),
  }
}

function numberValue(value) {
  expect(Number.isFinite(value), '此处需要有限数值。')
  return value
}

function vectorValue(value) {
  expect(Array.isArray(value), '此处需要数值向量。')
  return value
}

function checkShape(value, length, id) {
  if (length === undefined) return numberValue(value)
  expect(Array.isArray(value) && value.length === length, `${id} 需要长度为 ${length} 的数值向量。`)
  return value
}

// Unsigned integer mixing, with no external entropy or mutable global state.
function seededValue(seed, index) {
  expect([seed, index].every(value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff),
    'random 需要 32 位无符号整数种子和索引。')
  let bits = (seed ^ Math.imul(index + 1, 0x9e3779b9)) >>> 0
  bits = Math.imul(bits ^ (bits >>> 16), 0x21f0aaad)
  bits = Math.imul(bits ^ (bits >>> 15), 0x735a2d97)
  return ((bits ^ (bits >>> 15)) >>> 0) / 0x100000000
}

function validatePresentation(presentation, outputs, interactive) {
  if (presentation === undefined) return
  const fieldsForVersion = interactive ? ['name', 'instructions'] : ['name', 'instructions', 'view', 'defaultOutput']
  fields(presentation, fieldsForVersion, '实验展示')
  if (presentation.name !== undefined) validateLabel(presentation.name, 80, '实验组件名称')
  if (presentation.instructions !== undefined) {
    const { instructions } = presentation
    expect(typeof instructions === 'string' && instructions.trim() && instructions.length <= 360,
      '实验操作说明须为 360 字符以内的非空文本。')
  }
  if (interactive) return
  const view = presentation.view === undefined ? 'trace' : presentation.view
  expect(['trace', 'table', 'summary'].includes(view), '实验结果视图无效。')
  if (presentation.defaultOutput !== undefined) {
    expect(view === 'trace' && outputs.some(output => output.id === presentation.defaultOutput),
      '默认输出须引用轨迹视图中的实验输出 ID。')
  }
}

function isZeroBasedIndex(parameter, length) {
  return parameter?.integer === true && parameter.min === 0 && parameter.max === length - 1 && parameter.step === 1
}

function validateWidgetField(item, parameters, vectors) {
  fields(item, ['type', 'id', 'wide', 'columns', 'select', 'range'], '组件空间场')
  const output = vectors.find(entry => entry.id === item.id)
  const { columns, select, range } = item
  const rows = Number.isInteger(columns) && columns >= 2 ? output?.length / columns : null
  expect(Number.isInteger(rows) && rows >= 2,
    '空间场须引用向量输出，且列数须将分量分成至少两行和两列。')
  if (range !== undefined) {
    requireList(range, 2, 2, '空间场色阶范围')
    const [min, max] = range
    expect(Number.isFinite(min) && Number.isFinite(max) && min < max && Number.isFinite(max - min),
      '空间场色阶范围须为两个有限的递增数值，且差值有限。')
  }
  if (select === undefined) return
  fields(select, ['x', 'y'], '空间场坐标绑定')
  const x = parameters.find(entry => entry.id === select.x)
  const y = parameters.find(entry => entry.id === select.y)
  expect(x !== y && isZeroBasedIndex(x, columns) && isZeroBasedIndex(y, rows),
    '空间场须绑定两个不同的整数坐标参数，范围从 0 到对应轴长度减 1，步进为 1。')
}

function validateWidgetUi(ui, parameters, actions, outputs, sourceProgram) {
  fields(ui, ['layout', 'items'], '组件布局')
  expect(['stack', 'grid'].includes(ui.layout), '组件布局须为 stack 或 grid。')
  requireList(ui.items, 1, 24, '组件界面元素')
  const scalar = outputs.filter(output => output.length === undefined)
  const vectors = outputs.filter(output => output.length !== undefined)
  const groups = new Map([['parameter', parameters], ['action', actions], ['readout', scalar], ['trace', scalar], ['vector', vectors]])
  const refs = new Set()
  let showsResult = false
  for (const item of ui.items) {
    if (item?.type === 'plot') validateWidgetPlot(item, scalar)
    else if (item?.type === 'field' && sourceProgram) validateWidgetField(item, parameters, vectors)
    else {
      fields(item, item?.type === 'vector' ? ['type', 'id', 'wide', 'select'] : ['type', 'id', 'wide'], '组件界面元素')
      const output = groups.get(item.type)?.find(entry => entry.id === item.id)
      expect(output, '界面元素须引用已定义的参数、动作或输出。')
      if (item.select !== undefined) {
        const parameter = parameters.find(entry => entry.id === item.select)
        expect(isZeroBasedIndex(parameter, output.length),
          '向量选择须绑定步进为 1、范围为 0 至分量数减 1 的整数参数。')
      }
    }
    expect(item.wide === undefined || typeof item.wide === 'boolean', '界面元素的 wide 须为布尔值。')
    const key = `${item.type}:${item.id}`
    expect(!refs.has(key), `组件界面重复引用 ${item.id}。`)
    refs.add(key)
    if (['readout', 'trace', 'vector', 'plot', 'field'].includes(item.type)) showsResult = true
  }
  expect(showsResult, '组件至少需要一个读数或图表。')
}

function validateWidgetPlot(item, outputs) {
  fields(item, ['type', 'id', 'wide', 'label', 'geometry', 'x', 'series'], '组件图表')
  expect(typeof item.id === 'string' && symbolPattern.test(item.id), '组件图表 ID 无效。')
  if (item.label !== undefined) validateLabel(item.label, 60, '组件图表名称')
  expect(['line', 'scatter'].includes(item.geometry), '组件图表几何须为 line 或 scatter。')
  const byId = new Map(outputs.map(output => [output.id, output]))
  expect(item.x === undefined || byId.has(item.x), '组件图表横轴须引用标量输出。')
  requireList(item.series, 1, 4, '组件图表纵轴序列')
  const series = Array.from(item.series, id => byId.get(id))
  expect(series.every(Boolean) && new Set(item.series).size === item.series.length, '组件图表纵轴须引用互不重复的标量输出。')
  expect(series.every(output => output.unit === series[0].unit), '并列纵轴序列须使用相同单位。')
}

function compileExperiment(definition) {
  const commonFields = ['version', 'parameters', 'outputs', 'presentation']
  const interactive = isInteractiveExperiment(definition)
  const sourceProgram = definition?.version === 4
  const programmable = sourceProgram || definition?.version === 3
  if (interactive) commonFields.push('actions', 'ui')
  else commonFields.push('steps')
  if (sourceProgram) commonFields.push('program')
  else {
    commonFields.push('states')
    if (programmable) commonFields.push('functions')
  }
  fields(definition, commonFields, '实验定义')
  const { version, parameters, steps } = definition
  expect(version === 1 || interactive, '实验定义版本无效。')
  const { states, actions, outputs, functions: declaredFunctions } = sourceProgram ? expandProgram(definition) : definition
  if (!interactive) expect(Number.isInteger(steps) && steps >= 1 && steps <= maxSteps, `实验步数须为 1 至 ${maxSteps}。`)
  requireList(parameters, 0, 12, '实验参数')
  requireList(states, 0, 12, '实验状态')
  requireList(outputs, 1, 4, '实验输出')
  const ids = new Set(['step'])
  for (const parameter of parameters) {
    addSymbol(parameter, ['id', 'label', 'min', 'max', 'step', 'default', 'integer'], ids, '参数')
    const { min, max, step, default: initial, label, integer } = parameter
    validateLabel(label, 60, '参数名称')
    expect(integer === undefined || typeof integer === 'boolean', `参数 ${parameter.id} 的 integer 须为布尔值。`)
    expect([min, max, step, initial].every(Number.isFinite), `参数 ${parameter.id} 需要有限数值。`)
    expect(!integer || [min, max, step, initial].every(Number.isSafeInteger), `参数 ${parameter.id} 的范围、步进和默认值须为整数。`)
    const range = max - min
    expect(Number.isFinite(range) && min < max && step > 0 && step <= range,
      `参数 ${parameter.id} 的范围或步进无效。`)
    expect(initial >= min && initial <= max, `参数 ${parameter.id} 的默认值超出范围。`)
  }
  const inputSymbols = new Set(parameters.map(param => param.id))
  for (const state of states) addSymbol(state, sourceProgram ? ['id', 'initial', 'length']
    : interactive ? ['id', 'initial'] : ['id', 'initial', 'update'], ids, '状态')
  const modelSymbols = new Set(ids)
  for (const output of outputs) {
    addSymbol(output, sourceProgram ? ['id', 'label', 'value', 'unit', 'length'] : ['id', 'label', 'value', 'unit'], ids, '输出')
    validateLabel(output.label, 60, '输出名称')
    if (output.unit !== undefined) validateLabel(output.unit, 16, '输出单位')
  }
  if (interactive) {
    requireList(actions, 0, 12, '组件动作')
    const actionIds = new Set()
    const stateIds = states.map(state => state.id)
    for (const action of actions) {
      addSymbol(action, ['id', 'label', 'update'], actionIds, '动作')
      validateLabel(action.label, 60, '动作名称')
      fields(action.update, stateIds, '动作更新')
      expect(Object.keys(action.update).length > 0, `动作 ${action.id} 需要至少一项状态更新。`)
    }
    validateWidgetUi(definition.ui, parameters, actions, outputs, sourceProgram)
  }
  validatePresentation(definition.presentation, outputs, interactive)

  const functions = new Map()
  if (programmable && declaredFunctions !== undefined) {
    requireList(declaredFunctions, 0, 12, '组件函数')
    const functionIds = new Set()
    for (const fn of declaredFunctions) {
      addSymbol(fn, ['id', 'args', 'body'], functionIds, '函数')
      requireList(fn.args, 0, 8, `函数 ${fn.id} 的参数`)
      expect([...fn.args].every(arg => typeof arg === 'string' && symbolPattern.test(arg))
        && new Set(fn.args).size === fn.args.length, `函数 ${fn.id} 的参数名无效或重复。`)
      functions.set(fn.id, { args: fn.args, body: fn.body })
    }
  }

  let terms = 0
  const checking = new Set()
  function compileFunction(name) {
    const fn = functions.get(name)
    expect(fn, `未定义函数 ${typeof name === 'string' ? name : ''}。`)
    expect(!checking.has(name), `函数 ${name} 不能递归调用。`)
    if (!fn.evaluate) {
      checking.add(name)
      fn.evaluate = expression(fn.body, new Set(fn.args))
      checking.delete(name)
    }
    return fn
  }

  function expression(expr, available, depth = 0) {
    expect(++terms <= maxTerms && depth <= maxDepth, '实验公式超出复杂度上限。')
    const evaluate = compileExpression(expr, available, depth)
    if (!programmable) return evaluate
    return (environment, budget) => {
      expect(budget.remaining > 0, '实验计算超出本轮求值上限。')
      budget.remaining -= 1
      return evaluate(environment, budget)
    }
  }

  function compileExpression(expr, available, depth) {
    if (Number.isFinite(expr)) return () => expr
    if (typeof expr === 'string') {
      expect(available.has(expr), `无法在此公式中读取 ${expr}。`)
      return environment => environment[expr]
    }
    expect(Array.isArray(expr) && typeof expr[0] === 'string', '公式项须为有限数值、变量名或操作数组。')
    const name = expr[0]
    const operand = value => expression(value, available, depth + 1)
    if (name === 'if') {
      expect(expr.length === 4, 'if 需要条件、为真时的值、为假时的值。')
      const [condition, yes, no] = expr.slice(1).map(operand)
      return (environment, budget) => {
        const value = condition(environment, budget)
        if (sourceProgram) numberValue(value)
        return value ? yes(environment, budget) : no(environment, budget)
      }
    }
    if (programmable && name === 'let') {
      const [, id, value, body] = expr
      expect(expr.length === 4 && typeof id === 'string' && symbolPattern.test(id), 'let 需要有效的绑定名、值和公式体。')
      const initial = operand(value)
      const evaluate = expression(body, new Set([...available, id]), depth + 1)
      return (environment, budget) => {
        const scope = Object.create(environment)
        scope[id] = initial(environment, budget)
        return evaluate(scope, budget)
      }
    }
    if (programmable && name === 'fold') {
      const [, count, seed, indexName, valueName, body] = expr
      expect(expr.length === 6 && [indexName, valueName].every(id => typeof id === 'string' && symbolPattern.test(id))
        && indexName !== valueName, 'fold 需要次数、初始值、不同的索引与累积变量名及公式体。')
      const iterations = operand(count)
      const initial = operand(seed)
      const evaluate = expression(body, new Set([...available, indexName, valueName]), depth + 1)
      return (environment, budget) => {
        const count = iterations(environment, budget)
        expect(Number.isInteger(count) && count >= 0 && count <= maxFoldIterations,
          `fold 的迭代次数须为 0 至 ${maxFoldIterations} 的整数。`)
        const scope = Object.create(environment)
        let value = initial(environment, budget)
        const length = Array.isArray(value) ? value.length : undefined
        for (let index = 0; index < count; index++) {
          scope[indexName] = index
          scope[valueName] = value
          value = evaluate(scope, budget)
          if (sourceProgram) checkShape(value, length, 'fold 累积结果')
        }
        return value
      }
    }
    if (programmable && name === 'call') {
      const fn = compileFunction(expr[1])
      expect(expr.length === fn.args.length + 2, `函数 ${expr[1]} 的实参数量无效。`)
      const args = expr.slice(2).map(operand)
      return (environment, budget) => {
        const scope = Object.create(null)
        for (const [index, evaluate] of args.entries()) scope[fn.args[index]] = evaluate(environment, budget)
        return fn.evaluate(scope, budget)
      }
    }
    if (sourceProgram && name === 'generate') {
      const [, length, indexName, body] = expr
      expect(expr.length === 4 && typeof indexName === 'string' && symbolPattern.test(indexName),
        'generate 需要长度、索引变量名和数值公式。')
      const size = operand(length)
      const evaluate = expression(body, new Set([...available, indexName]), depth + 1)
      return (environment, budget) => {
        const length = size(environment, budget)
        expect(vectorLength(length), `向量长度须为 1 至 ${maxVectorLength} 的整数。`)
        const scope = Object.create(environment)
        return Array.from({ length }, (_, index) => {
          scope[indexName] = index
          return numberValue(evaluate(scope, budget))
        })
      }
    }
    if (sourceProgram && name === 'at') {
      expect(expr.length === 3, 'at 需要向量和索引。')
      const [readVector, readIndex] = expr.slice(1).map(operand)
      return (environment, budget) => {
        const values = vectorValue(readVector(environment, budget))
        const index = readIndex(environment, budget)
        expect(Number.isInteger(index) && index >= 0 && index < values.length, '向量索引超出范围。')
        return values[index]
      }
    }
    if (sourceProgram && name === 'length') {
      expect(expr.length === 2, 'length 需要一个向量。')
      const read = operand(expr[1])
      return (environment, budget) => vectorValue(read(environment, budget)).length
    }
    if (sourceProgram && name === 'random') {
      expect(expr.length === 3, 'random 需要种子和索引。')
      const [seed, index] = expr.slice(1).map(operand)
      return (environment, budget) => seededValue(seed(environment, budget), index(environment, budget))
    }
    const operator = operators.get(name)
    expect(operator && operator[0] === expr.length - 1 && (!sourceProgram || !approximateMath.has(name)),
      `操作 ${name} 或其参数个数无效。`)
    const args = expr.slice(1).map(operand)
    const operation = operator[1]
    return (environment, budget) => {
      const values = args.map(arg => arg(environment, budget))
      if (sourceProgram) values.forEach(numberValue)
      const value = operation(...values)
      expect(Number.isFinite(value), `操作 ${name} 产生了非有限数值。`)
      return value
    }
  }

  for (const name of functions.keys()) compileFunction(name)
  const lengths = new Map(states.map(state => [state.id, state.length]))
  return {
    version, interactive, programmable, sourceProgram, parameters, steps,
    states: states.map(state => ({ id: state.id, length: state.length, initial: expression(state.initial, inputSymbols),
      ...(interactive ? {} : { update: expression(state.update, modelSymbols) }) })),
    actions: interactive ? new Map(actions.map(action => [action.id, Object.entries(action.update)
      .map(([id, update]) => ({ id, length: lengths.get(id), evaluate: expression(update, modelSymbols) }))])) : undefined,
    outputs: outputs.map(output => ({ id: output.id, length: output.length, evaluate: expression(output.value, modelSymbols) })),
  }
}

export function validateExperiment(definition) {
  const compiled = compileExperiment(definition)
  if (compiled.interactive) replayWidget(compiled, [])
  return definition
}

export function readExperimentFile(source) {
  expect(typeof source === 'string' && source.length <= experimentFileLimit
    && new TextEncoder().encode(source).byteLength <= experimentFileLimit, '实验定义文件须小于 128 KiB。')
  let definition
  try { definition = JSON.parse(source.replace(/^\uFEFF/, '')) }
  catch { throw new ExperimentError('实验定义文件需要有效的 JSON。') }
  runExperiment(definition)
  return definition
}

export function formatExperimentFile(definition) {
  runExperiment(definition)
  return JSON.stringify(definition, null, 2) + '\n'
}

export function boundedExperimentParameter(parameter, value) {
  expect(Number.isFinite(value) && value >= parameter.min && value <= parameter.max,
    `参数 ${parameter.id} 超出范围。`)
  expect(!parameter.integer || Number.isSafeInteger(value), `参数 ${parameter.id} 须为整数。`)
  return value === 0 ? 0 : value
}

export function experimentEventParameters(event) {
  if (event.type === 'set') return [[event.id, event.value]]
  if (event.type === 'set-many') return Object.entries(event.values)
  return []
}

export function experimentEventWithParameter(event, id, value) {
  if (event.type === 'set' && event.id === id) return { ...event, value }
  if (event.type === 'set-many' && Object.hasOwn(event.values, id)) return { ...event, values: { ...event.values, [id]: value } }
  return event
}

function experimentInputs(parameters, input) {
  fields(input, parameters.map(param => param.id), '实验输入')
  return Object.fromEntries(parameters.map(parameter => {
    const value = Object.hasOwn(input, parameter.id) ? input[parameter.id] : parameter.default
    return [parameter.id, boundedExperimentParameter(parameter, value)]
  }))
}

function executeExperiment({ programmable, sourceProgram, states, outputs }, inputs, count, transition, timeUnit) {
  if (sourceProgram) {
    const cellsPerEvent = outputs.reduce((sum, output) => sum + (output.length ?? 1), 0)
    expect(cellsPerEvent * (count + 1) <= maxRecordedCells, '实验轨迹的数据量超出本轮记录上限。')
  }
  const series = outputs.map(({ id }) => ({ id, values: [] }))
  const budget = programmable ? { remaining: maxEvaluationVisits } : null
  let environment = Object.assign(Object.create(null), inputs, { step: 0 })
  for (let index = 0; index <= count; index++) {
    try {
      if (index === 0) {
        for (const state of states) {
          const value = state.initial(environment, budget)
          environment[state.id] = sourceProgram ? checkShape(value, state.length, state.id) : value
        }
      } else {
        environment = transition(environment, index, budget)
      }
      for (const [outputIndex, output] of outputs.entries()) {
        const value = output.evaluate(environment, budget)
        if (sourceProgram) checkShape(value, output.length, output.id)
        series[outputIndex].values.push(output.length === undefined ? normalizeValue(value) : value.map(normalizeValue))
      }
    } catch (error) {
      throw new ExperimentError(`第 ${index} ${timeUnit}：${error.message}`, { cause: error })
    }
  }
  return { inputs: Object.fromEntries(Object.keys(inputs).map(id => [id, environment[id]])), series }
}

function replayWidget(compiled, events) {
  requireList(events, 0, experimentEventLimit, '实验交互记录')
  const { parameters, actions, sourceProgram } = compiled
  const byId = new Map(parameters.map(parameter => [parameter.id, parameter]))
  const parameterIds = [...byId.keys()]
  const inputs = experimentInputs(parameters, {})
  return executeExperiment(compiled, inputs, events.length, (environment, index, budget) => {
    const event = events[index - 1]
    const type = event?.type
    fields(event, type === 'set-many' ? ['type', 'values'] : type === 'set' ? ['type', 'id', 'value'] : ['type', 'id'], '实验交互事件')
    const next = Object.assign(Object.create(null), environment, { step: index })
    if (type === 'set' || type === 'set-many') {
      if (type === 'set-many') {
        fields(event.values, parameterIds, '实验联合输入')
        const count = Object.keys(event.values).length
        expect(count >= 2 && count <= 12, '实验联合输入须包含 2 至 12 个不同的参数。')
      }
      for (const [id, value] of experimentEventParameters(event)) {
        const parameter = byId.get(id)
        expect(parameter, '实验交互事件引用了未知参数。')
        next[id] = boundedExperimentParameter(parameter, value)
      }
    } else {
      expect(type === 'action' && actions.has(event.id), '实验交互事件需要已定义的动作。')
      for (const { id, length, evaluate } of actions.get(event.id)) {
        const value = evaluate(environment, budget)
        next[id] = sourceProgram ? checkShape(value, length, id) : value
      }
    }
    return next
  }, '次交互')
}

export function runExperiment(definition, input) {
  const compiled = compileExperiment(definition)
  if (compiled.interactive) return replayWidget(compiled, input === undefined ? [] : input)
  const { parameters, steps, states } = compiled
  const inputs = experimentInputs(parameters, input === undefined ? {} : input)
  return executeExperiment(compiled, inputs, steps, (environment, index) => {
    const next = Object.assign(Object.create(null), inputs, { step: index })
    for (const state of states) next[state.id] = state.update(environment)
    return next
  }, '步')
}

export function captureExperiment(definition, input) {
  return archiveExperimentResult(definition, input, runExperiment(definition, input))
}

export function archiveExperimentResult(definition, input, { inputs, series }) {
  return {
    version: definition.version,
    recordedAt: new Date().toISOString(),
    definition: structuredClone(definition),
    ...(isInteractiveExperiment(definition) ? { events: structuredClone(input ?? []) } : {}),
    inputs, series,
  }
}

export function validateExperimentRun(run) {
  const interactive = isInteractiveExperiment(run)
  const commonFields = ['version', 'recordedAt', 'definition', 'inputs', 'series']
  fields(run, interactive ? [...commonFields, 'events'] : commonFields, '实验记录')
  expect((run.version === 1 || interactive) && run.version === run.definition?.version, '实验记录版本无效。')
  const timestamp = typeof run.recordedAt === 'string' && Date.parse(run.recordedAt)
  expect(Number.isFinite(timestamp) && new Date(timestamp).toISOString() === run.recordedAt, '实验记录时间无效。')
  expect(run.inputs !== undefined, '实验记录须提供完整输入。')
  if (interactive) requireList(run.events, 0, experimentEventLimit, '实验交互记录')
  const { inputs, series } = runExperiment(run.definition, interactive ? run.events : run.inputs)
  fields(run.inputs, Object.keys(inputs), '实验记录输入')
  expect(Object.keys(inputs).length === Object.keys(run.inputs).length, '实验记录须提供完整输入。')
  expect(Object.entries(inputs).every(([id, value]) => value === run.inputs[id]), '实验记录输入与事件回放不一致。')
  requireList(run.series, series.length, series.length, '实验记录输出')
  for (const [index, expected] of series.entries()) {
    const actual = run.series[index]
    fields(actual, ['id', 'values'], '实验记录输出')
    expect(actual.id === expected.id, '实验记录输出 ID 无效。')
    requireList(actual.values, expected.values.length, expected.values.length, '实验记录轨迹')
    expect(expected.values.every((value, at) => {
      const recorded = actual.values[at]
      if (run.version === 4) return Array.isArray(value)
        ? Array.isArray(recorded) && recorded.length === value.length && value.every((cell, index) => cell === recorded[index])
        : value === recorded
      return Number.isFinite(recorded) && Math.abs(recorded - value) <= 1e-10 * Math.max(1, Math.abs(value))
    }), `输出 ${expected.id} 无法由实验记录重现。`)
  }
  return run
}

function normalizeValue(value) {
  return value === 0 ? 0 : value
}

const numberFormat = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 5, useGrouping: false })
export const formatExperimentValue = value => value !== 0 && (Math.abs(value) < 0.0001 || Math.abs(value) >= 1e6)
  ? value.toExponential(4) : numberFormat.format(value)

export function experimentRunLength(run) {
  return isInteractiveExperiment(run) ? `交互 ${run.events.length} 次` : `运行 ${run.definition.steps} 步`
}

export function experimentEvidenceText(title, run) {
  const values = run.definition.outputs.map((output, index) => {
    const value = run.series[index].values.at(-1)
    const result = Array.isArray(value)
      ? `${value.length} 个分量，范围 ${formatExperimentValue(Math.min(...value))} 至 ${formatExperimentValue(Math.max(...value))}`
      : formatExperimentValue(value)
    return `${output.label} ${result}${output.unit ? ' ' + output.unit : ''}`
  })
  return `${title} · 实验记录\n${experimentRunLength(run)}。${values.join('，')}。`
}
