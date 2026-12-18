#!/usr/bin/env node
/**
 * dsh-multichannel-story installer.
 *
 * Links this directory into one or more DSH profiles and registers it as a
 * bundle, without pnpm: a profile plugin is just a package under
 * <profile>/node_modules plus its name in `dsh.profile.bundles`.
 *
 * Usage:
 *   node scripts/install.mjs                 # install into web + desktop (or every detected profile)
 *   node scripts/install.mjs --check         # verify, change nothing
 *   node scripts/install.mjs --uninstall     # remove from the selected profiles
 *   node scripts/install.mjs --profile web --profile desktop
 *   node scripts/install.mjs --dry-run
 *   node scripts/install.mjs --force         # replace a stale link after moving the folder
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(SCRIPT_DIR, '..')
const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8').replace(/^\uFEFF/, ''))
const PLUGIN_NAME = manifest.name
const DEP_SPEC = 'link:' + PLUGIN_DIR.replace(/\\/g, '/')

function printHelp() {
  console.log(`${PLUGIN_NAME} 安装器

用法:
  node scripts/install.mjs                 安装到 web 和 desktop（没有则退回全部 profile）
  node scripts/install.mjs --check         只检查安装状态，不改任何文件
  node scripts/install.mjs --uninstall     从选中的 profile 卸载
  node scripts/install.mjs --profile web   只处理指定 profile（可重复）
  node scripts/install.mjs --all           处理检测到的全部 profile
  node scripts/install.mjs --dry-run       只打印将要做的事
  node scripts/install.mjs --force         插件目录移动后，重建失效的链接（不会删除真实目录）

环境变量:
  DSH_HOME   DSH 数据目录，默认 ~/.dsh

只处理目录链接：node_modules 里已是真实目录（复制式安装）时会拒绝删除或替换，
并提示手动处理；链接指向别的 checkout 时也不会替你清掉它的登记与链接。

安装或升级后请完全退出并重新打开 DSH；Desktop 仅刷新页面不会重建 bundle。

Desktop 用户请先完全退出应用（⌘Q）再运行本脚本：应用运行中的写入可能在退出时被覆盖。`)
}

function parseArgs(argv) {
  const options = { profiles: [], check: false, uninstall: false, dryRun: false, force: false, all: false, help: false }
  const pushProfile = (name) => {
    // A profile name is a directory under <DSH_HOME>/profiles; separators or
    // ".." would let --profile read and write outside that root.
    if (!/^[\w.-]+$/u.test(name) || name === '.' || name === '..') throw new Error('非法的 profile 名: ' + name)
    options.profiles.push(name)
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--check') options.check = true
    else if (arg === '--uninstall') options.uninstall = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--force') options.force = true
    else if (arg === '--all') options.all = true
    else if (arg === '--profile') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new Error('--profile 需要一个 profile 名')
      pushProfile(value)
      index += 1
    } else if (arg.startsWith('--profile=')) {
      pushProfile(arg.slice('--profile='.length))
    } else if (arg.startsWith('--profiles=')) {
      for (const value of arg.slice('--profiles='.length).split(',').map((entry) => entry.trim()).filter(Boolean)) pushProfile(value)
    } else {
      throw new Error('未知参数: ' + arg)
    }
  }
  return options
}

function dshHome() {
  return process.env.DSH_HOME ? path.resolve(process.env.DSH_HOME) : path.join(os.homedir(), '.dsh')
}

function readJson(file) {
  return parseJson(fs.readFileSync(file, 'utf8'))
}

function parseJson(text) {
  // Some editors on Windows prepend a BOM; JSON.parse rejects it.
  return JSON.parse(text.replace(/^\uFEFF/, ''))
}

/** Absolute, case-normalized comparison for link targets. */
function samePath(left, right) {
  const normalize = (value) => {
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

/** The real target of an existing link, or null when absent/broken. */
function linkTarget(linkPath) {
  try {
    fs.lstatSync(linkPath)
  } catch {
    return null
  }
  try {
    return fs.realpathSync(linkPath)
  } catch {
    return 'BROKEN'
  }
}

/** lstat without throwing: `null` means "nothing there". */
function entryAt(target) {
  try {
    return fs.lstatSync(target)
  } catch {
    return null
  }
}

function createLink(linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true })
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  fs.symlinkSync(PLUGIN_DIR, linkPath, type)
}

