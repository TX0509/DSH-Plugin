/**
 * scripts/install.mjs 的行为测试：全程使用临时 DSH_HOME，不碰真实 profile。
 * 覆盖 AGENTS.md 8.1 要求的 --check / --dry-run，以及安装 → 检查 → 卸载闭环、
 * 外来链接保护与 --force 重建。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const INSTALL_SCRIPT = join(PLUGIN_DIR, 'scripts', 'install.mjs')
const PLUGIN_NAME = 'dsh-multichannel-story'
const DEP_SPEC = 'link:' + PLUGIN_DIR.replace(/\\/g, '/')

/** 真实路径比较：只在 Windows 上忽略大小写。 */
function samePath(left, right) {
  const normalize = (value) => {
    const resolved = realpathSync(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

function makeDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 一个假 DSH_HOME，里面只有一个 web profile。 */
function fakeDshHome(t) {
  const home = makeDir(t, 'mcs-install-')
  const profile = addProfile(home, 'web')
  return { home, ...profile }
}

/** 往假 DSH_HOME 里再放一个 profile（例如 desktop）。 */
function addProfile(home, name) {
  const profileDir = join(home, 'profiles', name)
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-' + name,
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  }, null, 2) + '\n', 'utf8')
  return {
    profileDir,
    manifestPath: join(profileDir, 'package.json'),
    linkPath: join(profileDir, 'node_modules', PLUGIN_NAME),
  }
}

function runInstall(home, args, options = {}) {
  // --import 预加载钩子只在测试的临时子进程里用，用来稳定复现「验签/写盘」的失败路径；
  // 它不影响真实安装路径（不传 hook 时命令行与线上完全一致）。
  const nodeArgs = options.hook === undefined ? [] : ['--import', pathToFileURL(options.hook).href]
  const result = spawnSync(process.execPath, [...nodeArgs, INSTALL_SCRIPT, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, DSH_HOME: home, ...(options.env ?? {}) },
  })
  return { code: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

/**
 * 预加载钩子：替换 fs 的一个写盘点，模拟真实环境里无法稳定复现的两种场景。
 * 只作用于假 DSH_HOME 的 web profile，不碰临时目录之外的任何文件。
 */
const HOOK_SOURCE = String.raw`
import fs from 'node:fs'
import { join } from 'node:path'

const mode = process.env.MCS_TEST_HOOK
const writeFile = fs.writeFileSync
const originalSymlink = fs.symlinkSync
const manifestPath = () => join(process.env.DSH_HOME ?? '', 'profiles', 'web', 'package.json')
const isProfileManifest = (file) => String(file) === String(manifestPath())

if (mode === 'corrupt-write') {
  // 模拟写坏：读回校验必须发现，安装器随后要把备份原样还原回去。
  fs.writeFileSync = function (file, data, ...rest) {
    if (isProfileManifest(file)) {
      return writeFile.call(fs, file, '{"name":"clobbered"}', 'utf8')
    }
    return writeFile.call(fs, file, data, ...rest)
  }
}

if (mode === 'concurrent-write') {
  // 模拟并发：本次运行读到 manifest 之后、真正写盘之前，另一个程序往同一个
  // package.json 里加了一个 bundle。安装器必须发现冲突并放弃，而不是覆盖掉它。
  let injected = false
  fs.symlinkSync = function (...args) {
    if (!injected) {
      injected = true
      const file = manifestPath()
      const profile = JSON.parse(fs.readFileSync(file, 'utf8'))
      profile.dependencies = { ...profile.dependencies, 'dsh-concurrent-bundle': 'link:/tmp/concurrent' }
      writeFile.call(fs, file, JSON.stringify(profile, null, 2) + '\n', 'utf8')
    }
    return originalSymlink.apply(fs, args)
  }
}
`

function makeHook(t) {
  const dir = makeDir(t, 'mcs-hook-')
  const file = join(dir, 'fs-hook.mjs')
  writeFileSync(file, HOOK_SOURCE, 'utf8')
  return file
}

const readManifest = (file) => JSON.parse(readFileSync(file, 'utf8'))

/** 另一个"安装来源"目录，用来模拟链接指向别处。 */
function foreignCheckout(t) {
  const dir = makeDir(t, 'mcs-other-')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: PLUGIN_NAME, version: '0.0.0' }, null, 2), 'utf8')
  return dir
}

