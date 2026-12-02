/**
 * dsh-multichannel-story — 自持技能池（Host 半区，纯 Node、零依赖）。
 *
 * 池子在 `$DSH_HOME/multichannel-story/skills/<name>/`，**刻意放在 DSH 扫描目录之外**
 * （DSH 只扫 `$DSH_HOME/skills` 与 `~/.agents/skills`）：池里的技能不会进系统提示，
 * 只在工作台里被看到、被点名调用。这样「想留着但不想常驻」的技能有一处安身的地方。
 *
 * 为什么是拷贝而不是引用别人的安装：
 *   1. 别的插件（例如墨鱼工作台）装进 `$DSH_HOME/skills` 的那些技能，卸载时未必一起删；
 *      反过来我们也不该依赖它们的目录结构、清单文件或安装方式。
 *   2. 拷进自己的池子 = 一份可独立生存的副本：删掉那个插件、删掉全局目录，池子照常可用。
 *   3. 拷贝时记下来源、许可证与每个文件的哈希（`MANIFEST.json`），既能追溯，也能 `check`。
 *
 * 这一层只在用户显式跑 `scripts/pool.mjs add/remove` 时写磁盘；`readPool` 是只读的，
 * 面板每次请求都现读，所以往池子里放东西不用重启。
 */

import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

import { defaultDshHome } from './works.js'

/** 池子里的技能目录名（`$DSH_HOME/multichannel-story/skills`）。 */
export const POOL_DIR_NAME = 'skills'

/** 池子的登记表：来源、许可证、版本与每个文件的哈希。 */
export const POOL_MANIFEST = 'MANIFEST.json'

/** 一条说明最多多少字符：界面只显示两行，整段 frontmatter 描述塞进 payload 只是浪费。 */
export const MAX_DESCRIPTION = 160

/** 单个技能最多多少文件 / 多少字节：池子是给「一两个技能」安家的，不是镜像站。 */
export const MAX_FILES = 400
export const MAX_BYTES = 40 * 1024 * 1024

/** 技能名就是目录名：小写、数字、连字符，避免大小写不敏感的文件系统上撞名。 */
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/u

/** 复制时跳过的目录 / 文件：都不是运行时需要的东西。 */
const SKIP = new Set(['node_modules', '.git', '.DS_Store', 'Thumbs.db', '__pycache__'])

/** `~/.agents` 的位置：DSH 的 agents 根与 `DSH_HOME` 无关，可以用 `DSH_AGENTS_HOME` 覆盖。 */
export function defaultAgentsHome() {
  const configured = process.env.DSH_AGENTS_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return resolve(configured)
  return join(homedir(), '.agents')
}

/** 池子的根目录。 */
export function poolRoot(dshHome = defaultDshHome()) {
  return join(dshHome, 'multichannel-story', POOL_DIR_NAME)
}

/**
 * 真实路径（存在就解链接，不存在就按字面 resolve）。
 *
 * macOS 的临时目录是 `/var → /private/var` 链接：只比 `resolve()` 的话，
 * `realpath(来源)` 与字面池子根永远对不上，「来源在池子里」这种判断会漏。
 */
function realPath(path) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/**
 * 读一个 SKILL.md 的 frontmatter。
 *
 * 与 index.js 里那份分开写：index.js 会 import 这个模块，反过来引用会成环。
 * 这里只认 `name` / `description` 两个字段（够挂到界面上），不解析完整 YAML。
 * @param {string} file
 */
export function readFrontmatter(file) {
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/u, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(text)
  if (match === null) return { name: '', description: '' }
  const field = (key) => {
    // 两种写法都认：单行的 `key: value`，以及 YAML 折叠块 `key: >-` 后面缩进的那几行。
    const inline = new RegExp(`^${key}:[ \\t]*(.*)$`, 'mu').exec(match[1])
    if (inline === null) return ''
    const first = inline[1].trim()
    if (first !== '' && !/^[>|][+-]?$/u.test(first)) return stripQuotes(first)
    // 折叠块（`description: |`）：从 key 之后逐行读缩进内容。
    // 第一行要单独放行——`slice` 落在首个非空白字符上，它的缩进已经被跳过了，
    // 再按「必须缩进」判断会当场 break（`description: |` 就是这么被读空的）。
    const lines = []
    let started = false
    for (const line of match[1].slice(inline.index + inline[0].length).split(/\r?\n/u)) {
      if (!started) {
        if (line.trim() === '') continue
        started = true
        lines.push(line.trim())
        continue
      }
      // 块内允许空行；遇到下一层（不缩进的）键就结束。
      if (line.trim() === '') {
        lines.push('')
        continue
      }
      if (!/^\s+/u.test(line)) break
      lines.push(line.trim())
    }
    return lines.join(' ').replaceAll(/\s+/gu, ' ').trim()
  }
  return { name: field('name'), description: field('description') }
}

