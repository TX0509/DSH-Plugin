/**
 * 浏览器半边（client.js）的单元测试：用假的 window / React / slots 验证
 * 模块形态、双语完整性、偏好存储、左侧导航与预设的键盘交互，
 * 以及三个 slot 的注册。
 *
 * 不渲染真实 DOM，也不联网——真实观感仍需在有浏览器控制的环境里看。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_FILE = join(PLUGIN_DIR, 'client.js')
// 与 scripts/check-package.cjs 共用同一份「色卡数据切片」，不要各写一份锚点。
const { splitThemes } = createRequire(import.meta.url)(join(PLUGIN_DIR, 'scripts', 'theme-block.cjs'))

// ---------------------------------------------------------------- 假环境

const storage = new Map()
const fakeElement = () => ({ dataset: {}, textContent: '', remove() {} })
const fakeDocument = () => ({ head: { appendChild() {} }, createElement: fakeElement })

/**
 * 渲染上下文：为 hook 提供「同一组件两次渲染之间保持状态」的能力。
 * 单测里直接调用组件函数（renderCtx 为 null）时，hook 退化成无状态版本。
 */
let renderCtx = null

const react = {
  // 真实 React 会把 children 放进 props；这里同步一份，函数组件才能取到 children。
  createElement: (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children },
    children,
  }),
  useState(initial) {
    const ctx = renderCtx
    const initialValue = () => (typeof initial === 'function' ? initial() : initial)
    if (ctx === null) return [initialValue(), () => {}]
    const index = ctx.cursor++
    ctx.slots[index] ??= { value: initialValue() }
    const slot = ctx.slots[index]
    return [slot.value, (next) => {
      slot.value = typeof next === 'function' ? next(slot.value) : next
      ctx.rerender()
    }]
  },
  useEffect(fn) {
    // 只在首次挂载时收集（等价于 deps: []）。
    if (renderCtx !== null && renderCtx.mountEffects !== null) renderCtx.mountEffects.push(fn)
  },
  useRef(value) {
    const ctx = renderCtx
    if (ctx === null) return { current: value }
    const index = ctx.cursor++
    ctx.slots[index] ??= { ref: { current: value } }
    return ctx.slots[index].ref
  },
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  useId: () => (renderCtx === null ? 'test' : renderCtx.id),
}

/**
 * 挂载一个组件：首次渲染 + 运行动效。返回的 ctx 每次 setState 都会同步重渲染，
 * 这样「点一下 → 看更新后的树」在测试里成立。
 */
function mount(component, props, options = {}) {
  const ctx = {
    id: options.id ?? 'test',
    slots: [],
    cursor: 0,
    mountEffects: [],
    tree: null,
    rerender() {
      ctx.cursor = 0
      renderCtx = ctx
      try {
        ctx.tree = component(props)
      } finally {
        renderCtx = null
      }
    },
  }
  ctx.rerender()
  const effects = ctx.mountEffects
  ctx.mountEffects = null
  for (const effect of effects) {
    const cleanup = effect()
    if (typeof cleanup === 'function') ctx.cleanup = cleanup
  }
  return ctx
}

let loaded
globalThis.window = {
  __ModuleLoader__: {
    load: (spec) => {
      loaded = spec
    },
  },
  localStorage: {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => {
      storage.set(key, String(value))
    },
  },
}
globalThis.document = fakeDocument()
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })

await import(pathToFileURL(CLIENT_FILE).href)

const fakeRequire = (name) => {
  if (name === 'react') return react
  throw new Error(`unexpected require: ${name}`)
}

const module = loaded.factory(fakeRequire)
const internals = module.__internals

function fakeContext(options = {}) {
  const injections = []
  const serviceInjections = []
  const registers = []
  const effects = []
  const cleanups = []
  const started = []
  const selected = []
  return {
    injections,
    serviceInjections,
    registers,
    effects,
    cleanups,
    started,
    selected,
    ctx: {
      inject: (services, callback) => {
        serviceInjections.push(services.join(','))
        const scope = {
          locale: {
            getSnapshot: () => ({ active: options.active ?? 'zh' }),
            on: () => () => {},
            ...(options.resolveText === undefined ? {} : { resolveText: options.resolveText }),
          },
        }
        if (services.includes('betterSidebar')) {
          if (options.betterSidebar === undefined) return () => {}
          scope.betterSidebar = options.betterSidebar
        }
        callback(scope)
        return () => {}
      },
      effect: (fn, label) => {
        effects.push(label)
        const cleanup = fn()
        cleanups.push(typeof cleanup === 'function' ? cleanup : () => {})
        return typeof cleanup === 'function' ? cleanup : () => {}
      },
      slots: {
        inject: (key, callback) => {
          injections.push({ key, callback })
          return () => {}
        },
        register: (definition, component) => {
          const entry = { definition, component, disposed: false }
          registers.push(entry)
          return () => {
            entry.disposed = true
          }
        },
      },
      uiWorkspace: {
        startSession: (...args) => {
          started.push(args)
          if (options.startThrows === true) throw new Error('boom')
          if (options.startSession !== undefined) return options.startSession(...args)
          return Promise.resolve()
        },
        ...(options.pickDirectory === undefined ? {} : { pickDirectory: options.pickDirectory }),
      },
      layout: { selectPanel: (id) => selected.push(id) },
    },
  }
}

/** 遍历假 React 树：展开函数组件，收集所有元素。 */
function flatten(node, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out)
    return out
  }
  if (typeof node.type === 'function') {
    flatten(node.type(node.props), out)
    return out
  }
  out.push(node)
  for (const child of node.children ?? []) flatten(child, out)
  return out
}

const texts = (node) => flatten(node).flatMap((element) => (element.children ?? []).filter((child) => typeof child === 'string'))
const byClass = (tree, className) => flatten(tree).find((element) => element.props.className === className)
const byClassAll = (tree, className) => flatten(tree).filter((element) => element.props.className === className)
const byRole = (tree, role) => flatten(tree).filter((element) => element.props.role === role)

/** 作品页 / 设置页要用到的 works 状态；默认「读到位置、还没有作品」。 */
const sampleWorks = (overrides = {}) => ({
  ...internals.EMPTY_WORKS,
  status: 'ready',
  root: '/tmp/mcs-works',
  displayRoot: '~/Documents/DSH/内容工作台',
  defaultRoot: '/tmp/mcs-default',
  exists: true,
  items: [],
  total: 0,
  error: '',
  ...overrides,
})

/** 假的作品接口：只实现组件用到的四个方法，不联网。 */
const fakeWorksApi = (options = {}) => ({
  load: async () => options.load ?? sampleWorks(),
  setRoot: async (path) => (options.setRoot === undefined ? sampleWorks({ root: path }) : options.setRoot(path)),
  resetRoot: async () => (options.resetRoot === undefined ? sampleWorks({ root: '/tmp/mcs-default' }) : options.resetRoot()),
  fileUrl: (id, rel) => `multichannel-story/works/${encodeURIComponent(id)}/${rel}`,
})

/** 等微任务与几个宏任务：组件的 fetch 链、setState 回调都在这一轮里收敛。 */
const settle = async (rounds = 5) => {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}


function renderPanel(fake) {
  const i18n = internals.createI18n(fake.ctx)
  const panel = internals.makePanel({ ctx: fake.ctx, store: internals.createStore(true), i18n })
  return panel()
}

/** 左侧导航里某个视图的入口：按 data-view 取，不按位置取（入口顺序可能变）。 */
function navTo(tree, view) {
  const button = flatten(tree).find((element) => element.type === 'button' && element.props['data-view'] === view)
  assert.ok(button !== undefined, `找不到 data-view=${view} 的导航入口`)
  return button
}

/** 挂载「带状态」的真实 Panel：busy / 错误 / 真实 onEntryChange 都能验。 */
function mountPanel(fake, options = {}) {
  const i18n = internals.createI18n(fake.ctx)
  const store = options.store ?? internals.createStore(true)
  const Panel = internals.makePanel({ ctx: fake.ctx, store, i18n, host: options.host })
  const mounted = mount(Panel, {}, { id: options.id ?? 'test' })
  mounted.store = store
  return mounted
}

// ---------------------------------------------------------------- 模块形态与文案

test('模块以包名注册到 __ModuleLoader__，并导出 apply / inject', () => {
  assert.equal(loaded.id, 'dsh-multichannel-story')
  assert.equal(typeof module.apply, 'function')
  assert.deepEqual(module.inject, ['slots', 'uiWorkspace'])
  // 写入草稿的是自然语言指令，不是斜杠命令：追加到已有草稿后面时斜杠会失去命令语义。
  assert.equal(typeof internals.START_PREFIX.zh, 'string')
  assert.equal(typeof internals.START_PREFIX.en, 'string')
  assert.ok(!internals.START_PREFIX.zh.trimStart().startsWith('/'), '草稿指令不能以 / 开头')
  assert.ok(!internals.START_PREFIX.en.trimStart().startsWith('/'), '草稿指令不能以 / 开头')
  assert.ok(internals.START_PREFIX.zh.includes('multichannel-story'))
  assert.ok(internals.START_PREFIX.en.includes('multichannel-story'))
})

test('每个文案叶子都有中英文，数组条目数一致', () => {
  const walk = (value, path) => {
    if (typeof value === 'string') return
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) walk(item, `${path}[${index}]`)
      return
    }
    if (value !== null && typeof value === 'object') {
      // 文案叶子是 {zh, en}；放行的键会让界面出现空白。
      if (typeof value.zh === 'string' || typeof value.en === 'string') {
        assert.ok(typeof value.zh === 'string' && value.zh !== '', `${path} 缺中文`)
        assert.ok(typeof value.en === 'string' && value.en !== '', `${path} 缺英文`)
        return
      }
      for (const [key, child] of Object.entries(value)) walk(child, `${path}.${key}`)
    }
  }
  walk(internals.COPY, 'COPY')
  for (const preset of internals.PRESETS) walk(preset, `PRESET:${preset.id}`)
  assert.equal(internals.COPY.steps, undefined, '流程步骤已从界面移除')
  assert.equal(internals.COPY.tips, undefined, '开跑前检查已从界面移除')
  assert.equal(internals.PRESETS.length, 3)
})

test('中文文案里不留繁体，预设提示词都以技能名开头', () => {
  assert.ok(!JSON.stringify(internals.COPY).includes('環境'), '简体文案里不应出现繁体「環境」')
  for (const preset of internals.PRESETS) {
    for (const leaf of [preset.title, preset.desc, preset.tag, preset.prompt]) {
      assert.ok(typeof leaf.zh === 'string' && leaf.zh !== '', `${preset.id} 的中文缺失`)
    }
  }
  const text = (leaf) => leaf.zh
  for (const preset of internals.PRESETS) {
    const prompt = internals.promptFor(preset.id, text)
    assert.ok(prompt.startsWith(internals.START_PREFIX.zh), '写入的指令要点名技能')
    assert.ok(prompt.includes('multichannel-story'))
    // 回归：斜杠命令只在整段草稿以 / 开头时生效；startSession 会复用已有草稿的空白会话，
    // 追加进去的文本不在开头，所以写入内容必须不是斜杠命令。
    assert.ok(!prompt.startsWith('/'), '写入草稿的指令不能是斜杠命令')
  }
  assert.equal(internals.promptFor('nope', text), internals.promptFor('deck', text), '未知预设回退第一档')
})

