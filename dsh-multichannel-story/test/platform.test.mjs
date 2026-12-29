/**
 * 跨平台（macOS / Windows）回归测试。
 *
 * 没有 Windows 真机，就把「Windows 上一定会坏」的几件事做成可执行的证据：
 *   1. 行尾：CRLF 检出的副本也要通过 MANIFEST 校验（哈希先归一化）；
 *   2. 约定：文本按 LF 检入、图片按二进制；
 *   3. 代码：不读 `process.env.HOME`、不通过 shell 起子进程、安装器在 Windows 用 junction；
 *   4. 文档：README 有「支持平台」小节并点名 macOS / Windows。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import assetHash from '../scripts/asset-hash.cjs'

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// 与 scripts/check-package.cjs 共用同一份跨平台审计，避免测试里再抄一份清单/正则。
const { auditPlatform, nodeEntries, rootRuntimeModules } = createRequire(import.meta.url)(join(PLUGIN_DIR, 'scripts', 'platform-audit.cjs'))
const read = (relative) => readFileSync(join(PLUGIN_DIR, relative), 'utf8')

function copyPackage(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-platform-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  cpSync(PLUGIN_DIR, dir, { recursive: true })
  return dir
}

const runNode = (cwd, args) => {
  const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true })
  return { code: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

test('哈希：CRLF 与 LF 的文本文件哈希一致，二进制仍按原始字节', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-hash-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lf = join(dir, 'doc.md')
  const crlf = join(dir, 'doc-crlf.md')
  writeFileSync(lf, '# 标题\n\n正文\n', 'utf8')
  writeFileSync(crlf, '# 标题\r\n\r\n正文\r\n', 'utf8')
  assert.equal(assetHash.hashFile(crlf), assetHash.hashFile(lf), 'CRLF 检出不应该让清单失配')

  const pngA = join(dir, 'a.png')
  const pngB = join(dir, 'b.png')
  writeFileSync(pngA, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))
  writeFileSync(pngB, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0b]))
  assert.notEqual(assetHash.hashFile(pngA), assetHash.hashFile(pngB), '二进制不能做归一化')
})

test('哈希：非法 UTF-8 的文件不做有损归一化', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-hash-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const crlf = join(dir, 'broken-crlf.md')
  const lf = join(dir, 'broken-lf.md')
  writeFileSync(crlf, Buffer.from([0x23, 0x20, 0xff, 0x0d, 0x0a]))
  writeFileSync(lf, Buffer.from([0x23, 0x20, 0xff, 0x0a]))
  assert.notEqual(assetHash.hashFile(crlf), assetHash.hashFile(lf), '非法 UTF-8 必须按原始字节比较')
})

test('Windows 模拟：CRLF 检出仍能通过 LF 记录的 MANIFEST 校验', (t) => {
  const dir = copyPackage(t)
  const assets = join(dir, 'assets', 'multichannel-story')
  const target = join(assets, 'SKILL.md')
  const before = JSON.parse(readFileSync(join(assets, 'MANIFEST.json'), 'utf8')).files['SKILL.md']
  // 模拟 core.autocrlf=true 的检出：内容换成 CRLF，MANIFEST 保持仓库里的 LF 哈希不动。
  // 没有哈希归一化时，这一步在 Windows 上会让整个 `assets match MANIFEST` 失配。
  // 先归一化再转：工作副本本来就是 CRLF 时（Windows 上属性还没生效），直接 replace 会得到 \r\r\n，
  // 而归一化只认 \r\n，残留的 \r 会让这条测试在它要验证的平台上自己挂掉。
  const lfText = readFileSync(target, 'utf8').replace(/\r\n/gu, '\n')
  writeFileSync(target, lfText.replace(/\n/gu, '\r\n'), 'utf8')

  const check = runNode(dir, [join(dir, 'scripts', 'check-package.cjs'), dir])
  assert.equal(check.code, 0, check.output)
  assert.match(check.output, /assets match MANIFEST/u)

  // 重算清单是幂等的：CRLF 检出的工作副本算出来的哈希要与 LF 记录一致，
  // 否则每台 Windows 机器一跑 `--manifest-only` 就会改出一个假 diff。
  const resync = runNode(dir, [join(dir, 'scripts', 'sync-assets.mjs'), '--manifest-only'])
  assert.equal(resync.code, 0, resync.output)
  const after = JSON.parse(readFileSync(join(assets, 'MANIFEST.json'), 'utf8')).files['SKILL.md']
  assert.equal(after, before, 'CRLF 与 LF 必须算出同一个哈希')
})

test('.gitattributes：文本 LF、图片二进制', () => {
  const file = join(PLUGIN_DIR, '.gitattributes')
  assert.ok(existsSync(file), '缺 .gitattributes 时 Windows 会把文本检出成 CRLF')
  const text = readFileSync(file, 'utf8')
  assert.match(text, /\*\s+text=auto\s+eol=lf/u)
  for (const ext of ['png', 'jpg', 'jpeg', 'ico']) {
    assert.match(text, new RegExp(`\\*\\.${ext}\\s+binary`, 'u'), `${ext} 必须按二进制`)
  }
})

test('跨平台静态审计全过（与 check-package 共用同一实现）', () => {
  const results = auditPlatform(PLUGIN_DIR)
  assert.ok(results.length >= 7, `审计项太少：${results.map((item) => item.label).join(' / ')}`)
  for (const item of results) {
    assert.ok(item.ok, `${item.label}${item.detail === undefined ? '' : ` — ${item.detail}`}`)
  }
  // 家目录解析必须能在 Windows 上工作：这里直接调用同一套逻辑，至少证明 import 与调用成立。
  assert.ok(homedir().length > 0)
})

test('跨平台审计纳入根级运行时模块（不只 scripts/ 与 assets 脚本）', () => {
  // 运行时模块都在包根：它们与 scripts/ 一样必须过 $HOME / 无 shell / junction 审计。
  const roots = rootRuntimeModules(PLUGIN_DIR)
  for (const required of ['index.js', 'client.js', 'works.js', 'hot.js', 'voice.js', 'tones.js', 'tones-analyze.js', 'tone-llm.js']) {
    assert.ok(roots.includes(required), `根级运行时模块清单缺少 ${required}：${roots.join(', ')}`)
  }
  const entries = nodeEntries(PLUGIN_DIR)
  for (const required of roots) assert.ok(entries.includes(required), `审计入口缺少根级模块 ${required}`)
  // 原有脚本入口仍在审计范围内。
  assert.ok(entries.includes('scripts/install.mjs'))
  assert.ok(entries.includes('assets/multichannel-story/scripts/mcs.mjs'))
})

test('审计能抓住违规：$HOME 与缺失的 .gitattributes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-audit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'scripts', 'bad.mjs'), 'const home = process.env.HOME\n', 'utf8')

  const results = auditPlatform(dir)
  const home = results.find((item) => item.label.includes('os.homedir'))
  assert.equal(home.ok, false, '$HOME 必须被判违规')
  assert.match(home.detail, /scripts\/bad\.mjs/u)
  const attributes = results.find((item) => item.label.includes('.gitattributes pins'))
  assert.equal(attributes.ok, false, '缺 .gitattributes 必须被判违规')
})

test('审计负例：根级运行时模块里的 $HOME 与 shell 调用同样会被抓出来', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-audit-root-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'index.js'), "const home = process.env.HOME\n", 'utf8')
  writeFileSync(join(dir, 'tones.js'), "import { execSync } from 'node:child_process'\nexecSync('ls')\n", 'utf8')
  writeFileSync(join(dir, 'works.js'), 'export const clean = true\n', 'utf8')

  const results = auditPlatform(dir)
  const home = results.find((item) => item.label.includes('os.homedir'))
  assert.equal(home.ok, false, '根级 index.js 读 $HOME 必须被判违规')
  assert.match(home.detail, /(?:^|, )index\.js(?:,|$)/u)
  const shell = results.find((item) => item.label.includes('never go through a shell'))
  assert.equal(shell.ok, false, '根级 tones.js 用 execSync 必须被判违规')
  assert.match(shell.detail, /(?:^|, )tones\.js(?:,|$)/u)
  // 正常的根级模块不进入违规详情
  assert.ok(!/(?:^|, )works\.js(?:,|$)/u.test(home.detail))
  assert.ok(!/(?:^|, )works\.js(?:,|$)/u.test(shell.detail))
})

test('审计正例：注释、字符串、无插值模板与正则里的敏感文本不误报', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-audit-noise-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'index.js'), [
    "// 注释里的 process.env.HOME 与 execSync('ls') 不算代码",
    "/* shell: true / process.env.HOME / execFileSync('x') / process.platform === 'win32' ? 'junction' : 'dir' */",
    'const ui = "process.env.HOME 只是 UI 文案，execSync(\'ls\') 也不是调用"',
    "const ui2 = 'shell: true 只是字符串'",
    "const tpl = `process.env.HOME / execSync('ls') / shell: true`",
    'const re = /process\\.env\\.HOME|execSync\\(|shell:\\s*true/u',
    'export const ok = true',
  ].join('\n'), 'utf8')
  writeFileSync(join(dir, 'scripts', 'install.mjs'), [
    "// process.platform === 'win32' ? 'junction' : 'dir' 只是注释示例",
    'const note = "process.platform === \'win32\' ? \'junction\' : \'dir\'"',
    "export const type = 'dir'",
  ].join('\n'), 'utf8')

  const results = auditPlatform(dir)
  const home = results.find((item) => item.label.includes('os.homedir'))
  assert.equal(home.ok, true, `注释/字符串里的 $HOME 不应误报：${home.detail ?? ''}`)
  const shell = results.find((item) => item.label.includes('never go through a shell'))
  assert.equal(shell.ok, true, `注释/字符串里的 shell 文本不应误报：${shell.detail ?? ''}`)
  const junction = results.find((item) => item.label.includes('installer links with junctions'))
  assert.equal(junction.ok, false, '只在注释/字符串里出现 junction 不算真实实现')
})

