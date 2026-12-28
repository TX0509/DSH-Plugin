/**
 * 随包提供的技能命令行（assets/multichannel-story/scripts/mcs.mjs）测试：
 * 参数解析、子命令分发，以及几条“不能把没做当做了”的硬约束
 * （--out 不许覆盖源稿/项目外/符号链接、check 解析失败必须失败退出、
 *  cards 的比例标注与校验器缺失、brand 缺参数、verify 的帧率容差/响度分析/语句落点）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MCS = join(PLUGIN_DIR, 'assets', 'multichannel-story', 'scripts', 'mcs.mjs')

function run(args, env, options = {}) {
  const result = spawnSync(process.execPath, [MCS, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    cwd: options.cwd,
    env: env === undefined ? process.env : { ...process.env, ...env },
  })
  return { code: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 一个最小项目目录：page 只校验这两个输入就够（渲染前就该被拦住）。 */
function makeProject(t) {
  const dir = makeTempDir(t, 'mcs-cli-')
  writeFileSync(join(dir, 'article.md'), '# 原文\n', 'utf8')
  writeFileSync(join(dir, 'annotations.json'), '{}\n', 'utf8')
  return dir
}

/** 假的 hyperframes CLI：只按给定内容输出，让 check 的解析分支可测。 */
function makeStubCli(t, body) {
  const dir = makeTempDir(t, 'mcs-hf-')
  const file = join(dir, 'hyperframes.mjs')
  writeFileSync(file, body, 'utf8')
  return file
}

test('--help 打印用法并成功退出', () => {
  const { code, output } = run(['--help'])
  assert.equal(code, 0, output)
  assert.match(output, /mcs\.mjs/u)
})

test('不带子命令打印用法并以 2 退出', () => {
  const { code, output } = run([])
  assert.equal(code, 2, output)
  assert.match(output, /preflight/u)
})

test('未知子命令以 2 退出', () => {
  const { code, output } = run(['definitely-not-a-command'])
  assert.equal(code, 2, output)
  assert.match(output, /未知子命令/u)
})

test('原型链上的名字不被当成子命令', () => {
  for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    const { code, output } = run([name])
    assert.equal(code, 2, `${name} 不应被当成子命令：${output}`)
    assert.match(output, /未知子命令/u)
  }
})

test('未知参数以 2 退出', () => {
  const { code, output } = run(['page', '.', '--not-a-flag'])
  assert.equal(code, 2, output)
  assert.match(output, /未知参数/u)
})

test('page --help 不写文件也能成功退出', () => {
  const { code, output } = run(['page', '--help'])
  assert.equal(code, 0, output)
  assert.match(output, /--cap-fig/u)
  assert.match(output, /\.html/u, '帮助里要写清 --out 必须是 .html')
})

test('page --out 指向 article.md 时拒绝，且源稿一个字都不变', (t) => {
  const dir = makeProject(t)
  const before = readFileSync(join(dir, 'article.md'), 'utf8')
  const { code, output } = run(['page', dir, '--out', 'article.md'])
  assert.equal(code, 2, output)
  assert.match(output, /不能指向 article\.md|不能指向输入文件/u)
  assert.equal(readFileSync(join(dir, 'article.md'), 'utf8'), before, '源稿不得被渲染器覆盖')
})

test('page --out 指向 annotations.json 时拒绝', (t) => {
  const dir = makeProject(t)
  const before = readFileSync(join(dir, 'annotations.json'), 'utf8')
  const { code, output } = run(['page', dir, '--out', join(dir, 'annotations.json')])
  assert.equal(code, 2, output)
  assert.match(output, /annotations\.json/u)
  assert.equal(readFileSync(join(dir, 'annotations.json'), 'utf8'), before)
})

test('page --out 不带 .html 后缀时拒绝', (t) => {
  const dir = makeProject(t)
  const { code, output } = run(['page', dir, '--out', 'notes.md'])
  assert.equal(code, 2, output)
  assert.match(output, /\.html/u)
})

test('check --help 说明 hyperframes 的来源', () => {
  const { code, output } = run(['check', '--help'])
  assert.equal(code, 0, output)
  assert.match(output, /install\.json|hyperframes/u)
})

test('check：CLI 输出无法解析时失败，不当作通过', (t) => {
  const project = makeTempDir(t, 'mcs-check-')
  const cli = makeStubCli(t, 'console.log("all good, trust me")\nprocess.exit(0)\n')
  const { code, output } = run(['check', project], { HYPERFRAMES_CLI: cli })
  assert.equal(code, 1, output)
  assert.match(output, /不能当作通过/u)
})

test('check：CLI 不存在时失败（而不是跳过）', (t) => {
  const project = makeTempDir(t, 'mcs-check-')
  const { code, output } = run(['check', project], { HYPERFRAMES_CLI: join(project, 'missing-cli.mjs') })
  assert.equal(code, 1, output)
  assert.match(output, /不能当作通过|找不到/u)
})

test('check：JSON 报 ok=false 时失败，ok=true 时通过', (t) => {
  const project = makeTempDir(t, 'mcs-check-')
  const failing = makeStubCli(t, [
    'console.log(JSON.stringify({ ok: false, lint: { ok: false, errorCount: 1, warningCount: 0, findings: [{ severity: "error", code: "x", message: "bad" }] } }))',
    'process.exit(0)',
  ].join('\n'))
  const failed = run(['check', project], { HYPERFRAMES_CLI: failing })
  assert.equal(failed.code, 1, failed.output)
  assert.match(failed.output, /通过：否/u)

  const passing = makeStubCli(t, [
    'console.log(JSON.stringify({ ok: true, lint: { ok: true, errorCount: 0, warningCount: 0, findings: [] } }))',
    'process.exit(0)',
  ].join('\n'))
  const passed = run(['check', project], { HYPERFRAMES_CLI: passing })
  assert.equal(passed.code, 0, passed.output)
  assert.match(passed.output, /通过：是/u)
})

