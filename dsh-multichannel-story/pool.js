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

import { createHash, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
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

/**
 * 严格 kebab 名：DSH 技能注册表只接受这种形状，新拷进池子的目录名也必须过这一关。
 * 旧版本写进池子的目录名可能带尾随 / 连续连字符，读取时另用 LEGACY_NAME_PATTERN 兼容。
 */
export const POOL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

/** 旧版本允许的池内目录名（只读兼容、清理与报错用，不再用于新建）。 */
const LEGACY_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/u

/**
 * 登记表旁的跨进程互斥锁与等待上限：读改写 MANIFEST 时持有，写完 / 出错都释放。
 * 锁本身是一个带完整 owner JSON 的硬链接文件（见 acquireManifestLock）；损坏 / 空锁的
 * 恢复宽限必须明显小于等待超时，否则空锁会一直等到超时。
 */
const MANIFEST_LOCK = `${POOL_MANIFEST}.lock`
const LOCK_TIMEOUT_MS = 15_000
const LOCK_EMPTY_GRACE_MS = 1_000
const LOCK_RETRY_MAX_MS = 40
const lockSleeper = new Int32Array(new SharedArrayBuffer(4))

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

/** 普通对象：拒绝 null / 数组 / 标量；JSON 解析产物只可能是普通对象或数组。 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** 原型键：写进普通对象时走 `__proto__` setter / 读时撞到继承成员，全部拒绝。 */
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key)

/** 只写 own property：即使 key 是 `__proto__` 也不会改对象原型（正常路径已提前拒绝）。 */
function setOwn(object, key, value) {
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true })
}

function isSafePoolId(value, pattern) {
  return typeof value === 'string' && !RESERVED_KEYS.has(value) && pattern.test(value)
}

/**
 * 读并校验登记表。
 *
 * 返回值区分「没有登记表 / 合法」与「登记表损坏」：
 *   - `ok: true`：没有文件（空表）或内容合法；
 *   - `ok: false`：读不了、JSON 坏了、顶层 / `skills` 不是普通对象、某条 record 不是普通对象、
 *     或出现原型键。此时 `manifest` 仍尽量带着合法条目给只读界面用，但写路径必须拒绝写回，
 *     绝不能把损坏的表静默替换成空表再覆盖，丢掉用户还能手工恢复的内容。
 *
 * 空表 / 读坏时的 read-only 视图始终是全新 `{ skills: {} }`，不共享任何外部对象。
 */
function loadManifest(dshHome = defaultDshHome()) {
  const file = join(poolRoot(dshHome), POOL_MANIFEST)
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, exists: false, manifest: { skills: {} } }
    return { ok: false, error: 'manifest-unreadable', manifest: { skills: {} } }
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, error: 'manifest-corrupt', manifest: { skills: {} } }
  }
  if (!isPlainObject(raw) || !hasOwn(raw, 'skills') || !isPlainObject(raw.skills)) {
    return { ok: false, error: 'manifest-corrupt', manifest: { skills: {} } }
  }
  let corrupt = false
  const manifest = {}
  for (const key of Object.keys(raw)) {
    if (key === 'skills') continue
    if (RESERVED_KEYS.has(key)) {
      corrupt = true
      continue
    }
    setOwn(manifest, key, raw[key])
  }
  const skills = {}
  for (const key of Object.keys(raw.skills)) {
    const record = raw.skills[key]
    if (RESERVED_KEYS.has(key) || !LEGACY_NAME_PATTERN.test(key) || !isPlainObject(record)) {
      corrupt = true
      continue
    }
    setOwn(skills, key, record)
  }
  setOwn(manifest, 'skills', skills)
  return corrupt
    ? { ok: false, error: 'manifest-corrupt', manifest }
    : { ok: true, exists: true, manifest }
}

/**
 * 读登记表（只读、永不抛错）：没有、读坏或形状不对都回合法条目组成的新表。
 * 写路径不走这个宽松入口，而是用 loadManifest 的 `ok` 判断是否拒绝覆盖损坏的表。
 */
export function readManifest(dshHome = defaultDshHome()) {
  return loadManifest(dshHome).manifest
}

/** 同步小睡：锁被别的进程占着时让出 CPU，等下一次尝试。 */
function sleepSync(ms) {
  Atomics.wait(lockSleeper, 0, 0, ms)
}

