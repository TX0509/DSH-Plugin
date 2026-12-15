/**
 * 跨平台（macOS / Windows）静态审计：把「会让 Windows 直接坏掉」的几件事集中成一份实现，
 * 由 scripts/check-package.cjs 与 test/platform.test.mjs 共用，避免两边各维护一份清单和正则。
 *
 * 诚实边界：这里只能证明「代码里没有已知的 POSIX 依赖」，不能证明 Windows 真机跑通。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { scanJavaScript } = require(path.join(__dirname, 'js-source-scan.cjs'))

/** 扫描时跳过自己：审计代码里必然包含要搜索的模式（即使做了转义处理）。 */
const SELF = 'platform-audit.cjs'

/** 家目录只能走 node:os 的 homedir()；Windows 上没有 HOME。 */
const HOME_RE = /process\.env\.HOME\b/u

/** 不要打开 shell 选项、也不要用同步 exec 拼命令：Windows 的 cmd 不是 POSIX shell。 */
const SHELL_RE = /\bshell:\s*true\b|\bexecSync\s*\(|\bexecFileSync\s*\(/u

/** 包根目录下的运行时模块（index/client 以及它们引用的本地 .js）。 */
const ROOT_RUNTIME_RE = /^[\w.-]+\.(?:js|mjs|cjs)$/u

/**
 * 列出包根目录下的运行时模块。
 * 这些文件与 scripts/ 一样会进入宿主运行时，必须一起过跨平台审计；
 * 只扫 scripts/ 会让根目录新增的模块成为盲区。
 * @param {string} pkg 包目录
 * @returns {string[]} 文件名（按名称排序）
 */
function rootRuntimeModules(pkg) {
  if (!fs.existsSync(pkg)) return []
  return fs
    .readdirSync(pkg, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== SELF && ROOT_RUNTIME_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort()
}

/**
 * 需要跨平台运行的 Node 入口（.sh 薄壳只给 POSIX，不在此列）。
 * 自动遍历包根运行时模块与脚本目录，新增脚本不需要再改这里。
 * @param {string} pkg 包目录
 * @returns {string[]} 相对路径（正斜杠）
 */
function nodeEntries(pkg) {
  const dirs = [['scripts'], ['assets', 'multichannel-story', 'scripts']]
  const entries = rootRuntimeModules(pkg)
  for (const parts of dirs) {
    const abs = path.join(pkg, ...parts)
    if (!fs.existsSync(abs)) continue
    for (const name of fs.readdirSync(abs).sort()) {
      if (name === SELF || !/\.(?:mjs|cjs)$/u.test(name)) continue
      entries.push(parts.concat(name).join('/'))
    }
  }
  return entries
}

/** 安装器是否在真实代码里按 Windows 平台选择 junction（注释/字符串里的示例不算）。 */
function choosesJunctionForWindows(tokens) {
  const at = (index, type, value) => tokens[index]?.type === type && tokens[index].value === value
  for (let index = 0; index < tokens.length; index += 1) {
    if (at(index, 'identifier', 'process')
      && at(index + 1, 'punct', '.')
      && at(index + 2, 'identifier', 'platform')
      && at(index + 3, 'punct', '===')
      && at(index + 4, 'string', 'win32')
      && at(index + 5, 'punct', '?')
      && at(index + 6, 'string', 'junction')
      && at(index + 7, 'punct', ':')
      && at(index + 8, 'string', 'dir')) return true
  }
  return false
}

/**
 * @param {string} pkg 包目录
 * @returns {{ label: string, ok: boolean, detail?: string }[]}
 */
function auditPlatform(pkg) {
  const read = (relative) => fs.readFileSync(path.join(pkg, relative), 'utf8')
  const exists = (relative) => fs.existsSync(path.join(pkg, relative))
  const results = []
  const push = (label, ok, detail = '') => {
    results.push(detail === '' ? { label, ok } : { label, ok, detail })
  }

  const attributes = exists('.gitattributes') ? read('.gitattributes') : ''
  push('.gitattributes pins text files to LF', /\*\s+text=auto\s+eol=lf/u.test(attributes))
  push(
    '.gitattributes marks screenshots and icons binary',
    /\.png\s+binary/u.test(attributes) && /\.ico\s+binary/u.test(attributes),
  )

  const entries = nodeEntries(pkg)
  const scans = []
  const scanErrors = []
  for (const relative of entries) {
    try {
      scans.push({ relative, ...scanJavaScript(read(relative)) })
    } catch (error) {
      scanErrors.push(`${relative}: ${error.message}`)
    }
  }
  push('JavaScript sources are lexically scannable', scanErrors.length === 0, scanErrors.join('; '))

  // 只匹配去掉注释、字符串、无插值模板与正则后的代码；模板 ${} 插值里的代码仍在。
  const homeMisuse = scans.filter((scan) => HOME_RE.test(scan.code)).map((scan) => scan.relative)
  push('home comes from os.homedir(), not $HOME', homeMisuse.length === 0, homeMisuse.join(', '))

  const shellSpawn = scans.filter((scan) => SHELL_RE.test(scan.code)).map((scan) => scan.relative)
  push('child processes never go through a shell', shellSpawn.length === 0, shellSpawn.join(', '))

  let installerScan = null
  if (exists('scripts/install.mjs')) {
    try {
      installerScan = scanJavaScript(read('scripts/install.mjs'))
    } catch {
      installerScan = null
    }
  }
  push('installer links with junctions on Windows', installerScan !== null && choosesJunctionForWindows(installerScan.tokens))

  const readme = exists('README.md') ? read('README.md') : ''
  push('README has a supported-platform section', /^## 支持平台$/mu.test(readme))
  push('README names macOS and Windows', /macOS/u.test(readme) && /Windows/u.test(readme))

  return results
}

module.exports = { auditPlatform, nodeEntries, rootRuntimeModules }
