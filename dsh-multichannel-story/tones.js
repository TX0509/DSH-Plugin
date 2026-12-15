/**
 * dsh-multichannel-story — 文字语气库（Host 半区，纯 Node、零依赖）。
 *
 * 「语气」与「写作方式」是两条正交的轴，别混：
 *   - 写作方式（client.js 的 WRITERS）选的是**写作技能**，带来人格、赛道与结构；
 *   - 语气选的是**同一个人怎么说话**：句长、用词、段首段尾、什么话不说。
 * 所以这里不复制任何技能的口吻，只提供一份短的、可判定的语气规范。
 *
 * 两类条目：
 *   1. 内置（`tones.builtin.json`，随包分发、只读）——文案是原创的，不抄任何现成风格库；
 *   2. 个人（`$DSH_HOME/multichannel-story/tones.json`，自建、可改可删）。
 * 读写口把两类合成一份给客户端，客户端只管渲染，不各自维护一份清单。
 *
 * 会写磁盘的只有一处：个人语气库那个文件（0600、临时名 + rename 原子替换）。
 * 内置文件只读——它是包里的文件，运行时改它会在升级重装时丢掉，也会让 MANIFEST 失配。
 */

import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultDshHome } from './works.js'

/** 内置语气：随包分发，改它要跟着重算 MANIFEST（见 scripts/sync-assets.mjs）。 */
export const BUILTIN_FILE = 'tones.builtin.json'

/** 个人语气：`$DSH_HOME/multichannel-story/tones.json`。 */
export const PERSONAL_FILE = 'tones.json'

/**
 * **创建**上限。
 * 语气库是「你常用的几种说法」，不是素材仓库：40 条已经远超任何人的实际用量。
 *
 * 注意它只管「新建」这一件事：读侧**不按它截断**。手改过、从别处导入来的文件可能有第 41 条，
 * 按条数截断会让第 41 条在界面上消失，而下一次保存/删除又只回写截断后的数组——
 * 等于把用户的内容悄悄删掉。所以超量的文件照原样列出来，只挡住新建。
 */
export const MAX_PERSONAL_TONES = 40

/**
 * 文件里最多认多少条。
 *
 * 这是**防畸形**的硬上限，不是产品限制：超过它的文件按「读不出来」处理（见 fileError），
 * 既不截断显示、也不允许写回。这样即使文件被别的东西写坏，也不会因为一次保存把它压成 200 条。
 */
export const MAX_STORE_ENTRIES = 200

/**
 * 个人库文件的大小上限（4 MiB）。
 *
 * 正常上限是 200 × 2000 字符，约 1.3 MB；超过 4 MiB 只可能是被写坏、或被塞了别的东西。
 * 同样按「读不出来」处理：宁可整份不显示，也不截断后写回。
 */
export const MAX_FILE_BYTES = 4 * 1024 * 1024

/** 字段上限。body 的下限不是摆设：太短的「語氣规范」只剩一句口号，写出来的东西和没选一样。 */
export const NAME_MAX = 40
export const HINT_MAX = 120
export const BODY_MIN = 80
export const BODY_MAX = 2000

/** 内置 id 由包内文件决定；个人 id 一律带 `p-` 前缀，从命名空间上就不可能撞上内置。 */
const PERSONAL_ID = /^p-[a-z0-9]{8}$/u

const builtinDirectory = dirname(fileURLToPath(import.meta.url))

/**
 * 控制字符（含 U+0000–U+001F、U+007F）与换行以外的空白：写进草稿会被模型当成排版去执行。
 *
 * 必须带 `g`：少了它 `.replace()` 只删掉**第一个**控制字符，其余原样留在 name / body 里
 * （不是安全问题，但「清洗过」这句话就成了假的）。
 */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu

/**
 * 单行字段（name / hint）的清洗：折叠空白、去掉控制字符与两侧空格。
 * 不做长度截断——超长由 validator 报错，静默截断会让用户以为自己写的就是那样。
 * @param {unknown} value
 * @returns {string}
 */