function stripQuotes(value) {
  return value.replace(/^(["'])(.*)\1$/u, '$2')
}

/** 文件原始字节的 sha256：池子里的技能是别人的内容，按字节比对，不做换行归一化。 */
export function hashFile(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** 递归列出一个技能目录下的文件（相对路径，正斜杠，已排序）。 */
function listFiles(root) {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue
      const full = join(dir, entry.name)
      // 符号链接一律跳过：拷贝时跟进去可能读到池子外面的东西，也可能拷成环。
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) out.push(relative(root, full).split(sep).join('/'))
    }
  }
  walk(root)
  return out.sort()
}

/** 一个技能目录的文件哈希表（相对路径 → sha256）。 */
function fileHashes(dir) {
  return Object.fromEntries(listFiles(dir).map((rel) => [rel, hashFile(join(dir, rel))]))
}

/** 读登记表；没有或读坏了都回一份空表（池子只是增强项，坏掉不该让面板起不来）。 */
export function readManifest(dshHome = defaultDshHome()) {
  const file = join(poolRoot(dshHome), POOL_MANIFEST)
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return raw !== null && typeof raw === 'object' && typeof raw.skills === 'object' && raw.skills !== null
      ? raw
      : { skills: {} }
  } catch {
    return { skills: {} }
  }
}

