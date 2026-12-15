/**
 * assets/multichannel-story/scripts/scaffold-video.py 的行为测试。
 *
 * 重点两条：`--force` 必须保护逐场手改过的 compositions/sN.html；
 * `--check` 找不到/跑不通校验时不能静默“跳过并退 0”。
 * 没有 Python 的环境整组跳过（脚本本身要靠它跑）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPTS = join(PLUGIN_DIR, 'assets', 'multichannel-story', 'scripts')
const SCAFFOLD = join(SCRIPTS, 'scaffold-video.py')

/** Windows 上 `python` 往往是 Store 别名，优先 `py -3`。 */
function findPython() {
  for (const [command, prefix] of [['py', ['-3']], ['python3', []], ['python', []]]) {
    const probe = spawnSync(command, [...prefix, '--version'], { encoding: 'utf8', windowsHide: true })
    if (probe.status === 0) return { command, prefix }
  }
  return undefined
}

const PYTHON = findPython()

/**
 * 默认加 `--no-fonts`：绝大多数用例只关心结构，不该被联网取字体拖慢或拖挂。
 * 专门测字体内联的用例传 { inline: true }，并用假的 GZ_ROOT 把下载换成桩。
 */
function runScaffold(args, env, { inline = false } = {}) {
  const finalArgs = inline ? args : [...args, '--no-fonts']
  const result = spawnSync(PYTHON.command, [...PYTHON.prefix, SCAFFOLD, ...finalArgs], {
    encoding: 'utf8',
    windowsHide: true,
    env: env === undefined ? process.env : { ...process.env, ...env },
  })
  return { code: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

const SCENES = {
  title: '测试短片',
  width: 1080,
  height: 1920,
  fps: 30,
  scenes: [
    { id: 's1', start: 0, duration: 3, title: ['第一场'] },
    { id: 's2', start: 3, duration: 2, title: ['第二场'] },
  ],
}

function makeProject(t, scenes = SCENES) {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-scaffold-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'assets'), { recursive: true })
  writeFileSync(join(dir, 'assets', 'gsap.min.js'), '// gsap\n', 'utf8')
  writeFileSync(join(dir, 'scenes.json'), JSON.stringify(scenes, null, 2), 'utf8')
  return dir
}

const skipNoPython = () => (PYTHON === undefined ? '没有可用的 Python' : false)

test('首次生成：index.html 与每场子合成都在', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t)
  const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
  assert.equal(code, 0, output)
  assert.ok(existsSync(join(dir, 'index.html')))
  assert.ok(existsSync(join(dir, 'compositions', 's1.html')))
  assert.ok(existsSync(join(dir, 'compositions', 's2.html')))
})

/** 假 dsh-guizang-design：只提供 gz-fonts.mjs，embedCss 直接返回一段带 data URL 的 CSS。 */
function makeFakeGuizang(t, { body } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mcs-fake-gz-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const scripts = join(root, 'skills', 'guizang-page-skill', 'scripts')
  mkdirSync(scripts, { recursive: true })
  writeFileSync(join(scripts, 'gz-fonts.mjs'), body ?? `export async function embedCss(ids, text) {
  return {
    css: "@font-face{font-family:'Noto Serif SC';src:url(data:font/woff2;base64,QUJD) format('woff2')}",
    report: [{ id: ids[0], bytes: 1024 }],
  }
}
`, 'utf8')
  return root
}

test('生成的骨架只用 OFL 字体，不带 Songti SC / Heiti SC', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t)
  const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
  assert.equal(code, 0, output)
  const html = readFileSync(join(dir, 'compositions', 's1.html'), 'utf8')
  assert.ok(!/SongtiSc|HeitiSc/u.test(html), '不能再生成 Apple 系统字体别名')
  assert.match(html, /mcs:fonts:start ids=noto-serif-sc,noto-sans-sc/u, '要留字体标记块')
  assert.match(html, /font-family:'Noto Serif SC',serif/u)
  assert.match(html, /font-family:'Noto Sans SC',sans-serif/u)
  assert.ok(!html.includes('data:font/woff2'), '--no-fonts 时不该有内联子集')
})

