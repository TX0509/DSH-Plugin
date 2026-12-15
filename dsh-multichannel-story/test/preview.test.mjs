/**
 * 界面量测工具（`scripts/preview.mjs`）的单元测试。
 *
 * 这个工具的价值全在「判得准」：把还在用的 CSS 类判成死类，会让人删掉真样式；
 * 把还在用的文案判成死键，会让人删掉真译文。所以这里重点测**边界判断**，
 * 而不是覆盖率：模板字符串里的类名、注释里的类名、嵌套的 COPY 键、
 * 指向不存在 id 的 aria 引用，都是它上一版真的判错过的地方。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  classIsUsed,
  copyKeys,
  cssClasses,
  deadCssClasses,
  parseCliArgs,
  renderPages,
  splitClientSource,
  unusedCopyKeys,
  usedCopyKeys,
} from '../scripts/preview.mjs'

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PREVIEW_SCRIPT = join(PLUGIN_DIR, 'scripts', 'preview.mjs')
const CLIENT_SOURCE = readFileSync(join(PLUGIN_DIR, 'client.js'), 'utf8')

/** 最小样例：样式表与代码各放一个标记，便于断言切片位置。 */
const FIXTURE = [
  'window.__ModuleLoader__.load({',
  '  factory(require) {',
  '    const STYLE = `',
  '.mcs-a { color: red; }',
  '.mcs-b { color: blue; }',
  '`',
  '    const COPY = {',
  "      alpha: { zh: '甲乙', en: 'A' },",
  '      beta: {',
  "        zh: '丙',",
  "        en: 'B',",
  '      },',
  '      inner: {',
  "        deep: { zh: '丁', en: 'D' },",
  '      },',
  '    }',
  "    const used = text(COPY.alpha) + COPY.inner.deep",
  "    return h('div', { className: 'mcs-a' })",
  '  },',
  '})',
].join('\n')

test('拆源码：样式表整段拿出来，其余代码里不再有 CSS', () => {
  const { css, script } = splitClientSource(FIXTURE)
  assert.ok(css.includes('.mcs-a'), css)
  assert.ok(css.includes('.mcs-b'), css)
  assert.ok(!css.includes('const COPY'), '样式表不该把后面的代码包进来')
  assert.ok(script.includes('const COPY = {'), script)
  assert.ok(!script.includes('.mcs-a { color'), '代码段里不该还留着 CSS 规则')
  assert.ok(!script.includes('const STYLE'), 'STYLE 那行本身也算被切掉')
})

test('拆源码：标记缺失时直接报错，不悄悄返回半份', () => {
  assert.throws(() => splitClientSource('const x = 1'), /STYLE/u)
  const noEnd = 'const STYLE = `\n.mcs-a { color: red; }\n'
  assert.throws(() => splitClientSource(noEnd), /反引号/u)
  assert.throws(() => splitClientSource(''), /为空/u)
})

test('文案键：只认顶层键，嵌套键不算', () => {
  const { script } = splitClientSource(FIXTURE)
  assert.deepEqual(copyKeys(script), ['alpha', 'beta', 'inner'])
})

test('文案键：用过 / 没用过要分开，`COPY.inner.deep` 只算顶层的 inner', () => {
  const { script } = splitClientSource(FIXTURE)
  const used = usedCopyKeys(script)
  assert.ok(used.has('alpha'))
  assert.ok(used.has('inner'))
  assert.ok(!used.has('deep'), '嵌套键不该出现在顶层用量里')
  assert.deepEqual(unusedCopyKeys(script), ['beta'])
})

test('类名边界：模板字符串里 `${}` 紧跟类名也算用过', () => {
  // 这是第一版踩过的坑：`mcs-tone${cond ? ' …' : ''}` 被切成了 `${` 前缀的假 token。
  assert.equal(classIsUsed("className: `mcs-tone${x ? ' mcs-tone-current' : ''}`", 'mcs-tone'), true)
  assert.equal(classIsUsed("className: 'mcs-hot-copy mcs-hot-copy-icon'", 'mcs-hot-copy'), true)
  // 反过来：只出现在更长类名里，不算用过（否则所有前缀类都会被邻居保下来）。
  assert.equal(classIsUsed("className: 'mcs-tone-line'", 'mcs-tone'), false)
  assert.equal(classIsUsed("className: 'mcs-tone-count'", 'mcs-tone'), false)
  assert.equal(classIsUsed("className: 'mcs-viewer-body'", 'mcs-viewer'), false)
})

test('类名边界：注释里提到的类名也算「有人在用」（宁可漏报，不误报）', () => {
  // 这条断言记录的是刻意的取舍：判死一个还在用的类，代价比漏报一个大得多。
  assert.equal(classIsUsed('// 这条规则给 mcs-dead 用\n', 'mcs-dead'), true)
})

test('死 CSS：只报既没有渲染方、也不是别人的前缀的类', () => {
  const source = {
    css: '.mcs-a { color: red; }\n.mcs-a-b { color: blue; }\n.mcs-gone { color: green; }\n',
    script: "h('div', { className: 'mcs-a mcs-a-b' })",
  }
  assert.deepEqual(cssClasses(source.css), ['mcs-a', 'mcs-a-b', 'mcs-gone'])
  assert.deepEqual(deadCssClasses(source), ['mcs-gone'])
})