/**
 * Remove the directory link this installer created.
 *
 * A copied install (plugin_manager's copy, or a manual `cp`) is a REAL directory:
 * deleting it would delete files the user owns, so refuse with a message that says
 * what to do instead of failing later with a bare ENOTEMPTY.
 */
function removeLink(linkPath) {
  const entry = entryAt(linkPath)
  if (entry === null) return
  if (!entry.isSymbolicLink()) {
    throw new Error(`${linkPath} 不是目录链接（复制式安装）；请手动删除该目录后重试`)
  }
  try {
    fs.unlinkSync(linkPath)
    return
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EISDIR' && error.code !== 'EACCES') throw error
  }
  fs.rmdirSync(linkPath)
}

/** Every profile directory that declares a dsh profile manifest. */
function detectProfiles(profilesRoot) {
  const names = []
  for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
    // profile 目录本身也可能是指向别处的符号链接（用户把 profile 放在别处再链接回来）。
    if ((!entry.isDirectory() && !entry.isSymbolicLink()) || entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const file = path.join(profilesRoot, entry.name, 'package.json')
    if (!fs.existsSync(file)) continue
    try {
      const profile = readJson(file)
      if (profile.dsh !== undefined && typeof profile.dsh.profile === 'object' && profile.dsh.profile !== null) {
        names.push(entry.name)
      }
    } catch {
      // A broken profile manifest is not this installer's business.
    }
  }
  return names
}

/** 枚举 profilesRoot 下所有目录/符号链接，不要求 package.json 能解析（清理共享数据前用）。 */
function listProfileEntries(profilesRoot) {
  let entries
  try {
    entries = fs.readdirSync(profilesRoot, { withFileTypes: true })
  } catch {
    return null
  }
  const names = []
  for (const entry of entries) {
    if (entry.name === 'node_modules') continue
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    names.push(entry.name)
  }
  return names
}

/**
 * 指定 profile 里是否仍有本插件的登记或 node_modules 入口（清理共享数据前用）。
 * 任何不确定状态都按「仍安装」处理：manifest 读取异常 / 解析失败 / 结构不对 / 有依赖或
 * bundles 登记 / node_modules 里有入口（含悬空链接）都返回 true，避免误删仍在用的数据。
 */
function profileHasPlugin(profileName, profilesRoot) {
  const dir = path.join(profilesRoot, profileName)
  if (entryAt(path.join(dir, 'node_modules', PLUGIN_NAME)) !== null) return true
  const file = path.join(dir, 'package.json')
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    // 没有 manifest 且上面也没找到链接，才能认定这个目录没装本插件。
    if (error?.code === 'ENOENT') return false
    return true
  }
  let profile
  try {
    profile = parseJson(raw)
  } catch {
    return true
  }
  if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) return true
  const bundles = profile.dsh?.profile?.bundles
  if (Array.isArray(bundles) && bundles.includes(PLUGIN_NAME)) return true
  if (typeof bundles === 'string' && bundles.includes(PLUGIN_NAME)) return true
  if (profile.dependencies !== null && typeof profile.dependencies === 'object') {
    if (Object.hasOwn(profile.dependencies, PLUGIN_NAME)) return true
  }
  return false
}

