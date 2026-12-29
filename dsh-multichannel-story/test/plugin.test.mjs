/**
 * dsh-multichannel-story 单元测试：不启动 DSH，用最小假 Context 验证
 * frontmatter 解析、provider 注册、作品路由、资源副本与清单是否可用。
 */
import assert from 'node:assert/strict'
import assetHash from '../scripts/asset-hash.cjs'
import assetIgnore from '../scripts/asset-ignore.cjs'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Writable } from 'node:stream'
import test from 'node:test'

import {
  ASSET_DIR,
  GUIZANG_PROVIDER_NAME,
  GUIZANG_BUNDLED_RANK,
  withPoolNotes,
  BUNDLED_RANK,
  SKILL_NAME,
  VENDORED_GUIZANG_SKILLS_DIR,
  VENDORED_GUIZANG_SKILL_NAMES,
  WORKS_BASE,
  __internals,
  apply,
  createWorksRouter,
  loadBundledSkill,
  loadVendoredSkills,
  resolveGuizangSkillsDir,
  originAllowed,
  parseRange,
  readJson,
  withWorksRoot,
} from '../index.js'
import { HOT_SOURCES } from '../hot.js'
import { POOL_PROVIDER_NAME } from '../pool-provider.js'
import { createWorksStore, defaultWorksRoot } from '../works.js'
import { createToneStore } from '../tones.js'

const { frontmatterField, splitFrontmatter } = __internals

/** 插件包根目录（ASSET_DIR 是 `<pkg>/assets/multichannel-story/`）。 */
const PLUGIN_DIR = resolve(ASSET_DIR, '..', '..')

/** 建一个用完就删的临时目录。 */
function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const put = (file, content = '') => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, 'utf8')
}