test('生成后自动内联字体子集：标记块带 sha，根合成不带（没有正文）', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t)
  const gzRoot = makeFakeGuizang(t)
  const { code, output } = runScaffold(
    ['--dir', dir, '--scenes', join(dir, 'scenes.json')],
    { GZ_ROOT: gzRoot },
    { inline: true },
  )
  assert.equal(code, 0, output)
  assert.match(output, /视频字体/u)
  const html = readFileSync(join(dir, 'compositions', 's1.html'), 'utf8')
  assert.ok(html.includes('data:font/woff2;base64,QUJD'), '要真的内联进子合成')
  assert.match(html, /mcs:fonts:start[^\n]*sha=[0-9a-f]{12} chars=\d+/u)
  const index = readFileSync(join(dir, 'index.html'), 'utf8')
  assert.ok(!index.includes('mcs:fonts:start'), '根合成没有正文，不该有标记块')
  assert.ok(!index.includes('data:font/woff2'), '根合成不需要内联子集')
})

test('字体内联失败只警告，仍然生成可用的骨架', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t)
  const gzRoot = makeFakeGuizang(t, {
    body: 'export async function embedCss() { throw new Error("fetch failed") }\n',
  })
  const { code, output } = runScaffold(
    ['--dir', dir, '--scenes', join(dir, 'scenes.json')],
    { GZ_ROOT: gzRoot },
    { inline: true },
  )
  assert.equal(code, 0, output)
  assert.match(output, /字体内联失败|fetch failed/u)
  const html = readFileSync(join(dir, 'compositions', 's1.html'), 'utf8')
  assert.ok(html.includes("local('Noto Serif SC')"), '失败时保留 local() 兜底')
  assert.ok(!html.includes('data:font/woff2'))
})

test('不加 --force 时拒绝覆盖逐场手改的 compositions', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t)
  const sceneFile = join(dir, 'compositions', 's1.html')
  assert.equal(runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')]).code, 0)
  const edited = readFileSync(sceneFile, 'utf8') + '\n<!-- 手改标记 -->\n'
  writeFileSync(sceneFile, edited, 'utf8')

  const blocked = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
  assert.equal(blocked.code, 1, blocked.output)
  assert.match(blocked.output, /compositions\/s1\.html/u)
  assert.match(blocked.output, /--force/u)
  assert.equal(readFileSync(sceneFile, 'utf8'), edited, '手改的场景文件不得被覆盖')

  const forced = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json'), '--force'])
  assert.equal(forced.code, 0, forced.output)
  assert.ok(!readFileSync(sceneFile, 'utf8').includes('手改标记'), '--force 才允许覆盖')
})

test('缺旁白音频时直接失败，不写出指向空文件的音轨', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const scenes = { ...SCENES, voice: { src: 'assets/imported/vo.mp3' } }
  const dir = makeProject(t, scenes)
  const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
  assert.equal(code, 1, output)
  assert.match(output, /旁白音频/u)
  assert.ok(!existsSync(join(dir, 'index.html')), '失败时不应留下半个工程')
})

test('photo 缺图时直接失败，且一个文件都不写', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t, {
    ...SCENES,
    scenes: [
      { id: 's1', start: 0, duration: 3, kind: 'photo', photo: 'assets/imported/missing.jpg', title: ['缺图'] },
      { id: 's2', start: 3, duration: 2, title: ['第二场'] },
    ],
  })
  const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
  assert.equal(code, 1, output)
  assert.match(output, /photo/u)
  assert.match(output, /找不到/u)
  assert.ok(!existsSync(join(dir, 'index.html')), '缺图时不能留下 index.html')
  assert.ok(!existsSync(join(dir, 'compositions')), '缺图时不能留下 compositions/')
})

test('场景 id 会被写进文件名：白名单外的 id 直接失败', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t, {
    ...SCENES,
    scenes: [{ id: '../escape', start: 0, duration: 3, title: ['x'] }],
  })
  const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
  assert.equal(code, 1, output)
  assert.match(output, /场景 id/u)
  assert.ok(!existsSync(join(dir, 'index.html')))
})

test('--check 走 mcs.mjs：校验跑不通时以非 0 退出', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t)
  const stubDir = mkdtempSync(join(tmpdir(), 'mcs-scaffold-cli-'))
  t.after(() => rmSync(stubDir, { recursive: true, force: true }))
  const stub = join(stubDir, 'hyperframes.mjs')
  writeFileSync(stub, 'console.log("definitely not json")\nprocess.exit(0)\n', 'utf8')

  const { code, output } = runScaffold(
    ['--dir', dir, '--scenes', join(dir, 'scenes.json'), '--check'],
    { HYPERFRAMES_CLI: stub },
  )
  assert.equal(code, 1, output)
  assert.match(output, /hyperframes check/u)
})

