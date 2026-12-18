/**
 * dsh-multichannel-story — 作品存放位置与作品清单（Host 半区，纯 Node、零依赖）。
 *
 * 「作品」不是一张登记表，而是**存放位置下的一个项目目录**：技能把一次交付的所有产物写进
 * `<存放位置>/<项目目录>/`，这里负责
 *   1. 决定默认存放位置（`~/Documents/DSH/内容工作台`，没有 Documents 时退回 `~/DSH/内容工作台`）；
 *   2. 把一个用户改过的目录安全地存进 `$DSH_HOME/multichannel-story/config.json`；
 *   3. 扫描该目录，把每个项目目录描述成一条作品（标题、类型、封面、可预览入口、文件清单）；
 *   4. 为文件服务解析安全路径（不许跳出作品目录、不许点文件、不许符号链接逃逸）；
 *   5. 把用户点「删除」的作品目录移进存放位置下的 `.trash/`（可手动找回，不做不可逆删除）；
 *   6. 给「继续编辑」前的作品留快照（作品目录里的 `.history/<快照>/`），并能恢复。
 *
 * 作品文件本身仍然只读：除了用户确认的「删除」与「恢复」之外，本模块不会改写产物；
 * 它会写的就是存放位置、配置文件、`.trash/` 与作品自己的 `.history/` 快照。
 */

import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, writeSync } from 'node:fs'
import { cp as cpAsync, lstat as lstatAsync, mkdir as mkdirAsync, readdir as readdirAsync, realpath as realpathAsync, rename as renameAsync, rm as rmAsync } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, normalize, resolve, sep } from 'node:path'

/** 存放位置里的目录名。中文名跟着产品名走，不随界面语言变。 */
export const WORKS_DIR_NAME = '内容工作台'

/** 目录名所在的那一层：`~/Documents/DSH`。 */
export const WORKS_PARENT_NAME = 'DSH'

/** 配置文件名（放在 `$DSH_HOME/multichannel-story/config.json`）。 */
export const CONFIG_FILE = 'config.json'

/** 一次最多列多少份作品：作品页是给人看的，超过只提示「更早的没列出来」。 */
export const MAX_WORKS = 60

/** 单次响应最多允许返回多少份（客户端编辑 / 删除 / 恢复时保留已加载的多页）。 */
export const MAX_WORKS_LIMIT = 600

/** 每份作品最多列多少个文件（卡片一组就有 9 张，留够余量）。 */
export const MAX_FILES = 40

/** 「删除」不是真删：作品目录挪进这个隐藏子目录，作品页不再列出，用户能找回。 */
export const TRASH_DIR_NAME = '.trash'

/** 作品自己的历史快照目录（在作品目录里，不进作品清单）。 */
export const HISTORY_DIR_NAME = '.history'

/** 每份作品最多留多少个快照；更早的自动清掉。 */
export const MAX_SNAPSHOTS = 10

/**
 * 同一进程里对同一个作品目录的异步文件操作（快照 / 恢复）串行执行。
 * 快照与恢复现在都包含 await；不串行的话，两个请求可能在清空目录与复制文件之间交错。
 */
const workLocks = new Map()

