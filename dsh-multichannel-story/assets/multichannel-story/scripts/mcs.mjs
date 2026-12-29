#!/usr/bin/env node
/**
 * multichannel-story 跨平台命令行（无第三方依赖，Node ^22.19.0 || >=24.0.0）。
 *
 * 与 `scripts/*.sh` 一一对应：`.sh` 现在只是转发到本文件的薄壳，
 * 这样 macOS / Linux / Windows(DSH Desktop) 走同一份实现，不会各写一遍再漂移。
 *
 *   node scripts/mcs.mjs preflight [--page|--cards|--video|--images|--all] [--json]
 *   node scripts/mcs.mjs page <项目目录> [--out x.html] [--force] [--style magazine|swiss]
 *                                    [--theme <主题 id>] [--embed]
 *                                    [--brand "#76B900"] [--cap-fig "文件名:宽:高"]…
 *   node scripts/mcs.mjs cards <任务目录> [--no-validate] [--allow-labels] [--seed editorial|swiss]
 *   node scripts/mcs.mjs brand "#76B900" [--family magazine|swiss]
 *                                        [--apply 文件.html] [--tokens]
 *   node scripts/mcs.mjs verify <file.mp4> [--expect-w 1080] [--expect-h 1920]
 *                                          [--expect-fps 30] [--expect-dur 40.5]
 *                                          [--expect-audio required|silent|optional]
 *                                          [--expect-lufs -16] [--expect-cues scenes.json]
 *   node scripts/mcs.mjs check <OpenMotion 工程目录> [--json]
 *   node scripts/mcs.mjs video-fonts <OpenMotion 工程目录> [--check] [--json]
 *
 * 依赖的外部程序：node（自身）、python（Pillow / edge-tts）、ffmpeg / ffprobe；
 * 网页 / 卡片渲染与视频字体内联由随包内置的 vendor/guizang-design 提供
 * （可用 GZ_ROOT 指向另一份完整拷贝覆盖）。
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { postProcessPage } from './page-post.mjs'

const argv = process.argv.slice(2)
const command = argv[0]
const rest = argv.slice(1)

// ---------------------------------------------------------------- 基础工具

function out(text = '') {
  process.stdout.write(`${text}\n`)
}

function err(text = '') {
  process.stderr.write(`${text}\n`)
}

/** 运行一个外部命令，返回 {code, stdout, stderr}；找不到命令时 code = -1 并带 error。 */
function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: options.cwd,
    env: process.env,
    maxBuffer: 64 * 1024 * 1024,
  })
  return {
    code: result.status === null ? -1 : result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  }
}

const nodeBin = process.execPath

/** 在一个命令可以正常执行时返回 true。 */
function works(cmd, args = ['--version']) {
  const result = run(cmd, args)
  return result.code === 0
}

/** 依次尝试候选命令，返回第一个能跑的。 */
function firstWorking(candidates) {
  for (const [cmd, args] of candidates) {
    if (cmd === undefined || cmd === '') continue
    if (works(cmd, args)) return cmd
  }
  return undefined
}

/** 归一化用户传入的相对路径（以调用者的 cwd 为基准）。 */
function resolveArg(path) {
  return isAbsolute(path) ? path : resolve(process.cwd(), path)
}

/** DSH_HOME（默认 ~/.dsh）：profile / 安装清单的根。 */
function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/**
 * 打印用的短路径：家目录 → `~`，DSH_HOME → `$DSH_HOME`。
 * AGENTS.md 要求日志/输出里不要出现完整用户路径，这里只影响展示，--json 仍保留原值。
 */
function shortenPath(target) {
  let shown = target
  const home = dshHome()
  if (shown.startsWith(home)) shown = `$DSH_HOME${shown.slice(home.length)}`
  else if (shown.startsWith(homedir())) shown = `~${shown.slice(homedir().length)}`
  return shown
}

/** 文件系统比较用：真实路径（符号链接解析到最终目标；目标不存在时解析父目录再拼文件名）。 */
function realpathForCompare(target) {
  try {
    if (existsSync(target)) return realpathSync(target)
    return join(realpathSync(dirname(target)), basename(target))
  } catch {
    return resolve(target)
  }
}

/**
 * lstat 的安全版本：只有 ENOENT/ENOTDIR 表示「这里什么都没有」。
 * 悬空的符号链接 lstat 仍会成功返回链接自己的信息，不能被 existsSync 的 false 骗过去。
 */
function lstatOrNull(target) {
  try {
    return lstatSync(target)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

/** 比较两个路径是否同一个（Windows 大小写不敏感）。 */
function samePath(left, right) {
  const normalize = (value) => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value))
  return normalize(left) === normalize(right)
}

/** child 是否真的在 parent 目录里（按真实路径比较，避免 `..` / 符号链接逃逸）。 */
function isInsideDir(parent, child) {
  const normalize = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
  const base = normalize(parent)
  const target = normalize(child)
  return target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
}

/** 解析 `--flag value` 与 `--flag=value`；未知参数报错退出。`--` 之后全部当位置参数。 */
function parseFlags(args, spec) {
  const values = {}
  const positional = []
  let terminated = false
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (terminated) {
      positional.push(token)
      continue
    }
    if (token === '--') {
      terminated = true
      continue
    }
    if (token === '-h' || token === '--help') {
      values.help = true
      continue
    }
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const [rawName, inline] = token.includes('=') ? token.split(/=(.*)/su, 2) : [token, undefined]
    const name = rawName.slice(2)
    const def = Object.hasOwn(spec, name) ? spec[name] : undefined
    if (def === undefined) {
      err(`未知参数：${token}`)
      process.exit(2)
    }
    if (def.type === 'boolean') {
      if (inline !== undefined) {
        err(`${rawName} 是开关，不接受 = 值`)
        process.exit(2)
      }
      values[name] = true
      continue
    }
    const value = inline ?? args[index + 1]
    // `--out --force` 这种把下一个开关当值吃掉的情况要直接报错，别静默少一个参数。
    if (value === undefined || (inline === undefined && value.startsWith('--'))) {
      err(`${token} 需要一个值`)
      process.exit(2)
    }
    if (inline === undefined) index += 1
    if (def.type === 'list') {
      values[name] = [...(values[name] ?? []), value]
    } else {
      values[name] = value
    }
  }
  // `--` 之后传进来的名字如果以 - 开头，命令行工具没法把它和开关区分，直接拒绝。
  for (const item of positional) {
    if (item.startsWith('-')) {
      err(`位置参数不能以 - 开头（收到：${item}）；文件名请换一个不带前导 - 的写法`)
      process.exit(2)
    }
  }
  return { values, positional }
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/u
const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const UNSAFE_FIGURE_NAME = /[\u0000-\u001F\u007F<>]/u

/** 统一成绝对真实路径（解析符号链接）；目录不可解析时退回 resolve。 */
function canonicalPath(path) {
  try {
    return realpathSync(resolve(path))
  } catch {
    return resolve(path)
  }
}

/** 随包 guizang 运行时的 Node 要求：`^22.19.0 || >=24.0.0`（排除 23.x）。 */
function isSupportedNodeVersion(version) {
  const [major, minor] = String(version).split('.').map((part) => Number(part))
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false
  return (major === 22 && minor >= 19) || major >= 24
}

/** Playwright 的 chromium-headless-shell 目录（与 Playwright registry 的解析规则保持一致）。 */
function headlessShellDirectory(runtimeRequire) {
  try {
    const coreDir = dirname(runtimeRequire.resolve('playwright-core/package.json'))
    const data = JSON.parse(readFileSync(join(coreDir, 'browsers.json'), 'utf8'))
    const descriptor = Array.isArray(data?.browsers)
      ? data.browsers.find((item) => item?.name === 'chromium-headless-shell')
      : undefined
    if (typeof descriptor?.revision !== 'string' || descriptor.revision === '') return undefined
    const env = process.env.PLAYWRIGHT_BROWSERS_PATH
    let root
    if (env === '0') root = join(coreDir, '.local-browsers')
    else if (env !== undefined && env !== '') root = resolve(process.env.INIT_CWD || process.cwd(), env)
    else if (process.platform === 'win32') root = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright')
    else if (process.platform === 'darwin') root = join(homedir(), 'Library', 'Caches', 'ms-playwright')
    else root = join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ms-playwright')
    return join(root, `chromium_headless_shell-${descriptor.revision}`)
  } catch {
    return undefined
  }
}

/**
 * 卡片渲染实际调用的是 Playwright 的无头模式，需要 chromium-headless-shell；
 * 完整 Chromium 不是必需，但只有完整 Chromium 没有 headless shell 时会渲染失败。
 */
function inspectPlaywrightChromium(runtimeRequire) {
  let fullExecutable
  try {
    const { chromium } = runtimeRequire('playwright')
    fullExecutable = typeof chromium?.executablePath === 'function' ? chromium.executablePath() : undefined
  } catch {
    fullExecutable = undefined
  }
  const fullReady = typeof fullExecutable === 'string' && fullExecutable !== '' && existsSync(fullExecutable)
  const shellDir = headlessShellDirectory(runtimeRequire)
  const shellReady = shellDir !== undefined && existsSync(join(shellDir, 'INSTALLATION_COMPLETE'))
  if (shellReady) {
    return {
      ok: true,
      detail: fullReady
        ? `${shortenPath(shellDir)}（headless shell；完整 Chromium 也已安装）`
        : `${shortenPath(shellDir)}（headless shell；卡片无头渲染可用）`,
    }
  }
  const fullHint = fullReady
    ? `完整 Chromium 在 ${shortenPath(fullExecutable)}，但卡片无头渲染需要 headless shell`
    : '完整 Chromium 也未安装'
  if (shellDir === undefined) return { ok: false, detail: `无法读取 Playwright 的 chromium-headless-shell 版本信息（${fullHint}）` }
  if (!existsSync(shellDir)) return { ok: false, detail: `缺少 ${shortenPath(shellDir)}（${fullHint}）` }
  return { ok: false, detail: `headless shell 安装不完整：${shortenPath(join(shellDir, 'INSTALLATION_COMPLETE'))} 不存在（${fullHint}）` }
}

/** 网页导出（PDF / 长图）用的系统 Chrome/Chromium：与 export.mjs 的 `chromePath()` 保持同一组默认位置。 */
function findChromePath() {
  const explicit = process.env.CHROME_PATH
  if (typeof explicit === 'string' && explicit !== '' && existsSync(explicit)) return explicit
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ]
  // Windows 下不写字面盘符路径（仓库自检禁止个人绝对路径）：从环境变量拼常见安装位置。
  const windowsRoots = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.SystemDrive ? join(process.env.SystemDrive, 'Program Files') : undefined,
  ]
  for (const root of windowsRoots) {
    if (typeof root === 'string' && root !== '') {
      candidates.push(join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    }
  }
  return candidates.find((candidate) => existsSync(candidate))
}

/** 本脚本所在目录（`<插件>/assets/multichannel-story/scripts/`）。 */
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

/** 插件包根目录。 */
const PLUGIN_ROOT = canonicalPath(resolve(SCRIPT_DIR, '..', '..', '..'))

/** 随包内置的「歸藏设计」运行时目录。 */
const VENDORED_GUIZANG_DIR = canonicalPath(join(PLUGIN_ROOT, 'vendor', 'guizang-design'))