test('scaffold-video.py 语法可解析（不生成 __pycache__）', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const result = spawnSync(PYTHON.command, [...PYTHON.prefix, '-c',
    'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())', SCAFFOLD], {
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
})

/** 用假 os.replace 在指定目标的「暂存文件 → 正式目标」替换处失败，验证 commit_files 回滚。 */
function runCommitWithFailure(t, dir, files, failRelative) {
  const script = [
    'import importlib.util, json, os, sys',
    'spec = importlib.util.spec_from_file_location("scaffold_video", sys.argv[1])',
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'proj = sys.argv[2]',
    'fail_dst = os.path.abspath(os.path.join(proj, *sys.argv[3].split("/")))',
    'files = json.loads(sys.argv[4])',
    'real_replace = os.replace',
    'def flaky_replace(src, dst):',
    '    norm_src = str(src).replace("\\\\", "/")',
    '    staged = ".scaffold-" in norm_src and "/backup/" not in norm_src',
    '    if staged and os.path.abspath(dst) == fail_dst:',
    '        raise OSError("simulated replace failure")',
    '    return real_replace(src, dst)',
    'os.replace = flaky_replace',
    'try:',
    '    mod.commit_files(proj, files)',
    'except RuntimeError as error:',
    '    print(str(error))',
    '    sys.exit(0)',
    'print("NO ERROR")',
    'sys.exit(2)',
  ].join('\n')
  return spawnSync(PYTHON.command, [...PYTHON.prefix, '-B', '-c', script, SCAFFOLD, dir, failRelative, JSON.stringify(files)], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  })
}

const ROLLBACK_FILES = {
  'index.html': 'new index',
  'compositions/s1.html': 'new s1',
  'compositions/s2.html': 'new s2',
}

test('commit_files：子合成替换失败时回滚已替换文件，并清理暂存/备份', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = miseEnPlace(t)
  const result = runCommitWithFailure(t, dir, ROLLBACK_FILES, 'compositions/s2.html')
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
  assert.match(result.stdout, /已回滚/u)
  assert.match(result.stdout, /替换 compositions\/s2\.html 失败/u)
  assert.ok(!/Traceback/u.test(`${result.stdout}${result.stderr}`), '错误信息应整洁，不甩 traceback')
  assert.equal(readFileSync(join(dir, 'index.html'), 'utf8'), 'old index')
  assert.equal(readFileSync(join(dir, 'compositions', 's1.html'), 'utf8'), 'old s1')
  assert.equal(readFileSync(join(dir, 'compositions', 's2.html'), 'utf8'), 'old s2')
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.startsWith('.scaffold-')),
    [],
    '回滚成功后应清掉暂存与备份目录',
  )
})

test('commit_files：只在替换 index.html 时失败也要回滚子合成、保留旧入口', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = miseEnPlace(t)
  const result = runCommitWithFailure(t, dir, ROLLBACK_FILES, 'index.html')
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
  assert.match(result.stdout, /已回滚/u)
  assert.match(result.stdout, /替换 index\.html 失败/u)
  assert.equal(readFileSync(join(dir, 'index.html'), 'utf8'), 'old index')
  assert.equal(readFileSync(join(dir, 'compositions', 's1.html'), 'utf8'), 'old s1')
  assert.equal(readFileSync(join(dir, 'compositions', 's2.html'), 'utf8'), 'old s2')
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('.scaffold-')), [])
})

test('commit_files：新工程首次落盘失败时回滚新建文件并删除新建的空 compositions 目录', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t)
  const before = readdirSync(dir).sort()
  const result = runCommitWithFailure(t, dir, ROLLBACK_FILES, 'index.html')
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
  assert.match(result.stdout, /已回滚/u)
  assert.ok(!existsSync(join(dir, 'index.html')), '新建的 index.html 要撤销')
  assert.ok(!existsSync(join(dir, 'compositions')), '本次新建且回滚后为空的 compositions/ 要删除')
  assert.deepEqual(readdirSync(dir).sort(), before, '工程目录应恢复到提交前')
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('.scaffold-')), [])
})