/** 持锁 pid 是否还活着；EPERM（活着但没权限发信号）也算活着。 */
function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // 只有权限不足能证明进程还在；ESRCH / EINVAL / 超出范围都说明查不到这个 pid。
    return error?.code === 'EPERM' || error?.code === 'EACCES'
  }
}

/** 解析锁里的 owner：新协议是完整 JSON（pid + token），兼容旧协议的 `<pid>-...` 文本。 */
function parseLockOwner(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return null
  if (text.startsWith('{')) {
    try {
      const data = JSON.parse(text)
      if (isPlainObject(data) && typeof data.token === 'string' && data.token !== ''
        && Number.isInteger(data.pid) && data.pid > 0) {
        return { pid: data.pid, token: data.token, legacy: false }
      }
    } catch {
      // 半截 JSON / 坏锁：按损坏锁走宽限回收。
    }
    return null
  }
  const match = /^(\d+)-/u.exec(text)
  if (match === null) return null
  const pid = Number(match[1])
  return Number.isInteger(pid) && pid > 0 ? { pid, token: null, legacy: true } : null
}

/**
 * 看锁路径当前是什么。锁路径在正常协议里是一个普通文件（完整 owner JSON）；
 * 也兼容目录型锁（例如外部用 `mkdir <lock>` + `owner.json` 留下的旧锁）。
 * `lstatSync` 的 ENOENT 表示锁已经不在：返回 exists:false，让调用方重试，
 * 绝不能把 ENOENT 当成「陈旧」后盲目删路径（可能误删别人刚拿到的新锁）。
 */
function lockSnapshot(lockPath) {
  let stats
  try {
    stats = lstatSync(lockPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false }
    throw error
  }
  let raw = ''
  if (stats.isDirectory()) {
    try {
      raw = readFileSync(join(lockPath, 'owner.json'), 'utf8')
    } catch {
      raw = ''
    }
  } else if (stats.isFile()) {
    try {
      raw = readFileSync(lockPath, 'utf8')
    } catch {
      raw = ''
    }
  }
  return { exists: true, stats, owner: parseLockOwner(raw) }
}

/**
 * 锁是否可回收：
 *   - 有完整 owner 且 pid 活着：**永不**可回收，无论锁已经存在多久（没有 age 抢锁）；
 *   - 有完整 owner 但 pid 已死：立即视为陈旧；
 *   - 空 / 损坏 / 不认识的锁：从它自身的 mtime 起等 LOCK_EMPTY_GRACE_MS 宽限，
 *     宽限必须小于 LOCK_TIMEOUT_MS，避免空锁一直等到超时。
 */
function staleLockInfo(snapshot) {
  if (!snapshot.exists) return null
  const { stats, owner } = snapshot
  if (owner !== null) {
    if (pidIsAlive(owner.pid)) return null
    const identity = owner.token !== null
      ? `token:${owner.token}`
      : `legacy:${owner.pid}:${stats.ino}:${stats.mtimeMs}:${stats.size}`
    return { key: identity, reason: 'dead-owner' }
  }
  const mtime = Number.isFinite(stats.mtimeMs) ? stats.mtimeMs : 0
  if (Date.now() - mtime < LOCK_EMPTY_GRACE_MS) return null
  return {
    key: `corrupt:${stats.isDirectory() ? 'd' : 'f'}:${stats.ino}:${stats.mtimeMs}:${stats.size}`,
    reason: 'empty-grace',
  }
}

/**
 * 回收陈旧锁：用按陈旧代际（owner token / 空锁 inode + mtime）命名的原子 mkdir claim 目录
 * 选举唯一清理者。只有拿到 claim 的进程才复查并删除锁；其他进程拿不到 claim 时退避重试，
 * 不会忙等，也不会绕过 acquireManifestLock 的超时。
 */