function linkTo(target, linkPath) {
  mkdirSync(dirname(linkPath), { recursive: true })
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
}

test('--check 在未安装时报告未就绪且不改动文件', (t) => {
  const { home, profileDir, manifestPath } = fakeDshHome(t)
  const before = readFileSync(manifestPath, 'utf8')
  const { code, output } = runInstall(home, ['--check'])
  assert.equal(code, 1, output)
  assert.match(output, /\[FAIL\] web/u)
  assert.equal(readFileSync(manifestPath, 'utf8'), before, '--check 不应写 package.json')
  assert.ok(!existsSync(join(profileDir, 'node_modules', PLUGIN_NAME)), '--check 不应创建链接')
})

test('--dry-run 只打印计划，不落盘', (t) => {
  const { home, profileDir, manifestPath } = fakeDshHome(t)
  const before = readFileSync(manifestPath, 'utf8')
  const { code, output } = runInstall(home, ['--dry-run'])
  assert.equal(code, 0, output)
  assert.match(output, /\[plan\] web/u)
  assert.equal(readFileSync(manifestPath, 'utf8'), before)
  assert.ok(!existsSync(join(profileDir, 'node_modules', PLUGIN_NAME)))
})

test('安装后 --check 通过，链接指向本插件目录且 bundle 已登记', (t) => {
  const { home, profileDir, manifestPath, linkPath } = fakeDshHome(t)
  const installed = runInstall(home, [])
  assert.equal(installed.code, 0, installed.output)

  const profile = readManifest(manifestPath)
  assert.ok(profile.dsh.profile.bundles.includes(PLUGIN_NAME), 'bundles 应登记插件')
  assert.equal(profile.dependencies[PLUGIN_NAME], DEP_SPEC)
  assert.ok(existsSync(linkPath), '应创建 node_modules 链接')
  assert.ok(samePath(linkPath, PLUGIN_DIR))

  const checked = runInstall(home, ['--check'])
  assert.equal(checked.code, 0, checked.output)
  assert.match(checked.output, /\[ok\] web: 已安装/u)
})

test('--uninstall 移除链接与登记，并保留 manifest 备份', (t) => {
  const { home, profileDir, manifestPath, linkPath } = fakeDshHome(t)
  assert.equal(runInstall(home, []).code, 0)

  const removed = runInstall(home, ['--uninstall'])
  assert.equal(removed.code, 0, removed.output)

  const profile = readManifest(manifestPath)
  assert.ok(!profile.dsh.profile.bundles.includes(PLUGIN_NAME))
  assert.equal(profile.dependencies?.[PLUGIN_NAME], undefined)
  assert.ok(!existsSync(linkPath), '链接应被移除')

  const backups = readdirSync(profileDir).filter((name) => name.startsWith('package.json.bak-multichannel-story-'))
  assert.ok(backups.length >= 2, `应有安装与卸载两次备份，实际 ${backups.join(', ')}`)
})

test('--uninstall 顺手清理试听缓存，但只在真卸载时（--dry-run / --check 不动）', (t) => {
  const { home } = fakeDshHome(t)
  const configDir = join(home, 'multichannel-story')
  const samples = join(configDir, 'voice-samples')
  const thumbs = join(configDir, 'thumbs')
  mkdirSync(samples, { recursive: true })
  mkdirSync(thumbs, { recursive: true })
  writeFileSync(join(samples, 'zh-CN-YunjianNeural.mp3'), Buffer.alloc(2048, 1))
  writeFileSync(join(thumbs, 'work-deadbeef.jpg'), Buffer.alloc(128, 7))
  writeFileSync(join(configDir, 'config.json'), '{"root":"/tmp/works"}\n')
  writeFileSync(join(configDir, 'tts.json'), '{"providers":{"doubao":{"apiKey":"sk-test-secret"}}}\n', 'utf8')

  // 预演与检查：缓存必须留着（用户还没决定卸载）。
  runInstall(home, ['--uninstall', '--dry-run'])
  assert.equal(existsSync(samples), true, '--dry-run 不许删缓存')
  assert.equal(existsSync(thumbs), true, '--dry-run 不许删缩略图缓存')
  assert.equal(existsSync(join(configDir, 'tts.json')), true, '--dry-run 不许删 tts.json')
  runInstall(home, ['--check'])
  assert.equal(existsSync(samples), true, '--check 不许删缓存')
  assert.equal(existsSync(thumbs), true, '--check 不许删缩略图缓存')
  assert.equal(existsSync(join(configDir, 'tts.json')), true, '--check 不许删 tts.json')

  assert.equal(runInstall(home, []).code, 0)
  const removed = runInstall(home, ['--uninstall'])
  assert.equal(removed.code, 0, removed.output)
  assert.equal(existsSync(samples), false, '卸载要清掉试听缓存')
  assert.equal(existsSync(thumbs), false, '卸载要清掉缩略图缓存')
  assert.equal(existsSync(join(configDir, 'tts.json')), false, '卸载要删掉含明文 API Key 的 tts.json')
  assert.equal(existsSync(join(configDir, 'config.json')), true, '不能顺手删用户的存放位置配置')
})

