import assert from 'node:assert/strict'
import test from 'node:test'
import { repositoryExcerptAnchors } from '../src/repository-anchors.mjs'

const namesAndLines = (path, lines) => repositoryExcerptAnchors(path, lines.join('\n'), false)
  .map(({ symbol, startLine }) => [symbol, startLine])

test('reports actual Markdown line positions through CRLF, comments, fence length changes and a clipped final line', () => {
  const excerpt = [
    '\uFEFF# 引言 ###', '',
    '若干步骤', '---------',
    '\x60\x60\x60\x60 js title="demo"',
    '# 围栏内', '\x60\x60\x60', '# 短围栏后依然是代码', '\x60\x60\x60\x60', '',
    '<!--', '## 注释内文本', '-->', '',
    '~~~example', '### 围栏内的标题', '~~~~~', '  ## 结论', '## 截断',
  ].join('\r\n')
  assert.deepEqual(repositoryExcerptAnchors('docs/README.markdown', excerpt, true), [
    { type: 'heading', symbol: '引言', startLine: 1 },
    { type: 'heading', symbol: '若干步骤', startLine: 3, endLine: 4 },
    { type: 'heading', symbol: '结论', startLine: 18 },
  ])
  assert.deepEqual(namesAndLines('notes.md', ['    # 代码', '#无空格', '# 实际标题']), [['实际标题', 3]])
  assert.deepEqual(namesAndLines('notes.md', ['<pre>', '# HTML 文本', '</pre>', '# HTML 之后']), [['HTML 之后', 4]])
  assert.deepEqual(repositoryExcerptAnchors('notes.md', '# 最后一行\r', true),
    [{ type: 'heading', symbol: '最后一行', startLine: 1 }])
})

test('records conservative declarations and ignores multiline comments and common multiline strings', () => {
  assert.deepEqual(namesAndLines('src/engine.ts', [
    '// export function commented() {}', '/*', 'export class Commented {}', '*/',
    'const template = \x60', 'export function Template() {}', '\x60;',
    'export interface Engine {', '}', 'export async function* step(input: Engine) {', '}',
    'functionName(template)',
  ]), [['Engine', 8], ['step', 10]])
  assert.deepEqual(namesAndLines('worker.py', [
    '"""', 'def documented_example():', '"""',
    'class Worker:', '    async def run(self):', '        pass',
  ]), [['Worker', 4], ['run', 5]])
  assert.deepEqual(namesAndLines('worker.go', [
    'const sample = \x60', 'func Example() {}', '\x60',
    'type Worker struct {}', 'func (w *Worker) Run() {}',
  ]), [['Worker', 4], ['Run', 5]])
  assert.deepEqual(namesAndLines('worker.rs', [
    '/* outer /* nested */', 'pub trait Hidden {}', '*/',
    'const EXAMPLE: &str = r#"', 'pub struct Example;', '"#;',
    'const QUOTE: char = \'"\';',
    'pub(crate) async fn run() {}', 'pub type Work = u32;',
  ]), [['run', 8], ['Work', 9]])
  assert.deepEqual(namesAndLines('Worker.cs', [
    'const string S = """', 'public record Example;', '""";',
    'namespace Project.Runtime;', 'public partial class Worker {',
    '    protected internal async Task<int> Run(CancellationToken token) {',
    '    }', '}',
  ]), [['Project.Runtime', 4], ['Worker', 5], ['Run', 6]])
  assert.deepEqual(namesAndLines('worker.json', ['public class Example {}']), [])
})
