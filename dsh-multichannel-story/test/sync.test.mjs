/**
 * scripts/sync-assets.mjs 的安全约定：源不完整或源/目标重叠时必须失败，
 * 而且失败不能动现有副本。
 *
 * 所有用例都在临时复制出来的包目录里跑（node --test 并行执行测试文件，
 * 共享地修改真实 assets/ 会与 CLI 冒烟测试互相干扰）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import assetHash from '../scripts/asset-hash.cjs'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 临时复制一份插件包，返回它自己的 scripts/sync-assets.mjs 与 assets 目录。 */
function copyPackage(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-sync-pkg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  cpSync(PLUGIN_DIR, dir, { recursive: true })
  return {
    root: dir,
    script: join(dir, 'scripts', 'sync-assets.mjs'),
    assets: join(dir, 'assets', 'multichannel-story'),
  }
}

function runSync(pkg, source) {
  const result = source === undefined
    ? spawnSync(process.execPath, [pkg.script], { encoding: 'utf8', windowsHide: true })
    : spawnSync(process.execPath, [pkg.script, source], { encoding: 'utf8', windowsHide: true })
  return { code: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

/** 目录内容指纹（相对路径 + 内容哈希 + 大小），用来断言"没被改动"。 */
function fingerprint(dir) {
  const entries = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      const hash = assetHash.hashFile(full)
      entries.push(`${full.slice(dir.length)}:${hash}:${statSync(full).size}`)
    }
  }
  walk(dir)
  return entries.sort().join('\n')
}

function makeSource(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-sync-src-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  return dir
}

const COMPLETE_SOURCE_FILES = {
  'SKILL.md': '---\nname: multichannel-story\ndescription: 测试源\n---\n\n# 正文\n',
  'references/setup.md': '# setup\n',
  'references/page.md': '# page\n',
  'references/cards.md': '# cards\n',
  'references/video.md': '# video\n',
  'references/voice.md': '# voice\n',
  'scripts/mcs.mjs': '// mcs\n',
  'scripts/preflight.sh': '#!/usr/bin/env bash\n',
  'scripts/build-page.sh': '#!/usr/bin/env bash\n',
  'scripts/build-cards.sh': '#!/usr/bin/env bash\n',
  'scripts/brand-theme.sh': '#!/usr/bin/env bash\n',
  'scripts/verify-av.sh': '#!/usr/bin/env bash\n',
  'scripts/list-recipes.mjs': '// recipes\n',
  'scripts/page-post.mjs': '// page post\n',
  'scripts/tts.py': '# tts\n',
  'scripts/scaffold-video.py': '# scaffold\n',
  'scripts/video-fonts.mjs': '// video fonts\n',
  'scripts/install.sh': '#!/usr/bin/env bash\n# 不应进入副本\n',
}

test('CRLF 源：副本里的文本统一成 LF，二进制保持原样', (t) => {
  const pkg = copyPackage(t)
  const source = makeSource(t, {
    ...COMPLETE_SOURCE_FILES,
    'SKILL.md': COMPLETE_SOURCE_FILES['SKILL.md'].replace(/\n/gu, '\r\n'),
    'scripts/preflight.sh': COMPLETE_SOURCE_FILES['scripts/preflight.sh'].replace(/\n/gu, '\r\n'),
  })
  // 源里放一个二进制文件，确认不会被换行归一化动过。
  writeFileSync(join(source, 'references', 'note.bin'), Buffer.from([0x00, 0x0d, 0x0a, 0xff]))

  const { code, output } = runSync(pkg, source)
  assert.equal(code, 0, output)

  const shell = readFileSync(join(pkg.assets, 'scripts', 'preflight.sh'), 'utf8')
  assert.ok(!shell.includes('\r'), '副本里的脚本必须是 LF，否则 macOS 上会 bad interpreter')
  assert.ok(readFileSync(join(pkg.assets, 'SKILL.md'), 'utf8').includes('\n') &&
    !readFileSync(join(pkg.assets, 'SKILL.md'), 'utf8').includes('\r'))
  assert.deepEqual(
    [...readFileSync(join(pkg.assets, 'references', 'note.bin'))],
    [0x00, 0x0d, 0x0a, 0xff],
    '二进制不能被改写',
  )
  // 清单按归一化后的内容记录：与 LF 源的哈希一致
  const manifest = JSON.parse(readFileSync(join(pkg.assets, 'MANIFEST.json'), 'utf8')).files
  assert.equal(manifest['scripts/preflight.sh'], assetHash.hashFile(join(source, 'scripts', 'preflight.sh')))
})