test('--uninstall 只卸一个 profile 时保留共享试听缓存与 tts.json，最后一个卸完才清理', (t) => {
  const { home, manifestPath, linkPath } = fakeDshHome(t)
  const desktop = addProfile(home, 'desktop')
  const configDir = join(home, 'multichannel-story')
  const samples = join(configDir, 'voice-samples')
  const thumbs = join(configDir, 'thumbs')
  mkdirSync(samples, { recursive: true })
  mkdirSync(thumbs, { recursive: true })
  writeFileSync(join(samples, 'zh-CN-YunjianNeural.mp3'), Buffer.alloc(512, 2))
  writeFileSync(join(thumbs, 'work-cafebabe.jpg'), Buffer.alloc(64, 5))
  writeFileSync(join(configDir, 'tts.json'), '{"providers":{"minimax":{"apiKey":"sk-test-secret"}}}\n', 'utf8')
  writeFileSync(join(configDir, 'config.json'), '{"root":"/tmp/works"}\n')

  assert.equal(runInstall(home, []).code, 0)
  const first = runInstall(home, ['--uninstall', '--profile', 'web'])
  assert.equal(first.code, 0, first.output)
  assert.ok(!readManifest(manifestPath).dsh.profile.bundles.includes(PLUGIN_NAME), 'web 应已卸载')
  assert.ok(!existsSync(linkPath))
  assert.ok(readManifest(desktop.manifestPath).dsh.profile.bundles.includes(PLUGIN_NAME), 'desktop 仍安装')
  assert.equal(existsSync(samples), true, 'desktop 还在用时不能删共享试听缓存')
  assert.equal(existsSync(thumbs), true, 'desktop 还在用时不能删共享缩略图缓存')
  assert.equal(existsSync(join(configDir, 'tts.json')), true, 'desktop 还在用时不能删共享 tts.json')

  const last = runInstall(home, ['--uninstall', '--profile', 'desktop'])
  assert.equal(last.code, 0, last.output)
  assert.ok(!readManifest(desktop.manifestPath).dsh.profile.bundles.includes(PLUGIN_NAME))
  assert.equal(existsSync(samples), false, '最后一个 profile 卸载后应清理试听缓存')
  assert.equal(existsSync(thumbs), false, '最后一个 profile 卸载后应清理缩略图缓存')
  assert.equal(existsSync(join(configDir, 'tts.json')), false, '最后一个 profile 卸载后应删除 tts.json')
  assert.equal(existsSync(join(configDir, 'config.json')), true, '存放位置配置仍保留')
})