/** 某个根目录是不是随包内置运行时（用于 preflight 展示来源）。 */
function isVendoredGuizang(root) {
  return canonicalPath(root) === VENDORED_GUIZANG_DIR
}

/**
 * 定位「歸藏设计」运行时目录：
 *   1. `GZ_ROOT`（显式覆盖，指到完整目录）；
 *   2. 随包内置的 `vendor/guizang-design`（默认，不再依赖外部插件）；
 *   3. `$DSH_HOME/profiles/<name>/node_modules/dsh-guizang-design`（兼容老装法）。
 * 设 `MCS_NO_VENDOR=1` 可以跳过内置副本，测试会用它模拟没装运行时。
 */
function findGuizangRoot() {
  const explicit = process.env.GZ_ROOT
  if (explicit !== undefined && explicit !== '' && existsSync(explicit)) return canonicalPath(explicit)
  if (process.env.MCS_NO_VENDOR !== '1' && existsSync(join(VENDORED_GUIZANG_DIR, 'skills'))) return VENDORED_GUIZANG_DIR
  const profiles = join(dshHome(), 'profiles')
  if (!existsSync(profiles)) return undefined
  let entries = []
  try {
    entries = readdirSync(profiles, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const candidate = join(profiles, entry.name, 'node_modules', 'dsh-guizang-design')
    if (existsSync(join(candidate, 'skills'))) return canonicalPath(candidate)
  }
  return undefined
}

// ---------------------------------------------------------------- OpenMotion / hyperframes 发现

/**
 * 读 OpenMotion 的 install.json，拿到 appRoot / dataDirectory。
 * Studio 的安装位置随平台混乱（macOS 在 ~/openmotion，Windows 在 %LOCALAPPDATA%\openmotion），
 * 所以先看安装清单；新版 OpenMotion 把真实安装信息写进了 onboarding 文件，下面再兜。
 */
function readOpenmotionInstall() {
  const roots = [
    process.env.OPENMOTION_ROOT,
    process.env.LOCALAPPDATA === undefined ? '' : join(process.env.LOCALAPPDATA, 'openmotion'),
    join(homedir(), 'openmotion'),
    join(homedir(), '.openmotion'),
  ].filter((root) => root !== undefined && root !== '')
  for (const root of roots) {
    const installFile = join(root, 'install.json')
    if (!existsSync(installFile)) continue
    try {
      const info = JSON.parse(readFileSync(installFile, 'utf8'))
      const appRoot = typeof info.appRoot === 'string' && info.appRoot !== ''
        ? info.appRoot
        : typeof info.applicationRoot === 'string' && info.applicationRoot !== ''
          ? info.applicationRoot
          : undefined
      return {
        installFile,
        appRoot,
        dataDirectory: typeof info.dataDirectory === 'string' && info.dataDirectory !== '' ? info.dataDirectory : undefined,
      }
    } catch {
      // 坏文件就继续找下一个候选
    }
  }
  return undefined
}

/** `$DSH_HOME/profiles/<profile>/openmotion-onboarding.json`：新版真实安装信息在这里。 */
function listOnboardingFiles() {
  const profiles = join(dshHome(), 'profiles')
  if (!existsSync(profiles)) return []
  let entries = []
  try {
    entries = readdirSync(profiles, { withFileTypes: true })
  } catch {
    return []
  }
  const files = []
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const file = join(profiles, entry.name, 'openmotion-onboarding.json')
    if (existsSync(file)) files.push(file)
  }
  return files
}

function readOnboardingFile(file) {
  try {
    const info = JSON.parse(readFileSync(file, 'utf8'))
    return {
      file,
      appRoot: typeof info.applicationRoot === 'string' && info.applicationRoot !== ''
        ? info.applicationRoot
        : typeof info.appRoot === 'string' && info.appRoot !== ''
          ? info.appRoot
          : undefined,
      dataDirectory: typeof info.dataDirectory === 'string' && info.dataDirectory !== '' ? info.dataDirectory : undefined,
    }
  } catch {
    return undefined
  }
}

/** appRoot 下 node 能直接执行的 hyperframes CLI（.bin 里是 .cmd / 符号链接，跑批处理会失败）。 */
function hyperframesCliPath(appRoot) {
  return join(appRoot, 'node_modules', 'hyperframes', 'bin', 'hyperframes.mjs')
}

/**
 * 多级发现 hyperframes CLI（顺序即优先级）：
 *   1. HYPERFRAMES_CLI 环境变量（显式覆盖；指错就直接报错，不静默换别的安装）
 *   2. install.json 的 appRoot
 *   3. $DSH_HOME/profiles/<profile>/openmotion-onboarding.json 的 applicationRoot
 *   4. 已知安装根目录下直接探测 node_modules/hyperframes/bin/hyperframes.mjs
 * 返回 { cli, source, appRoot, dataDirectory, install, onboarding, attempted }；
 * 找不到时 attempted 里是已经试过的位置，给报错用。
 */
function discoverHyperframes() {
  const attempted = []
  const info = { cli: undefined, source: undefined, appRoot: undefined, dataDirectory: undefined, install: undefined, onboarding: undefined, envMissing: undefined, attempted }
  const pushAttempt = (source, candidate) => attempted.push({ source, candidate })

  const envCli = process.env.HYPERFRAMES_CLI
  if (envCli !== undefined && envCli !== '') {
    pushAttempt('HYPERFRAMES_CLI 环境变量', envCli)
    if (existsSync(envCli)) {
      info.cli = envCli
      info.source = 'HYPERFRAMES_CLI 环境变量'
      return info
    }
    info.envMissing = envCli
    return info
  }

  // install.json（老版本安装）
  const install = readOpenmotionInstall()
  if (install !== undefined) {
    info.install = install
    info.appRoot = install.appRoot
    info.dataDirectory = install.dataDirectory
    if (install.appRoot !== undefined) {
      const candidate = hyperframesCliPath(install.appRoot)
      pushAttempt(`install.json（${shortenPath(install.installFile)}）`, candidate)
      if (existsSync(candidate)) {
        info.cli = candidate
        info.source = 'install.json'
        return info
      }
    }
  }

  // openmotion-onboarding.json（新版安装把 applicationRoot / dataDirectory 记在这里）
  for (const file of listOnboardingFiles()) {
    const onboarding = readOnboardingFile(file)
    if (onboarding === undefined) continue
    if (info.onboarding === undefined) info.onboarding = onboarding
    if (info.appRoot === undefined) info.appRoot = onboarding.appRoot
    if (info.dataDirectory === undefined) info.dataDirectory = onboarding.dataDirectory
    const source = `openmotion-onboarding.json（${shortenPath(file)}）`
    if (onboarding.appRoot === undefined) {
      pushAttempt(source, '')
      continue
    }
    const candidate = hyperframesCliPath(onboarding.appRoot)
    pushAttempt(source, candidate)
    if (existsSync(candidate)) {
      info.cli = candidate
      info.source = `openmotion-onboarding.json（${shortenPath(file)}）`
      return info
    }
  }

  // 已知安装目录直接探测（本机事实：~/openmotion 是源码目录、没有 install.json 时也能找到 CLI）
  const rootCandidates = [
    info.install?.appRoot,
    info.onboarding?.appRoot,
    process.env.OPENMOTION_ROOT,
    join(homedir(), 'openmotion'),
    process.env.LOCALAPPDATA === undefined ? '' : join(process.env.LOCALAPPDATA, 'openmotion'),
    process.env.APPDATA === undefined ? '' : join(process.env.APPDATA, 'openmotion'),
    join(homedir(), '.openmotion'),
  ].filter((root) => root !== undefined && root !== '')
  const seenRoots = new Set()
  for (const root of rootCandidates) {
    const key = process.platform === 'win32' ? root.toLowerCase() : root
    if (seenRoots.has(key)) continue
    seenRoots.add(key)
    const candidate = hyperframesCliPath(root)
    pushAttempt(`已知安装目录（${shortenPath(root)}）`, candidate)
    if (existsSync(candidate)) {
      info.cli = candidate
      info.source = `已知安装目录（${shortenPath(root)}）`
      if (info.appRoot === undefined) info.appRoot = root
      return info
    }
  }
  return info
}

/** 从发现结果里确定 OpenMotion 的 dataDirectory（优先清单里记的，其次已知目录）。 */
function resolveOpenmotionData(discovery) {
  for (const candidate of [
    discovery.dataDirectory,
    discovery.install?.dataDirectory,
    discovery.onboarding?.dataDirectory,
  ]) {
    if (candidate !== undefined && existsSync(candidate)) return candidate
  }
  const roots = [
    discovery.appRoot,
    discovery.install?.appRoot,
    discovery.onboarding?.appRoot,
    join(homedir(), 'openmotion'),
  ].filter((root) => root !== undefined && root !== '')
  for (const root of roots) {
    const data = join(root, 'data')
    if (existsSync(data)) return data
  }
  const userData = join(homedir(), '.openmotion', 'data')
  return existsSync(userData) ? userData : undefined
}

// ---------------------------------------------------------------- preflight