/** 假的 guizang 插件根目录：只提供 page 需要的 render.mjs，按 FAKE_RENDER_MODE 输出三种页面。 */
function makeFakeGuizangRoot(t) {
  const root = makeTempDir(t, 'mcs-gz-')
  const scripts = join(root, 'skills', 'guizang-page-skill', 'scripts')
  mkdirSync(scripts, { recursive: true })
  writeFileSync(join(scripts, 'render.mjs'), [
    'import { appendFileSync, writeFileSync } from "node:fs"',
    // 把收到的参数记下来，用来断言 mcs 传下去的 --style / --theme
    'if (process.env.FAKE_ARGS_OUT) appendFileSync(process.env.FAKE_ARGS_OUT, JSON.stringify(process.argv.slice(2)) + "\\n")',
    'const out = process.argv[4]',
    'const FOOTER = \'<footer><p>归藏 Page · Built with constrained HTML</p></footer>\'',
    'const variants = {',
    '  ok: "<html><head><title>t</title></head><body><p>正文</p>" + FOOTER + "</body></html>",',
    '  "footer-left": \'<html><head></head><body><footer class="site"><p>归藏 Page · Built with constrained HTML</p></footer></body></html>\',',
    '  "no-head": "<html><body><p>x</p></body></html>",',
    '}',
    'writeFileSync(out, variants[process.env.FAKE_RENDER_MODE] ?? variants.ok)',
  ].join('\n'), 'utf8')
  return root
}

test('page：页脚真的删掉、竖图 CSS 真的插进去', (t) => {
  const dir = makeProject(t)
  const gz = makeFakeGuizangRoot(t)
  const { code, output } = run(
    ['page', dir, '--out', 'out.html', '--cap-fig', 'p.jpg:660:840'],
    { GZ_ROOT: gz, FAKE_RENDER_MODE: 'ok' },
  )
  assert.equal(code, 0, output)
  assert.match(output, /页脚清理 1 处；外链开新标签页 \d+ 条；人像收窄规则 1 条/u)
  const html = readFileSync(join(dir, 'out.html'), 'utf8')
  assert.ok(!html.includes('constrained HTML'), '页脚必须真的没了')
  assert.match(html, /task-figure-tuning/u)
})

test('page：只传用户指定的配色，未指定时交给 render.mjs 的默认主题', (t) => {
  const dir = makeProject(t)
  const gz = makeFakeGuizangRoot(t)
  const argsFile = join(makeTempDir(t, 'mcs-args-'), 'args.jsonl')
  const env = { GZ_ROOT: gz, FAKE_RENDER_MODE: 'ok', FAKE_ARGS_OUT: argsFile }
  // 每个用例换一个输出名，避免“已存在文件默认拒绝”挡住后续调用。
  for (const [name, extra] of [
    ['default.html', []],
    ['swiss.html', ['--style', 'swiss']],
    ['pinned.html', ['--style', 'swiss', '--theme', 'lemon']],
  ]) {
    const { code, output } = run(['page', dir, '--out', name, ...extra], env)
    assert.equal(code, 0, output)
  }
  const calls = readFileSync(argsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line).join(' '))
  assert.equal(calls.length, 3)
  // 不写死默认配色：没给 --theme 就不传，由上游 themes.json 的 default 决定，
  // 这样「歸藏设计」换了默认主题我们不会跟着漂。
  assert.ok(calls[0].includes('--style magazine'), calls[0])
  assert.ok(!calls[0].includes('--theme'), calls[0])
  assert.ok(calls[1].includes('--style swiss'), calls[1])
  assert.ok(!calls[1].includes('--theme'), calls[1])
  assert.match(calls[2], /--style swiss --theme lemon/u)
})

test('page：页脚结构变了、品牌串还在时失败退出', (t) => {
  const dir = makeProject(t)
  const gz = makeFakeGuizangRoot(t)
  const { code, output } = run(
    ['page', dir, '--out', 'out.html'],
    { GZ_ROOT: gz, FAKE_RENDER_MODE: 'footer-left' },
  )
  assert.equal(code, 1, output)
  assert.match(output, /仍然有工具品牌页脚/u)
})

test('page：没有 </head> 时拒绝假装插入了竖图 CSS', (t) => {
  const dir = makeProject(t)
  const gz = makeFakeGuizangRoot(t)
  const { code, output } = run(
    ['page', dir, '--out', 'out.html', '--cap-fig', 'p.jpg:660:840'],
    { GZ_ROOT: gz, FAKE_RENDER_MODE: 'no-head' },
  )
  assert.equal(code, 1, output)
  assert.match(output, /没有 <\/head>/u)
})


// ---------------------------------------------------------------- --out 的边界

test('page --out 指向项目外时拒绝（不许覆盖别的项目）', (t) => {
  const dir = makeProject(t)
  const outside = makeTempDir(t, 'mcs-outside-')
  writeFileSync(join(outside, 'keep.html'), '<html>别人的页面</html>', 'utf8')
  const { code, output } = run(['page', dir, '--out', join(outside, 'keep.html')])
  assert.equal(code, 2, output)
  assert.match(output, /项目目录内/u)
  assert.equal(readFileSync(join(outside, 'keep.html'), 'utf8'), '<html>别人的页面</html>', '项目外的文件不得被覆盖')
})