function fakeContext(options = {}) {
  const providers = []
  const effects = []
  const routes = []
  const injected = []
  const tools = options.tools
  const logger = options.logger ?? { warn() {}, error() {} }
  const eventListeners = new Map()
  const on = (event, listener) => {
    const list = eventListeners.get(event) ?? []
    list.push(listener)
    eventListeners.set(event, list)
    return () => {
      const current = eventListeners.get(event) ?? []
      eventListeners.set(event, current.filter((item) => item !== listener))
    }
  }
  const emit = (event, ...args) => {
    for (const listener of [...(eventListeners.get(event) ?? [])]) listener(...args)
  }
  const scope = {
    effect(fn, label) {
      effects.push(label)
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    webServer: options.webServer,
    tools,
    on,
    // 插件里用 ctx.get('connection') 现取（不放进 inject），这里模拟同一个入口。
    get: (name) => (name === 'connection' ? options.connection : undefined),
  }
  return {
    providers,
    effects,
    routes,
    injected,
    emit,
    eventListeners,
    scope,
    ctx: {
      logger,
      on,
      skills: {
        registerProvider(create) {
          providers.push(create({ signal: new AbortController().signal, invalidate() {} }))
          return () => {}
        },
      },
      effect(fn, label) {
        effects.push(label)
        return fn()
      },
      // Cordis 只在依赖可用时调用回调；缺哪个服务就不调用它那一路。
      inject(services, callback) {
        injected.push(services.join(','))
        const needsWebServer = services.includes('webServer')
        const needsTools = services.includes('tools')
        if (needsWebServer && options.webServer === undefined) return () => {}
        if (needsTools && tools === undefined) return () => {}
        callback(scope)
        return () => {}
      },
    },
  }
}

/** 收集状态的假响应：既是 Writable（文件流能 pipe 进来），又记下状态码与头。 */
function fakeRes() {
  const chunks = []
  const res = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  res.status = 0
  res.headers = {}
  res.writeHead = (status, headers) => {
    res.status = status
    res.headers = headers ?? {}
    return res
  }
  res.text = () => Buffer.concat(chunks).toString('utf8')
  res.json = () => JSON.parse(res.text())
  return res
}

/** 假响应写完后才会 flush：文件是流式 pipe 进来的，断言前要等它结束。 */
const finished = (res) => new Promise((resolve) => res.on('finish', resolve))

/** 假请求：注册监听后，在微任务里把 body 与 end 推给监听者。 */
function fakeReq({ method = 'GET', url = '/', headers = {}, body } = {}) {
  const handlers = {}
  let scheduled = false
  const req = {
    method,
    url,
    headers,
    on(event, handler) {
      handlers[event] = [...(handlers[event] ?? []), handler]
      if (!scheduled) {
        scheduled = true
        queueMicrotask(() => {
          const chunk = Buffer.from(body ?? '')
          if (chunk.length > 0) for (const listener of handlers.data ?? []) listener(chunk)
          for (const listener of handlers.end ?? []) listener()
        })
      }
      return req
    },
    destroy() {},
  }
  return req
}

test('splitFrontmatter 去掉 frontmatter，保留正文', () => {
  const { frontmatter, content } = splitFrontmatter('---\nname: x\ndescription: y\n---\n\n# 标题\n\n正文\n')
  assert.match(frontmatter, /name: x/u)
  assert.equal(content.trim(), '# 标题\n\n正文')
})

test('frontmatterField 支持单行、引号与块标量', () => {
  assert.equal(frontmatterField('name: demo\ndescription: 一行说明\n', 'description'), '一行说明')
  assert.equal(frontmatterField('description: "带引号"\n', 'description'), '带引号')
  assert.equal(frontmatterField('description: >\n  第一行\n  第二行\nname: x\n', 'description'), '第一行 第二行')
  assert.equal(frontmatterField('description: |\n  甲\n  乙\n', 'description'), '甲 乙')
  assert.equal(frontmatterField('name: x\n', 'description'), undefined)
})

test('loadBundledSkill 读出的候选与定义互相匹配', () => {
  const { candidate, definition } = loadBundledSkill(ASSET_DIR)
  assert.equal(candidate.name, SKILL_NAME)
  assert.equal(candidate.provider, SKILL_NAME)
  assert.equal(candidate.source, 'bundled')
  assert.equal(candidate.rank, BUNDLED_RANK)
  assert.deepEqual(candidate.invocation, { modelInvocable: true, userInvocable: true })
  assert.equal(candidate.resourceBase.kind, 'directory')
  assert.equal(candidate.resourceBase.path, ASSET_DIR)
  assert.equal(definition.name, candidate.name)
  assert.ok(definition.content.length > 1000, 'skill 正文应该不是空壳')
  assert.ok(definition.content.includes('多平台'), '正文应该是 multichannel-story 的 SKILL.md')
  assert.ok(existsSync(join(ASSET_DIR, 'references', 'setup.md')), 'references 应该随包提供')
  assert.ok(existsSync(join(ASSET_DIR, 'scripts', 'mcs.mjs')), 'scripts/mcs.mjs 应该随包提供')
})

test('loadBundledSkill 在资源缺失时给出可读错误', (t) => {
  const empty = tempDir(t, 'mcs-missing-')
  assert.throws(() => loadBundledSkill(empty), /missing .*SKILL\.md/u)
})

test('apply 注册三个 skill provider：主技能 + 随包 guizang 技能 + 自持技能池', async (t) => {
  // 池子按 DSH_HOME 定位：指到临时目录，测试不依赖这台机器池子里真的有什么。
  const dshHome = tempDir(t, 'mcs-dsh-')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
  const { ctx, providers, effects } = fakeContext()
  apply(ctx)
  assert.equal(providers.length, 3, '主技能、随包 guizang 技能、自持技能池各一个')
  assert.deepEqual(effects, [
    'dsh-multichannel-story: skill provider',
    'dsh-multichannel-story: guizang skill provider',
    'dsh-multichannel-story: pool skill provider',
  ])
  assert.equal(providers[2].name, POOL_PROVIDER_NAME)
  assert.deepEqual(await providers[2].list(), [], '空池子不交出任何候选')
  const provider = providers[0]
  assert.equal(provider.name, SKILL_NAME)
  const candidates = await provider.list()
  assert.equal(candidates.length, 1)
  const loaded = await provider.get(candidates[0])
  assert.equal(loaded.name, SKILL_NAME)
  assert.match(loaded.content, /多平台内容流水线/u)

  // 随包 guizang 技能：四个都在，且读得到正文 / 资源根。
  const guizang = providers[1]
  assert.equal(guizang.name, GUIZANG_PROVIDER_NAME)
  const guizangCandidates = await guizang.list()
  assert.deepEqual(guizangCandidates.map((item) => item.name).sort(), [...VENDORED_GUIZANG_SKILL_NAMES].sort())
  const page = guizangCandidates.find((item) => item.name === 'guizang-page-skill')
  assert.equal(page.provider, GUIZANG_PROVIDER_NAME)
  assert.equal(page.source, 'bundled')
  assert.equal(page.rank, GUIZANG_BUNDLED_RANK)
  assert.ok(GUIZANG_BUNDLED_RANK < BUNDLED_RANK, '随包 guizang 技能应优先于旧插件的 600')
  assert.ok(GUIZANG_BUNDLED_RANK > 550, '用户技能与自持技能池仍优先于随包副本')
  const pageDef = await guizang.get(page)
  assert.match(pageDef.content, /归藏 Page|歸藏 Page|guizang-page-skill/u)
  assert.equal(pageDef.resourceBase.path, join(VENDORED_GUIZANG_SKILLS_DIR, 'guizang-page-skill'))
  assert.ok(pageDef.content.includes('随包运行环境'), '要让模型知道依赖已随包装好')
  const card = guizangCandidates.find((item) => item.name === 'guizang-social-card-skill')
  const cardDef = await guizang.get(card)
  assert.ok(cardDef.content.includes(cardDef.resourceBase.path), '正文里的 <SKILL_ROOT> 要换成真实路径')
  const ppt = guizangCandidates.find((item) => item.name === 'guizang-ppt-skill')
  const pptDef = await guizang.get(ppt)
  assert.ok(!/git -C .* fetch/u.test(pptDef.content), 'PPT skill 不应在随包里跑 git fetch')
  assert.ok(pageDef.content.includes('references/'), '随包技能应提示 references 里的占位符路径')
})

test('随包 guizang 技能目录可用 GZ_ROOT 覆盖，也能用 MCS_NO_VENDOR 关闭', (t) => {
  const external = tempDir(t, 'mcs-gz-')
  mkdirSync(join(external, 'skills'), { recursive: true })
  assert.equal(resolveGuizangSkillsDir({ GZ_ROOT: external }), join(external, 'skills'))
  assert.equal(resolveGuizangSkillsDir({}), VENDORED_GUIZANG_SKILLS_DIR)
  assert.equal(resolveGuizangSkillsDir({ MCS_NO_VENDOR: '1' }), undefined)
  assert.equal(resolveGuizangSkillsDir({ GZ_ROOT: external, MCS_NO_VENDOR: '1' }), join(external, 'skills'))
})

test('apply 在 GZ_ROOT 外部副本下只用该副本的技能，缺失项会告警', async (t) => {
  const external = tempDir(t, 'mcs-gz-apply-')
  const skills = join(external, 'skills')
  mkdirSync(join(skills, 'guizang-page-skill'), { recursive: true })
  writeFileSync(
    join(skills, 'guizang-page-skill', 'SKILL.md'),
    '---\nname: guizang-page-skill\ndescription: 外部副本\n---\n\n# Page\n',
    'utf8',
  )
  const previousGz = process.env.GZ_ROOT
  const previousHome = process.env.DSH_HOME
  process.env.GZ_ROOT = external
  process.env.DSH_HOME = tempDir(t, 'mcs-gz-home-')
  t.after(() => {
    if (previousGz === undefined) delete process.env.GZ_ROOT
    else process.env.GZ_ROOT = previousGz
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const { ctx, providers } = fakeContext()
  const warned = []
  ctx.logger = { warn: (message) => warned.push(message) }
  apply(ctx)
  const guizang = providers.find((item) => item.name === GUIZANG_PROVIDER_NAME)
  assert.ok(guizang, '应注册 guizang provider')
  const candidates = await guizang.list()
  assert.deepEqual(candidates.map((item) => item.name), ['guizang-page-skill'])
  assert.ok(warned.some((message) => /guizang skills unavailable/u.test(message) && /guizang-ppt-skill/u.test(message)))
})

test('随包 guizang 技能目录缺失时 loader 返回空表，不抛错', (t) => {
  const empty = tempDir(t, 'mcs-no-vendor-')
  assert.deepEqual(loadVendoredSkills(empty), [])
  assert.deepEqual(loadVendoredSkills(join(empty, 'nope')), [])
})

test('apply 不改动任何其它注册面', () => {
  const { ctx } = fakeContext()
  // 假 Context 只提供 skills 与 effect：apply 若去注册工具、监听事件、写提示词，
  // 就会访问不存在的成员并抛错，所以这里能通过就说明它只碰了 skills。
  apply(ctx)
  assert.ok(true)
})

test('宿主没有 registerProvider 时降级为不激活，而不是抛错', () => {
  const warned = []
  const ctx = {
    skills: {},
    effect() {
      throw new Error('不应注册任何 effect')
    },
    logger: { warn: (message) => warned.push(message) },
  }
  assert.doesNotThrow(() => apply(ctx))
  assert.equal(warned.length, 1)
  assert.match(warned[0], /does not support skill providers/u)
})

test('SKILL.md 允许块标量的 description', (t) => {
  const dir = tempDir(t, 'mcs-block-')
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: multichannel-story\ndescription: >\n  块标量写法\n  也能解析\n---\n\n# 正文\n', 'utf8')
  const { candidate, definition } = loadBundledSkill(dir)
  assert.equal(candidate.description, '块标量写法 也能解析')
  assert.equal(definition.content, '# 正文')
})

test('SKILL.md 带 BOM 仍能加载', (t) => {
  const dir = tempDir(t, 'mcs-bom-')
  writeFileSync(join(dir, 'SKILL.md'), '\uFEFF---\nname: multichannel-story\ndescription: 带 BOM 也能读\n---\n\n# 正文\n', 'utf8')
  const { candidate } = loadBundledSkill(dir)
  assert.equal(candidate.description, '带 BOM 也能读')
})

test('SKILL.md 改名后 fail-fast，而不是静默换名字注册', (t) => {
  const dir = tempDir(t, 'mcs-rename-')
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: other-name\ndescription: 改名了\n---\n\n# 正文\n', 'utf8')
  assert.throws(() => loadBundledSkill(dir), /declares name "other-name"/u)
})

test('资源副本与 MANIFEST.json 完全一致', () => {
  const manifestPath = join(ASSET_DIR, 'MANIFEST.json')
  assert.ok(existsSync(manifestPath), 'MANIFEST.json 应该随包提供（先跑 node scripts/sync-assets.mjs）')
  const recorded = JSON.parse(readFileSync(manifestPath, 'utf8')).files
  const names = Object.keys(recorded)
  assert.deepEqual(names, [...names].sort(), '清单键应排序，保证重跑同步产生同样内容')
  // ASSET_DIR 由 new URL(...) 得来，末尾带分隔符；比较相对路径前先归一化。
  const root = ASSET_DIR.replace(/[\\/]+$/u, '')
  const actual = {}
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      const relative = full.slice(root.length + 1).split('\\').join('/')
      // 与 scripts/sync-assets.mjs、check-package.cjs 共用同一份「本地产物」判定。
      if (relative === 'MANIFEST.json' || assetIgnore.isLocalArtifact(relative)) continue
      actual[relative] = assetHash.hashFile(full)
    }
  }
  walk(root)
  assert.deepEqual(Object.keys(actual).sort(), names, '清单必须覆盖全部副本文件')
  for (const name of names) assert.equal(actual[name], recorded[name], `${name} 被手改过，重跑 sync-assets.mjs`)
})

// ---------------------------------------------------------------- 作品路由

/** 一套隔离的作品路由：默认位置在临时家目录里，配置写到临时 DSH_HOME。 */
function routerFixture(t) {
  const home = tempDir(t, 'mcs-home-')
  const dshHome = tempDir(t, 'mcs-dsh-')
  const store = createWorksStore({ dshHome, home })
  return { home, dshHome, store, root: store.info().root, router: createWorksRouter({ store }) }
}

test('webServer 可用时注册作品前缀路由；不可用时只提供技能', () => {
  const withServer = fakeContext({ webServer: { register: (route) => { withServer.routes.push(route); return () => {} } } })
  apply(withServer.ctx)
  assert.deepEqual(withServer.injected, ['webServer', 'tools'], '作品接口与图库工具都走可选子注入')
  assert.equal(withServer.routes.length, 1)
  assert.equal(withServer.routes[0].kind, 'prefix')
  assert.equal(withServer.routes[0].path, WORKS_BASE)
  assert.equal(typeof withServer.routes[0].handler, 'function')
  assert.deepEqual(withServer.effects, [
    'dsh-multichannel-story: skill provider',
    'dsh-multichannel-story: guizang skill provider',
    'dsh-multichannel-story: pool skill provider',
    'dsh-multichannel-story: works routes',
    'dsh-multichannel-story: host services',
  ], '路由与试听清理都注册在子作用域里（随 webServer 一起回收）')
  assert.equal(withServer.providers.length, 3, '三个 provider 照旧注册')

  const without = fakeContext()
  apply(without.ctx)
  assert.deepEqual(without.effects, [
    'dsh-multichannel-story: skill provider',
    'dsh-multichannel-story: guizang skill provider',
    'dsh-multichannel-story: pool skill provider',
  ], '没有 webServer 时不注册路由')
  assert.deepEqual(without.injected, ['webServer', 'tools'], '没有 tools 服务的组合只记录注入、不注册图库工具')
  assert.equal(without.providers.length, 3)

  // tools 可用时注册随包图库工具（原独立插件 dsh-stock-images 的 3 个工具）。
  const registered = []
  const tools = {
    getAll: () => registered.slice(),
    register: (definition) => {
      registered.push(definition)
      return () => {}
    },
  }
  const withTools = fakeContext({ tools })
  apply(withTools.ctx)
  assert.deepEqual(
    registered.map((definition) => definition.name).sort(),
    ['stock_image_download', 'stock_image_search', 'stock_image_sources'],
  )
  assert.ok(withTools.effects.includes('dsh-multichannel-story: stock_image_search'))
  assert.ok(withTools.effects.includes('dsh-multichannel-story: stock image cache'))
})

test('已有同名图库工具时让位：独立 dsh-stock-images 仍装着也只保留一份', () => {
  const existing = [{ name: 'stock_image_search' }]
  const registered = []
  const warnings = []
  const tools = {
    getAll: () => existing.concat(registered),
    register: (definition) => {
      registered.push(definition)
      return () => {}
    },
  }
  const fake = fakeContext({
    tools,
    logger: { warn: (message) => warnings.push(message), error: (message) => warnings.push(message) },
  })
  apply(fake.ctx)
  assert.deepEqual(
    registered.map((definition) => definition.name).sort(),
    ['stock_image_download', 'stock_image_sources'],
  )
  assert.equal(fake.effects.includes('dsh-multichannel-story: stock_image_search'), false)
  assert.ok(fake.effects.includes('dsh-multichannel-story: stock image cache'))
  assert.equal(warnings.length, 1, '只对真正由别的插件提供的同名工具报警一次')
  assert.match(warnings[0], /stock_image_search.*already provided by another plugin/)
})

test('本插件工具注册后再次 tools/change：不重复注册、不产生假警告', () => {
  const registered = []
  const warnings = []
  const tools = {
    getAll: () => registered.slice(),
    register: (definition) => {
      registered.push(definition)
      return () => {}
    },
  }
  const fake = fakeContext({
    tools,
    logger: { warn: (message) => warnings.push(message), error: (message) => warnings.push(message) },
  })
  apply(fake.ctx)
  assert.equal(registered.length, 3)
  assert.deepEqual(warnings, [])

  fake.emit('tools/change')
  fake.emit('tools/change')
  assert.equal(registered.length, 3, '自己的工具已经齐全，不再重注册')
  assert.deepEqual(warnings, [], '自己的工具不应被报成“其他插件提供”')
})

test('旧插件卸载后：tools/change 触发重新注册缺失工具，不重复注册已有的', () => {
  const existing = [{ name: 'stock_image_search' }]
  const registered = []
  const tools = {
    getAll: () => existing.concat(registered),
    register: (definition) => {
      registered.push(definition)
      return () => {}
    },
  }
  const fake = fakeContext({ tools })
  apply(fake.ctx)
  assert.deepEqual(
    registered.map((definition) => definition.name).sort(),
    ['stock_image_download', 'stock_image_sources'],
  )
  assert.ok(fake.eventListeners.get('tools/change')?.length === 1, '注册了一个工具变化监听')

  // 模拟独立插件把自己的工具撤掉并广播 tools/change。
  existing.length = 0
  fake.emit('tools/change')
  assert.deepEqual(
    registered.map((definition) => definition.name).sort(),
    ['stock_image_download', 'stock_image_search', 'stock_image_sources'],
  )
  assert.equal(
    registered.filter((definition) => definition.name === 'stock_image_download').length,
    1,
    '已注册的工具不重复注册',
  )
  assert.equal(fake.eventListeners.get('tools/change')?.length, 1, '监听不随同步重复添加')
})

test('技能正文带上当前存放位置：手动 /multichannel-story 也知道产物放哪', async (t) => {
  const home = tempDir(t, 'mcs-home-')
  const dshHome = tempDir(t, 'mcs-dsh-')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  try {
    const { ctx, providers } = fakeContext()
    apply(ctx)
    const provider = providers[0]
    const [candidate] = await provider.list()
    const loaded = await provider.get(candidate)
    assert.ok(loaded.content.includes(defaultWorksRoot()), '正文要写到默认存放位置')
    assert.ok(loaded.content.includes('存放位置（插件配置）'), '要有一节说明它从哪来')
    assert.ok(!loaded.content.includes('{root}'))

    // 改了设置以后，下一次 get 就是新位置（不用重启插件）
    const custom = join(home, 'Documents', '我的作品')
    createWorksStore({ dshHome, home }).saveRoot(custom)
    const again = await provider.get(candidate)
    assert.ok(again.content.includes(custom), '新位置要立刻生效')

    // 空值不注入：宁可不说，也不编一个路径
    assert.equal(withWorksRoot({ content: 'x' }, undefined).content, 'x')
    assert.equal(withWorksRoot({ content: 'x' }, '').content, 'x')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('自持技能池的备注：空池子不注入，有副本就把路径告诉模型', () => {
  // 空池子（或没读到）：正文原样返回，不多出一节。
  for (const pool of [undefined, {}, { entries: [] }]) {
    assert.equal(withPoolNotes({ content: 'x' }, pool).content, 'x')
  }
  // 只认形状完整的条目：缺 path 的条目没法照做，不列。
  const junk = withPoolNotes({ content: 'x' }, { entries: [{ name: 'a' }, { path: '/p/SKILL.md' }] })
  assert.equal(junk.content, 'x')

  const withPool = withPoolNotes({ content: 'x' }, {
    entries: [
      { name: 'humanizer-zh', path: '/p/humanizer-zh/SKILL.md', description: '去 AI 味' },
      { name: 'khazix-writer', path: '/p/khazix-writer/SKILL.md', description: '' },
    ],
  })
  assert.ok(withPool.content.startsWith('x'), '原有正文不动')
  assert.ok(withPool.content.includes('本机自持技能池'))
  assert.ok(withPool.content.includes('/p/humanizer-zh/SKILL.md'), '要给出能直接读的路径')
  assert.ok(withPool.content.includes('/p/khazix-writer/SKILL.md'))
  assert.ok(withPool.content.includes('调不到'), '要说清为什么不能 /名字 调用')
})

test('apply 把宿主 connection 的准入接到作品路由上', async (t) => {
  const routes = []
  const fake = fakeContext({
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    connection: { requestRejection: () => 401 },
  })
  apply(fake.ctx)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].auth, 'required', '路由要显式声明宿主鉴权，DSH 0.3 才会先认证再进入插件 handler')
  const res = fakeRes()
  await routes[0].handler(fakeReq({ url: `${WORKS_BASE}/api/works`, headers: { host: '127.0.0.1:1' } }), res)
  assert.equal(res.status, 401, '宿主说有会话才能读，就必须挡住')
  assert.equal(res.json().error, 'unauthorized')
})

test('作品路由：列作品，顺手把默认存放位置建好', async (t) => {
  const { router, root } = routerFixture(t)
  assert.equal(existsSync(root), false, '还没打开作品页时不该有目录')
  const res = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/works`, headers: { host: '127.0.0.1:1234' } }), res)
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(res.headers['cache-control'], 'no-store')
  const body = res.json()
  assert.equal(body.root, root)
  assert.equal(body.exists, true)
  assert.equal(body.defaultRoot, root)
  assert.equal(body.custom, false)
  assert.deepEqual(body.items, [])
  assert.equal(existsSync(root), true, '打开作品页就有一个存放结果的地方')
})

test('作品路由：删除把作品移进 .trash，并直接回一份新列表', async (t) => {
  const { router, root } = routerFixture(t)
  put(join(root, '一条', 'index.html'), '<html data-family="magazine" data-theme="indigo-porcelain"></html>')
  put(join(root, '另一条', 'index.html'), '<html></html>')

  const removed = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/works/remove`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify({ id: '一条' }),
  }), removed)
  assert.equal(removed.status, 200)
  const body = removed.json()
  assert.equal(body.removed, '一条')
  assert.ok(String(body.trashed).startsWith('.trash/'), body.trashed)
  assert.deepEqual(body.items.map((work) => work.id), ['另一条'], '删除直接回新列表，客户端不用再发一次 GET')
  assert.equal(existsSync(join(root, '一条')), false)
  assert.equal(existsSync(join(root, '.trash', String(body.trashed).slice('.trash/'.length), 'index.html')), true, '文件没被删掉，能找回')

  const missing = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/works/remove`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify({ id: '没有这条' }),
  }), missing)
  assert.equal(missing.status, 404)
  assert.equal(missing.json().error, 'not-found')

  const badId = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/works/remove`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify({ id: '../outside' }),
  }), badId)
  assert.equal(badId.status, 400)
  assert.equal(badId.json().error, 'bad-id')

  const wrongMethod = fakeRes()
  await router(fakeReq({ method: 'GET', url: `${WORKS_BASE}/api/works/remove`, headers: { host: '127.0.0.1:1' } }), wrongMethod)
  assert.equal(wrongMethod.status, 405)

  const brokenJson = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/works/remove`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: '{',
  }), brokenJson)
  assert.equal(brokenJson.status, 400)
  assert.equal(brokenJson.json().error, 'bad-json')
})

test('作品路由：改存放位置会建目录、落盘，并返回新位置的列表', async (t) => {
  const { router, home, dshHome } = routerFixture(t)
  const target = join(home, 'Documents', '我的作品')
  const res = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/root`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify({ path: target }),
  }), res)
  assert.equal(res.status, 200)
  const body = res.json()
  assert.equal(body.root, target)
  assert.equal(body.custom, true)
  assert.equal(existsSync(target), true)
  // 新实例（等价于重启）读到同一个值
  assert.equal(createWorksStore({ dshHome, home }).info().root, target)

  // 列表里的作品带上自己的目录：客户端「在文件夹中打开」要用它。
  put(join(target, '2026-11-27-一条', 'index.html'), '<html></html>')
  const listed = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/works`, headers: { host: '127.0.0.1:1' } }), listed)
  const first = listed.json().items[0]
  assert.equal(first.id, '2026-11-27-一条')
  assert.equal(first.folder, join(target, '2026-11-27-一条'))

  const reset = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/root/reset`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: '{}',
  }), reset)
  assert.equal(reset.status, 200)
  assert.equal(reset.json().root, createWorksStore({ dshHome, home }).info().defaultRoot)
})