test('--uninstall：兄弟 profile 坏 manifest / 仅登记依赖或 bundles / 仅剩链接时都保守保留共享数据', (t) => {
  const cases = [
    ['坏 manifest', (home, desktopDir) => {
      writeFileSync(join(desktopDir, 'package.json'), '{"dsh":{"profile":{"bundles":["dsh-multichannel-story"', 'utf8')
    }],
    ['仅 dependencies 登记', (home, desktopDir) => {
      writeFileSync(join(desktopDir, 'package.json'), JSON.stringify({
        name: 'dsh-profile-desktop',
        dependencies: { [PLUGIN_NAME]: DEP_SPEC },
        dsh: { profile: { bundles: [] } },
      }, null, 2) + '\n', 'utf8')
    }],
    ['仅 bundles 登记', (home, desktopDir) => {
      writeFileSync(join(desktopDir, 'package.json'), JSON.stringify({
        name: 'dsh-profile-desktop',
        dependencies: {},
        dsh: { profile: { bundles: [PLUGIN_NAME] } },
      }, null, 2) + '\n', 'utf8')
    }],
    ['缺 manifest 但还有插件链接', (home, desktopDir) => {
      linkTo(PLUGIN_DIR, join(desktopDir, 'node_modules', PLUGIN_NAME))
    }],
  ]
  for (const [label, setupSibling] of cases) {
    const { home } = fakeDshHome(t)
    const desktopDir = join(home, 'profiles', 'desktop')
    mkdirSync(desktopDir, { recursive: true })
    setupSibling(home, desktopDir)
    const configDir = join(home, 'multichannel-story')
    const samples = join(configDir, 'voice-samples')
    mkdirSync(samples, { recursive: true })
    writeFileSync(join(samples, 'zh-CN-YunjianNeural.mp3'), Buffer.alloc(256, 3))
    writeFileSync(join(configDir, 'tts.json'), '{"providers":{"doubao":{"apiKey":"sk-test-secret"}}}\n', 'utf8')

    assert.equal(runInstall(home, ['--profile', 'web']).code, 0, label)
    const removed = runInstall(home, ['--uninstall', '--profile', 'web'])
    assert.equal(removed.code, 0, `${label}: ${removed.output}`)
    assert.equal(existsSync(samples), true, `${label}：不能删仍在用的共享试听缓存`)
    assert.equal(existsSync(join(configDir, 'tts.json')), true, `${label}：不能删仍在用的 tts.json`)
    assert.ok(!/已清理试听缓存|已删除含明文/u.test(removed.output), `${label}：不应报告已清理共享数据`)
  }
})

test('detectProfiles 接受符号链接形式的 profile 目录', (t) => {
  const home = makeDir(t, 'mcs-install-link-')
  const realProfile = makeDir(t, 'mcs-real-profile-')
  writeFileSync(join(realProfile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  }, null, 2) + '\n', 'utf8')
  const profilesRoot = join(home, 'profiles')
  mkdirSync(profilesRoot, { recursive: true })
  symlinkSync(realProfile, join(profilesRoot, 'web'), process.platform === 'win32' ? 'junction' : 'dir')

  const checked = runInstall(home, ['--check'])
  assert.equal(checked.code, 1, checked.output)
  assert.match(checked.output, /目标 profile: web/u, '没有 --profile 时也要自动检测到链接形式的 profile')
  assert.match(checked.output, /\[FAIL\] web/u)
  assert.ok(!/没有检测到任何 DSH profile/u.test(checked.output))

  const installed = runInstall(home, [])
  assert.equal(installed.code, 0, installed.output)
  assert.match(installed.output, /目标 profile: web/u)
  assert.ok(readManifest(join(realProfile, 'package.json')).dsh.profile.bundles.includes(PLUGIN_NAME))
  assert.ok(existsSync(join(realProfile, 'node_modules', PLUGIN_NAME)))
})

test('--check 明确说明不验证宿主兼容性，并在能检测到宿主版本时给出提示', (t) => {
  const { home, profileDir } = fakeDshHome(t)
  assert.equal(runInstall(home, []).code, 0)
  const checked = runInstall(home, ['--check'])
  assert.equal(checked.code, 0, checked.output)
  assert.match(checked.output, /不验证宿主兼容性/u)
  assert.match(checked.output, /engines\.dsh/u)
  assert.match(checked.output, /未能检测到本机 DSH 版本/u)

  const hostPkg = join(profileDir, 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(hostPkg, { recursive: true })
  writeFileSync(join(hostPkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }) + '\n', 'utf8')
  const detected = runInstall(home, ['--check'])
  assert.equal(detected.code, 0, detected.output)
  assert.match(detected.output, /检测到宿主版本 0\.2\.2-rc\.5/u)
  assert.match(detected.output, /不验证宿主兼容性/u)
})