test('审计负例：真实代码与模板插值里的违规仍被抓到（含 shell: true 与动态 shell 选项）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-audit-real-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'index.js'), [
    "const mixed = 'process.env.HOME 只是文案'",
    'const home = `${process.env.HOME}/.dsh`',
    "const output = `${execSync('ls')}`",
  ].join('\n'), 'utf8')
  writeFileSync(join(dir, 'scripts', 'run.mjs'), [
    "import { spawn } from 'node:child_process'",
    "spawn('cmd', ['/c', 'dir'], { shell: true })",
  ].join('\n'), 'utf8')
  writeFileSync(join(dir, 'scripts', 'dynamic.mjs'), [
    "import { spawn } from 'node:child_process'",
    "spawn(process.execPath, ['x'], { shell: invocation.shell })",
  ].join('\n'), 'utf8')

  const results = auditPlatform(dir)
  const home = results.find((item) => item.label.includes('os.homedir'))
  assert.equal(home.ok, false, '模板插值里的 process.env.HOME 必须被判违规')
  assert.match(home.detail, /(?:^|, )index\.js(?:,|$)/u)
  const shell = results.find((item) => item.label.includes('never go through a shell'))
  assert.equal(shell.ok, false, '模板插值里的 execSync、真实 shell: true 与动态 shell 选项都必须被判违规')
  assert.match(shell.detail, /(?:^|, )index\.js(?:,|$)/u)
  assert.match(shell.detail, /(?:^|, )scripts\/run\.mjs(?:,|$)/u)
  assert.match(shell.detail, /(?:^|, )scripts\/dynamic\.mjs(?:,|$)/u)
})