test('渲染真实 client.js：六页都出得来，统计字段齐全', () => {
  const rendered = renderPages(CLIENT_SOURCE)
  assert.deepEqual(
    Object.keys(rendered.pages).sort(),
    ['hot', 'settings', 'start-deck', 'start-video', 'tones', 'works'],
  )
  for (const [name, page] of Object.entries(rendered.pages)) {
    assert.ok(page.html.includes('class="mcs-root'), `${name} 应该有面板根节点`)
    assert.ok(page.stats.elements > 10, `${name} 的节点数像是没渲染出来：${page.stats.elements}`)
    assert.ok(page.stats.textChars > 10, `${name} 的文案像是空的`)
  }
  // 三档产物里，含视频那档多出成片规格与音色两组选择，节点一定更多。
  assert.ok(rendered.pages['start-video'].stats.elements > rendered.pages['start-deck'].stats.elements)
  assert.equal(typeof rendered.compactWidth, 'number')
  assert.deepEqual(rendered.ariaBroken, [], '当前界面不该有 aria 断链')
})

test('渲染真实 client.js：aria 指向不存在的 id 时能报出来', () => {
  // 把语气选择器分组上的 describedby 改成一个不会渲染的 id。
  const broken = CLIENT_SOURCE.replace(
    'describedBy: showPreviewHint ? `${baseId}-video-voice-preview-hint` : undefined,',
    "describedBy: `${baseId}-no-such-node`,",
  )
  assert.notEqual(broken, CLIENT_SOURCE, '锚点没匹配上，这条用例已经失效')
  const rendered = renderPages(broken)
  assert.ok(rendered.ariaBroken.length > 0, '断链应该被检出来')
  assert.ok(
    rendered.ariaBroken.some((ref) => ref.id.endsWith('-no-such-node')),
    JSON.stringify(rendered.ariaBroken),
  )
})

test('渲染真实 client.js：紧凑版与展开版都要能出，且两者文案一致', () => {
  const expanded = renderPages(CLIENT_SOURCE)
  const compact = renderPages(CLIENT_SOURCE, { compact: true })
  assert.ok(compact.pages.hot.html.includes('mcs-compact'), '紧凑版要带 mcs-compact')
  assert.ok(!expanded.pages.hot.html.includes('class="mcs-root mcs-compact"'))
  assert.equal(
    compact.pages['start-deck'].stats.textChars,
    expanded.pages['start-deck'].stats.textChars,
    '紧凑与否只该影响样式，不该改文案',
  )
})

test('参数解析：带值开关缺值（末尾或下一 token 以 -- 开头）报错，不把 --check 当目录名', () => {
  assert.throws(() => parseCliArgs(['node', 'preview.mjs', '--out', '--check']), /--out 需要一个值/u)
  assert.throws(() => parseCliArgs(['node', 'preview.mjs', '--out']), /--out 需要一个值/u)
  assert.throws(() => parseCliArgs(['node', 'preview.mjs', '--out=']), /--out 需要一个值/u)
  assert.throws(() => parseCliArgs(['node', 'preview.mjs', '--against', '--measure']), /--against 需要一个值/u)
  assert.throws(() => parseCliArgs(['node', 'preview.mjs', '--out', '-x']), /--out 需要一个值/u)
  assert.throws(() => parseCliArgs(['node', 'preview.mjs', '--out=-x']), /--out 需要一个值/u)
  assert.throws(() => parseCliArgs(['node', 'preview.mjs', '--against', '-1']), /--against 需要一个值/u)
  assert.throws(() => parseCliArgs(['node', 'preview.mjs', '--against=--check']), /--against 需要一个值/u)
  assert.equal(parseCliArgs(['node', 'preview.mjs', '--out', '/tmp/x']).value('--out'), '/tmp/x')
  assert.equal(parseCliArgs(['node', 'preview.mjs', '--out=/tmp/y']).value('--out'), '/tmp/y')
  assert.equal(parseCliArgs(['node', 'preview.mjs', '--check']).has('--check'), true)
  assert.equal(parseCliArgs(['node', 'preview.mjs', '--out', '/tmp/x']).has('--out'), true)
})

test('参数解析：未知开关 / 单短横参数 / 位置参数 / 开关带值都报错', () => {
  for (const args of [['--nope'], ['-x'], ['stray'], ['--check=1'], ['--measure=true']]) {
    assert.throws(() => parseCliArgs(['node', 'preview.mjs', ...args]), /未知参数|不接受 = 值/u, JSON.stringify(args))
  }
  assert.throws(() => parseCliArgs(['node', 'preview.mjs', '--check=1']), /不接受 = 值/u)
  assert.throws(() => parseCliArgs(['node', 'preview.mjs', '--measure=1']), /不接受 = 值/u)
})

test('CLI：preview.mjs --out --check 报错退出，不创建名为 --check 的目录', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'mcs-preview-cli-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const result = spawnSync(process.execPath, [PREVIEW_SCRIPT, '--out', '--check'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  assert.equal(result.status, 2, output)
  assert.match(output, /--out 需要一个值/u)
  assert.ok(!existsSync(join(cwd, '--check')), '缺值的 --out 不能把 --check 当成目录名')
})

test('CLI：未知开关 / 以 - 开头的目录值都退出 2，不写任何文件', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'mcs-preview-cli-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const args of [['--nope'], ['--out', '-dir'], ['--out=-dir']]) {
    const result = spawnSync(process.execPath, [PREVIEW_SCRIPT, ...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
    })
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
    assert.equal(result.status, 2, `${args.join(' ')}: ${output}`)
  }
  assert.ok(!existsSync(join(cwd, '-dir')), '不能以 - 开头的目录名作为 --out 值创建目录')
})