test('源目录缺必需文件时失败，且现有副本原样保留', (t) => {
  const pkg = copyPackage(t)
  const before = fingerprint(pkg.assets)
  const source = makeSource(t, {
    'SKILL.md': '---\nname: multichannel-story\ndescription: 只有正文没有 references/scripts\n---\n\n# 正文\n',
  })

  const { code, output } = runSync(pkg, source)
  assert.equal(code, 1, output)
  assert.match(output, /缺少必需文件/u)
  assert.match(output, /现有副本未改动|未改动现有副本/u)
  assert.equal(fingerprint(pkg.assets), before, '失败时不得改动副本')
})

test('源目录等于副本目录时拒绝执行', (t) => {
  const pkg = copyPackage(t)
  const before = fingerprint(pkg.assets)
  const { code, output } = runSync(pkg, pkg.assets)
  assert.equal(code, 1, output)
  assert.match(output, /源目录就是副本目录|拒绝执行/u)
  assert.equal(fingerprint(pkg.assets), before)
})

test('源目录包含副本目录时拒绝执行', (t) => {
  const pkg = copyPackage(t)
  const before = fingerprint(pkg.assets)
  const { code, output } = runSync(pkg, pkg.root)
  assert.equal(code, 1, output)
  assert.match(output, /拒绝执行/u)
  assert.equal(fingerprint(pkg.assets), before)
})

test('副本路径换个大小写也算同一个目录（Windows 大小写不敏感）', (t) => {
  const pkg = copyPackage(t)
  const lowered = pkg.assets.toLowerCase()
  if (lowered === pkg.assets || !existsSync(lowered)) {
    t.skip('该文件系统区分大小写')
    return
  }
  writeFileSync(join(pkg.assets, 'EXTRA.md'), '# 用来证明副本没被删\n', 'utf8')
  const before = fingerprint(pkg.assets)

  const { code, output } = runSync(pkg, lowered)
  assert.equal(code, 1, output)
  assert.match(output, /同一个目录|拒绝执行/u)
  assert.equal(fingerprint(pkg.assets), before, '拒绝时副本必须原样保留')
  assert.ok(existsSync(join(pkg.assets, 'EXTRA.md')), '副本里的文件不得被静默删除')
})

test('通过目录链接指向副本时也算同一个目录', (t) => {
  const pkg = copyPackage(t)
  const alias = join(pkg.root, 'assets-alias')
  symlinkSync(pkg.assets, alias, process.platform === 'win32' ? 'junction' : 'dir')
  writeFileSync(join(pkg.assets, 'EXTRA.md'), '# 用来证明副本没被删\n', 'utf8')
  const before = fingerprint(pkg.assets)

  const { code, output } = runSync(pkg, alias)
  assert.equal(code, 1, output)
  assert.match(output, /同一个目录|拒绝执行/u)
  assert.equal(fingerprint(pkg.assets), before, '拒绝时副本必须原样保留')
  assert.ok(existsSync(join(pkg.assets, 'EXTRA.md')))
})

test('正常源同步成功，排除 install.sh，且重复执行结果一致', (t) => {
  const pkg = copyPackage(t)
  const source = makeSource(t, COMPLETE_SOURCE_FILES)

  const first = runSync(pkg, source)
  assert.equal(first.code, 0, first.output)
  const manifest = JSON.parse(readFileSync(join(pkg.assets, 'MANIFEST.json'), 'utf8'))
  assert.equal(manifest.files['scripts/install.sh'], undefined, 'install.sh 必须被排除')
  assert.ok(manifest.files['scripts/mcs.mjs'], '清单应记录 mcs.mjs')
  assert.deepEqual(Object.keys(manifest.files), [...Object.keys(manifest.files)].sort(), '清单键应排序')
  const snapshot = fingerprint(pkg.assets)

  const second = runSync(pkg, source)
  assert.equal(second.code, 0, second.output)
  assert.equal(fingerprint(pkg.assets), snapshot, '重复同步应产生相同内容')
})

test('缺 SKILL.md 的源被拒绝', (t) => {
  const pkg = copyPackage(t)
  const source = makeSource(t, { 'references/setup.md': '# setup\n' })
  const { code, output } = runSync(pkg, source)
  assert.equal(code, 1, output)
  assert.match(output, /没有 SKILL\.md/u)
})