test('作品路由：坏输入给 4xx，跨站请求与错误方法一律拒绝', async (t) => {
  const { router, home } = routerFixture(t)
  const file = join(home, 'note.txt')
  put(file, 'x')

  const bad = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/root`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify({ path: file }),
  }), bad)
  assert.equal(bad.status, 400)
  assert.equal(bad.json().error, 'is-file')

  const empty = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/root`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify({}),
  }), empty)
  assert.equal(empty.status, 400)
  assert.equal(empty.json().error, 'empty')

  const crossSite = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/root`,
    headers: { host: '127.0.0.1:1', origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ path: join(home, 'x') }),
  }), crossSite)
  assert.equal(crossSite.status, 403, '别的站点不能借浏览器改存放位置')

  const wrongMethod = fakeRes()
  await router(fakeReq({ method: 'PUT', url: `${WORKS_BASE}/api/works`, headers: { host: '127.0.0.1:1' } }), wrongMethod)
  assert.equal(wrongMethod.status, 405)

  const wrongType = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/root`,
    headers: { host: '127.0.0.1:1', 'content-type': 'text/plain' },
    body: 'hello',
  }), wrongType)
  assert.equal(wrongType.status, 415)

  const brokenJson = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/root`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: '{',
  }), brokenJson)
  assert.equal(brokenJson.status, 400)
  assert.equal(brokenJson.json().error, 'bad-json')
})

test('作品路由：只服务作品目录里的文件，越界一律 404', async (t) => {
  const { router, root } = routerFixture(t)
  put(join(root, 'proj', 'index.html'), '<html>ok</html>')
  put(join(root, 'secret.txt'), 'top secret')

  const hit = fakeRes()
  const hitDone = finished(hit)
  await router(fakeReq({ url: `${WORKS_BASE}/works/proj/index.html`, headers: { host: '127.0.0.1:1' } }), hit)
  await hitDone
  assert.equal(hit.status, 200)
  assert.equal(hit.headers['content-type'], 'text/html; charset=utf-8')
  assert.equal(hit.headers['x-content-type-options'], 'nosniff')
  assert.equal(hit.text(), '<html>ok</html>')

  const decodedChinese = fakeRes()
  const chineseDone = finished(decodedChinese)
  put(join(root, 'proj', '长文.html'), 'x')
  await router(fakeReq({ url: `${WORKS_BASE}/works/proj/${encodeURIComponent('长文.html')}`, headers: { host: '127.0.0.1:1' } }), decodedChinese)
  await chineseDone
  assert.equal(decodedChinese.status, 200, '中文文件名按 URL 编码解析')

  for (const url of [
    `${WORKS_BASE}/works/proj/%2e%2e/secret.txt`,
    `${WORKS_BASE}/works/proj/..%2Fsecret.txt`,
    `${WORKS_BASE}/works/proj/../secret.txt`,
    `${WORKS_BASE}/works/..%2F/secret.txt`,
    `${WORKS_BASE}/works/proj/missing.html`,
    `${WORKS_BASE}/works/`,
    `${WORKS_BASE}/whatever`,
  ]) {
    const res = fakeRes()
    await router(fakeReq({ url, headers: { host: '127.0.0.1:1' } }), res)
    assert.equal(res.status, 404, `应拒绝：${url}`)
  }
})

test('作品路由：HEAD 只回头不回 body', async (t) => {
  const { router, root } = routerFixture(t)
  put(join(root, 'proj', 'index.html'), '<html>ok</html>')
  const res = fakeRes()
  await router(fakeReq({ method: 'HEAD', url: `${WORKS_BASE}/works/proj/index.html`, headers: { host: '127.0.0.1:1' } }), res)
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-length'], '15')
  assert.equal(res.text(), '')
})

test('作品路由：HTML 带 sandbox CSP，SVG 禁脚本（同源新标签页也拿不到宿主身份）', async (t) => {
  const { router, root } = routerFixture(t)
  put(join(root, 'proj', 'index.html'), '<html>ok</html>')
  put(join(root, 'proj', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')

  const html = fakeRes()
  const htmlDone = finished(html)
  await router(fakeReq({ url: `${WORKS_BASE}/works/proj/index.html`, headers: { host: '127.0.0.1:1' } }), html)
  await htmlDone
  assert.equal(html.status, 200)
  assert.equal(
    html.headers['content-security-policy'],
    "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms; frame-ancestors 'self'",
    'sandbox 无 allow-same-origin → 作品页是 opaque origin；frame-ancestors 挡住第三方站点嵌入',
  )

  const svg = fakeRes()
  const svgDone = finished(svg)
  await router(fakeReq({ url: `${WORKS_BASE}/works/proj/logo.svg`, headers: { host: '127.0.0.1:1' } }), svg)
  await svgDone
  assert.equal(svg.headers['content-security-policy'], "script-src 'none'; frame-ancestors 'self'", 'SVG 同样禁脚本、禁被第三方嵌入')
  assert.equal(html.headers['accept-ranges'], 'bytes')
})

test('作品路由：支持单段 Range，视频能拖动', async (t) => {
  const { router, root } = routerFixture(t)
  put(join(root, 'proj', 'clip.mp4'), '0123456789')
  const res = fakeRes()
  const done = finished(res)
  await router(fakeReq({
    url: `${WORKS_BASE}/works/proj/clip.mp4`,
    headers: { host: '127.0.0.1:1', range: 'bytes=2-5' },
  }), res)
  await done
  assert.equal(res.status, 206)
  assert.equal(res.headers['content-range'], 'bytes 2-5/10')
  assert.equal(res.headers['content-length'], '4')
  assert.equal(res.headers['accept-ranges'], 'bytes')
  assert.equal(res.text(), '2345')
})

test('作品路由：宿主 connection 的准入结果直接生效（401/403），没有围栏时照常放行', async (t) => {
  const { store, root } = routerFixture(t)
  put(join(root, 'proj', 'index.html'), '<html>ok</html>')
  const guarded = (rejection) => createWorksRouter({ store, requestRejection: () => rejection })

  const unauthorized = fakeRes()
  await guarded(401)(fakeReq({ url: `${WORKS_BASE}/api/works`, headers: { host: '127.0.0.1:1' } }), unauthorized)
  assert.equal(unauthorized.status, 401)
  assert.equal(unauthorized.json().error, 'unauthorized')

  const forbidden = fakeRes()
  await guarded(403)(fakeReq({ url: `${WORKS_BASE}/works/proj/index.html`, headers: { host: '127.0.0.1:1' } }), forbidden)
  assert.equal(forbidden.status, 403, '文件路由也要先过准入')
  assert.equal(forbidden.json().error, 'forbidden')

  // 删除是唯一会写用户目录的接口：准入拒绝时目录必须一动不动。
  const removeDenied = fakeRes()
  await guarded(401)(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/works/remove`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'proj' }),
  }), removeDenied)
  assert.equal(removeDenied.status, 401)
  assert.equal(existsSync(join(root, 'proj', 'index.html')), true, '准入拒绝时不能移动作品目录')

  const open = fakeRes()
  await guarded(undefined)(fakeReq({ url: `${WORKS_BASE}/api/works`, headers: { host: '127.0.0.1:1' } }), open)
  assert.equal(open.status, 200, '没有拒绝就照常服务')
})