test('page --out 已存在：默认拒绝，--force 才覆盖项目内普通文件', (t) => {
  const dir = makeProject(t)
  const gz = makeFakeGuizangRoot(t)
  writeFileSync(join(dir, 'out.html'), '旧内容', 'utf8')

  const blocked = run(['page', dir, '--out', 'out.html'], { GZ_ROOT: gz, FAKE_RENDER_MODE: 'ok' })
  assert.equal(blocked.code, 2, blocked.output)
  assert.match(blocked.output, /已存在/u)
  assert.equal(readFileSync(join(dir, 'out.html'), 'utf8'), '旧内容', '没加 --force 不得覆盖')

  const forced = run(['page', dir, '--out', 'out.html', '--force'], { GZ_ROOT: gz, FAKE_RENDER_MODE: 'ok' })
  assert.equal(forced.code, 0, forced.output)
  assert.ok(readFileSync(join(dir, 'out.html'), 'utf8').includes('正文'))
})

test('page --out 指向符号链接时拒绝，且链接目标不被改写', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 创建符号链接需要额外权限')
    return
  }
  const dir = makeProject(t)
  const gz = makeFakeGuizangRoot(t)
  const before = readFileSync(join(dir, 'article.md'), 'utf8')
  symlinkSync(join(dir, 'article.md'), join(dir, 'out.html'))

  const { code, output } = run(['page', dir, '--out', 'out.html'], { GZ_ROOT: gz, FAKE_RENDER_MODE: 'ok' })
  assert.equal(code, 2, output)
  // 符号链接 realpath 后就是 article.md：两种拒绝理由都算对，关键是不能写。
  assert.match(output, /符号链接|article\.md.*annotations\.json|不能指向/u)
  assert.equal(readFileSync(join(dir, 'article.md'), 'utf8'), before, '符号链接不能把渲染结果写到源稿上')
})

test('page --out 指向悬空符号链接时也拒绝（--force 同样不行），链接目标不会被创建', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 创建符号链接需要额外权限')
    return
  }
  const dir = makeProject(t)
  const gz = makeFakeGuizangRoot(t)
  const outside = makeTempDir(t, 'mcs-outside-')
  const victim = join(outside, 'victim.html')
  symlinkSync(victim, join(dir, 'dangling.html'))

  for (const extra of [[], ['--force']]) {
    const { code, output } = run(['page', dir, '--out', 'dangling.html', ...extra], { GZ_ROOT: gz, FAKE_RENDER_MODE: 'ok' })
    assert.equal(code, 2, output)
    assert.match(output, /符号链接/u)
    assert.ok(!existsSync(victim), '不能顺着悬空链接在项目外创建文件')
  }
})

test('page --out 通过符号链接目录逃出项目时拒绝（真实路径包含校验）', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 创建符号链接需要额外权限')
    return
  }
  const dir = makeProject(t)
  const gz = makeFakeGuizangRoot(t)
  const outside = makeTempDir(t, 'mcs-outside-')
  symlinkSync(outside, join(dir, 'linked-out'), process.platform === 'win32' ? 'junction' : 'dir')

  const { code, output } = run(['page', dir, '--out', 'linked-out/escape.html'], { GZ_ROOT: gz, FAKE_RENDER_MODE: 'ok' })
  assert.equal(code, 2, output)
  assert.match(output, /项目目录内/u)
  assert.ok(!existsSync(join(outside, 'escape.html')), '不能通过链接目录写到项目外')
})