function preflight(args) {
  const { values } = parseFlags(args, {
    page: { type: 'boolean' },
    cards: { type: 'boolean' },
    video: { type: 'boolean' },
    images: { type: 'boolean' },
    all: { type: 'boolean' },
    json: { type: 'boolean' },
  })
  if (values.help === true) {
    out('用法：node scripts/mcs.mjs preflight [--page] [--cards] [--video] [--images] [--all] [--json]')
    out('  --page   网页长文：内置 guizang page skill 的 render.mjs / export.mjs')
    out('  --cards  小红书/公众号卡片：卡片 skill 的 render.mjs、validate-social-deck.mjs、seed 模板')
    out('  --video  视频链路：ffmpeg / ffprobe、python + edge-tts、OFL 视频字体、openmotion CLI（多级发现）')
    out('  --images 素材链路：ego-browser CLI/skill、图库工具')
    out('  --all    以上全部；不带开关时默认只查 --page --cards')
    return 0
  }

  let needPage = values.page === true
  let needCards = values.cards === true
  let needVideo = values.video === true
  let needImages = values.images === true
  if (values.all === true) {
    needPage = needCards = needVideo = needImages = true
  }
  if (!needPage && !needCards && !needVideo && !needImages) needPage = needCards = true

  const items = []
  const record = (section, status, label, detail = '') => items.push({ section, status, label, detail })
  const pass = (section, label, detail = '') => record(section, 'ok', label, detail)
  const fail = (section, label, detail = '') => record(section, 'missing', label, detail)
  const note = (section, label, detail = '') => record(section, 'info', label, detail)


  // 基础运行时
  if (values.json !== true) out('== multichannel-story 环境自检 ==')
  if (isSupportedNodeVersion(process.versions.node)) pass('基础运行时', `node ${process.version}`)
  else fail('基础运行时', `node ${process.version}`, '需要 Node.js ^22.19.0 || >=24.0.0（随包 guizang 运行时要求）')

  const pythonCandidates = [
    [process.env.DSH_PYTHON, ['-c', 'import sys']],
    ['python3', ['-c', 'import sys']],
    ['python', ['-c', 'import sys']],
    ['py', ['-3', '-c', 'import sys']],
  ]
  const python = firstWorking(pythonCandidates.filter(([cmd]) => cmd !== undefined && cmd !== ''))
  const hasModule = (module) => {
    if (python === undefined) return false
    const args = python === 'py' ? ['-3', '-c', `import ${module}`] : ['-c', `import ${module}`]
    return run(python, args).code === 0
  }
  const moduleVersion = (module, attr) => {
    if (python === undefined) return ''
    const args = python === 'py' ? ['-3', '-c', `import ${module};print(${module}.${attr})`] : ['-c', `import ${module};print(${module}.${attr})`]
    return run(python, args).stdout.trim()
  }
  // python 只有视频链路（TTS / 视频骨架）需要：--page / --cards 不该因为没装 python 被判 MISSING。
  if (python !== undefined) pass('基础运行时', 'python', python)
  else if (needVideo) fail('基础运行时', 'python', '需要 python3（TTS / 视频骨架）')
  else note('基础运行时', 'python', '可选：只有 --video（TTS / 视频骨架）需要 python，本次 --page/--cards 用不到')
  // Pillow 只有图片裁切/接触表会用到，ffmpeg 也能替代：缺了只提示，不算 MISSING，
  // 否则不带 Pillow 的解释器会把整条流水线硬停在用不到的依赖上。
  if (python !== undefined && hasModule('PIL')) pass('基础运行时', 'Pillow', moduleVersion('PIL', '__version__'))
  else note('基础运行时', 'Pillow', '可选：仅图片裁切/接触表需要（ffmpeg 也能做），缺了不影响自检结论')

  // 歸藏设计运行时（随包内置；GZ_ROOT 可显式指向别的安装）
  const guizangRoot = findGuizangRoot()
  if (needPage || needCards) {
    const section = '歸藏设计运行时'
    if (guizangRoot !== undefined) {
      pass(section, 'guizang runtime', `${shortenPath(guizangRoot)} · ${isVendoredGuizang(guizangRoot) ? '随包内置' : '外部目录'}`)
      // 以运行时实际脚本会走的模块解析路径为准：分别从 page / social-card 的脚本入口
      // 及其上层找 node_modules。随包副本会落到插件根 node_modules；外部 GZ_ROOT 只认
      // 它自己及其上层，不会因为插件根目录碰巧装了依赖而假报就绪。
      const requireFrom = (relative) => createRequire(join(guizangRoot, relative))
      const dependencyProbes = {
        puppeteer: [
          requireFrom('skills/guizang-page-skill/scripts/export.mjs'),
          requireFrom('package.json'),
        ],
        'puppeteer-core': [
          requireFrom('skills/guizang-page-skill/scripts/export.mjs'),
          requireFrom('package.json'),
        ],
        playwright: [
          requireFrom('skills/guizang-social-card-skill/scripts/render.mjs'),
          requireFrom('skills/guizang-social-card-skill/validate-social-deck.mjs'),
          requireFrom('package.json'),
        ],
        'subset-font': [
          requireFrom('skills/guizang-page-skill/scripts/render.mjs'),
          requireFrom('skills/guizang-social-card-skill/scripts/render.mjs'),
          requireFrom('package.json'),
        ],
      }
      const depRequire = (name) => (dependencyProbes[name] ?? [requireFrom('package.json')]).find((req) => {
        try {
          req.resolve(name)
          return true
        } catch {
          return false
        }
      })
      const hasRuntimeDep = (name) => depRequire(name) !== undefined
      const checkRuntimeDep = (name) => {
        if (hasRuntimeDep(name)) pass(section, `运行依赖 ${name}`)
        else {
          const fix = isVendoredGuizang(guizangRoot)
            ? `在插件根目录（${shortenPath(PLUGIN_ROOT)}）跑 npm run setup-runtime`
            : `在 ${shortenPath(guizangRoot)} 或其上层目录安装 ${name}`
          fail(section, `运行依赖 ${name}`, `缺 ${name}：${fix}`)
        }
      }
      if (needPage) {
        const pageSkill = join(guizangRoot, 'skills', 'guizang-page-skill')
        if (existsSync(join(pageSkill, 'scripts', 'render.mjs'))) {
          pass(section, 'guizang-page-skill')
        } else {
          fail(section, 'guizang-page-skill', '运行时副本不完整，重装 dsh-multichannel-story 或检查 vendor/guizang-design')
        }
        if (existsSync(join(pageSkill, 'scripts', 'export.mjs'))) {
          pass(section, 'guizang-page-skill/export')
        } else {
          fail(section, 'guizang-page-skill/export', '缺 export.mjs（PDF / 长图导出要用），重装 dsh-multichannel-story')
        }
        checkRuntimeDep('puppeteer-core')
        // export.mjs 用 puppeteer-core 时还要系统 Chrome/Chromium；只装 npm 依赖会到导出步骤才失败。
        if (hasRuntimeDep('puppeteer')) {
          pass(section, 'Chrome（PDF / 长图导出）', '由 puppeteer 自带浏览器提供')
        } else if (hasRuntimeDep('puppeteer-core')) {
          const chrome = findChromePath()
          if (chrome !== undefined) pass(section, 'Chrome（PDF / 长图导出）', shortenPath(chrome))
          else fail(section, 'Chrome（PDF / 长图导出）', '缺系统 Chrome/Chromium（PDF / 长图导出要用）：安装 Google Chrome / Chromium，或设 CHROME_PATH 指向可执行文件')
        } else {
          note(section, 'Chrome（PDF / 长图导出）', '未检查：puppeteer 运行依赖缺失')
        }
      }
      if (needCards) {
        const cardSkill = join(guizangRoot, 'skills', 'guizang-social-card-skill')
        if (existsSync(join(cardSkill, 'scripts', 'render.mjs'))) {
          pass(section, 'guizang-social-card-skill')
        } else {
          fail(section, 'guizang-social-card-skill', '运行时副本不完整，重装 dsh-multichannel-story 或检查 vendor/guizang-design')
        }
        if (existsSync(join(cardSkill, 'validate-social-deck.mjs'))) {
          pass(section, 'validate-social-deck')
        } else {
          fail(section, 'validate-social-deck', '缺卡片校验器 validate-social-deck.mjs，重装 dsh-multichannel-story')
        }
        const seedTemplates = ['template-editorial-card.html', 'template-swiss-card.html']
          .map((name) => join(cardSkill, 'assets', name))
        const missingSeeds = seedTemplates.filter((file) => !existsSync(file))
        if (missingSeeds.length === 0) pass(section, 'seed 模板')
        else fail(section, 'seed 模板', `缺 ${missingSeeds.map((file) => basename(file)).join(', ')}，重装 dsh-multichannel-story`)
        // 去 AI 味只影响文案，不阻塞渲染：缺了给提示，不算 MISSING。
        if (existsSync(join(guizangRoot, 'skills', 'humanizer-zh', 'SKILL.md'))) {
          pass(section, 'humanizer-zh')
        } else {
          note(section, 'humanizer-zh', '可选：只影响文案去 AI 味，缺了不阻塞网页/卡片渲染')
        }
        checkRuntimeDep('playwright')
        // 卡片渲染走 playwright 的无头模式：实际需要 chromium-headless-shell。
        // 只检查完整 Chromium 会漏掉「完整浏览器在、headless shell 没有」的失败。
        const playwrightRequire = depRequire('playwright')
        if (playwrightRequire !== undefined) {
          const chromium = inspectPlaywrightChromium(playwrightRequire)
          if (chromium.ok) pass(section, 'playwright chromium', chromium.detail)
          else {
            const fixAt = isVendoredGuizang(guizangRoot)
              ? `在插件根目录（${shortenPath(PLUGIN_ROOT)}）`
              : `在 ${shortenPath(guizangRoot)}`
            fail(section, 'playwright chromium', `${chromium.detail}；${fixAt}跑 npx playwright install chromium`)
          }
        } else {
          note(section, 'playwright chromium', '未检查：playwright 运行依赖缺失')
        }
      }
      // 页面 --embed 与卡片出图都要 subset-font 做字体内联。
      if (needPage || needCards) checkRuntimeDep('subset-font')
    } else {
      fail(section, 'guizang runtime', '未找到随包副本（vendor/guizang-design）')
      note(section, '修复', '重装 dsh-multichannel-story，让它带上 vendor/guizang-design；或设 GZ_ROOT=<歸藏设计目录>')
    }
  }

  // 视频链路
  if (needVideo) {
    const ffmpeg = firstWorking([['ffmpeg', ['-version']]])
    const ffprobe = firstWorking([['ffprobe', ['-version']]])
    if (ffmpeg !== undefined && ffprobe !== undefined) {
      const version = run(ffmpeg, ['-version']).stdout.split('\n')[0].split(' ')[2] ?? ''
      pass('视频链路', 'ffmpeg', version)
    } else {
      fail('视频链路', 'ffmpeg', process.platform === 'win32' ? 'winget install Gyan.FFmpeg 或 scoop install ffmpeg' : 'brew install ffmpeg')
    }
    if (python !== undefined && hasModule('edge_tts')) {
      pass('视频链路', 'edge-tts', moduleVersion('edge_tts', '__version__'))
    } else {
      // 云端引擎（豆包 / MiniMax）也能出声：配了 Key 就不算缺配音链路，只提示默认引擎不可用。
      const configPath = process.env.DSH_TTS_CONFIG
        || join(dshHome(), 'multichannel-story', 'tts.json')
      const cloud = ['doubao', 'minimax'].filter((name) => {
        // 环境变量优先（与 tts.py 的 provider_settings 一致）：只 export 了 Key 的机器
        // 不该被判成「缺配音链路」。
        const envKey = name === 'doubao' ? process.env.DSH_TTS_DOUBAO_KEY : process.env.DSH_TTS_MINIMAX_KEY
        if (typeof envKey === 'string' && envKey.trim() !== '') return true
        try {
          const config = JSON.parse(readFileSync(configPath, 'utf8'))
          return typeof config?.providers?.[name]?.apiKey === 'string' && config.providers[name].apiKey !== ''
        } catch {
          return false
        }
      })
      if (cloud.length > 0) {
        pass('视频链路', 'tts 引擎', `云端引擎已配置：${cloud.join(' / ')}（默认 edge-tts 未装，spec 里写 provider）`)
      } else {
        fail('视频链路', 'edge-tts', `${python ?? 'python3'} -m pip install edge-tts（需要联网），或在 tts.json 里配豆包 / MiniMax 的 API Key`)
      }
    }
    // 视频字体走随包 guizang 运行时的 OFL 字体清单；缺了只降级（系统字体兜底），不判 MISSING。
    const gzFonts = guizangRoot === undefined
      ? undefined
      : join(guizangRoot, 'skills', 'guizang-page-skill', 'scripts', 'gz-fonts.mjs')
    if (gzFonts !== undefined && existsSync(gzFonts)) {
      pass('视频链路', '视频字体', 'Noto Serif SC / Noto Sans SC（OFL-1.1，按场内联子集）')
    } else {
      note('视频链路', '视频字体', '需要随包 guizang 运行时的 gz-fonts.mjs；缺了退回系统字体，换机器会掉字')
    }
    // 与 `mcs check` 共用同一套多级发现：preflight 绿了 check 就一定能找到 CLI，不能各查各的。
    const discovery = discoverHyperframes()
    if (discovery.cli !== undefined) {
      pass('视频链路', 'openmotion CLI', `${shortenPath(discovery.cli)}（${discovery.source}）`)
    } else {
      fail('视频链路', 'openmotion CLI', '未找到：装好 Studio，或设 HYPERFRAMES_CLI=<…/node_modules/hyperframes/bin/hyperframes.mjs>')
      for (const item of discovery.attempted.slice(0, 6)) {
        note('视频链路', '尝试过', `${item.source}：${item.candidate === '' ? '（未提供 appRoot）' : shortenPath(item.candidate)}`)
      }
    }
    const openmotionData = resolveOpenmotionData(discovery)
    if (openmotionData !== undefined) pass('视频链路', 'openmotion 数据目录', shortenPath(openmotionData))
    else fail('视频链路', 'openmotion 数据目录', '启动一次 Studio 会创建')
    note('视频链路', 'MCP 连接', '只能在对话里验证：调 openmotion_get_project() 成功即可')
  }

  // 素材链路
  if (needImages) {
    let egoCliReady = false
    let egoSkillReady = false
    const egoBin = firstWorking([['ego-browser', ['--version']]])
    const egoLocal = join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser')
    if (egoBin !== undefined) {
      pass('素材链路', 'ego-browser CLI', egoBin)
      egoCliReady = true
    } else if (existsSync(egoLocal)) {
      pass('素材链路', 'ego-browser CLI', shortenPath(egoLocal))
      egoCliReady = true
      // 找到了不等于 Agent 叫得到：技能里的命令是 `ego-browser …`，不在 PATH 上就还是找不到。
      note('素材链路', 'ego-browser 不在 PATH', 'PATH 里没有 ego-browser；调用前把 ~/.local/bin（Windows 为 %USERPROFILE%\\.local\\bin）加进 PATH，或用该目录里的 ego-browser 完整路径执行')
    } else {
      fail('素材链路', 'ego-browser CLI', '按 references/setup.md §5 安装；装过 ego lite 仍报缺时按同节「装了 ego lite 却报缺」修')
    }
    if (existsSync(join(homedir(), '.agents', 'skills', 'ego-browser', 'SKILL.md'))) {
      pass('素材链路', 'ego-browser skill')
      egoSkillReady = true
    } else {
      fail('素材链路', 'ego-browser skill', '装到 ~/.agents/skills/；升级 ego lite 后 junction 悬空时按 setup.md §5 修，不要手删了事')
    }
    if (!egoCliReady || !egoSkillReady) {
      note('素材链路', 'ego lite 修复', '打开 ego lite 完成一次 onboarding（重建 PATH 命令与 ~/.agents/skills/ego-browser），开新终端重跑本命令，再重启 DSH；详见 references/setup.md §5')
    }
    note('素材链路', 'stock_image_search', '图库工具随插件内置（不用另装 dsh-stock-images）；在图库设置里填 Key 后 Pexels/Pixabay/Unsplash 可用，Wikimedia/Openverse 免 Key')
  }

  const okCount = items.filter((item) => item.status === 'ok').length
  const missCount = items.filter((item) => item.status === 'missing').length

  if (values.json === true) {
    out(JSON.stringify({ ok: okCount, missing: missCount, ready: missCount === 0, items }, null, 2))
  } else {
    let currentSection = ''
    for (const item of items) {
      if (item.section !== currentSection) {
        currentSection = item.section
        out(`-- ${item.section} --`)
      }
      const icon = item.status === 'ok' ? '✅' : item.status === 'missing' ? '❌' : 'ℹ️'
      out(` ${icon} ${item.label.padEnd(26, ' ')} ${item.detail}`.trimEnd())
    }
    out('')
    out(`== 结果：${okCount} 项就绪，${missCount} 项缺失 ==`)
    if (missCount > 0) out('缺的依赖先装，装不上就停下来告诉用户缺什么、影响哪一步。')
    else out('可以开始。')
  }
  return missCount > 0 ? 1 : 0
}