test('写入草稿的指令末尾留内容占位，并说明可以贴正文或上传文件', () => {
  for (const preset of internals.PRESETS) {
    const zh = internals.promptFor(preset.id, (leaf) => leaf.zh)
    assert.ok(zh.startsWith(internals.START_PREFIX.zh), '指令仍以技能名开头')
    assert.ok(zh.endsWith(internals.COPY.contentHint.zh), '内容占位要留在指令末尾，光标落在它后面')
    // 占位单独成段：正文贴在它下面，而不是粘进指令句子里。
    assert.ok(zh.includes(`\n\n${internals.COPY.contentHint.zh}`), '内容占位要另起一段')
    const en = internals.promptFor(preset.id, (leaf) => leaf.en)
    assert.ok(en.endsWith(internals.COPY.contentHint.en), '英文指令同样要有占位')
  }
  // 宿主输入框自己支持传文件，占位里两条路都要提到，否则用户以为只能粘贴。
  assert.ok(internals.COPY.contentHint.zh.includes('上传'), '中文要提到上传文件')
  assert.ok(internals.COPY.contentHint.en.includes('upload'), '英文要提到上传文件')
  // 推文/网页链接与现成截图也要写在占位里：这是技能里 ego-browser 硬触发的素材入口，
  // 用户不贴链接或截图，agent 就没法判断要不要抓原帖。
  for (const token of ['推文', '链接', '截图']) {
    assert.ok(internals.COPY.contentHint.zh.includes(token), `中文占位要提到${token}`)
  }
  for (const token of ['tweet', 'link', 'screenshot']) {
    assert.ok(internals.COPY.contentHint.en.includes(token), `英文占位要提到 ${token}`)
  }
})

test('产物卡片带装饰缩略图：内联 SVG 线稿，且不进无障碍树', () => {
  const { ctx } = fakeContext()
  const i18n = internals.createI18n(ctx)
  assert.deepEqual(
    Object.keys(internals.PRESET_ART).sort(),
    internals.PRESETS.map((preset) => preset.id).sort(),
    '每档产物都要有自己的图形',
  )
  for (const [id, parts] of Object.entries(internals.PRESET_ART)) {
    assert.ok(Array.isArray(parts) && parts.length >= 3, `${id} 的图形不能是空壳`)
    for (const [tag, props] of parts) {
      // 只承认实际在用的两种图元：出现新标签说明图形数据变了，这条要同步放宽。
      assert.ok(['rect', 'path'].includes(tag), `${id} 里出现未知图形 ${tag}`)
      // 图形只描述几何：颜色、线宽由 CSS token 给，避免在 JS 里写死颜色。
      assert.equal(props.stroke, undefined, `${id} 不能在图形上写死描边色`)
      assert.equal(props.fill, undefined, `${id} 不能在图形上写死填充色`)
    }
  }

  const tree = internals.Presets({
    value: 'deck',
    onChange: () => {},
    presets: internals.PRESETS,
    text: i18n.text,
    label: '产物',
    baseId: 'test',
  })
  const thumbs = flatten(tree).filter((element) => element.props.className === 'mcs-preset-thumb')
  assert.equal(thumbs.length, internals.PRESETS.length, '三档各一张缩略图')
  for (const thumb of thumbs) {
    assert.equal(thumb.type, 'svg', '缩略图是内联 SVG，不是外部位图')
    assert.equal(thumb.props['aria-hidden'], true, '装饰图不进无障碍树')
    assert.equal(thumb.props.viewBox, '0 0 112 72')
    const shapes = flatten(thumb).filter((element) => element.type !== 'svg')
    assert.ok(shapes.length >= 3, '图形要真的画出来')
  }
  // 标题会 ellipsis 截断，所以必须带 title 才能悬停看全称；无障碍名仍指标题节点。
  for (const radio of flatten(tree).filter((element) => element.props.role === 'radio')) {
    const title = flatten(tree).find((element) => element.props.id === radio.props['aria-labelledby'])
    assert.equal(title?.props.className, 'mcs-preset-title', '单选项的无障碍名要指向标题')
    assert.equal(title.props.title, title.children[0], '标题的 title 要等于全称（截断后可悬停查看）')
  }
})

test('非中英界面回退英文，不把中文塞给英文用户', () => {
  const { ctx } = fakeContext({ active: 'fr' })
  const i18n = internals.createI18n(ctx)
  assert.equal(i18n.text({ zh: '中文', en: 'English' }), 'English')
  assert.equal(i18n.text({ zh: '中文' }), '中文', '只有中文时仍要显示出来')
  assert.equal(i18n.text('纯字符串'), '纯字符串')
  assert.equal(i18n.text(undefined), '')
})

test('宿主提供 resolveText 时以它为准（回退链由宿主决定）', () => {
  const { ctx } = fakeContext({ resolveText: (leaf) => `resolved:${leaf.en}` })
  const i18n = internals.createI18n(ctx)
  assert.equal(i18n.text({ zh: '中文', en: 'English' }), 'resolved:English')
})

test('resolveText 返回空串或 undefined 时走本地兜底，不显示空白', () => {
  for (const empty of ['', undefined, null]) {
    const { ctx } = fakeContext({ resolveText: () => empty })
    const i18n = internals.createI18n(ctx)
    assert.equal(i18n.text({ zh: '中文', en: 'English' }), '中文', `resolveText 返回 ${String(empty)} 时应回退`)
  }
})

test('locale 是 zh-CN / zh-Hans 时仍命中 zh 文案', () => {
  for (const active of ['zh-CN', 'zh-hans']) {
    const { ctx } = fakeContext({ active })
    const i18n = internals.createI18n(ctx)
    assert.equal(i18n.text({ zh: '中文', en: 'English' }), '中文', `${active} 应命中 zh`)
  }
})

// ---------------------------------------------------------------- 偏好存储

test('偏好默认显示；写入 off 后为隐藏，重写 on 恢复', () => {
  storage.clear()
  assert.equal(internals.readPreference(), true)
  internals.writePreference(false)
  assert.equal(storage.get(internals.PREF_KEY), 'off')
  assert.equal(internals.readPreference(), false)
  internals.writePreference(true)
  assert.equal(internals.readPreference(), true)
})

test('localStorage 不可用时读取失败退回默认显示，不抛错', () => {
  const saved = globalThis.window.localStorage
  globalThis.window.localStorage = {
    getItem() {
      throw new Error('denied')
    },
    setItem() {
      throw new Error('denied')
    },
  }
  try {
    assert.equal(internals.readPreference(), true)
  } finally {
    globalThis.window.localStorage = saved
  }
})

test('store 订阅/取消订阅与去重', () => {
  const store = internals.createStore(true)
  const seen = []
  const off = store.subscribe(() => seen.push(store.get()))
  store.set(false)
  store.set(false)
  store.set(true)
  off()
  store.set(false)
  assert.deepEqual(seen, [false, true])
})

// ---------------------------------------------------------------- 开始页

/** 开始页的默认 props：风格与配色停在「自动」，各用例只覆盖自己关心的字段。 */
const startPageProps = (overrides = {}) => ({
  preset: 'deck',
  onPreset: () => {},
  choice: { ...internals.DEFAULT_CHOICE },
  onStyle: () => {},
  onTheme: () => {},
  onStart: () => {},
  error: '',
  busy: false,
  status: 'idle',
  baseId: 'test',
  i18n: internals.createI18n(fakeContext().ctx),
  ...overrides,
})

test('开始页：标题、三档预设、主按钮只写「开始」', () => {
  const { ctx } = fakeContext()
  const i18n = internals.createI18n(ctx)
  const tree = internals.StartPage(startPageProps({ preset: 'video' }))
  const all = texts(tree)
  for (const expected of [
    internals.COPY.startTitle.zh,
    internals.PRESETS[1].title.zh,
  ]) {
    assert.ok(all.includes(expected), `开始页应有「${expected}」，实际：${all.join(' | ')}`)
  }
  // 回归：导语、kicker、小节标题、CTA 旁注、右侧检查/流程、提示词预览都从页面移除了。
  for (const className of ['mcs-kicker', 'mcs-cta-consequence', 'mcs-lede', 'mcs-cols', 'mcs-col-side', 'mcs-list', 'mcs-details', 'mcs-prompt-details']) {
    assert.equal(byClass(tree, className), undefined, `不应再渲染 .${className}`)
  }
  for (const removed of [
    internals.COPY.lede, internals.COPY.kicker, internals.COPY.pickHint, internals.COPY.ctaHint,
    internals.COPY.tipsTitle, internals.COPY.customHint, internals.COPY.flowSummary,
    internals.COPY.promptSummary, internals.COPY.promptLabel,
    // 按钮不再拼「开始：<档位>」，只留「开始」。
    internals.COPY.ctaPrefix,
  ]) {
    assert.equal(removed, undefined, '被移除的文案键不该残留')
  }

  // 单选元素现在有两组：产物预设（3 档）与风格（自动 + 两种风格）。
  const radios = flatten(byRole(tree, 'radiogroup')[0]).filter((element) => element.props.role === 'radio')
  assert.equal(radios.length, 3, '三档预设都要可点')
  assert.equal(radios.filter((radio) => radio.props['aria-checked'] === true).length, 1)
  // 两段单选：产物预设 + 风格（配色只在选定风格后才出现）。
  assert.equal(byRole(tree, 'radiogroup').length, 2)
  assert.deepEqual(
    byRole(tree, 'radiogroup').map((group) => group.props['aria-label']),
    [internals.COPY.pickTitle.zh, internals.COPY.styleLabel.zh],
  )
  // 读屏名只读标题，说明走 describedby；不能把整段介绍塞进按钮名。
  assert.equal(radios[1].props['aria-labelledby'], 'test-preset-video-title')
  assert.equal(radios[1].props['aria-describedby'], 'test-preset-video-desc')

  const cta = byClass(tree, 'mcs-cta')
  assert.ok(cta !== undefined, '应有一个主按钮')
  // 按钮可见文字只有「开始」：做哪一档已由上面的单选组表达，不在按钮里重复一遍说明。
  assert.deepEqual(
    (cta.children ?? []).filter((child) => typeof child === 'string'),
    [internals.COPY.start.zh],
    '主按钮只写「开始」',
  )
  // 视觉上不重复，读屏名仍要带上当前档位，免得按下去不知道会用哪一档。
  assert.equal(
    cta.props['aria-label'],
    `${internals.COPY.start.zh}：${internals.PRESETS[1].title.zh} · ${internals.COPY.styleAuto.zh}`,
  )
  // 主按钮不再挂旁注；无障碍名仍由预设分组承担。
  assert.equal(cta.props['aria-describedby'], undefined)
  assert.equal(byRole(tree, 'radiogroup')[0].props['aria-label'], internals.COPY.pickTitle.zh)

  // 状态播报必须是「常驻节点」：先空着在树里，成功时只改文字，读屏才播报。
  const status = byClass(tree, 'mcs-status')
  assert.ok(status !== undefined, '空闲时状态节点也应存在')
  assert.equal(status.props.role, 'status')
  assert.equal(status.props['aria-live'], 'polite')
  assert.ok(!texts(status).includes(internals.COPY.ctaDone.zh), '空闲时不该已有完成文案')
})

test('开始页只剩一列：没有右侧检查/流程，也没有提示词预览', () => {
  const { ctx } = fakeContext()
  const i18n = internals.createI18n(ctx)
  const tree = internals.StartPage(startPageProps())
  assert.equal(flatten(tree).filter((element) => element.type === 'details').length, 0, '页面上不再有可折叠块')
  assert.equal(byClassAll(tree, 'mcs-step').length, 0)
  assert.equal(byRole(tree, 'list').length, 0, '不再有检查项列表')
  const page = byClass(tree, 'mcs-page')
  assert.ok(!page.props.className.includes('mcs-page-wide'), '单列页面不再用宽版布局')
})