test('作品路由：请求体超限回 413，而不是把连接掐断', async (t) => {
  const { router } = routerFixture(t)
  const res = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/root`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'x'.repeat(20 * 1024) }),
  }), res)
  assert.equal(res.status, 413)
  assert.equal(res.json().error, 'too-large')
})

test('parseRange：首段/后缀/越界/非法', () => {
  assert.deepEqual(parseRange('bytes=0-3', 10), { start: 0, end: 3 })
  assert.deepEqual(parseRange('bytes=5-', 10), { start: 5, end: 9 })
  assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 9 })
  assert.deepEqual(parseRange('bytes=-100', 10), { start: 0, end: 9 })
  assert.deepEqual(parseRange('bytes=0-999', 10), { start: 0, end: 9 })
  assert.equal(parseRange('bytes=0-1,5-6', 10), null, '多段不支持：回 200 全量，别只回一段')
  assert.equal(parseRange(undefined, 10), null)
  assert.equal(parseRange('items=0-1', 10), null)
  assert.equal(parseRange('bytes=abc', 10), null)
  assert.equal(parseRange('bytes=9-3', 10), null)
  assert.equal(parseRange('bytes=10-', 10), null)
  assert.equal(parseRange('bytes=0-3', 0), null)
})

test('客户端路由前缀与 Host 的 WORKS_BASE 一致', () => {
  const client = readFileSync(join(PLUGIN_DIR, 'client.js'), 'utf8')
  const match = /const PANEL_ID = '([^']+)'/u.exec(client)
  assert.ok(match !== null, 'client.js 应有 PANEL_ID')
  assert.equal(WORKS_BASE, `/${match[1]}`, '两处前缀必须一致，否则作品接口整条 404')
})

test('同源围栏：带 Origin 时必须与 Host 一致', () => {
  assert.equal(originAllowed({}), true)
  assert.equal(originAllowed({ host: '127.0.0.1:1', origin: 'http://127.0.0.1:1' }), true)
  assert.equal(originAllowed({ host: '127.0.0.1:1', origin: 'http://127.0.0.1:2' }), false)
  assert.equal(originAllowed({ host: '127.0.0.1:1', origin: 'null' }), false)
  assert.equal(originAllowed({ host: '127.0.0.1:1', origin: 'not a url' }), false)
})

// ---------------------------------------------------------------- 热点路由

/** 假热点服务：不发网络请求，把调用参数记下来，按需返回或抛错。 */
function fakeHotService(options = {}) {
  const calls = []
  const payload = {
    source: 'aihot',
    label: 'AIHOT',
    site: 'https://aihot.news',
    title: 'AIHOT 当前热点 Top 10',
    note: '多个独立信源正在同时讨论的事件',
    items: [{
      rank: 1,
      title: '一条热点',
      url: 'https://aihot.news/items/a',
      sources: ['A'],
      sourceCount: 1,
      moreSources: false,
      updated: '12-01 07:55',
      storyUrl: 'https://aihot.news/api/v1/agent/stories/x',
    }],
    fetchedAt: '2026-12-01T00:00:00.000Z',
    cached: false,
  }
  return {
    calls,
    async get(request) {
      calls.push(request)
      if (options.error !== undefined) throw Object.assign(new Error(options.error), { code: options.error })
      return options.payload ?? payload
    },
  }
}

test('热点路由：默认拉 aihot，refresh 透传 force，形状原样给客户端', async (t) => {
  const { store } = routerFixture(t)
  const hot = fakeHotService()
  const router = createWorksRouter({ store, hot })

  const first = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/hot`, headers: { host: '127.0.0.1:1' } }), first)
  assert.equal(first.status, 200)
  const body = first.json()
  assert.equal(body.source, 'aihot')
  assert.equal(body.label, 'AIHOT')
  assert.equal(body.items.length, 1)
  assert.equal(body.items[0].rank, 1)
  assert.deepEqual(hot.calls, [{ source: 'aihot', force: false }], '不带参数时默认按 aihot、走缓存')

  const second = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/hot?force=1`, headers: { host: '127.0.0.1:1' } }), second)
  assert.equal(second.status, 200)
  assert.equal(hot.calls[1].force, true, '「刷新」必须绕开缓存')

  // 来源 id 原样交给热点服务：路由不拼地址、也不做任何来源相关的分支。
  const third = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/hot?source=sspai&force=1`, headers: { host: '127.0.0.1:1' } }), third)
  assert.equal(third.status, 200)
  assert.deepEqual(hot.calls[2], { source: 'sspai', force: true }, '切换来源要透传到 Host 的热点服务')

  // 白名单跟着登记表走：登记过的每个 id 都放行（新增来源不会只在前端可见）。
  for (const source of HOT_SOURCES) {
    const ok = fakeRes()
    await router(
      fakeReq({ url: `${WORKS_BASE}/api/hot?source=${source.id}`, headers: { host: '127.0.0.1:1' } }),
      ok,
    )
    assert.equal(ok.status, 200, `登记过的来源 ${source.id} 必须放行`)
  }
})

test('热点路由：方法、来源与上游失败都回明确的错误码', async (t) => {
  const { store } = routerFixture(t)
  const hot = fakeHotService()
  const router = createWorksRouter({ store, hot })

  const posted = fakeRes()
  await router(fakeReq({ method: 'POST', url: `${WORKS_BASE}/api/hot`, headers: { host: '127.0.0.1:1' } }), posted)
  assert.equal(posted.status, 405)
  assert.equal(posted.json().error, 'method')

  const badSource = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/hot?source=weibo`, headers: { host: '127.0.0.1:1' } }), badSource)
  assert.equal(badSource.status, 400)
  assert.equal(badSource.json().error, 'bad-source')
  assert.equal(hot.calls.length, 0, '来源白名单在调用上游之前就拦下')

  const failing = createWorksRouter({ store, hot: fakeHotService({ error: 'timeout' }) })
  const upstream = fakeRes()
  await failing(fakeReq({ url: `${WORKS_BASE}/api/hot`, headers: { host: '127.0.0.1:1' } }), upstream)
  assert.equal(upstream.status, 502)
  assert.equal(upstream.json().error, 'timeout', '上游失败按 code 交给界面，不吞成 500')
})

test('热点路由：和作品路由同一套围栏（跨站与未登录一律拒绝）', async (t) => {
  const { store } = routerFixture(t)
  const hot = fakeHotService()
  const cross = createWorksRouter({ store, hot })
  const res = fakeRes()
  await cross(fakeReq({
    url: `${WORKS_BASE}/api/hot`,
    headers: { host: '127.0.0.1:1', origin: 'http://evil.example' },
  }), res)
  assert.equal(res.status, 403)
  assert.equal(hot.calls.length, 0)

  const gated = createWorksRouter({ store, hot, requestRejection: () => 401 })
  const unauthorized = fakeRes()
  await gated(fakeReq({ url: `${WORKS_BASE}/api/hot`, headers: { host: '127.0.0.1:1' } }), unauthorized)
  assert.equal(unauthorized.status, 401)
  assert.equal(hot.calls.length, 0)
})

// ---------------------------------------------------------------- 硬化：准入、兜底、解析

test('作品路由：围栏抛错或给出非法状态码时一律拒绝，绝不放行', async (t) => {
  const { store, root } = routerFixture(t)
  put(join(root, 'proj', 'index.html'), '<html></html>')

  // 围栏自己炸了：不能等价于「没有围栏」。
  const broken = createWorksRouter({ store, requestRejection: () => { throw new Error('boom') } })
  const denied = fakeRes()
  await broken(fakeReq({ url: `${WORKS_BASE}/api/works`, headers: { host: '127.0.0.1:1' } }), denied)
  assert.equal(denied.status, 403)
  assert.equal(denied.json().error, 'forbidden')

  // 返回值不是合法状态码（宿主服务换实现、返回 true/字符串时）：按 403，而不是让 writeHead 抛出去。
  for (const bogus of [true, 'no', 200, 999]) {
    const router = createWorksRouter({ store, requestRejection: () => bogus })
    const res = fakeRes()
    await router(fakeReq({ url: `${WORKS_BASE}/api/works`, headers: { host: '127.0.0.1:1' } }), res)
    assert.equal(res.status, 403, `非法状态码 ${String(bogus)} 要收敛成 403`)
  }
})

test('作品路由：内部异常回 500，不把 rejected promise 抛给宿主', async (t) => {
  const { home, dshHome } = routerFixture(t)
  const store = createWorksStore({ dshHome, home })
  // 让列表接口里的扫描抛错（模拟磁盘/权限故障），路由必须自己收住。
  const broken = {
    ...store,
    info: () => { throw new Error('disk gone') },
  }
  const router = createWorksRouter({ store: broken })
  const res = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/works`, headers: { host: '127.0.0.1:1' } }), res)
  assert.equal(res.status, 500)
  assert.equal(res.json().error, 'internal')
})

test('readJson：客户端半途断开时 reject（不让 Promise 永远挂着）', async () => {
  const handlers = {}
  const req = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    on(event, handler) {
      handlers[event] = [...(handlers[event] ?? []), handler]
      return req
    },
    destroy() {},
  }
  const pending = readJson(req)
  // 一个字节都不发就断开：真实 IncomingMessage 这时未必会发 'end'。
  for (const listener of handlers.aborted ?? []) listener()
  await assert.rejects(pending, (error) => error.status === 400 && error.message === 'aborted')
})