async function withWorkLock(directory, task) {
  const key = directory
  const previous = workLocks.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(task)
  const settled = run.then(() => {}, () => {})
  workLocks.set(key, settled)
  try {
    return await run
  } finally {
    if (workLocks.get(key) === settled) workLocks.delete(key)
  }
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov'])
const PAGE_EXTENSIONS = new Set(['.html', '.htm'])
const DOC_EXTENSIONS = new Set(['.pdf'])
/**
 * 面板里不预览、但属于作品的文件：底稿、标注、字幕、清单。
 * 它们要进 `files`，浮层底部的「其他文件 N 个」才有东西可列（否则那一栏永远为空）；
 * 但不算「产物」——只有它们的目录仍然不是作品（见 describeWork 的 files.length 判据）。
 */
const EXTRA_EXTENSIONS = new Set(['.md', '.json', '.txt', '.srt', '.vtt'])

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
 * 尽可能解析成真实路径：目标还不存在时，先对最近的已存在祖先做 realpath，再把剩下的段接回去。
 *
 * 为什么需要：`checkRootShape()` 只按字符串比较路径，`ln -s ~ /tmp/homelink` 之后
 * `/tmp/homelink` 既不是家目录也不是家目录的上级，于是能绕过「不许用家目录当存放位置」；
 * 一旦存进配置，扫描与「删除」就作用在真实的 `~/…` 上。比较前解析真实路径即可挡住。
 * @param {string} target 绝对路径
 * @returns {string} 真实路径（解析不到时退回规范化后的输入）
 */
export function realpathLoose(target) {
  let current = resolve(target)
  const tail = []
  for (;;) {
    try {
      return join(realpathSync(current), ...tail)
    } catch {
      const parent = dirname(current)
      // 到根了还解析不到（盘符不存在、权限全无）：退回输入，让上层按原样判断。
      if (parent === current) return resolve(target)
      tail.unshift(basename(current))
      current = parent
    }
  }
}

/**
 * 存放位置不能是文件系统根、某个盘的根、家目录，或家目录的上级（例如 `/Users`）：
 * 这些值既不是「作品存放位置」，又会让扫描把整片真实目录当成作品；「删除」又会把
 * 其中的目录改名进 `.trash`。只拒绝盘根不够。
 *
 * 比较的是 **真实路径**（见 `realpathLoose`）：符号链接、`~` 展开后的别名、
 * macOS 上 `/private/var` 与 `/var` 这类差异都按真实位置判断，避免用链接绕过去。
 * @param {string} path 用户输入解析后的绝对路径
 * @param {string} [home] 家目录（测试注入；默认当前用户家目录）
 * @returns {'ok' | 'is-root' | 'is-home' | 'is-file'}
 */
export function checkRootShape(path, home = homedir()) {
  const parsed = normalize(path)
  const real = realpathLoose(parsed)
  if (resolve(real, '..') === real) return 'is-root'
  // 家目录本身与它的上级都拒绝；家目录里的子目录（如 ~/Documents/DSH/内容工作台）照常可用。
  // Windows 的盘符/目录名大小写不敏感：比较前折成小写，避免 c:\users\x 绕过 C:\Users\x。
  const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
  const homePath = fold(realpathLoose(resolve(home)))
  const parsedHome = fold(real)
  const parsedPrefix = parsedHome.endsWith(sep) ? parsedHome : parsedHome + sep
  if (parsedHome === homePath || homePath.startsWith(parsedPrefix)) return 'is-home'
  const stats = statOrNull(real)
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
      if (root === '') return {}
      // 读侧也要过形状校验：写路径（saveRoot）校验过，但配置文件可以被手改、也可能来自旧版本。
      // 一个指向家目录 / 盘根 / 文件的 root 会让扫描列出整片真实目录、「删除」把它们挪进 .trash，
      // 所以这里按「配置无效」处理，回退到默认位置，而不是让坏值直达扫描与删除。
      if (checkRootShape(root, home) !== 'ok') return {}
      return { root: resolve(root) }
    } catch {
      // 没有配置文件、或内容坏了：按默认位置处理，不让作品页整块挂掉。
      return {}
    }
  }

  const writeConfig = (root) => {
    mkdirSync(directory, { recursive: true })
    // 临时名带 pid + 随机后缀：预先放一个同名符号链接也替换不到（writeFileSync 会跟随链接）。
    const tmp = `${file}.${process.pid}-${Math.random().toString(36).slice(2, 10)}`
    const handle = openSync(tmp, 'w', 0o600)
    try {
      writeSync(handle, `${JSON.stringify({ root }, null, 2)}\n`)
      // 先落盘再 rename：断电时不会留下一个空配置文件把用户的存放位置悄悄换回默认值。
      fsyncSync(handle)
    } finally {
      closeSync(handle)
    }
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
    const shape = checkRootShape(normalized.path, home)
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

/** 页面头部只需要看 `<html>` 那一个标签，读 8 KiB 足够（页面可能上 MB）。 */
const PAGE_HEAD_BYTES = 8 * 1024
const HTML_TAG = /<html\b([^>]*)>/iu
const HTML_ATTR = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gu
/** 只接受 `magazine` / `indigo-porcelain` 这种 id：值要拼进草稿，不能带引号或路径。 */
const THEME_ID = /^[a-z0-9][a-z0-9-]{0,39}$/u

function themeToken(value) {
  const token = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return THEME_ID.test(token) ? token : null
}

/**
 * 从作品入口 HTML 的 `<html>` 上读出风格与配色。
 * 页面由 guizang-page-skill 渲染，属性形如 `data-family="magazine" data-theme="indigo-porcelain"`；
 * 老版本写 `data-hf-style`。读不到就返回 null——「做同款」届时只说「沿用这份作品的风格」，
 * 不编一个主题 id 出来。
 * @param {string} directory 作品目录
 * @param {string} entry 入口文件（不是 HTML 时直接返回 null）
 */
export function readPageTheme(directory, entry) {
  const empty = { style: null, theme: null }
  if (typeof entry !== 'string' || !PAGE_EXTENSIONS.has(extensionOf(entry))) return empty
  let handle
  try {
    handle = openSync(join(directory, entry), 'r')
    const buffer = Buffer.alloc(PAGE_HEAD_BYTES)
    const bytes = readSync(handle, buffer, 0, buffer.length, 0)
    const tag = HTML_TAG.exec(buffer.toString('utf8', 0, bytes))
    if (tag === null) return empty
    const attrs = new Map()
    for (const match of tag[1].matchAll(HTML_ATTR)) {
      attrs.set(match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? '')
    }
    return {
      style: themeToken(attrs.get('data-family') ?? attrs.get('data-hf-style') ?? attrs.get('data-style')),
      theme: themeToken(attrs.get('data-theme')),
    }
  } catch {
    return empty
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

const BRAND_STYLE_BLOCK = /<style\b[^>]*\bdata-gz-brand\b[^>]*>([\s\S]*?)<\/style>/iu
const BRAND_IN_COMMENT = /品牌主题\s*(#[0-9a-fA-F]{6})/u
/** 品牌样式块写在页面头部；样式表可能几十 KB，给 256 KiB 足够，也不至于整页读进内存。 */
const BRAND_HEAD_BYTES = 256 * 1024

/**
 * 从品牌主题页面里读回用户当初给的那个色值。
 *
 * `render.mjs` 会先生成 `<style data-gz-brand>/* 品牌主题 #4D6BFE · … *\/…</style>`；
 * 收敛后的 `--accent` 已经不是原色，再拿它当 `--brand` 会二次收敛，所以只认样式块开头
 * 注释里记录的原始品牌色。读不到就返回 null（「做同款」那时保留原来的通用说法）。
 * 返回值一律小写 `#rrggbb`，可直接拼进草稿。
 * @param {string} directory 作品目录
 * @param {string} entry 入口文件（不是 HTML 时直接返回 null）
 */
export function readPageBrand(directory, entry) {
  if (typeof entry !== 'string' || !PAGE_EXTENSIONS.has(extensionOf(entry))) return null
  let handle
  try {
    handle = openSync(join(directory, entry), 'r')
    const buffer = Buffer.alloc(BRAND_HEAD_BYTES)
    const bytes = readSync(handle, buffer, 0, buffer.length, 0)
    const head = buffer.toString('utf8', 0, bytes)
    const block = BRAND_STYLE_BLOCK.exec(head)?.[1] ?? ''
    const match = BRAND_IN_COMMENT.exec(block)
    if (match === null) return null
    const token = match[1].toLowerCase()
    return /^#[0-9a-f]{6}$/u.test(token) ? token : null
  } catch {
    return null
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
  /** 非预览类文件：先收集，等确认「这确实是作品」之后再并进清单（见下面的解释）。 */
  const extras = []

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
    } else if (EXTRA_EXTENSIONS.has(extension)) {
      extras.push({ path: entry.name, stats })
    }
  }

  // 卡片与封面：`cards/output/*.png`（技能写死的位置）。首图优先 xhs-01，其次带 cover 的。
  const cardDir = join(directory, 'cards', 'output')
  const cardNames = listDir(cardDir)
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && IMAGE_EXTENSIONS.has(extensionOf(entry.name)))
    .map((entry) => entry.name)
  for (const cardName of cardNames) add(`cards/output/${cardName}`, statOrNull(join(cardDir, cardName)))

  if (files.length === 0) return null

  // 到这儿才确认「确实有产物」，再把底稿 / 标注 / 字幕这类文件并进清单。
  // 为什么放到最后：只有 `article.md` 或只有 `notes.md` 的目录不该被当成作品
  // （那会把「随便一个放了 markdown 的文件夹」列进作品页）。
  // 它们排在媒体之后，不计入 counts，也不参与入口与封面的选择。
  for (const extra of extras) add(extra.path, extra.stats)

  const covers = cardNames.filter((cardName) => /^wechat-/u.test(cardName))
  const cards = cardNames.filter((cardName) => !/^wechat-/u.test(cardName))
  const cardCover = cardNames.find((cardName) => /^xhs-0?1[-.]/u.test(cardName))
    ?? cardNames.find((cardName) => /cover/u.test(cardName))
    ?? cardNames[0]
  const cover = cardCover === undefined ? image : `cards/output/${cardCover}`
  const kind = video !== null ? 'video' : html !== null ? 'page' : cards.length > 0 || covers.length > 0 ? 'cards' : 'files'
  const entry = html ?? video ?? doc ?? cover ?? files[0].path
  // 「做同款」要沿用这份作品的风格与配色：页面自己记着（data-family / data-theme），
  // 从 HTML 头部读，比在作品目录里另存一份元数据更不容易和实际页面不一致。
  const { style, theme } = readPageTheme(directory, entry)
  // 品牌主题还需要原始品牌色：「做同款」要能写出 --brand，否则只能沿用收敛后的成品色。
  const brand = theme === 'brand' ? readPageBrand(directory, entry) : null

  return {
    id: name,
    name,
    title: workTitle(directory, name),
    kind,
    style,
    theme,
    brand,
    entry,
    cover: cover ?? null,
    files,
    counts: { pages, cards: cards.length, covers: covers.length, videos: video === null ? 0 : 1 },
    history: listWorkSnapshots(directory),
    updatedAt: new Date(newest || statOrNull(directory)?.mtimeMs || Date.now()).toISOString(),
  }
}

/**
 * 「这是技能产出的一份作品」的强判据：删除只认它，不认「目录里有一张图片」。
 *
 * 为什么需要：`describeWork() !== null` 只说明「顶层有一个图片/视频/HTML/PDF 文件」。
 * 用户完全可以把存放位置指到一个已有目录（`~/Desktop`、`~/Documents` 都通过形状校验），
 * 于是里面任意一个带截图或视频的普通文件夹都会被列成「作品」，点删除就整块 rename 进
 * `.trash`——文件没丢，但 `.trash` 没有任何界面入口，用户会当成丢了。
 *
 * 技能每个项目目录都会写 `article.md`；网页作品有入口 HTML；纯卡片作品有
 * `cards/output/*.png`。三者有一个才允许删除，其余目录一律不动。
 * @param {string} directory 作品目录
 */
export function isWorkLike(directory) {
  for (const entry of listDir(directory)) {
    if (entry.name.startsWith('.')) continue
    if (entry.isDirectory()) {
      if (entry.name === 'cards') {
        const outputs = listDir(join(directory, 'cards', 'output'))
        if (outputs.some((card) => card.isFile() && IMAGE_EXTENSIONS.has(extensionOf(card.name)))) return true
      }
      continue
    }
    if (!entry.isFile()) continue
    if (entry.name === 'article.md') return true
    if (PAGE_EXTENSIONS.has(extensionOf(entry.name))) return true
  }
  return false
}

/**
 * 扫描存放位置，返回 { items, total, truncated, allTotal }。
 * 只看一层子目录：一个子目录就是一份作品，根目录下散落的文件不算。
 *
 * `query` 按标题 / 目录名做大小写不敏感的包含匹配；`offset` 从匹配结果里跳过前几条，
 * 一页仍是 MAX_WORKS 条（「加载更多」把 offset 往后推）。`total` 是匹配总数，
 * `allTotal` 是不带搜索时的全部作品数——界面上的「共 N 份 / 找到 N 份」靠它分开说。
 * 不传选项时行为与旧版一致：全部作品按更新时间倒序，取前 MAX_WORKS 条。
 * @param {string} root 存放位置
 * @param {{ query?: string, offset?: number }} [options]
 */
export function scanWorks(root, options = {}) {
  if (!existsSync(root)) return { items: [], total: 0, truncated: false, allTotal: 0 }
  const children = listDir(root)
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .map((entry) => entry.name)
  const works = []
  for (const name of children) {
    const work = describeWork(join(root, name), name)
    if (work === null) continue
    works.push(work)
  }
  // 先按更新时间倒序，再只取前 MAX_WORKS 条：不能按目录名顺序边扫边截断，
  // 否则名字靠前的旧作品会把名字靠后的新作品挤掉。
  works.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  const allTotal = works.length
  const query = typeof options.query === 'string' ? options.query.trim().toLowerCase() : ''
  const matched = query === ''
    ? works
    : works.filter((work) => `${work.title}\n${work.name}`.toLowerCase().includes(query))
  const offset = Number.isInteger(options.offset) && options.offset > 0 ? options.offset : 0
  const total = matched.length
  const limit = Number.isInteger(options.limit) && options.limit > 0
    ? Math.min(options.limit, MAX_WORKS_LIMIT)
    : MAX_WORKS
  const items = matched.slice(offset, offset + limit)
  return { items, total, truncated: offset + items.length < total, allTotal }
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
  // 作品目录必须在存放位置“里面”，不能就是存放位置本身：
  // root 里放一个指向 root 自己的符号链接别名时，realWork === realRoot，
  // 不拒绝的话 `<别名>/任意真实作品文件` 都能被当成合法路径读出来。
  if (realWork === realRoot || !realWork.startsWith(realRoot + sep)) return null
  if (!realTarget.startsWith(realWork + sep)) return null
  const stats = statOrNull(realTarget)
  return stats !== null && stats.isFile() ? { file: realTarget, size: stats.size } : null
}

/**
 * 「删除」一份作品：把项目目录移进 `<存放位置>/.trash/`，而不是删除文件。
 * 作品页只扫一层子目录并跳过点目录，所以移进去就看不到了；用户仍能在文件管理器里找回。
 *
 * 安全：id 必须是单个合法路径段；真实路径必须在存放位置内（挡住指向外部的符号链接）。
 * @param {string} root 存放位置
 * @param {string} id 作品目录名
 * @param {Date} [now] 时间戳（测试注入）
 * @returns {{ trashed: string } | { error: 'bad-id' | 'not-found' | 'trash-failed' | 'rename-failed' }}
 *   `trashed` 是相对存放位置的路径，用 `/` 分隔。
 */
export function trashWork(root, id, now = new Date()) {
  if (!isSafeSegment(id)) return { error: 'bad-id' }
  const directory = join(root, id)
  let realRoot
  let realWork
  try {
    realRoot = realpathSync(root)
    // lstat：目录本身必须是真实目录，不能是指向别处的符号链接（否则会移动链接目标）。
    realWork = lstatSync(directory).isDirectory() ? realpathSync(directory) : null
  } catch {
    return { error: 'not-found' }
  }
  if (realWork === null) return { error: 'not-found' }
  // 作品目录本身必须在存放位置内：root 里放一个指向外部的链接不算一份可删的作品。
  if (realWork === realRoot || !realWork.startsWith(realRoot + sep)) return { error: 'not-found' }
  // 只肯删「作品」：必须出现在作品页（有产物），并且能确认是技能写的项目目录
  // （`article.md` / 入口 HTML / `cards/output` 图片三者之一，见 isWorkLike）。
  // 只是「这个目录里有一张图片」的普通文件夹一律不动。
  if (describeWork(directory, id) === null) return { error: 'not-found' }
  if (!isWorkLike(directory)) return { error: 'not-found' }

  const trash = join(realRoot, TRASH_DIR_NAME)
  let existing = null
  try {
    existing = lstatSync(trash)
  } catch {
    existing = null
  }
  // 预置的 `.trash` 符号链接会把作品移到存放位置之外：拒绝链接，只接受真实目录。
  if (existing !== null && !existing.isDirectory()) return { error: 'trash-failed' }
  try {
    mkdirSync(trash, { recursive: true })
  } catch {
    return { error: 'trash-failed' }
  }
  let realTrash
  try {
    realTrash = realpathSync(trash)
  } catch {
    return { error: 'trash-failed' }
  }
  if (realTrash !== realRoot && !realTrash.startsWith(realRoot + sep)) return { error: 'trash-failed' }

  // 目录名带时间戳：同一份作品删两次（先找回、再删）不会互相覆盖。
  const stamp = now.toISOString().replace(/[:.]/gu, '-')
  let target = join(realTrash, `${stamp}-${id}`)
  for (let suffix = 2; existsSync(target) && suffix < 1000; suffix += 1) {
    target = join(realTrash, `${stamp}-${id}-${suffix}`)
  }
  try {
    renameSync(realWork, target)
  } catch {
    return { error: 'rename-failed' }
  }
  return { trashed: target.slice(realRoot.length + 1).split(sep).join('/') }
}

// ---------------------------------------------------------------- 历史快照

/** 快照目录名：UTC 的 YYYYMMDD-HHmmss，同一秒内再建时加 -2 … -999。 */
const SNAPSHOT_ID = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-(\d{1,3}))?$/u

function parseSnapshotId(id) {
  if (typeof id !== 'string') return null
  const match = SNAPSHOT_ID.exec(id)
  if (match === null) return null
  const [, year, month, day, hour, minute, second, suffix] = match
  const time = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))
  if (!Number.isFinite(time)) return null
  // 回读一遍：20261399-250000 这种不存在的日期不认。
  const date = new Date(time)
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1
    || date.getUTCDate() !== Number(day) || date.getUTCHours() !== Number(hour)
    || date.getUTCMinutes() !== Number(minute) || date.getUTCSeconds() !== Number(second)) return null
  return { createdAt: date.toISOString(), time, order: suffix === undefined ? 1 : Number(suffix) }
}