test('page 打印的是导出 argv（JSON），不是可粘贴的 shell 命令', (t) => {
  const dir = makeProject(t)
  const gz = makeFakeGuizangRoot(t)
  const { code, output } = run(['page', dir, '--out', 'out.html'], { GZ_ROOT: gz, FAKE_RENDER_MODE: 'ok' })
  assert.equal(code, 0, output)
  assert.match(output, /导出 argv/u)
  assert.match(output, /导出 argv[^\n]*\["/u)
  // 回归：以前打印 `导出：node "…" "…"`，项目名里的 $(…) 会被 agent 复制执行。
  assert.ok(!/导出：node "/u.test(output), '不应再打印可直接粘贴的 shell 命令')
})

test('page --cap-fig 的文件名不能注入 HTML/CSS', (t) => {
  const dir = makeProject(t)
  const { code, output } = run(['page', dir, '--cap-fig', 'x</style><script>alert(1)</script>.jpg:660:840'])
  assert.equal(code, 2, output)
  assert.match(output, /不能包含|HTML\/CSS/u)
})

// ---------------------------------------------------------------- brand

test('brand 缺颜色参数是用法错误（退出码 2，不是静默成功）', () => {
  const { code, output } = run(['brand'])
  assert.equal(code, 2, output)
  assert.match(output, /缺少品牌色参数/u)
})

test('brand --tokens 输出三个颜色 token；与 --apply 互斥', (t) => {
  const tokens = run(['brand', '#76B900', '--tokens'])
  assert.equal(tokens.code, 0, tokens.output)
  const parsed = JSON.parse(tokens.output.trim())
  for (const key of ['paper', 'ink', 'accent']) {
    assert.match(parsed[key], /^#[0-9a-fA-F]{6}$/u, `${key} 必须是 6 位 hex`)
  }

  const dir = makeProject(t)
  const both = run(['brand', '#76B900', '--tokens', '--apply', join(dir, 'p.html')])
  assert.equal(both.code, 2, both.output)
  assert.match(both.output, /不能和 --apply 一起用/u)
})

// ---------------------------------------------------------------- cards

/** 假的 guizang 插件根：卡片渲染/校验都用桩，避免依赖 playwright 与真实模板。 */
function makeFakeCardRoot(t, { validate, extraRender = [] } = {}) {
  const root = makeTempDir(t, 'mcs-gz-card-')
  const cardRoot = join(root, 'skills', 'guizang-social-card-skill')
  mkdirSync(join(cardRoot, 'scripts'), { recursive: true })
  mkdirSync(join(cardRoot, 'assets'), { recursive: true })
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  // render.mjs：往 output/ 写一张 1x1 PNG，证明"有产物"。
  writeFileSync(join(cardRoot, 'scripts', 'render.mjs'), [
    'import { mkdirSync, writeFileSync } from "node:fs"',
    'import { join } from "node:path"',
    'mkdirSync(join(process.cwd(), "output"), { recursive: true })',
    `writeFileSync(join(process.cwd(), "output", "xhs-01.png"), Buffer.from("${png.toString('base64')}", "base64"))`,
    ...extraRender,
  ].join('\n'), 'utf8')
  if (validate !== false) {
    writeFileSync(join(cardRoot, 'validate-social-deck.mjs'), 'process.exit(0)\n', 'utf8')
  }
  writeFileSync(join(cardRoot, 'assets', 'template-editorial-card.html'), '<html><!-- POSTERS_HERE --></html>\n', 'utf8')
  writeFileSync(join(cardRoot, 'assets', 'template-swiss-card.html'), '<html><!-- POSTERS_HERE --></html>\n', 'utf8')
  return root
}

test('cards：画面上有比例/尺寸标注时默认失败，--allow-labels 才放行', (t) => {
  const gz = makeFakeCardRoot(t)
  const task = makeTempDir(t, 'mcs-cards-')
  writeFileSync(join(task, 'index.html'), '<html><body><p>21:9 封面</p></body></html>', 'utf8')

  const blocked = run(['cards', task], { GZ_ROOT: gz })
  assert.equal(blocked.code, 1, blocked.output)
  assert.match(blocked.output, /比例\/尺寸标注/u)

  const allowed = run(['cards', task, '--allow-labels'], { GZ_ROOT: gz })
  assert.equal(allowed.code, 0, allowed.output)
  assert.ok(existsSync(join(task, 'output', 'xhs-01.png')))
})

test('cards：校验器缺失时报“没跑起来”，不是“校验有 FAIL”', (t) => {
  const gz = makeFakeCardRoot(t, { validate: false })
  const task = makeTempDir(t, 'mcs-cards-')
  writeFileSync(join(task, 'index.html'), '<html><body><p>正常文案</p></body></html>', 'utf8')
  const { code, output } = run(['cards', task], { GZ_ROOT: gz })
  assert.equal(code, 1, output)
  assert.match(output, /校验器没跑起来/u)
  assert.ok(!/校验有 FAIL/u.test(output), '不能把“文件缺失”误报成“校验失败”')
})

test('cards：只有 seed 模板时退出码 3（未渲染 ≠ 成功）', (t) => {
  const gz = makeFakeCardRoot(t)
  const task = makeTempDir(t, 'mcs-cards-')
  const { code, output } = run(['cards', task], { GZ_ROOT: gz })
  assert.equal(code, 3, output)
  assert.match(output, /未渲染/u)
  assert.ok(existsSync(join(task, 'index.html')))
})

test('cards：index.html 是悬空符号链接时拒绝，链接目标不会被创建', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 创建符号链接需要额外权限')
    return
  }
  const gz = makeFakeCardRoot(t)
  const task = makeTempDir(t, 'mcs-cards-')
  const outside = makeTempDir(t, 'mcs-cards-outside-')
  const victim = join(outside, 'victim.html')
  symlinkSync(victim, join(task, 'index.html'))

  const { code, output } = run(['cards', task], { GZ_ROOT: gz })
  assert.equal(code, 2, output)
  assert.match(output, /index\.html.*符号链接/u)
  assert.ok(!existsSync(victim), '不能顺着悬空的 index.html 链接把模板写到任务外')
  assert.ok(!existsSync(join(task, 'output')), '拒绝后不应继续创建 output 目录')
})

test('cards：index.html 是指向任务外的有效符号链接时也拒绝', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 创建符号链接需要额外权限')
    return
  }
  const gz = makeFakeCardRoot(t)
  const task = makeTempDir(t, 'mcs-cards-')
  const outside = makeTempDir(t, 'mcs-cards-outside-')
  const victim = join(outside, 'page.html')
  writeFileSync(victim, '<html><body><p>外部页面</p></body></html>', 'utf8')
  symlinkSync(victim, join(task, 'index.html'))

  const { code, output } = run(['cards', task], { GZ_ROOT: gz })
  assert.equal(code, 2, output)
  assert.match(output, /index\.html.*符号链接/u)
  assert.equal(readFileSync(victim, 'utf8'), '<html><body><p>外部页面</p></body></html>')
})