// ---------------------------------------------------------------- page

function pageUsage() {
  out('用法：node scripts/mcs.mjs page <项目目录> [--out x.html] [--force] [--style magazine|swiss]')
  out('                                    [--theme <主题 id>] [--embed] [--brand "#76B900"]')
  out('                                    [--cap-fig "文件名:宽:高"]…')
  out('  --out      必须以 .html 结尾、落在项目目录内；已存在的文件默认拒绝，--force 才覆盖普通文件。')
  out('  --force    只允许覆盖项目内的普通文件；符号链接一律拒绝（防止写到 article.md 或项目外）。')
  out('  --cap-fig  文件名不能含 < > 或控制字符；从右往左取两段数字，Windows 绝对路径也能用。')
  out('  后处理会核对页脚是否真的清掉、竖图 CSS 是否真的插入，没生效就失败退出。')
}

/**
 * 解析 --cap-fig 的 `文件名:宽:高`：从右往左切两刀，这样 Windows 盘符开头的
 * 绝对路径（例如 `D:` + 路径）不会被 split(':') 切碎。返回对象或错误字符串。
 */
function parseCapFig(spec) {
  const heightColon = spec.lastIndexOf(':')
  const widthColon = heightColon <= 0 ? -1 : spec.lastIndexOf(':', heightColon - 1)
  if (widthColon < 0) return `--cap-fig 需要 "文件名:宽:高" 三段，宽高是像素数（收到：${spec}）`
  const name = spec.slice(0, widthColon).trim()
  const width = spec.slice(widthColon + 1, heightColon).trim()
  const height = spec.slice(heightColon + 1).trim()
  if (name === '') return `--cap-fig 的文件名不能为空（收到：${spec}）`
  if (UNSAFE_FIGURE_NAME.test(name)) {
    return `--cap-fig 的文件名不能包含 <、>、控制字符或换行（会被写进 HTML/CSS，收到：${JSON.stringify(name)}）`
  }
  if (!/^\d+$/u.test(width) || !/^\d+$/u.test(height)) {
    return `--cap-fig 的宽高必须是像素数（收到：${spec}）`
  }
  return { name, width, height }
}

function page(args) {
  const { values, positional } = parseFlags(args, {
    out: { type: 'string' },
    force: { type: 'boolean' },
    style: { type: 'string' },
    theme: { type: 'string' },
    embed: { type: 'boolean' },
    brand: { type: 'string' },
    'cap-fig': { type: 'list' },
  })
  const dir = positional[0]
  if (values.help === true) {
    pageUsage()
    return 0
  }
  if (dir === undefined) {
    pageUsage()
    return 2
  }
  const projectDir = resolveArg(dir)
  const article = join(projectDir, 'article.md')
  const annotations = join(projectDir, 'annotations.json')
  if (!existsSync(article)) {
    err('缺少 article.md')
    return 1
  }
  if (!existsSync(annotations)) {
    err('缺少 annotations.json（用锚点算行号生成）')
    return 1
  }

  const outFile = values.out ?? `${basename(projectDir)}.html`
  if (outFile.startsWith('-')) {
    err(`--out 文件名不能以 - 开头（会被当成命令行参数，收到：${outFile}）`)
    return 2
  }

  // 参数语法先校验：写错时不要先渲染出一份产物再失败。
  const style = values.style ?? 'magazine'
  if (values.style !== undefined && (!KEBAB_CASE.test(values.style) || (style !== 'magazine' && style !== 'swiss'))) {
    err(`--style 只支持 magazine|swiss（收到：${values.style}）`)
    return 2
  }
  // 配色不在这里兜底：render.mjs 没收到 --theme 时会用该风格在 themes.json 里的 default，
  // 那张表归「歸藏设计」插件维护。写死一个默认主题就会和上游漂移（瑞士风还会因此落到杂志风的主题上）。
  const theme = values.theme
  if (values.theme !== undefined && !KEBAB_CASE.test(values.theme)) {
    err(`--theme 必须是 kebab-case（小写字母/数字/连字符，收到：${values.theme}）`)
    return 2
  }
  if (values.brand !== undefined && !HEX_COLOR.test(values.brand)) {
    err(`--brand 要用 6 位 hex 颜色，例如 "#76B900"（收到：${values.brand}）`)
    return 2
  }
  const figureCaps = []
  for (const spec of values['cap-fig'] ?? []) {
    const parsed = parseCapFig(spec)
    if (typeof parsed === 'string') {
      err(parsed)
      return 2
    }
    figureCaps.push(parsed)
  }

  // 先校验输出路径再渲染：渲染器会直接写到 --out 指向的位置，
  // 允许它指向 article.md / annotations.json、符号链接或项目外，就等于允许毁掉输入。
  const outPath = isAbsolute(outFile) ? outFile : join(projectDir, outFile)
  const outEntry = lstatOrNull(outPath)
  // 先判“是不是输入文件”，报错才能说清是哪一条；否则只会得到一句“必须以 .html 结尾”。
  const projectReal = realpathForCompare(projectDir)
  const articleReal = realpathForCompare(article)
  const annotationsReal = realpathForCompare(annotations)
  const outReal = realpathForCompare(outPath)
  if (samePath(outReal, articleReal) || samePath(outReal, annotationsReal)) {
    err('--out 不能指向 article.md / annotations.json：渲染会先覆盖它，源稿就无法恢复')
    return 2
  }
  if (!/\.html$/iu.test(outPath)) {
    err(`--out 必须以 .html 结尾（收到：${outFile}）`)
    return 2
  }
  // 已存在的符号链接（包括悬空链接）一律拒绝：realpath 之后可能指到项目外或源稿上，--force 也不行。
  if (outEntry !== null && outEntry.isSymbolicLink()) {
    err(`--out 指向符号链接，拒绝写入：符号链接可能把内容写到项目外或源稿上（${shortenPath(outPath)}）`)
    return 2
  }
  if (!isInsideDir(projectReal, outReal)) {
    err(`--out 必须落在项目目录内（项目：${shortenPath(projectReal)}；收到：${shortenPath(outReal)}）`)
    return 2
  }
  if (outEntry !== null && values.force !== true) {
    err(`--out 目标已存在，拒绝覆盖：${shortenPath(outPath)}（确认覆盖项目内这个普通文件时加 --force）`)
    return 2
  }
  if (outEntry !== null && !outEntry.isFile()) {
    err(`--force 只允许覆盖项目内的普通文件（${shortenPath(outPath)} 不是普通文件）`)
    return 2
  }

  const guizangRoot = findGuizangRoot()
  if (guizangRoot === undefined) {
    err('找不到歸藏设计运行时（随包副本 vendor/guizang-design 缺失；重装 dsh-multichannel-story，或设 GZ_ROOT）')
    return 1
  }
  const render = join(guizangRoot, 'skills', 'guizang-page-skill', 'scripts', 'render.mjs')

  const renderArgs = [render, article, annotations, outFile, '--style', style]
  if (theme !== undefined) renderArgs.push('--theme', theme)
  if (values.embed === true) renderArgs.push('--embed')
  if (values.brand !== undefined) renderArgs.push('--brand', values.brand)
  const rendered = spawnSync(nodeBin, renderArgs, { cwd: projectDir, encoding: 'utf8', stdio: 'inherit', windowsHide: true })
  if (rendered.status !== 0) return rendered.status ?? 1

  // 输出文件可能与项目目录不同（--out 允许绝对路径）：这里用的必须是同一个解析结果。
  const post = postProcessPage(readFileSync(outPath, 'utf8'), figureCaps)
  if (post.leftoverFooter) {
    err('清理后页面里仍然有工具品牌页脚：渲染器的页脚结构可能变了，先看页面再交付')
    return 1
  }
  if (post.headMissing) {
    err('页面里没有 </head>，竖图收窄 CSS 无法插入：检查渲染器输出，别把没生效当成已生效')
    return 1
  }
  writeFileSync(outPath, post.html, 'utf8')
  out(`[post] 页脚清理 ${post.footerRemoved} 处；外链开新标签页 ${post.externalLinksDecorated} 条；人像收窄规则 ${post.figureRules} 条`)
  if (post.footerRemoved === 0) {
    out('  ! 这次没找到工具页脚（渲染器已改或页脚结构变了）：交付前自己确认页脚没有品牌字样')
  }

  const exportScript = join(guizangRoot, 'skills', 'guizang-page-skill', 'scripts', 'export.mjs')
  const exportBase = outFile.replace(/\.html$/iu, '')
  out(`✓ 页面：${shortenPath(outPath)}`)
  // 不打印可直接粘进 shell 的命令行：项目名/文件名里可能带 $(...)、反引号，粘贴执行就是命令注入。
  // 输出 argv 数组，调用方按数组 exec（第一个元素是 node 可执行文件）。
  const exportArgv = [nodeBin, exportScript, outFile, '--pdf', `${exportBase}.pdf`, '--png', `${exportBase}-长图.png`, '--width', '1240']
  out(`  导出 argv（按数组直接执行，不要拼 shell 字符串）：${JSON.stringify(exportArgv)}`)
  return 0
}