function snapshotBaseName(now) {
  const iso = now.toISOString()
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`
}

/** 作品自己的快照：只要 { id, createdAt }，按新到旧。读不到 / 被换成了链接都当没有。 */
export function listWorkSnapshots(directory) {
  const history = join(directory, HISTORY_DIR_NAME)
  try {
    if (!lstatSync(history).isDirectory()) return []
  } catch {
    return []
  }
  let entries
  try {
    entries = readdirSync(history, { withFileTypes: true })
  } catch {
    return []
  }
  const items = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const parsed = parseSnapshotId(entry.name)
    if (parsed === null) continue
    items.push({ id: entry.name, createdAt: parsed.createdAt, time: parsed.time, order: parsed.order })
  }
  items.sort((left, right) => right.time - left.time || right.order - left.order)
  return items.map(({ id, createdAt }) => ({ id, createdAt }))
}

/**
 * 给一份作品建快照并（按上限）清掉更早的。
 * 只认存放位置里的真实作品目录；`filter` 会排掉 `.history` 自己与所有符号链接，
 * 免得把链接目标复制进来或在删除当前内容时跟着链接跑到外面。
 * @returns {{ snapshot: { id: string, createdAt: string }, history: { id: string, createdAt: string }[] } | { error: string }}
 */
export async function createWorkSnapshot(root, id, now = new Date(), keep = MAX_SNAPSHOTS) {
  const resolved = await realWorkDirectory(root, id)
  if (resolved.error !== undefined) return resolved
  return withWorkLock(resolved.directory, async () => {
    const made = await takeSnapshot(resolved.directory, now)
    if (made.error !== undefined) return made
    // 刚建好的这份不能被裁剪掉：系统时钟回拨时它可能反而排在最旧的位置。
    await pruneSnapshots(resolved.directory, keep, [made.snapshot.id])
    return { snapshot: { id: made.snapshot.id, createdAt: made.snapshot.createdAt }, history: listWorkSnapshots(resolved.directory) }
  })
}

/**
 * 恢复到某个快照。恢复前先把当前状态也存一份（「恢复前」这份以后也能再回去），
 * 因此恢复本身也是可逆的。快照或恢复失败时尽量回滚到恢复前的状态。
 * @returns {{ restored: string, snapshot: object, history: object[] } | { error: string }}
 */
export async function restoreWorkSnapshot(root, id, snapshotId, now = new Date(), keep = MAX_SNAPSHOTS) {
  const resolved = await realWorkDirectory(root, id)
  if (resolved.error !== undefined) return resolved
  if (parseSnapshotId(snapshotId) === null) return { error: 'bad-snapshot' }
  const directory = resolved.directory
  return withWorkLock(directory, async () => {
    const history = join(directory, HISTORY_DIR_NAME)
    let source
    try {
      if (!(await lstatAsync(history)).isDirectory()) return { error: 'not-found' }
      const candidate = join(history, snapshotId)
      if (!(await lstatAsync(candidate)).isDirectory()) return { error: 'not-found' }
      source = await realpathAsync(candidate)
      const realHistory = await realpathAsync(history)
      if (source === realHistory || !source.startsWith(realHistory + sep)) return { error: 'not-found' }
      // 崩溃 / 复制中途失败可能留下空或残缺目录：恢复前先确认它仍是一份能立住的作品。
      if (!isWorkLike(source)) return { error: 'bad-snapshot' }
    } catch {
      return { error: 'not-found' }
    }

    const before = await takeSnapshot(directory, now)
    if (before.error !== undefined) return before
    try {
      await clearWorkExceptHistory(directory)
      await copySnapshotInto(source, directory)
    } catch {
      try {
        await clearWorkExceptHistory(directory)
        await copySnapshotInto(join(history, before.snapshot.id), directory)
      } catch {
        // 回滚也失败时至少快照都还在 .history 里；调用方会收到 restore-failed。
      }
      return { error: 'restore-failed' }
    }
    // 恢复前备份与刚恢复的这份都保留，其余按上限淘汰；时钟回拨时也不会删掉这两份。
    await pruneSnapshots(directory, keep, [before.snapshot.id, snapshotId])
    return {
      restored: snapshotId,
      snapshot: { id: before.snapshot.id, createdAt: before.snapshot.createdAt },
      history: listWorkSnapshots(directory),
    }
  })
}

async function realWorkDirectory(root, id) {
  if (!isSafeSegment(id)) return { error: 'bad-id' }
  let realRoot
  let realWork
  try {
    realRoot = await realpathAsync(root)
    if (!(await lstatAsync(join(root, id))).isDirectory()) return { error: 'not-found' }
    realWork = await realpathAsync(join(root, id))
  } catch {
    return { error: 'not-found' }
  }
  if (realWork === realRoot || !realWork.startsWith(realRoot + sep)) return { error: 'not-found' }
  if (!isWorkLike(realWork)) return { error: 'not-found' }
  return { directory: realWork }
}

async function historyDirectory(directory, create) {
  const history = join(directory, HISTORY_DIR_NAME)
  let stats = null
  try {
    stats = await lstatAsync(history)
  } catch {
    stats = null
  }
  if (stats !== null) {
    if (!stats.isDirectory()) return null
  } else {
    if (!create) return null
    try {
      await mkdirAsync(history)
    } catch (error) {
      // 另一个进程可能刚建好（进程内已由 withWorkLock 串行）：EEXIST 时再确认它确实是目录。
      if (error?.code !== 'EEXIST') return null
      try {
        if (!(await lstatAsync(history)).isDirectory()) return null
      } catch {
        return null
      }
    }
  }
  try {
    const realWork = await realpathAsync(directory)
    const realHistory = await realpathAsync(history)
    return realHistory.startsWith(realWork + sep) ? history : null
  } catch {
    return null
  }
}

async function takeSnapshot(directory, now) {
  const history = await historyDirectory(directory, true)
  if (history === null) return { error: 'snapshot-failed' }
  const base = snapshotBaseName(now)
  // 先复制到不匹配快照名的临时目录，确认完整后再 rename 成正式快照名：
  // 不会把空/半成品目录当成历史版本列出来，也不会在崩溃时留下“有效”的残缺快照。
  const staging = join(history, `.tmp-${base}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
  try {
    await mkdirAsync(staging)
  } catch {
    return { error: 'snapshot-failed' }
  }
  const clean = async () => {
    try {
      await rmAsync(staging, { recursive: true, force: true })
    } catch {
      // 临时目录清不掉不影响“快照失败”的结论
    }
  }
  try {
    await copySnapshotEntries(directory, staging, { allowHistory: false })
    if (!isWorkLike(staging)) {
      await clean()
      return { error: 'snapshot-failed' }
    }
  } catch {
    await clean()
    return { error: 'snapshot-failed' }
  }
  for (let suffix = 1; suffix <= 999; suffix += 1) {
    const id = suffix === 1 ? base : `${base}-${suffix}`
    const candidate = join(history, id)
    try {
      await renameAsync(staging, candidate)
      const parsed = parseSnapshotId(id)
      return { snapshot: { id, createdAt: parsed.createdAt, time: parsed.time, order: parsed.order } }
    } catch (error) {
      // 只有目标已被占用才换后缀；权限等其它失败直接收手。
      let occupied = false
      try {
        await lstatAsync(candidate)
        occupied = true
      } catch {
        occupied = false
      }
      if (!occupied || error?.code === 'EACCES') break
    }
  }
  await clean()
  return { error: 'snapshot-failed' }
}