function oneLine(value) {
  if (typeof value !== 'string') return ''
  return value.replace(CONTROL, '').replace(/\s+/gu, ' ').trim()
}

/**
 * 正文（body）的清洗：保留换行与 Markdown 结构，只去掉控制字符。
 * 不做 Markdown 渲染，也不吃掉 `## ` —— 用户看到的就是将来喂给模型的原文。
 * @param {unknown} value
 * @returns {string}
 */
function bodyText(value) {
  if (typeof value !== 'string') return ''
  return value.replace(CONTROL, '').replace(/\r\n/gu, '\n').replace(/\r/gu, '\n').trim()
}

/**
 * 中英双语叶子：内置条目用它，个人条目是单个字符串。
 * 客户端 `text()` 两种都认，所以这里不必把个人条目补成双语。
 * @param {unknown} value
 * @returns {string | { zh: string, en: string }}
 */
function bilingual(value) {
  if (typeof value === 'string') return oneLine(value)
  if (value === null || typeof value !== 'object') return ''
  const zh = oneLine(value.zh)
  const en = oneLine(value.en)
  // 中文是成品语言，缺中文就不成立；英文缺失退化成中文，不画一个空标签。
  if (zh === '') return en
  return en === '' ? zh : { zh, en }
}

/** 双语叶子在长度校验里的长度：两侧都查，避免英文超长却按中文放行。 */
const leafLength = (leaf, max) => {
  if (typeof leaf === 'string') return leaf.length <= max
  return leaf.zh.length <= max && leaf.en.length <= max
}

/**
 * 名称 / 说明这类短字段的合法性：必须**有内容**（中文或英文至少一侧），
 * 且每一侧都不超上限。单一语言是合法状态——`bilingual()` 会把它退化成字符串。
 */
const leafFilled = (leaf) => (typeof leaf === 'string' ? leaf !== '' : leaf.zh !== '' || leaf.en !== '')

/**
 * 校验一条**内置**条目。包内文件是我们自己写的，但升级、手改、半截合并都可能让它坏掉，
 * 坏一条就丢一条，不能让整份语气库变成 500。
 * @param {unknown} entry
 * @returns {{ id: string, name: object, hint: object, body: string } | null}
 */
function readBuiltin(entry) {
  if (entry === null || typeof entry !== 'object') return null
  const id = oneLine(entry.id)
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/u.test(id) || id.startsWith('p-')) return null
  const name = bilingual(entry.name)
  const hint = bilingual(entry.hint)
  const body = bodyText(entry.body)
  if (!leafFilled(name) || !leafLength(name, NAME_MAX)) return null
  if (!leafFilled(hint) || !leafLength(hint, HINT_MAX)) return null
  // 正文长度约束对内置同样适用：它会被整段写进草稿，也会随 GET 一起发出去。
  // 只在这里放行「任意长」，`MAX_PERSONAL_TONES` 注释里那句「上限就是尺寸闸门」就成了假话。
  if (body.length < BODY_MIN || body.length > BODY_MAX) return null
  return { id, name, hint, body }
}

/**
 * 读内置语气库。文件缺失、坏 JSON、结构不对都返回空数组：语气库是增强项，
 * 读不到时界面少一组选项，不该让工作台起不来。
 * @param {string} [directory] 包目录，测试时注入
 * @returns {{ id: string, name: object, hint: object, body: string, builtIn: true }[]}
 */