test('compositions 是符号链接（有效或悬空）时拒绝，工程外不落盘也不留临时目录', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  if (process.platform === 'win32') {
    t.skip('Windows 创建符号链接需要额外权限')
    return
  }
  for (const dangling of [false, true]) {
    const dir = makeProject(t)
    const outside = mkdtempSync(join(tmpdir(), 'mcs-outside-'))
    t.after(() => rmSync(outside, { recursive: true, force: true }))
    const target = dangling ? join(outside, 'not-yet-there') : outside
    symlinkSync(target, join(dir, 'compositions'))
    const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
    assert.equal(code, 1, output)
    assert.match(output, /compositions.*符号链接/u)
    assert.ok(!/Traceback/u.test(output), '失败信息应整洁')
    assert.ok(!existsSync(join(outside, 's1.html')) && !existsSync(join(outside, 's2.html')),
      '不能顺着 compositions 链接把子合成写到工程外')
    assert.ok(!existsSync(join(dir, 'index.html')), '拒绝后不能写 index.html')
    assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('.scaffold-')), [])
  }
})

test('commit_files：目标位置是目录时给出整洁错误，不改动其它旧文件', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t)
  assert.equal(runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')]).code, 0)
  const oldIndex = readFileSync(join(dir, 'index.html'), 'utf8')
  const oldS1 = readFileSync(join(dir, 'compositions', 's1.html'), 'utf8')
  rmSync(join(dir, 'compositions', 's2.html'))
  mkdirSync(join(dir, 'compositions', 's2.html'))

  const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json'), '--force'])
  assert.equal(code, 1, output)
  assert.match(output, /目标不是普通文件/u)
  assert.ok(!/Traceback/u.test(output), '失败信息不应包含 Python traceback')
  assert.equal(readFileSync(join(dir, 'index.html'), 'utf8'), oldIndex)
  assert.equal(readFileSync(join(dir, 'compositions', 's1.html'), 'utf8'), oldS1)
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('.scaffold-')).length, 0)
})

/** 给 commit_files 回滚测试准备旧文件：入口 + 两场子合成。 */
function miseEnPlace(t) {
  const dir = makeProject(t)
  mkdirSync(join(dir, 'compositions'), { recursive: true })
  writeFileSync(join(dir, 'index.html'), 'old index', 'utf8')
  writeFileSync(join(dir, 'compositions', 's1.html'), 'old s1', 'utf8')
  writeFileSync(join(dir, 'compositions', 's2.html'), 'old s2', 'utf8')
  return dir
}

// ---------------------------------------------------------------- 输入校验与转义

test('场景 id 重复时直接失败，且不留下半个工程', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t, {
    ...SCENES,
    scenes: [
      { id: 's1', start: 0, duration: 2, title: ['一'] },
      { id: 's1', start: 2, duration: 2, title: ['二'] },
    ],
  })
  const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
  assert.equal(code, 1, output)
  assert.match(output, /id 重复/u)
  assert.ok(!existsSync(join(dir, 'index.html')))
  assert.ok(!existsSync(join(dir, 'compositions')), '校验失败时不能留下 compositions/')
})

test('首场不从 start=0 开始 / 末场超出 duration 时失败', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const late = makeProject(t, { ...SCENES, scenes: [{ id: 's1', start: 3, duration: 2, title: ['晚'] }] })
  const lateRun = runScaffold(['--dir', late, '--scenes', join(late, 'scenes.json')])
  assert.equal(lateRun.code, 1, lateRun.output)
  assert.match(lateRun.output, /首场必须从 start=0/u)

  const over = makeProject(t, {
    ...SCENES,
    duration: 4,
    scenes: [
      { id: 's1', start: 0, duration: 3, title: ['一'] },
      { id: 's2', start: 3, duration: 2, title: ['二'] },
    ],
  })
  const overRun = runScaffold(['--dir', over, '--scenes', join(over, 'scenes.json')])
  assert.equal(overRun.code, 1, overRun.output)
  assert.match(overRun.output, /超过 duration/u)
})