/** 用额外参数跑同步脚本（--manifest-only 等）。 */
function runWithArgs(pkg, args) {
  const result = spawnSync(process.execPath, [pkg.script, ...args], { encoding: 'utf8', windowsHide: true })
  return { code: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

test('--manifest-only：按现有副本重算清单，且重跑逐字节一致', (t) => {
  const pkg = copyPackage(t)
  // 就地改一处内容，模拟"上游源目录不在本机、只能就地维护副本"的场景。
  writeFileSync(join(pkg.assets, 'scripts', 'mcs.mjs'), '// 改过的 mcs\n', 'utf8')
  const first = runWithArgs(pkg, ['--manifest-only'])
  assert.equal(first.code, 0, first.output)
  const manifestBytes = readFileSync(join(pkg.assets, 'MANIFEST.json'))
  const recorded = JSON.parse(manifestBytes.toString('utf8')).files
  const actualHash = assetHash.hashFile(join(pkg.assets, 'scripts', 'mcs.mjs'))
  assert.equal(recorded['scripts/mcs.mjs'], actualHash, '清单要记录改后的哈希')
  assert.ok(!('MANIFEST.json' in recorded), '清单不能记录自己')
  assert.deepEqual(Object.keys(recorded), [...Object.keys(recorded)].sort(), '清单键要排序（保证可重算）')

  const second = runWithArgs(pkg, ['--manifest-only'])
  assert.equal(second.code, 0, second.output)
  assert.deepEqual(readFileSync(join(pkg.assets, 'MANIFEST.json')), manifestBytes, '重算必须是逐字节确定的')
})

test('--manifest-only：副本混进不该发布的文件时拒绝且不改清单', (t) => {
  const pkg = copyPackage(t)
  const manifestPath = join(pkg.assets, 'MANIFEST.json')
  const before = readFileSync(manifestPath)
  mkdirSync(join(pkg.assets, 'scripts'), { recursive: true })
  writeFileSync(join(pkg.assets, 'scripts', 'install.sh'), '#!/usr/bin/env bash\n', 'utf8')

  const { code, output } = runWithArgs(pkg, ['--manifest-only'])
  assert.equal(code, 1, output)
  assert.match(output, /不该随包发布|install\.sh/u)
  assert.deepEqual(readFileSync(manifestPath), before, '失败时不得改清单')
})

test('--manifest-only：本地产物（__pycache__ / *.pyc / .DS_Store）不进清单', (t) => {
  const pkg = copyPackage(t)
  // 本地跑过一次 python（按模块加载脚本）就会在 assets 里留字节码：它不该被收进清单，
  // 否则「干净检出 == 清单」不再成立，CI 与换机都会红，还会被打进 npm 包。
  mkdirSync(join(pkg.assets, 'scripts', '__pycache__'), { recursive: true })
  writeFileSync(join(pkg.assets, 'scripts', '__pycache__', 'tts.cpython-313.pyc'), 'x', 'utf8')
  writeFileSync(join(pkg.assets, 'scripts', '.DS_Store'), 'x', 'utf8')

  const { code, output } = runWithArgs(pkg, ['--manifest-only'])
  assert.equal(code, 0, output)
  const recorded = JSON.parse(readFileSync(join(pkg.assets, 'MANIFEST.json'), 'utf8')).files
  const junk = Object.keys(recorded).filter((key) => /__pycache__|\.pyc$|\.DS_Store/u.test(key))
  assert.deepEqual(junk, [], '本地产物不能进清单')
  // 也不能留在副本里：留下会让 check-package / node --test 的「清单必须覆盖全部副本文件」
  // 失败（校验侧与写清单侧口径不同步的经典坑），还会被打进 npm 包。重算清单前会删掉它们。
  assert.equal(existsSync(join(pkg.assets, 'scripts', '.DS_Store')), false, '.DS_Store 应被清掉')
  assert.equal(existsSync(join(pkg.assets, 'scripts', '__pycache__')), false, '__pycache__ 应被清掉')
})

test('未知参数被拒绝（退出码 2），--help 成功退出', (t) => {
  const pkg = copyPackage(t)
  const unknown = runWithArgs(pkg, ['--nope'])
  assert.equal(unknown.code, 2, unknown.output)
  assert.match(unknown.output, /未知参数/u)

  const help = runWithArgs(pkg, ['--help'])
  assert.equal(help.code, 0, help.output)
  assert.match(help.output, /--manifest-only/u)
})