export function loadBuiltinTones(directory = builtinDirectory) {
  let raw
  try {
    raw = readFileSync(join(directory, BUILTIN_FILE), 'utf8')
  } catch {
    return []
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const seen = new Set()
  const tones = []
  for (const entry of parsed) {
    const tone = readBuiltin(entry)
    // 重复 id 只留第一条：客户端按 id 选中、按 id 写进草稿，两条同 id 会选中一个、写进另一个。
    if (tone === null || seen.has(tone.id)) continue
    seen.add(tone.id)
    tones.push({ ...tone, builtIn: true })
  }
  return tones
}

/**
 * 校验**个人**条目的可写字段。id 由 store 分配，这里只收 name / hint / body。
 * @param {unknown} raw
 * @returns {{ tone: { name: string, hint: string, body: string } } | { error: string }}
 */
export function validateToneInput(raw) {
  if (raw === null || typeof raw !== 'object') return { error: 'bad-request' }
  const name = oneLine(raw.name)
  const hint = oneLine(raw.hint)
  const body = bodyText(raw.body)
  if (name === '') return { error: 'bad-name' }
  if (name.length > NAME_MAX) return { error: 'name-too-long' }
  if (hint.length > HINT_MAX) return { error: 'hint-too-long' }
  if (body === '') return { error: 'bad-body' }
  if (body.length < BODY_MIN) return { error: 'body-too-short' }
  if (body.length > BODY_MAX) return { error: 'body-too-long' }
  return { tone: { name, hint, body } }
}

/**
 * 个人条目的 id 生成：`p-` + 8 位小写十六进制。
 *
 * 用 `randomUUID` 的前 8 位（Node 内置，零依赖）：`Math.random` 在极端情况下会撞，
 * 而 id 撞了就意味着「选中一条、保存到另一条」，不值得省这一行。
 */
function newId(existing) {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const id = `p-${randomUUID().replace(/-/gu, '').slice(0, 8)}`
    if (!existing.has(id)) return id
  }
  // 32 次都撞上（实际上不可能）：退回时间戳，仍然保持 `p-` 前缀的合法形状。
  return `p-${Date.now().toString(16).slice(-8)}`
}

/**
 * 语气库读写口。传入 `dshHome` / `builtinDir` 便于测试，不给就用真实位置。
 *
 * `beforeWrite` 也是测试用（见 `commit`）：单测没法在同一线程里把读写拆开，
 * 只能靠它在写盘前制造一次「别人刚改过文件」。
 * @param {{ dshHome?: string, builtinDir?: string, beforeWrite?: (file: string) => void }} [options]
 */