test('文案里的 HTML/CSS 注入被转义，不会逃出 <title>/属性/CSS', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t, {
    ...SCENES,
    scenes: [
      {
        id: 's1',
        start: 0,
        duration: 3,
        kind: 'photo',
        photo: 'assets/photo.jpg',
        photoPos: '50% 40%',
        title: ['</title><script>alert(1)</script>'],
        body: 'a < b & "c"',
      },
    ],
  })
  // photo 必须存在，否则会在校验阶段失败；这里只测转义，给它一个占位文件。
  writeFileSync(join(dir, 'assets', 'photo.jpg'), 'not a real image', 'utf8')
  const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
  assert.equal(code, 0, output)
  const html = readFileSync(join(dir, 'compositions', 's1.html'), 'utf8')
  assert.ok(!html.includes('</title><script>alert(1)</script>'), 'title 里的 </title> 必须被转义')
  assert.ok(html.includes('&lt;script&gt;'), '脚本标签要转义成实体')
  assert.ok(html.includes('&lt;') && html.includes('&amp;'), '正文里的 < 与 & 都要转义')
  const index = readFileSync(join(dir, 'index.html'), 'utf8')
  assert.ok(!index.includes('</title><script>'), '根合成里的变量也要转义')
})

test('photoPos 只接受 object-position 写法，挡住任意 CSS 声明', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t, {
    ...SCENES,
    scenes: [
      {
        id: 's1',
        start: 0,
        duration: 3,
        kind: 'photo',
        photo: 'assets/photo.jpg',
        photoPos: '50% 40%; background: url(evil)',
        title: ['x'],
      },
    ],
  })
  writeFileSync(join(dir, 'assets', 'photo.jpg'), 'placeholder', 'utf8')
  const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
  assert.equal(code, 1, output)
  assert.match(output, /photoPos/u)
})

test('旁白只接受工程内相对路径，且损坏/空文件要硬失败', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  // 绝对路径：直接拒绝（写成浏览器加载不到的 src 等于静音成片）。
  const absDir = makeProject(t, { ...SCENES, voice: { src: '/tmp/vo.mp3' } })
  const absRun = runScaffold(['--dir', absDir, '--scenes', join(absDir, 'scenes.json')])
  assert.equal(absRun.code, 1, absRun.output)
  assert.match(absRun.output, /相对路径|工程内/u)

  // 0 字节音频：读不出时长，必须失败而不是打印一句警告继续。
  const emptyDir = makeProject(t, { ...SCENES, voice: { src: 'assets/imported/vo.mp3' } })
  mkdirSync(join(emptyDir, 'assets', 'imported'), { recursive: true })
  writeFileSync(join(emptyDir, 'assets', 'imported', 'vo.mp3'), '', 'utf8')
  const emptyRun = runScaffold(['--dir', emptyDir, '--scenes', join(emptyDir, 'scenes.json')])
  assert.equal(emptyRun.code, 1, emptyRun.output)
  assert.match(emptyRun.output, /旁白音频/u)
})

// ---------------------------------------------------------------- 画幅与安全区

test('1920×1080 横屏：边距按宽度缩放，安全区按方形/横屏推导', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t, { ...SCENES, width: 1920, height: 1080 })
  const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
  assert.equal(code, 0, output)
  const index = readFileSync(join(dir, 'index.html'), 'utf8')
  assert.ok(index.includes('data-width="1920"'), '根合成要写 1920 宽')
  assert.ok(index.includes('data-height="1080"'), '根合成要写 1080 高')
  const html = readFileSync(join(dir, 'compositions', 's1.html'), 'utf8')
  assert.ok(html.includes('left:128px;right:128px'), '左右边距 = round(72 * 1920 / 1080) = 128px')
  assert.match(output, /1920×1080（16:9）/u, '生成日志要报画幅与约分后的比例')
  assert.match(output, /top 65 \/ bottom 1015/u,
    '横屏安全区 = round(1080 * 0.06) / round(1080 * 0.94)')
})

