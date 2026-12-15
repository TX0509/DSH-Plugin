// 交付前静态检查：显示元数据、图标、详情文档、资源副本清单，以及仓库约定里的硬性项。
//
// 用法：node scripts/check-package.cjs <package dir>（默认当前目录）
// 退出码 1 表示有 FAIL，可直接接进 `npm test` / CI。
const fs = require('node:fs')
const path = require('node:path')
const { hashFile } = require('./asset-hash.cjs')
const assetIgnore = require('./asset-ignore.cjs')

const { splitThemes } = require(path.join(__dirname, 'theme-block.cjs'))
const { auditPlatform, rootRuntimeModules } = require(path.join(__dirname, 'platform-audit.cjs'))
const { scanJavaScript } = require(path.join(__dirname, 'js-source-scan.cjs'))

const pkg = path.resolve(process.argv[2] ?? '.')
let problems = 0
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail === '' ? '' : ` — ${detail}`}`)
  if (!ok) problems += 1
}

const read = (relative) => fs.readFileSync(path.join(pkg, relative), 'utf8')

// ---------------------------------------------------------------- 清单
const manifest = JSON.parse(read('package.json'))
check('package name', manifest.name === 'dsh-multichannel-story', manifest.name)
check('bundle patch declared', manifest.dsh?.bundle?.patch === './cordis.patch.yml')
check('patch file exists', fs.existsSync(path.join(pkg, 'cordis.patch.yml')))
check('client half declared', manifest.dsh?.client?.platform === 'web')
check('client half export', manifest.exports?.['./client'] === './client.js')
check('client file exists', fs.existsSync(path.join(pkg, 'client.js')))
check('engines.node', typeof manifest.engines?.node === 'string', manifest.engines?.node)
check('engines.dsh', typeof manifest.engines?.dsh === 'string', manifest.engines?.dsh)
check('exports icon', manifest.exports?.['./icon'] === './icon.svg')
check('exports locale glob', manifest.exports?.['./locale/*.json'] === './locale/*.json')
for (const file of ['index.js', 'client.js', 'works.js', 'cordis.patch.yml', 'icon.svg', 'assets', 'docs', 'scripts', 'test', 'README.md', 'INSTALL.md', 'LICENSE']) {
  check(`files[] lists ${file}`, (manifest.files ?? []).includes(file))
}
// 插件管理器靠 icon 与 locale 显示图标/标题：这两条漏掉时界面会退回默认图标与包名，
// 而旧的清单自检只查固定文件名，删掉它们仍然全绿（假绿）。locale 在 files[] 里是
// `locale/*.json` 这种 glob，精确相等永远为假，必须按前缀判断。
check(
  'files[] lists locale/*.json',
  (manifest.files ?? []).some((entry) => typeof entry === 'string' && entry.startsWith('locale/')),
  'files[] 里需要有以 locale/ 开头的条目',
)
// files[] 漏掉运行时模块或数据文件时，打包产物会少文件、插件加载直接 ERR_MODULE_NOT_FOUND
// 或运行到一半才报 ENOENT。下面用词法扫描器从代码 token 中提取依赖：
// 注释、普通字符串、无插值模板与正则里的 import/require 文本不算调用；
// 静态 import/export ... from、副作用 import、动态 import() 与 require() 都扫，
// 动态调用的参数支持无插值模板、字符串字面量与简单 + 拼接；无法静态求值的动态调用直接失败。
const rootRuntime = rootRuntimeModules(pkg)
const normalizeEntry = (entry) => String(entry).replace(/^\.\//u, '').replace(/\/+$/u, '')
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
const globRegExp = (pattern) => {
  const segments = normalizeEntry(pattern).split('/').filter((segment) => segment !== '')
  let regex = '^'
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    if (segment === '**') {
      // `**` 是完整路径段：后面还有段时可匹配零个或多个目录，末尾时匹配其余路径。
      regex += index === segments.length - 1 ? '.*' : '(?:[^/]+/)*'
      continue
    }
    for (const ch of segment) {
      if (ch === '*') regex += '[^/]*'
      else if (ch === '?') regex += '[^/]'
      else regex += escapeRegExp(ch)
    }
    if (index < segments.length - 1) regex += '/'
  }
  return new RegExp(`${regex}$`, 'u')
}
const coveredByFiles = (relative) => (manifest.files ?? []).some((entry) => {
  if (typeof entry !== 'string' || entry === '') return false
  const normalized = normalizeEntry(entry)
  if (normalized === relative) return true
  // npm 的目录条目会递归包含目录下的所有文件；只在磁盘上确实是包内目录时才算。
  const abs = path.join(pkg, normalized)
  if (relative.startsWith(`${normalized}/`) && fs.existsSync(abs) && fs.statSync(abs).isDirectory()) return true
  // glob 按路径段匹配：`*` 不跨 `/`，`**` 跨目录，`?` 匹配单个非 `/` 字符。
  return /[*?]/u.test(normalized) && globRegExp(normalized).test(relative)
})
const unpackedRootRuntime = rootRuntime.filter((name) => !coveredByFiles(name))
check('files[] covers root runtime modules', unpackedRootRuntime.length === 0, unpackedRootRuntime.join(', '))

const runtimeSources = []
const sourceScanErrors = []
for (const file of rootRuntime) {
  try {
    runtimeSources.push({ file, ...scanJavaScript(read(file)) })
  } catch (error) {
    sourceScanErrors.push(`${file}: ${error.message}`)
  }
}
check('runtime sources lexically scan', sourceScanErrors.length === 0, sourceScanErrors.join('; '))
const runtimeImports = new Set()
const unresolvedImports = []
const unresolvedDynamic = []
for (const { file, references, unresolvedDynamic: dynamicProblems } of runtimeSources) {
  for (const problem of dynamicProblems) {
    // 运行时源码里不允许出现无法静态求值的 import(expr) / require(expr)：fail-closed。
    unresolvedDynamic.push(`${file} -> ${problem.callee}(${problem.expression})`)
  }
  for (const { specifier } of references) {
    if (!/^\.{1,2}\//u.test(specifier)) continue
    const clean = specifier.replace(/[?#].*$/u, '')
    const abs = path.resolve(pkg, clean)
    const relative = path.relative(pkg, abs).split(path.sep).join('/')
    const inside = relative !== '' && !relative.startsWith('../') && relative !== '..' && !path.isAbsolute(relative)
    if (!inside || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      unresolvedImports.push(`${file} -> ${specifier}`)
      continue
    }
    runtimeImports.add(relative)
  }
}
check('runtime relative imports resolve inside package', unresolvedImports.length === 0, unresolvedImports.join(', '))
check('runtime dynamic imports are statically analyzable', unresolvedDynamic.length === 0, unresolvedDynamic.join('; '))
const unpackedImports = [...runtimeImports].sort().filter((relative) => !coveredByFiles(relative))
check('files[] covers runtime module imports', unpackedImports.length === 0, unpackedImports.join(', '))

// Host 运行时会读的数据文件与技能脚本：缺文件或漏进 files[] 都要在交付前失败。
const RUNTIME_DATA_FILES = [
  'tones.builtin.json',
  'assets/multichannel-story/SKILL.md',
  'assets/multichannel-story/scripts/list-recipes.mjs',
  'assets/multichannel-story/scripts/mcs.mjs',
  'assets/multichannel-story/scripts/page-post.mjs',
  'assets/multichannel-story/scripts/scaffold-video.py',
  'assets/multichannel-story/scripts/tts.py',
  'assets/multichannel-story/scripts/video-fonts.mjs',
]
const missingRuntimeData = RUNTIME_DATA_FILES.filter((relative) => !fs.existsSync(path.join(pkg, relative)))
check('runtime data files exist', missingRuntimeData.length === 0, missingRuntimeData.join(', '))
const unpackedRuntimeData = RUNTIME_DATA_FILES
  .filter((relative) => fs.existsSync(path.join(pkg, relative)) && !coveredByFiles(relative))
check('files[] covers runtime data files', unpackedRuntimeData.length === 0, unpackedRuntimeData.join(', '))
// files[] 里列了但磁盘上不存在的条目，会让 npm pack / 安装后少文件。
const missingEntries = (manifest.files ?? [])
  .filter((entry) => !/[*?]/u.test(entry))
  .filter((entry) => !fs.existsSync(path.join(pkg, entry)))
check('files[] entries exist', missingEntries.length === 0, missingEntries.join(', '))

// ---------------------------------------------------------------- cordis.patch.yml
// patch 是 bundle 唯一的挂载声明：insert 多一条就会挂两次（loader 里 id 冲突或重复注册），
// name 写错则 loader 找不到模块，id 非法则挂载直接失败。这里用正则读它（不引 YAML 依赖），
// 注释与单/双引号都要容错——patch 文件通常带着大段中文说明，注释里也可能出现示例。
const LOADER_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

/** YAML 标量的最小还原：去引号、去行尾注释；引号没闭合时返回 undefined（按解析失败处理）。 */
function yamlScalar(raw) {
  const text = raw.trim()
  const quote = text[0]
  if (quote === "'" || quote === '"') {
    let out = ''
    for (let index = 1; index < text.length; index += 1) {
      if (text[index] !== quote) {
        out += text[index]
        continue
      }
      // 单引号里的 '' 表示一个引号（YAML 的转义写法）。
      if (quote === "'" && text[index + 1] === "'") {
        out += "'"
        index += 1
        continue
      }
      return out
    }
    return undefined
  }
  return text.replace(/\s+#.*$/u, '').trim()
}

/** 解析 patch：insert 出现次数、条目数，以及唯一条目的 id / name。 */
function parseCordisPatch(text) {
  // 整行注释先丢掉：注释里出现的 `- insert:` 只是说明文字，不算挂载。
  const lines = text.split(/\r?\n/u).filter((line) => !/^\s*#/u.test(line))
  const insertLines = []
  lines.forEach((line, index) => {
    if (/^\s*-\s*insert:[ \t]*(?:#.*)?$/u.test(line)) insertLines.push(index)
  })
  const parsed = {
    total: insertLines.length,
    topLevel: insertLines.filter((index) => !/^\s/u.test(lines[index])).length,
    entries: 0,
    id: undefined,
    name: undefined,
  }
  const first = insertLines[0]
  if (first === undefined) return parsed
  const baseIndent = /^\s*/u.exec(lines[first])[0].length
  const block = []
  for (let index = first + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    // 缩进回到 insert 所在层级，说明这个 insert 块结束了。
    if (/^\s*/u.exec(line)[0].length <= baseIndent) break
    block.push(line)
  }
  const itemStarts = block.filter((line) => /^\s*-\s+/u.test(line))
  parsed.entries = itemStarts.length
  if (itemStarts.length !== 1) return parsed
  // 唯一条目的字段跨若干行；第一行的 `- ` 前缀去掉后按 `key: value` 逐项读。
  const itemLines = [itemStarts[0].replace(/^\s*-\s+/u, '')]
  for (let index = block.indexOf(itemStarts[0]) + 1; index < block.length; index += 1) {
    if (/^\s*-\s+/u.test(block[index])) break
    itemLines.push(block[index])
  }
  const scalar = (key) => {
    const found = new RegExp(`^\\s*${key}:\\s*(\\S.*?)\\s*$`, 'mu').exec(itemLines.join('\n'))
    return found === null ? undefined : yamlScalar(found[1])
  }
  parsed.id = scalar('id')
  parsed.name = scalar('name')
  return parsed
}

const patch = parseCordisPatch(read('cordis.patch.yml'))
check('patch declares exactly one top-level insert', patch.topLevel === 1, `顶层 - insert: 有 ${patch.topLevel} 处（应为 1）`)
check('patch does not mount the plugin twice', patch.total <= 1,
  patch.total > 1 ? `文件里出现 ${patch.total} 次 - insert:（重复挂载）` : '')
check('patch insert lists a single entry', patch.entries === 1, `insert 下 ${patch.entries} 个条目（应为 1）`)
check('patch insert name matches package.json name', patch.name === manifest.name,
  `patch: ${patch.name ?? '（缺失或无法解析）'}，package.json: ${manifest.name}`)
check('patch insert id is a valid loader id', typeof patch.id === 'string' && LOADER_ID.test(patch.id),
  patch.id === undefined ? 'id 缺失或无法解析' : `id: ${patch.id}（只允许小写字母、数字与单个连字符分段）`)

// 源文件里不许有裸控制字节：一个 NUL 就会让 git 把整份文件当二进制，diff / blame / 代码审查
// 全部失效（踩过：注释里的 `\u0000` 本意是转义文本，结果写成了真字节）。
const hasRawControl = (text) => [...text].some((char) => {
  const code = char.codePointAt(0)
  return code < 9 || (code > 13 && code < 32) || code === 127
})
const controlFiles = rootRuntime
  .filter((file) => fs.existsSync(path.join(pkg, file)))
  .filter((file) => hasRawControl(read(file)))
check('runtime sources have no raw control bytes', controlFiles.length === 0, controlFiles.join(', '))

// ---------------------------------------------------------------- 客户端半区约定
if (fs.existsSync(path.join(pkg, 'client.js'))) {
  const client = read('client.js')
  check('client registers with __ModuleLoader__', client.includes('window.__ModuleLoader__.load('))
  check('client registers sidebar entry', client.includes("'sidebar.panellist'"))
  check('client registers main panel', client.includes("'main'"))
  check('client registers bundle config card', client.includes("'plugins.bundle.config'"))
  check('client uses theme tokens', client.includes('--dsw-alias-'))
  check('client uses host radii and elevation', client.includes('--dsw-radius-') && client.includes('--dsw-elevation-'))
  check('client switches are accessible', client.includes('role: \'switch\'') && client.includes("'aria-checked'"))
  check('client respects reduced motion', client.includes('prefers-reduced-motion'))
  // 窄面板形态是算出来的（量面板宽度写 mcs-compact 类），不是靠视口媒体查询：
  // 右侧栏一开，视口可能很宽而面板已经很窄。断点常量、compact 样式与两次测量都要在，
  // 只断言「字符串出现过」太松：少了任一条，这个场景会静默失效。
  check(
    'client adapts to narrow width',
    client.includes('const COMPACT_WIDTH') &&
      client.includes('mcs-compact .mcs-rail') &&
      client.includes('ResizeObserver') &&
      client.includes("window.addEventListener('resize'"),
  )

  // 断点数字在客户端常量与文档里必须一致（DESIGN.md §4.3 的要求）。
  // 只挑「断点表述」里的数字，避免误伤示例值（例如「720px 面板时内容只剩 464px」）。
  const breakpoint = /const COMPACT_WIDTH = (\d+)/u.exec(client)?.[1]
  check('client declares the compact breakpoint', breakpoint !== undefined)
  if (breakpoint !== undefined) {
    const BREAKPOINT_PHRASE = /(?:≥|当前取 |拉到 |拉窄到 |小于约 |宽度小于约 )(\d{2,4})px/gu
    const docs = ['README.md', 'INSTALL.md', path.join('..', 'DESIGN.md')]
    const silent = []
    const wrong = []
    for (const file of docs) {
      const full = path.join(pkg, file)
      // 仓库根的 DESIGN.md 在独立发布包里不存在，跳过而不是判失败。
      if (!fs.existsSync(full)) continue
      const values = [...fs.readFileSync(full, 'utf8').matchAll(BREAKPOINT_PHRASE)].map((match) => match[1])
      if (values.length === 0) silent.push(file)
      for (const value of values) {
        if (value !== breakpoint) wrong.push(`${file}:${value}`)
      }
    }
    check('docs state the compact breakpoint', silent.length === 0, silent.join(', '))
    check('docs agree on the compact breakpoint', wrong.length === 0, wrong.join(', '))
  }
  // 例外是两块配色数据：STYLES 色卡（内容主题的纸色/强调色）与自定义配色的基准色预设，
  // 都只用来画预览色块，不参与界面样式。
  // 切片逻辑与 test/client.test.mjs 共用 scripts/theme-block.cjs（按标记，不靠行号/变量名）。
  const split = splitThemes(client)
  const clientColorLiterals = split.outside.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []
  check('client has no literal colors (palette swatches excepted)', clientColorLiterals.length === 0, clientColorLiterals.join(', '))
  check('client palette block is marked (mcs:themes:begin/end)', split.ok)
  check('client palette block carries swatches', (split.palette.match(/#[0-9a-fA-F]{6}/g) ?? []).length >= 2)
  check('client brand-preset block is marked (mcs:brand:begin/end)', split.brandOk)
  // 这里只要求“块里有色值”，和上面 palette 那条同一口径；预设够不够用（至少 6 档）
  // 由能读到 BRAND_PRESETS 的 test/client.test.mjs 断言，免得两处各写一个魔法数字。
  check('client brand-preset block carries base colours', (split.brand.match(/#[0-9a-fA-F]{6}/g) ?? []).length >= 2)
  check('client avoids packaging its own React', !/require\(['"]react-dom/.test(client))
  check('client avoids internal client packages', !client.includes('@deepseek-ai/dsh-client-'))

  // 产物缩略图是内联 SVG：必须真的被渲染、且不走外部位图（否则又要多一份资源路由与缓存约定）。
  // 包名从 manifest 取，改名后这条不会静默失效。
  const assetRoute = new RegExp(`plugins/${manifest.name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}/assets`, 'u')
  check('client renders preset thumbnails', client.includes('PRESET_ART[preset.id]') && client.includes('mcs-preset-thumb'))
  check('client has no bitmap thumbnail assets', !assetRoute.test(client))
}

// ---------------------------------------------------------------- README 截图
// 1) 引用的本地图片必须存在且落在包内；2) 扩展名必须与文件魔数一致——
// 把 PNG 存成 .jpg 会让部分渲染器/优化器读不出来。
const README_IMAGES = (() => {
  const file = path.join(pkg, 'README.md')
  if (!fs.existsSync(file)) return []
  return [...fs.readFileSync(file, 'utf8').matchAll(/!\[[^\]]*\]\(<?([^)>\s]+)>?\)/gu)]
    .map((match) => match[1])
    // 外链（https:、data:）不检查本地文件；其余按包内相对路径处理。
    .filter((target) => !/^[a-z][a-z0-9+.-]*:/iu.test(target))
    .map((target) => target.replace(/^\.\//u, ''))
})()

/** 解析到包内的绝对路径；`docs/../../x` 这类越界写法返回 null。 */
const imageInside = (relative) => {
  const abs = path.resolve(pkg, relative)
  // 必须严格在包目录之内，而且是文件：`docs`（目录）或 `docs/..` 都不算图片。
  if (!abs.startsWith(pkg + path.sep)) return null
  try {
    return fs.statSync(abs).isFile() ? abs : null
  } catch {
    return null
  }
}

const MAGIC = {
  '.png': [Buffer.from([0x89, 0x50, 0x4e, 0x47])],
  '.jpg': [Buffer.from([0xff, 0xd8, 0xff])],
  '.jpeg': [Buffer.from([0xff, 0xd8, 0xff])],
  '.svg': [Buffer.from('<svg'), Buffer.from('<?xml')],
  '.gif': [Buffer.from('GIF8')],
  '.webp': [Buffer.from('RIFF')],
}
const magicOf = (file) => {
  const head = fs.readFileSync(file).subarray(0, 8)
  return Object.entries(MAGIC).find(([, signatures]) => signatures.some((sig) => head.subarray(0, sig.length).equals(sig)))?.[0]
}
check('README images exist', README_IMAGES.every((relative) => imageInside(relative) !== null), README_IMAGES.join(', '))
check('README images match their extension', README_IMAGES.every((relative) => {
  const abs = imageInside(relative)
  if (abs === null) return false
  const expected = path.extname(relative).toLowerCase()
  const actual = magicOf(abs)
  return actual !== undefined && (actual === expected || (expected === '.jpeg' && actual === '.jpg'))
}), README_IMAGES.map((relative) => {
  const abs = imageInside(relative)
  if (abs === null) return `${relative} 缺失或越出包目录`
  return `${relative} 实际是 ${magicOf(abs) ?? '未知格式'}`
}).join(', '))

// ---------------------------------------------------------------- 跨平台（macOS / Windows）
// 「支持两个平台」不能只写在 README 里：这里把会让 Windows 直接坏掉的几件事变成可执行检查。
// 实现放在 scripts/platform-audit.cjs，test/platform.test.mjs 复用同一份，避免两处漂移。
for (const item of auditPlatform(pkg)) check(item.label, item.ok, item.detail ?? '')

// ---------------------------------------------------------------- 仓库约定：不提交个人绝对路径
const TEXT_FILES = ['README.md', 'INSTALL.md', 'package.json', 'cordis.patch.yml', 'index.js', 'locale/en.json', 'locale/zh.json', 'docs/DETAIL.md', 'docs/DETAIL.zh.md']
const PERSONAL_PATH = /(?:^|[^\w])[A-Za-z]:[\\/]|\/Users\/[^/\s]+|\/home\/[^/\s]+/u
const offenders = TEXT_FILES.filter((file) => fs.existsSync(path.join(pkg, file)) && PERSONAL_PATH.test(read(file)))
check('no personal absolute paths in docs/code', offenders.length === 0, offenders.join(', '))

// ---------------------------------------------------------------- locale / 详情文档
for (const locale of ['en', 'zh']) {
  const meta = JSON.parse(read(path.join('locale', `${locale}.json`))).meta
  check(`${locale} title`, typeof meta.title === 'string' && meta.title.length > 0, meta.title)
  check(`${locale} description`, typeof meta.description === 'string' && meta.description.length > 20, `${meta.description.length} chars`)
  check(`${locale} detail path`, typeof meta.detail === 'string' && meta.detail.endsWith('.md'), meta.detail)
  const detailFile = path.join(pkg, meta.detail)
  check(`${locale} detail file exists`, fs.existsSync(detailFile))
  if (fs.existsSync(detailFile)) {
    const lines = fs.readFileSync(detailFile, 'utf8').trim().split('\n')
    check(`${locale} detail is one image line`, lines.length === 1 && /^!\[[^\]]+\]\([^)]+\.svg\)$/.test(lines[0].trim()), lines[0])
    const image = /\(([^)]+)\)$/.exec(lines[0].trim())?.[1]
    check(`${locale} detail image exists`, image !== undefined && fs.existsSync(path.join(path.dirname(detailFile), image)), image)
  }
}

// ---------------------------------------------------------------- 图标 / 插图
const icon = read('icon.svg')
const iconBytes = Buffer.byteLength(icon)
check('icon is svg', icon.trimStart().startsWith('<svg'))
check('icon under 256 KiB', iconBytes < 256 * 1024, `${iconBytes} bytes`)
check('icon has no <text>', !/<text[\s>]/.test(icon))
check('icon has no script', !/<script/.test(icon))
check('icon has no <image>', !/<image[\s>]/.test(icon))
check('icon 36x36 viewBox', /viewBox="0 0 36 36"/.test(icon))

const preview = read(path.join('docs', 'preview.svg'))
check('preview 640x300', /width="640" height="300"/.test(preview) && /viewBox="0 0 640 300"/.test(preview))
check('preview has no <text>', !/<text[\s>]/.test(preview))
check('preview has no <script>', !/<script/.test(preview))
check('preview has no <style>', !/<style[\s>]/.test(preview))
check('preview under 5 MiB', Buffer.byteLength(preview) < 5 * 1024 * 1024, `${Buffer.byteLength(preview)} bytes`)

// ---------------------------------------------------------------- 技能副本与清单一致
const assetDir = path.join(pkg, 'assets', 'multichannel-story')
let skill = ''
try {
  skill = fs.readFileSync(path.join(assetDir, 'SKILL.md'), 'utf8').replace(/^\uFEFF/u, '')
} catch (error) {
  check('bundled SKILL.md exists', false, error.code ?? String(error))
}
const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(skill)?.[1] ?? ''
check('bundled SKILL.md has frontmatter name', /^name:\s*multichannel-story\s*$/m.test(frontmatter))
check('bundled SKILL.md has description', /^description:/m.test(frontmatter))
check('bundled SKILL.md has no BOM', !fs.existsSync(path.join(assetDir, 'SKILL.md'))
  || !fs.readFileSync(path.join(assetDir, 'SKILL.md')).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])))

// 副本里的文本文件同样不能带个人绝对路径（示例路径请写成 <插件目录> / %LOCALAPPDATA% 这类形式）。
const assetOffenders = []
const walkAssets = (dir) => {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkAssets(full)
      continue
    }
    if (entry.name === 'MANIFEST.json' || !/\.(md|mjs|sh|py|json)$/u.test(entry.name)) continue
    if (PERSONAL_PATH.test(fs.readFileSync(full, 'utf8'))) assetOffenders.push(path.relative(pkg, full))
  }
}
walkAssets(assetDir)
check('no personal absolute paths in bundled skill', assetOffenders.length === 0, assetOffenders.join(', '))

const manifestPath = path.join(assetDir, 'MANIFEST.json')
check('assets MANIFEST.json exists', fs.existsSync(manifestPath))
if (fs.existsSync(manifestPath)) {
  const recorded = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).files ?? {}
  const recordedNames = Object.keys(recorded)
  const actual = {}
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      const relative = path.relative(assetDir, full).split(path.sep).join('/')
      // 本地产物（字节码 / .DS_Store）与写清单侧共用同一判定：不进清单，也不该算进差异。
      if (relative === 'MANIFEST.json' || assetIgnore.isLocalArtifact(relative)) continue
      actual[relative] = hashFile(full)
    }
  }
  walk(assetDir)
  const actualNames = Object.keys(actual).sort()
  const missing = [...recordedNames].sort().filter((name) => actual[name] === undefined)
  const extra = actualNames.filter((name) => recorded[name] === undefined)
  const changed = [...recordedNames].sort().filter((name) => actual[name] !== undefined && actual[name] !== recorded[name])
  check('assets match MANIFEST (no hand edits)', missing.length + extra.length + changed.length === 0,
    [...missing.map((name) => `missing ${name}`), ...extra.map((name) => `unlisted ${name}`), ...changed.map((name) => `changed ${name}`)].join('; '))
  // 清单必须按键排序写入，重跑同步才会产生逐字节相同的文件。
  check('assets MANIFEST is deterministic (sorted keys)',
    JSON.stringify(recordedNames) === JSON.stringify([...recordedNames].sort()))
  check('assets include mcs.mjs', actual['scripts/mcs.mjs'] !== undefined)
  check('assets exclude install.sh', actual['scripts/install.sh'] === undefined)
}

console.log(problems === 0 ? '\nall checks passed' : `\n${problems} problem(s)`)
process.exitCode = problems === 0 ? 0 : 1