test('开始页：打开会话期间按钮禁用并显示进行中，成功后给出反馈', () => {
  const { ctx } = fakeContext()
  const i18n = internals.createI18n(ctx)
  const base = startPageProps()

  const busyTree = internals.StartPage({ ...base, busy: true, status: 'idle' })
  const busyCta = byClass(busyTree, 'mcs-cta')
  assert.equal(busyCta.props.disabled, true, '忙碌时要禁用，避免连点开两个会话')
  assert.ok(texts(busyTree).includes(internals.COPY.ctaBusy.zh), '忙碌时按钮文案要变')

  const doneTree = internals.StartPage({ ...base, busy: false, status: 'done' })
  const status = byClass(doneTree, 'mcs-status')
  assert.equal(status.props.role, 'status')
  assert.ok(texts(doneTree).includes(internals.COPY.ctaDone.zh))
  assert.equal(byClass(doneTree, 'mcs-cta').props.disabled, false)
})

test('开始页：出错时给出可重试的提示', () => {
  const { ctx } = fakeContext()
  const i18n = internals.createI18n(ctx)
  let retried = 0
  const tree = internals.StartPage(startPageProps({
    error: '打开新会话失败：boom',
    onRetry: () => {
      retried += 1
    },
  }))
  const error = byClass(tree, 'mcs-error')
  assert.equal(error.props.role, 'alert')
  const retry = flatten(error).find((element) => element.type === 'button')
  assert.equal((retry.children ?? [])[0], internals.COPY.retry.zh)
  assert.equal(retry.props.className, 'mcs-retry', '重试要有可点的按钮样式，不是 12px 纯文字')
  retry.props.onClick()
  assert.equal(retried, 1)
})

test('预设可切换：点击回调送出对应的 id', () => {
  const { ctx } = fakeContext()
  const i18n = internals.createI18n(ctx)
  const picked = []
  const tree = internals.StartPage(startPageProps({ onPreset: (id) => picked.push(id) }))
  // 只点第一组（产物预设）；页面里还有风格单选，一起点会让这条用例失去隔离性。
  const presets = flatten(byRole(tree, 'radiogroup')[0]).filter((element) => element.props.role === 'radio')
  for (const radio of presets) radio.props.onClick()
  assert.deepEqual(picked, ['deck', 'video', 'page'])
})

test('预设支持方向键换档（roving tabindex）', () => {
  const { ctx } = fakeContext()
  const i18n = internals.createI18n(ctx)
  const picked = []
  const tree = internals.StartPage(startPageProps({ onPreset: (id) => picked.push(id) }))
  const group = byRole(tree, 'radiogroup')[0]
  // 说明文字已从界面移除，分组只剩无障碍名（不再有 describedby）。
  assert.equal(group.props['aria-describedby'], undefined)
  assert.equal(group.props['aria-label'], internals.COPY.pickTitle.zh)
  group.props.onKeyDown({ key: 'ArrowRight', preventDefault() {} })
  group.props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} })
  assert.deepEqual(picked, ['video', 'page'], '右/左方向键应在三档间循环')
})

// ---------------------------------------------------------------- 风格与配色

// 主题表由 scripts/sync-themes.mjs 从上游 themes.json 生成：这里断言「结构成立」，
// 不写死具体 id / 套数——否则上游加一套主题，同步成功反而会让测试变红。
const styleOf = (id) => internals.findStyle(id)

