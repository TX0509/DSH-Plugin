/**
 * dsh-multichannel-story — 热点（Host 半区，纯 Node、零依赖）。
 *
 * 工作台里的「热点」页只做一件事：把正在被讨论 / 刚刚发布的内容摆出来，让人挑一条当选题。
 * 来源登记在 `HOT_SOURCES`，两类：
 *   - AIHOT（https://aihot.news）的「现在最热」：匿名只读 GET，返回整理好的中文 Markdown
 *     （Top 10），多个信源的讨论已经聚合并排好序，所以页面标「最热」；
 *   - 少数派的 RSS：编辑制媒体的最新发布，倒序，没有热度，所以页面标「最新」——
 *     不能把时间顺序当热度卖。
 *
 * 这里做四件事：
 *   1. 按各自格式把上游解析成同一套结构化条目（名次 / 标题 / 条目页 / 信源 / 时间 / 来龙去脉）；
 *   2. 只放行各来源 `allowedHosts` 里的 https 链接，标题按纯文本处理（外部信源的内容只能当资料，
 *      不解析成 HTML；写进草稿时也会标注这一点）；
 *   3. 在进程内按来源缓存一小段时间（默认 5 分钟），顺手把并发请求收敛成一次上游请求：
 *      AIHOT 对同一 IP 的接口调用有每小时上限，工作台没有理由每次切页都去问一遍；
 *      「刷新」可以绕开缓存，但同一来源 20 秒内只允许绕一次，免得连点把配额花光；
 *   4. 每个来源用自己的 Accept / UA：AIHOT 的 Agent 标识不能发给别的站。
 *
 * 出网请求的边界：目标地址固定写在 `HOT_SOURCES` 里（没有用户可配地址）；不跟随重定向
 * （3xx 一律当上游异常，避免被带到内网或别的站点）；整次请求——含读响应体——共用一个
 * 超时，响应体按流读取并在 512 KiB 处中止。
 *
 * 请求失败不重试、不编造内容：把稳定的错误码交给界面，由它显示「读不到 + 重试」。
 *
 * 版权与使用范围：只取标题与回源链接，不取正文、不取图片，只做内存短期缓存、不落盘；
 * 两个来源的条款都限定「个人非商业」用途，因此这份插件按**个人自用**定位，不对外分发、
 * 不做商业交付（详见 README「来源与版权」）。InfoQ 中文的 robots 明确 Disallow `/feed/`，
 * 所以没有接入。
 */

/** AIHOT「现在最热」的接口地址；换地址要同时改这里与 README 的联网说明。 */
export const AIHOT_HOT_URL = 'https://aihot.news/api/v1/agent/hot'

/** AIHOT 站点地址：界面上「去 AIHOT」链接与热点来源的站名。 */
export const AIHOT_SITE = 'https://aihot.news'

/**
 * 热点来源登记表。路由按 `?source=<id>` 取，界面只认返回体里的 `label`，加来源不用改布局。
 *
 * `kind` 是页面上那句语义的分水岭：
 *   - `ranked`：上游本身就是「最热」榜（AIHOT 把多个信源的讨论聚合并排序）；
 *   - `latest`：编辑制媒体，给的是「最新发布」的倒序，不是热度榜——界面必须分开标，
 *     否则等于把时间顺序当成热度卖。
 *
 * `allowedHosts` 是每个源自己的链接白名单：条目只能指向该源自己的 https 域名。
 * `format` 决定用哪个解析器：AIHOT 是自家 Markdown，其余是 RSS / Atom XML。
 *
 * 只登记这两家：AIHOT 为公开 API，少数派的 robots 未禁止 `/feed`；两家的条款都覆盖
 * 「个人非商业」使用。InfoQ 中文 robots 明确 `Disallow: /feed/`，不接入；不要为了多一个源
 * 去绕这类限制。
 */