/** 尽力探测本机 DSH 版本；探测不到就返回空数组（--check 会明确说明未检测宿主兼容性）。 */
function detectHostVersions(profiles, profilesRoot) {
  const versions = new Set()
  const add = (value) => {
    if (typeof value !== 'string') return
    const match = /^\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/u.exec(value)
    if (match !== null) versions.add(match[1])
  }
  add(process.env.DSH_VERSION)
  for (const name of profiles) {
    try {
      add(readJson(path.join(profilesRoot, name, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')).version)
    } catch {
      // 该 profile 没带宿主包，继续找下一个来源。
    }
  }
  return [...versions]
}

function backupManifest(file, dryRun) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
  let backup = file + '.bak-multichannel-story-' + stamp
  let counter = 2
  while (fs.existsSync(backup)) {
    backup = file + '.bak-multichannel-story-' + stamp + '-' + counter
    counter += 1
  }
  if (!dryRun) fs.copyFileSync(file, backup)
  return backup
}

function prepareManifest(profileName, profilesRoot) {
  const dir = path.join(profilesRoot, profileName)
  const file = path.join(dir, 'package.json')
  if (!fs.existsSync(file)) throw new Error('找不到 ' + file + '（先启动一次 DSH 生成 profile）')
  // 进入时的原始文本要留着：写盘前会重新读一次并与它比对，用来发现并发写入。
  const raw = fs.readFileSync(file, 'utf8')
  const profile = parseJson(raw)
  if (profile.dsh === undefined || typeof profile.dsh.profile !== 'object' || profile.dsh.profile === null) {
    throw new Error(profileName + ' 不是 DSH profile（缺少 dsh.profile）')
  }
  if (!Array.isArray(profile.dsh.profile.bundles)) {
    throw new Error(profileName + ' 的 dsh.profile.bundles 不是数组，无法安全安装')
  }
  return { dir, file, profile, raw }
}

/** 已经提示过 Desktop 的 profile：同一次运行只提示一次，别为多 profile 刷屏。 */
const desktopNoticed = new Set()

/**
 * AGENTS.md §2.5：Desktop profile 由 Electron 独占管理，应用运行中的写入可能在退出时
 * 被应用回写覆盖。这条提示必须出现在**任何写盘动作之前**——等到安装完再说「请退出 DSH」
 * 就晚了：那时写进去的登记可能已经被覆盖，用户却以为装好了。
 */
function announceDesktopWrite(profileName) {
  if (profileName !== 'desktop' || desktopNoticed.has(profileName)) return
  desktopNoticed.add(profileName)
  console.log('[注意] 请先完全退出 DSH Desktop（⌘Q），再运行本脚本；应用运行中写入可能在退出时被覆盖')
}

/**
 * 事务式写 profile 的 package.json：并发检查 → 备份 → 写 → 读回校验。
 *
 * - 写前重新读盘并与进入时的内容（字符串）比对：期间被别的程序改过（DSH 退出回写、
 *   另一个安装脚本）时直接以冲突退出，而不是拿内存里的旧副本整份覆盖——那会悄悄
 *   丢掉别人刚加进来的 bundle 条目。
 * - 写或校验失败时从备份还原，绝不把 profile 停在「写了一半」的状态。
 * - 返回备份文件名，供成功信息里显示。
 */
function writeManifest(profileName, file, expected, nextProfile, verify) {
  let current
  try {
    current = fs.readFileSync(file, 'utf8')
  } catch (readError) {
    throw new Error(profileName + ' 的 package.json 在写盘前读不到了（' + (readError.code ?? readError.message)
      + '）；可能有程序正在改它，请完全退出 DSH 后重跑本脚本')
  }
  if (current !== expected) {
    throw new Error(profileName + ' 的 package.json 在本次运行期间被其它程序改动'
      + '（可能是 DSH 正在运行，或另一个安装脚本在写）；为避免覆盖别人的改动，本次没有写入，'
      + '请完全退出 DSH 后重跑本脚本')
  }
  const backup = backupManifest(file, false)
  try {
    fs.writeFileSync(file, JSON.stringify(nextProfile, null, 2) + '\n', 'utf8')
    verify()
  } catch (error) {
    try {
      fs.copyFileSync(backup, file)
    } catch (restoreError) {
      throw new Error(profileName + ' 写入失败，且从备份 ' + path.basename(backup) + ' 还原也失败（'
        + restoreError.message + '）：' + error.message)
    }
    throw new Error(profileName + ' 写入失败，已从备份 ' + path.basename(backup) + ' 回滚：' + error.message)
  }
  return backup
}

function installProfile(profileName, profilesRoot, options) {
  const { dir, file, profile, raw } = prepareManifest(profileName, profilesRoot)
  const linkPath = path.join(dir, 'node_modules', PLUGIN_NAME)
  const target = linkTarget(linkPath)
  const entry = entryAt(linkPath)
  const copiedInstall = entry !== null && !entry.isSymbolicLink()
  const linked = target !== null && target !== 'BROKEN' && samePath(target, PLUGIN_DIR)
  const bundleListed = profile.dsh.profile.bundles.includes(PLUGIN_NAME)
  const currentDep = profile.dependencies === undefined ? undefined : profile.dependencies[PLUGIN_NAME]

  if (options.check) {
    const problems = []
    if (!linked) {
      problems.push('node_modules 链接' + (entry === null ? '不存在'
        : copiedInstall ? '是真实目录（复制式安装，卸载前需手动删除）'
          : target === 'BROKEN' ? '已失效' : '指向别处'))
    }
    if (!bundleListed) problems.push('dsh.profile.bundles 未登记')
    if (currentDep !== DEP_SPEC) problems.push('dependencies 未登记 link 依赖')
    if (problems.length > 0) {
      console.log('[FAIL] ' + profileName + ': ' + problems.join('；'))
      return false
    }
    console.log('[ok] ' + profileName + ': 已安装')
    return true
  }

  if (options.uninstall) {
    if (!linked && !bundleListed && currentDep === undefined) {
      console.log('[skip] ' + profileName + ': 未安装')
      return true
    }
    // Only a link that is ours (or already broken) may be deleted: a link that
    // resolves to another checkout belongs to that install, not to this one.
    const ownsLink = target === 'BROKEN' || (target !== null && samePath(target, PLUGIN_DIR))
    // 登记项与链接必须一起处理：留下「链接还在、登记没了」等同于给那份安装
    // 制造一个查不出来源的孤儿，所以外来安装一律拒绝，让用户去它自己的目录卸载。
    if (entry !== null && !ownsLink) {
      throw new Error(profileName + ': ' + (copiedInstall
        ? linkPath + ' 是真实目录（复制式安装），不能自动删除；请手动删除该目录后再执行 --uninstall'
        : 'node_modules 链接指向 ' + String(target) + '，不是本插件目录；请到该目录的安装位置卸载，或先手动删除链接'))
    }
    if (options.dryRun) {
      console.log('[plan] ' + profileName + ': 移出 bundles/dependencies' + (ownsLink ? '，并删除链接' : '（没有链接）'))
      return true
    }
    // 从这里开始写盘：Desktop 必须先退出应用（见 announceDesktopWrite 的说明）。
    announceDesktopWrite(profileName)

    const nextProfile = JSON.parse(JSON.stringify(profile))
    if (bundleListed) nextProfile.dsh.profile.bundles = nextProfile.dsh.profile.bundles.filter((name) => name !== PLUGIN_NAME)
    if (nextProfile.dependencies !== undefined && currentDep !== undefined) delete nextProfile.dependencies[PLUGIN_NAME]

    const backup = writeManifest(profileName, file, raw, nextProfile, () => {
      // Read back so a broken write cannot be reported as success. 结构被写坏时也要
      // 判失败：否则「登记没删掉」会被当成卸载成功，紧接着把链接删了。
      const written = readJson(file)
      const stillListed = written.dsh?.profile?.bundles?.includes(PLUGIN_NAME) === true
      const stillDependency = written.dependencies?.[PLUGIN_NAME] !== undefined
      if (stillListed || stillDependency || !Array.isArray(written.dsh?.profile?.bundles)) {
        throw new Error('读回校验失败：bundles/dependencies 里仍有本插件，或 profile 结构已被写坏')
      }
    })
    // 登记确认写完、校验通过后才删链接：反过来会留下「登记没了、链接还在」的孤儿安装。
    if (ownsLink) removeLink(linkPath)
    console.log('[ok] ' + profileName + ': 已卸载（备份 ' + path.basename(backup) + '）')
    return true
  }

  if (linked && bundleListed && currentDep === DEP_SPEC) {
    console.log('[skip] ' + profileName + ': 已是最新')
    return true
  }

  // 复制式安装是真实目录：--force 也只重建链接，不能删用户已有的目录。
  if (copiedInstall && !linked) {
    throw new Error(profileName + ': ' + linkPath + ' 是真实目录（复制式安装），不能替换为链接；'
      + '请手动删除该目录后重试（或直接在该目录里升级）')
  }

  if (options.dryRun) {
    console.log('[plan] ' + profileName + ': 链接 ' + linkPath + ' -> ' + PLUGIN_DIR + '，并登记到 bundles/dependencies')
    return true
  }

  // 链接被占用又没加 --force：在任何写盘之前就拒绝，也不打印 Desktop 提示。
  if (!linked && entry !== null && !options.force) {
    throw new Error(profileName + ' 已存在指向 ' + (target === 'BROKEN' ? '（失效目标）' : target) + ' 的链接；确认要替换请加 --force')
  }

  // 从这里开始写盘：Desktop 必须先退出应用（见 announceDesktopWrite 的说明）。
  announceDesktopWrite(profileName)

  let createdLink = false
  try {
    if (!linked) {
      if (entry !== null) removeLink(linkPath)
      createLink(linkPath)
      createdLink = true
    }

    const nextProfile = JSON.parse(JSON.stringify(profile))
    if (nextProfile.dependencies === undefined) nextProfile.dependencies = {}
    nextProfile.dependencies[PLUGIN_NAME] = DEP_SPEC
    if (!bundleListed) nextProfile.dsh.profile.bundles.push(PLUGIN_NAME)

    const backup = writeManifest(profileName, file, raw, nextProfile, () => {
      // Read back so a broken write cannot be reported as success.
      const written = readJson(file)
      let linkedNow = false
      try {
        linkedNow = samePath(fs.realpathSync(linkPath), PLUGIN_DIR)
      } catch {
        linkedNow = false
      }
      const ok = Array.isArray(written.dsh?.profile?.bundles) &&
        written.dsh.profile.bundles.includes(PLUGIN_NAME) &&
        written.dependencies?.[PLUGIN_NAME] === DEP_SPEC &&
        linkedNow
      if (!ok) throw new Error('读回校验失败：bundles/dependencies/链接与预期不一致')
    })
    console.log('[ok] ' + profileName + ': 已安装（备份 ' + path.basename(backup) + '）')
    return true
  } catch (error) {
    // 本次新建的链接要一起撤掉：留下「有链接无登记」比什么都没装更难排查。
    if (!createdLink) throw error
    try {
      removeLink(linkPath)
    } catch (removeError) {
      throw new Error(error.message + '；另外撤销新建链接失败（' + removeError.message + '），请手动检查 ' + linkPath)
    }
    throw new Error(error.message + '；本次新建的链接已撤销')
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }

  const profilesRoot = path.join(dshHome(), 'profiles')
  if (!fs.existsSync(profilesRoot)) {
    throw new Error('找不到 ' + profilesRoot + '；请先启动一次 DSH 生成 profile，或用 DSH_HOME 指定数据目录')
  }

  let profiles
  let fallbackNote = ''
  if (options.profiles.length > 0) {
    const missing = options.profiles.filter((name) => !fs.existsSync(path.join(profilesRoot, name, 'package.json')))
    if (missing.length > 0) throw new Error('profile 不存在: ' + missing.join(', '))
    profiles = options.profiles
  } else {
    const detected = detectProfiles(profilesRoot)
    if (options.all) {
      profiles = detected
    } else {
      const preferred = detected.filter((name) => name === 'web' || name === 'desktop')
      profiles = preferred.length > 0 ? preferred : detected
      if (preferred.length === 0 && detected.length > 0) {
        fallbackNote = '未找到 web/desktop，已退回全部检测到的 profile；可用 --all 显式选择。'
      }
    }
  }

  if (profiles.length === 0) {
    throw new Error('没有检测到任何 DSH profile；请先启动一次 DSH，或用 --profile 指定')
  }

  console.log('插件目录: ' + PLUGIN_DIR)
  console.log('DSH 目录: ' + dshHome())
  console.log('目标 profile: ' + profiles.join(', '))
  if (fallbackNote !== '') console.log('提示: ' + fallbackNote)
  console.log('')

  let failures = 0
  for (const profileName of profiles) {
    try {
      const ok = installProfile(profileName, profilesRoot, options)
      if (!ok) failures += 1
    } catch (error) {
      failures += 1
      console.log('[FAIL] ' + profileName + ': ' + error.message)
    }
  }

  // 卸载时清掉本插件自己的共享数据（试听缓存 + 含明文 API Key 的 tts.json），
  // 但只有所有检测到的 profile 都不再安装本插件时才删：Web/Desktop 共用同一个 DSH_HOME，
  // 只卸一个 profile 时不能把另一个还在用的配置/缓存清掉。config.json（存放位置）与作品不动。
  if (options.uninstall && !options.check && !options.dryRun && failures === 0) {
    const allProfiles = listProfileEntries(profilesRoot)
    if (allProfiles === null) {
      console.log('[warn] 无法枚举 profile 目录 ' + profilesRoot + '，保守保留共享试听缓存与 tts.json')
    } else {
      const stillInstalled = allProfiles.filter((name) => profileHasPlugin(name, profilesRoot))
      if (stillInstalled.length > 0) {
        console.log('[keep] 其它 profile 仍安装本插件（' + stillInstalled.join(', ') + '），保留共享试听缓存与 tts.json')
      } else {
        const sharedDir = path.join(dshHome(), 'multichannel-story')
        const samples = path.join(sharedDir, 'voice-samples')
        try {
          if (fs.existsSync(samples)) {
            fs.rmSync(samples, { recursive: true, force: true })
            console.log('[ok] 已清理试听缓存 ' + samples)
          }
        } catch (error) {
          // 清不掉不算卸载失败：缓存可以手动删，别让用户以为卸载没成功。
          console.log('[warn] 试听缓存没清理掉（' + error.message + '），可手动删除 ' + samples)
        }
        const ttsConfig = path.join(sharedDir, 'tts.json')
        try {
          if (entryAt(ttsConfig) !== null) {
            fs.rmSync(ttsConfig, { force: true })
            console.log('[ok] 已删除含明文 API Key 的 TTS 配置 ' + ttsConfig)
          }
        } catch (error) {
          console.log('[warn] tts.json 没删除掉（' + error.message + '），请手动删除 ' + ttsConfig)
        }
        // 缩略图缓存也只是插件自己生成的缓存：最后一个 profile 卸载后一起清掉。
        const thumbs = path.join(sharedDir, 'thumbs')
        try {
          if (fs.existsSync(thumbs)) {
            fs.rmSync(thumbs, { recursive: true, force: true })
            console.log('[ok] 已清理作品缩略图缓存 ' + thumbs)
          }
        } catch (error) {
          console.log('[warn] 作品缩略图缓存没清理掉（' + error.message + '），可手动删除 ' + thumbs)
        }
      }
    }
  }

  console.log('')
  if (options.check) {
    const engines = manifest.engines?.dsh
    console.log('提示: --check 不验证宿主兼容性（DSH 版本 / bundle 加载），只核对 node_modules 链接与 profile 登记'
      + (typeof engines === 'string' ? `；本插件声明 engines.dsh: ${engines}` : '') + '。')
    const hostVersions = detectHostVersions(profiles, profilesRoot)
    if (hostVersions.length > 0) {
      console.log('提示: 检测到宿主版本 ' + hostVersions.join(', ') + '；是否真的兼容并加载仍以完全重启 DSH 后的插件列表为准。')
    } else {
      console.log('提示: 未能检测到本机 DSH 版本；请完全重启 DSH 后在插件列表确认插件已被加载。')
    }
    console.log(failures === 0 ? '检查完成：全部已安装。' : '检查完成：有 ' + failures + ' 个 profile 未就绪。')
  } else if (options.uninstall) {
    console.log('卸载完成。重启 DSH 后生效。')
  } else if (options.dryRun) {
    console.log('以上为预演，未修改任何文件。')
  } else if (failures > 0) {
    console.log('安装结束：有 ' + failures + ' 个 profile 失败，请按上面的提示处理。')
  } else {
    console.log('安装完成。请完全退出并重新打开 DSH（仅刷新页面不够）。')
  }
  if (failures > 0) process.exitCode = 1
}

try {
  main()
} catch (error) {
  console.error('错误: ' + error.message)
  process.exitCode = 1
}