test('serveFile：content-length 按打开时的真实大小，不吃旧快照', async (t) => {
  const { router, root } = routerFixture(t)
  const file = join(root, 'proj', 'clip.mp4')
  put(file, '0123456789')
  const res = fakeRes()
  const done = finished(res)
  await router(fakeReq({ url: `${WORKS_BASE}/works/proj/clip.mp4`, headers: { host: '127.0.0.1:1' } }), res)
  await done
  assert.equal(res.headers['content-length'], '10')
  assert.equal(res.text(), '0123456789')
})

// ---------------------------------------------------------------- 音色试听路由

/** 假音色服务：能力与样本都受用例控制，不碰 python。 */
function fakeVoice(options = {}) {
  const calls = []
  const probes = []
  const cache = new Map()
  return {
    calls,
    probes,
    capability: async (provider) => {
      probes.push(provider)
      if (typeof options.capability === 'function') return options.capability(provider)
      return options.capability ?? { available: true }
    },
    // HEAD 只看缓存：与真实实现一致（不触发生成）。
    cachedSample: (id, provider) => cache.get(`${provider}:${id}`) ?? null,
    sample: async (id, provider = 'edge') => {
      calls.push(`${provider}:${id}`)
      if (typeof options.sample === 'function') return options.sample(id, provider)
      const value = { file: options.file, bytes: options.bytes ?? 0 }
      cache.set(`${provider}:${id}`, value)
      return value
    },
  }
}

test('音色试听：能力探测与样本下发（一次生成、按音频返回）', async (t) => {
  const { store, root } = routerFixture(t)
  const sampleFile = join(root, 'voice.mp3')
  put(sampleFile, Buffer.from([1, 2, 3, 4, 5, 6]))
  const voice = fakeVoice({ file: sampleFile, bytes: 6 })
  const router = createWorksRouter({ store, voice })

  const capability = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/voice/capability`, headers: { host: '127.0.0.1:1' } }), capability)
  assert.equal(capability.status, 200)
  assert.deepEqual(capability.json(), { provider: 'edge', available: true })

  const unavailable = createWorksRouter({ store, voice: fakeVoice({ capability: { available: false, reason: 'no-edge-tts' } }) })
  const res = fakeRes()
  await unavailable(fakeReq({ url: `${WORKS_BASE}/api/voice/capability`, headers: { host: '127.0.0.1:1' } }), res)
  assert.deepEqual(res.json(), { provider: 'edge', available: false, reason: 'no-edge-tts' }, '缺依赖要如实报原因')

  // HEAD 只回头部，而且**不许触发生成**（预检 / 代理的 HEAD 不该白跑一次 TTS 外呼）。
  const early = fakeRes()
  const beforeGenerate = voice.calls.length
  await router(fakeReq({ method: 'HEAD', url: `${WORKS_BASE}/api/voice/sample?voice=zh-CN-YunjianNeural`, headers: { host: '127.0.0.1:1' } }), early)
  assert.equal(early.status, 404, '还没生成过：HEAD 回 404 而不是去合成')
  assert.equal(voice.calls.length, beforeGenerate, 'HEAD 不能触发生成')

  const audio = fakeRes()
  const done = finished(audio)
  await router(fakeReq({
    url: `${WORKS_BASE}/api/voice/sample?voice=zh-CN-YunjianNeural`,
    headers: { host: '127.0.0.1:1' },
  }), audio)
  await done
  assert.equal(audio.status, 200)
  assert.equal(audio.headers['content-type'], 'audio/mpeg')
  assert.equal(audio.headers['content-length'], '6')
  assert.equal(audio.text(), '\u0001\u0002\u0003\u0004\u0005\u0006')
  assert.deepEqual(voice.calls, ['edge:zh-CN-YunjianNeural'], '只请求了被点的那一个音色（带引擎）')

  // 生成过之后再 HEAD：回头部，且同样不新增生成。
  const head = fakeRes()
  const afterGenerate = voice.calls.length
  await router(fakeReq({ method: 'HEAD', url: `${WORKS_BASE}/api/voice/sample?voice=zh-CN-YunjianNeural`, headers: { host: '127.0.0.1:1' } }), head)
  assert.equal(head.status, 200)
  assert.equal(head.headers['content-length'], '6')
  assert.equal(head.text(), '')
  assert.equal(voice.calls.length, afterGenerate, 'HEAD 命中缓存也不重复生成')
})

test('配音凭据：GET 只回尾号，POST 写 0600 文件并清探测缓存，响应里没有完整 Key', async (t) => {
  const { store } = routerFixture(t)
  const dir = mkdtempSync(join(tmpdir(), 'mcs-tts-cred-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'nested', 'tts.json')
  const voice = fakeVoice({})
  let resets = 0
  voice.reset = () => {
    resets += 1
  }
  const router = createWorksRouter({ store, voice, ttsConfigPath: configPath })
  const secret = 'sk-doubao-abcdef123456'

  const post = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/tts/credentials`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'doubao', apiKey: secret }),
  }), post)
  assert.equal(post.status, 200, JSON.stringify(post.json()))
  const posted = post.json()
  assert.equal(posted.providers.doubao.configured, true)
  assert.equal(posted.providers.doubao.hint, '····3456')
  assert.equal(posted.providers.minimax.configured, false)
  assert.ok(!JSON.stringify(posted).includes(secret), '响应里不能出现完整 Key')
  assert.equal(resets, 1, '保存后要清掉能力探测缓存')
  const onDisk = JSON.parse(readFileSync(configPath, 'utf8'))
  assert.equal(onDisk.providers.doubao.apiKey, secret)

  const get = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/tts/credentials`, headers: { host: '127.0.0.1:1' } }), get)
  assert.equal(get.status, 200)
  assert.equal(get.json().providers.doubao.hint, '····3456')
  assert.ok(!JSON.stringify(get.json()).includes(secret))

  // 空串 = 清除；非法引擎 / 非法 Key 回 400 且不写文件。
  const clear = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/tts/credentials`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'doubao', apiKey: '' }),
  }), clear)
  assert.equal(clear.status, 200)
  assert.equal(clear.json().providers.doubao.configured, false)

  for (const [payload, expected] of [
    [{ provider: 'edge', apiKey: 'abcdefgh' }, 'bad-provider'],
    [{ provider: 'doubao', apiKey: 'short' }, 'bad-key'],
    [{ provider: 'doubao', apiKey: 'bad key with spaces' }, 'bad-key'],
  ]) {
    const res = fakeRes()
    await router(fakeReq({
      method: 'POST',
      url: `${WORKS_BASE}/api/tts/credentials`,
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }), res)
    assert.equal(res.status, 400, `${expected} 应回 400`)
    assert.equal(res.json().error, expected)
  }
})

test('配音凭据：类型错误/坏文件/写不进去/错方法都给稳定状态码，且不改动已有 Key', async (t) => {
  const { store } = routerFixture(t)
  const dir = mkdtempSync(join(tmpdir(), 'mcs-tts-err-'))
  // 只读目录要先把权限改回来才删得掉：放在同一个 after 里，避免和删除的顺序打架。
  t.after(() => {
    try {
      chmodSync(join(dir, 'readonly'), 0o700)
    } catch {
      // 没建出来 / 已经恢复
    }
    rmSync(dir, { recursive: true, force: true })
  })
  const configPath = join(dir, 'nested', 'tts.json')
  const router = createWorksRouter({ store, voice: fakeVoice({}), ttsConfigPath: configPath })
  const post = async (payload, headers = { 'content-type': 'application/json' }) => {
    const res = fakeRes()
    await router(fakeReq({
      method: 'POST',
      url: `${WORKS_BASE}/api/tts/credentials`,
      headers: { host: '127.0.0.1:1', ...headers },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    }), res)
    return res
  }

  const ok = await post({ provider: 'doubao', apiKey: 'sk-doubao-abcdef123456' })
  assert.equal(ok.status, 200)

  // 类型错误不是「清除」：400，且钥匙还在。
  const typed = await post({ provider: 'doubao', apiKey: null })
  assert.equal(typed.status, 400)
  assert.equal(typed.json().error, 'bad-key')
  const still = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/tts/credentials`, headers: { host: '127.0.0.1:1' } }), still)
  assert.equal(still.json().providers.doubao.configured, true, '被拒绝的请求不能动已存的 Key')

  // 错方法 / 非 JSON。
  const put = fakeRes()
  await router(fakeReq({ method: 'PUT', url: `${WORKS_BASE}/api/tts/credentials`, headers: { host: '127.0.0.1:1' } }), put)
  assert.equal(put.status, 405)
  const form = await post('provider=doubao', { 'content-type': 'application/x-www-form-urlencoded' })
  assert.equal(form.status, 415)

  // 配置文件坏了：拒绝写（500 config-invalid），原文件保持原样。
  writeFileSync(configPath, '{"providers":', 'utf8')
  const broken = await post({ provider: 'minimax', apiKey: 'sk-minimax-zzzz9999' })
  assert.equal(broken.status, 500)
  assert.equal(broken.json().error, 'config-invalid')
  assert.equal(readFileSync(configPath, 'utf8'), '{"providers":')
  const brokenGet = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/tts/credentials`, headers: { host: '127.0.0.1:1' } }), brokenGet)
  assert.equal(brokenGet.json().error, 'config-invalid', '读状态也要如实报坏文件')

  // 文件可读但目录不可写：500 write-failed（不能报成 config-invalid）。
  const roDir = join(dir, 'readonly')
  mkdirSync(roDir, { recursive: true })
  const roConfig = join(roDir, 'tts.json')
  writeFileSync(roConfig, JSON.stringify({ providers: {} }), 'utf8')
  const roRouter = createWorksRouter({ store, voice: fakeVoice({}), ttsConfigPath: roConfig })
  if (process.platform !== 'win32') {
    chmodSync(roDir, 0o500)
    const res = fakeRes()
    await roRouter(fakeReq({
      method: 'POST',
      url: `${WORKS_BASE}/api/tts/credentials`,
      headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'doubao', apiKey: 'sk-doubao-abcdef123456' }),
    }), res)
    assert.equal(res.status, 500)
    assert.equal(res.json().error, 'write-failed')
  }
})