async function pruneSnapshots(directory, keep, protect = []) {
  if (!Number.isInteger(keep) || keep < 1) return
  const history = join(directory, HISTORY_DIR_NAME)
  let entries
  try {
    entries = await readdirAsync(history, { withFileTypes: true })
  } catch {
    return
  }
  const snapshots = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const parsed = parseSnapshotId(entry.name)
    if (parsed !== null) snapshots.push({ id: entry.name, ...parsed })
  }
  snapshots.sort((left, right) => right.time - left.time || right.order - left.order)
  const protectedIds = new Set(Array.isArray(protect) ? protect : [])
  let remaining = snapshots.length
  // 从最旧的一份开始删；受保护的（本次新建 / 恢复前备份 / 刚恢复的）跳过，直到不超上限。
  for (const snapshot of [...snapshots].reverse()) {
    if (remaining <= keep) break
    if (protectedIds.has(snapshot.id)) continue
    try {
      await rmAsync(join(history, snapshot.id), { recursive: true, force: true })
      remaining -= 1
    } catch {
      // 清不掉的旧快照留到下次，不打断本次操作
    }
  }
}

async function clearWorkExceptHistory(directory) {
  for (const entry of await readdirAsync(directory, { withFileTypes: true })) {
    if (entry.name === HISTORY_DIR_NAME) continue
    await rmAsync(join(directory, entry.name), { recursive: true, force: true })
  }
}