test('cards：output 目录是符号链接（含悬空链接）时拒绝，不往链接目标写 PNG', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 创建符号链接需要额外权限')
    return
  }
  const gz = makeFakeCardRoot(t)

  // 悬空链接：旧实现用 existsSync 会误判为不存在，然后在链接目标处建目录/写文件。
  const danglingTask = makeTempDir(t, 'mcs-cards-')
  writeFileSync(join(danglingTask, 'index.html'), '<html><body><p>正常文案</p></body></html>', 'utf8')
  const danglingOutside = makeTempDir(t, 'mcs-cards-outside-')
  const danglingTarget = join(danglingOutside, 'output')
  symlinkSync(danglingTarget, join(danglingTask, 'output'))
  const danglingRun = run(['cards', danglingTask], { GZ_ROOT: gz })
  assert.equal(danglingRun.code, 2, danglingRun.output)
  assert.match(danglingRun.output, /output.*符号链接/u)
  assert.ok(!existsSync(danglingTarget), '悬空 output 链接的目标不应被创建')

  // 指向已存在的外面目录：渲染器会顺着链接把 PNG 写到任务外。
  const linkedTask = makeTempDir(t, 'mcs-cards-')
  writeFileSync(join(linkedTask, 'index.html'), '<html><body><p>正常文案</p></body></html>', 'utf8')
  const linkedOutside = makeTempDir(t, 'mcs-cards-outside-')
  symlinkSync(linkedOutside, join(linkedTask, 'output'))
  const linkedRun = run(['cards', linkedTask], { GZ_ROOT: gz })
  assert.equal(linkedRun.code, 2, linkedRun.output)
  assert.match(linkedRun.output, /output.*符号链接/u)
  assert.ok(!existsSync(join(linkedOutside, 'xhs-01.png')), '不能写到任务目录外')
})

test('cards：output 内已有 PNG 是符号链接时拒绝渲染，链接目标不被写穿', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 创建符号链接需要额外权限')
    return
  }
  const marker = 'render-ran.txt'
  const gz = makeFakeCardRoot(t, {
    extraRender: [`writeFileSync(join(process.cwd(), "${marker}"), "ran")`],
  })
  const task = makeTempDir(t, 'mcs-cards-')
  writeFileSync(join(task, 'index.html'), '<html><body><p>正常文案</p></body></html>', 'utf8')
  const outside = makeTempDir(t, 'mcs-cards-outside-')
  const victim = join(outside, 'victim.png')
  writeFileSync(victim, '外部文件不能被覆盖', 'utf8')
  mkdirSync(join(task, 'output'), { recursive: true })
  symlinkSync(victim, join(task, 'output', 'xhs-01.png'))

  const { code, output } = run(['cards', task], { GZ_ROOT: gz })
  assert.equal(code, 2, output)
  assert.match(output, /output.*符号链接|符号链接.*xhs-01\.png/u)
  assert.equal(readFileSync(victim, 'utf8'), '外部文件不能被覆盖', 'renderer 不能顺着 output/xhs-01.png 覆盖外部文件')
  assert.ok(!existsSync(join(task, marker)), '发现符号链接后不应再启动渲染器')
})

test('cards：output 子目录里的符号链接也会被递归发现并拒绝', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 创建符号链接需要额外权限')
    return
  }
  const gz = makeFakeCardRoot(t)
  const task = makeTempDir(t, 'mcs-cards-')
  writeFileSync(join(task, 'index.html'), '<html><body><p>正常文案</p></body></html>', 'utf8')
  const outside = makeTempDir(t, 'mcs-cards-outside-')
  const victim = join(outside, 'victim.png')
  writeFileSync(victim, '外部文件不能被覆盖', 'utf8')
  mkdirSync(join(task, 'output', 'nested'), { recursive: true })
  symlinkSync(victim, join(task, 'output', 'nested', 'xhs-02.png'))

  const { code, output } = run(['cards', task], { GZ_ROOT: gz })
  assert.equal(code, 2, output)
  assert.match(output, /符号链接.*nested/u)
  assert.equal(readFileSync(victim, 'utf8'), '外部文件不能被覆盖')
  assert.ok(!existsSync(join(task, 'output', 'xhs-01.png')), '拒绝后不应继续渲染')
})

test('cards：output 内存在非常规文件（FIFO）时拒绝渲染', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 不适用 FIFO 用例')
    return
  }
  const task = makeTempDir(t, 'mcs-cards-')
  writeFileSync(join(task, 'index.html'), '<html><body><p>正常文案</p></body></html>', 'utf8')
  mkdirSync(join(task, 'output'), { recursive: true })
  const fifo = join(task, 'output', 'pipe.png')
  const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8', windowsHide: true })
  if (made.status !== 0) {
    t.skip('本机没有可用的 mkfifo')
    return
  }
  const gz = makeFakeCardRoot(t)
  const { code, output } = run(['cards', task], { GZ_ROOT: gz })
  assert.equal(code, 2, output)
  assert.match(output, /非常规文件/u)
  assert.ok(!existsSync(join(task, 'output', 'xhs-01.png')))
})

test('cards：taskDir 下的 .render-*.html 是符号链接时拒绝渲染，链接目标不被写', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 创建符号链接需要额外权限')
    return
  }
  const gz = makeFakeCardRoot(t, {
    // 等价于真实 renderer：把中间 HTML 写到 cwd 下的 .render-*.html（writeFileSync 会跟随符号链接）。
    extraRender: ['writeFileSync(join(process.cwd(), ".render-case.html"), "<html>临时渲染</html>")'],
  })
  const task = makeTempDir(t, 'mcs-cards-')
  writeFileSync(join(task, 'index.html'), '<html><body><p>正常文案</p></body></html>', 'utf8')
  const outside = makeTempDir(t, 'mcs-cards-outside-')
  const victim = join(outside, 'victim.html')
  writeFileSync(victim, '外部 HTML 不能被覆盖', 'utf8')
  symlinkSync(victim, join(task, '.render-case.html'))

  const { code, output } = run(['cards', task], { GZ_ROOT: gz })
  assert.equal(code, 2, output)
  assert.match(output, /\.render-case\.html.*符号链接/u)
  assert.equal(readFileSync(victim, 'utf8'), '外部 HTML 不能被覆盖')
  assert.ok(!existsSync(join(task, 'output')), '拒绝后不应创建 output 或启动渲染器')
})

// ---------------------------------------------------------------- verify