function tryReapStaleLock(lockPath, stale) {
  const claimKey = createHash('sha256').update(stale.key).digest('hex').slice(0, 24)
  const claimPath = `${lockPath}.reap-${claimKey}`
  try {
    mkdirSync(claimPath, { mode: 0o700 })
  } catch (error) {
    // 另一个进程正在回收：或 ENOENT 说明路径刚好被释放，交给调用方退避 / 重试。
    if (error?.code === 'EEXIST' || error?.code === 'ENOENT') return false
    throw error
  }
  try {
    // 复查：拿到 claim 的这段时间里锁可能已正常释放并换了新主人。
    const current = lockSnapshot(lockPath)
    if (!current.exists) return true
    const again = staleLockInfo(current)
    if (again === null || again.key !== stale.key) return false
    if (current.stats.isDirectory()) rmSync(lockPath, { recursive: true, force: true })
    else unlinkSync(lockPath)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return true
    throw error
  } finally {
    try {
      rmSync(claimPath, { recursive: true, force: true })
    } catch {
      // claim 清理失败不覆盖已完成的回收结果；最坏只多留一个不可用的 reap 目录。
    }
  }
}

/**
 * 取登记表的跨进程互斥锁。
 *
 * 协议（POSIX / Windows 通用）：
 *   1. 先在池根目录独占创建一个内容**完整**的私有 owner 文件
 *      `${lockPath}.owner-${token}`（JSON：pid + 随机 token）；
 *   2. 用 `linkSync(ownerPath, lockPath)` 原子地把锁路径指向这份完整文件。link 创建路径的
 *      瞬间锁就已带完整 owner token，绝不会出现「可见的空锁 / 半截锁」；路径已存在则 EEXIST；
 *   3. 私有 owner 链接在 finally 里移除，锁路径保留为唯一链接；
 *   4. 释放时再次读取锁路径，只有 owner token 仍是自己才 unlink，绝不误删后继者的新锁。
 *
 * 等锁时每轮都检查 deadline，包括陈旧锁回收拿不到 claim 的情况；退避上限 LOCK_RETRY_MAX_MS。
 */
function acquireManifestLock(root) {
  const lockPath = join(root, MANIFEST_LOCK)
  const token = `${process.pid}-${Date.now()}-${randomBytes(12).toString('hex')}`
  const ownerPath = `${lockPath}.owner-${token}`
  mkdirSync(root, { recursive: true })
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let ownerCreated = false
  try {
    for (let attempt = 0; ; attempt += 1) {
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('pool manifest lock timeout'), { code: 'pool-lock-timeout' })
      }
      if (!ownerCreated) {
        let handle
        try {
          handle = openSync(ownerPath, 'wx', 0o600)
          ownerCreated = true
          writeFileSync(handle, `${JSON.stringify({ pid: process.pid, token, createdAt: Date.now() })}\n`, 'utf8')
        } finally {
          if (handle !== undefined) closeSync(handle)
        }
      }
      try {
        linkSync(ownerPath, lockPath)
        break
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        const snapshot = lockSnapshot(lockPath)
        if (!snapshot.exists) {
          // ENOENT race：锁刚被释放，不删任何东西，立刻回到循环重试 link。
          attempt -= 1
          continue
        }
        const stale = staleLockInfo(snapshot)
        if (stale !== null && tryReapStaleLock(lockPath, stale)) {
          attempt = -1
          continue
        }
        const delay = Math.min(LOCK_RETRY_MAX_MS, 4 + attempt * 2 + Math.floor(Math.random() * 5))
        sleepSync(delay)
      }
    }
  } finally {
    if (ownerCreated) {
      try {
        unlinkSync(ownerPath)
      } catch {
        // 私有 owner 链接正常应能删掉；失败不覆盖主流程结果。
      }
    }
  }
  return () => {
    try {
      const snapshot = lockSnapshot(lockPath)
      if (snapshot.exists && snapshot.owner !== null && snapshot.owner.token === token) unlinkSync(lockPath)
    } catch {
      // 锁已不在 / 已不是我们的：不删后继者的新锁。
    }
  }
}

/** 在跨进程锁内执行一次 MANIFEST 读改写；异常路径也一定释放锁。 */
function withManifestLock(dshHome, fn) {
  const release = acquireManifestLock(poolRoot(dshHome))
  try {
    return fn()
  } finally {
    release()
  }
}

/**
 * 原子写登记表：同目录独占创建临时文件 → 写入 → fsync → rename 覆盖。
 * 失败时清掉临时文件；锁由调用方（withManifestLock）负责释放。
 */