async function copySnapshotInto(source, directory) {
  await copySnapshotEntries(source, directory, { allowHistory: false })
}

/**
 * 把 from 里的内容拷贝进已存在的 to。不用 `cpSync(from, to)` 整体复制：
 * 快照的 to 就在 from/.history 里面，Node 的 cpSync 会以「目标在源目录内」拒绝。
 * 只复制允许的普通条目，跳过符号链接与 `.history`（除非显式允许）。
 */
async function copyEntry(source, target) {
  // 每一条都用异步 lstat 确认类型：符号链接跳过；读取失败直接抛错，不悄悄少复制文件。
  const stats = await lstatAsync(source)
  if (stats.isSymbolicLink()) return
  if (stats.isFile()) {
    await cpAsync(source, target, { preserveTimestamps: true })
    return
  }
  if (!stats.isDirectory()) return
  await mkdirAsync(target, { recursive: true })
  for (const entry of await readdirAsync(source, { withFileTypes: true })) {
    await copyEntry(join(source, entry.name), join(target, entry.name))
  }
}

async function copySnapshotEntries(from, to, { allowHistory }) {
  for (const entry of await readdirAsync(from, { withFileTypes: true })) {
    if (!allowHistory && entry.name === HISTORY_DIR_NAME) continue
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    await copyEntry(source, target)
  }
}