/** 在临时目录里放 node 桩 ffprobe/ffmpeg，验证 verify 的判定逻辑（不依赖真实媒体）。 */
function makeFakeMediaTools(t, options = {}) {
  const bin = makeTempDir(t, 'mcs-bin-')
  const fps = options.fps ?? '30/1'
  const loudness = options.loudness ?? '{"input_i":"-15.9","input_tp":"-2.0"}'
  const silenceEnds = options.silenceEnds ?? [0.2, 1.8]
  const ffprobe = `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ')
if (args.includes('width,height,r_frame_rate')) {
  console.log(JSON.stringify({ streams: [{ width: 1080, height: 1920, r_frame_rate: ${JSON.stringify(fps)} }] }))
} else if (args.includes('format=duration')) {
  console.log(JSON.stringify({ format: { duration: '3.0' } }))
} else if (args.includes('codec_name')) {
  console.log(JSON.stringify({ streams: [{ codec_name: 'aac', channels: 2, sample_rate: '48000' }] }))
} else {
  console.log(JSON.stringify({}))
}
`
  const ffmpeg = `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ')
if (args.includes('loudnorm')) {
  ${options.loudnessBroken === true ? "console.error('loudnorm blew up'); process.exit(0)" : `console.error(${JSON.stringify(`[Parsed_loudnorm_0] ${loudness}`)})`}
} else if (args.includes('silencedetect')) {
  console.error(${JSON.stringify(silenceEnds.map((end) => `[silencedetect] silence_end: ${end.toFixed(6)}`).join('\n'))})
}
process.exit(0)
`
  for (const [name, body] of [['ffprobe', ffprobe], ['ffmpeg', ffmpeg]]) {
    const file = join(bin, name)
    writeFileSync(file, body, 'utf8')
    chmodSync(file, 0o755)
  }
  return bin
}

const skipWindowsShims = (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 上造 POSIX 可执行桩不稳定，交给 macOS/Linux CI')
    return true
  }
  return false
}

test('verify：29.97 帧率用浮点比较（容差 0.1，不再四舍五入成 30）', (t) => {
  if (skipWindowsShims(t)) return
  const bin = makeFakeMediaTools(t, { fps: '30000/1001' })
  const file = join(makeTempDir(t, 'mcs-mp4-'), 'clip.mp4')
  writeFileSync(file, 'not really an mp4', 'utf8')
  const { code, output } = run(['verify', file, '--expect-fps', '29.97'], { PATH: `${bin}${delimiter}${process.env.PATH}` })
  assert.equal(code, 0, output)
  assert.match(output, /29\.97 fps/u)
})

test('verify：响度解析失败报“分析失败”，不与削波混为一谈', (t) => {
  if (skipWindowsShims(t)) return
  const bin = makeFakeMediaTools(t, { loudnessBroken: true })
  const file = join(makeTempDir(t, 'mcs-mp4-'), 'clip.mp4')
  writeFileSync(file, 'not really an mp4', 'utf8')
  const { code, output } = run(['verify', file], { PATH: `${bin}${delimiter}${process.env.PATH}` })
  assert.equal(code, 1, output)
  assert.match(output, /分析失败/u)
  assert.ok(!/可能削波/u.test(output), '读取失败不能报成削波')
})

test('verify：--expect-cues 对不上时判失败；没给就明确说“未校验语句落点”', (t) => {
  if (skipWindowsShims(t)) return
  const bin = makeFakeMediaTools(t, { silenceEnds: [0.2, 1.8] })
  const dir = makeTempDir(t, 'mcs-mp4-')
  const file = join(dir, 'clip.mp4')
  writeFileSync(file, 'not really an mp4', 'utf8')
  const cues = join(dir, 'scenes.json')
  writeFileSync(cues, JSON.stringify({ scenes: [{ start: 0.2 }, { start: 2.6 }] }), 'utf8')

  const env = { PATH: `${bin}${delimiter}${process.env.PATH}` }
  const failed = run(['verify', file, '--expect-cues', cues], env)
  assert.equal(failed.code, 1, failed.output)
  assert.match(failed.output, /语句落点/u)

  const unchecked = run(['verify', file], env)
  assert.equal(unchecked.code, 0, unchecked.output)
  assert.match(unchecked.output, /未校验语句落点/u)
  assert.match(unchecked.output, /已检查项通过（语句落点未校验）/u)
})

test('参数解析：`--` 之后的位置参数不会被当成旗标', (t) => {
  const dir = makeProject(t)
  // 关掉随包运行时并清空环境：位置参数只有项目目录，--out 走默认名；失败点应是找不到运行时（1），不是参数错误（2）。
  // 不能让它意外走到真实 render.mjs（那会依赖字体/浏览器，还会把参数解析测试变成渲染集成测试）。
  const { code, output } = run(['page', '--', dir], cleanEnv(t))
  assert.equal(code, 1, output)
  assert.match(output, /找不到歸藏设计运行时/u)
})

/**
 * 素材链路的自检：X / 微博原帖截图是硬触发，所以缺 ego-browser 必须报得清楚，
 * 而且要给「ego lite 装了却报缺」的修复路径，不能只说一句「去装」。
 * 用空 PATH + 空 HOME/DSH_HOME 模拟干净机器，避免依赖本机实际装了什么
 * （GZ_ROOT 显式清空，否则本机指了上游插件会让默认自检意外全绿）。
 */
function cleanEnv(t) {
  const emptyBin = makeTempDir(t, 'mcs-nobin-')
  const fakeHome = makeTempDir(t, 'mcs-nohome-')
  // MCS_NO_VENDOR 让内置的 vendor/guizang-design 不被算进去，模拟一台什么都没装的机器。
  return { PATH: emptyBin, HOME: fakeHome, USERPROFILE: fakeHome, DSH_HOME: join(fakeHome, '.dsh'), GZ_ROOT: '', MCS_NO_VENDOR: '1' }
}