test('风格与配色表：结构成立，且只包含渲染链路支持的骨架', () => {
  assert.deepEqual(internals.STYLES.map((style) => style.id), ['magazine', 'swiss'], 'mcs / render.mjs 只支持这两种')
  const ids = internals.STYLES.flatMap((style) => style.themes.map((theme) => theme.id))
  assert.ok(ids.length > 0, '至少要有一套主题')
  assert.equal(new Set(ids).size, ids.length, '主题 id（跨风格）不能重复')
  for (const style of internals.STYLES) {
    assert.ok(style.themes.length > 0, `${style.id} 没有任何主题`)
    assert.ok(
      style.themes.some((theme) => theme.id === style.defaultTheme),
      `${style.id} 的 defaultTheme 必须属于该风格`,
    )
    assert.ok(style.name.zh !== '' && style.name.en !== '', `${style.id} 缺双语名`)
    assert.ok(style.hint.zh !== '' && style.hint.en !== '', `${style.id} 缺说明`)
    for (const theme of style.themes) {
      assert.match(theme.paper, /^#[0-9a-fA-F]{6}$/u, `${theme.id} 的纸色`)
      assert.match(theme.accent, /^#[0-9a-fA-F]{6}$/u, `${theme.id} 的强调色`)
      assert.ok(theme.name.zh !== '' && theme.name.en !== '', `${theme.id} 缺双语名`)
    }
  }
})

test('默认「自动」：指令让技能先给建议，不写死风格', () => {
  const text = internals.createI18n(fakeContext().ctx).text
  const prompt = internals.promptFor('deck', text)
  assert.ok(prompt.startsWith(internals.START_PREFIX.zh))
  assert.ok(!prompt.includes('--style'), '自动档不该替用户定风格')
  assert.ok(prompt.includes('建议'), '自动档要明确要求先给建议')
  // 回归：预设文案不再把「杂志风」写死。
  for (const preset of internals.PRESETS) {
    assert.ok(!preset.prompt.zh.includes('杂志风'), `${preset.id} 不该再预设杂志风`)
    assert.ok(!preset.prompt.en.includes('magazine'), `${preset.id} 不该再预设杂志风`)
  }
})

test('指令分隔符按语言给：中文句号后不塞空格，英文句子之间留空格', () => {
  const zh = internals.promptFor('deck', (leaf) => leaf.zh)
  assert.ok(!zh.includes('。 风格与配色'), `中文里不该多一个空格：${zh}`)
  assert.ok(zh.includes('。风格与配色'), zh)
  const en = internals.promptFor('deck', (leaf) => leaf.en)
  assert.ok(en.includes('. Style and palette'), `英文两句之间要留空格：${en}`)
})

test('少传 choice 时按「自动」渲染，不抛异常', () => {
  const text = internals.createI18n(fakeContext().ctx).text
  assert.doesNotThrow(() => internals.StylePicker({ onStyle: () => {}, onTheme: () => {}, text, baseId: 'test' }))
  const tree = internals.StartPage(startPageProps({ choice: undefined }))
  assert.equal(byClassAll(tree, 'mcs-theme').length, 0, '缺省选择应停在自动档')
  assert.match(byClass(tree, 'mcs-cta').props['aria-label'], /自动/u)
})

test('指定风格与配色：把 --style / --theme 与名字一并写进指令', () => {
  const text = internals.createI18n(fakeContext().ctx).text
  const swiss = styleOf('swiss')
  const swissTheme = swiss.themes[0]
  const prompt = internals.promptFor('deck', text, { style: swiss.id, theme: swissTheme.id })
  assert.ok(prompt.includes(`--style ${swiss.id} --theme ${swissTheme.id}`))
  assert.ok(prompt.includes(swiss.name.zh) && prompt.includes(swissTheme.name.zh))
  // 风格子句在前、内容占位始终在最后：指定了风格也不能把占位顶到中间。
  assert.ok(prompt.endsWith(internals.COPY.contentHint.zh), '内容占位要在指定风格之后仍然收尾')

  const magazine = styleOf('magazine')
  const magazineTheme = magazine.themes[magazine.themes.length - 1]
  const en = (leaf) => leaf.en
  const enPrompt = internals.promptFor('deck', en, { style: magazine.id, theme: magazineTheme.id })
  assert.ok(enPrompt.includes(`--style ${magazine.id} --theme ${magazineTheme.id}`))
  assert.ok(enPrompt.includes(magazine.name.en) && enPrompt.includes(magazineTheme.name.en))
  assert.ok(enPrompt.endsWith(internals.COPY.contentHint.en), '英文同样以内容占位收尾')
})

test('换风格时配色落到该风格的默认主题；非法组合回落到自动', () => {
  for (const style of internals.STYLES) {
    assert.deepEqual(
      internals.normalizeChoice({ style: style.id }),
      { style: style.id, theme: style.defaultTheme },
      `${style.id} 应回落到自己的 defaultTheme`,
    )
  }
  // 主题不属于该风格：换成该风格的默认，而不是留一个渲染时会报错的主题
  const [first, second] = internals.STYLES
  assert.deepEqual(
    internals.normalizeChoice({ style: first.id, theme: second.themes[0].id }),
    { style: first.id, theme: first.defaultTheme },
  )
  assert.deepEqual(internals.normalizeChoice({ style: 'nope', theme: 'ikb' }), { ...internals.DEFAULT_CHOICE })
  assert.deepEqual(internals.normalizeChoice(null), { ...internals.DEFAULT_CHOICE })
})

test('选择存本机；坏值或不兼容的组合回落到合法主题', () => {
  const magazine = styleOf('magazine')
  const choice = { style: magazine.id, theme: magazine.themes[magazine.themes.length - 1].id }
  internals.writeChoice(choice)
  assert.deepEqual(internals.readChoice(), choice)

  storage.set(internals.CHOICE_KEY, '{not json')
  assert.deepEqual(internals.readChoice(), { ...internals.DEFAULT_CHOICE })

  storage.set(internals.CHOICE_KEY, JSON.stringify({ style: magazine.id, theme: styleOf('swiss').themes[0].id }))
  assert.deepEqual(internals.readChoice(), { style: magazine.id, theme: magazine.defaultTheme })
  storage.delete(internals.CHOICE_KEY)
})

test('选择器：自动档不画色卡，选定风格才出现该风格的配色', () => {
  const text = internals.createI18n(fakeContext().ctx).text
  const props = { onStyle: () => {}, onTheme: () => {}, text, baseId: 'test' }
  const auto = internals.StylePicker({ ...props, choice: { style: 'auto', theme: 'auto' } })
  assert.equal(byClassAll(auto, 'mcs-theme').length, 0, '自动档不该出现配色色卡')
  assert.ok(texts(auto).includes(internals.COPY.styleAutoNote.zh), '自动档要说清下一步')
  assert.equal(byClassAll(auto, 'mcs-theme-chip').length, 0)

  for (const style of internals.STYLES) {
    const picker = internals.StylePicker({ ...props, choice: { style: style.id, theme: style.defaultTheme } })
    assert.equal(byClassAll(picker, 'mcs-theme').length, style.themes.length, `${style.id} 的色卡数要等于主题数`)
  }
  // 色卡用主题自己的纸色/强调色画：对角各一半
  const magazine = internals.StylePicker({ ...props, choice: { style: 'magazine', theme: styleOf('magazine').defaultTheme } })
  const chips = byClassAll(magazine, 'mcs-theme-chip')
  const firstTheme = styleOf('magazine').themes[0]
  assert.match(chips[0].props.style.background, new RegExp(firstTheme.paper, 'u'))
  assert.match(chips[0].props.style.background, new RegExp(firstTheme.accent, 'u'))
})

test('选择器：点风格送回风格 id，点色卡送回主题 id', () => {
  const picks = []
  const text = internals.createI18n(fakeContext().ctx).text
  const magazineThemes = styleOf('magazine').themes
  const tree = internals.StylePicker({
    choice: { style: 'magazine', theme: styleOf('magazine').defaultTheme },
    onStyle: (id) => picks.push(['style', id]),
    onTheme: (id) => picks.push(['theme', id]),
    text,
    baseId: 'test',
  })
  const groups = byRole(tree, 'radiogroup')
  assert.equal(groups[0].props['aria-label'], internals.COPY.styleLabel.zh)
  assert.equal(groups[1].props['aria-label'], internals.COPY.themeLabel.zh)
  const radiosOf = (group) => flatten(group).filter((element) => element.props.role === 'radio')
  // 不假定每个风格都有两套以上主题：取第二个，没有就取第一个。
  const secondThemeIndex = Math.min(1, magazineThemes.length - 1)
  radiosOf(groups[1])[secondThemeIndex].props.onClick()
  radiosOf(groups[0])[0].props.onClick()
  assert.deepEqual(picks, [['theme', magazineThemes[secondThemeIndex].id], ['style', 'auto']])
  // roving tabindex：只有当前档能 Tab 到
  assert.equal(radiosOf(groups[0]).filter((radio) => radio.props.tabIndex === 0).length, 1)
})

test('面板里选风格与配色后，写进草稿的指令带上 --style / --theme', () => {
  const fake = fakeContext()
  storage.delete(internals.CHOICE_KEY)
  const mounted = mountPanel(fake)
  const radiosOf = (group) => flatten(group).filter((element) => element.props.role === 'radio')

  const swiss = styleOf('swiss')
  // 风格组顺序是「自动 + STYLES」，所以 swiss 的下标要加 1。
  const swissIndex = internals.STYLES.findIndex((style) => style.id === swiss.id)
  radiosOf(byRole(mounted.tree, 'radiogroup')[1])[swissIndex + 1].props.onClick()
  const afterStyle = byRole(mounted.tree, 'radiogroup')
  assert.equal(afterStyle.length, 3, '选定风格后是三段单选：预设 + 风格 + 配色')
  const themeRadios = radiosOf(afterStyle[2])
  assert.equal(themeRadios.length, swiss.themes.length, '色卡数要等于该风格的主题数')
  themeRadios[0].props.onClick()

  byClass(mounted.tree, 'mcs-cta').props.onClick()
  assert.equal(fake.started.length, 1)
  const prompt = fake.started[0][1].prompt
  assert.ok(prompt.includes(`--style ${swiss.id} --theme ${swiss.themes[0].id}`), prompt)
  assert.ok(prompt.includes(swiss.themes[0].name.zh), prompt)
  // 选择记在本机，下次打开还是那一套
  assert.deepEqual(internals.readChoice(), { style: swiss.id, theme: swiss.themes[0].id })
  storage.delete(internals.CHOICE_KEY)
})

// ---------------------------------------------------------------- 设置页

test('设置页：两个分组（入口与偏好 / 存放位置），用分组标题而不是页面大标题', () => {
  const { ctx } = fakeContext()
  const i18n = internals.createI18n(ctx)
  const store = internals.createStore(true)
  const works = sampleWorks({ root: '/tmp/mcs-works', defaultRoot: '/tmp/mcs-default' })
  const view = internals.SettingsPage({
    store, i18n, onEntryChange: () => {}, baseId: 'test', works, api: fakeWorksApi(), reveal: null,
    onRootSaved: () => {}, onReveal: () => {},
  })
  const all = texts(view)
  for (const expected of [internals.COPY.settingsTitle.zh, internals.COPY.toggle.zh, internals.COPY.locationTitle.zh, internals.COPY.locationLabel.zh]) {
    assert.ok(all.includes(expected), `设置页应有「${expected}」`)
  }
  // 分组标题用 h2.mcs-section-title（15px），不是开始页那种 30px 的页面大标题。
  assert.equal(byClass(view, 'mcs-title'), undefined, '设置页不该再用 .mcs-title 大标题')
  const headings = byClassAll(view, 'mcs-section-title')
  assert.equal(headings.length, 2, '两个分组各有一个标题')
  for (const heading of headings) assert.equal(heading.type, 'h2')
  assert.equal(headings[0].props.id, 'test-entry-title')
  assert.equal(headings[1].props.id, 'test-location-title')
  const sections = byClassAll(view, 'mcs-section')
  assert.equal(sections[0].props['aria-labelledby'], 'test-entry-title', '分组要用自己的标题做名字')
  assert.equal(sections[1].props['aria-labelledby'], 'test-location-title')
  // 回归：「入口与偏好」分组仍然只有开关，没有导语/说明；说明放到存放位置这一组。
  assert.ok(!flatten(sections[0]).some((element) => element.props.className === 'mcs-note'), '入口分组不该再渲染说明')
  for (const removed of [internals.COPY.settingsLede, internals.COPY.toggleNote, internals.COPY.storageNote]) {
    assert.equal(removed, undefined, '被移除的文案键不该残留')
  }
  const switches = byRole(view, 'switch')
  assert.equal(switches.length, 1)
  assert.equal(switches[0].props['aria-checked'], 'true')
  assert.equal(switches[0].props['aria-labelledby'], 'test-toggle', '开关要用可见文字做名字')
  assert.equal(switches[0].props['aria-describedby'], undefined)

  // 存放位置：一个可编辑的路径输入 + 保存 + 恢复默认，默认值写在旁边。
  const input = flatten(view).find((element) => element.type === 'input')
  assert.ok(input !== undefined, '应有路径输入框')
  assert.equal(input.props.value, '/tmp/mcs-works')
  assert.equal(input.props.id, 'test-location-input')
  const label = flatten(view).find((element) => element.type === 'label')
  assert.equal(label.props.htmlFor, 'test-location-input', '标签要指向输入框')
  assert.equal(byClass(view, 'mcs-input').props.spellCheck, false)
  const save = byClass(view, 'mcs-cta mcs-cta-inline')
  assert.ok(save !== undefined, '应有保存按钮')
  assert.equal(save.props['aria-label'], `${internals.COPY.locationSave.zh}：${internals.COPY.locationLabel.zh}`)
  assert.ok(texts(view).some((value) => typeof value === 'string' && value.includes('/tmp/mcs-default')), '要写出默认位置')
  // 恢复默认是次要按钮；宿主没有文件管理器时不画「在文件夹中打开」。
  assert.ok(byClassAll(view, 'mcs-ghost').length >= 1)
  assert.ok(!texts(view).includes(internals.COPY.worksOpenFolder.zh), '不支持时不该留死按钮')
})

test('分组标题的字号小于页面大标题（设置页会继续加分组）', () => {
  const source = readFileSync(CLIENT_FILE, 'utf8')
  const size = (selector) => {
    const match = source.match(new RegExp(`\\${selector} \\{[^}]*font-size: ([\\d.]+)px`, 'u'))
    assert.ok(match !== null, `${selector} 应有 font-size`)
    return Number(match[1])
  }
  assert.ok(size('.mcs-section-title') <= 16, '分组标题不该用大字号')
  assert.ok(size('.mcs-section-title') < size('.mcs-title'), '分组标题要比页面大标题小一档')
  // 页面第一个元素就是分组时不留 24px 顶部间距，否则标题会掉到内容中间。
  assert.match(source, /\.mcs-page > \.mcs-section:first-child \{ margin-top: 0; \}/u)
})

test('插件详情页的配置卡片包含开关与说明', () => {
  const { ctx } = fakeContext()
  const i18n = internals.createI18n(ctx)
  const card = internals.makeConfigCard({ store: internals.createStore(true), i18n })()
  const all = texts(card)
  assert.ok(all.includes(internals.COPY.configTitle.zh))
  assert.ok(all.includes(internals.COPY.configNote.zh))
  assert.equal(byRole(card, 'switch').length, 1)
})

// ---------------------------------------------------------------- 导航与面板

test('左侧导航：分组标题 + 三个入口，当前页 aria-current，计数做成装饰徽章', () => {
  const seen = []
  const items = [
    { id: 'start', label: '开始', icon: 'home' },
    { id: 'works', label: '作品', icon: 'works', count: 3, ariaLabel: '作品，3 份' },
    { id: 'settings', label: '设置', icon: 'settings' },
  ]
  const tree = internals.WorkbenchNav({
    baseId: 'test',
    view: 'start',
    onView: (id) => seen.push(id),
    items,
    label: '工作台导航',
    groupLabel: '创作',
  })
  assert.equal(tree.type, 'nav')
  assert.equal(tree.props['aria-label'], '工作台导航')
  assert.equal(tree.props.className, 'mcs-nav')

  const buttons = flatten(tree).filter((element) => element.type === 'button')
  assert.deepEqual(buttons.map((button) => button.props['data-view']), ['start', 'works', 'settings'])
  assert.deepEqual(buttons.map((button) => button.props['aria-current']), ['page', undefined, undefined])
  // 名字带计数，徽章本身 aria-hidden：读屏不会只听到一个「3」。
  assert.equal(buttons[1].props['aria-label'], '作品，3 份')
  // 入口和它控制的视图区域互相指向：读屏能从导航跳到视图，视图区域也用入口当名字。
  assert.deepEqual(buttons.map((button) => button.props.id), ['test-start-nav', 'test-works-nav', 'test-settings-nav'])
  assert.deepEqual(buttons.map((button) => button.props['aria-controls']), ['test-start-view', 'test-works-view', 'test-settings-view'])
  // 分组标题、分隔线、计数徽章都是装饰，不参与读屏朗读。
  const hidden = flatten(tree).filter((element) => element.props['aria-hidden'] === 'true')
  assert.ok(hidden.some((element) => element.props.className === 'mcs-nav-group'), '分组标题要 aria-hidden')
  assert.ok(hidden.some((element) => element.props.className === 'mcs-nav-sep'), '分隔线要 aria-hidden')
  assert.ok(hidden.some((element) => element.props.className === 'mcs-nav-count'), '计数徽章要 aria-hidden')

  buttons[1].props.onClick()
  assert.deepEqual(seen, ['works'])
})

test('左侧导航：没有作品时不画计数徽章', () => {
  const tree = internals.WorkbenchNav({
    view: 'works',
    onView: () => {},
    items: [
      { id: 'start', label: '开始', icon: 'home', count: 0 },
      { id: 'works', label: '作品', icon: 'works' },
      { id: 'settings', label: '设置', icon: 'settings' },
    ],
    label: '工作台导航',
    groupLabel: '创作',
  })
  assert.equal(byClass(tree, 'mcs-nav-count'), undefined)
  assert.deepEqual(
    flatten(tree).filter((element) => element.type === 'button').map((button) => button.props['aria-label']),
    ['开始', '作品', '设置'],
  )
})

test('品牌只显示「内容工作台」，不再露出包名', () => {
  const fake = fakeContext()
  const tree = renderPanel(fake)
  const brand = byClass(tree, 'mcs-brand')
  assert.ok(brand !== undefined, '应有品牌行')
  assert.deepEqual(texts(brand), [internals.COPY.sidebar.zh], '品牌里只有工作台名称（图标不算文本）')
  // 包名只用于 slot / 路由 / 存储键，不能出现在界面上。
  assert.ok(!texts(tree).includes('dsh-multichannel-story'), '界面不该出现包名')
})

test('左侧导航：只有一个入口时不画分隔线', () => {
  const tree = internals.WorkbenchNav({
    baseId: 'test',
    view: 'start',
    onView: () => {},
    items: [{ id: 'start', label: '开始', icon: 'home' }],
    label: '工作台导航',
    groupLabel: '创作',
  })
  assert.equal(byClass(tree, 'mcs-nav-sep'), undefined, '单入口不需要「设置压到底部」的分隔线')
  assert.deepEqual(flatten(tree).filter((element) => element.type === 'button').length, 1)
})

test('面板：三个视图都挂载、非当前的 hidden；导航标出当前页并指向视图区域', () => {
  const fake = fakeContext()
  const tree = renderPanel(fake)
  const current = flatten(tree).filter((element) => element.type === 'button' && element.props['aria-current'] === 'page')
  assert.deepEqual(current.map((button) => button.props['data-view']), ['start'])

  const views = flatten(tree).filter((element) => typeof element.props.id === 'string' && element.props.id.endsWith('-view'))
  assert.deepEqual(views.map((view) => view.props.id), ['test-start-view', 'test-works-view', 'test-settings-view'])
  // 三个视图都留在树里（设置页未保存的草稿、原生选择器的降级状态不会因为切走而丢），只 hidden 掉非当前的。
  // 假 React 不模拟子组件自己的 useState，所以这里断言「卸载/隐藏」这个机制；
  // 「输入框里的草稿切走再回来还在」是在真实宿主里手工验证的。
  assert.deepEqual(views.map((view) => view.props.hidden), [false, true, true])
  // 视图区域用对应导航入口当名字，且都是 region。
  assert.deepEqual(views.map((view) => view.props['aria-labelledby']), ['test-start-nav', 'test-works-nav', 'test-settings-nav'])
  assert.ok(views.every((view) => view.props.role === 'region'))
  assert.ok(byClass(tree, 'mcs-cta') !== undefined, '开始页在树里')
  assert.ok(byClass(tree, 'mcs-switch') !== undefined, '设置页也在树里（只是 hidden）')
})

test('主按钮写入草稿：追加而不是覆盖已有草稿', () => {
  const fake = fakeContext()
  const tree = renderPanel(fake)
  const cta = byClass(tree, 'mcs-cta')
  cta.props.onClick()
  assert.equal(fake.started.length, 1)
  const [workspaceId, options] = fake.started[0]
  assert.equal(workspaceId, undefined)
  assert.equal(options.prompt, internals.promptFor('deck', internals.createI18n(fake.ctx).text))
  assert.equal(options.whenDraftExists, 'append', '已有草稿时应追加，不能悄悄覆盖')
})

test('开新会话抛错时不把异常抛给宿主', () => {
  const fake = fakeContext({ startThrows: true })
  const tree = renderPanel(fake)
  assert.doesNotThrow(() => byClass(tree, 'mcs-cta').props.onClick())
})

test('主区面板关掉入口：写偏好并回到会话面板', () => {
  internals.writePreference(true)
  const fake = fakeContext()
  const mounted = mountPanel(fake, { host: 'main' })
  navTo(mounted.tree, 'settings').props.onClick()
  const toggle = byRole(mounted.tree, 'switch')[0]
  assert.ok(toggle !== undefined, '设置页应有开关')
  toggle.props.onClick()
  assert.equal(mounted.store.get(), false)
  assert.equal(internals.readPreference(), false)
  assert.deepEqual(fake.selected, ['conversation'])
  internals.writePreference(true)
})

test('侧栏标签页里关掉入口：只写偏好，不把主区切走', () => {
  internals.writePreference(true)
  const fake = fakeContext()
  const mounted = mountPanel(fake, { host: 'tab', id: 'tab' })
  navTo(mounted.tree, 'settings').props.onClick()
  byRole(mounted.tree, 'switch')[0].props.onClick()
  assert.equal(mounted.store.get(), false)
  assert.equal(internals.readPreference(), false)
  assert.deepEqual(fake.selected, [], '侧栏标签页不该替用户切换主区面板')
  internals.writePreference(true)
})

// ---------------------------------------------------------------- 注册

test('apply 注入三个必需 slot 并安装样式', () => {
  const { ctx, injections, registers, effects } = fakeContext()
  module.apply(ctx)

  assert.ok(effects.includes('dsh-multichannel-story: styles'), '样式应由 effect 安装并清理')
  assert.deepEqual(injections.map((entry) => entry.key), ['main', 'sidebar.panellist', 'plugins.bundle.config'])

  for (const injection of injections) injection.callback()
  const names = registers.map((entry) => entry.definition.name).sort()
  assert.deepEqual(names, ['main', 'plugins.bundle.config', 'sidebar.panellist'])

  const sidebar = registers.find((entry) => entry.definition.name === 'sidebar.panellist')
  assert.equal(sidebar.definition.id, 'multichannel-story')
  assert.equal(sidebar.definition.order, 7)
  assert.equal(sidebar.definition.label(), '内容工作台')
  assert.equal(typeof sidebar.component, 'function')

  assert.equal(registers.find((entry) => entry.definition.name === 'main').definition.key, 'multichannel-story')
  assert.equal(registers.find((entry) => entry.definition.name === 'plugins.bundle.config').definition.key, 'dsh-multichannel-story')
})

test('偏好为隐藏时只跳过侧栏入口', () => {
  internals.writePreference(false)
  try {
    const { ctx, injections, registers } = fakeContext()
    module.apply(ctx)
    for (const injection of injections) injection.callback()
    const names = registers.map((entry) => entry.definition.name)
    assert.ok(!names.includes('sidebar.panellist'))
    assert.ok(names.includes('main'))
    assert.ok(names.includes('plugins.bundle.config'), '入口隐藏后仍要靠配置卡片重新打开')
  } finally {
    internals.writePreference(true)
  }
})

// ---------------------------------------------------------------- 焦点 / 状态 / 双实例

test('预设方向键把焦点移到目标单选行', () => {
  const { ctx } = fakeContext()
  const i18n = internals.createI18n(ctx)
  const tree = internals.StartPage(startPageProps())
  const focused = []
  // 一次 flatten 取齐元素：flatten 会重新调用函数组件，分两次取会拿到不同实例的 refs。
  const elements = flatten(tree)
  const group = elements.find((element) => element.props.role === 'radiogroup')
  const radios = elements.filter((element) => element.props.role === 'radio')
  radios.forEach((radio, index) => {
    radio.props.ref({ focus: () => focused.push(index) })
  })
  group.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  assert.deepEqual(focused, [1])
})

test('better-sidebar 已装：注册标签页，并在插件卸载时注销', () => {
  const tabs = []
  const disposed = []
  const service = {
    registerTab: (descriptor) => {
      tabs.push(descriptor)
      return () => disposed.push(descriptor.id)
    },
  }
  const fake = fakeContext({ betterSidebar: service })
  module.apply(fake.ctx)
  for (const injection of fake.injections) injection.callback()

  assert.ok(fake.serviceInjections.includes('betterSidebar'), '应作为可选服务注入')
  assert.equal(tabs.length, 1)
  const tab = tabs[0]
  assert.equal(tab.id, 'dsh-multichannel-story:panel')
  assert.equal(tab.single, true)
  assert.equal(tab.order, 60)
  assert.equal(tab.title(), '内容工作台')
  assert.equal(tab.description(), internals.COPY.tabDescription.zh)
  assert.equal(typeof tab.component, 'function')
  // 主面板与标签页是两个实例：关入口时只有主面板会切走。
  const main = fake.registers.find((entry) => entry.definition.name === 'main')
  assert.notEqual(tab.component, main.component)

  const index = fake.effects.indexOf('dsh-multichannel-story: better-sidebar tab')
  assert.ok(index >= 0, '注册要挂在 effect 上，插件卸载时才会被回收')
  fake.cleanups[index]()
  assert.deepEqual(disposed, ['dsh-multichannel-story:panel'])
})

test('没装 better-sidebar 时安静跳过', () => {
  const fake = fakeContext()
  assert.doesNotThrow(() => module.apply(fake.ctx))
  assert.ok(fake.serviceInjections.includes('betterSidebar'))
  assert.equal(fake.effects.filter((label) => label.includes('better-sidebar')).length, 0)
})

test('打开期间按钮禁用并显示进行中；完成后给出状态', async () => {
  let resolveStart
  const fake = fakeContext({
    startSession: () => new Promise((resolve) => {
      resolveStart = resolve
    }),
  })
  const mounted = mountPanel(fake)
  byClass(mounted.tree, 'mcs-cta').props.onClick()

  assert.equal(byClass(mounted.tree, 'mcs-cta').props.disabled, true, '忙碌时要禁用，避免连点')
  assert.ok(texts(mounted.tree).includes(internals.COPY.ctaBusy.zh))

  resolveStart()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(byClass(mounted.tree, 'mcs-cta').props.disabled, false)
  assert.ok(texts(mounted.tree).includes(internals.COPY.ctaDone.zh), '完成后要给出状态')
})

test('打开失败：解除忙碌、给出错误与可点的重试', async () => {
  let rejectStart
  const fake = fakeContext({
    startSession: () => new Promise((_resolve, reject) => {
      rejectStart = reject
    }),
  })
  const mounted = mountPanel(fake)
  byClass(mounted.tree, 'mcs-cta').props.onClick()
  rejectStart(new Error('nope'))
  await Promise.resolve()
  await Promise.resolve()

  assert.equal(byClass(mounted.tree, 'mcs-cta').props.disabled, false, '失败后要能再点')
  assert.match(texts(mounted.tree).join(' '), /nope/u)
  const retry = byClass(mounted.tree, 'mcs-retry')
  assert.ok(retry !== undefined)
  retry.props.onClick()
  assert.equal(fake.started.length, 2, '重试应重新发起')
})

test('主面板与侧栏标签页同时挂载时 id 不冲突', () => {
  const fake = fakeContext()
  const i18n = internals.createI18n(fake.ctx)
  const store = internals.createStore(true)
  const Main = internals.makePanel({ ctx: fake.ctx, store, i18n, host: 'main' })
  const Tab = internals.makePanel({ ctx: fake.ctx, store, i18n, host: 'tab' })
  const a = mount(Main, {}, { id: 'a' })
  const b = mount(Tab, {}, { id: 'b' })

  const idsOf = (tree) => new Set(flatten(tree).map((element) => element.props.id).filter(Boolean))
  const idsA = idsOf(a.tree)
  const idsB = idsOf(b.tree)
  assert.ok(idsA.size > 0 && idsB.size > 0)
  for (const id of idsA) assert.ok(!idsB.has(id), `双实例 id 冲突：${id}`)
  for (const [tree, ids] of [[a.tree, idsA], [b.tree, idsB]]) {
    for (const element of flatten(tree)) {
      const label = element.props['aria-labelledby']
      if (label === undefined) continue
      assert.ok(ids.has(label), `aria-labelledby 指向了不存在的 ${label}`)
    }
  }
})

test('client.js 只用主题 token，不写死颜色', () => {
  const source = readFileSync(CLIENT_FILE, 'utf8')
  assert.ok(source.includes('--dsw-alias-'), '应使用 --dsw-alias-* 主题 token')
  assert.ok(source.includes('--dsw-radius-') && source.includes('--dsw-elevation-'), '应使用宿主圆角与阴影 token')
  // 唯一的例外是 STYLES 里的色卡数据：那是「内容主题」的纸色/强调色，只用来画色卡，
  // 不是界面配色。它必须集中在一个数据块里，其余任何位置（含 CSS）仍不许出现字面色值。
  // 与 check-package 共用同一份切片实现（scripts/theme-block.cjs），按 mcs:themes 标记，不靠变量名。
  const split = splitThemes(source)
  assert.ok(split.ok, '找不到 mcs:themes:begin/end 标记')
  assert.ok((split.palette.match(/#[0-9a-fA-F]{6}/g) ?? []).length >= 2, '色卡数据应有纸色与强调色')
  const literals = split.outside.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []
  assert.deepEqual(literals, [], `不应出现字面色值：${literals.join(', ')}`)
})

test('桌面窗口 chrome 安全区：主区面板只补顶部，不按 leading 缩进导航列', () => {
  const source = readFileSync(CLIENT_FILE, 'utf8')
  // macOS 的红绿灯/隐藏标题栏不占布局，入口型页面必须自己补顶部留白，
  // 否则品牌行与导航会压在 chrome 下面（DESIGN.md §2.3 / §4.3）。
  assert.ok(source.includes('html[data-platform="darwin"] .mcs-host-main .mcs-rail'), 'darwin 下左侧导航要补顶部安全区')
  assert.ok(source.includes('html[data-platform="darwin"] .mcs-host-main .mcs-main'), '内容区也要补顶部安全区')
  assert.ok(source.includes('html[data-platform="darwin"] .mcs-host-main.mcs-compact .mcs-rail'), '收成顶部横排时留白只给导航这一行')
  assert.ok(source.includes('var(--dsh-frame-top-clearance, 0px)'), '应使用框架发布的顶部 clearance 变量（带兜底）')
  // 回归：不要把 leading clearance 当任何 CSS 属性值（内边距、外边距、padding 简写都算）。
  // 那个变量是顶部 chrome 的横向占用宽度（收起侧栏时约 160px），压在 208px 的导航列上
  // 会把内容挤成一条竖排文字（桌面端收起侧栏时的真实回归）。只允许在注释里提到它。
  assert.ok(
    !/[-a-z]+:\s*[^;{}]*var\(--dsh-frame-leading-clearance/u.test(source),
    'CSS 里不能把 --dsh-frame-leading-clearance 用作属性值',
  )
  // Windows 的 frame 已经用 padding 让出标题栏高度，再补一次会多一截空白：只对 darwin 生效。
  assert.ok(!/html\[data-windows-titlebar\][^{]*\{[^}]*frame-top-clearance/u.test(source), 'Windows 不应重复补顶部留白')

  const fake = fakeContext()
  const rootOf = (host) => flatten(internals.makePanel({ ctx: fake.ctx, store: internals.createStore(true), i18n: internals.createI18n(fake.ctx), host })())
    .find((element) => typeof element.props.className === 'string' && element.props.className.startsWith('mcs-root'))
  assert.ok(rootOf('main').props.className.includes('mcs-host-main'), '主区面板要带 mcs-host-main')
  assert.ok(rootOf('tab').props.className.includes('mcs-host-tab'), '侧栏标签页不能被当成主区（不该补窗口留白）')
})

test('导航形态：断点来自 COMPACT_WIDTH，侧栏标签页永远横排', () => {
  const compact = internals.isCompactLayout
  assert.equal(compact({ host: 'main', width: internals.COMPACT_WIDTH - 1 }), true)
  assert.equal(compact({ host: 'main', width: internals.COMPACT_WIDTH }), false, '正好到断点仍是左侧导航')
  assert.equal(compact({ host: 'main', width: 1000 }), false)
  assert.equal(compact({ host: 'tab', width: 1000 }), true, '右侧栏标签页本身就是窄栏')
  // 还没量到宽度时先按展开渲染，等 ResizeObserver 回调再纠正。
  assert.equal(compact({ host: 'main', width: 0 }), false)
  assert.equal(compact({ host: 'main', width: Number.NaN }), false)
  assert.equal(compact(), false)
})

test('窄面板收成顶部横排：侧栏标签页实例带 mcs-compact，主区实例默认展开', () => {
  const fake = fakeContext()
  const rootOf = (host) => flatten(internals.makePanel({ ctx: fake.ctx, store: internals.createStore(true), i18n: internals.createI18n(fake.ctx), host })())
    .find((element) => typeof element.props.className === 'string' && element.props.className.startsWith('mcs-root'))
  // 侧栏标签页本身就是窄栏，一开始就横排；主区实例等量到宽度再决定（真实浏览器里由 ResizeObserver 触发）。
  assert.ok(rootOf('tab').props.className.includes('mcs-compact'), '侧栏标签页应直接横排')
  assert.ok(!rootOf('main').props.className.includes('mcs-compact'), '主区面板默认是左侧导航')
  assert.ok(internals.COMPACT_WIDTH > 0, '断点要导出，方便文档和测试引用')
})

test('空闲状态节点不画装饰圆点（:empty 的伪元素也要隐藏）', () => {
  const source = readFileSync(CLIENT_FILE, 'utf8')
  // 常驻 live region 只用来播报；空闲时不该留下一个没有文字的小圆点。
  assert.match(source, /\.mcs-status:empty::before \{ display: none; \}/u)
})

test('按钮重置不能压过组件样式（回归：主按钮曾因此只剩文字）', () => {
  const source = readFileSync(CLIENT_FILE, 'utf8')
  assert.ok(source.includes(':where(button)'), '按钮重置要用 :where() 保持零优先级')
  assert.ok(!/\.mcs-root button\s*\{/u.test(source), '不能用元素选择器写按钮重置，否则 (0,1,1) 会盖掉 .mcs-cta 等单类规则')
  // 主按钮必须真有底色与反相字色，不能落回 transparent/currentColor。
  assert.match(source, /\.mcs-cta \{[^}]*background: var\(--primary\)/u)
  assert.match(source, /\.mcs-cta \{[^}]*color: var\(--on-primary\)/u)
})

// ---------------------------------------------------------------- 作品页与存放位置

test('产物目录写进草稿：有存放位置才写，没有就不编一个路径', () => {
  const text = (leaf) => leaf.zh
  const withRoot = internals.promptFor('deck', text, { style: 'auto', theme: 'auto' }, { root: '~/Documents/DSH/内容工作台' })
  assert.ok(withRoot.includes('产物目录'), '有位置时要点明产物目录')
  assert.ok(withRoot.includes('~/Documents/DSH/内容工作台'), '指令里要带上真实路径')
  assert.ok(withRoot.endsWith(internals.COPY.contentHint.zh), '内容占位仍在最后一段')
  assert.ok(!withRoot.includes('{root}'), '占位要替换掉')

  const without = internals.promptFor('deck', text)
  assert.ok(!without.includes('产物目录'), '没有位置时不该出现空目录句')
  assert.equal(internals.rootClause(text, ''), '')
  assert.equal(internals.rootClause(text, undefined), '')
})

test('作品接口地址按文档 base 解析，反向代理的目录前缀不会丢', () => {
  assert.equal(internals.apiUrl('api/works'), 'multichannel-story/api/works')
  const api = internals.createWorksApi()
  // 作品目录名与文件名都要逐段编码：中文、空格、`#` 都不能原样进 URL。
  assert.equal(
    api.fileUrl('2026-11-27-长文', 'cards/output/xhs-01 封面.png'),
    'multichannel-story/works/2026-11-27-%E9%95%BF%E6%96%87/cards/output/xhs-01%20%E5%B0%81%E9%9D%A2.png',
  )
  globalThis.document.baseURI = 'http://127.0.0.1:9000/app/'
  try {
    assert.equal(internals.apiUrl('api/works'), 'http://127.0.0.1:9000/app/multichannel-story/api/works')
    assert.equal(internals.pageUrl('open-in-app/apps'), 'http://127.0.0.1:9000/app/open-in-app/apps')
  } finally {
    delete globalThis.document.baseURI
  }
})

test('作品接口：带上凭据、错误翻成 code，读不到 JSON 也算接口不存在', async () => {
  const seen = []
  const ok = internals.createWorksApi(async (url, init) => {
    seen.push({ url, init })
    return { ok: true, status: 200, json: async () => ({ root: '/x', items: [] }) }
  })
  assert.deepEqual(await ok.load(), { root: '/x', items: [] })
  assert.equal(seen[0].init.credentials, 'same-origin')
  assert.equal(seen[0].init.cache, 'no-store')

  const denied = internals.createWorksApi(async () => ({ ok: false, status: 403, json: async () => ({ error: 'origin' }) }))
  await assert.rejects(() => denied.resetRoot(), (error) => error.code === 'origin' && error.status === 403)

  const spa = internals.createWorksApi(async () => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError('not json')
    },
  }))
  await assert.rejects(() => spa.load(), (error) => error.code === 'read-failed')
})

test('作品页：空状态说清「作品就是目录」，并给出去开始的动作', () => {
  const works = sampleWorks()
  const started = []
  const tree = internals.WorksPage({
    works,
    text: (leaf) => leaf.zh,
    api: fakeWorksApi(),
    selected: null,
    onSelect: () => {},
    onRefresh: () => {},
    onStart: () => started.push(true),
    reveal: null,
    onReveal: () => {},
  })
  const all = texts(tree)
  assert.ok(all.includes(internals.COPY.worksEmptyTitle.zh))
  assert.ok(all.includes(internals.COPY.worksEmptyBody.zh))
  assert.equal(byClass(tree, 'mcs-path').props.title, works.root, '路径要能悬停看全')
  assert.equal(byClass(tree, 'mcs-works-count').children[0], '0 份作品')
  // 没有文件管理器时不画「在文件夹中打开」：不留死按钮。
  assert.ok(!all.includes(internals.COPY.worksOpenFolder.zh))
  const goStart = byClassAll(tree, 'mcs-ghost').find((button) => texts(button).includes(internals.COPY.worksGoStart.zh))
  assert.ok(goStart !== undefined, '空状态要有一个开始的动作')
  goStart.props.onClick()
  assert.deepEqual(started, [true])
})

test('作品页：列出作品（封面 + 标题 + 产物说明），点开进详情并能回列表', () => {
  const work = {
    id: '2026-11-27-一篇长文',
    title: '一篇长文',
    kind: 'video',
    entry: '一篇长文.html',
    cover: 'cards/output/xhs-01-cover.png',
    files: [{ path: '一篇长文.html' }, { path: 'cards/output/xhs-01-cover.png' }],
    counts: { pages: 1, cards: 6, covers: 2, videos: 1 },
    updatedAt: new Date().toISOString(),
    folder: '/tmp/mcs-works/2026-11-27-一篇长文',
  }
  const works = sampleWorks({ items: [work], total: 1 })
  const selected = []
  const props = {
    works,
    text: (leaf) => leaf.zh,
    api: fakeWorksApi(),
    selected: null,
    onSelect: (id) => selected.push(id),
    onRefresh: () => {},
    onStart: () => {},
    reveal: 'explorer',
    onReveal: () => {},
  }
  const list = internals.WorksPage(props)
  assert.equal(byClass(list, 'mcs-works-count').children[0], '1 份作品')
  const thumb = byClass(list, 'mcs-work-thumb')
  assert.equal(thumb.type, 'img')
  assert.ok(thumb.props.src.includes('xhs-01-cover.png'))
  assert.equal(thumb.props.loading, 'lazy')
  const meta = byClass(list, 'mcs-work-meta').children[0]
  assert.ok(meta.includes('网页') && meta.includes('卡片 6 张') && meta.includes('封面 2 张'), meta)
  byClass(list, 'mcs-work').props.onClick()
  assert.deepEqual(selected, [work.id])
  // 有文件管理器时两条「在文件夹中打开」都会画出来（列表头 + 详情）。
  assert.ok(texts(list).includes(internals.COPY.worksOpenFolder.zh))

  const back = []
  const detail = internals.WorksPage({ ...props, selected: work.id })
  assert.ok(byClass(detail, 'mcs-detail-title') !== undefined, '详情用自己的标题')
  assert.deepEqual(texts(byClass(detail, 'mcs-detail-title')), [work.title])
  const frame = byClass(detail, 'mcs-preview-frame')
  assert.ok(frame !== undefined, 'HTML 产物页内预览')
  assert.ok(frame.props.sandbox.includes('allow-scripts'), '页面自己的交互要能跑')
  assert.ok(!frame.props.sandbox.includes('allow-same-origin'), '不能给作品页面宿主同源身份')
  assert.equal(byClassAll(detail, 'mcs-file').length, 2)
  byClass(detail, 'mcs-back').props.onClick()
  assert.deepEqual(back, [])
  const detailBack = internals.WorksPage({ ...props, selected: work.id, onSelect: (id) => back.push(id) })
  byClass(detailBack, 'mcs-back').props.onClick()
  assert.deepEqual(back, [null])
})

test('作品详情：图片与视频各自用对应的预览元素', () => {
  const base = {
    works: sampleWorks(),
    text: (leaf) => leaf.zh,
    api: fakeWorksApi(),
    selected: null,
    onSelect: () => {},
    onRefresh: () => {},
    onStart: () => {},
    reveal: null,
    onReveal: () => {},
  }
  const image = { id: 'a', title: '图', entry: 'cards/output/xhs-01.png', cover: null, files: [{ path: 'cards/output/xhs-01.png' }], counts: { pages: 0, cards: 1, covers: 0, videos: 0 }, updatedAt: new Date().toISOString() }
  const video = { ...image, id: 'b', title: '视频', entry: '成片.mp4', counts: { pages: 0, cards: 0, covers: 0, videos: 1 } }
  assert.equal(byClass(internals.WorkDetail({ ...base, work: image }), 'mcs-preview-image').type, 'img')
  const player = byClass(internals.WorkDetail({ ...base, work: video }), 'mcs-preview-video')
  assert.equal(player.type, 'video')
  assert.equal(player.props.controls, true)
})

test('作品列表：没有封面的作品画占位图标，不是坏图', () => {
  const work = {
    id: 'no-cover',
    title: '没有封面',
    kind: 'files',
    entry: 'notes.pdf',
    cover: null,
    files: [{ path: 'notes.pdf' }],
    counts: { pages: 0, cards: 0, covers: 0, videos: 0 },
    updatedAt: new Date().toISOString(),
  }
  const tree = internals.WorksPage({
    works: sampleWorks({ items: [work], total: 1 }),
    text: (leaf) => leaf.zh,
    api: fakeWorksApi(),
    selected: null,
    onSelect: () => {},
    onRefresh: () => {},
    onStart: () => {},
    reveal: null,
    onReveal: () => {},
  })
  assert.equal(byClass(tree, 'mcs-work-thumb mcs-work-thumb-empty') !== undefined, true)
  assert.equal(byClass(tree, 'mcs-work-thumb'), undefined, '没有封面时不该渲染 <img>')
})

test('作品详情：选中的作品被删掉后回落到列表，而不是空白页', () => {
  const tree = internals.WorksPage({
    works: sampleWorks({ items: [], total: 0 }),
    text: (leaf) => leaf.zh,
    api: fakeWorksApi(),
    selected: '已经不在了',
    onSelect: () => {},
    onRefresh: () => {},
    onStart: () => {},
    reveal: null,
    onReveal: () => {},
  })
  assert.ok(byClass(tree, 'mcs-works-top') !== undefined, '应回到列表')
  assert.ok(texts(tree).includes(internals.COPY.worksEmptyTitle.zh))
})

test('详情里的目录按存放位置缩写（和列表一致），缩不了就原样', () => {
  const works = sampleWorks({ root: '/tmp/mcs-works', displayRoot: '~/Documents/DSH/内容工作台' })
  assert.equal(internals.displayFolder({ folder: '/tmp/mcs-works/一条' }, works), '~/Documents/DSH/内容工作台/一条')
  assert.equal(internals.displayFolder({ folder: '/elsewhere/x' }, works), '/elsewhere/x', '不在存放位置里就原样')
  assert.equal(internals.displayFolder({}, works), '')
  assert.equal(internals.displayFolder({ folder: '/tmp/x' }, { root: '', displayRoot: '' }), '/tmp/x')
})

test('作品页读不到接口：说明宿主没有作品接口，而不是丢一个错误码', () => {
  const text = (leaf) => leaf.zh
  assert.equal(internals.worksProblem({ error: 'read-failed' }, text), internals.COPY.worksUnsupported.zh)
  assert.equal(internals.worksProblem({ error: 'http-404' }, text), internals.COPY.worksUnsupported.zh)
  // 401/403 是宿主准入拦下的：引导刷新，而不是说「没有接口」。
  assert.equal(internals.worksProblem({ error: 'unauthorized' }, text), internals.COPY.worksUnauthorized.zh)
  assert.equal(internals.worksProblem({ error: 'http-401' }, text), internals.COPY.worksUnauthorized.zh)
  assert.equal(internals.worksProblem({ error: 'forbidden' }, text), internals.COPY.worksUnauthorized.zh)
  const other = internals.worksProblem({ error: 'mkdir-failed' }, text)
  assert.ok(other.startsWith(internals.COPY.worksError.zh), other)
  assert.ok(other.includes(internals.COPY.locationErrors['mkdir-failed'].zh), other)
})

test('保存存放位置：调用接口、更新页面、给出结果；失败按错误码说明', async () => {
  const { ctx } = fakeContext()
  const i18n = internals.createI18n(ctx)
  const store = internals.createStore(true)
  const saved = []
  const snapshots = []
  const api = fakeWorksApi({
    setRoot: async (path) => {
      saved.push(path)
      return sampleWorks({ root: path, items: [] })
    },
  })
  const props = {
    store,
    i18n,
    onEntryChange: () => {},
    baseId: 'test',
    works: sampleWorks(),
    api,
    reveal: null,
    onRootSaved: (data) => snapshots.push(data),
    onReveal: () => {},
  }
  const mounted = mount(internals.SettingsPage, props, { id: 'test' })
  const input = flatten(mounted.tree).find((element) => element.type === 'input')
  input.props.onChange({ target: { value: '~/Documents/新位置' } })
  byClass(mounted.tree, 'mcs-cta mcs-cta-inline').props.onClick()
  assert.equal(byClass(mounted.tree, 'mcs-cta mcs-cta-inline').props.disabled, true, '保存中禁用，避免连点')
  await settle()
  assert.deepEqual(saved, ['~/Documents/新位置'])
  assert.equal(snapshots.length, 1)
  assert.equal(snapshots[0].root, '~/Documents/新位置')
  assert.equal(byClass(mounted.tree, 'mcs-cta mcs-cta-inline').props.disabled, false)
  assert.ok(texts(mounted.tree).includes(internals.COPY.locationSaved.zh))

  // 失败：显示对应错误码的说明，输入框内容保留，让人改完再存。
  const failing = mount(internals.SettingsPage, {
    ...props,
    api: fakeWorksApi({ setRoot: async () => { throw Object.assign(new Error('is-root'), { code: 'is-root' }) } }),
  }, { id: 'test2' })
  flatten(failing.tree).find((element) => element.type === 'input').props.onChange({ target: { value: 'C:\\' } })
  byClass(failing.tree, 'mcs-cta mcs-cta-inline').props.onClick()
  await settle()
  const alert = flatten(failing.tree).find((element) => element.props.role === 'alert')
  assert.ok(alert !== undefined)
  assert.deepEqual(alert.children, [`${internals.COPY.locationError.zh}${internals.COPY.locationErrors['is-root'].zh}`])
})

// ---------------------------------------------------------------- 存放位置：系统目录选择

/** 设置页的完整 props；只覆盖目录选择相关的两处。 */
const settingsProps = (overrides = {}) => {
  const { ctx } = fakeContext()
  return {
    store: internals.createStore(true),
    i18n: internals.createI18n(ctx),
    onEntryChange: () => {},
    baseId: 'test',
    works: sampleWorks(),
    api: fakeWorksApi(),
    reveal: null,
    onRootSaved: () => {},
    onReveal: () => {},
    ...overrides,
  }
}
const pathInput = (tree) => flatten(tree).find((element) => element.type === 'input')

test('目录选择：有系统选择器时选完只填进输入框，保存仍由用户点', async () => {
  const calls = []
  const saved = []
  const mounted = mount(internals.SettingsPage, settingsProps({
    api: fakeWorksApi({
      setRoot: async (path) => {
        saved.push(path)
        return sampleWorks({ root: path })
      },
    }),
    pickDirectory: async () => {
      calls.push('pick')
      return 'C:\\Users\\you\\Documents\\内容工作台'
    },
  }), { id: 'test' })

  const pick = byClass(mounted.tree, 'mcs-ghost mcs-ghost-inline')
  assert.ok(pick !== undefined, '宿主有系统选择器时要画「选择目录…」')
  assert.equal(pick.props['aria-label'], `${internals.COPY.locationPick.zh}：${internals.COPY.locationLabel.zh}`)
  pick.props.onClick()
  await settle()

  assert.deepEqual(calls, ['pick'], '点一次只打开一次系统对话框')
  assert.equal(pathInput(mounted.tree).props.value, 'C:\\Users\\you\\Documents\\内容工作台', '选中的路径要填回输入框')
  assert.deepEqual(saved, [], '选目录不等于保存，仍然要用户点「保存」')
  // 选完要明说还没保存：不能和「改完立即生效」的说明互相误导。
  const picked = internals.fill(internals.COPY.locationPicked.zh, { path: 'C:\\Users\\you\\Documents\\内容工作台' })
  const note = flatten(mounted.tree).find((element) => element.props.id === 'test-location-note')
  assert.ok(note !== undefined, '选完要给一条状态说明')
  assert.deepEqual(note.children, [picked])
  assert.ok(pathInput(mounted.tree).props['aria-describedby'].includes('test-location-note'), '状态说明要挂到输入框上')
  assert.equal(byClass(mounted.tree, 'mcs-cta mcs-cta-inline').props.disabled, false)
})

test('目录选择：取消时输入框不动，也不报错', async () => {
  const mounted = mount(internals.SettingsPage, settingsProps({
    pickDirectory: async () => null,
  }), { id: 'test' })
  byClass(mounted.tree, 'mcs-ghost mcs-ghost-inline').props.onClick()
  await settle()
  assert.equal(pathInput(mounted.tree).props.value, sampleWorks().root, '取消不该改路径')
  assert.equal(flatten(mounted.tree).some((element) => element.props.role === 'alert'), false, '取消不是错误')
})

test('目录选择：系统对话框打开期间按钮、保存、恢复默认都禁用，输入框只读', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const mounted = mount(internals.SettingsPage, settingsProps({ pickDirectory: () => gate }), { id: 'test' })
  byClass(mounted.tree, 'mcs-ghost mcs-ghost-inline').props.onClick()
  const busy = byClass(mounted.tree, 'mcs-ghost mcs-ghost-inline')
  assert.equal(busy.props.disabled, true, '等系统对话框时不能连点')
  assert.equal(busy.props['aria-busy'], 'true')
  assert.equal(byClass(mounted.tree, 'mcs-cta mcs-cta-inline').props.disabled, true, '选择期间不能保存，避免存到选前的草稿')
  assert.equal(byClassAll(mounted.tree, 'mcs-ghost').find((button) => texts(button).includes(internals.COPY.locationReset.zh)).props.disabled, true)
  assert.equal(pathInput(mounted.tree).props.readOnly, true, '选择期间输入框只读，避免结果覆盖用户输入')
  release('/tmp/picked')
  await settle()
  assert.equal(byClass(mounted.tree, 'mcs-ghost mcs-ghost-inline').props.disabled, false)
  assert.equal(byClass(mounted.tree, 'mcs-cta mcs-cta-inline').props.disabled, false)
  assert.equal(pathInput(mounted.tree).props.readOnly, false)
  assert.equal(pathInput(mounted.tree).props.value, '/tmp/picked')
})

test('目录选择：宿主没有系统选择器时收起按钮，提示手输路径，保存照常可用', async () => {
  const mounted = mount(internals.SettingsPage, settingsProps({
    pickDirectory: async () => {
      throw new Error('directory picker failed: directoryPicker.pick needs the native capability; the composed picker serves "browse"')
    },
  }), { id: 'test' })
  byClass(mounted.tree, 'mcs-ghost mcs-ghost-inline').props.onClick()
  await settle()

  assert.equal(byClass(mounted.tree, 'mcs-ghost mcs-ghost-inline'), undefined, '不可用后不能留下一点就报错的死按钮')
  const message = flatten(mounted.tree).find((element) => element.props.id === 'test-location-note')
  assert.ok(message !== undefined, '能力说明要走 status，而不是字段错误')
  assert.deepEqual(message.children, [internals.COPY.locationPickUnavailable.zh])
  assert.ok(pathInput(mounted.tree).props['aria-describedby'].includes('test-location-note'), '说明要挂到输入框上')
  const hint = flatten(mounted.tree).find((element) => element.props.id === 'test-location-hint')
  assert.deepEqual(hint.children, [internals.COPY.locationHintNoPick.zh], '按钮没了就别再提示点它')
  assert.equal(byClass(mounted.tree, 'mcs-cta mcs-cta-inline').props.disabled, false, '手动填路径仍然可用')
  assert.equal(pathInput(mounted.tree).props['aria-invalid'], undefined, '缺选择器不是路径填错')
})

test('目录选择：非能力类失败照常报错，按钮保留可重试', async () => {
  const mounted = mount(internals.SettingsPage, settingsProps({
    pickDirectory: async () => {
      throw Object.assign(new Error('helper crashed'), { code: 'helper-crashed' })
    },
  }), { id: 'test' })
  byClass(mounted.tree, 'mcs-ghost mcs-ghost-inline').props.onClick()
  await settle()

  const alert = flatten(mounted.tree).find((element) => element.props.role === 'alert')
  assert.ok(alert !== undefined, '真实失败要按字段错误报出来')
  assert.ok(String(alert.children[0]).startsWith(internals.COPY.locationPickFailed.zh))
  assert.ok(byClass(mounted.tree, 'mcs-ghost mcs-ghost-inline') !== undefined, '不是能力缺失就保留按钮让人重试')
  assert.equal(pathInput(mounted.tree).props['aria-invalid'], 'true')
})

test('目录选择：只有「原生能力缺失」才算不可用，其他失败照常报错', () => {
  assert.equal(internals.isPickerUnavailable(Object.assign(new Error('x'), { code: 'directory-picker/unavailable' })), true, '稳定错误码优先')
  assert.equal(internals.isPickerUnavailable(new Error('directory picker failed: directoryPicker.pick needs the native capability; the composed picker serves "browse"')), true)
  assert.equal(internals.isPickerUnavailable(new Error('directory-picker/unavailable')), true)
  assert.equal(internals.isPickerUnavailable(new Error('directory picker failed: helper crashed')), false)
  assert.equal(internals.isPickerUnavailable(undefined), false)
})

test('目录选择：宿主没提供 uiWorkspace.pickDirectory 时不画按钮', () => {
  const view = internals.SettingsPage(settingsProps({ pickDirectory: null }))
  assert.equal(byClass(view, 'mcs-ghost mcs-ghost-inline'), undefined)
})

test('目录选择：面板从 ctx.uiWorkspace 取选择器，服务缺失时设置页不画按钮', () => {
  const withPicker = mountPanel(fakeContext({ pickDirectory: async () => '/tmp/picked' }))
  navTo(withPicker.tree, 'settings').props.onClick()
  assert.ok(byClass(withPicker.tree, 'mcs-ghost mcs-ghost-inline') !== undefined, '宿主提供服务时要接上按钮')

  const withoutPicker = mountPanel(fakeContext())
  navTo(withoutPicker.tree, 'settings').props.onClick()
  assert.equal(byClass(withoutPicker.tree, 'mcs-ghost mcs-ghost-inline'), undefined)
})

test('目录选择：桌面预加载桥优先于 uiWorkspace，两者都没有则不画按钮', async () => {
  const calls = []
  const scope = {
    __DSH_DIRECTORY_PICKER__: {
      pick: async () => {
        calls.push('bridge')
        return '/tmp/from-bridge'
      },
    },
  }
  const ctx = {
    uiWorkspace: {
      pickDirectory: async () => {
        calls.push('uiWorkspace')
        return '/tmp/from-ui'
      },
    },
  }
  const pick = internals.resolveDirectoryPicker(ctx, scope)
  assert.equal(typeof pick, 'function')
  assert.equal(await pick(), '/tmp/from-bridge')
  assert.deepEqual(calls, ['bridge'], '有桥时不要再绕远程')

  const fallback = internals.resolveDirectoryPicker(ctx, {})
  assert.equal(await fallback(), '/tmp/from-ui', '没有桥时退回宿主 native 选择器')

  assert.equal(internals.resolveDirectoryPicker({}, {}), null)
  assert.equal(internals.resolveDirectoryPicker(undefined, {}), null)
})

test('设置页：宿主没有作品接口时说明原因并停用保存/恢复默认', () => {
  const { ctx } = fakeContext()
  const i18n = internals.createI18n(ctx)
  const works = { ...internals.EMPTY_WORKS, status: 'error', error: 'http-404' }
  const view = internals.SettingsPage({
    store: internals.createStore(true),
    i18n,
    onEntryChange: () => {},
    baseId: 'test',
    works,
    api: fakeWorksApi(),
    reveal: null,
    onRootSaved: () => {},
    onReveal: () => {},
  })
  const all = texts(view)
  assert.ok(all.includes(internals.COPY.worksUnsupported.zh), '要说明宿主没有作品接口')
  assert.equal(byClass(view, 'mcs-cta mcs-cta-inline').props.disabled, true, '不能假装能保存')
  assert.equal(byClass(view, 'mcs-ghost').props.disabled, true, '恢复默认也要停用')
  assert.ok(!all.includes(internals.COPY.locationDefault.zh), '默认位置未知时不要留下空的「默认：」')
})

test('在文件夹中打开：探测宿主文件管理器；失败不假装成功', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).endsWith('open-in-app/apps')) {
      return { ok: true, status: 200, json: async () => ({ apps: ['vscode', 'explorer'] }) }
    }
    return { ok: true, status: 200, json: async () => ({}) }
  }
  assert.equal(await internals.probeFileManager(fakeFetch), 'explorer')
  assert.equal(await internals.probeFileManager(async () => ({ ok: false, status: 401, json: async () => ({}) })), null)
  assert.equal(await internals.probeFileManager(async () => { throw new Error('offline') }), null)
  assert.equal(await internals.revealFolder('explorer', '/tmp/x', fakeFetch), true)
  const open = calls.find((call) => call.url.endsWith('open-in-app/open'))
  assert.equal(open.init.method, 'POST')
  assert.deepEqual(JSON.parse(open.init.body), { app: 'explorer', path: '/tmp/x' })
  assert.equal(await internals.revealFolder(null, '/tmp/x', fakeFetch), false, '没有能力时什么都不做')
  assert.equal(await internals.revealFolder('explorer', '', fakeFetch), false)
})