test('安装器 junction 检查成对用例：真实三元代码通过，注释/字符串示例不算', (t) => {
  const real = mkdtempSync(join(tmpdir(), 'mcs-audit-junction-'))
  t.after(() => rmSync(real, { recursive: true, force: true }))
  mkdirSync(join(real, 'scripts'), { recursive: true })
  writeFileSync(join(real, 'scripts', 'install.mjs'), "const type = process.platform === 'win32' ? 'junction' : 'dir'\n", 'utf8')
  const realResult = auditPlatform(real).find((item) => item.label.includes('installer links with junctions'))
  assert.equal(realResult.ok, true)

  const fake = mkdtempSync(join(tmpdir(), 'mcs-audit-junction-'))
  t.after(() => rmSync(fake, { recursive: true, force: true }))
  mkdirSync(join(fake, 'scripts'), { recursive: true })
  writeFileSync(join(fake, 'scripts', 'install.mjs'), [
    "// process.platform === 'win32' ? 'junction' : 'dir'",
    'const doc = "process.platform === \'win32\' ? \'junction\' : \'dir\'"',
    "const type = 'dir'",
  ].join('\n'), 'utf8')
  const fakeResult = auditPlatform(fake).find((item) => item.label.includes('installer links with junctions'))
  assert.equal(fakeResult.ok, false)
})

test('README 明确声明支持平台', () => {
  const readme = read('README.md')
  assert.match(readme, /^## 支持平台$/mu)
  assert.match(readme, /macOS/u)
  assert.match(readme, /Windows/u)
  assert.match(read('INSTALL.md'), /2\.1 按平台安装/u)
})