/**
 * 给 preflight 造一份假 guizang 运行时：
 * - deps: 'none' 不装依赖；'owned' 装在运行时自己的 node_modules；'hoisted' 装在父目录的 node_modules；
 *         'skill-local' 分别装在 page / social-card skill 的 node_modules（模拟按 skill 目录安装）。
 * - full: 假 playwright 的完整浏览器路径是否存在；shell: headless shell 的安装标记是否存在。
 */
function makeFakePreflightRuntime(t, { deps = 'none', full = true, shell = true } = {}) {
  const base = makeTempDir(t, 'mcs-preflight-gz-')
  const root = deps === 'hoisted' ? join(base, 'gz') : join(base, 'runtime')
  for (const rel of [
    'skills/guizang-page-skill/scripts/render.mjs',
    'skills/guizang-page-skill/scripts/export.mjs',
    'skills/guizang-social-card-skill/scripts/render.mjs',
    'skills/guizang-social-card-skill/validate-social-deck.mjs',
    'skills/guizang-social-card-skill/assets/template-editorial-card.html',
    'skills/guizang-social-card-skill/assets/template-swiss-card.html',
    'skills/humanizer-zh/SKILL.md',
  ]) {
    const file = join(root, rel)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '', 'utf8')
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fake-guizang', version: '0.1.4' }), 'utf8')
  const browsersPath = join(base, 'browsers')
  if (deps !== 'none') {
    const modules = deps === 'hoisted'
      ? [join(base, 'node_modules')]
      : deps === 'skill-local'
        ? [
            join(root, 'skills', 'guizang-page-skill', 'node_modules'),
            join(root, 'skills', 'guizang-social-card-skill', 'node_modules'),
          ]
        : [join(root, 'node_modules')]
    const writePackage = (modulesDir, name, files) => {
      const dir = join(modulesDir, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0', main: 'index.js' }), 'utf8')
      for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content, 'utf8')
    }
    for (const modulesDir of modules) {
      for (const name of ['playwright', 'puppeteer-core', 'subset-font']) {
        const executable = full ? 'process.execPath' : JSON.stringify(join(base, 'missing-chromium'))
        writePackage(modulesDir, name, {
          'index.js': name === 'playwright'
            ? `module.exports = { chromium: { executablePath: () => ${executable} } }\n`
            : 'module.exports = {}\n',
        })
      }
      writePackage(modulesDir, 'playwright-core', {
        'index.js': 'module.exports = {}\n',
        'browsers.json': JSON.stringify({
          browsers: [
            { name: 'chromium', revision: '9999' },
            { name: 'chromium-headless-shell', revision: '9999' },
          ],
        }),
      })
    }
    if (shell) {
      mkdirSync(join(browsersPath, 'chromium_headless_shell-9999'), { recursive: true })
      writeFileSync(join(browsersPath, 'chromium_headless_shell-9999', 'INSTALLATION_COMPLETE'), '', 'utf8')
    }
  }
  // 下载/安装路径只做 existsSync 判断：给一个存在的假 Chrome，让测试不依赖本机是否装了 Chrome。
  const chrome = join(base, 'fake-chrome')
  writeFileSync(chrome, '', 'utf8')
  return { root, browsersPath, chrome }
}

test('preflight：外部 GZ_ROOT 自己没装依赖时，不会借插件根的依赖假绿', (t) => {
  const { root, chrome } = makeFakePreflightRuntime(t, { deps: 'none' })
  const { code, output } = run(['preflight', '--page', '--cards', '--json'], {
    GZ_ROOT: root,
    DSH_HOME: join(root, '.dsh'),
    MCS_NO_VENDOR: '1',
    CHROME_PATH: chrome,
  })
  assert.equal(code, 1, output)
  const items = JSON.parse(output).items
  for (const name of ['playwright', 'puppeteer-core', 'subset-font']) {
    const item = items.find((entry) => entry.label === `运行依赖 ${name}`)
    assert.ok(item, `应输出 运行依赖 ${name}`)
    assert.equal(item.status, 'missing', `${name} 必须按外部 GZ_ROOT 的解析结果判断，不能因为插件根有依赖而报就绪`)
  }
})

test('preflight：依赖装在 GZ_ROOT 上层 node_modules 时能解析通过，headless shell 也校验', (t) => {
  const { root, browsersPath, chrome } = makeFakePreflightRuntime(t, { deps: 'hoisted' })
  const { code, output } = run(['preflight', '--page', '--cards', '--json'], {
    GZ_ROOT: root,
    DSH_HOME: join(root, '.dsh'),
    MCS_NO_VENDOR: '1',
    PLAYWRIGHT_BROWSERS_PATH: browsersPath,
    CHROME_PATH: chrome,
  })
  assert.equal(code, 0, output)
  const items = JSON.parse(output).items
  for (const name of ['playwright', 'puppeteer-core', 'subset-font']) {
    const item = items.find((entry) => entry.label === `运行依赖 ${name}`)
    assert.equal(item?.status, 'ok', `${name} 应能从上层 node_modules 解析`)
  }
  const chromium = items.find((entry) => entry.label === 'playwright chromium')
  assert.equal(chromium?.status, 'ok', 'headless shell 与完整 Chromium 都在时应通过')
  const chromeItem = items.find((entry) => entry.label === 'Chrome（PDF / 长图导出）')
  assert.equal(chromeItem?.status, 'ok', '系统 Chrome 可执行文件存在时应通过导出前置检查')
})