export const HOT_SOURCES = [
  {
    id: 'aihot',
    label: 'AIHOT',
    site: AIHOT_SITE,
    url: AIHOT_HOT_URL,
    kind: 'ranked',
    format: 'aihot',
    allowedHosts: ['aihot.news'],
  },
  {
    id: 'sspai',
    label: '少数派',
    site: 'https://sspai.com',
    url: 'https://sspai.com/feed',
    kind: 'latest',
    format: 'rss',
    allowedHosts: ['sspai.com'],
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
/**
 * 单条热点最多保留多少个信源名。**这不是显示取舍，是防畸形输入的硬上限**：
 * AIHOT 规则要求保留响应里的来源信息，所以解析层不按显示宽度截断（悬浮提示那层才收敛到 12 个）；
 * 但上游一旦给出一行由「、」连接的超长名单，名字数 × 每个 60 字符会把 512 KiB 的响应体
 * 放大成几 MB 的 JSON 再发给客户端。真实输出远低于这个数（实测 Top 10 每条几个到十几个）。
 */
const MAX_SOURCE_NAMES = 100

/**
 * AIHOT 要求 Agent 客户端用这个 User-Agent 标识自己（匿名、只读）。
 * 加插件名是为了让上游能区分「这个请求来自内容工作台」，而不是冒充别的东西。
 */
const HOT_USER_AGENT = 'aihot-skill/2.0.0 (+https://aihot.news/aihot-skill/) dsh-multichannel-story'

/**
 * 非 AIHOT 来源用的 UA：不能复用上面那个 Agent 标识（那是 AIHOT 自家通道的约定，
 * 发给别的站等于冒充别的客户端）。这里只标插件自己。
 * 版本号要跟 `package.json` 的 `version` 同步：改版本时一起改，`test/hot.test.mjs` 有一条
 * 防漂移断言盯着这件事（拿假上游截请求头，比对 package.json 的版本）。
 */
const GENERIC_HOT_USER_AGENT = 'dsh-multichannel-story/1.19.0 (+https://github.com/TX0509/DSH-Plugin)'

/** RSS / Atom 源的 Accept：按常见类型排优先级，最后兜底 `*` / `*`。 */
const RSS_ACCEPT = 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5'

/** 统一的错误形状：界面只认 `code`，不要抛裸字符串或把上游细节带出去。 */
const failure = (code, status) => Object.assign(new Error(code), status === undefined ? { code } : { code, status })

/**
 * 只接受来源自己的 https 链接（`allowedHosts` 里登记的域名及其子域）。
 * 标题与信源来自外部信源，链接则必须落在该来源上：既避免把外部站点反向链进面板，
 * 也避免上游内容里出现 `javascript:` 这类地址。
 * URL 里带用户名/密码的也拒绝：那种链接既不该被显示，也不该被点开。
 * @param {unknown} raw 解析出来的链接文本
 * @param {{ allowedHosts?: string[] }} source 来源登记项
 * @returns {string | null} 规范化后的地址，或不认识时为 null
 */
export function safeSourceUrl(raw, source) {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (value === '' || value.length > 2048) return null
  const hosts = Array.isArray(source?.allowedHosts) ? source.allowedHosts : []
  if (hosts.length === 0) return null
  let url
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (url.username !== '' || url.password !== '') return null
  const host = url.hostname.toLowerCase()
  const allowed = hosts.some((item) => {
    const base = String(item ?? '').trim().toLowerCase()
    return base !== '' && (host === base || host.endsWith(`.${base}`))
  })
  return allowed ? url.href : null
}

/**
 * AIHOT 专用白名单（保留这个导出：解析器与老测试都按它断言）。
 * @param {unknown} raw
 * @returns {string | null}
 */
export function safeAihotUrl(raw) {
  return safeSourceUrl(raw, { allowedHosts: ['aihot.news'] })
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
  // 信源名不按显示宽度截断：AIHOT 的规则要求保留响应里的来源信息，显示层（客户端悬浮提示）
  // 再收敛到 12 个。这里只留两道防畸形输入的闸：单个名字 60 字符、单条最多 MAX_SOURCE_NAMES 个。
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
 * 把 XML 实体解回字符：RSS 标题常带 `&amp;`、`&#39;`，不解码会原样显示。
 *
 * 数字实体要卡范围：`String.fromCodePoint` 对 > 0x10FFFF 的码点会直接抛 RangeError——
 * 一条标题里出现 `&#99999999999;` 就能让整个 feed 解析失败，还会被上层归一成「网络错误」。
 * 越界的实体丢掉（不是合法字符），其余条目照常解析。
 */
function decodeXmlEntities(raw) {
  const codePoint = (value, radix) => {
    const cp = Number.parseInt(value, radix)
    return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
  }
  return String(raw ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, '$1')
    .replace(/&#x([0-9a-f]+);/giu, (_, hex) => codePoint(hex, 16))
    .replace(/&#(\d+);/gu, (_, dec) => codePoint(dec, 10))
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, '&')
}

/** 取一个元素里的文本（第一个匹配），没有就空串。 */
function xmlText(block, tag) {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'iu').exec(String(block ?? ''))
  return match === null ? '' : decodeXmlEntities(match[1])
}

/**
 * 取条目的链接：RSS 是 `<link>地址</link>`，Atom 是 `<link href="地址"/>`，两种都要认。
 * 自闭合形式取不到内层文本，所以先试文本形式，空再去读 href。
 */
function xmlLink(block) {
  const text = xmlText(block, 'link').trim()
  if (text !== '') return text
  const href = /<link\b[^>]*\bhref="([^"]+)"/iu.exec(String(block ?? ''))
  return href === null ? '' : decodeXmlEntities(href[1]).trim()
}

/**
 * 发布时间显示成 AIHOT 那套「MM-DD HH:mm」。
 *
 * 固定按北京时间算（+08:00），不跟运行机器的时区走：AIHOT 的时间本来就是北京时间，
 * 面板上两种来源并排显示时也必须同一口径；顺带让测试与机器时区无关。
 * 解析不了就留空，不编时间。
 */
function formatFeedTime(raw) {
  const value = String(raw ?? '').trim()
  if (value === '') return ''
  // 只认带时区的时间串：无时区的串会被 `Date.parse` 按运行机器的本地时区解释，再统一 +8
  // 就会在非 UTC+8 的机器上偏（两个来源目前都带 +0800 / GMT / Z，这里只是不替上游猜）。
  const hasZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/u.test(value) || /\b(?:GMT|UTC)\b/iu.test(value)
  if (!hasZone) return ''
  const at = Date.parse(value)
  if (!Number.isFinite(at)) return ''
  const date = new Date(at + 8 * 60 * 60 * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
}

/**
 * 把 RSS / Atom 解析成界面那套条目。
 *
 * 编辑制媒体的 feed 是「最新发布」的倒序，既没有热度、也没有多信源聚合，所以
 * `sources` / `sourceCount` / `moreSources` / `storyUrl` 都是空的，`updated` 放发布时间——
 * 界面按来源的 `kind` 换说法（最热 / 最新），不把时间顺序当热度。
 *
 * @param {string} xml 上游返回的 XML
 * @param {object} source `HOT_SOURCES` 里的登记项
 * @returns {{ title: string, note: string, items: object[] }}
 */
export function parseRssHot(xml, source) {
  const text = String(xml ?? '')
  const blocks = text.match(/<item\b[^>]*>[\s\S]*?<\/item>/giu)
    ?? text.match(/<entry\b[^>]*>[\s\S]*?<\/entry>/giu)
    ?? []
  // 页面标题沿用 feed 自己的 channel 标题（悬停在来源名上时能看出这是哪一份 feed）。
  const channel = /<channel\b[^>]*>[\s\S]*?<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(text)
  const title = cleanText(channel === null ? (source?.label ?? '') : decodeXmlEntities(channel[1]), 120)
  const items = []
  for (const block of blocks) {
    if (items.length >= MAX_ITEMS) break
    const name = cleanText(xmlText(block, 'title'))
    if (name === '') continue
    const published = xmlText(block, 'pubDate') || xmlText(block, 'published') || xmlText(block, 'updated')
    items.push({
      rank: items.length + 1,
      title: name,
      url: safeSourceUrl(xmlLink(block), source) ?? '',
      sources: [],
      sourceCount: 0,
      moreSources: false,
      updated: formatFeedTime(published),
      storyUrl: '',
    })
  }
  return { title, note: '', items }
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
 * 向一个登记过的来源取一次数据。不重试、不缓存（缓存由 `createHotService` 负责）。
 *
 * 超时覆盖整次请求（连接 + 响应头 + 响应体）；不跟随重定向；响应体有体积上限。
 * AIHOT 与 RSS 只差三处：Accept、UA、解析器——其余边界完全共用，不给新来源开口子。
 *
 * @param {{ source?: object, fetchImpl?: typeof fetch, timeoutMs?: number, maxBytes?: number }} [options]
 * @returns {Promise<object>} 上游结果（已解析，未带缓存标记）
 */
export async function fetchSourceHot({ source = HOT_SOURCES[0], fetchImpl = globalThis.fetch, timeoutMs = HOT_TIMEOUT_MS, maxBytes = HOT_MAX_BYTES } = {}) {
  if (typeof fetchImpl !== 'function') throw failure('network')
  const isRss = source?.format === 'rss'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let response
    try {
      response = await fetchImpl(source.url, {
        method: 'GET',
        // 不跟随重定向：来源地址是写死的，3xx 一律当上游异常（也避免被带去任意地址）。
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          // AIHOT 的接口只发压缩内容：不带 Accept-Encoding 会 406；RSS 站点同样按这组发。
          accept: isRss ? RSS_ACCEPT : 'text/markdown, text/plain;q=0.8',
          'accept-encoding': 'gzip, deflate, br',
          // AIHOT 的 Agent 通道要求那个 UA；别的站不该收到它（那是冒充别人的身份）。
          'user-agent': isRss ? GENERIC_HOT_USER_AGENT : HOT_USER_AGENT,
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
    const body = await readBoundedBody(response, { controller, maxBytes })
    const parsed = isRss ? parseRssHot(body, source) : parseAihotHot(body)
    if (parsed.items.length === 0) throw failure('parse-failed')
    return {
      source: source.id,
      label: source.label,
      site: source.site,
      kind: source.kind === 'latest' ? 'latest' : 'ranked',
      title: parsed.title,
      note: parsed.note,
      items: parsed.items,
      // 界面用它画来源切换：只给画胶囊与「去 <来源>」需要的字段。
      // `site` 是公开的站点首页（每次响应本来就带着它），切换来源后即使这一版读失败，
      // 错误说明里的「去它的站点看」也点得到；`url`（feed 地址）与 `allowedHosts` 一律不出 Host，
      // 客户端拿到 id 就够了，切换时回传 id 由路由白名单校验。
      availableSources: HOT_SOURCES.map((item) => ({
        id: item.id,
        label: item.label,
        kind: item.kind === 'latest' ? 'latest' : 'ranked',
        site: item.site,
      })),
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
 * AIHOT 专用薄封装：保留这个导出（老的测试、冒烟脚本与文档都按它写）。
 * @param {{ source?: object, fetchImpl?: typeof fetch, timeoutMs?: number, maxBytes?: number }} [options]
 * @returns {Promise<object>}
 */
export async function fetchAihotHot(options = {}) {
  return fetchSourceHot({ ...options, source: options.source ?? HOT_SOURCES[0] })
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
      const request = fetchSourceHot({ source: definition, fetchImpl })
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
