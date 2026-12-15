#!/usr/bin/env node
/**
 * 界面量测与结构审计（开发用工具，不参与插件运行时）。
 *
 * 为什么需要它：这个工作台的界面全在 `client.js` 里用假不了的真组件拼出来，
 * 而它的「简洁」是靠删文案、删按钮换来的——每次改版面都会引出三类问题，
 * 这三类恰好都是 grep 得出来、肉眼容易漏的：
 *
 *   1. **死 CSS**：删了渲染方，`.mcs-xxx` 规则还留着，下次有人照着它改样式就改到空气上；
 *   2. **死文案**：`COPY.xxx` 没人用了，中英两份译文还跟着打包、跟着翻译维护；
 *   3. **aria 断链**：`aria-describedby` / `aria-labelledby` 指向一个已经不渲染的 id，
 *      读屏用户听到的是一段空白连接（上一次收敛串烧说明段时就差点踩到）。
 *
 * 用法：
 *   node scripts/preview.mjs                  # 渲染五页 + 打结构指标 + 三项审计
 *   node scripts/preview.mjs --out /tmp/x     # 指定 HTML 输出目录（默认在系统临时目录）
 *   node scripts/preview.mjs --against HEAD~1 # 与某个 git 版本逐页对比（节点 / 文字 / 行数）
 *   node scripts/preview.mjs --check          # CI 用：任一项审计不过就退出码 1
 *   node scripts/preview.mjs --measure        # 追加布局量测（需要 ego-browser；没有则跳过）
 *
 * 渲染用的是**真的** `client.js` 组件与**真的** `STYLE`，只把 React / DOM / 宿主 token
 * 换成最小桩。所以它能信任的部分是结构、文案与样式表本身；**字号、行高、换行这些
 * 由浏览器排版决定的东西它测不了**——那部分交给 `--measure`（真无头浏览器）。
 * 它产出的 HTML 只是量测输入，不是 `docs/` 截图，别拿它当验收证据。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_DIR = resolve(HERE, '..')
const CLIENT_FILE = join(PKG_DIR, 'client.js')
/** 与宿主同名的相对路径：`--against <ref>` 时用它去 `git show` 取旧版本。 */
const CLIENT_REPO_PATH = 'dsh-multichannel-story/client.js'

/** 会被当成「解释段」统计的类名：收敛版面时这几个数的变化就是成果本身。 */
const PROSE_CLASSES = new Set(['mcs-note', 'mcs-style-hint', 'mcs-hot-note', 'mcs-voice-hint'])

// ---------------------------------------------------------------- 源码切片

/**
 * 把 `client.js` 拆成「样式表」与「其余代码」两半。
 *
 * 样式表是一个反引号模板，内容里有大量 CSS 花括号与选择器；用行扫描定位它的起止
 * （结束行整行只有一个反引号），比正则可靠，也不会被 CSS 里的反引号误伤。
 * @param {string} source client.js 全文
 * @returns {{ css: string, script: string }}
 */
export function splitClientSource(source) {
  if (typeof source !== 'string' || source === '') throw new Error('client.js 内容为空')
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line.includes('const STYLE = `'))
  if (start === -1) throw new Error('找不到 `const STYLE = ` 那一行，界面拆分逻辑要跟着改')
  let end = -1
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index] === '`') {
      end = index
      break
    }
  }
  if (end === -1) throw new Error('找不到样式表的结束反引号（整行只有一个 `）')
  const css = lines.slice(start + 1, end).join('\n')
  const script = [...lines.slice(0, start), ...lines.slice(end + 1)].join('\n')
  return { css, script }
}

/**
 * `COPY` 里登记的全部顶层文案键。
 *
 * COPY 是缩进 6 空格的对象字面量，键名统一是 `key: { zh, en }`；按缩进扫比手写递归解析
 * 稳，也不会把 `hotErrors: { timeout: … }` 里的嵌套键当成顶层键。
 * @param {string} script 去掉样式表后的代码
 * @returns {string[]}
 */
export function copyKeys(script) {
  const lines = String(script).split('\n')
  const start = lines.findIndex((line) => line.includes('const COPY = {'))
  if (start === -1) throw new Error('找不到 `const COPY = {`')
  const keys = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === '    }') break
    const hit = /^ {6}([A-Za-z][A-Za-z0-9]*):/u.exec(line)
    if (hit !== null) keys.push(hit[1])
  }
  if (keys.length === 0) throw new Error('COPY 里一个键都没扫到，缩进约定变了？')
  return keys
}