test('preflight：相对 GZ_ROOT 会先转成绝对路径，依赖按实际目录解析', (t) => {
  const { root, browsersPath, chrome } = makeFakePreflightRuntime(t, { deps: 'owned' })
  const base = dirname(root)
  const { code, output } = run(['preflight', '--page', '--cards', '--json'], {
    GZ_ROOT: basename(root),
    DSH_HOME: join(base, '.dsh'),
    MCS_NO_VENDOR: '1',
    PLAYWRIGHT_BROWSERS_PATH: browsersPath,
    CHROME_PATH: chrome,
  }, { cwd: base })
  assert.equal(code, 0, output)
})

test('preflight：符号链接 GZ_ROOT 会按真实路径解析上层依赖', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 创建符号链接需要额外权限')
    return
  }
  const { root, browsersPath, chrome } = makeFakePreflightRuntime(t, { deps: 'hoisted' })
  const links = makeTempDir(t, 'mcs-gz-links-')
  const alias = join(links, 'runtime')
  symlinkSync(root, alias, 'dir')
  const { code, output } = run(['preflight', '--page', '--cards', '--json'], {
    GZ_ROOT: alias,
    DSH_HOME: join(links, '.dsh'),
    MCS_NO_VENDOR: '1',
    PLAYWRIGHT_BROWSERS_PATH: browsersPath,
    CHROME_PATH: chrome,
  })
  assert.equal(code, 0, output)
})

test('preflight：依赖按实际技能脚本目录解析（skill 内局部 node_modules 也算）', (t) => {
  const { root, browsersPath, chrome } = makeFakePreflightRuntime(t, { deps: 'skill-local' })
  const { code, output } = run(['preflight', '--page', '--cards', '--json'], {
    GZ_ROOT: root,
    DSH_HOME: join(dirname(root), '.dsh'),
    MCS_NO_VENDOR: '1',
    PLAYWRIGHT_BROWSERS_PATH: browsersPath,
    CHROME_PATH: chrome,
  })
  assert.equal(code, 0, output)
})

test('preflight：只有完整 Chromium 缺 headless shell 时报缺；只有 headless shell 时通过', (t) => {
  const fullOnly = makeFakePreflightRuntime(t, { deps: 'owned', full: true, shell: false })
  const bad = run(['preflight', '--cards', '--json'], {
    GZ_ROOT: fullOnly.root,
    DSH_HOME: join(dirname(fullOnly.root), '.dsh'),
    MCS_NO_VENDOR: '1',
    PLAYWRIGHT_BROWSERS_PATH: fullOnly.browsersPath,
  })
  assert.equal(bad.code, 1, bad.output)
  const badItems = JSON.parse(bad.output).items
  assert.equal(badItems.find((entry) => entry.label === 'playwright chromium')?.status, 'missing')

  const shellOnly = makeFakePreflightRuntime(t, { deps: 'owned', full: false, shell: true })
  const good = run(['preflight', '--cards', '--json'], {
    GZ_ROOT: shellOnly.root,
    DSH_HOME: join(dirname(shellOnly.root), '.dsh'),
    MCS_NO_VENDOR: '1',
    PLAYWRIGHT_BROWSERS_PATH: shellOnly.browsersPath,
  })
  assert.equal(good.code, 0, good.output)
  const goodItems = JSON.parse(good.output).items
  assert.equal(goodItems.find((entry) => entry.label === 'playwright chromium')?.status, 'ok')
})

test('preflight --images：缺 ego-browser 时两项都报缺，并给 ego lite 修复路径', (t) => {
  const { code, output } = run(['preflight', '--images', '--json'], cleanEnv(t))
  assert.equal(code, 1, output)
  const parsed = JSON.parse(output)
  const images = parsed.items.filter((item) => item.section === '素材链路')
  const missing = images.filter((item) => item.status === 'missing').map((item) => item.label)
  assert.deepEqual(missing.sort(), ['ego-browser CLI', 'ego-browser skill'].sort(), 'CLI 与 skill 缺哪个都要点名')
  assert.ok(images.some((item) => item.label === 'ego lite 修复'), '缺依赖时要给修复路径，而不是只说“装”')
  assert.match(output, /references\/setup\.md/u)
  assert.match(output, /onboarding/u)
})

test('preflight 默认不查素材链路（只有 --images 才查）', (t) => {
  const { code, output } = run(['preflight', '--json'], cleanEnv(t))
  assert.equal(code, 1, output)
  const parsed = JSON.parse(output)
  assert.ok(!parsed.items.some((item) => item.section === '素材链路'), '默认自检不该把 ego-browser 判成必需依赖')
})

test('preflight --images：只在 ~/.local/bin 找到 CLI 时提示它不在 PATH', (t) => {
  const emptyBin = makeTempDir(t, 'mcs-nobin-')
  const fakeHome = makeTempDir(t, 'mcs-nohome-')
  const localBin = join(fakeHome, '.local', 'bin')
  mkdirSync(localBin, { recursive: true })
  writeFileSync(join(localBin, process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser'), '', 'utf8')
  const { output } = run(['preflight', '--images', '--json'], {
    PATH: emptyBin,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    DSH_HOME: join(fakeHome, '.dsh'),
    GZ_ROOT: '',
  })
  const images = JSON.parse(output).items.filter((item) => item.section === '素材链路')
  assert.ok(images.some((item) => item.label === 'ego-browser CLI' && item.status === 'ok'), '找到副本仍算就绪')
  assert.ok(images.some((item) => item.label === 'ego-browser 不在 PATH' && item.status === 'info'), '但必须提醒 Agent 叫不到命令')
})
