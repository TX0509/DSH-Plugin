/**
 * dsh-multichannel-story — 把自持技能池接到 DSH 技能目录里的 provider（Host 半区）。
 *
 * 为什么用 provider，而不是把技能搬进 `~/.dsh/skills`：
 *   1. **不移动任何文件**：开关只是插件读登记表里的一个布尔值，`$DSH_HOME/skills` 与别的插件
 *      一个字节都不动，卸载插件即恢复原样；
 *   2. **即时生效**：注册时宿主会给一个 `control`，调用 `control.invalidate()` 就会让已完成的
 *      技能目录失效并通知消费者，不需要重启；
 *   3. **优先级可控**：rank 550 排在用户根（project 100/200、custom 300、user-dsh 400、
 *      user-agents 500）之后、随包根（600）之前——你自己装的同名技能永远优先，池子里的副本
 *      只在「全局没有这一份」时补位，不会被误当成覆盖。
 *
 * 与 pool.js 的分工：pool.js 管文件与登记表，这里只管「怎么把登记过的技能描述成候选」。
 */

import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** provider 在注册表里的名字。 */
export const POOL_PROVIDER_NAME = 'multichannel-pool'

/** 优先级：低于所有用户根，高于随包根（见文件头的说明）。 */
export const POOL_RANK = 550

/** 技能里的调用方式：这两类都允许（模型可 `/名字` 调，用户也可以手动调）。 */
const INVOCATION = { modelInvocable: true, userInvocable: true }

/** 池子条目的来源类别。`source` 只用于展示分组，registry 不靠它做判断。 */
const SOURCE = 'custom'

/**
 * 注册表接受的严格 kebab 名：小写字母 / 数字，单连字符分隔，不许首尾或连续连字符。
 * 名字或说明不合格的池条目必须在这里就滤掉——一条坏条目不能把整个技能注册表拖垮。
 */
export const POOL_SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

/** 池条目是否够格交给注册表：已启用、名字严格 kebab、说明非空且正文路径可用。 */
function isUsableEntry(entry) {
  if (entry === null || typeof entry !== 'object' || entry.enabled !== true) return false
  if (typeof entry.name !== 'string' || !POOL_SKILL_NAME.test(entry.name)) return false
  // readPool 在 frontmatter 声明名不合规 / 缺失时会回退成目录名展示；原始声明仍要过同一关，
  // 不能让非法或缺失的声明被回退后的合法目录名“洗白”进注册表。
  if (entry.declaredName !== undefined && (typeof entry.declaredName !== 'string' || !POOL_SKILL_NAME.test(entry.declaredName))) return false
  if (typeof entry.description !== 'string' || entry.description.trim() === '') return false
  if (typeof entry.path !== 'string' || entry.path.trim() === '') return false
  return true
}

/**
 * 把 SKILL.md 拆成 frontmatter 与正文。
 * 与 index.js / pool.js 各有一份小的：三处互相 import 会成环，而这段逻辑只有十来行。
 */
export function splitSkillFile(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/u, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(text)
  if (match === null) return { frontmatter: '', body: text.trim() }
  return { frontmatter: match[1], body: text.slice(match[0].length).trim() }
}

/**
 * 从一个池子条目做出注册表要的候选。
 * 条目里已经有 name / description（pool.js 现读过 frontmatter），这里只补注册表字段。
 * @param {{ name: string, description: string, path: string }} entry
 */
export function poolCandidate(entry) {
  return {
    name: entry.name,
    description: entry.description,
    path: entry.path,
    invocation: { ...INVOCATION },
    source: SOURCE,
    provider: POOL_PROVIDER_NAME,
    rank: POOL_RANK,
    // locator 用技能目录：get() 靠它认人，也给宿主一个资源根。
    locator: dirname(entry.path),
    resourceBase: { kind: 'directory', path: dirname(entry.path) },
  }
}

/**
 * 建一个只读 provider：**只把「已启用」的池内技能**交给注册表。
 * 未启用的技能不会出现在任何会话的技能目录里，这正是「拔掉」的含义。
 * @param {{ read: () => { entries?: object[] } }} pool 池子读取口（每次调用现读，开关立即生效）
 */
export function createPoolSkillProvider(pool) {
  const enabledEntries = () => {
    try {
      // 只读一次：两次 read 之间池子可能变，也白白多一遍文件 I/O。
      const entries = pool.read()?.entries
      if (!Array.isArray(entries)) return []
      // 同名只留第一条：目录名唯一，但 frontmatter 里的 name 可能撞；让 get() 的匹配无歧义。
      const seen = new Set()
      const out = []
      for (const entry of entries) {
        // 先逐条校验再按名字去重：坏条目既不进候选，也不占用同名位置。
        if (!isUsableEntry(entry)) continue
        if (seen.has(entry.name)) continue
        seen.add(entry.name)
        out.push(entry)
      }
      return out
    } catch {
      // 读不到池子（权限、目录被删）就当没有技能：provider 存在但不能提供内容，
      // 不该因此让整个技能目录报错。
      return []
    }
  }
  return {
    name: POOL_PROVIDER_NAME,
    async list() {
      return enabledEntries().map(poolCandidate)
    },
    /**
     * 按候选取正文。认不出候选（名字或 locator 对不上）就返回 undefined，
     * 让注册表按「这一层没有」处理，而不是抛错。
     */
    async get(candidate) {
      const name = typeof candidate?.name === 'string' ? candidate.name : ''
      if (name === '') return undefined
      const entry = enabledEntries().find((item) => item.name === name)
      if (entry === undefined) return undefined
      let raw
      try {
        raw = readFileSync(entry.path, 'utf8')
      } catch {
        return undefined
      }
      const { body } = splitSkillFile(raw)
      if (body === '') return undefined
      const { rank, locator, ...summary } = poolCandidate(entry)
      return { ...summary, content: body }
    },
  }
}