function writeManifest(dshHome, manifest) {
  const root = poolRoot(dshHome)
  mkdirSync(root, { recursive: true })
  const file = join(root, POOL_MANIFEST)
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  let handle
  try {
    // 独占创建（O_EXCL）：预先放一个同名符号链接也替换不到，临时名也更难撞上。
    handle = openSync(tmp, 'wx', 0o600)
    writeFileSync(handle, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    // 先把内容刷到盘上再 rename：断电 / 崩溃时不会留下写了一半的登记表。
    fsyncSync(handle)
    closeSync(handle)
    handle = undefined
    renameSync(tmp, file)
  } catch (error) {
    if (handle !== undefined) {
      try {
        closeSync(handle)
      } catch {
        // 关不掉也继续清理。
      }
    }
    try {
      rmSync(tmp, { force: true })
    } catch {
      // 清理失败不覆盖原始错误。
    }
    throw error
  }
}

/** SKILL.md frontmatter 能不能作为池内候选：名字严格 kebab，说明非空。 */
function skillMetaError(meta) {
  if (typeof meta?.name !== 'string' || !POOL_NAME_PATTERN.test(meta.name)) return 'bad-name'
  if (typeof meta?.description !== 'string' || meta.description.trim() === '') return 'no-description'
  return null
}

/**
 * 读池子（只读）：面板据此列出「自持技能」。
 *
 * 每个条目都重新读一遍 SKILL.md 的 frontmatter——池子里的文件可能被手工改过，
 * 登记表只是副本来源与校验用的，不是界面数据的唯一来源。
 * @param {string} [dshHome]
 * @returns {{ root: string, entries: { id: string, name: string, declaredName: string, description: string, path: string, version: string, license: string, source: string, files: number }[] }}
 */
export function readPool(dshHome = defaultDshHome()) {
  const root = poolRoot(dshHome)
  const entries = listPoolEntries(root, readManifest(dshHome))
  return { root, entries }
}

/**
 * 按目录名列出池内条目（调用方决定用哪份 manifest；锁内的写路径传同一份）。
 * `id` 是目录名（唯一、可用来开关 / 删除），`name` 仍是展示名（frontmatter 声明名，
 * 声明名不合规或缺失时退回目录名）；`declaredName` 保留原始声明，供 provider 校验。
 */
function listPoolEntries(root, manifest) {
  const entries = []
  let dirs = []
  try {
    dirs = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && LEGACY_NAME_PATTERN.test(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch {
    // 没有池子目录 = 空池子，不是错误。
    return entries
  }
  for (const id of dirs) {
    if (RESERVED_KEYS.has(id)) continue
    const dir = join(root, id)
    const file = join(dir, 'SKILL.md')
    if (!existsSync(file)) continue
    let meta = { name: '', description: '' }
    try {
      meta = readFrontmatter(file)
    } catch {
      // 读不动就跳过这一个：不让一个坏目录挡住整份清单。
      continue
    }
    const recorded = hasOwn(manifest.skills, id) && isPlainObject(manifest.skills[id]) ? manifest.skills[id] : {}
    const declaredName = typeof meta.name === 'string' ? meta.name : ''
    const description = typeof meta.description === 'string' ? meta.description : ''
    entries.push({
      // 目录名才是身份：声明名可以改、可以重复，目录名不会（client 用 id 操作开关）。
      id,
      // 默认关闭：这个功能上线前拷进来的副本不该突然出现在所有会话的技能目录里。
      enabled: recorded.enabled === true,
      // 展示名保持旧语义：frontmatter 声明名（宽松白名单）优先，否则退回目录名。
      name: LEGACY_NAME_PATTERN.test(declaredName) ? declaredName : id,
      declaredName,
      description: description.length > MAX_DESCRIPTION ? `${description.slice(0, MAX_DESCRIPTION - 1)}…` : description,
      // 池内绝对路径：写进草稿指令时模型要靠它去找 SKILL.md 与 references/。
      path: file,
      version: typeof recorded.version === 'string' ? recorded.version : '',
      license: typeof recorded.license === 'string' ? recorded.license : '',
      source: typeof recorded.source === 'string' ? recorded.source : '',
      files: isPlainObject(recorded.files) ? Object.keys(recorded.files).length : 0,
    })
  }
  return entries
}

/**
 * 把一个技能目录拷进池子。
 *
 * 约束都写在返回的错误码里，调用方（`scripts/pool.mjs`）原样转述：
 *   - `bad-name`：目录名或 SKILL.md 声明的技能名不是严格 kebab；
 *   - `no-description`：SKILL.md 没有非空的 description（启用后在技能目录里也会被过滤掉）；
 *   - `no-source` / `no-skill`：来源不存在或里面没有 SKILL.md；
 *   - `too-large`：文件数或体积超过上限；
 *   - `inside-pool`：来源本身就在池子里（重复拷贝）；
 *   - `exists`：池子里已经有同名技能，需要先 `--force`；
 *   - `manifest-corrupt` / `manifest-unreadable`：登记表损坏或读不了，写路径拒绝覆盖。
 * @param {{ name: string, sourcePath: string, dshHome?: string, license?: string, licenseFile?: string, source?: string, force?: boolean }} options
 *   `licenseFile` 是可选的许可证正文（上游通常把 LICENSE 放在仓库根）：给了就拷成副本里的 `LICENSE`。
 * @returns {{ entry?: object, error?: string, copied?: number }}
 */
export function addToPool({ name, sourcePath, dshHome = defaultDshHome(), license = '', licenseFile = '', source = '', force = false }) {
  const id = String(name ?? '').trim()
  if (!isSafePoolId(id, POOL_NAME_PATTERN)) return { error: 'bad-name' }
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
  // 明显坏的条目在落盘前就拒绝：否则拷进池子也启用不了，界面还会留一条坏记录。
  let meta
  try {
    meta = readFrontmatter(skillFile)
  } catch {
    return { error: 'no-skill' }
  }
  const metaError = skillMetaError(meta)
  if (metaError !== null) return { error: metaError }

  // 先在锁外把文件拷到临时目录：拷贝慢，不占着登记表锁；换位与登记表更新再进锁。
  const suffix = `${process.pid}-${randomBytes(6).toString('hex')}`
  const staging = `${target}.staging-${suffix}`
  const backup = `${target}.backup-${suffix}`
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
  } catch (error) {
    try {
      rmSync(staging, { recursive: true, force: true })
    } catch {
      // 清理失败不覆盖原始错误。
    }
    throw error
  }

  try {
    // 文件换位与登记表更新放在同一把锁里：setPoolEnabled 不会在「旧副本已移走、新副本未就位」
    // 的瞬间看到缺失目录，也不会在 addToPool 写回登记表时丢掉刚设置的 enabled。
    const outcome = withManifestLock(dshHome, () => {
      const loaded = loadManifest(dshHome)
      if (!loaded.ok) return { error: loaded.error }
      const manifest = loaded.manifest
      const hadTarget = existsSync(target)
      if (hadTarget && !force) return { error: 'exists' }
      // 覆盖也用换位：旧副本先挪成 backup，失败再挪回来——绝不出现「旧的删了、新的没进来」。
      if (hadTarget) renameSync(target, backup)
      try {
        // rename 在同一个卷上，换位是原子的。
        renameSync(staging, target)
      } catch (error) {
        if (hadTarget) {
          try {
            renameSync(backup, target)
          } catch (restoreError) {
            // 回滚也失败：backup 是旧副本的唯一一份，必须原样留着给用户手工恢复；
            // 绝不在这里或外层 catch 里删它。
            error.backup = backup
            error.restoreError = restoreError
          }
        }
        throw error
      }
      const previous = hasOwn(manifest.skills, id) && isPlainObject(manifest.skills[id])
        ? manifest.skills[id]
        : null
      const record = {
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
      // --force 换源不能把用户已经打开的开关改回关闭；未知值仍按旧语义当关闭。
      if (previous !== null && (previous.enabled === true || previous.enabled === false)) {
        record.enabled = previous.enabled
      }
      setOwn(manifest.skills, id, record)
      writeManifest(dshHome, manifest)
      if (hadTarget) {
        try {
          rmSync(backup, { recursive: true, force: true })
        } catch {
          // 新副本与登记表都已就位；旧 backup 清理失败不影响结果。
        }
      }
      // 返回的条目必须按目录 id 找得到：声明名可能与目录名不同，也可能有重名。
      return { entry: listPoolEntries(root, manifest).find((item) => item.id === id) }
    })
    if (outcome.error !== undefined) {
      try {
        rmSync(staging, { recursive: true, force: true })
      } catch {
        // 清理失败不覆盖返回的错误码。
      }
      return { error: outcome.error }
    }
    return { entry: outcome.entry, copied: files.length }
  } catch (error) {
    // 只清理 staging；backup 只在「新副本已换位成功并写完登记表」后删除。
    try {
      rmSync(staging, { recursive: true, force: true })
    } catch {
      // 清理失败不覆盖原始错误。
    }
    throw error
  }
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
  const requested = String(name ?? '').trim()
  // 旧目录名可能不符合严格 kebab：仍允许按目录 id 操作 / 报出条目问题。
  if (!isSafePoolId(requested, LEGACY_NAME_PATTERN)) return { error: 'bad-name' }
  const root = poolRoot(dshHome)
  if (!existsSync(root)) return { error: 'not-found' }
  return withManifestLock(dshHome, () => {
    const loaded = loadManifest(dshHome)
    if (!loaded.ok) return { error: loaded.error }
    const manifest = loaded.manifest
    const entries = listPoolEntries(root, manifest)
    // 1) 先按目录 id 精确匹配（新调用方 / client 用 id，永远优先）。
    let target = entries.find((item) => item.id === requested)
    if (target === undefined) {
      // 2) 兼容旧调用：按 frontmatter 声明名匹配，且只有唯一一条时映射到它的目录。
      const matches = entries.filter((item) => item.declaredName === requested || item.name === requested)
      if (matches.length > 1) return { error: 'ambiguous' }
      if (matches.length === 1) target = matches[0]
    }
    if (target === undefined) return { error: 'not-found' }
    const dir = join(root, target.id)
    const file = join(dir, 'SKILL.md')
    let meta
    try {
      meta = readFrontmatter(file)
    } catch {
      return { error: 'not-found' }
    }
    // 明显坏条目（非法名字 / 空说明）不给启用：启用了 provider 也会滤掉它。
    const metaError = skillMetaError(meta)
    if (metaError !== null) return { error: metaError }
    const previous = hasOwn(manifest.skills, target.id) && isPlainObject(manifest.skills[target.id])
      ? manifest.skills[target.id]
      : null
    const record = previous ?? {
      name: meta.name,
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
    setOwn(manifest.skills, target.id, record)
    writeManifest(dshHome, manifest)
    // 返回的条目按目录 id 找：name 只是展示名，声明名与目录名可以不同。
    return { entry: listPoolEntries(root, manifest).find((item) => item.id === target.id) }
  })
}

/**
 * 从池子删掉一个技能。只删池子里的目录——绝不碰 `$DSH_HOME/skills` 或别的插件。
 * @returns {{ error?: string, removed?: boolean }}
 */
export function removeFromPool(name, dshHome = defaultDshHome()) {
  const id = String(name ?? '').trim()
  if (!isSafePoolId(id, LEGACY_NAME_PATTERN)) return { error: 'bad-name' }
  const root = poolRoot(dshHome)
  if (!existsSync(root)) return { error: 'not-found' }
  return withManifestLock(dshHome, () => {
    // 先确认登记表没坏：坏表时不删目录，也不把坏表覆盖成空表。
    const loaded = loadManifest(dshHome)
    if (!loaded.ok) return { error: loaded.error }
    const manifest = loaded.manifest
    const target = join(root, id)
    const realRoot = realPath(root)
    // 目录名已经是白名单了，这里再按真实路径确认一次「确实在池子里」。
    if (!existsSync(target) || !statSync(target).isDirectory()) return { error: 'not-found' }
    if (!realPath(target).startsWith(`${realRoot}${sep}`)) return { error: 'outside-pool' }
    rmSync(target, { recursive: true, force: true })
    if (hasOwn(manifest.skills, id)) {
      delete manifest.skills[id]
      writeManifest(dshHome, manifest)
    }
    return { removed: true }
  })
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
  for (const [name, record] of Object.entries(manifest.skills)) {
    const dir = join(root, name)
    if (!existsSync(dir)) {
      bad.push({ name, reason: 'missing' })
      continue
    }
    const recorded = isPlainObject(record?.files) ? record.files : {}
    const actual = listFiles(dir).filter((rel) => rel !== POOL_MANIFEST)
    for (const rel of actual) {
      checked += 1
      if (!hasOwn(recorded, rel) || typeof recorded[rel] !== 'string') {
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