function writeManifest(dshHome, manifest) {
  const root = poolRoot(dshHome)
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, POOL_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

/**
 * 读池子（只读）：面板据此列出「自持技能」。
 *
 * 每个条目都重新读一遍 SKILL.md 的 frontmatter——池子里的文件可能被手工改过，
 * 登记表只是副本来源与校验用的，不是界面数据的唯一来源。
 * @param {string} [dshHome]
 * @returns {{ root: string, entries: { name: string, description: string, path: string, version: string, license: string, source: string, files: number }[] }}
 */
export function readPool(dshHome = defaultDshHome()) {
  const root = poolRoot(dshHome)
  const manifest = readManifest(dshHome)
  const entries = []
  let dirs = []
  try {
    dirs = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && NAME_PATTERN.test(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch {
    // 没有池子目录 = 空池子，不是错误。
    return { root, entries }
  }
  for (const name of dirs) {
    const dir = join(root, name)
    const file = join(dir, 'SKILL.md')
    if (!existsSync(file)) continue
    let meta = { name: '', description: '' }
    try {
      meta = readFrontmatter(file)
    } catch {
      // 读不动就跳过这一个：不让一个坏目录挡住整份清单。
      continue
    }
    const recorded = manifest.skills?.[name] ?? {}
    const description = typeof meta.description === 'string' ? meta.description : ''
    entries.push({
      // 默认关闭：这个功能上线前拷进来的副本不该突然出现在所有会话的技能目录里。
      enabled: recorded.enabled === true,
      name: NAME_PATTERN.test(meta.name) ? meta.name : name,
      description: description.length > MAX_DESCRIPTION ? `${description.slice(0, MAX_DESCRIPTION - 1)}…` : description,
      // 池内绝对路径：写进草稿指令时模型要靠它去找 SKILL.md 与 references/。
      path: file,
      version: typeof recorded.version === 'string' ? recorded.version : '',
      license: typeof recorded.license === 'string' ? recorded.license : '',
      source: typeof recorded.source === 'string' ? recorded.source : '',
      files: typeof recorded.files === 'object' && recorded.files !== null ? Object.keys(recorded.files).length : 0,
    })
  }
  return { root, entries }
}

/**
 * 把一个技能目录拷进池子。
 *
 * 约束都写在返回的错误码里，调用方（`scripts/pool.mjs`）原样转述：
 *   - `bad-name`：名字不合规（它会变成目录名）；
 *   - `no-source` / `no-skill`：来源不存在或里面没有 SKILL.md；
 *   - `too-large`：文件数或体积超过上限；
 *   - `inside-pool`：来源本身就在池子里（重复拷贝）；
 *   - `exists`：池子里已经有同名技能，需要先 `--force`。
 * @param {{ name: string, sourcePath: string, dshHome?: string, license?: string, licenseFile?: string, source?: string, force?: boolean }} options
 *   `licenseFile` 是可选的许可证正文（上游通常把 LICENSE 放在仓库根）：给了就拷成副本里的 `LICENSE`。
 * @returns {{ entry?: object, error?: string, copied?: number }}
 */
export function addToPool({ name, sourcePath, dshHome = defaultDshHome(), license = '', licenseFile = '', source = '', force = false }) {
  const id = String(name ?? '').trim()
  if (!NAME_PATTERN.test(id)) return { error: 'bad-name' }
  const src = resolve(String(sourcePath ?? ''))
  if (!existsSync(src) || !statSync(src).isDirectory()) return { error: 'no-source' }
  const realSource = realPath(src)
  const root = poolRoot(dshHome)
  const realRoot = realPath(root)
  // 来源落在池子里（或就是池子本身）：不是「拷贝」，是把池子拷进池子。
  if (realSource === realRoot || realSource.startsWith(`${realRoot}${sep}`)) return { error: 'inside-pool' }
  const skillFile = join(realSource, 'SKILL.md')
  // 用 lstat：符号链接指过来的 SKILL.md 会被拷贝逻辑跳过（见 listFiles），
  // 结果是一个没有 SKILL.md 的副本 + 后面 readFrontmatter 抛 ENOENT。这里提前判成 no-skill。
  if (!existsSync(skillFile)) return { error: 'no-skill' }
  try {
    if (!lstatSync(skillFile).isFile()) return { error: 'no-skill' }
  } catch {
    return { error: 'no-skill' }
  }

  const files = listFiles(realSource)
  const target = join(root, id)
  if (existsSync(target) && !force) return { error: 'exists' }
  if (files.length > MAX_FILES) return { error: 'too-large' }
  let bytes = 0
  for (const rel of files) bytes += statSync(join(realSource, rel)).size
  if (bytes > MAX_BYTES) return { error: 'too-large' }

  // 先拷到临时目录再整体换位：中途失败不会在池子里留下半个技能。
  const staging = `${target}.staging-${process.pid}`
  const backup = `${target}.backup-${process.pid}`
  rmSync(staging, { recursive: true, force: true })
  try {
    for (const rel of files) {
      const to = join(staging, rel)
      mkdirSync(join(to, '..'), { recursive: true })
      copyFileSync(join(realSource, rel), to)
    }
    // 许可证正文：上游通常把 LICENSE 放在仓库根而不是技能目录里，单靠 --license 只有名字。
    // 给了就拷进副本，池子才是自洽的（换机器、删上游都还能说清授权）。
    if (typeof licenseFile === 'string' && licenseFile !== '' && existsSync(licenseFile)) {
      copyFileSync(licenseFile, join(staging, 'LICENSE'))
    }
    mkdirSync(join(target, '..'), { recursive: true })
    // 覆盖也用换位：旧副本先挪成 backup，失败再挪回来——绝不出现「旧的删了、新的没进来」。
    const hadTarget = existsSync(target)
    if (hadTarget) renameSync(target, backup)
    try {
      // rename 在同一个卷上，换位是原子的。
      renameSync(staging, target)
    } catch (error) {
      if (hadTarget) renameSync(backup, target)
      throw error
    }
    if (hadTarget) rmSync(backup, { recursive: true, force: true })
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    rmSync(backup, { recursive: true, force: true })
    throw error
  }

  const meta = readFrontmatter(join(target, 'SKILL.md'))
  const manifest = readManifest(dshHome)
  manifest.skills ??= {}
  manifest.skills[id] = {
    name: meta.name,
    description: meta.description,
    source: String(source ?? ''),
    license: String(license ?? ''),
    // 有正文才有这份文件名；只有名字时留空，不假装授权文本在池子里。
    licenseFile: existsSync(join(target, 'LICENSE')) ? 'LICENSE' : '',
    // 上游 SKILL.md 的 frontmatter 里没有版本号这一项（只解析 name / description），
    // 所以这里留空，不假装能读到。
    version: '',
    addedAt: new Date().toISOString(),
    files: fileHashes(target),
  }
  writeManifest(dshHome, manifest)
  const { entries } = readPool(dshHome)
  return { entry: entries.find((item) => item.name === id) ?? entries.find((item) => item.name === meta.name), copied: files.length }
}

/**
 * 打开 / 关闭池子里的一条技能。
 *
 * 「打开」不是移动文件：插件注册的 skill provider 每次 `list()` 现读这个标记，
 * 打开的技能才会作为候选出现在技能目录里。所以这一步只写登记表里的一个布尔值，
 * 由调用方（Host 路由）随后触发 `control.invalidate()`，让目录立即刷新。
 * @returns {{ entry?: object, error?: string }}
 */
export function setPoolEnabled({ name, enabled, dshHome = defaultDshHome() }) {
  const id = String(name ?? '').trim()
  if (!NAME_PATTERN.test(id)) return { error: 'bad-name' }
  const dir = join(poolRoot(dshHome), id)
  if (!existsSync(join(dir, 'SKILL.md'))) return { error: 'not-found' }
  const manifest = readManifest(dshHome)
  manifest.skills ??= {}
  const meta = readFrontmatter(join(dir, 'SKILL.md'))
  const record = manifest.skills[id] ?? {
    name: meta.name === '' ? id : meta.name,
    description: meta.description,
    source: '',
    license: '',
    licenseFile: existsSync(join(dir, 'LICENSE')) ? 'LICENSE' : '',
    version: '',
    addedAt: new Date().toISOString(),
    // 手工拷进池子的技能没有登记记录：这里补全哈希，`verifyPool` 才不会把它报成「未登记」。
    files: fileHashes(dir),
  }
  // 登记表里只认 true / false：其它值一律当关闭，不猜用户的意图。
  record.enabled = enabled === true
  manifest.skills[id] = record
  writeManifest(dshHome, manifest)
  return { entry: readPool(dshHome).entries.find((item) => item.name === id) }
}

/**
 * 从池子删掉一个技能。只删池子里的目录——绝不碰 `$DSH_HOME/skills` 或别的插件。
 * @returns {{ error?: string, removed?: boolean }}
 */
export function removeFromPool(name, dshHome = defaultDshHome()) {
  const id = String(name ?? '').trim()
  if (!NAME_PATTERN.test(id)) return { error: 'bad-name' }
  const target = join(poolRoot(dshHome), id)
  const realRoot = realPath(poolRoot(dshHome))
  // 目录名已经是白名单了，这里再按真实路径确认一次「确实在池子里」。
  if (!existsSync(target) || !statSync(target).isDirectory()) return { error: 'not-found' }
  if (!realPath(target).startsWith(`${realRoot}${sep}`)) return { error: 'outside-pool' }
  rmSync(target, { recursive: true, force: true })
  const manifest = readManifest(dshHome)
  if (manifest.skills?.[id] !== undefined) {
    delete manifest.skills[id]
    writeManifest(dshHome, manifest)
  }
  return { removed: true }
}

/**
 * 校验池子里的文件与登记表是否一致（`scripts/pool.mjs check`）。
 * 只报不一致，不自动改——池子里的东西可能是用户自己改过的。
 * @returns {{ checked: number, bad: { name: string, reason: string, file?: string }[] }}
 */
export function verifyPool(dshHome = defaultDshHome()) {
  const manifest = readManifest(dshHome)
  const root = poolRoot(dshHome)
  const bad = []
  let checked = 0
  for (const [name, record] of Object.entries(manifest.skills ?? {})) {
    const dir = join(root, name)
    if (!existsSync(dir)) {
      bad.push({ name, reason: 'missing' })
      continue
    }
    const recorded = record?.files ?? {}
    const actual = listFiles(dir).filter((rel) => rel !== POOL_MANIFEST)
    for (const rel of actual) {
      checked += 1
      if (typeof recorded[rel] !== 'string') {
        // 池子里多出文件是允许的（自己加的 notes 之类），但要让用户知道。
        bad.push({ name, reason: 'unrecorded', file: rel })
        continue
      }
      if (hashFile(join(dir, rel)) !== recorded[rel]) bad.push({ name, reason: 'changed', file: rel })
    }
    for (const rel of Object.keys(recorded)) {
      if (!actual.includes(rel)) bad.push({ name, reason: 'missing-file', file: rel })
    }
  }
  return { checked, bad }
}

/** 池子的默认来源：DSH 全局技能目录，其次 `~/.agents/skills`。 */
export function defaultPoolSource(name, dshHome = defaultDshHome(), agentsHome = defaultAgentsHome()) {
  const candidates = [
    join(dshHome, 'skills', name),
    join(agentsHome, 'skills', name),
  ]
  return candidates.find((dir) => existsSync(join(dir, 'SKILL.md'))) ?? ''
}
