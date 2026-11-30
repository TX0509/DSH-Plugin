/**
 * assets/multichannel-story/scripts/video-fonts.mjs 的行为测试。
 *
 * 这里不联网、不碰真实字体：embedCss 是注入的假实现，只验证
 * 「标记块解析 → 用字摘要 → 替换 → 过期判定」这条链路，
 * 以及 mcs video-fonts 在没内联 / 改过文案时的退出码。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPTS = join(PLUGIN_DIR, 'assets', 'multichannel-story', 'scripts')
const MCS = join(SCRIPTS, 'mcs.mjs')

const videoFonts = await import(pathToFileURL(join(SCRIPTS, 'video-fonts.mjs')).href)

const COMPOSITION = `  <style>
    /* mcs:fonts:start ids=noto-serif-sc,noto-sans-sc */
    @font-face { font-family:'Noto Serif SC'; src: local('Noto Serif SC'); }
    /* mcs:fonts:end */
    #root{font-family:'Noto Serif SC',serif}
  </style>
  <div id="root"><h2 id="s1-title" data-hf-id="s1-title">11 天 &amp; 复职</h2></div>
  <script>
    const tl = gsap.timeline({ paused: true }); // 这里的字不算画面文字
  </script>`

const FAKE_CSS = "@font-face{font-family:'Noto Serif SC';src:url(data:font/woff2;base64,QUJD) format('woff2')}"
const fakeEmbed = async () => ({ css: FAKE_CSS, report: [{ id: 'noto-serif-sc', bytes: 2048 }] })

function makeProject(t, name = 's1') {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-video-fonts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'compositions'), { recursive: true })
  writeFileSync(join(dir, 'compositions', `${name}.html`), COMPOSITION, 'utf8')
  return dir
}

test('visibleText：只留画面文字，去掉注释/style/script 并解开实体', () => {
  const text = videoFonts.visibleText(COMPOSITION)
  assert.match(text, /11 天 & 复职/u)
  assert.ok(!text.includes('font-family'), '样式不能被当成用字')
  assert.ok(!text.includes('gsap.timeline'), '脚本不能被当成用字')
  assert.ok(!text.includes('mcs:fonts'), '标记块不能被当成用字')
})

test('textDigest：用字不变时与顺序无关，加字后摘要变化', () => {
  const a = videoFonts.textDigest('甲乙丙')
  const b = videoFonts.textDigest('丙甲乙')
  assert.equal(a.sha, b.sha, '顺序不该影响子集')
  assert.equal(a.chars, 3)
  const c = videoFonts.textDigest('甲乙丙丁')
  assert.notEqual(a.sha, c.sha)
  assert.equal(c.chars, 4)
})

test('fontBlockStatus：none / local-only / stale / fresh 四种状态', () => {
  assert.equal(videoFonts.fontBlockStatus('<style>#root{}</style>').state, 'none')

  const localOnly = COMPOSITION
  assert.equal(videoFonts.fontBlockStatus(localOnly).state, 'local-only')

  const inlined = videoFonts.replaceFontBlock(
    COMPOSITION,
    videoFonts.parseFontBlock(COMPOSITION),
    videoFonts.formatFontBlock(['noto-serif-sc'], FAKE_CSS, videoFonts.textDigest(videoFonts.visibleText(COMPOSITION))),
  )
  assert.equal(videoFonts.fontBlockStatus(inlined).state, 'fresh')

  // 改一个字但没重跑内联：sha 对不上，必须判过期
  const edited = inlined.replace('11 天', '11 天半')
  assert.equal(videoFonts.fontBlockStatus(edited).state, 'stale')
})

test('标记块残缺时直接报错，不猜边界', () => {
  const broken = COMPOSITION.replace('/* mcs:fonts:end */', '')
  assert.throws(() => videoFonts.parseFontBlock(broken), /mcs:fonts:end/u)
})

test('inlineProjectFonts：按文件内联、写回、可重复跑且幂等', async (t) => {
  const dir = makeProject(t)
  const first = await videoFonts.inlineProjectFonts(dir, { embedCss: fakeEmbed })
  assert.equal(first.ok, true)
  assert.deepEqual(first.items.map((item) => item.state), ['fresh'])

  const html = readFileSync(join(dir, 'compositions', 's1.html'), 'utf8')
  assert.ok(html.includes('data:font/woff2;base64,QUJD'), '要真的把子集写进 @font-face')
  assert.ok(!html.includes("local('Noto Serif SC')"), '内联后不再靠 local() 兜底')
  assert.match(html, /mcs:fonts:start ids=noto-serif-sc,noto-sans-sc sha=[0-9a-f]{12} chars=\d+/u)

  const again = await videoFonts.inlineProjectFonts(dir, { embedCss: fakeEmbed })
  assert.equal(again.ok, true)
  assert.equal(readFileSync(join(dir, 'compositions', 's1.html'), 'utf8'), html, '重复内联结果应完全一致')
  assert.equal(videoFonts.fontBlockStatus(html).state, 'fresh')
})

test('inlineProjectFonts --check（dryRun）不写文件', async (t) => {
  const dir = makeProject(t)
  const before = readFileSync(join(dir, 'compositions', 's1.html'), 'utf8')
  const result = await videoFonts.inlineProjectFonts(dir, { dryRun: true })
  assert.equal(result.items[0].state, 'local-only')
  assert.equal(readFileSync(join(dir, 'compositions', 's1.html'), 'utf8'), before)
})

test('mcs video-fonts --check：没内联时以非 0 退出', (t) => {
  const dir = makeProject(t)
  // --check 是纯静态检查：把 DSH_HOME 指到空目录，确保它不依赖本机装没装 dsh-guizang-design。
  const emptyHome = mkdtempSync(join(tmpdir(), 'mcs-empty-dsh-'))
  t.after(() => rmSync(emptyHome, { recursive: true, force: true }))
  const run = () => spawnSync(process.execPath, [MCS, 'video-fonts', dir, '--check'], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, DSH_HOME: emptyHome },
  })

  const localOnly = run()
  assert.equal(localOnly.status, 1, `${localOnly.stdout}${localOnly.stderr}`)
  assert.match(`${localOnly.stdout}${localOnly.stderr}`, /未内联|local-only/u)
})

test('旧骨架（没有标记块）不能被当成已内联：以非 0 退出并说明怎么补', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-legacy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'compositions'), { recursive: true })
  writeFileSync(join(dir, 'compositions', 's1.html'),
    '<template>\n<style>\n@font-face { font-family:\'SongtiSc\'; src: local(\'Songti SC\'); }\n</style>\n<div>旧</div>\n</template>\n',
    'utf8')

  const result = spawnSync(process.execPath, [MCS, 'video-fonts', dir, '--check'], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`)
  assert.match(`${result.stdout}${result.stderr}`, /标记块|旧骨架/u)
})