test('--uninstall 遇到指向别处的链接时拒绝动手（不留孤儿登记）', (t) => {
  const { home, profileDir, manifestPath, linkPath } = fakeDshHome(t)
  const other = foreignCheckout(t)
  linkTo(other, linkPath)
  writeFileSync(manifestPath, JSON.stringify({
    name: 'dsh-profile-web',
    dependencies: { [PLUGIN_NAME]: DEP_SPEC },
    dsh: { profile: { bundles: [PLUGIN_NAME] } },
  }, null, 2) + '\n', 'utf8')
  const before = readFileSync(manifestPath, 'utf8')

  const { code, output } = runInstall(home, ['--uninstall'])
  assert.equal(code, 1, output)
  assert.match(output, /不是本插件目录|链接指向/u)
  assert.ok(existsSync(linkPath), '指向别处的链接必须保留')
  assert.ok(samePath(linkPath, other), '链接目标不应被改动')
  assert.equal(readFileSync(manifestPath, 'utf8'), before, '拒绝时不得改动登记（否则留下孤儿安装）')
  assert.equal(readdirSync(profileDir).filter((name) => name.includes('.bak-multichannel-story-')).length, 0, '拒绝时不应产生备份')
})

test('复制式安装（真实目录）不会被当成链接删除', (t) => {
  const { home, manifestPath, linkPath } = fakeDshHome(t)
  mkdirSync(linkPath, { recursive: true })
  writeFileSync(join(linkPath, 'package.json'), '{"name":"' + PLUGIN_NAME + '"}\n', 'utf8')

  const checked = runInstall(home, ['--check'])
  assert.equal(checked.code, 1, checked.output)
  assert.match(checked.output, /真实目录|复制式/u)

  const forced = runInstall(home, ['--force'])
  assert.equal(forced.code, 1, forced.output)
  assert.match(forced.output, /真实目录|复制式/u)
  assert.ok(existsSync(join(linkPath, 'package.json')), '真实目录里的文件不得被删')

  // 复制式安装同样会登记 bundles/dependencies；卸载时也必须先拒绝，而不是删登记留目录。
  writeFileSync(manifestPath, JSON.stringify({
    name: 'dsh-profile-web',
    dependencies: { [PLUGIN_NAME]: DEP_SPEC },
    dsh: { profile: { bundles: [PLUGIN_NAME] } },
  }, null, 2) + '\n', 'utf8')
  const registered = readFileSync(manifestPath, 'utf8')

  const removed = runInstall(home, ['--uninstall'])
  assert.equal(removed.code, 1, removed.output)
  assert.match(removed.output, /真实目录|复制式/u)

  assert.equal(readFileSync(manifestPath, 'utf8'), registered, '复制式安装失败时不得改动 profile')
  assert.ok(existsSync(join(linkPath, 'package.json')))
})

test('链接受别的目录占用时安装被拒绝，--force 才会重建', (t) => {
  const { home, manifestPath, linkPath } = fakeDshHome(t)
  const other = foreignCheckout(t)
  linkTo(other, linkPath)

  const blocked = runInstall(home, [])
  assert.equal(blocked.code, 1, blocked.output)
  assert.match(blocked.output, /--force/u)
  assert.ok(samePath(linkPath, other), '未加 --force 时不得替换链接')

  const forced = runInstall(home, ['--force'])
  assert.equal(forced.code, 0, forced.output)
  assert.ok(samePath(linkPath, PLUGIN_DIR), '--force 后应指向本插件目录')
  assert.ok(readManifest(manifestPath).dsh.profile.bundles.includes(PLUGIN_NAME))
})

test('未知 profile 名被拒绝（含路径穿越）', (t) => {
  const { home } = fakeDshHome(t)
  for (const name of ['nope', '../escape', '..']) {
    const { code, output } = runInstall(home, ['--profile', name])
    assert.equal(code, 1, `${name} 应被拒绝：${output}`)
    assert.match(output, /profile (不存在|名)/u)
  }
})

test('profile package.json 带 BOM 也能读取', (t) => {
  const { home, manifestPath } = fakeDshHome(t)
  writeFileSync(manifestPath, '\uFEFF' + readFileSync(manifestPath, 'utf8'), 'utf8')
  const { code, output } = runInstall(home, ['--check'])
  assert.equal(code, 1, output) // 未安装 → FAIL，但不应该抛解析错误
  assert.match(output, /\[FAIL\] web/u)
  assert.ok(!/JSON|Unexpected token/u.test(output), output)
})

