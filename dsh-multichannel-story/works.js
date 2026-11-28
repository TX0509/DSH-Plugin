/**
 * dsh-multichannel-story — 作品存放位置与作品清单（Host 半区，纯 Node、零依赖）。
 *
 * 「作品」不是一张登记表，而是**存放位置下的一个项目目录**：技能把一次交付的所有产物写进
 * `<存放位置>/<项目目录>/`，这里负责
 *   1. 决定默认存放位置（`~/Documents/DSH/内容工作台`，没有 Documents 时退回 `~/DSH/内容工作台`）；
 *   2. 把一个用户改过的目录安全地存进 `$DSH_HOME/multichannel-story/config.json`；
 *   3. 扫描该目录，把每个项目目录描述成一条作品（标题、类型、封面、可预览入口、文件清单）；
 *   4. 为文件服务解析安全路径（不许跳出作品目录、不许点文件、不许符号链接逃逸）。
 *
 * 只读不写作品本身：本模块不会创建、修改或删除用户的产物，唯一会写的是 mkdir 存放位置本身。
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, normalize, resolve, sep } from 'node:path'

/** 存放位置里的目录名。中文名跟着产品名走，不随界面语言变。 */
export const WORKS_DIR_NAME = '内容工作台'

/** 目录名所在的那一层：`~/Documents/DSH`。 */
export const WORKS_PARENT_NAME = 'DSH'

/** 配置文件名（放在 `$DSH_HOME/multichannel-story/config.json`）。 */
export const CONFIG_FILE = 'config.json'

/** 一次最多列多少份作品：作品页是给人看的，超过只提示「更早的没列出来」。 */
export const MAX_WORKS = 60

/** 每份作品最多列多少个文件（卡片一组就有 9 张，留够余量）。 */
export const MAX_FILES = 40

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov'])
const PAGE_EXTENSIONS = new Set(['.html', '.htm'])
const DOC_EXTENSIONS = new Set(['.pdf'])

/** 目录读取失败不是致命错误：作品目录可能刚被删掉，或权限不足。 */
const listDir = (directory) => {
  try {
    return readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))
  } catch {
    return []
  }
}

const statOrNull = (file) => {
  try {
    return statSync(file)
  } catch {
    return null
  }
}

const extensionOf = (name) => {
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot).toLowerCase()
}

/** DSH 的数据目录：`$DSH_HOME`，没设时退回 `~/.dsh`（Windows 上没有 HOME）。 */
export function defaultDshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return resolve(configured)
  return join(homedir(), '.dsh')
}

/**
 * 默认存放位置。
 * 有 `~/Documents` 就放在它下面（Finder / 资源管理器里一眼能看到），
 * 没有（精简的 Linux 容器、被改过的家目录）就退回家目录下的 `DSH/`。
 * @param {string} [home] 家目录，测试时注入。
 */
export function defaultWorksRoot(home = homedir()) {
  const documents = join(home, 'Documents')
  const parent = existsSync(documents) ? documents : home
  return join(parent, WORKS_PARENT_NAME, WORKS_DIR_NAME)
}

/** 把绝对路径缩成 `~/…`：界面上显示、截图里不露用户名。 */
export function shortenHome(path, home = homedir()) {
  const prefix = home.endsWith(sep) ? home : home + sep
  return path === home ? '~' : path.startsWith(prefix) ? `~${path.slice(home.length)}` : path
}

/**
 * 用户输入 → 绝对路径。
 * 接受两侧引号、`~` / `~/…` 与正斜杠；其余原样交给 path 解析（Windows 的反斜杠也认）。
 * `resolve()` 之后一定是绝对路径，所以除了空值没有别的失败分支。
 * @returns {{ path: string } | { error: 'empty' }}
 */