test('音色试听：?all=1 回三家能力表，sample/HEAD 都把 provider 透传给服务', async (t) => {
  const { store, root } = routerFixture(t)
  const sampleFile = join(root, 'voice.mp3')
  put(sampleFile, Buffer.from([1, 2, 3, 4]))
  const voice = fakeVoice({
    file: sampleFile,
    bytes: 4,
    capability: (provider) => (provider === 'doubao'
      ? { available: true }
      : { available: false, reason: 'no-credentials' }),
  })
  const router = createWorksRouter({ store, voice })

  const all = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/voice/capability?all=1`, headers: { host: '127.0.0.1:1' } }), all)
  assert.equal(all.status, 200)
  const body = all.json()
  assert.equal(body.provider, 'edge')
  assert.deepEqual(Object.keys(body.providers).sort(), ['doubao', 'edge', 'minimax'])
  assert.equal(body.providers.doubao.available, true)
  assert.equal(body.providers.edge.reason, 'no-credentials')

  // 单个 provider 也要回显，界面据此判断「问的是哪一个」。
  const single = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/voice/capability?provider=doubao`, headers: { host: '127.0.0.1:1' } }), single)
  assert.deepEqual(single.json(), { provider: 'doubao', available: true })

  // 某一家探测自己抛错：只把那一项标成 unknown，不能让整个 ?all=1 变 500。
  const flaky = createWorksRouter({
    store,
    voice: fakeVoice({
      capability: (provider) => {
        if (provider === 'minimax') throw Object.assign(new Error('boom'), { code: 'boom' })
        return { available: provider === 'doubao' }
      },
    }),
  })
  const flakyRes = fakeRes()
  await flaky(fakeReq({ url: `${WORKS_BASE}/api/voice/capability?all=1`, headers: { host: '127.0.0.1:1' } }), flakyRes)
  assert.equal(flakyRes.status, 200)
  assert.deepEqual(flakyRes.json().providers.minimax, { available: false, reason: 'unknown' })
  assert.equal(flakyRes.json().providers.doubao.available, true)

  // 样本请求把 provider 一起交给服务：同名 id 在不同引擎上是不同声音。
  const sample = fakeRes()
  const done = finished(sample)
  await router(fakeReq({
    url: `${WORKS_BASE}/api/voice/sample?voice=zh_female_vv_uranus_bigtts&provider=doubao`,
    headers: { host: '127.0.0.1:1' },
  }), sample)
  await done
  assert.equal(sample.status, 200)
  assert.deepEqual(voice.calls, ['doubao:zh_female_vv_uranus_bigtts'])

  const head = fakeRes()
  await router(fakeReq({
    method: 'HEAD',
    url: `${WORKS_BASE}/api/voice/sample?voice=zh_female_vv_uranus_bigtts&provider=doubao`,
    headers: { host: '127.0.0.1:1' },
  }), head)
  assert.equal(head.status, 200, 'HEAD 要按同一个 provider 命中缓存')
  assert.equal(head.headers['content-length'], '4')
})

test('音色试听：非法音色 400、缺依赖 503、上游失败 502，方法不对 405', async (t) => {
  const { store, root } = routerFixture(t)
  const sampleFile = join(root, 'voice.mp3')
  put(sampleFile, Buffer.from([1, 2, 3]))
  const bad = (code) => fakeVoice({ sample: () => { throw Object.assign(new Error(code), { code }) } })

  const cases = [
    ['bad-voice', 400, 'bad-voice'],
    ['no-python', 503, 'no-python'],
    ['no-edge-tts', 503, 'no-edge-tts'],
    ['tts-failed', 502, 'tts-failed'],
    ['no-credentials', 503, 'no-credentials'],
    ['unauthorized', 503, 'unauthorized'],
    ['bad-provider', 400, 'bad-provider'],
    ['timeout', 502, 'tts-failed'],
    ['cache-failed', 502, 'cache-failed'],
  ]
  for (const [code, status, expected] of cases) {
    const router = createWorksRouter({ store, voice: bad(code) })
    const res = fakeRes()
    await router(fakeReq({ url: `${WORKS_BASE}/api/voice/sample?voice=zh-CN-YunjianNeural`, headers: { host: '127.0.0.1:1' } }), res)
    assert.equal(res.status, status, `${code} 应回 ${status}`)
    assert.equal(res.json().error, expected)
  }

  const router = createWorksRouter({ store, voice: fakeVoice({ file: sampleFile, bytes: 3 }) })
  const wrongMethod = fakeRes()
  await router(fakeReq({ method: 'POST', url: `${WORKS_BASE}/api/voice/sample?voice=x`, headers: { host: '127.0.0.1:1' } }), wrongMethod)
  assert.equal(wrongMethod.status, 405)
  const wrongCapability = fakeRes()
  await router(fakeReq({ method: 'POST', url: `${WORKS_BASE}/api/voice/capability`, headers: { host: '127.0.0.1:1' } }), wrongCapability)
  assert.equal(wrongCapability.status, 405)
})

test('音色试听：和作品路由同一套围栏（跨站与未登录都拒绝，且不会去生成音频）', async (t) => {
  const { store, root } = routerFixture(t)
  const sampleFile = join(root, 'voice.mp3')
  put(sampleFile, Buffer.from([1]))
  const voice = fakeVoice({ file: sampleFile, bytes: 1 })
  const router = createWorksRouter({ store, voice })

  const crossSite = fakeRes()
  await router(fakeReq({
    url: `${WORKS_BASE}/api/voice/sample?voice=zh-CN-YunjianNeural`,
    headers: { host: '127.0.0.1:1', origin: 'http://evil.example' },
  }), crossSite)
  assert.equal(crossSite.status, 403)
  assert.deepEqual(voice.calls, [], '被围栏拦下时不能触发生成')

  const gated = createWorksRouter({ store, voice, requestRejection: () => 401 })
  const unauthorized = fakeRes()
  await gated(fakeReq({ url: `${WORKS_BASE}/api/voice/capability`, headers: { host: '127.0.0.1:1' } }), unauthorized)
  assert.equal(unauthorized.status, 401)
})

// ---------------------------------------------------------------- 文字语气库路由

/** 一套隔离的语气库路由：内置那份仍读包里的真实文件（随包分发的那 6 条），个人库写临时 DSH_HOME。 */
function toneRouterFixture(t, options = {}) {
  const home = tempDir(t, 'mcs-home-')
  const dshHome = tempDir(t, 'mcs-dsh-')
  const store = createWorksStore({ dshHome, home })
  const tones = createToneStore({ dshHome })
  return {
    dshHome,
    tones,
    router: createWorksRouter({ store, tones, toneExtractor: options.toneExtractor ?? null }),
  }
}

/** 假的模型抽取器：不联网、不调模型，只验证路由那一层的契约。 */
const fakeExtractor = (run) => ({
  // canFetch 与 available 分开报：文字路径不需要抓取能力（见 tone-llm.js 的 capability）。
  capability: () => ({ available: true, provider: 'deepseek-official', model: 'deepseek-v4-flash', canFetch: true }),
  run,
})

const postJson = (url, payload) => fakeReq({
  method: 'POST',
  url,
  headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
  body: JSON.stringify(payload),
})

test('语气路由：GET 一次回内置与个人两份清单', async (t) => {
  const { router, dshHome } = toneRouterFixture(t)
  const res = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/tones`, headers: { host: '127.0.0.1:1' } }), res)
  assert.equal(res.status, 200)
  assert.equal(res.headers['cache-control'], 'no-store')
  const body = res.json()
  // 内置那份就是包里随附的文件：至少 6 条，且都标了 builtIn。
  assert.ok(body.builtin.length >= 6, `内置条目数 ${body.builtin.length}`)
  assert.ok(body.builtin.every((tone) => tone.builtIn === true))
  assert.ok(body.builtin.some((tone) => tone.id === 'restrained'), '带的 id 要与随包文件一致')
  assert.deepEqual(body.personal, [])
  // 只读不该落盘：打开工作台不该顺手建一个空的语气库文件。
  assert.equal(existsSync(join(dshHome, 'multichannel-story', 'tones.json')), false)
})

test('语气路由：保存新建一条，落盘后 GET 能读到', async (t) => {
  const { router, dshHome } = toneRouterFixture(t)
  const body = '语'.repeat(120)
  const saved = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'save', name: '我的语气', hint: '自用', body }), saved)
  assert.equal(saved.status, 200)
  const savedBody = saved.json()
  assert.equal(savedBody.error, undefined)
  assert.match(savedBody.tone.id, /^p-[a-z0-9]{8}$/u)
  assert.equal(savedBody.personal.length, 1, '成功时直接回最新清单')
  assert.equal(existsSync(join(dshHome, 'multichannel-story', 'tones.json')), true)

  const listed = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/tones`, headers: { host: '127.0.0.1:1' } }), listed)
  assert.deepEqual(listed.json().personal.map((tone) => tone.name), ['我的语气'])
  assert.equal(listed.json().builtin.length, savedBody.builtin.length, '内置那份不受写影响')
})

test('语气路由：POST save/remove 也回 extract，保存或删除不会把模型能力清掉', async (t) => {
  const { router } = toneRouterFixture(t, { toneExtractor: fakeExtractor(async () => ({ name: 'x' })) })
  const saved = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'save', name: '我的语气', hint: '自用', body: '语'.repeat(120) }), saved)
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.json().extract, { available: true, provider: 'deepseek-official', model: 'deepseek-v4-flash', canFetch: true })

  const removed = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'remove', id: saved.json().tone.id }), removed)
  assert.equal(removed.status, 200)
  assert.deepEqual(removed.json().extract, { available: true, provider: 'deepseek-official', model: 'deepseek-v4-flash', canFetch: true })
})

test('语气路由：客户端断开时把 abort 信号传给抽取器，不让模型调用继续空跑', async (t) => {
  let seenSignal
  const { router } = toneRouterFixture(t, {
    toneExtractor: fakeExtractor(({ signal }) => {
      seenSignal = signal
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })), { once: true })
      })
    }),
  })
  const res = fakeRes()
  const pending = router(postJson(`${WORKS_BASE}/api/tones`, { action: 'extract', url: 'https://example.com/a' }), res)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(seenSignal?.aborted, false, '请求进行中信号还未中止')

  // 模拟浏览器超时/取消导致响应连接提前关闭（尚未 writableEnded）。
  res.emit('close')
  await pending
  assert.equal(seenSignal.aborted, true, '客户端断开后必须 abort 抓取与模型调用')
  assert.equal(res.status, 502)
  assert.equal(res.json().error, 'aborted')
})

test('语气路由：校验失败回 400 且带上能对到界面文案的错误码', async (t) => {
  const { router } = toneRouterFixture(t)
  const cases = [
    [{ action: 'save', name: '', body: '语'.repeat(120) }, 'bad-name'],
    [{ action: 'save', name: 'x'.repeat(41), body: '语'.repeat(120) }, 'name-too-long'],
    [{ action: 'save', name: 'x', hint: 'y'.repeat(121), body: '语'.repeat(120) }, 'hint-too-long'],
    [{ action: 'save', name: 'x', body: '' }, 'bad-body'],
    [{ action: 'save', name: 'x', body: '太短' }, 'body-too-short'],
    [{ action: 'save', name: 'x', body: '语'.repeat(2001) }, 'body-too-long'],
  ]
  for (const [payload, code] of cases) {
    const res = fakeRes()
    await router(postJson(`${WORKS_BASE}/api/tones`, payload), res)
    assert.equal(res.status, 400, code)
    assert.equal(res.json().error, code)
  }
})

