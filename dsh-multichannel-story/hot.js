/**
 * dsh-multichannel-story — 热点（Host 半区，纯 Node、零依赖）。
 *
 * 工作台里的「热点」页只做一件事：把正在被讨论的 AI 话题按名次摆出来，让人挑一条当作
 * 内容的选题。数据来源先只有 AIHOT（https://aihot.news）：
 *   https://aihot.news/api/v1/agent/hot
 * 匿名只读 GET，返回的是整理好的中文 Markdown（Top 10），不是 JSON——所以这里做三件事：
 *   1. 按 AIHOT 的固定排版把 Markdown 解析成结构化条目（名次 / 标题 / 条目页 / 信源 /
 *      最新进展时间 / 来龙去脉地址）；
 *   2. 只放行 `aihot.news` 的 https 链接，标题按纯文本处理（外部信源的内容只能当资料，
 *      不解析成 HTML；写进草稿时也会标注这一点）；
 *   3. 在进程内缓存一小段时间（默认 5 分钟），顺手把并发请求收敛成一次上游请求：
 *      AIHOT 对同一 IP 的接口调用有每小时上限，工作台没有理由每次切页都去问一遍；
 *      「刷新」可以绕开缓存，但同一来源 20 秒内只允许绕一次，免得连点把配额花光。
 *
 * 出网请求的边界：目标地址固定写在 `HOT_SOURCES` 里（没有用户可配地址）；不跟随重定向
 * （3xx 一律当上游异常，避免被带到内网或别的站点）；整次请求——含读响应体——共用一个
 * 超时，响应体按流读取并在 512 KiB 处中止。
 *
 * 请求失败不重试、不编造内容：把稳定的错误码交给界面，由它显示「读不到 + 重试」。
 */

/** AIHOT「现在最热」的接口地址；换地址要同时改这里与 README 的联网说明。 */
export const AIHOT_HOT_URL = 'https://aihot.news/api/v1/agent/hot'

/** AIHOT 站点地址：界面上「去 AIHOT」链接与热点来源的站名。 */
export const AIHOT_SITE = 'https://aihot.news'

/**
 * 热点来源登记表。目前只有 AIHOT；以后加来源就在这里加一行，
 * 路由按 `?source=<id>` 取，界面只认返回体里的 `label`，不用改布局。
 */
export const HOT_SOURCES = [
  {
    id: 'aihot',
    label: 'AIHOT',
    site: AIHOT_SITE,
    url: AIHOT_HOT_URL,
  },
]

/** 默认来源：不传 `source` 时用它，对应「先默认拉取 aihot」。 */
export const DEFAULT_HOT_SOURCE = 'aihot'

/** 进程内缓存时间：5 分钟。AIHOT 的接口有每小时调用上限（同一 IP 150 次/小时），
 *  5 分钟一次最多 12 次/小时，切页面、点刷新都不会把额度花光。 */
export const HOT_TTL_MS = 5 * 60 * 1000

/** 上游请求超时（含响应体）：热点是「顺便看一眼」的数据，等太久不如给一个可重试的错误。 */
export const HOT_TIMEOUT_MS = 8000

/** 响应体上限：热点只有 Top 10，超过这个体量基本是错误页 / 代理页，直接中止。 */
export const HOT_MAX_BYTES = 512 * 1024

/** 「刷新」绕缓存的最小间隔：连点只回缓存，不重复消耗 AIHOT 的调用额度。 */
export const HOT_FORCE_MIN_INTERVAL_MS = 20 * 1000

/** 单条标题最多取多少字符：足够长，又不至于让外部内容撑爆面板。 */
const MAX_TITLE = 240
/** 最多解析多少条：上游默认 Top 10，留一点余量，不跟着上游无限长。 */
const MAX_ITEMS = 30
/** 信源名最多留多少个：面板里一行放不下，多出来的由「等 N 个」表达。 */
const MAX_SOURCE_NAMES = 12

/**
 * AIHOT 要求 Agent 客户端用这个 User-Agent 标识自己（匿名、只读）。
 * 加插件名是为了让上游能区分「这个请求来自内容工作台」，而不是冒充别的东西。
 */
const HOT_USER_AGENT = 'aihot-skill/2.0.0 (+https://aihot.news/aihot-skill/) dsh-multichannel-story'