test('面板：从左侧导航切到作品页会渲染作品页并给出空状态', async () => {
  globalThis.fetch = async (url) => (String(url).endsWith('/api/works')
    ? {
      ok: true,
      status: 200,
      json: async () => ({ root: '/tmp/works', displayRoot: '/tmp/works', defaultRoot: '/tmp/works', exists: true, items: [], total: 0 }),
    }
    : { ok: false, status: 404, json: async () => ({ error: 'not-found' }) })
  try {
    const fake = fakeContext()
    const mounted = mountPanel(fake)
    await settle()
    navTo(mounted.tree, 'works').props.onClick()
    await settle()
    assert.ok(byClass(mounted.tree, 'mcs-works-top') !== undefined, '作品页应真的渲染出来')
    assert.ok(texts(mounted.tree).includes(internals.COPY.worksEmptyTitle.zh))
    // 切过去之后导航跟着标出当前页，开始页/设置页只是 hidden，仍挂在树上。
    const currents = flatten(mounted.tree)
      .filter((element) => element.type === 'button' && element.props['aria-current'] === 'page')
      .map((button) => button.props['data-view'])
    assert.deepEqual(currents, ['works'])
    const views = flatten(mounted.tree).filter((element) => typeof element.props.id === 'string' && element.props.id.endsWith('-view'))
    assert.deepEqual(views.map((view) => view.props.hidden), [true, false, true])
    assert.ok(byClass(mounted.tree, 'mcs-cta') !== undefined, '开始页应该还在（hidden），切回来草稿/状态不丢')
  } finally {
    delete globalThis.fetch
  }
})