// ---------------------------------------------------------------- cards

const RATIO_PATTERNS = [
  [/21:9/gu, '21:9'],
  [/1:1/gu, '1:1'],
  [/3:4/gu, '3:4'],
  [/2100\s*[×xX]\s*900/gu, '2100x900'],
  [/1080\s*[×xX]\s*(?:1080|1440)/gu, '1080x1080/1440'],
]

/** 剥离标签后的可见文本，用于检查「画面上不要出现比例/尺寸」。 */
function visibleText(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gu, ' ')
    .replace(/<script[\s\S]*?<\/script>/gu, ' ')
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/<[^>]+>/gu, ' ')
}

/** output 目录下（含子目录）的 PNG 文件列表。 */
function listPngFiles(dir) {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir, { recursive: true })
      .map((entry) => String(entry))
      .filter((entry) => /\.png$/iu.test(entry))
  } catch {
    return []
  }
}

function cardsUsage() {
  out('用法：node scripts/mcs.mjs cards <任务目录> [--no-validate] [--allow-labels] [--seed editorial|swiss]')
  out('  --no-validate  渲染后不跑 validate-social-deck.mjs（默认必须跑到，校验器没跑起来算失败）')
  out('  --allow-labels 放行画面上的比例/尺寸标注（默认失败：用户要求成图上不写这些制作标注）')
  out('  --seed         没有 index.html 时从 seed 模板拷一份，退出码 3 表示「只拷了模板、还没渲染」')
}

/**
 * 渲染前递归检查 output：只允许真实目录与普通文件。
 * 已存在的 output/xhs-01.png 若是符号链接，渲染器 writeFileSync 会顺着链接覆盖外部文件；
 * 这里用 lstat 不跟随链接，任何符号链接 / FIFO / socket / 设备文件都拒绝。
 */
function inspectOutputTree(dir, taskReal) {
  const pending = [dir]
  while (pending.length > 0) {
    const current = pending.pop()
    let names
    try {
      names = readdirSync(current)
    } catch (error) {
      return { ok: false, detail: `无法读取目录 ${shortenPath(current)}（${error.code ?? error.message}）` }
    }
    for (const name of names) {
      const full = join(current, name)
      const entry = lstatOrNull(full)
      if (entry === null) continue
      if (entry.isSymbolicLink()) return { ok: false, detail: `符号链接 ${shortenPath(full)}` }
      if (entry.isDirectory()) {
        if (!isInsideDir(taskReal, realpathForCompare(full))) {
          return { ok: false, detail: `逃出任务目录的目录 ${shortenPath(full)}` }
        }
        pending.push(full)
        continue
      }
      if (!entry.isFile()) return { ok: false, detail: `非常规文件 ${shortenPath(full)}` }
    }
  }
  return { ok: true }
}

/** 真实 renderer 会在 taskDir 里写 `.render-*.html`：若已有同名符号链接，写入会穿到任务外。 */
function findUnsafeRenderTemp(taskDir) {
  let names
  try {
    names = readdirSync(taskDir)
  } catch (error) {
    return { ok: false, name: '', path: taskDir, detail: `无法读取任务目录（${error.code ?? error.message}）` }
  }
  for (const name of names) {
    if (!/^\.render-.*\.html$/iu.test(name)) continue
    const full = join(taskDir, name)
    const entry = lstatOrNull(full)
    if (entry === null) continue
    if (entry.isSymbolicLink()) return { ok: false, name, path: full, detail: '符号链接' }
    if (!entry.isFile()) return { ok: false, name, path: full, detail: '非常规文件' }
  }
  return { ok: true }
}

function cards(args) {
  const { values, positional } = parseFlags(args, {
    'no-validate': { type: 'boolean' },
    'allow-labels': { type: 'boolean' },
    seed: { type: 'string' },
  })
  const dir = positional[0]
  if (values.help === true) {
    cardsUsage()
    return 0
  }
  if (dir === undefined) {
    cardsUsage()
    return 2
  }
  const taskDir = resolveArg(dir)
  const seed = values.seed ?? 'editorial'
  if (seed !== 'editorial' && seed !== 'swiss') {
    err(`--seed 只支持 editorial|swiss（收到：${seed}）`)
    return 2
  }
  const guizangRoot = findGuizangRoot()
  if (guizangRoot === undefined) {
    err('找不到歸藏设计运行时（随包副本 vendor/guizang-design 缺失；重装 dsh-multichannel-story，或设 GZ_ROOT）')
    return 1
  }
  const cardRoot = join(guizangRoot, 'skills', 'guizang-social-card-skill')
  const indexFile = join(taskDir, 'index.html')
  if (!existsSync(taskDir)) {
    err(`任务目录不存在：${shortenPath(taskDir)}`)
    return 1
  }
  const taskReal = realpathForCompare(taskDir)
  // index.html 是渲染器读取/生成的入口：悬空或指向别处的符号链接都可能把内容写到任务外。
  const indexEntry = lstatOrNull(indexFile)
  if (indexEntry !== null && indexEntry.isSymbolicLink()) {
    err(`index.html 是符号链接，拒绝读写：${shortenPath(indexFile)}（请换成任务目录内的普通文件）`)
    return 2
  }
  if (!isInsideDir(taskReal, realpathForCompare(indexFile))) {
    err(`index.html 必须落在任务目录内（任务：${shortenPath(taskReal)}；收到：${shortenPath(indexFile)}）`)
    return 2
  }
  if (indexEntry !== null && !indexEntry.isFile()) {
    err(`index.html 不是普通文件：${shortenPath(indexFile)}`)
    return 2
  }

  if (indexEntry === null) {
    const template = join(cardRoot, 'assets', seed === 'swiss' ? 'template-swiss-card.html' : 'template-editorial-card.html')
    if (!existsSync(template)) {
      err(`找不到 seed 模板：${template}`)
      return 1
    }
    copyFileSync(template, indexFile)
    out('已从 seed 模板创建 index.html —— 先把 <!-- POSTERS_HERE --> 区域替换成真实卡片再渲染。')
    out('主题用 <html data-theme="ikb"> 之类，与网页实际用的主题保持一致（别固定写某一个）。')
    // 退出码 3：只拷贝了未渲染的模板，不能当成“卡片已生成”。
    out('未渲染：本次只拷贝了 seed 模板，补完卡片后重跑 `mcs cards` 才会渲染与校验。')
    return 3
  }

  const ratioText = visibleText(readFileSync(indexFile, 'utf8'))
  const hits = []
  for (const [pattern, label] of RATIO_PATTERNS) {
    for (const match of ratioText.matchAll(pattern)) {
      const start = Math.max(0, (match.index ?? 0) - 16)
      hits.push(`${label}: ${ratioText.slice(start, (match.index ?? 0) + match[0].length + 16).split(/\s+/u).join(' ')}`)
    }
  }
  if (hits.length > 0) {
    const uniq = [...new Set(hits)]
    if (values['allow-labels'] !== true) {
      err('可见文本里出现比例/尺寸标注（用户要求画面上不要出现）：')
      for (const hit of uniq) err(`    ${hit}`)
      err('')
      err('把制作标注从画面里删掉后重跑；确认是误报/必须保留时才加 --allow-labels。')
      return 1
    }
    out('⚠ 可见文本里有比例/尺寸标注，--allow-labels 已放行：')
    for (const hit of uniq) out(`    ${hit}`)
    out('')
  }

  const renderTemp = findUnsafeRenderTemp(taskDir)
  if (!renderTemp.ok) {
    err(`任务目录里的 ${renderTemp.name} 是${renderTemp.detail}，拒绝渲染：${shortenPath(renderTemp.path)}（渲染器会写这个临时文件，可能写到任务外）`)
    return 2
  }
  const outputDir = join(taskDir, 'output')
  // output 目录同样不能是符号链接（含悬空链接），否则渲染器会顺着链接写到任务外。
  const outputEntry = lstatOrNull(outputDir)
  if (outputEntry !== null && outputEntry.isSymbolicLink()) {
    err(`output 是符号链接，拒绝写入：${shortenPath(outputDir)}（请换成任务目录内的普通目录）`)
    return 2
  }
  if (outputEntry !== null && !outputEntry.isDirectory()) {
    err(`output 已存在但不是目录：${shortenPath(outputDir)}`)
    return 2
  }
  if (!isInsideDir(taskReal, realpathForCompare(outputDir))) {
    err(`output 必须落在任务目录内（任务：${shortenPath(taskReal)}；收到：${shortenPath(outputDir)}）`)
    return 2
  }
  mkdirSync(outputDir, { recursive: true })
  const createdEntry = lstatOrNull(outputDir)
  if (createdEntry === null || createdEntry.isSymbolicLink() || !createdEntry.isDirectory()) {
    err(`output 不是任务目录内的普通目录：${shortenPath(outputDir)}`)
    return 2
  }
  let outputReal
  try {
    outputReal = realpathSync(outputDir)
  } catch {
    outputReal = resolve(outputDir)
  }
  if (!isInsideDir(taskReal, outputReal)) {
    err(`output 的真实路径必须落在任务目录内（任务：${shortenPath(taskReal)}；收到：${shortenPath(outputReal)}）`)
    return 2
  }
  const outputScan = inspectOutputTree(outputDir, taskReal)
  if (!outputScan.ok) {
    err(`output 内存在${outputScan.detail}，拒绝渲染：渲染器会覆盖已有文件，可能把产物写到任务目录外`)
    return 2
  }
  const rendered = spawnSync(nodeBin, [join(cardRoot, 'scripts', 'render.mjs'), '.', '--out', 'output'], {
    cwd: taskDir,
    encoding: 'utf8',
    stdio: 'inherit',
    windowsHide: true,
  })
  if (rendered.status !== 0) return rendered.status ?? 1

  // 渲染后再查一次：产物只能是任务目录内的普通文件/真实目录。
  const outputAfter = inspectOutputTree(outputDir, taskReal)
  if (!outputAfter.ok) {
    err(`渲染后 output 内出现${outputAfter.detail}，拒绝交付：可能写到任务目录外`)
    return 2
  }

  // 渲染命令 exit 0 不代表真有产物：output 里一张 PNG 都没有时不能报成功。
  const pngs = listPngFiles(outputDir)
  if (pngs.length === 0) {
    err(`渲染命令成功退出，但 ${shortenPath(outputDir)} 里没有 PNG：检查卡片 skill 的 render.mjs 输出参数`)
    return 1
  }

  if (values['no-validate'] !== true) {
    out('')
    const validator = join(cardRoot, 'validate-social-deck.mjs')
    if (!existsSync(validator)) {
      err(`校验器没跑起来：找不到 ${shortenPath(validator)}（重装 dsh-multichannel-story）`)
      return 1
    }
    const validated = spawnSync(nodeBin, [validator, '.'], {
      cwd: taskDir,
      encoding: 'utf8',
      stdio: 'inherit',
      windowsHide: true,
    })
    // status === null 表示进程根本没起来（或被杀），和「校验器跑了但报 FAIL」是两回事。
    if (validated.error !== undefined || validated.status === null) {
      err('校验器没跑起来：validate-social-deck.mjs spawn 失败')
      if (validated.error !== undefined) err(validated.error.message)
      return 1
    }
    if (validated.status !== 0) {
      out('校验有 FAIL：按提示修 HTML 后重跑。advisory 警告可在交付说明里解释。')
      return 1
    }
  }

  out(`✓ 卡片输出：${shortenPath(outputDir)}（${pngs.length} 张 PNG）`)
  return 0
}