/** 统一的错误形状：界面只认 `code`，不要抛裸字符串或把上游细节带出去。 */
const failure = (code, status) => Object.assign(new Error(code), status === undefined ? { code } : { code, status })

/**
 * 只接受 AIHOT 自己的 https 链接。标题与信源来自外部信源，链接则必须落在 AIHOT 上：
 * 既避免把外部站点反向链进面板，也避免上游内容里出现 `javascript:` 这类地址。
 * URL 里带用户名/密码的也拒绝：那种链接既不该被显示，也不该被点开。
 * @param {unknown} raw 解析出来的链接文本
 * @returns {string | null} 规范化后的地址，或不认识时为 null
 */
export function safeAihotUrl(raw) {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (value === '' || value.length > 2048) return null
  let url
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (url.username !== '' || url.password !== '') return null
  const host = url.hostname.toLowerCase()
  if (host !== 'aihot.news' && !host.endsWith('.aihot.news')) return null
  return url.href
}

/** 标题按纯文本处理：去掉控制字符、收敛空白、限长；Markdown 语法符号不解释。 */
const cleanText = (raw, max = MAX_TITLE) => String(raw ?? '')
  // 控制字符换成空格（外部内容里可能有 U+0000 到 U+001F、U+007F），再收敛连续空白。
  .replace(/[\u0000-\u001f\u007f]/gu, ' ')
  .replace(/\s+/gu, ' ')
  .trim()
  .slice(0, max)

/**
 * 解析一行「信源」：
 *   `信源：indigo、Ars Technica：AI、… 等（8 个）· 最新进展 12-01 07:55`
 *   `信源：The Decoder：AI News（1 个）· 最新进展 12-01 03:10`
 * 两处都可能缺失（上游改版时不至于整条丢掉），所以字段都是可选的。
 * @param {string} line
 * @returns {{ sources: string[], sourceCount: number, more: boolean, updated: string }}
 */
export function parseSourceLine(line) {
  const match = /^\s*信源：(.*?)(?:\s*·\s*最新进展\s*(.+?))?\s*$/u.exec(String(line ?? ''))
  if (match === null) return { sources: [], sourceCount: 0, more: false, updated: '' }
  const rawNames = match[1] ?? ''
  const updated = cleanText(match[2] ?? '', 60)
  // 结尾的「（N 个）」是信源总数，「等」表示列表被截断了。
  const counted = /^(.*?)(?:\s*等)?\s*（\s*(\d+)\s*个\s*）\s*$/u.exec(rawNames)
  const listPart = counted === null ? rawNames : (counted[1] ?? '')
  const total = counted === null ? undefined : Number(counted[2])
  const names = listPart
    .split('、')
    .map((name) => cleanText(name, 60))
    .filter((name) => name !== '')
    .slice(0, MAX_SOURCE_NAMES)
  const more = counted !== null && (total ?? 0) > names.length
  const sourceCount = Number.isFinite(total) && (total ?? 0) > 0 ? total : names.length
  return { sources: names, sourceCount, more, updated }
}

/**
 * 把 AIHOT「现在最热」的 Markdown 解析成结构化结果。
 *
 * 只认它自己的排版：`第 N 名：[标题](链接)`，下面缩进两行「信源」与「来龙去脉」。
 * 不认识的段落一律跳过（安全边界说明、「回答提示」等都不进界面）。
 *
 * @param {string} markdown 上游返回的 Markdown
 * @returns {{ title: string, note: string, items: object[] }}
 *   条目字段：rank / title / url / sources / sourceCount / moreSources / updated / storyUrl
 */