export function normalizeRootInput(input) {
  if (typeof input !== 'string') return { error: 'empty' }
  let value = input.trim().replace(/^["']|["']$/gu, '').trim()
  if (value === '') return { error: 'empty' }
  if (value === '~') value = homedir()
  else if (value.startsWith('~/') || value.startsWith('~\\')) value = join(homedir(), value.slice(2))
  return { path: resolve(value) }
}

/**
 * 存放位置不能是文件系统根、也不能是某个盘的根：那种值既不是「作品存放位置」，
 * 又会把整盘目录名当成作品扫出来。
 * @returns {'ok' | 'is-root' | 'is-file'}
 */
export function checkRootShape(path) {
  const parsed = normalize(path)
  if (resolve(parsed, '..') === parsed) return 'is-root'
  const stats = statOrNull(parsed)
  if (stats !== null && !stats.isDirectory()) return 'is-file'
  return 'ok'
}

/** 配置与作品的读写口。传入 `dshHome` / `home` 便于测试，不给就用真实的家目录。 */
export function createWorksStore({ dshHome = defaultDshHome(), home = homedir() } = {}) {
  const directory = join(dshHome, 'multichannel-story')
  const file = join(directory, CONFIG_FILE)

  const readConfig = () => {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'))
      const root = typeof data?.root === 'string' ? data.root.trim() : ''
      return root === '' ? {} : { root }
    } catch {
      // 没有配置文件、或内容坏了：按默认位置处理，不让作品页整块挂掉。
      return {}
    }
  }

  const writeConfig = (root) => {
    mkdirSync(directory, { recursive: true })
    const tmp = `${file}.${process.pid}`
    writeFileSync(tmp, `${JSON.stringify({ root }, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
  }

  const resolveRoot = () => readConfig().root ?? defaultWorksRoot(home)

  const info = () => {
    const root = resolveRoot()
    return {
      root,
      displayRoot: shortenHome(root, home),
      defaultRoot: defaultWorksRoot(home),
      custom: readConfig().root !== undefined,
      exists: existsSync(root),
    }
  }

  /**
   * 建目录：由 `GET /api/works`（打开工作台）与保存设置时调用；插件加载本身不建，
   * 免得只装不用也在家目录里留一个空目录。
   */
  const ensure = (root = resolveRoot()) => {
    mkdirSync(root, { recursive: true })
    return root
  }

  /**
   * 保存一个新的存放位置。成功返回新的 info；失败抛带 `code` 的错误，由路由翻成 4xx。
   * @param {string} input 用户输入的路径
   */
  const saveRoot = (input) => {
    const normalized = normalizeRootInput(input)
    if (normalized.error !== undefined) {
      throw Object.assign(new Error(normalized.error), { code: normalized.error, status: 400 })
    }
    const shape = checkRootShape(normalized.path)
    if (shape !== 'ok') {
      throw Object.assign(new Error(shape), { code: shape, status: 400 })
    }
    try {
      mkdirSync(normalized.path, { recursive: true })
    } catch (cause) {
      throw Object.assign(new Error('mkdir-failed'), { code: 'mkdir-failed', status: 400, cause })
    }
    try {
      writeConfig(normalized.path)
    } catch (cause) {
      throw Object.assign(new Error('write-failed'), { code: 'write-failed', status: 500, cause })
    }
    return info()
  }

  /** 恢复默认位置（同样会建目录），并把配置明确写回默认值。 */
  const resetRoot = () => {
    const fallback = defaultWorksRoot(home)
    try {
      mkdirSync(fallback, { recursive: true })
    } catch (cause) {
      throw Object.assign(new Error('mkdir-failed'), { code: 'mkdir-failed', status: 400, cause })
    }
    try {
      writeConfig(fallback)
    } catch (cause) {
      throw Object.assign(new Error('write-failed'), { code: 'write-failed', status: 500, cause })
    }
    return info()
  }

  return { directory, file, info, ensure, saveRoot, resetRoot, resolveRoot }
}

// ---------------------------------------------------------------- 作品扫描

/**
 * 标题优先取 `article.md` 的一级标题（技能总会写这个文件），没有就用目录名。
 * 只读前 8 KiB：正文可能很长，标题一定在最前面。
 */
function workTitle(directory, name) {
  const article = join(directory, 'article.md')
  let handle
  try {
    handle = openSync(article, 'r')
    const buffer = Buffer.alloc(8 * 1024)
    const bytes = readSync(handle, buffer, 0, buffer.length, 0)
    const head = buffer.toString('utf8', 0, bytes)
    const title = /^#\s+(.+)$/mu.exec(head)?.[1]?.trim()
    return title === undefined || title === '' ? name : title
  } catch {
    return name
  } finally {
    if (handle !== undefined) {
      try {
        closeSync(handle)
      } catch {
        // 关不掉也不影响结论
      }
    }
  }
}

/**
 * 把一个项目目录描述成一份作品；不像交付项目（没有任何产物）时返回 null。
 * @param {string} directory 项目目录
 * @param {string} name 目录名（作品 id）
 */
export function describeWork(directory, name) {
  const entries = listDir(directory)
  if (entries.length === 0) return null

  const files = []
  let newest = 0
  const add = (relativePath, stats) => {
    // 先记 mtime 再判上限：文件超过 MAX_FILES 时，更新的文件不能因为没进清单就被漏掉，
    // 否则「最新在前」会按残缺的时间戳排。
    if (stats !== null && stats !== undefined) newest = Math.max(newest, stats.mtimeMs)
    if (files.length >= MAX_FILES) return
    files.push({ path: relativePath, bytes: stats?.size ?? 0 })
  }

  let html = null
  let pages = 0
  let video = null
  let doc = null
  let image = null

  for (const entry of entries) {
    if (entry.name.startsWith('.') || !entry.isFile()) continue
    const absolute = join(directory, entry.name)
    const stats = statOrNull(absolute)
    if (stats === null) continue
    const extension = extensionOf(entry.name)
    if (PAGE_EXTENSIONS.has(extension)) {
      html ??= entry.name
      pages += 1
      add(entry.name, stats)
    } else if (VIDEO_EXTENSIONS.has(extension)) {
      video ??= entry.name
      add(entry.name, stats)
    } else if (DOC_EXTENSIONS.has(extension)) {
      doc ??= entry.name
      add(entry.name, stats)
    } else if (IMAGE_EXTENSIONS.has(extension)) {
      image ??= entry.name
      add(entry.name, stats)
    }
  }

  // 卡片与封面：`cards/output/*.png`（技能写死的位置）。首图优先 xhs-01，其次带 cover 的。
  const cardDir = join(directory, 'cards', 'output')
  const cardNames = listDir(cardDir)
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && IMAGE_EXTENSIONS.has(extensionOf(entry.name)))
    .map((entry) => entry.name)
  for (const cardName of cardNames) add(`cards/output/${cardName}`, statOrNull(join(cardDir, cardName)))

  if (files.length === 0) return null

  const covers = cardNames.filter((cardName) => /^wechat-/u.test(cardName))
  const cards = cardNames.filter((cardName) => !/^wechat-/u.test(cardName))
  const cardCover = cardNames.find((cardName) => /^xhs-0?1[-.]/u.test(cardName))
    ?? cardNames.find((cardName) => /cover/u.test(cardName))
    ?? cardNames[0]
  const cover = cardCover === undefined ? image : `cards/output/${cardCover}`
  const kind = video !== null ? 'video' : html !== null ? 'page' : cards.length > 0 || covers.length > 0 ? 'cards' : 'files'
  const entry = html ?? video ?? doc ?? cover ?? files[0].path

  return {
    id: name,
    name,
    title: workTitle(directory, name),
    kind,
    entry,
    cover: cover ?? null,
    files,
    counts: { pages, cards: cards.length, covers: covers.length, videos: video === null ? 0 : 1 },
    updatedAt: new Date(newest || statOrNull(directory)?.mtimeMs || Date.now()).toISOString(),
  }
}

/**
 * 扫描存放位置，返回 { items, total, truncated }。
 * 只看一层子目录：一个子目录就是一份作品，根目录下散落的文件不算。
 * @param {string} root 存放位置
 */
export function scanWorks(root) {
  if (!existsSync(root)) return { items: [], total: 0, truncated: false }
  const children = listDir(root)
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .map((entry) => entry.name)
  const items = []
  let total = 0
  for (const name of children) {
    const work = describeWork(join(root, name), name)
    if (work === null) continue
    total += 1
    if (items.length < MAX_WORKS) items.push(work)
  }
  items.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  return { items, total, truncated: total > items.length }
}

// ---------------------------------------------------------------- 文件服务

/** 单个路径段（作品 id）：不许分隔符、不许 `.` / `..`、不许点开头。 */
export function isSafeSegment(segment) {
  return typeof segment === 'string'
    && segment !== ''
    && !segment.startsWith('.')
    && !/[\\/\0]/u.test(segment)
}

/**
 * 把 `/works/<id>/<rel>` 解析成真实文件；任何越界、点文件、符号链接逃逸都返回 null。
 * 两层校验：
 *   1. 作品目录本身必须在存放位置内（root 下放一个指向外部的 junction 也不行）；
 *   2. 目标文件必须在作品目录内（作品目录内部的符号链接也不能往外指）。
 * @param {string} root 存放位置
 * @param {string} id 作品目录名
 * @param {string} rel 作品目录内的相对路径（URL 里用 `/` 分隔）
 */
export function resolveWorkFile(root, id, rel) {
  if (!isSafeSegment(id)) return null
  if (typeof rel !== 'string' || rel === '') return null
  const segments = rel.split('/')
  if (segments.some((segment) => segment === '' || segment.startsWith('.') || segment.includes('\\') || segment.includes('\0'))) return null
  const workDir = join(root, id)
  const target = normalize(join(workDir, ...segments))
  if (!target.startsWith(workDir + sep)) return null
  let realRoot
  let realWork
  let realTarget
  try {
    realRoot = realpathSync(root)
    realWork = realpathSync(workDir)
    realTarget = realpathSync(target)
  } catch {
    return null
  }
  if (realWork !== realRoot && !realWork.startsWith(realRoot + sep)) return null
  if (!realTarget.startsWith(realWork + sep)) return null
  const stats = statOrNull(realTarget)
  return stats !== null && stats.isFile() ? { file: realTarget, size: stats.size } : null
}