test('面板挂载时读一次作品接口，开始按钮把存放位置写进草稿', async () => {
  const requested = []
  globalThis.fetch = async (url) => {
    requested.push(String(url))
    if (String(url).endsWith('/api/works')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ root: '/tmp/works', displayRoot: '/tmp/works', defaultRoot: '/tmp/works', exists: true, items: [], total: 0 }),
      }
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not-found' }) }
  }
  try {
    const fake = fakeContext()
    const mounted = mountPanel(fake)
    await settle()
    assert.ok(requested.some((url) => url.endsWith('/api/works')), '挂载时读作品列表')
    assert.ok(requested.some((url) => url.endsWith('open-in-app/apps')), '顺带探测文件管理器')
    byClass(mounted.tree, 'mcs-cta').props.onClick()
    assert.ok(fake.started[0][1].prompt.includes('/tmp/works'), '存放位置要写进草稿')
  } finally {
    delete globalThis.fetch
  }
})

test('作品页：刷新失败但已有列表时保留列表，只在上面加一条错误', () => {
  const work = {
    id: 'kept',
    title: '已经读到的作品',
    kind: 'page',
    entry: 'index.html',
    cover: null,
    files: [{ path: 'index.html' }],
    counts: { pages: 1, cards: 0, covers: 0, videos: 0 },
    updatedAt: new Date().toISOString(),
  }
  const retried = []
  const tree = internals.WorksPage({
    works: sampleWorks({ items: [work], total: 1, status: 'error', error: 'http-500' }),
    text: (leaf) => leaf.zh,
    api: fakeWorksApi(),
    selected: null,
    onSelect: () => {},
    onRefresh: () => retried.push(true),
    onStart: () => {},
    reveal: null,
    onReveal: () => {},
  })
  assert.equal(byClassAll(tree, 'mcs-work').length, 1, '已有的列表不能被错误整块替换')
  const alert = flatten(tree).find((element) => element.props.role === 'alert')
  assert.ok(alert !== undefined, '要在列表上方给出错误')
  byClass(tree, 'mcs-retry').props.onClick()
  assert.deepEqual(retried, [true])
})