export function createToneStore({ dshHome = defaultDshHome(), builtinDir = builtinDirectory, beforeWrite = null } = {}) {
  const directory = join(dshHome, 'multichannel-story')
  const file = join(directory, PERSONAL_FILE)

  /**
   * 读**原始**文件内容，不做任何裁剪。
   *
   * 三种结果：
   *   - `{ envelope: null, entries: [], stamp: null }`：文件不存在（还没建过）或空文件 —— 空库，不是错误；
   *   - `{ envelope, entries, stamp }`：解析成功的原始数组，**逐条原样保留**，包括我们认不出来的那些；
   *     `envelope` 是整个 JSON 对象（写回时要原样带上我们不认识的顶层键），
   *     `stamp` 是读那一刻的文件指纹（并发写检测用，见 `unchanged`）。
   *   - `{ error }`：读不出来（超大 / 坏 JSON / 结构不对 / 条数超硬上限）。
   *
   * 第三种一律**不允许写回**：看不见内容却拿空数组去覆盖，就是删库。
   * @returns {{ envelope: object | null, entries: unknown[], stamp: object | null } | { error: string }}
   */
  const readRaw = () => {
    let stats
    try {
      stats = statSync(file)
    } catch (cause) {
      // 只有「真的没有这个文件 / 父路径不是目录」才算空库。
      // 权限不足、符号链接成环、IO 错误这些**不能**当成空库：那会让下一次保存
      // 以「空库」为底写回去，等于把用户的文件换成一份空清单。
      const code = String(cause?.code ?? '')
      return code === 'ENOENT' || code === 'ENOTDIR'
        ? { envelope: null, entries: [], stamp: null }
        : { error: 'file-unreadable' }
    }
    // 空文件（上次写到一半留下的、或被 touch 出来的）没有内容可丢，当空库处理。
    // 注意它仍然要带上 stamp：文件是存在的，`stamp === null` 只表示「读的时候没有这个文件」。
    if (stats.size === 0) {
      return {
        envelope: null,
        entries: [],
        stamp: { ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs },
      }
    }
    if (stats.size > MAX_FILE_BYTES) return { error: 'file-too-large' }
    let raw
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      return { error: 'file-unreadable' }
    }
    // BOM：Windows 记事本、部分编辑器另存时会写 U+FEFF，`JSON.parse` 直接抛。
    // 不剥它的话，一个合法的语气库会永久变成「读不出来也写不进去」，而界面只会
    // 建议用户把文件删掉——那正好是丢数据的路子。
    let parsed
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/u, ''))
    } catch {
      return { error: 'file-unreadable' }
    }
    const entries = Array.isArray(parsed?.tones) ? parsed.tones : null
    if (entries === null) return { error: 'file-unreadable' }
    if (entries.length > MAX_STORE_ENTRIES) return { error: 'file-too-large' }
    return {
      envelope: parsed,
      entries,
      stamp: { ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs },
    }
  }

  /**
   * 文件在这之后有没有被别人改过。
   *
   * 语气库是「读整份、改一条、写整份」，中间没有锁。同一台机器上 Web 与 Desktop
   * 共用同一个 `$DSH_HOME`，两边同时保存时后写的那份会把先写的那条覆盖掉。
   * 写之前比一次指纹（inode + 大小 + mtime），不一致就拒绝写、让客户端重读后重试。
   *
   * 这不是锁：两边恰好同时通过检查时仍可能互相覆盖，只是把窗口从「一整次保存」
   * 缩到「检查到 rename 之间」。FAT / 部分网络盘上 inode 恒为 0、mtime 粒度又粗，
   * 同尺寸的原地改写也可能漏检——真要做到无竞争得上锁文件，这里只求挡住常见的跨端同时保存。
   *
   * `stamp === null` 表示读的时候文件不存在：现在存在了就算被别人建过。
   * @param {{ ino: number, size: number, mtimeMs: number } | null} stamp
   * @returns {boolean}
   */
  const unchanged = (stamp) => {
    let stats
    try {
      stats = statSync(file)
    } catch (cause) {
      const code = String(cause?.code ?? '')
      // 读的时候也没有 → 没人改过；读的时候有、现在没了 → 被删了，算改动。
      return code === 'ENOENT' || code === 'ENOTDIR' ? stamp === null : false
    }
    if (stamp === null) return false
    return stats.ino === stamp.ino && stats.size === stamp.size && stats.mtimeMs === stamp.mtimeMs
  }

  /**
   * 把原始条目投影成界面要的形状。
   *
   * 认不出来的条目**跳过，但保留在 raw 里**：界面上不显示，写回时原样带回去。
   * 所以「有一条格式不对」不会在下次保存时被悄悄删掉——这是上一版最危险的地方
   * （读侧丢一条 + 写回只写读到的那些 = 永久删除）。
   * @param {unknown[]} entries
   * @returns {{ tones: object[], positions: Map<string, number>, dropped: number }}
   */
  const project = (entries) => {
    const tones = []
    const positions = new Map()
    const seen = new Set()
    let dropped = 0
    entries.forEach((entry, index) => {
      if (entry === null || typeof entry !== 'object') {
        dropped += 1
        return
      }
      const id = typeof entry.id === 'string' ? entry.id.trim() : ''
      // 重复 id 也只投影第一条：两条同 id 会「选中一个、写进另一个」，但两条都留在 raw 里。
      if (!PERSONAL_ID.test(id) || seen.has(id)) {
        dropped += 1
        return
      }
      const checked = validateToneInput(entry)
      if (checked.error !== undefined) {
        dropped += 1
        return
      }
      seen.add(id)
      positions.set(id, index)
      tones.push({
        id,
        name: checked.tone.name,
        hint: checked.tone.hint,
        body: checked.tone.body,
        builtIn: false,
        updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : '',
      })
    })
    return { tones, positions, dropped }
  }

  /**
   * 原子写回：临时名带 pid + 随机后缀，用 `wx` 打开（目标已存在就失败，符号链接也替换不到），
   * 先 fsync 再 rename——中途失败不会留下一个空文件把用户的语气库清空。
   *
   * 信封里我们不认识的顶层键要原样带回去：今天是 `version`，明天可能是迁移标记或墓碑字段；
   * 每次写回都重建 `{ version: 1, tones }` 等于把未来版本写下的信息静默抹掉。
   *
   * @param {object | null} envelope readRaw 读到的整个 JSON 对象
   * @param {unknown[]} entries 完整原始数组
   * @returns {{ error: string } | undefined} 序列化后超字节上限时返回错误（此时磁盘不会被改动）
   */
  const writeRaw = (envelope, entries) => {
    const payload = {
      ...(envelope !== null && typeof envelope === 'object' && !Array.isArray(envelope) ? envelope : {}),
      tones: entries,
    }
    if (!('version' in payload)) payload.version = 1
    const serialized = `${JSON.stringify(payload, null, 2)}\n`
    // 检查的是落盘后的 UTF-8 字节数（与 readRaw 的 stats.size 同一把尺子），不是字符数：
    // 中文一个字 3 字节，按字符数放行会写出一个 readRaw 判为 file-too-large 的文件，整库自锁。
    // 必须在 mkdir / 建临时文件 / rename 之前拦下，超限时磁盘一个字节都不改。
    if (Buffer.byteLength(serialized, 'utf8') > MAX_FILE_BYTES) return { error: 'file-too-large' }
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}-${Math.random().toString(36).slice(2, 10)}`
    let handle
    try {
      handle = openSync(tmp, 'wx', 0o600)
      try {
        writeSync(handle, serialized)
        fsyncSync(handle)
      } finally {
        closeSync(handle)
        handle = undefined
      }
      renameSync(tmp, file)
    } catch (error) {
      // 失败（ENOSPC、权限、被抢占的临时名）时不留半截文件：
      // 不然每失败一次就在用户目录里积一份含正文的残片。
      if (handle !== undefined) {
        try {
          closeSync(handle)
        } catch {
          // 已经关了
        }
      }
      try {
        unlinkSync(tmp)
      } catch {
        // 临时文件可能根本没建起来
      }
      throw error
    }
    // rename 之后 fsync 目录，让「文件已经在那儿」这件事也落到盘上（崩溃后不会回退成旧版本）。
    // Windows 不允许 open 目录，失败就算了：那里 rename 本身已是原子的。
    try {
      const dir = openSync(directory, 'r')
      try {
        fsyncSync(dir)
      } finally {
        closeSync(dir)
      }
    } catch {
      // 平台不支持目录 fsync
    }
    return undefined
  }

  /**
   * 合成一份给客户端的清单。
   *
   * `dropped` 是「文件里有、但显示不出来」的条数：它只是提示，不是数据丢失——
   * 那些条目还在文件里，下一次写回会原样带上。
   */
  const list = () => {
    const builtin = loadBuiltinTones(builtinDir)
    const raw = readRaw()
    if (raw.error !== undefined) return { builtin, personal: [], error: raw.error }
    const { tones, dropped } = project(raw.entries)
    return dropped > 0 ? { builtin, personal: tones, dropped } : { builtin, personal: tones }
  }

  /**
   * 落盘前的一次提交：先比指纹，再写。
   *
   * `beforeWrite` 是**测试用**的钩子（和 `builtinDir` 同一类）：单测没法在同一线程里
   * 把「读」与「写」拆开，只能用它在写之前去改一下磁盘，证明并发改动会被挡下。
   * @param {{ envelope: object | null, stamp: object | null }} raw
   * @param {unknown[]} entries
   * @returns {{ error: string } | undefined}
   */
  const commit = (raw, entries) => {
    if (typeof beforeWrite === 'function') beforeWrite(file)
    if (!unchanged(raw.stamp)) return { error: 'conflict' }
    return writeRaw(raw.envelope, entries)
  }

  /**
   * 新建或更新一条个人语气。
   * `id` 为空 = 新建；给了就必须是已存在的个人条目（改内置一律拒绝——
   * 内置在包里，改完升级就丢，所以界面上应该走「另存为我的」）。
   *
   * 写回的是**完整原始数组**：只替换/追加我们拥有的那一条，认不出来的条目原样保留。
   * @param {{ id?: string, name?: unknown, hint?: unknown, body?: unknown }} input
   */
  const save = (input) => {
    const rawInput = input ?? {}
    const id = typeof rawInput.id === 'string' ? rawInput.id.trim() : ''
    const checked = validateToneInput(rawInput)
    if (checked.error !== undefined) return { error: checked.error }
    const raw = readRaw()
    if (raw.error !== undefined) return { error: raw.error }
    const { tones, positions } = project(raw.entries)
    const updatedAt = new Date().toISOString()
    if (id === '') {
      // 硬上限按文件里的**原始条数**算（包括界面上认不出来的那些）：到了 MAX_STORE_ENTRIES
      // 还追加，就会写出第 201 条，下一次 readRaw 直接判 file-too-large，整库自锁。
      if (raw.entries.length >= MAX_STORE_ENTRIES) return { error: 'file-too-large' }
      // 上限管的是「新建」：文件里原本就超量时，用户仍然可以删掉，只是不能再加。
      if (tones.length >= MAX_PERSONAL_TONES) return { error: 'too-many' }
      // 认不出来（dropped）但 id 形状合法的条目也在文件里，一起算进已用 id：
      // 否则新 id 可能撞上一条界面上看不见的条目。
      const used = new Set(raw.entries.map((entry) => (typeof entry?.id === 'string' ? entry.id.trim() : '')))
      const next = { id: newId(used), ...checked.tone, updatedAt }
      const failure = commit(raw, [...raw.entries, next])
      return failure ?? { tone: next, ...list() }
    }
    if (!PERSONAL_ID.test(id)) return { error: 'bad-id' }
    const index = positions.get(id)
    if (index === undefined) return { error: 'not-found' }
    // 显式构造，不 spread 原条目：`project()` 会给每条补一个 `builtIn: false` 之类的展示字段，
    // spread 会把它写进用户的文件（上一版就这样把派生字段落了盘）。
    const next = { id, ...checked.tone, updatedAt }
    const entries = raw.entries.slice()
    entries[index] = next
    const failure = commit(raw, entries)
    return failure ?? { tone: next, ...list() }
  }

  /**
   * 删除一条个人语气。内置条目不可删（不在这个文件里，也就删不到）。
   * 同样只从原始数组里摘掉这一条，其余原样写回。
   * @param {string} id
   */
  const remove = (id) => {
    const target = typeof id === 'string' ? id.trim() : ''
    if (!PERSONAL_ID.test(target)) return { error: 'bad-id' }
    const raw = readRaw()
    if (raw.error !== undefined) return { error: raw.error }
    const { positions } = project(raw.entries)
    const index = positions.get(target)
    if (index === undefined) return { error: 'not-found' }
    const entries = raw.entries.slice()
    entries.splice(index, 1)
    const failure = commit(raw, entries)
    return failure ?? { removed: target, ...list() }
  }

  return { list, save, remove, directory, file }
}

/** 供测试断言用：内置文件绝对路径。 */
export const builtinTonesPath = (directory = builtinDirectory) => resolve(directory, BUILTIN_FILE)