test('语气路由：读完之后文件被别处改过，回 409 且不落盘', async (t) => {
  const home = tempDir(t, 'mcs-home-')
  const dshHome = tempDir(t, 'mcs-dsh-')
  const store = createWorksStore({ dshHome, home })
  // 先放一条基线，确保文件已经存在（否则 compare 的是「文件从无到有」，不是并发改动）
  createToneStore({ dshHome }).save({ name: '基线', body: '语'.repeat(120) })
  let fired = 0
  const tones = createToneStore({
    dshHome,
    beforeWrite: (file) => {
      if (fired > 0) return
      fired += 1
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      parsed.tones.push({ id: 'p-deadbeef', name: '别处写的', hint: '', body: '语'.repeat(120), updatedAt: 'x' })
      writeFileSync(file, JSON.stringify(parsed), 'utf8')
    },
  })
  const router = createWorksRouter({ store, tones })

  const res = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'save', name: '新的一条', body: '语'.repeat(120) }), res)
  // 409 而不是 400/500：请求本身没写错，服务端也没坏，是文件在这一次读写之间变了
  assert.equal(res.status, 409)
  assert.equal(res.json().error, 'conflict')
  assert.equal(fired, 1, '写之前确实比过指纹')

  const listed = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/tones`, headers: { host: '127.0.0.1:1' } }), listed)
  const ids = listed.json().personal.map((tone) => tone.id)
  assert.ok(ids.includes('p-deadbeef'), '别处写的那条还在，没有被整份写回压掉')
  assert.equal(listed.json().personal.some((tone) => tone.name === '新的一条'), false, '冲突的这次没有落盘')
})

test('语气路由：GET 带上「能不能用模型抽取」，没有抽取器时说不具备', async (t) => {
  const { router } = toneRouterFixture(t, { toneExtractor: fakeExtractor(async () => ({ name: 'x' })) })
  const listed = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/tones`, headers: { host: '127.0.0.1:1' } }), listed)
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.json().extract, { available: true, provider: 'deepseek-official', model: 'deepseek-v4-flash', canFetch: true })

  const plain = toneRouterFixture(t)
  const listed2 = fakeRes()
  await plain.router(fakeReq({ url: `${WORKS_BASE}/api/tones`, headers: { host: '127.0.0.1:1' } }), listed2)
  assert.deepEqual(listed2.json().extract, { available: false, canFetch: false })
})

test('语气路由：链接抽取成功回 7 个字段；参数不合法回 400', async (t) => {
  const { router } = toneRouterFixture(t, {
    toneExtractor: fakeExtractor(async ({ url }) => ({
      name: 'AI 语气',
      hint: '从链接学来的',
      sections: { voice: '- a', sentence: '- b', words: '- c', structure: '- d', never: '- e' },
      model: `deepseek-official/${url.includes('example') ? 'yes' : 'no'}`,
    })),
  })
  const ok = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'extract', url: 'https://example.com/a' }), ok)
  assert.equal(ok.status, 200)
  assert.equal(ok.json().ok, true)
  assert.equal(ok.json().name, 'AI 语气')
  assert.equal(ok.json().model, 'deepseek-official/yes')
  assert.equal(ok.json().sections.never, '- e')

  for (const payload of [{ action: 'extract' }, { action: 'extract', url: 'ftp://x/y' }]) {
    const bad = fakeRes()
    await router(postJson(`${WORKS_BASE}/api/tones`, payload), bad)
    assert.equal(bad.status, 400, JSON.stringify(payload))
  }
})

test('语气路由：抽取失败按码回 503 / 502，不透出内部错误', async (t) => {
  const cases = [
    ['llm-unavailable', 503],
    ['model-unavailable', 503],
    ['fetch-unavailable', 503],
    ['fetch-failed', 502],
    ['model-failed', 502],
    ['timeout', 502],
    ['bad-output', 422],
  ]
  for (const [code, status] of cases) {
    const { router } = toneRouterFixture(t, {
      toneExtractor: fakeExtractor(async () => {
        throw Object.assign(new Error(code), { code })
      }),
    })
    const res = fakeRes()
    await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'extract', url: 'https://example.com/a' }), res)
    assert.equal(res.status, status, code)
    assert.equal(res.json().error, code)
  }
  // 没有抽取器（宿主没 llm）：503，而不是假装成功或 500。
  const { router } = toneRouterFixture(t)
  const res = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'extract', url: 'https://example.com/a' }), res)
  assert.equal(res.status, 503)
  assert.equal(res.json().error, 'llm-unavailable')
})

test('语气路由：删内置条目 / 删不存在的 / 不认的动作分别回 400、404、400', async (t) => {
  const { router } = toneRouterFixture(t)
  const builtin = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'remove', id: 'restrained' }), builtin)
  assert.equal(builtin.status, 400, '内置 id 不是个人命名空间，不能删')
  assert.equal(builtin.json().error, 'bad-id')

  const missing = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'remove', id: 'p-00000000' }), missing)
  assert.equal(missing.status, 404)
  assert.equal(missing.json().error, 'not-found')

  const unknown = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'rename', id: 'p-00000000' }), unknown)
  assert.equal(unknown.status, 400)
  assert.equal(unknown.json().error, 'bad-action')

  const noAction = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, {}), noAction)
  assert.equal(noAction.status, 400)
})

test('语气路由：删除自己那条，返回的清单里已经没有它', async (t) => {
  const { router } = toneRouterFixture(t)
  const saved = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'save', name: 'A', body: '语'.repeat(120) }), saved)
  const id = saved.json().tone.id

  const removed = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'remove', id }), removed)
  assert.equal(removed.status, 200)
  assert.equal(removed.json().removed, id)
  assert.deepEqual(removed.json().personal, [])
})

test('语气路由：方法不对回 405，跨站请求照旧被同源围栏挡住', async (t) => {
  const { router } = toneRouterFixture(t)
  const put = fakeRes()
  await router(fakeReq({ method: 'PUT', url: `${WORKS_BASE}/api/tones`, headers: { host: '127.0.0.1:1' } }), put)
  assert.equal(put.status, 405)

  const crossSite = fakeRes()
  await router(fakeReq({
    url: `${WORKS_BASE}/api/tones`,
    headers: { host: '127.0.0.1:1', origin: 'https://evil.example' },
  }), crossSite)
  assert.equal(crossSite.status, 403, '语气库是用户写的内容，读也不该跨站给')
})

test('语气路由：坏 JSON 回 400，内置文件读不到时 GET 仍回 200 空清单', async (t) => {
  const home = tempDir(t, 'mcs-home-')
  const dshHome = tempDir(t, 'mcs-dsh-')
  const store = createWorksStore({ dshHome, home })
  // 指向一个没有 tones.builtin.json 的目录：模拟包里那份缺失/损坏。
  const tones = createToneStore({ dshHome, builtinDir: tempDir(t, 'mcs-empty-') })
  const router = createWorksRouter({ store, tones })

  const broken = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/tones`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: '{ not json',
  }), broken)
  assert.equal(broken.status, 400)

  const listed = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/tones`, headers: { host: '127.0.0.1:1' } }), listed)
  assert.equal(listed.status, 200, '内置读不到是「少一组选项」，不是 500')
  // 清单为空，但「能不能用模型抽取」照样回答（没有抽取器就是不具备）。
  assert.deepEqual(listed.json(), { builtin: [], personal: [], extract: { available: false, canFetch: false } })
})

test('语气路由：文件读不出来时拒绝写入（400 + 错误码），绝不覆盖', async (t) => {
  const { router, dshHome } = toneRouterFixture(t)
  // 手造一个坏掉的气语库文件：此时任何写操作都必须被拒绝，文件保持原样。
  const file = join(dshHome, 'multichannel-story', 'tones.json')
  put(file, '{ 坏掉了')
  const before = readFileSync(file, 'utf8')

  const saved = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'save', name: 'x', body: '语'.repeat(120) }), saved)
  assert.equal(saved.status, 400, '读不出来的文件不该按 500 报')
  assert.equal(saved.json().error, 'file-unreadable')

  const removed = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'remove', id: 'p-00000000' }), removed)
  assert.equal(removed.status, 400)
  assert.equal(removed.json().error, 'file-unreadable')

  assert.equal(readFileSync(file, 'utf8'), before, '文件不能被动过')

  // GET 仍然 200，但带上错误码，界面据此说明原因并禁用写入入口。
  const listed = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/tones`, headers: { host: '127.0.0.1:1' } }), listed)
  assert.equal(listed.status, 200)
  assert.equal(listed.json().error, 'file-unreadable')
  assert.deepEqual(listed.json().personal, [])
  assert.ok(listed.json().builtin.length >= 6, '内置那份不受影响')
})

test('语气路由：带 id 保存是更新，不会多出第二条', async (t) => {
  const { router } = toneRouterFixture(t)
  const created = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'save', name: '旧名', body: '语'.repeat(120) }), created)
  const id = created.json().tone.id

  const updated = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'save', id, name: '新名', body: '语'.repeat(150) }), updated)
  assert.equal(updated.status, 200)
  assert.equal(updated.json().tone.id, id, 'id 不变')
  assert.equal(updated.json().personal.length, 1, '更新不是新增')
  assert.equal(updated.json().personal[0].name, '新名')
  assert.equal(updated.json().personal[0].body.length, 150)
})

test('语气路由：个人条目到上限时新建回 400，改已有那条仍放行', async (t) => {
  const { router } = toneRouterFixture(t)
  const body = '语'.repeat(120)
  let first
  for (let index = 0; index < 40; index += 1) {
    const res = fakeRes()
    await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'save', name: `第 ${index} 条`, body }), res)
    assert.equal(res.status, 200, `第 ${index} 条该存进去`)
    first ??= res.json().tone.id
  }
  const overflow = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'save', name: '多出来的一条', body }), overflow)
  assert.equal(overflow.status, 400)
  assert.equal(overflow.json().error, 'too-many')

  const stillEditable = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'save', id: first, name: '改个名', body }), stillEditable)
  assert.equal(stillEditable.status, 200, '上限只挡新建')
})

test('语气路由：analyze 只回统计数字，不落盘；空样本 / 超长回 400', async (t) => {
  const { router, dshHome } = toneRouterFixture(t)
  // 「说白了」要出现两次才算口头禅（出现一次多半是偶然，统计有意过滤掉）。
  const text = '我写了一段话。我其实挺喜欢。说白了就是这样。说白了就是图个方便。'
  const res = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'analyze', text }), res)
  assert.equal(res.status, 200)
  const stats = res.json().stats
  assert.ok(Number.isFinite(stats.sentence.avg))
  assert.ok(stats.catchphrases.some((item) => item.word === '说白了'))
  // 分析不产生任何文件、也不改个人库。
  assert.equal(existsSync(join(dshHome, 'multichannel-story')), false, '分析不该落盘')

  const empty = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'analyze', text: '   ' }), empty)
  assert.equal(empty.status, 400)
  assert.equal(empty.json().error, 'empty')

  const tooLong = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'analyze', text: '字'.repeat(256 * 1024 + 1) }), tooLong)
  assert.equal(tooLong.status, 400)
  assert.equal(tooLong.json().error, 'too-long')

  // 缺 text 字段按空样本处理，不是 500。
  const missing = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'analyze' }), missing)
  assert.equal(missing.status, 400)
  assert.equal(missing.json().error, 'empty')
})

test('语气路由：analyze 能收下一整篇长样本（默认 16 KiB 请求上限不该卡住它）', async (t) => {
  const { router } = toneRouterFixture(t)
  // 约 36 KB 的样本：远大于 readJson 的默认 16 KiB。
  const text = Array.from({ length: 2000 }, () => '这是一句话，用来把样本撑到几十 KB。').join('')
  assert.ok(text.length > 16 * 1024, '样本要真的超过默认上限')
  const res = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/tones`, { action: 'analyze', text }), res)
  assert.equal(res.status, 200, '放宽上限只对语气路由生效，这里必须能过')
  assert.ok(res.json().stats.sample.sentences > 500)
})