// ---------------------------------------------------------------- brand

function brandUsage() {
  out('用法：node scripts/mcs.mjs brand "#RRGGBB" [--family magazine|swiss] [--apply 文件.html] [--tokens]')
  out('  --family  magazine（默认，会压彩度）| swiss（保留鲜度）')
  out('  --apply   把品牌主题注入 HTML：写 <style id="brand-theme"> 并把 <html data-theme> 切成 brand')
  out('  --tokens  只输出 {"paper","ink","accent"}，供视频骨架的 theme 使用')
  out('  颜色必须是 6 位 hex（例如 "#76B900"）；不带颜色参数是用法错误，退出码 2。')
}

function brand(args) {
  const { values, positional } = parseFlags(args, {
    family: { type: 'string' },
    apply: { type: 'string' },
    tokens: { type: 'boolean' },
  })
  const hex = positional[0]
  if (values.help === true) {
    brandUsage()
    return 0
  }
  // 不带颜色参数是用法错误，不能退 0 让脚本调用方误判成功。
  if (hex === undefined) {
    brandUsage()
    err('缺少品牌色参数：例如 node scripts/mcs.mjs brand "#76B900"')
    return 2
  }
  if (values.tokens === true && values.apply !== undefined) {
    err('--tokens 只输出颜色 token，不能和 --apply 一起用：先注入主题，或先取 token，二选一')
    return 2
  }
  if (!HEX_COLOR.test(hex)) {
    err(`品牌色要用 6 位 hex，例如 "#76B900"（收到：${hex}）`)
    return 2
  }
  const family = values.family ?? 'magazine'
  if (family !== 'magazine' && family !== 'swiss') {
    err('--family 只支持 magazine|swiss')
    return 2
  }
  const guizangRoot = findGuizangRoot()
  if (guizangRoot === undefined) {
    err('找不到歸藏设计运行时（随包副本 vendor/guizang-design 缺失；重装 dsh-multichannel-story，或设 GZ_ROOT）')
    return 1
  }
  const themeScript = join(guizangRoot, 'skills', 'guizang-page-skill', 'scripts', 'gz-theme.mjs')
  const generated = run(nodeBin, [themeScript, 'brand', hex, '--family', family])
  if (generated.code !== 0) {
    err('品牌色生成失败（插件拒绝了这个颜色）：')
    for (const line of generated.stdout.trimEnd().split('\n').slice(-3)) err(line)
    for (const line of generated.stderr.trimEnd().split('\n').slice(-3)) err(line)
    return 1
  }
  const lines = generated.stdout.trimEnd().split('\n')
  const comment = lines[0] ?? ''
  const block = lines[lines.length - 1] ?? ''

  if (values.tokens === true) {
    const token = (name) => {
      const match = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`, 'u').exec(block)
      return match === null ? null : match[1]
    }
    const tokens = { paper: token('paper'), ink: token('ink'), accent: token('accent') }
    const missing = Object.entries(tokens).filter(([, value]) => value === null).map(([name]) => name)
    // token 解析不出来时不能输出 "paper":null 还退 0：视频骨架拿到 null 会静默丢主题。
    if (missing.length > 0) {
      err(`品牌 token 解析失败：${missing.join(', ')} 为 null（gz-theme.mjs 的输出格式可能变了）`)
      return 1
    }
    out(JSON.stringify(tokens))
    return 0
  }

  out(comment)
  out(block)

  if (values.apply !== undefined) {
    const target = resolveArg(values.apply)
    if (!existsSync(target)) {
      err(`找不到要注入的文件：${values.apply}`)
      return 1
    }
    let html = readFileSync(target, 'utf8')
    if (!html.includes('<html') || !html.includes('</head>')) {
      err(`${basename(target)} 不是完整 HTML（缺 <html> 或 </head>），换个文件或先用 seed 模板`)
      return 1
    }
    const style = `<style id="brand-theme">${block}</style>\n`
    html = html.replace(/<style id="brand-theme">[\s\S]*?<\/style>\n?/u, '') // 幂等：重复注入只留一份
    html = html.replace('</head>', `${style}</head>`)
    let replaced = 0
    html = html.replace(/<html[^>]*>/u, (tag) => {
      replaced += 1
      return tag.includes('data-theme=')
        ? tag.replace(/data-theme="[^"]*"/u, 'data-theme="brand"')
        : `${tag.slice(0, -1)} data-theme="brand">`
    })
    if (replaced !== 1) {
      err('没找到 <html> 标签')
      return 1
    }
    writeFileSync(target, html, 'utf8')
    out(`[brand] 已注入 ${basename(target)}：data-theme="brand"，<style id="brand-theme">`)
  }
  return 0
}

// ---------------------------------------------------------------- verify

function ffprobeJson(file, args) {
  const result = run('ffprobe', ['-v', 'error', ...args, '-of', 'json', file])
  if (result.code !== 0) {
    err(result.stderr.trim() || 'ffprobe 执行失败')
    return undefined
  }
  try {
    return JSON.parse(result.stdout)
  } catch {
    return undefined
  }
}

/** 从 ffmpeg 日志末尾取 loudnorm 的 JSON 对象（print_format=json）。 */
function lastJsonObject(text) {
  const start = text.lastIndexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

/** 两遍法的第一遍：只测量，读 input_i（整体响度 LUFS）与 input_tp（真峰 dBTP）。 */
function measureLoudness(file) {
  const result = run('ffmpeg', [
    '-hide_banner', '-nostats', '-i', file, '-map', '0:a:0',
    '-af', 'loudnorm=I=-16:TP=-1:LRA=11:print_format=json', '-f', 'null', '-',
  ])
  const text = `${result.stdout}\n${result.stderr}`
  const parsed = lastJsonObject(text)
  if (parsed === undefined) {
    const tail = text.trim().split('\n').slice(-2).join(' ').slice(0, 200)
    return { ok: false, reason: `loudnorm 没有输出可解析的 JSON${tail === '' ? '' : `（${tail}）`}` }
  }
  const inputI = Number(parsed.input_i)
  const inputTp = Number(parsed.input_tp)
  if (!Number.isFinite(inputI) || !Number.isFinite(inputTp)) {
    return { ok: false, reason: 'loudnorm JSON 里缺少 input_i / input_tp' }
  }
  return { ok: true, inputI, inputTp }
}

/** 检测每句起点附近的 silence_end（句间停顿的结束点）。 */
function detectSilenceEnds(file) {
  const result = run('ffmpeg', [
    '-hide_banner', '-nostats', '-i', file, '-map', '0:a:0',
    '-af', 'silencedetect=noise=-38dB:d=0.2', '-f', 'null', '-',
  ])
  const text = `${result.stdout}\n${result.stderr}`
  if (result.code !== 0) {
    const tail = text.trim().split('\n').slice(-2).join(' ').slice(0, 200)
    return { ok: false, reason: `silencedetect 执行失败${tail === '' ? '' : `（${tail}）`}` }
  }
  const ends = [...text.matchAll(/silence_end:\s*([0-9.]+)/gu)].map((match) => Number(match[1]))
  return { ok: true, ends }
}

/** 读 --expect-cues：scenes.json（scenes[].start）或 tts sidecar（segments[].start）。 */
function readExpectedCues(file) {
  if (!existsSync(file)) return { error: `找不到 --expect-cues 文件：${shortenPath(file)}` }
  let data
  try {
    data = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { error: `--expect-cues 文件不是合法 JSON：${shortenPath(file)}` }
  }
  const list = Array.isArray(data?.scenes)
    ? data.scenes
    : Array.isArray(data?.segments)
      ? data.segments
      : Array.isArray(data)
        ? data
        : undefined
  if (list === undefined) {
    return { error: '--expect-cues 需要 scenes[]（网页场次）或 segments[]（tts sidecar）' }
  }
  const starts = list.map((item) => Number(item?.start)).filter((value) => Number.isFinite(value))
  if (starts.length === 0) return { error: '--expect-cues 文件里没有可用的 start 时间（scenes[].start / segments[].start）' }
  return { starts }
}

function verifyUsage() {
  out('用法：node scripts/mcs.mjs verify <file.mp4> [--expect-w 1080] [--expect-h 1920] [--expect-fps 30]')
  out('                                          [--expect-dur 40.5] [--expect-audio required|silent|optional]')
  out('                                          [--expect-lufs -16] [--expect-cues scenes.json]')
  out('  --expect-lufs  响度目标（默认 -16 LUFS，容差 ±1.0）；真峰必须 ≤ -1.0 dBTP')
  out('  --expect-cues  按 scenes[].start 或 segments[].start 校验语句落点（容差 0.4s）；')
  out('                 不给就明确打印「未校验语句落点」，不会假装通过。')
  out('  响度用 loudnorm 两遍法读 input_i / input_tp；解析失败算「分析失败」，和削波分开报。')
}

function verify(args) {
  const { values, positional } = parseFlags(args, {
    'expect-w': { type: 'string' },
    'expect-h': { type: 'string' },
    'expect-fps': { type: 'string' },
    'expect-dur': { type: 'string' },
    'expect-audio': { type: 'string' },
    'expect-lufs': { type: 'string' },
    'expect-cues': { type: 'string' },
  })
  const file = positional[0]
  if (values.help === true) {
    verifyUsage()
    return 0
  }
  if (file === undefined) {
    verifyUsage()
    return 2
  }

  // 先校验参数语法，避免跑到一半才发现参数错。
  const expectedNumbers = {
    'expect-w': { pattern: /^\d+$/u, hint: '--expect-w 必须是整数像素值' },
    'expect-h': { pattern: /^\d+$/u, hint: '--expect-h 必须是整数像素值' },
    'expect-fps': { pattern: /^\d+(?:\.\d+)?$/u, hint: '--expect-fps 必须是数字（例如 29.97）' },
    'expect-dur': { pattern: /^\d+(?:\.\d+)?$/u, hint: '--expect-dur 必须是秒数（例如 40.5）' },
    'expect-lufs': { pattern: /^-?\d+(?:\.\d+)?$/u, hint: '--expect-lufs 必须是数字（例如 -16）' },
  }
  for (const [name, rule] of Object.entries(expectedNumbers)) {
    const raw = values[name]
    if (raw !== undefined && !rule.pattern.test(raw)) {
      err(`${rule.hint}（收到：${raw}）`)
      return 2
    }
  }
  const expectedAudio = values['expect-audio'] ?? 'required'
  if (!['required', 'silent', 'optional'].includes(expectedAudio)) {
    err(`--expect-audio 只支持 required|silent|optional（收到：${expectedAudio}）`)
    return 2
  }

  const target = resolveArg(file)
  if (!existsSync(target)) {
    err(`找不到文件：${file}`)
    return 1
  }
  // 只查 ffprobe 不够：响度与语句落点都靠 ffmpeg，缺了要在这里说清楚，不能跑到一半才报错。
  if (!works('ffprobe', ['-version'])) {
    err('缺 ffprobe：无法读取分辨率/帧率/时长；先安装 ffmpeg（通常同时带 ffprobe）')
    return 1
  }
  if (!works('ffmpeg', ['-version'])) {
    err('缺 ffmpeg：响度与语句落点分析需要 ffmpeg；先安装 ffmpeg 再重跑 verify')
    return 1
  }

  const expectedWidth = values['expect-w'] ?? '1080'
  const expectedHeight = values['expect-h'] ?? '1920'
  const expectedFps = Number(values['expect-fps'] ?? '30')
  const expectedDuration = values['expect-dur'] === undefined ? undefined : Number(values['expect-dur'])
  const expectedLufs = values['expect-lufs'] === undefined ? -16 : Number(values['expect-lufs'])
  const expectCues = values['expect-cues'] === undefined ? undefined : resolveArg(values['expect-cues'])
  let fails = 0
  const check = (label, expected, actual) => {
    if (String(expected) === String(actual)) out(`  ✅ ${label.padEnd(14, ' ')} ${actual}`)
    else {
      out(`  ❌ ${label.padEnd(14, ' ')} ${actual}（期望 ${expected}）`)
      fails += 1
    }
  }
  const ok = (label, detail) => out(`  ✅ ${label.padEnd(14, ' ')} ${detail}`)
  const bad = (label, detail) => {
    out(`  ❌ ${label.padEnd(14, ' ')} ${detail}`)
    fails += 1
  }

  out(`== 成片核查：${basename(target)} ==`)
  const streams = ffprobeJson(target, ['-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate'])
  const video = streams?.streams?.[0]
  if (video === undefined) {
    bad('视频流', '找不到视频流')
  } else {
    check('宽', expectedWidth, video.width)
    check('高', expectedHeight, video.height)
    // 29.97 这类帧率不能四舍五入成整数比较：用浮点比较，容差 0.1。
    const [num, den] = String(video.r_frame_rate ?? '0/1').split('/')
    const actualFps = Number(den) > 0 ? Number(num) / Number(den) : Number(num)
    if (Number.isFinite(actualFps) && Math.abs(actualFps - expectedFps) <= 0.1) {
      ok('帧率', `${actualFps.toFixed(2)} fps`)
    } else {
      bad('帧率', `${Number.isFinite(actualFps) ? `${actualFps.toFixed(2)} fps` : String(video.r_frame_rate)}（期望 ${expectedFps}，容差 0.1）`)
    }
  }

  const format = ffprobeJson(target, ['-show_entries', 'format=duration'])
  const duration = Number(format?.format?.duration ?? '')
  if (expectedDuration === undefined) {
    ok('时长', Number.isFinite(duration) ? `${duration}s` : '未知')
  } else if (Number.isFinite(duration) && Math.abs(duration - expectedDuration) <= 0.15) {
    ok('时长', `${Math.round(duration * 100) / 100}s`)
  } else {
    bad('时长', `${Number.isFinite(duration) ? Math.round(duration * 100) / 100 : '?'}s（期望 ${expectedDuration}s）`)
  }

  const audioStreams = ffprobeJson(target, ['-select_streams', 'a', '-show_entries', 'stream=codec_name,channels,sample_rate'])
  const audio = audioStreams?.streams?.[0]
  const audioInfo = audio === undefined
    ? ''
    : `${audio.codec_name} ${audio.channels}ch ${audio.sample_rate}Hz`
  if (audio !== undefined) {
    if (expectedAudio === 'silent') bad('音轨', '存在音轨（期望静音）')
    else ok('音轨', audioInfo)
  } else if (expectedAudio === 'silent') ok('音轨', '无音轨（符合静音要求）')
  else if (expectedAudio === 'optional') ok('音轨', '无音轨（可接受）')
  else bad('音轨', '没有音轨（需要配音）')

  if (audio !== undefined) {
    out('-- 响度（loudnorm 两遍法） --')
    const loudness = measureLoudness(target)
    if (!loudness.ok) {
      // 解析失败是「分析失败」，不是削波，两者不能混成一句话。
      bad('响度', `分析失败：${loudness.reason}`)
    } else {
      if (Math.abs(loudness.inputI - expectedLufs) <= 1.0) {
        ok('响度', `${loudness.inputI.toFixed(2)} LUFS（期望 ${Number(expectedLufs).toFixed(2)} ± 1.0）`)
      } else {
        bad('响度', `${loudness.inputI.toFixed(2)} LUFS（期望 ${Number(expectedLufs).toFixed(2)} ± 1.0）`)
      }
      if (loudness.inputTp <= -1.0) {
        ok('真峰', `${loudness.inputTp.toFixed(2)} dBTP ≤ -1.0`)
      } else {
        bad('真峰', `${loudness.inputTp.toFixed(2)} dBTP > -1.0，可能削波`)
      }
    }

    out('-- 语句落点 --')
    if (expectCues === undefined) {
      // 没有期望值就没法判定：明确写出来，不能用「全部通过」暗示已经检查过。
      out('  ⚠️  未校验语句落点：没有提供 --expect-cues（scenes.json 或 tts sidecar）。')
    } else {
      const expected = readExpectedCues(expectCues)
      if (expected.error !== undefined) {
        bad('语句落点', expected.error)
      } else {
        const detected = detectSilenceEnds(target)
        if (!detected.ok) {
          bad('语句落点', `分析失败：${detected.reason}`)
        } else {
          const tolerance = 0.4
          const unmatched = expected.starts.filter((start) => !detected.ends.some((end) => Math.abs(end - start) <= tolerance))
          if (unmatched.length === 0) {
            ok('语句落点', `${expected.starts.length} 个起点全部对齐（容差 ${tolerance}s）`)
          } else {
            const shown = unmatched.slice(0, 8).map((value) => `${value.toFixed(2)}s`).join(', ')
            bad('语句落点', `${unmatched.length}/${expected.starts.length} 个起点附近没有对应的 silence_end（容差 ${tolerance}s）：${shown}`)
          }
        }
      }
    }
  } else if (expectCues !== undefined) {
    bad('语句落点', '没有音轨，无法检测语句落点（但提供了 --expect-cues）')
  }

  out('')
  const cuesChecked = audio !== undefined && expectCues !== undefined
  if (fails === 0) {
    if (audio !== undefined && !cuesChecked) out('== ✅ 已检查项通过（语句落点未校验）==')
    else out('== ✅ 全部通过 ==')
    return 0
  }
  out(`== ❌ ${fails} 项不通过 ==`)
  return 1
}

// ---------------------------------------------------------------- check（HyperFrames 工程校验）

/** 把 hyperframes check 的 JSON 汇总成几行，避免把整份 findings 倒给模型。 */
function summariseCheck(report) {
  const lines = []
  const findings = []
  for (const [section, value] of Object.entries(report)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    if (typeof value.errorCount !== 'number' && typeof value.warningCount !== 'number') continue
    const state = value.ok === true ? 'ok' : 'FAIL'
    lines.push(`  ${section.padEnd(10, ' ')} ${state}  errors=${value.errorCount ?? 0}  warnings=${value.warningCount ?? 0}  info=${value.infoCount ?? 0}`)
    if (Array.isArray(value.findings)) findings.push(...value.findings)
  }
  const interesting = findings
    .filter((item) => item !== null && typeof item === 'object')
    .sort((left, right) => (left.severity === 'error' ? 0 : 1) - (right.severity === 'error' ? 0 : 1))
  for (const item of interesting.slice(0, 12)) {
    const where = typeof item.selector === 'string' && item.selector !== '' ? ` ${item.selector}` : ''
    lines.push(`  - [${item.severity ?? 'issue'}] ${item.code ?? ''}${where}: ${item.message ?? ''}`)
  }
  if (interesting.length > 12) lines.push(`  … 另有 ${interesting.length - 12} 条，用 --json 看全部`)
  return lines
}

function checkUsage() {
  out('用法：node scripts/mcs.mjs check <OpenMotion 工程目录> [--json] [--strict-fonts]')
  out('  hyperframes CLI 按多级顺序发现：HYPERFRAMES_CLI → install.json →')
  out('  $DSH_HOME/profiles/*/openmotion-onboarding.json → 已知安装目录直接探测。')
  out('  找不到时列出尝试过的位置；跑通时会打印用的是哪一条。')
  out('  CLI 输出无法解析时按失败退出（不会把“没校验到”当成通过）。')
  out('  字体子集（stale / 未内联 / 标记块损坏）默认只警告；加 --strict-fonts 时计入退出码。')
}

async function check(args) {
  const { values, positional } = parseFlags(args, {
    json: { type: 'boolean' },
    'strict-fonts': { type: 'boolean' },
  })
  const dir = positional[0]
  if (values.help === true) {
    checkUsage()
    return 0
  }
  if (dir === undefined) {
    checkUsage()
    return 2
  }
  const projectDir = resolveArg(dir)
  if (!existsSync(projectDir)) {
    err(`找不到工程目录：${dir}`)
    return 1
  }
  // 字体先查：它不影响 hyperframes 的结论，但过期子集会在成片里直接掉字。
  const videoFontsStatus = await readVideoFontStatus(projectDir).catch(() => undefined)
  const fontIssues = (videoFontsStatus?.report.items ?? []).filter((item) => item.state !== 'fresh')
  const discovery = discoverHyperframes()
  const cli = discovery.cli
  if (cli === undefined) {
    // CLI 都没找到时也要把字体问题说出来（这一支会在打标题前返回）。
    if (values.json !== true) {
      for (const item of fontIssues) {
        out(`  ! 字体 compositions/${item.file}：${videoFontsStatus.stateText[item.state] ?? item.state}`
          + '（跑 node "<base>/scripts/mcs.mjs" video-fonts <工程目录>）')
      }
    }
    err('找不到 hyperframes CLI（OpenMotion 没装，或安装信息里没有可用的 applicationRoot）。')
    if (discovery.envMissing !== undefined) {
      err(`HYPERFRAMES_CLI 指向的 CLI 不存在：${shortenPath(discovery.envMissing)}`)
    }
    err('已尝试的 CLI 路径：')
    for (const item of discovery.attempted.slice(0, 12)) {
      err(`  - ${item.source}：${item.candidate === '' ? '（未提供路径）' : shortenPath(item.candidate)}`)
    }
    err('装好 Studio 后重跑；也可以设 HYPERFRAMES_CLI=<…/node_modules/hyperframes/bin/hyperframes.mjs>。')
    return 1
  }
  if (values.json !== true) {
    out(`== hyperframes check：${shortenPath(projectDir)} ==`)
    out(`  CLI：${shortenPath(cli)}（来源：${discovery.source}）`)
    for (const item of fontIssues) {
      out(`  ! 字体 compositions/${item.file}：${videoFontsStatus.stateText[item.state] ?? item.state}`
        + '（跑 node "<base>/scripts/mcs.mjs" video-fonts <工程目录>）')
    }
  }
  const result = run(nodeBin, [cli, 'check', projectDir, '--json'])
  const stdout = result.stdout.trim()
  const start = stdout.indexOf('{')
  const end = stdout.lastIndexOf('}')
  let report
  if (start !== -1 && end > start) {
    try {
      report = JSON.parse(stdout.slice(start, end + 1))
    } catch {
      report = undefined
    }
  }
  if (report === undefined) {
    err('hyperframes check 没有返回可解析的 JSON —— 不能当作通过：')
    err((stdout !== '' ? stdout : result.stderr).slice(-4000))
    return 1
  }
  const reportPassed = result.code === 0 && report.ok === true
  // 默认只警告（旧工程不该因为没重生成就卡住流程）；验收时加 --strict-fonts 让字体问题真的失败。
  const fontsPassed = values['strict-fonts'] !== true || fontIssues.length === 0
  const passed = reportPassed && fontsPassed
  if (values.json === true) {
    out(JSON.stringify({
      cli,
      cliSource: discovery.source,
      install: discovery.install,
      onboarding: discovery.onboarding,
      videoFonts: videoFontsStatus?.report.items ?? [],
      fontsPassed,
      report,
    }, null, 2))
  } else {
    out(`  通过：${passed === true ? '是' : '否'}${report.browserSkipped === true ? '（只做了静态检查，浏览器被跳过）' : ''}`
      + (values['strict-fonts'] === true ? `（--strict-fonts：字体 ${fontIssues.length === 0 ? '通过' : `有 ${fontIssues.length} 个待处理`}）` : ''))
    // 不能“先打印通过、再 exit 1”：report 说 ok 但 CLI 退出码非 0 时，按失败展示并解释原因。
    if (report.ok === true && result.code !== 0) {
      out(`  ! report.ok 为 true 但 CLI 退出码是 ${result.code}：按失败处理`)
    }
    for (const line of summariseCheck(report)) out(line)
  }
  return passed ? 0 : 1
}

// ---------------------------------------------------------------- 视频字体

/** 同目录的 video-fonts.mjs 用文件 URL 导入：Windows 上也不能拼成盘符路径直接 import。 */
function videoFontsModuleUrl() {
  return pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'video-fonts.mjs')).href
}

/** 只读检查（不联网、不写文件），给 `check` 顺带提示过期子集。 */
async function readVideoFontStatus(projectDir) {
  const module = await import(videoFontsModuleUrl())
  // 状态文案跟状态机放在一起（video-fonts.mjs），两个入口不各维护一份，避免说法漂移。
  return { report: module.inspectProjectFonts(projectDir), stateText: module.FONT_STATE_TEXT }
}

function videoFontsUsage() {
  out('用法：node scripts/mcs.mjs video-fonts <OpenMotion 工程目录> [--check] [--json]')
  out('  把 Noto Serif SC / Noto Sans SC（OFL-1.1）按每场实际用字子集化，内联进')
  out('  compositions/sN.html —— 只用可免费商用的字体，换机器渲染也不掉字。')
  out('  字体文件复用随包运行时的字体缓存（~/.cache/guizang-design/fonts），')
  out('  首次需要联网；内联过的工程重跑是幂等的。')
  out('  --check  只检查不写入；有合成没内联、或文案改过导致子集过期时退 1')
  out('  --json   输出逐文件状态（fresh / stale / local-only / none）')
}

async function videoFonts(args) {
  const { values, positional } = parseFlags(args, { check: { type: 'boolean' }, json: { type: 'boolean' } })
  const dir = positional[0]
  if (values.help === true) {
    videoFontsUsage()
    return 0
  }
  if (dir === undefined) {
    videoFontsUsage()
    return 2
  }
  const projectDir = resolveArg(dir)
  if (!existsSync(projectDir)) {
    err(`找不到工程目录：${dir}`)
    return 1
  }

  const module = await import(videoFontsModuleUrl())
  let embedCss
  if (values.check !== true) {
    // --check 只读工程文件，不需要字体来源；真要内联时才去找随包运行时。
    const found = module.resolveGuizangRoot()
    if (found === undefined) {
      err('找不到歸藏设计运行时：视频字体要用它的字体清单与子集化实现（不在这里另维护一份）。')
      err('重装 dsh-multichannel-story（随包带 vendor/guizang-design），或设 GZ_ROOT=<运行时目录>。')
      return 1
    }
    const gz = await import(pathToFileURL(found.gzFontsPath).href)
    embedCss = gz.embedCss
    if (typeof embedCss !== 'function') {
      err(`gz-fonts.mjs 没有 embedCss：${shortenPath(found.gzFontsPath)}（运行时版本不匹配，重装 dsh-multichannel-story）`)
      return 1
    }
  }

  if (values.json !== true) out(`== 视频字体：${shortenPath(projectDir)} ==`)
  let result
  try {
    result = await module.inlineProjectFonts(projectDir, {
      embedCss,
      dryRun: values.check === true,
      // --json 时把下载/进度写到 stderr：stdout 只留一份可解析的 JSON。
      log: (message) => (values.json === true ? err : out)(`  ${message}`),
    })
  } catch (error) {
    // 字体取不到（离线且没缓存）不该让工程变坏：local() 兜底还能渲染，只是换机器会掉字。
    err(`字体内联失败：${error instanceof Error ? error.message : String(error)}`)
    err('本次仍可用系统字体渲染，但换机器会掉字；联网后重跑本命令。')
    return 1
  }
  if (result.ok === false) {
    err(result.error)
    return 1
  }
  if (result.items.length === 0) {
    err('compositions/ 下没有 html：先跑 scaffold-video.py 生成骨架。')
    return 1
  }
  // 旧骨架（SongtiSc/HeitiSc 时代）没有标记块：这里没有可内联的位置，不能报“成功”。
  if (result.items.every((item) => item.state === 'none')) {
    err('没有找到 mcs:fonts 标记块：这是旧骨架或手写合成，没有可内联的位置。')
    err('重跑 scaffold-video.py --force 生成新骨架，或按 references/video.md 的「字体」一节补标记块。')
    return 1
  }

  // 两种模式“成功”的含义不同：--check 要求全部 fresh；内联模式容忍没有标记块的旧文件。
  const problems = result.items.filter((item) => item.state !== 'fresh')
  const failed = result.items.filter((item) => item.state !== 'fresh' && item.state !== 'none')
  const okNow = values.check === true ? problems.length === 0 : failed.length === 0

  if (values.json === true) {
    out(JSON.stringify({ ok: okNow, items: result.items }, null, 2))
  } else {
    for (const item of result.items) {
      const detail = item.state === 'fresh'
        ? `${item.chars ?? 0} 字${item.bytes === undefined ? '' : ` / ${Math.round(item.bytes / 1024)}KB`}`
        : module.FONT_STATE_TEXT[item.state] ?? item.state
      out(`  ${item.state === 'fresh' ? '✓' : '!'} compositions/${item.file}  ${detail}`
        + (item.message === undefined ? '' : `（${item.message}）`))
    }
  }
  if (values.check === true) {
    if (problems.length > 0) {
      if (values.json !== true) out('  去掉 --check 重跑本命令，把子集更新到当前文案')
      return 1
    }
    return 0
  }
  if (failed.length > 0) {
    if (values.json !== true) {
      err(`! ${failed.length} 个合成没能内联到最新文案：`
        + failed.map((item) => item.file).join('、'))
    }
    return 1
  }
  if (values.json !== true) {
    const inlined = result.items.filter((item) => item.state === 'fresh')
    const total = inlined.reduce((sum, item) => sum + (item.bytes ?? 0), 0)
    const skipped = result.items.length - inlined.length
    out(`✓ ${inlined.length} 个合成已内联 OFL 字体子集（合计 ${Math.round(total / 1024)}KB）`
      + (skipped > 0 ? `；另有 ${skipped} 个没有标记块，未处理` : ''))
  }
  return 0
}

// ---------------------------------------------------------------- 入口

const COMMANDS = {
  preflight,
  page,
  cards,
  brand,
  verify,
  check,
  'video-fonts': videoFonts,
}

function usage() {
  out('multichannel-story 跨平台命令行')
  out('')
  out('  node scripts/mcs.mjs preflight [--page|--cards|--video|--images|--all] [--json]')
  out('  node scripts/mcs.mjs page <项目目录> [--out x.html] [--force] [--style magazine|swiss]')
  out('                    [--theme <主题 id>] [--embed] [--brand "#76B900"] [--cap-fig "文件名:宽:高"]')
  out('  node scripts/mcs.mjs cards <任务目录> [--no-validate] [--allow-labels] [--seed editorial|swiss]')
  out('  node scripts/mcs.mjs brand "#76B900" [--family magazine|swiss] [--apply 文件.html] [--tokens]')
  out('  node scripts/mcs.mjs verify <file.mp4> [--expect-w 1080] [--expect-h 1920] [--expect-fps 30]')
  out('                    [--expect-dur 40.5] [--expect-audio required|silent|optional]')
  out('                    [--expect-lufs -16] [--expect-cues scenes.json]')
  out('  node scripts/mcs.mjs check <OpenMotion 工程目录> [--json] [--strict-fonts]')
  out('  node scripts/mcs.mjs video-fonts <OpenMotion 工程目录> [--check] [--json]')
  out('')
  out('每个子命令都支持 --help；`--` 之后的参数一律当位置参数（但不能以 - 开头）。')
}

if (command === undefined || command === '-h' || command === '--help' || command === 'help') {
  usage()
  process.exitCode = command === undefined ? 2 : 0
} else if (!Object.hasOwn(COMMANDS, command)) {
  // 用 hasOwn 判断：`constructor` / `toString` 这类原型链上的成员不是子命令。
  err(`未知子命令：${command}`)
  usage()
  process.exitCode = 2
} else {
  try {
    // 用 exitCode 而不是 process.exit()：Windows 下 stdout 是管道时，
    // 立即退出可能丢掉还没 flush 的尾部输出。
    const code = await COMMANDS[command](rest)
    process.exitCode = typeof code === 'number' ? code : 0
  } catch (error) {
    err(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