test('相对时间：超过 30 天按界面语言用 Intl 格式化', () => {
  const text = (leaf) => leaf.zh
  const iso = new Date('2026-01-05T12:00:00Z').toISOString()
  const now = Date.parse('2026-11-28T00:00:00Z')
  const zh = internals.relativeTime(iso, text, now, 'zh')
  const en = internals.relativeTime(iso, text, now, 'en')
  assert.match(zh, /2026/u)
  assert.match(en, /2026/u)
  assert.notEqual(zh, en, '中英日期写法不同，不能手拼 ISO 日期糊弄过去')
  assert.ok(zh.includes('/') || zh.includes('年'), zh)
  assert.ok(en.includes('/'), en)
})

test('作品详情：Esc 返回列表', () => {
  const work = {
    id: 'esc',
    title: '一条',
    kind: 'page',
    entry: 'index.html',
    cover: null,
    files: [{ path: 'index.html' }],
    counts: { pages: 1, cards: 0, covers: 0, videos: 0 },
    updatedAt: new Date().toISOString(),
  }
  const back = []
  const detail = internals.WorkDetail({
    work,
    text: (leaf) => leaf.zh,
    api: fakeWorksApi(),
    onBack: () => back.push(true),
    reveal: null,
    onReveal: () => {},
  })
  detail.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.deepEqual(back, [true])
})