export function parseAihotHot(markdown) {
  const text = String(markdown ?? '').replace(/\r\n?/gu, '\n')
  const lines = text.split('\n')
  let title = ''
  let note = ''
  const items = []
  let current = null
  let inList = false

  const flush = () => {
    if (current === null) return
    // 标题都读不到的条目（改版 / 截断）不展示：只留能点开的那几条。
    if (current.title !== '') items.push(current)
    current = null
  }

  for (const line of lines) {
    const rankLine = /^\s*第\s*(\d+)\s*名[：:]\s*\[(.+?)\]\((.+?)\)\s*$/u.exec(line)
    if (rankLine !== null) {
      // 先把上一条收尾再判断上限：否则最后一条会把下一条的「信源 / 来龙去脉」吃进去。
      flush()
      inList = true
      if (items.length >= MAX_ITEMS) break
      const rank = Number(rankLine[1])
      current = {
        rank: Number.isFinite(rank) && rank > 0 ? rank : items.length + 1,
        title: cleanText(rankLine[2]),
        url: safeAihotUrl(rankLine[3]) ?? '',
        sources: [],
        sourceCount: 0,
        moreSources: false,
        updated: '',
        storyUrl: '',
      }
      continue
    }
    if (current !== null) {
      const storyLine = /^\s*来龙去脉[：:]\s*(\S+)\s*$/u.exec(line)
      if (storyLine !== null) {
        current.storyUrl = safeAihotUrl(storyLine[1]) ?? ''
        continue
      }
      if (/^\s*信源[：:]/u.test(line)) {
        const parsed = parseSourceLine(line)
        current.sources = parsed.sources
        current.sourceCount = parsed.sourceCount
        current.moreSources = parsed.more
        current.updated = parsed.updated
        continue
      }
      // 空行或其它行：条目结束（下面可能还有分隔说明，flush 后自然跳过）。
      if (line.trim() === '') flush()
      continue
    }
    // 还没进入条目列表：取一级标题当页面标题、取第一段说明当注脚。
    if (!inList) {
      const heading = /^#\s+(.+?)\s*$/u.exec(line)
      if (heading !== null) {
        title = cleanText(heading[1], 120)
        continue
      }
      const value = line.trim()
      if (value !== '' && note === '' && !/^［/u.test(value)) note = cleanText(value, 240)
    }
  }
  flush()

  // 名次按上游排列；缺名次的条目补上序号，保证界面上的「第 N 名」连续可读。
  items.forEach((item, index) => {
    if (!Number.isFinite(item.rank) || item.rank <= 0) item.rank = index + 1
  })
  return { title, note, items }
}

/**
 * 响应地址必须仍是请求的那个主机。
 * `redirect: 'manual'` 下正常情况下不会变；这层是给「换一套 fetch 实现」留的防线。
 * 没有 `url` 的假响应（单测）按通过处理，不因此误报。
 */
function sameHost(responseUrl, requestedUrl) {
  if (typeof responseUrl !== 'string' || responseUrl === '') return true
  try {
    return new URL(responseUrl).hostname === new URL(requestedUrl).hostname
  } catch {
    return false
  }
}

/**
 * 读响应体：优先按流读，超过 `maxBytes` 立刻中止；`text()` 实现（假响应）退回读完整串再量。
 * 超时由调用方的 AbortController 控制，读 body 期间同样有效。
 * @param {object} response fetch 响应（或单测假响应）
 * @param {{ controller: AbortController, maxBytes: number }} options
 * @returns {Promise<string>}
 */
async function readBoundedBody(response, { controller, maxBytes }) {
  const declared = Number(response?.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    controller.abort()
    throw failure('too-large')
  }
  const body = response?.body
  if (body !== null && body !== undefined && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value ?? [])
        size += chunk.byteLength
        if (size > maxBytes) {
          controller.abort()
          throw failure('too-large')
        }
        chunks.push(chunk)
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // 已经 abort / 释放过：忽略即可。
      }
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
  }
  const text = await response.text()
  if (typeof text !== 'string') throw failure('network')
  // 中文一个字符 3 字节：按真实字节量再兜一次，避免假响应绕过流式上限。
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw failure('too-large')
  return text
}

/**
 * 向 AIHOT 取一次「现在最热」。不重试、不缓存（缓存由 `createHotService` 负责）。
 *
 * 超时覆盖整次请求（连接 + 响应头 + 响应体）；不跟随重定向；响应体有体积上限。
 *
 * @param {{ source?: object, fetchImpl?: typeof fetch, timeoutMs?: number, maxBytes?: number }} [options]
 * @returns {Promise<object>} 上游结果（已解析，未带缓存标记）
 */