// ---------------------------------------------------------------- 环境就绪度 / 搜索 / 快照路由

test('就绪度路由：按白名单档位查询、force 透传，失败与坏档位都有稳定码', async (t) => {
  const home = tempDir(t, 'mcs-home-')
  const dshHome = tempDir(t, 'mcs-dsh-')
  const store = createWorksStore({ dshHome, home })
  const asked = []
  const readiness = {
    check: async (options) => {
      asked.push(options)
      if (options.preset === 'video') throw Object.assign(new Error('timeout'), { code: 'timeout' })
      return { preset: options.preset, ready: options.preset !== 'page', missing: options.preset === 'page' ? 1 : 0, ok: 2, items: [], checkedAt: '2026-12-18T07:30:00.000Z', cached: false }
    },
  }
  const router = createWorksRouter({ store, readiness })
  const ok = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/readiness?preset=deck&force=1`, headers: { host: '127.0.0.1:1' } }), ok)
  assert.equal(ok.status, 200)
  assert.equal(ok.json().ready, true)
  assert.deepEqual(asked[0], { preset: 'deck', force: true })

  const bad = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/readiness?preset=unknown`, headers: { host: '127.0.0.1:1' } }), bad)
  assert.equal(bad.status, 400)
  assert.equal(bad.json().error, 'bad-preset')
  assert.equal(asked.length, 1, '坏档位不该触发自检')

  const failed = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/readiness?preset=video`, headers: { host: '127.0.0.1:1' } }), failed)
  assert.equal(failed.status, 502)
  assert.equal(failed.json().error, 'timeout')

  const method = fakeRes()
  await router(fakeReq({ method: 'POST', url: `${WORKS_BASE}/api/readiness?preset=deck`, headers: { host: '127.0.0.1:1' } }), method)
  assert.equal(method.status, 405)

  const cross = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/readiness?preset=deck`, headers: { host: '127.0.0.1:1', origin: 'https://evil.example' } }), cross)
  assert.equal(cross.status, 403)
})

test('作品路由：搜索与 offset 分页透传，返回 query / allTotal；空结果仍是合法列表', async (t) => {
  const { router, root } = routerFixture(t)
  for (const [name, title] of [['a', 'AI 日报'], ['b', '其他文章'], ['c', 'AI 周报']]) {
    put(join(root, name, 'article.md'), `# ${title}\n`)
    put(join(root, name, 'index.html'), '<html></html>')
  }
  const res = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/works?q=${encodeURIComponent('ai')}&offset=1`, headers: { host: '127.0.0.1:1' } }), res)
  assert.equal(res.status, 200)
  const body = res.json()
  assert.equal(body.query, 'ai')
  assert.equal(body.total, 2)
  assert.equal(body.allTotal, 3)
  assert.equal(body.items.length, 1)
  assert.equal(body.truncated, false)

  const none = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/works?q=nothing-here`, headers: { host: '127.0.0.1:1' } }), none)
  assert.equal(none.status, 200)
  assert.deepEqual(none.json().items, [])
  assert.equal(none.json().total, 0)
  assert.equal(none.json().allTotal, 3)

  const limited = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/works?limit=1`, headers: { host: '127.0.0.1:1' } }), limited)
  assert.equal(limited.status, 200)
  assert.equal(limited.json().items.length, 1, 'limit 允许客户端一次取回已加载的多页')
  assert.equal(limited.json().total, 3)
  assert.equal(limited.json().allTotal, 3)
  assert.equal(limited.json().truncated, true)
})

test('作品路由：快照 → 改文件 → 恢复，回包直接带最新列表与 history', async (t) => {
  const { router, root } = routerFixture(t)
  const folder = join(root, '一条')
  put(join(folder, 'article.md'), '# 一条\n')
  put(join(folder, 'index.html'), '<html>v1</html>')

  const post = (path, payload) => fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}${path}`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })

  const snap = fakeRes()
  await router(post('/api/works/snapshot', { id: '一条', query: '一' }), snap)
  assert.equal(snap.status, 200)
  const snapshotId = snap.json().snapshot.id
  assert.match(snapshotId, /^\d{8}-\d{6}/u)
  assert.equal(snap.json().items[0].history.length, 1)
  assert.equal(snap.json().query, '一', '搜索词随变更回包保留')

  put(join(folder, 'index.html'), '<html>v2</html>')
  const back = fakeRes()
  await router(post('/api/works/restore', { id: '一条', snapshotId }), back)
  assert.equal(back.status, 200)
  assert.equal(back.json().restored, snapshotId)
  assert.equal(readFileSync(join(folder, 'index.html'), 'utf8'), '<html>v1</html>')
  assert.equal(back.json().items[0].history.length, 2, '恢复前又存了一份，所以有两份 history')
  assert.equal(back.json().work.id, '一条', '恢复回包单独带作品描述，供掉出窗口时浮层续用')
  assert.equal(back.json().work.history.length, 2)
  const safe = readFileSync(join(folder, 'article.md'), 'utf8')
  assert.equal(safe, '# 一条\n')

  // 坏快照名 / 缺字段：400，不是 500
  const bad = fakeRes()
  await router(post('/api/works/restore', { id: '一条', snapshotId: '../x' }), bad)
  assert.equal(bad.status, 400)
  assert.equal(bad.json().error, 'bad-snapshot')
  const missing = fakeRes()
  await router(post('/api/works/snapshot', { id: '没有' }), missing)
  assert.equal(missing.status, 404)
  assert.equal(missing.json().error, 'not-found')

  // 残缺 / 空快照目录：400 bad-snapshot，作品内容不动
  mkdirSync(join(folder, '.history', '20261218-010203'), { recursive: true })
  const corrupt = fakeRes()
  await router(post('/api/works/restore', { id: '一条', snapshotId: '20261218-010203' }), corrupt)
  assert.equal(corrupt.status, 400)
  assert.equal(corrupt.json().error, 'bad-snapshot')
  assert.equal(readFileSync(join(folder, 'index.html'), 'utf8'), '<html>v1</html>')
})

test('作品路由：恢复后作品不再匹配当前搜索词时，回包 work 仍带恢复后的描述', async (t) => {
  const { router, root } = routerFixture(t)
  const folder = join(root, '一条')
  put(join(folder, 'article.md'), '# 旧标题\n')
  put(join(folder, 'index.html'), '<html>v1</html>')
  const post = (path, payload) => fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}${path}`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const snap = fakeRes()
  await router(post('/api/works/snapshot', { id: '一条' }), snap)
  assert.equal(snap.status, 200)
  const snapshotId = snap.json().snapshot.id
  put(join(folder, 'article.md'), '# AI 新标题\n')
  put(join(folder, 'index.html'), '<html>v2</html>')
  const restored = fakeRes()
  await router(post('/api/works/restore', { id: '一条', snapshotId, query: 'AI' }), restored)
  assert.equal(restored.status, 200)
  assert.equal(restored.json().restored, snapshotId)
  assert.equal(readFileSync(join(folder, 'article.md'), 'utf8'), '# 旧标题\n')
  assert.equal(restored.json().query, 'AI')
  assert.deepEqual(restored.json().items, [], '恢复后的标题不再匹配搜索词，列表里没有它')
  assert.equal(restored.json().total, 0)
  assert.equal(restored.json().work.title, '旧标题', 'work 字段仍是恢复后的描述')
  assert.equal(restored.json().work.history.length, 2)
})

test('作品路由：删除与快照保留当前搜索词，bad JSON / 错方法有稳定码', async (t) => {
  const { router, root } = routerFixture(t)
  put(join(root, 'ai-一', 'article.md'), '# AI 一\n')
  put(join(root, 'ai-一', 'index.html'), '<html></html>')
  put(join(root, '无关', 'article.md'), '# 其他\n')
  put(join(root, '无关', 'index.html'), '<html></html>')
  const res = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/works/snapshot`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'ai-一', query: 'ai' }),
  }), res)
  assert.equal(res.status, 200)
  assert.equal(res.json().query, 'ai')
  assert.deepEqual(res.json().items.map((work) => work.id), ['ai-一'])

  const badJson = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/works/snapshot`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: '{bad',
  }), badJson)
  assert.equal(badJson.status, 400)

  const wrong = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/works/snapshot`, headers: { host: '127.0.0.1:1' } }), wrong)
  assert.equal(wrong.status, 405)
})

test('作品缩略图路由：列表标出已有缓存，POST 按需生成，GET 只发缓存里的 JPEG', async (t) => {
  const home = tempDir(t, 'mcs-home-')
  const dshHome = tempDir(t, 'mcs-dsh-')
  const store = createWorksStore({ dshHome, home })
  const root = store.info().root
  put(join(root, 'a', 'index.html'), '<html>a</html>')
  put(join(root, 'b', 'index.html'), '<html>b</html>')
  const cacheFile = join(tempDir(t, 'mcs-thumb-file-'), 'a.jpg')
  writeFileSync(cacheFile, Buffer.from('fake-jpeg-bytes'))
  const ensured = []
  const thumbs = {
    has: (id) => id === 'a',
    fileOf: (id) => (id === 'a' ? cacheFile : null),
    ensure: async (id) => {
      ensured.push(id)
      return id === 'b' ? { ok: false, reason: 'renderer-unavailable' } : { ok: true, cached: true }
    },
  }
  const router = createWorksRouter({ store, thumbs })
  const list = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/works`, headers: { host: '127.0.0.1:1' } }), list)
  assert.equal(list.json().items.find((work) => work.id === 'a').thumbnail, true)
  assert.equal(list.json().items.find((work) => work.id === 'b').thumbnail, false)

  const ensure = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/works/thumbnail`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'b' }),
  }), ensure)
  assert.equal(ensure.status, 200)
  assert.deepEqual(ensure.json(), { ok: false, reason: 'renderer-unavailable' })
  assert.deepEqual(ensured, ['b'])

  const empty = fakeRes()
  await router(fakeReq({
    method: 'POST',
    url: `${WORKS_BASE}/api/works/thumbnail`,
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: '{}',
  }), empty)
  assert.equal(empty.status, 400)

  const image = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/works/thumbnail?id=a`, headers: { host: '127.0.0.1:1' } }), image)
  await finished(image)
  assert.equal(image.status, 200)
  assert.equal(image.headers['content-type'], 'image/jpeg')
  assert.equal(image.text(), 'fake-jpeg-bytes')

  const missing = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/works/thumbnail?id=nope`, headers: { host: '127.0.0.1:1' } }), missing)
  assert.equal(missing.status, 404)

  const wrong = fakeRes()
  await router(fakeReq({ method: 'DELETE', url: `${WORKS_BASE}/api/works/thumbnail`, headers: { host: '127.0.0.1:1' } }), wrong)
  assert.equal(wrong.status, 405)
})