test('显式 safe 覆盖推导值（绝对像素，照片遮罩底部也跟着走）', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t, {
    ...SCENES,
    width: 1920,
    height: 1080,
    safe: { top: 40, bottom: 900 },
    scenes: [{ id: 's1', start: 0, duration: 3, kind: 'photo', photo: 'assets/p.jpg', title: ['一'] }],
  })
  writeFileSync(join(dir, 'assets', 'p.jpg'), 'placeholder', 'utf8')
  const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
  assert.equal(code, 0, output)
  assert.match(output, /显式 safe/u, '日志要标出安全区来自显式 safe')
  assert.match(output, /top 40 \/ bottom 900/u)
  const html = readFileSync(join(dir, 'compositions', 's1.html'), 'utf8')
  assert.ok(html.includes('top:62px'), 'kicker = safe.top + 22 = 62px，说明没用推导的 87px')
  assert.ok(!html.includes('top:87px'), '不能再出现横屏推导的 kicker 位置')
  assert.ok(html.includes('padding:0 0 180px'), '照片遮罩底部 = height - safe.bottom = 1080 - 900')
})

test('非法 safe 直接失败，且一个文件都不写', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const cases = [
    ['top ≥ bottom', { top: 900, bottom: 400 }],
    ['负数', { top: -1, bottom: 900 }],
    ['超过 height', { top: 40, bottom: 2000 }],
    ['非数值', { top: '40', bottom: 900 }],
    ['不是对象', 168],
    ['显式 null', null],
  ]
  for (const [label, safe] of cases) {
    const dir = makeProject(t, { ...SCENES, safe })
    const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
    assert.equal(code, 1, `${label} 应该失败：${output}`)
    assert.match(output, /safe/u, `${label} 的错误信息要提到 safe`)
    assert.ok(!existsSync(join(dir, 'index.html')), `${label} 失败后不能留下 index.html`)
    assert.ok(!existsSync(join(dir, 'compositions')), `${label} 失败后不能留下 compositions/`)
  }
})

test('1080×1920 默认画幅的排版量没被改坏（72 / 190 / 250）', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t)
  const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
  assert.equal(code, 0, output)
  const html = readFileSync(join(dir, 'compositions', 's1.html'), 'utf8')
  assert.ok(html.includes('left:72px;right:72px'), '1080 宽仍是 72px 边距')
  assert.ok(html.includes('top:190px'), 'kicker 仍贴顶部安全区：168 + 22 = 190px')
  assert.ok(html.includes('top:250px'), '标题默认位仍是 round(1920 * 0.13) = 250px')
  assert.match(output, /9:16 抖音基准推导/u)
  assert.match(output, /top 168 \/ bottom 1330/u, '9:16 老安全区一个像素都不能变')
})

test('1080×1440 竖版 3:4：安全区按竖屏推导（5% / 8%），kicker 与标题位跟着走', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const dir = makeProject(t, { ...SCENES, width: 1080, height: 1440 })
  const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
  assert.equal(code, 0, output)
  const index = readFileSync(join(dir, 'index.html'), 'utf8')
  assert.ok(index.includes('data-width="1080"'), '根合成要写 1080 宽')
  assert.ok(index.includes('data-height="1440"'), '根合成要写 1440 高')
  assert.match(output, /1080×1440（3:4）/u, '生成日志要报画幅与约分后的比例')
  assert.match(output, /按竖屏推导/u, '3:4 不该走 9:16 的抖音基准')
  assert.match(output, /top 72 \/ bottom 1325/u,
    '竖版安全区 = round(1440 * 0.05) / round(1440 * 0.92)')
  const html = readFileSync(join(dir, 'compositions', 's1.html'), 'utf8')
  assert.ok(html.includes('left:72px;right:72px'), '1080 宽仍是 72px 边距')
  assert.ok(html.includes('top:94px'), 'kicker = 顶部安全区 72 + 22 = 94px')
  assert.ok(html.includes('top:187px'), '标题默认位 = round(1440 * 0.13) = 187px')
})

test('宽高为奇数直接失败（H.264 的 yuv420p 要求偶数）', (t) => {
  const reason = skipNoPython()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  for (const [label, size] of [['宽', { width: 1081 }], ['高', { height: 1921 }]]) {
    const dir = makeProject(t, { ...SCENES, ...size })
    const { code, output } = runScaffold(['--dir', dir, '--scenes', join(dir, 'scenes.json')])
    assert.equal(code, 1, `${label}为奇数应该失败：${output}`)
    assert.match(output, /偶数/u, `${label}为奇数时错误信息要说明原因`)
    assert.ok(!existsSync(join(dir, 'index.html')), `${label}为奇数时不能留下 index.html`)
  }
})