export async function fetchAihotHot({ source = HOT_SOURCES[0], fetchImpl = globalThis.fetch, timeoutMs = HOT_TIMEOUT_MS, maxBytes = HOT_MAX_BYTES } = {}) {
  if (typeof fetchImpl !== 'function') throw failure('network')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let response
    try {
      response = await fetchImpl(source.url, {
        method: 'GET',
        // 不跟随重定向：接口地址是写死的，3xx 一律当上游异常（也避免被带去任意地址）。
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          // AIHOT 的接口只发压缩内容：不带 Accept-Encoding 会 406。
          accept: 'text/markdown, text/plain;q=0.8',
          'accept-encoding': 'gzip, deflate, br',
          'user-agent': HOT_USER_AGENT,
        },
      })
    } catch (cause) {
      const aborted = controller.signal.aborted || cause?.name === 'AbortError'
      throw failure(aborted ? 'timeout' : 'network')
    }
    // 3xx 在 `redirect: 'manual'` 下会原样回来：明确拒绝，不当成内容读。
    if (response.status >= 300 && response.status < 400) throw failure(`http-${response.status}`, response.status)
    if (!response.ok) {
      throw failure(response.status === 429 ? 'rate-limited' : `http-${response.status}`, response.status)
    }
    if (!sameHost(response.url, source.url)) throw failure('redirected')
    const markdown = await readBoundedBody(response, { controller, maxBytes })
    const parsed = parseAihotHot(markdown)
    if (parsed.items.length === 0) throw failure('parse-failed')
    return {
      source: source.id,
      label: source.label,
      site: source.site,
      title: parsed.title,
      note: parsed.note,
      items: parsed.items,
      fetchedAt: new Date().toISOString(),
    }
  } catch (error) {
    // 自己抛的稳定错误码原样上抛；其余（读 body 时连接断了、abort 了）统一归一。
    if (typeof error?.code === 'string') throw error
    throw failure(controller.signal.aborted ? 'timeout' : 'network')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 进程内热点缓存。同一份来源在 TTL 内只打一次上游；并发请求共用同一个 Promise，
 * 不会因为两个人同时点开热点页而发两次请求。
 *
 * 「刷新」（`force`）可以绕开 TTL，但同一来源在 `forceMinIntervalMs` 内只放行一次：
 * 冷却期内有缓存就回缓存（`cached: true, throttled: true`），没有数据才照常取。
 *
 * @param {{ fetchImpl?: typeof fetch, now?: () => number, ttlMs?: number, forceMinIntervalMs?: number }} [options]
 * @returns {{ get: (options?: { source?: string, force?: boolean }) => Promise<object> }}
 */
export function createHotService({
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  ttlMs = HOT_TTL_MS,
  forceMinIntervalMs = HOT_FORCE_MIN_INTERVAL_MS,
} = {}) {
  /** @type {Map<string, { at: number, payload: object }>} */
  const cache = new Map()
  /** @type {Map<string, Promise<object>>} */
  const inflight = new Map()
  /** @type {Map<string, number>} 上一次真正向上游强刷的时间（只用来限流，不缓存内容）。 */
  const lastForce = new Map()

  const resolveSource = (id) => HOT_SOURCES.find((item) => item.id === id) ?? null

  return {
    async get({ source = DEFAULT_HOT_SOURCE, force = false } = {}) {
      const definition = resolveSource(source)
      if (definition === null) throw failure('bad-source')
      const cached = cache.get(definition.id)
      if (!force && cached !== undefined && now() - cached.at < ttlMs) {
        return { ...cached.payload, cached: true }
      }
      if (force) {
        const last = lastForce.get(definition.id)
        // 冷却期内且手里有数据：回缓存，不再打上游（没数据时才放行，避免首次刷新就被拦）。
        if (last !== undefined && now() - last < forceMinIntervalMs && cached !== undefined) {
          return { ...cached.payload, cached: true, throttled: true }
        }
      }
      const pending = inflight.get(definition.id)
      if (pending !== undefined) return pending
      if (force) lastForce.set(definition.id, now())
      const request = fetchAihotHot({ source: definition, fetchImpl })
        .then((payload) => {
          cache.set(definition.id, { at: now(), payload })
          return { ...payload, cached: false }
        })
        .finally(() => {
          inflight.delete(definition.id)
        })
      inflight.set(definition.id, request)
      return request
    },
  }
}