test('标记块里写了不支持/拼错的字体 id：直接报错，不静默换字体', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-bad-id-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'compositions'), { recursive: true })
  writeFileSync(join(dir, 'compositions', 's1.html'),
    COMPOSITION.replace('noto-serif-sc,noto-sans-sc', 'noto-seirf-sc,noto-sans-sc'), 'utf8')

  const result = await videoFonts.inlineProjectFonts(dir, { embedCss: fakeEmbed })
  assert.equal(result.items[0].state, 'error')
  assert.match(result.items[0].message, /不在支持列表/u)
  // 失败的文件不能被改写
  assert.match(readFileSync(join(dir, 'compositions', 's1.html'), 'utf8'), /noto-seirf-sc/u)
})

test('embedCss 没给出 data URL（例如上游退回在线字体）时判失败，不写盘', async (t) => {
  const dir = makeProject(t)
  const before = readFileSync(join(dir, 'compositions', 's1.html'), 'utf8')
  const noInline = async () => ({
    css: "@font-face{font-family:'Noto Serif SC';src:local('Noto Serif SC')}",
    report: [{ id: 'noto-serif-sc', bytes: 0 }],
  })

  const result = await videoFonts.inlineProjectFonts(dir, { embedCss: noInline })
  assert.equal(result.items[0].state, 'local-only')
  assert.equal(readFileSync(join(dir, 'compositions', 's1.html'), 'utf8'), before, '自校验没过就不能写')

  // 让 mcs 也走这个“没有 data URL”的假实现：命令必须以非 0 退出，不能报成功。
  const gzRoot = mkdtempSync(join(tmpdir(), 'mcs-fake-gz-'))
  t.after(() => rmSync(gzRoot, { recursive: true, force: true }))
  const scripts = join(gzRoot, 'skills', 'guizang-page-skill', 'scripts')
  mkdirSync(scripts, { recursive: true })
  writeFileSync(join(scripts, 'gz-fonts.mjs'), `export async function embedCss() {
  return { css: "@font-face{font-family:'Noto Serif SC';src:local('Noto Serif SC')}", report: [] }
}
`, 'utf8')
  const cli = spawnSync(process.execPath, [MCS, 'video-fonts', dir], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GZ_ROOT: gzRoot },
  })
  assert.notEqual(cli.status, 0, '没能内联时命令不能退 0')
})