/**
 * 代码里真正被读过一遍的 COPY 键（`COPY.xxx`）。
 * 嵌套对象整体被引用时只记顶层那一个（`COPY.hotErrors[code]` → `hotErrors`）。
 * @param {string} script
 * @returns {Set<string>}
 */
export function usedCopyKeys(script) {
  const used = new Set()
  for (const hit of String(script).matchAll(/\bCOPY\.([A-Za-z][A-Za-z0-9]*)/gu)) used.add(hit[1])
  return used
}

/**
 * 登记了但没人读的文案键。
 * @param {string} script
 * @returns {string[]}
 */
export function unusedCopyKeys(script) {
  const used = usedCopyKeys(script)
  return copyKeys(script).filter((key) => !used.has(key))
}

/**
 * 样式表里定义过的类名（`.mcs-*`），按出现顺序去重。
 * @param {string} css
 * @returns {string[]}
 */
export function cssClasses(css) {
  const seen = new Set()
  for (const hit of String(css).matchAll(/\.(mcs-[a-z0-9-]+)/gu)) seen.add(hit[1])
  return [...seen]
}

/**
 * 判断一个类名在代码里有没有渲染方。
 *
 * 用的是「整词边界」而不是「子串包含」：`mcs-tone` 必须**独立出现**才算用过，
 * 出现在 `mcs-tone-count` 里不算——否则所有带前缀的类名都会被邻居保下来。
 * 边界又不认 `$`，所以 `` `mcs-tone${cond ? ' …' : ''}` `` 这种模板字符串照样算数。
 *
 * 刻意**不剥注释、不解析字符串**：这一层的目标是「宁可漏报也不误报」，
 * 一个被误判成死类的规则会让人删掉还在用的样式；反过来，注释里提到过某个类名
 * 只会让它侥幸活下来，代价是漏一次机会。
 * @param {string} script 去掉样式表后的代码
 * @param {string} name 类名（不含点）
 * @returns {boolean}
 */
export function classIsUsed(script, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, 'u').test(script)
}

/**
 * 样式表里定义了、但代码里没有任何渲染方的类名（本次收敛最常留下的垃圾）。
 * @param {{ css: string, script: string }} source
 * @returns {string[]}
 */
export function deadCssClasses({ css, script }) {
  return cssClasses(css).filter((name) => !classIsUsed(script, name))
}

// ---------------------------------------------------------------- 渲染