test('设置页：说明与错误都关联到输入框（aria-describedby / aria-invalid）', async () => {
  const { ctx } = fakeContext()
  const i18n = internals.createI18n(ctx)
  const props = {
    store: internals.createStore(true),
    i18n,
    onEntryChange: () => {},
    baseId: 'test',
    works: sampleWorks(),
    api: fakeWorksApi({
      setRoot: async () => {
        throw Object.assign(new Error('is-root'), { code: 'is-root' })
      },
    }),
    reveal: null,
    onRootSaved: () => {},
    onReveal: () => {},
  }
  const mounted = mount(internals.SettingsPage, props, { id: 'test' })
  const inputOf = (tree) => flatten(tree).find((element) => element.type === 'input')
  assert.equal(inputOf(mounted.tree).props['aria-describedby'], 'test-location-hint')
  assert.equal(inputOf(mounted.tree).props['aria-invalid'], undefined)
  assert.equal(flatten(mounted.tree).filter((element) => element.props.id === 'test-location-hint').length, 1, '说明节点要存在')

  inputOf(mounted.tree).props.onChange({ target: { value: 'C:\\' } })
  byClass(mounted.tree, 'mcs-cta mcs-cta-inline').props.onClick()
  await settle()
  assert.equal(inputOf(mounted.tree).props['aria-invalid'], 'true')
  assert.equal(inputOf(mounted.tree).props['aria-describedby'], 'test-location-hint test-location-status')
  assert.equal(flatten(mounted.tree).filter((element) => element.props.id === 'test-location-status').length, 1)
})