test('越界的数字实体不抛异常，只保留原文', () => {
  assert.doesNotThrow(() => videoFonts.visibleText('&#x110000; &#xD800; &#x41;'))
  const digest = videoFonts.textDigest(videoFonts.visibleText('&#x110000;'))
  assert.ok(digest.chars > 0)
})

test('空 compositions 目录：提示先跑 scaffold，而不是说“没有标记块”', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-empty-comps-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'compositions'), { recursive: true })
  const emptyHome = mkdtempSync(join(tmpdir(), 'mcs-empty-dsh-'))
  t.after(() => rmSync(emptyHome, { recursive: true, force: true }))

  const result = spawnSync(process.execPath, [MCS, 'video-fonts', dir, '--check'], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, DSH_HOME: emptyHome },
  })
  assert.equal(result.status, 1)
  assert.match(`${result.stdout}${result.stderr}`, /没有 html|生成骨架/u)
})

test('--json 输出统一成 { ok, items }，且下载日志不污染 stdout', (t) => {
  const dir = makeProject(t)
  const result = spawnSync(process.execPath, [MCS, 'video-fonts', dir, '--check', '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  })
  const payload = JSON.parse(result.stdout)
  assert.equal(typeof payload.ok, 'boolean')
  assert.ok(Array.isArray(payload.items))
  assert.equal(payload.items[0].file, 's1.html')
})

test('合成文件是符号链接时拒绝写入（平台不支持符号链接则跳过）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-symlink-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'compositions'), { recursive: true })
  const outside = join(dir, 'outside.html')
  writeFileSync(outside, COMPOSITION, 'utf8')
  try {
    symlinkSync(outside, join(dir, 'compositions', 's1.html'))
  } catch {
    t.skip('当前环境不能创建符号链接')
    return
  }

  const result = await videoFonts.inlineProjectFonts(dir, { embedCss: fakeEmbed })
  assert.equal(result.items[0].state, 'error')
  assert.match(result.items[0].message, /符号链接/u)
  assert.equal(readFileSync(outside, 'utf8'), COMPOSITION, '不能顺着链接写到工程外')
})

test('mcs check：字体问题默认只警告，--strict-fonts 时计入退出码', (t) => {
  const dir = makeProject(t) // 只有 local() 兜底，没内联
  const stubDir = mkdtempSync(join(tmpdir(), 'mcs-hf-'))
  t.after(() => rmSync(stubDir, { recursive: true, force: true }))
  const stub = join(stubDir, 'hyperframes.mjs')
  writeFileSync(stub, [
    'console.log(JSON.stringify({ ok: true, lint: { ok: true, errorCount: 0, warningCount: 0, findings: [] } }))',
    'process.exit(0)',
  ].join('\n'), 'utf8')

  const run = (extra) => spawnSync(process.execPath, [MCS, 'check', dir, ...extra], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, HYPERFRAMES_CLI: stub },
  })

  const relaxed = run([])
  assert.equal(relaxed.status, 0, `${relaxed.stdout}${relaxed.stderr}`)
  assert.match(relaxed.stdout, /字体 compositions\/s1\.html/u, '默认也要把问题列出来')
  assert.match(relaxed.stdout, /通过：是/u)

  const strict = run(['--strict-fonts'])
  assert.equal(strict.status, 1, '严格模式必须把字体问题算进退出码')
  assert.match(strict.stdout, /--strict-fonts/u)
})