/** 最小假 React：只为把组件函数跑成树，不需要调度、批处理或 diff。 */
function createReact() {
  let idSeq = 0
  return {
    createElement: (type, props, ...children) => ({
      type,
      props: {
        ...(props ?? {}),
        children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
      },
      children,
    }),
    // 首帧就够：量测不点击、不切换，state 永远停在初值。
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: (value) => ({ current: value }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useId: () => {
      idSeq += 1
      return `mcs${idSeq}`
    },
    useSyncExternalStore: (_subscribe, get) => get(),
    Fragment: 'fragment',
    createContext: () => ({ Provider: 'provider' }),
  }
}

/**
 * 在假环境里加载 `client.js`，拿回它的 `__ModuleLoader__` 产物。
 * @param {string} source
 * @returns {Record<string, unknown>}
 */
function loadModule(source) {
  const storage = new Map()
  const doc = {
    head: { appendChild() {} },
    createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
    addEventListener() {},
    removeEventListener() {},
    documentElement: { getAttribute: () => null },
  }
  const win = {
    __ModuleLoader__: { load: ({ factory }) => { win.__factory = factory } },
  }
  const sandbox = {
    window: win,
    globalThis: win,
    navigator: { language: 'zh-CN' },
    document: doc,
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
  }
  const react = createReact()
  const requireStub = (name) => {
    if (name === 'react') return react
    throw new Error(`client.js 只应 require('react')，实际拿到 ${name}`)
  }
  // 直接当函数体执行：client.js 是 UMD 风格的自注册脚本，没有 import/export。
  const run = new Function(
    'window', 'globalThis', 'navigator', 'document', 'localStorage', 'require',
    source,
  )
  run(sandbox.window, sandbox.globalThis, sandbox.navigator, sandbox.document, sandbox.localStorage, requireStub)
  const factory = win.__factory
  if (typeof factory !== 'function') throw new Error('client.js 没有调用 __ModuleLoader__.load')
  const mod = factory(requireStub)
  if (mod?.__internals === undefined) throw new Error('client.js 没有导出 __internals')
  return mod.__internals
}

/** 中文文案解析器：直接取 `leaf.zh`，不经过宿主 locale 服务。 */
function zhI18n(internals) {
  return internals.createI18n({
    inject: (deps, apply) => {
      if (deps.includes('locale')) {
        apply({
          locale: { getSnapshot: () => 'zh', resolveText: (leaf) => (leaf && (leaf.zh ?? leaf.en)) },
          on: () => {},
        })
        return
      }
      apply({})
    },
  })
}

const VOID_TAGS = new Set(['input', 'img', 'br', 'hr'])
const ATTR_ALIASES = {
  className: 'class',
  htmlFor: 'for',
  tabIndex: 'tabindex',
  readOnly: 'readonly',
  autoComplete: 'autocomplete',
  spellCheck: 'spellcheck',
}

const escapeHtml = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')

function renderAttrs(props) {
  const out = []
  for (const [key, value] of Object.entries(props)) {
    if (key === 'children' || key === 'key' || key === 'ref' || key.startsWith('on')) continue
    if (value === undefined || value === null || value === false) continue
    if (key === 'style' && typeof value === 'object') {
      const text = Object.entries(value)
        .map(([prop, val]) => `${prop.replace(/[A-Z]/gu, (m) => `-${m.toLowerCase()}`)}:${val}`)
        .join(';')
      out.push(`style="${escapeHtml(text)}"`)
      continue
    }
    const name = ATTR_ALIASES[key] ?? key
    out.push(value === true ? name : `${name}="${escapeHtml(value)}"`)
  }
  return out.length === 0 ? '' : ` ${out.join(' ')}`
}

/**
 * 把假 React 树序列化成 HTML，同时收集量测要用的结构信息。
 * @param {unknown} node
 * @param {{ elements: number, textChars: number, prose: number, ids: Set<string>, refs: { from: string, id: string }[] }} stats
 * @returns {string}
 */
function serialize(node, stats) {
  if (node === null || node === undefined || node === false) return ''
  if (Array.isArray(node)) return node.map((child) => serialize(child, stats)).join('')
  if (typeof node === 'number') {
    stats.textChars += String(node).length
    return String(node)
  }
  if (typeof node === 'string') {
    stats.textChars += node.length
    return escapeHtml(node)
  }
  if (typeof node.type === 'function') return serialize(node.type(node.props), stats)
  const tag = node.type
  if (tag === 'fragment' || tag === 'provider') return serialize(node.children ?? [], stats)

  stats.elements += 1
  const props = node.props ?? {}
  const className = typeof props.className === 'string' ? props.className : ''
  if (className.split(/\s+/u).some((token) => PROSE_CLASSES.has(token))) stats.prose += 1
  if (typeof props.id === 'string') stats.ids.add(props.id)
  for (const [key, value] of Object.entries(props)) {
    if (typeof value !== 'string' || !/^aria-(describedby|labelledby|controls|owns)$/u.test(key)) continue
    for (const id of value.split(/\s+/u)) if (id !== '') stats.refs.push({ from: `${tag}[${key}]`, id })
  }

  const inner = serialize(node.children ?? [], stats)
  if (VOID_TAGS.has(tag)) return `<${tag}${renderAttrs(props)}>`
  return `<${tag}${renderAttrs(props)}>${inner}</${tag}>`
}

/** 页面骨架：只塞插件自己的语义 token 兜底，够排版、不假装是宿主主题。 */
const TOKENS = `:root{
  color-scheme: dark;
  --dsh-content-font-size: 14px;
  --dsw-font-family: -apple-system, "SF Pro Text", "PingFang SC", sans-serif;
  --dsw-alias-label-primary: #e9e9e7;
  --dsw-alias-label-secondary: rgba(233,233,231,.78);
  --dsw-alias-label-tertiary: rgba(233,233,231,.55);
  --dsw-alias-label-primary-inverted: #121212;
  --dsw-alias-bg-base: #131313;
  --dsw-alias-bg-layer-1: #181818;
  --dsw-alias-bg-layer-2: #1c1c1c;
  --dsw-alias-border-l2: rgba(255,255,255,.10);
  --dsw-alias-border-l4: rgba(255,255,255,.22);
  --dsw-alias-brand-primary: #e9e9e7;
  --dsw-alias-interactive-bg-hover: rgba(255,255,255,.07);
  --dsw-alias-link: #8ab4ff;
  --dsw-alias-state-error-primary: #ff7a7a;
  --dsw-specific-sidebar-fill: #0e0e0e;
  --dsw-radius-sm: 8px; --dsw-radius-md: 12px; --dsw-radius-lg: 16px;
  --dsw-elevation-soft: 0 1px 2px rgba(0,0,0,.45);
}
body{margin:0;background:var(--dsw-alias-bg-base);}
`

/**
 * 渲染五页。返回每页的 HTML 与结构统计。
 *
 * fixtures 都是「能渲出真实形态的最小数据」：语气两条、技能两条、热点五条。
 * 它们**不**覆盖交互（点击、保存、失败态）——那些由 `test/client.test.mjs` 负责，
 * 这里只关心版面与结构。
 * @param {string} source client.js 全文
 * @param {{ compact?: boolean }} [options]
 * @returns {{ pages: Record<string, { html: string, stats: object }>, deadCss: string[], unusedCopy: string[], ariaBroken: object[] }}
 */
export function renderPages(source, options = {}) {
  const { css, script } = splitClientSource(source)
  const internals = loadModule(source)
  const i18n = zhI18n(internals)
  const compactClass = options.compact === true ? ' mcs-compact' : ''

  const render = (component, props) => {
    const stats = { elements: 0, textChars: 0, prose: 0, ids: new Set(), refs: [] }
    const tree = internals[component](props)
    const body = serialize(tree, stats)
    return {
      tree,
      body,
      stats: {
        elements: stats.elements,
        textChars: stats.textChars,
        prose: stats.prose,
        refs: stats.refs,
      },
      ids: stats.ids,
    }
  }

  const tones = {
    status: 'ready',
    error: '',
    dropped: 0,
    extract: { available: true, canFetch: true },
    builtin: [
      {
        id: 'restrained',
        builtIn: true,
        name: { zh: '克制陈述', en: 'Restrained' },
        hint: { zh: '社会民生、调查报道', en: 'Society, investigations' },
        body: `## 声音\n短句，不铺陈。\n## 句式\n主谓宾，一句一件事。\n## 用词\n少形容词。\n## 结构\n先结论后细节。\n## 不许\n不写评价词。\n${'补白。'.repeat(40)}`,
      },
      {
        id: 'ledger',
        builtIn: true,
        name: { zh: '账本口吻', en: 'Ledger' },
        hint: { zh: '商业、财报', en: 'Business' },
        body: `## 声音\n数字先行。\n## 句式\n短句列举。\n${'补白。'.repeat(40)}`,
      },
    ],
    personal: [],
  }

  const startProps = (preset) => ({
    preset,
    onPreset: () => {},
    choice: { style: 'magazine', theme: 'indigo-porcelain' },
    onStyle: () => {},
    onTheme: () => {},
    onBrand: () => {},
    onStart: () => {},
    error: '',
    busy: false,
    status: 'idle',
    baseId: `p-${preset}`,
    i18n,
    video: internals.DEFAULT_VIDEO,
    onSize: () => {},
    onVoice: () => {},
    onEngine: () => {},
    onCustomSize: () => {},
    api: {},
    writer: 'khazix-writer',
    writerOptions: internals.writerOptions(['khazix-writer'], []),
    onWriter: () => {},
    tone: 'restrained',
    tones,
    onTone: () => {},
    onManageTones: () => {},
  })

  const hotItems = [
    { rank: 1, title: '八家科技公司支持后量子密码迁移，OpenAI 与 Anthropic 披露模型发现密码学弱点', url: 'https://aihot.news/items/1', storyUrl: 'https://aihot.news/story/1', sources: ['A', 'B', 'C'], sourceCount: 7, updated: '12-09 06:48' },
    { rank: 2, title: 'OpenAI 叫停 AI 攻破解密，NSA 拟议行业限制', url: 'https://aihot.news/items/2', storyUrl: '', sources: ['A'], sourceCount: 3, updated: '12-09 07:17' },
    { rank: 3, title: 'MiniMax 称 M4 重回前沿，内部评分仅 50 分', url: '', storyUrl: '', sources: [], sourceCount: 2, updated: '12-09 04:03' },
    { rank: 4, title: '谷歌 Antigravity 周活破 500 万，将重置额度', url: 'https://aihot.news/items/4', storyUrl: '', sources: [], sourceCount: 2, updated: '12-08 20:52' },
    { rank: 5, title: '黄仁勋复任后赴国会作证，承认芯片转运中国', url: 'https://aihot.news/items/5', storyUrl: '', sources: [], sourceCount: 1, updated: '12-08 18:10' },
  ]

  const hot = render('HotPage', {
    hot: {
      status: 'ready',
      source: 'aihot',
      kind: 'ranked',
      label: 'AIHOT',
      title: 'AIHOT',
      site: 'https://aihot.news',
      note: '多个独立信源正在同时讨论的事件，按名次排列；时间为北京时间。',
      fetchedAt: new Date(Date.now() - 60_000).toISOString(),
      availableSources: [
        { id: 'aihot', label: 'AIHOT', kind: 'ranked', site: 'https://aihot.news' },
        { id: 'sspai', label: '少数派', kind: 'latest', site: 'https://sspai.com' },
      ],
      error: '',
      items: hotItems,
    },
    text: i18n.text,
    lang: 'zh',
    onRefresh: () => {},
    onSource: () => {},
    onStart: () => {},
    onCopy: () => {},
    onGoStart: () => {},
    busy: false,
    preset: 'video',
    onPreset: () => {},
    video: internals.DEFAULT_VIDEO,
    writerEntry: internals.writerEntry('khazix-writer', internals.writerOptions(['khazix-writer'], [])),
    toneEntry: { id: 'restrained', name: { zh: '克制陈述', en: 'Restrained' } },
    fallback: null,
    picked: [],
    onPick: () => {},
    onMashup: () => {},
    onCopyMashup: () => {},
    onClearPicked: () => {},
    baseId: 'hot',
  })

  const works = render('WorksPage', {
    works: {
      ...internals.EMPTY_WORKS,
      status: 'ready',
      root: '/Users/me/Documents/DSH/内容工作台',
      displayRoot: '~/Documents/DSH/内容工作台',
      defaultRoot: '/Users/me/Documents/DSH/内容工作台',
      exists: true,
      total: 1,
      items: [{
        id: '2026-12-08-hello',
        title: '离开 11 天，市值暴涨近 1 万亿：黄仁勋回归英伟达后做了什么',
        kind: 'page',
        entry: 'index.html',
        cover: null,
        style: 'magazine',
        theme: 'indigo-porcelain',
        mtime: Date.now() - 3600_000,
        files: [{ path: 'index.html' }, { path: 'article.md' }],
        folder: '/Users/me/Documents/DSH/内容工作台/2026-12-08-hello',
      }],
    },
    text: i18n.text,
    api: {},
    onOpen: () => {},
    onRemix: () => {},
    onEdit: () => {},
    onRemove: () => {},
    onRefresh: () => {},
    onStart: () => {},
    reveal: null,
    onReveal: () => {},
    lang: 'zh',
    removing: null,
  })

  const tonesPage = render('TonesPage', {
    tones,
    tone: 'restrained',
    onTone: () => {},
    onSave: async () => ({ ok: true }),
    onRemove: async () => ({ ok: true }),
    onAnalyze: async () => ({ ok: true }),
    onAskAgent: () => {},
    onExtractTone: async () => ({ ok: true }),
    text: i18n.text,
    baseId: 'tones',
    workSamples: [],
    onReadWorkSample: async () => '',
  })

  const settings = render('SettingsPage', {
    store: { subscribe: () => () => {}, get: () => true, set: () => {} },
    i18n,
    onEntryChange: () => {},
    baseId: 'settings',
    works: {
      ...internals.EMPTY_WORKS,
      status: 'ready',
      root: '/Users/me/Documents/DSH/内容工作台',
      displayRoot: '~/Documents/DSH/内容工作台',
      defaultRoot: '/Users/me/Documents/DSH/内容工作台',
      exists: true,
    },
    api: {
      ttsCreds: async () => ({ providers: {}, configPath: '/Users/me/.dsh/multichannel-story/tts.json' }),
      resetRoot: async () => ({}),
      setRoot: async () => ({}),
    },
    reveal: () => Promise.resolve(true),
    pickDirectory: undefined,
    onRootSaved: () => {},
    onReveal: () => {},
    skills: {
      status: 'ready',
      total: 2,
      othersTotal: 0,
      others: [],
      curated: [
        { name: 'khazix-writer', present: true, description: '长文写作', license: 'MIT' },
        { name: 'aws-wechat-article-writing', present: false, description: '', license: '' },
      ],
      pool: { root: '/Users/me/.dsh/multichannel-story/skills', entries: [] },
      error: '',
    },
    poolBusy: '',
    onPoolToggle: () => {},
  })

  const pages = {}
  for (const [name, page] of Object.entries({
    'start-deck': render('StartPage', startProps('deck')),
    'start-video': render('StartPage', startProps('video')),
    hot,
    works,
    tones: tonesPage,
    settings,
  })) {
    const ariaBroken = []
    for (const ref of page.stats.refs) if (!page.ids.has(ref.id)) ariaBroken.push({ ...ref, page: name })
    pages[name] = {
      html: `<!doctype html><meta charset="utf-8"><style>${TOKENS}\n${css}</style><div class="frame"><div class="mcs-root${compactClass}" style="height:auto;min-height:100vh">${page.body}</div></div>`,
      stats: { ...page.stats, refs: page.stats.refs.length },
    }
    pages[name].ariaBroken = ariaBroken
  }

  return {
    pages,
    compactWidth: internals.COMPACT_WIDTH,
    deadCss: deadCssClasses({ css, script }),
    unusedCopy: unusedCopyKeys(script),
    ariaBroken: Object.values(pages).flatMap((page) => page.ariaBroken),
  }
}

// ---------------------------------------------------------------- 浏览器量测

/** 交给 ego-browser 的脚本：同一批页面在几种宽度 / 字号下量溢出与关键控件尺寸。 */
function measureScript(dir, pages, compactWidth) {
  const list = JSON.stringify(pages)
  const base = JSON.stringify(`file://${dir}/`)
  const breakpoint = Number.isFinite(compactWidth) ? compactWidth : 880
  return `
const task = await taskSpace("mcs preview measure");
const page = task.page("p1");
const pages = ${list};
const base = ${base};
const compactUnder = ${breakpoint};
const widths = [880, 420, 300];
const fonts = [14, 20];
const rows = [];
for (const width of widths) {
  await page.cdp("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
  for (const font of fonts) {
    for (const name of pages) {
      // 宽度低于断点时，宿主渲染的是紧凑版（isCompactLayout）：量测也照这个来，
      // 否则量的是「应用里根本不会出现的那一版」。
      const variant = width < compactUnder ? "--compact" : "";
      await page.goto(base + name + variant + ".html");
      await page.evaluate((fs) => {
        document.documentElement.style.setProperty('--dsh-content-font-size', fs + 'px');
      }, font);
      await page.waitForTimeout(80);
      const m = await page.evaluate(() => {
        const root = document.querySelector('.mcs-root');
        // 只报「文字真的被裁掉」的元素：表单控件自己的滚动、sr-only、
        // 以及刻意做了 ellipsis 的标题都不算问题。
        const clipped = [...root.querySelectorAll('*')]
          .filter((n) => !['INPUT', 'TEXTAREA', 'SELECT'].includes(n.tagName))
          .filter((n) => !String(n.className).includes('mcs-sr-only'))
          .filter((n) => n.scrollWidth > n.clientWidth + 2)
          .filter((n) => (n.textContent || '').trim() !== '')
          .filter((n) => {
            const style = getComputedStyle(n);
            return (style.overflowX === 'hidden' || style.overflowX === 'clip')
              && !style.textOverflow.includes('ellipsis');
          })
          .map((n) => String(n.className).split(' ')[0]);
        const cta = root.querySelector('.mcs-cta');
        const pageBox = document.querySelector('.mcs-page');
        return {
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          // 内容比容器宽、被 .mcs-main 的滚动容器吃掉：页面本身不滚，但右边真的看不见了。
          pageOverflow: pageBox ? Math.max(0, pageBox.scrollWidth - pageBox.clientWidth) : 0,
          clipped: [...new Set(clipped)],
          ctaHeight: cta ? Math.round(cta.getBoundingClientRect().height) : null,
          pageHeight: pageBox ? Math.round(pageBox.getBoundingClientRect().height) : null,
        };
      });
      rows.push({ width, font, name, ...m });
    }
  }
}
await page.cdp("Emulation.clearDeviceMetricsOverride", {});
console.log("MCS_MEASURE " + JSON.stringify(rows));
`
}

/**
 * 用 ego-browser 量真布局。没装就返回 `{ skipped: 'reason' }`，不影响结构审计。
 * @param {string} dir HTML 目录
 * @param {string[]} pages 页名
 * @returns {{ rows?: object[], skipped?: string }}
 */
export function measureInBrowser(dir, pages, compactWidth) {
  const probe = spawnSync('ego-browser', ['--version'], { encoding: 'utf8' })
  if (probe.error !== undefined && probe.error.code === 'ENOENT') {
    return { skipped: '没找到 ego-browser（界面量测依赖它）；结构审计不受影响' }
  }
  const run = spawnSync('ego-browser', ['nodejs'], { input: measureScript(dir, pages, compactWidth), encoding: 'utf8', timeout: 180_000 })
  if (run.error !== undefined) return { skipped: `ego-browser 启动失败：${run.error.message}` }
  // ego-browser 的 nodejs 运行器把脚本的 console.log 写在 **stderr** 上（不是 stdout），
  // 所以两边一起找；取最后一条，避免前面有被打断的旧行。
  const output = `${String(run.stdout ?? '')}\n${String(run.stderr ?? '')}`
  const line = output.split('\n').reverse().find((item) => item.startsWith('MCS_MEASURE '))
  if (line === undefined) {
    const detail = `${String(run.stderr ?? '')}\n${String(run.stdout ?? '')}`.trim().split('\n')
      .filter((item) => !item.includes('Ego Lite update is available'))
      .slice(-6)
      .join(' / ')
    return { skipped: `ego-browser 没有回量测结果：${detail.slice(0, 600)}` }
  }
  return { rows: JSON.parse(line.slice('MCS_MEASURE '.length)) }
}

// ---------------------------------------------------------------- CLI

/**
 * 取某个 git 版本里的 client.js。
 * 只走 `spawnSync` + 参数数组，不打开 shell 选项：平台审计对「同步 exec 族」与
 * 打开 shell 的写法都有硬规则（见 `scripts/platform-audit.cjs`），注释里也别把那些
 * 写法原样写出来——审计是文本级的，写进注释一样会红。
 * @param {string} ref
 * @returns {string}
 */
function runGit(ref) {
  const run = spawnSync('git', ['show', `${ref}:${CLIENT_REPO_PATH}`], {
    cwd: PKG_DIR,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if (run.error !== undefined) throw new Error(`git 没跑起来：${run.error.message}`)
  if (run.status !== 0) throw new Error(`取不到 ${ref} 的 client.js：${String(run.stderr ?? '').trim()}`)
  return String(run.stdout ?? '')
}

function formatRow(label, left, right) {
  const delta = (a, b) => {
    if (typeof a !== 'number' || typeof b !== 'number') return '—'
    const diff = b - a
    if (diff === 0) return '±0'
    return `${diff > 0 ? '+' : ''}${diff}`
  }
  return `  ${label.padEnd(12)} ${String(left).padStart(6)} → ${String(right).padStart(6)}  (${delta(left, right)})`
}

/**
 * 已知开关白名单：带值开关缺值/空值/以 `-` 开头都报错，未知开关也报错，
 * 绝不把下一个 `--flag` 或 `-x` 当成目录名或 git ref；同时支持 `--flag=value` 写法。
 */
const CLI_SPEC = {
  '--out': 'value',
  '--against': 'value',
  '--check': 'boolean',
  '--measure': 'boolean',
}

export function parseCliArgs(argv) {
  const args = argv.slice(2)
  const flags = new Set()
  const values = {}
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    const eq = token.startsWith('--') ? token.indexOf('=') : -1
    const name = eq === -1 ? token : token.slice(0, eq)
    const inline = eq === -1 ? undefined : token.slice(eq + 1)
    const kind = Object.hasOwn(CLI_SPEC, name) ? CLI_SPEC[name] : undefined
    if (kind === undefined) throw new Error(`未知参数：${token}`)
    if (kind === 'boolean') {
      if (inline !== undefined) throw new Error(`${name} 是开关，不接受 = 值`)
      flags.add(name)
      continue
    }
    const value = inline !== undefined ? inline : args[(index += 1)]
    if (value === undefined || value === '' || value.startsWith('-')) {
      throw new Error(`${name} 需要一个值（不能为空，也不能以 - 开头）`)
    }
    values[name] = value
  }
  return {
    has: (flag) => flags.has(flag) || Object.hasOwn(values, flag),
    value: (flag, fallback = '') => (Object.hasOwn(values, flag) ? values[flag] : fallback),
  }
}

function main(argv) {
  let cli
  try {
    cli = parseCliArgs(argv)
  } catch (error) {
    console.error(`错误：${error.message}`)
    process.exitCode = 2
    return
  }
  const { has, value } = cli

  const source = readFileSync(CLIENT_FILE, 'utf8')
  const outDir = resolve(value('--out', join(tmpdir(), 'mcs-preview')))
  mkdirSync(outDir, { recursive: true })

  const current = renderPages(source)
  const pages = Object.keys(current.pages)

  for (const name of pages) {
    writeFileSync(join(outDir, `${name}.html`), current.pages[name].html)
  }
  const compact = renderPages(source, { compact: true })
  for (const name of pages) {
    writeFileSync(join(outDir, `${name}--compact.html`), compact.pages[name].html)
  }

  console.log(`渲染 ${pages.length} 页 ×2（展开 / 窄面板）→ ${outDir}`)
  console.log('')
  console.log('结构指标（越小越简洁；prose = 解释段数量）：')
  for (const name of pages) {
    const stats = current.pages[name].stats
    console.log(`  ${name.padEnd(12)} elements=${String(stats.elements).padStart(4)}  text=${String(stats.textChars).padStart(5)}  prose=${String(stats.prose).padStart(2)}`)
  }

  const failed = []
  if (current.deadCss.length > 0) {
    failed.push(`死 CSS：${current.deadCss.join(', ')}`)
  }
  if (current.unusedCopy.length > 0) {
    failed.push(`没人用的 COPY 键：${current.unusedCopy.join(', ')}`)
  }
  if (current.ariaBroken.length > 0) {
    failed.push(...current.ariaBroken.map((ref) => `aria 断链：${ref.page} ${ref.from} → ${ref.id}`))
  }

  console.log('')
  console.log(failed.length === 0
    ? '审计：死 CSS / 未用文案 / aria 断链 三项均无问题'
    : ['审计：', ...failed.map((line) => `  - ${line}`)].join('\n'))

  const against = value('--against', '')
  if (against !== '') {
    const before = renderPages(runGit(against))
    console.log('')
    console.log(`与 ${against} 对比：`)
    for (const name of pages) {
      const a = before.pages[name]?.stats
      const b = current.pages[name].stats
      if (a === undefined) continue
      console.log(`  ${name}`)
      console.log(formatRow('elements', a.elements, b.elements))
      console.log(formatRow('textChars', a.textChars, b.textChars))
      console.log(formatRow('prose', a.prose, b.prose))
    }
  }

  if (has('--measure')) {
    const measured = measureInBrowser(outDir, pages, current.compactWidth)
    console.log('')
    if (measured.skipped !== undefined) {
      console.log(`布局量测跳过：${measured.skipped}`)
      console.log('装了 ego-browser 之后重跑这一条，会补测「溢出 / 被裁控件 / 主按钮高度」。')
    } else {
      const bad = measured.rows.filter((row) => row.docOverflow > 0 || row.pageOverflow > 0 || row.clipped.length > 0)
      console.log(`布局量测（宽 880 / 420 / 300 × 字号 14 / 20；< ${current.compactWidth}px 用紧凑版）：`)
      for (const row of measured.rows) {
        const flag = row.docOverflow > 0 || row.pageOverflow > 0 || row.clipped.length > 0 ? '✗' : '✓'
        console.log(`  ${flag} ${String(row.width).padStart(3)}px fs=${String(row.font).padStart(2)} ${row.name.padEnd(12)} doc=${String(row.docOverflow).padStart(3)} page=${String(row.pageOverflow).padStart(3)} clipped=${row.clipped.join(',') || '—'} cta=${row.ctaHeight === null ? '—' : `${row.ctaHeight}px`}`)
      }
      if (bad.length > 0) failed.push(`布局：${bad.length} 个组合有溢出或被裁控件`)
    }
  }

  if (has('--check') && failed.length > 0) {
    console.error('')
    console.error(`--check 失败：${failed.length} 项`)
    process.exitCode = 1
  }
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) main(process.argv)