// ---------------------------------------------------------------- 写盘门禁（回归用）
// 下面三条对应「安装顺序与 AGENTS.md §2.5 相反 + 失败不回滚」：Desktop 必须先退出应用，
// 写盘要么整份成功，要么把 package.json 与本次新建的链接一起还原。

test('desktop profile：写盘之前先提示完全退出 DSH Desktop', (t) => {
  const { home } = fakeDshHome(t)
  const desktop = addProfile(home, 'desktop')
  const { code, output } = runInstall(home, [])
  assert.equal(code, 0, output)
  assert.match(output, /请先完全退出 DSH Desktop（⌘Q），再运行本脚本；应用运行中写入可能在退出时被覆盖/u)
  const noticeAt = output.indexOf('请先完全退出 DSH Desktop')
  const installedAt = output.indexOf('[ok] desktop')
  assert.notEqual(installedAt, -1, output)
  assert.ok(noticeAt < installedAt, '「先退出应用」的提示必须出现在写盘成功信息之前，而不是装完才说')
  assert.ok(readManifest(desktop.manifestPath).dsh.profile.bundles.includes(PLUGIN_NAME))
  assert.ok(existsSync(desktop.linkPath))
})

test('web profile 的普通安装不打印 Desktop 提示（只针对桌面端）', (t) => {
  const { home } = fakeDshHome(t)
  const { code, output } = runInstall(home, [])
  assert.equal(code, 0, output)
  assert.ok(!output.includes('请先完全退出 DSH Desktop'), output)
})

test('写入失败时回滚 package.json 并撤销本次新建的链接', (t) => {
  const { home, profileDir, manifestPath, linkPath } = fakeDshHome(t)
  const before = readFileSync(manifestPath, 'utf8')
  const hook = makeHook(t)
  const { code, output } = runInstall(home, [], { hook, env: { MCS_TEST_HOOK: 'corrupt-write' } })

  assert.equal(code, 1, output)
  assert.match(output, /已从备份 package\.json\.bak-multichannel-story-[^）]*回滚/u)
  assert.equal(readFileSync(manifestPath, 'utf8'), before, '写入失败必须把 package.json 还原成备份内容')
  assert.ok(!existsSync(linkPath), '写入失败必须撤掉本次新建的链接（不留「有链接无登记」）')
  assert.ok(
    readdirSync(profileDir).some((name) => name.startsWith('package.json.bak-multichannel-story-')),
    '回滚后应保留备份，便于排查',
  )
})

test('卸载写入失败时还原登记并保留链接', (t) => {
  const { home, manifestPath, linkPath } = fakeDshHome(t)
  assert.equal(runInstall(home, []).code, 0)
  const registered = readFileSync(manifestPath, 'utf8')
  const hook = makeHook(t)

  const { code, output } = runInstall(home, ['--uninstall'], { hook, env: { MCS_TEST_HOOK: 'corrupt-write' } })
  assert.equal(code, 1, output)
  assert.match(output, /已从备份 package\.json\.bak-multichannel-story-[^）]*回滚/u)
  assert.equal(readFileSync(manifestPath, 'utf8'), registered, '卸载写失败必须还原登记')
  assert.ok(existsSync(linkPath), '登记没撤掉之前不能先删链接（否则留下孤儿目录）')
  assert.ok(readManifest(manifestPath).dsh.profile.bundles.includes(PLUGIN_NAME))
})

test('运行期间 package.json 被改动：以冲突退出，不覆盖别人的 bundle 条目', (t) => {
  const { home, manifestPath, linkPath } = fakeDshHome(t)
  const hook = makeHook(t)
  const { code, output } = runInstall(home, [], { hook, env: { MCS_TEST_HOOK: 'concurrent-write' } })

  assert.equal(code, 1, output)
  assert.match(output, /在本次运行期间被其它程序改动/u)
  assert.match(output, /重跑本脚本/u)
  const after = readManifest(manifestPath)
  assert.equal(after.dependencies['dsh-concurrent-bundle'], 'link:/tmp/concurrent', '并发写入的条目不能被整份覆盖')
  assert.ok(!after.dsh.profile.bundles.includes(PLUGIN_NAME), '冲突时不得写入本插件的登记')
  assert.ok(!existsSync(linkPath), '冲突时不得留下「有链接无登记」的半套状态')
})
