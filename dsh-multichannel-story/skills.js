/**
 * dsh-multichannel-story — 技能清单与分类（Host 半区，纯 Node、零依赖）。
 *
 * 为什么在这一层归一，而不是让浏览器自己扫目录：
 *   1. 技能的真实来源是 DSH 的注册表（`ctx.skills`），不是某几个目录。**注册表里有的才是
 *      模型真能调到的**；扫目录会把没注册的子技能也列出来（例如 `handraw-style/skills/…`），
 *      列出来点进去等于白跑一趟。
 *   2. 浏览器不该知道这台机器的目录结构：路径在这里丢掉，只发名字、说明与来源类别。
 *   3. 分类是我们自己的取舍。别人的技能包装了 50 个、删了 30 个，我们的界面只关心自己认领的
 *      那几个（`CURATED`），其余一律归到「其余已装」——界面的分组不随别人的清单漂移。
 *
 * 这一层**只读**：不扫描、不复制、不改动任何技能目录，也不依赖别的插件。名字对不上就当没装，
 * 界面据此隐藏，不画死按钮（见仓库 AGENTS.md §2.4-6）。
 */

/** 「其余已装」最多列多少条：这是一份说明，不是清单页，超出的只报数量。 */
export const MAX_OTHERS = 120

/** 每条说明保留多少字符：界面只显示一两行，长描述在面板里也读不完。 */
export const MAX_DESCRIPTION = 200

/** 公认的来源类别。注册表给的 `source` 不在表里时一律记成 `installed`，不把任意字符串透出去。 */
const KNOWN_SOURCES = new Set(['global', 'project', 'agents', 'bundled', 'user', 'market', 'installed'])

/**
 * 我们在工作台里认领的技能。
 *
 * 取舍标准只有一条：**这条链路里真正会分叉的地方**。写作分「长文口气」与「公众号口吻」两种，
 * 去 AI 味固定一个，排版、卡片、配图各一个，选题一个。其余技能（审稿、发布、账号分析、热榜
 * 抓取……）不是我们这条链路的分叉点，装了就落在「其余已装」里，不占开始页的位置。
 *
 * 只写名字：不存路径、不认来源。别人卸载了这些技能，这里自然对不上，界面就少一个选项。
 */
export const CURATED = [
  { name: 'khazix-writer', stage: 'writing', role: 'longform' },
  { name: 'aws-wechat-article-writing', stage: 'writing', role: 'wechat' },
  { name: 'humanizer-zh', stage: 'tone', role: 'dehumanize' },
  { name: 'guizang-page-skill', stage: 'page', role: 'typeset' },
  { name: 'guizang-social-card-skill', stage: 'cards', role: 'cards' },
  { name: 'aws-wechat-article-images', stage: 'images', role: 'illustrate' },
  { name: 'aihot', stage: 'topic', role: 'trending' },
]

/** 认领表的名字集合，供去重时用。 */
const CURATED_NAMES = new Set(CURATED.map((item) => item.name))

/**
 * 注册表返回值的形状没有写进我们能读到的类型定义里（`ctx.skills.list()` 由宿主实现），
 * 所以这里按「数组 / {skills} / {items}」三种都认；认不出来就当空表。
 * 空表不会让任何功能坏掉：只是少了一组选项。
 * @param {unknown} raw `ctx.skills.list()` 的返回值
 * @returns {{ name: string, description: string, source: string }[]}
 */
export function normalizeSkillList(raw) {
  const items = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.skills)
      ? raw.skills
      : Array.isArray(raw?.items)
        ? raw.items
        : []
  const seen = new Set()
  const out = []
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    // 名字是键：没有名字的条目在界面上无处可去。
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    out.push({
      name,
      description: cleanText(item.description),
      source: normalizeSource(item.source),
    })
  }
  return out
}

/** 说明文字只留一行能读的内容，并且不把控制字符带进界面。 */
function cleanText(value) {
  if (typeof value !== 'string') return ''
  const flat = value.replaceAll(/\s+/gu, ' ').trim()
  return flat.length > MAX_DESCRIPTION ? `${flat.slice(0, MAX_DESCRIPTION - 1)}…` : flat
}

/** 来源只放行已知类别；其余（可能带着路径或产品内部名）一律记成 `installed`。 */
function normalizeSource(value) {
  return typeof value === 'string' && KNOWN_SOURCES.has(value) ? value : 'installed'
}

/**
 * 把注册表转成界面要的清单：
 *   - `curated`：我们认领的技能，带 `present` 标记（缺的就是没装，界面不画）；
 *   - `others`：其余已装（截断到 `MAX_OTHERS`），只给名字和一句说明；
 *   - `total` / `othersTotal`：让界面说得出「还有多少没列」。
 * 路径与注册表里的其它字段一个都不往外发。
 * @param {unknown} raw `ctx.skills.list()` 的返回值
 */
export function describeSkills(raw) {
  const entries = normalizeSkillList(raw)
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  const curated = CURATED.map((item) => {
    const found = byName.get(item.name)
    return {
      ...item,
      present: found !== undefined,
      // 装了才带说明：没装的条目在界面上只是「装了就会用上」那行字里的一个名字。
      description: found === undefined ? '' : found.description,
    }
  })
  const others = entries
    .filter((entry) => !CURATED_NAMES.has(entry.name))
    .map((entry) => ({ name: entry.name, description: entry.description, source: entry.source }))
  return {
    total: entries.length,
    curated,
    others: others.slice(0, MAX_OTHERS),
    othersTotal: others.length,
  }
}

/** 注册表不可用（老宿主没有 `list()`、或它自己抛错）时的空清单。 */
export const EMPTY_INVENTORY = { total: 0, curated: [], others: [], othersTotal: 0, error: 'unavailable' }

/**
 * 返回值长什么样——只描述形状，不含任何取值。
 *
 * 用途只有一个：`ctx.skills.list()` 的返回类型不在我们能读到的类型定义里，
 * 万一它既不是数组也不带 `skills`/`items`，归一化会得到空表。空表在界面上就是
 * 「技能目录里还没有技能」，看起来像用户没装技能，其实是形状没对上——最难查的一类。
 * 所以第一次遇到「有返回值但一条也没认出来」时，用一条 warn 把形状记进宿主日志
 * （数组？键名？长度？），排障时能直接看出该认哪个字段。
 */
export function describeShape(raw) {
  if (Array.isArray(raw)) return { kind: 'array', length: raw.length }
  if (raw === null) return { kind: 'null' }
  if (typeof raw !== 'object') return { kind: typeof raw }
  const keys = Object.keys(raw).slice(0, 8)
  return { kind: 'object', keys, length: keys.length }
}

/**
 * 包一层注册表调用：任何异常都收敛成空清单，路由永远回得出一份结构稳定的 JSON。
 * 技能只是工作台的一个增强项，读不到不该变成一个 500。
 * @param {{ list?: () => Promise<unknown> } | undefined} skills `ctx.skills`
 * @param {{ logger?: { warn?: (message: string) => void } }} [options]
 *   `logger` 只在「有返回值但一条也没认出来」时被调用一次，用来记录返回值的形状。
 */
export function createSkillInventory(skills, { logger } = {}) {
  let warned = false
  return async function readInventory() {
    try {
      if (typeof skills?.list !== 'function') return { ...EMPTY_INVENTORY }
      const raw = await skills.list()
      const inventory = describeSkills(raw)
      if (inventory.total === 0 && !warned) {
        warned = true
        // 只在真的「给回来的东西没认出来」时记一次。空数组、`{ skills: [] }`、`{ items: [] }`
        // 都是合法的空结果（用户就是一个技能都没装），不该被记成异常。
        const recognised = Array.isArray(raw) || Array.isArray(raw?.skills) || Array.isArray(raw?.items)
        if (!recognised) {
          const shape = describeShape(raw)
          try {
            logger?.warn?.(`dsh-multichannel-story: skill registry returned a shape the normalizer did not recognise: ${JSON.stringify(shape)}`)
          } catch {
            // 记日志失败不该影响读取本身。
          }
        }
      }
      return inventory
    } catch {
      return { ...EMPTY_INVENTORY }
    }
  }
}
