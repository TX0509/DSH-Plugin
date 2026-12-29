/**
 * dsh-multichannel-story — Host half.
 *
 * Four jobs, all scoped to this plugin's lifetime:
 *
 * 1. Registers the bundled `multichannel-story` skill as a skill provider, so every
 *    Session in the profile — DSH Desktop and the Web GUI alike — sees the skill in
 *    its catalog without a manual copy under `~/.agents/skills/`. Typing
 *    `/multichannel-story` in the composer (or asking for 网页 + 小红书 + 公众号 +
 *    抖音) loads it through the shipped skill machinery.
 * 2. Serves the workbench's 作品 page when the composition carries a web server:
 *    the works listing, the configurable 存放位置, read-only files of the works
 *    inside it, search / pagination, "delete" (which moves a work folder into
 *    `<root>/.trash/` instead of destroying it), and history snapshots saved
 *    before "keep editing" / restoring one (see works.js). It also exposes the
 *    pre-run environment readiness check and optional on-disk thumbnails of
 *    web works. Without a web server the panel degrades to a hint and the skill
 *    keeps working.
 * 3. Feeds the workbench's 热点 page from a fixed allowlist of sources
 *    (`HOT_SOURCES` in hot.js: AIHOT's "now trending" plus the 少数派 RSS feed):
 *    one anonymous, read-only GET per source, parsed into structured items and
 *    cached in-process per source for a few minutes.
 *    The outbound URLs are fixed; the page never takes a user-supplied address,
 *    fails softly with a retryable error, and never writes anything.
 *    Only titles and links are taken — no article body, no images.
 * 4. Registers the bundled stock-image tools (stock-images.js) on the host's
 *    optional `tools` service: search free licensed libraries,
 *    download a chosen image into the Session workspace with its credit, and
 *    report provider/key status. Migrated from the standalone `dsh-stock-images`
 *    plugin; tools already offered under the same name are left alone.
 *
 * Deliberately narrow elsewhere:
 * - the only model-facing tools are the three bundled stock-image tools
 *   (`stock_image_search` / `stock_image_download` / `stock_image_sources`),
 *   migrated from the standalone `dsh-stock-images` plugin. They are registered
 *   only when the host's optional `tools` service is present, names already
 *   offered by another plugin are left alone, and a profile that still has the
 *   standalone bundle keeps working;
 * - no prompt section and no session/turn event listener, so the Agent's
 *   system prompt and turn handling are untouched; the only host event listened
 *   to is `tools/change`, used to retry registering the bundled stock-image
 *   tools after a standalone `dsh-stock-images` plugin is removed;
 * - the only HTTP surface is `/multichannel-story/…`: works that live inside the
 *   user's configured 存放位置, the fixed hot source allowlist, readiness probes,
 *   and optional thumbnail generation. Writes stay inside that storage root's
 *   `.trash/` or a work's `.history/` for snapshots/restores, plus the plugin's
 *   own `thumbs/` cache. Every request first passes the host's own
 *   `connection.requestRejection()` fence (Host/Origin trust plus browser
 *   authentication), then the plugin's same-origin check;
 * - the provider is registered with the bundled rank (600), below the user
 *   roots (project 100/200, user 400/500), so an existing hand-installed copy in
 *   `~/.agents/skills/multichannel-story` still wins instead of being shadowed.
 *
 * Resources are served straight from this package. A profile-installed bundle is
 * a plain directory (linked checkout or node_modules copy), so external
 * processes started by the Agent can read and execute them; only a package
 * shipped inside ASAR/SEA would need a materialized copy.
 *
 * @module dsh-multichannel-story
 */

import { closeSync, createReadStream, existsSync, fstatSync, openSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_HOT_SOURCE, HOT_SOURCES, createHotService } from './hot.js'
import { readPool, setPoolEnabled } from './pool.js'
import { createPoolSkillProvider } from './pool-provider.js'
import { EMPTY_INVENTORY, createSkillInventory } from './skills.js'
import {
  DEFAULT_PROVIDER,
  PROVIDERS,
  createVoiceService,
  defaultTtsConfigPath,
  saveTtsCredential,
  ttsCredentialStatus,
} from './voice.js'
import { MAX_WORKS_LIMIT, createWorkSnapshot, createWorksStore, describeWork, resolveWorkFile, restoreWorkSnapshot, scanWorks, trashWork } from './works.js'
import { READINESS_PRESETS, createReadinessService } from './readiness.js'
import { createThumbService } from './thumbs.js'
import { createToneStore } from './tones.js'
import { SAMPLE_MAX_CHARS, analyzeToneSample } from './tones-analyze.js'
import { createToneExtractor } from './tone-llm.js'
import { registerStockImageTools } from './stock-images.js'

/** Plugin identity for cordis rows / diagnostics. */
export const name = 'dsh-multichannel-story'

/** The skill registry is the only required service; the web server is optional. */
export const inject = ['skills']

/** Skill name and provider label (both are the skill's kebab-case id). */
export const SKILL_NAME = 'multichannel-story'

/**
 * Bundled precedence: the shipped `BUNDLED_SKILL_RANK`. Project and user roots
 * (100/200/400/500) outrank it, so this plugin never shadows a hand-installed
 * copy of the same skill.
 */
export const BUNDLED_RANK = 600

/**
 * 随包 guizang 技能的优先级：低于用户根（500）与自持技能池（550），高于
 * 旧 `dsh-guizang-design` 插件的 600。这样旧插件共存时，脚本（默认用随包
 * 运行时）与技能正文不会各自指向不同版本。
 */
export const GUIZANG_BUNDLED_RANK = 575

/** Directory holding the shipped SKILL.md, references/ and scripts/. */
export const ASSET_DIR = fileURLToPath(new URL('./assets/multichannel-story/', import.meta.url))

/** 随包内置的「歸藏设计」技能目录（page / social-card / ppt / humanizer-zh）。 */
export const VENDORED_GUIZANG_SKILLS_DIR = fileURLToPath(new URL('./vendor/guizang-design/skills/', import.meta.url))

/** 内置 guizang 技能的 provider 名。 */
export const GUIZANG_PROVIDER_NAME = 'guizang-runtime'

/** 内置 guizang 技能名：顺序固定，也用于校验 SKILL.md 的 frontmatter。 */
export const VENDORED_GUIZANG_SKILL_NAMES = [
  'guizang-page-skill',
  'guizang-social-card-skill',
  'guizang-ppt-skill',
  'humanizer-zh',
]

/** 插件包根目录（带结尾分隔符），用于替换技能正文里的 `<PLUGIN_ROOT>`。 */
const PLUGIN_ROOT = fileURLToPath(new URL('./', import.meta.url))

/**
 * 定位 guizang 技能目录：`GZ_ROOT` 优先，其次随包 `vendor/guizang-design/skills`。
 * `MCS_NO_VENDOR=1` 可跳过随包副本（与脚本层的定位规则一致）。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|undefined}
 */
export function resolveGuizangSkillsDir(env = process.env) {
  const explicit = env.GZ_ROOT
  if (typeof explicit === 'string' && explicit !== '' && existsSync(explicit)) return resolve(explicit, 'skills')
  if (env.MCS_NO_VENDOR !== '1' && existsSync(VENDORED_GUIZANG_SKILLS_DIR)) return VENDORED_GUIZANG_SKILLS_DIR
  return undefined
}

/** Prefix the browser addresses document-relatively (`multichannel-story/api/works`). */
export const WORKS_BASE = `/${SKILL_NAME}`

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

/** Split YAML frontmatter from a SKILL.md body without a YAML dependency. */
function splitFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  if (match === null) return { frontmatter: '', content: raw }
  return { frontmatter: match[1] ?? '', content: raw.slice(match[0].length) }
}

/**
 * Read one scalar frontmatter field. Supports a plain one-line value and a
 * `>`/`|` block scalar (the two shapes a SKILL.md description is written in);
 * quotes are removed.
 */
function frontmatterField(frontmatter, field) {
  const lines = frontmatter.split(/\r?\n/u)
  const start = lines.findIndex((line) => line.startsWith(`${field}:`))
  if (start === -1) return undefined
  const inline = lines[start].slice(field.length + 1).trim()
  if (inline !== '' && inline !== '>' && inline !== '|' && inline !== '>-' && inline !== '|-') {
    return inline.replace(/^["']|["']$/gu, '')
  }
  const block = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') {
      block.push('')
      continue
    }
    if (!/^\s+/u.test(line)) break
    block.push(line.trim())
  }
  const joined = block.join(' ').replaceAll(/\s+/gu, ' ').trim()
  return joined === '' ? undefined : joined
}

/**
 * Load and validate the shipped skill. Missing assets fail activation loudly:
 * a plugin row that silently provides no skill is worse than a visible error.
 * @param {string} directory - directory containing SKILL.md.
 * @returns {{candidate: object, definition: object}} provider-ready values.
 */
export function loadBundledSkill(directory) {
  const skillPath = join(directory, 'SKILL.md')
  let raw
  try {
    if (!statSync(skillPath).isFile()) throw new Error(`${skillPath} is not a regular file`)
    raw = readFileSync(skillPath, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
      throw new Error(`dsh-multichannel-story: missing ${skillPath}; reinstall the bundle (the shipped copy is incomplete)`)
    }
    // Anything else (permissions, a directory in place of the file) keeps its
    // own reason: reporting it as "missing" would send users to the wrong fix.
    throw error
  }
  // Some Windows editors prepend a BOM; the frontmatter fence must be the very
  // first characters, so strip it before parsing instead of failing later.
  raw = raw.replace(/^\uFEFF/u, '')
  const { frontmatter, content } = splitFrontmatter(raw)
  const declaredName = frontmatterField(frontmatter, 'name')
  if (declaredName !== undefined && declaredName !== SKILL_NAME) {
    // The vendored copy is addressed by SKILL_NAME in the bundle name, the
    // locales and the documented `/multichannel-story` gesture. Renaming it here
    // would silently break all three, so refuse loudly instead.
    throw new Error(`dsh-multichannel-story: SKILL.md declares name "${declaredName}" but the bundle ships "${SKILL_NAME}"; revert the rename or update SKILL_NAME, locales and README together`)
  }
  if (!SKILL_NAME_PATTERN.test(SKILL_NAME)) {
    throw new Error(`dsh-multichannel-story: invalid skill name "${SKILL_NAME}"`)
  }
  const description = frontmatterField(frontmatter, 'description')
  if (description === undefined) {
    throw new Error(`dsh-multichannel-story: ${skillPath} has no description in its frontmatter (check the YAML header and any byte-order mark)`)
  }
  const body = content.trim()
  if (body === '') throw new Error(`dsh-multichannel-story: ${skillPath} has an empty body`)

  const shared = {
    name: SKILL_NAME,
    description,
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'bundled',
    provider: SKILL_NAME,
    resourceBase: { kind: 'directory', path: directory },
    path: skillPath,
  }
  return {
    candidate: { ...shared, rank: BUNDLED_RANK, locator: skillPath },
    definition: { ...shared, content: body },
  }
}

/**
 * 把技能正文里给独立仓库 / 原生插件准备的写法换成随包运行时的写法。
 * - PPT skill 的「启动前检查更新」要跳过：随包副本不是 git 仓库。
 * - `<SKILL_ROOT>` / `<PLUGIN_ROOT>` 换成这台机器上的真实路径。
 * - 末尾补一段运行环境说明：真实路径、缺依赖怎么修、不要在 skill 目录单独装依赖，渲染交给 multichannel-story 的 mcs。
 */
function renderVendoredSkillBody(name, body, skillDir) {
  let text = body
  if (name === 'guizang-ppt-skill') {
    text = text.replace(
      /### Step 0 · 启动前检查更新[^\n]*\n[\s\S]*?(?=\n### Step 1)/u,
      '### Step 0 · 检查更新\n\n本技能随 dsh-multichannel-story 内置，没有独立 git 仓库：跳过更新检查，不要运行 git 命令，也不用向用户提起。\n',
    )
  }
  text = text.replaceAll('<SKILL_ROOT>', skillDir).replaceAll('<PLUGIN_ROOT>', PLUGIN_ROOT)
  return `${text.trim()}\n\n---\n\n## 随包运行环境（dsh-multichannel-story）\n\n`
    + `- 本技能由 dsh-multichannel-story 提供，当前 skill 目录：\`${skillDir}\`。运行依赖（\`playwright\` / \`puppeteer-core\` / \`subset-font\`）随插件根 \`package.json\` 安装；缺了先跑 \`mcs preflight\`，随包副本在插件根运行 \`npm run setup-runtime\`，不要在 skill 目录里单独装一份。\n`
    + `- 渲染、导出、字体内联请调用 \`multichannel-story\` 技能里的 \`mcs\` 命令；下文里的相对路径以本 skill 目录为基准（\`${skillDir}\`）。\`SKILL.md\` 正文里的 \`<SKILL_ROOT>\` 已替换成该路径；\`references/\` 里的文档如果还写着 \`<SKILL_ROOT>\`，指的就是这个目录。\n`
    + '- 如果路径里含空格，执行命令时请给路径参数加引号。\n'
}

/**
 * 读取随包内置的 guizang 技能（page / social-card / ppt / humanizer-zh）。
 * 目录或某个技能缺失时返回空数组/跳过该技能，不阻塞主技能注册；由调用方决定是否记日志。
 * @param {string} directory - `vendor/guizang-design/skills/` 目录。
 * @returns {{candidate: object, definition: object}[]}
 */
export function loadVendoredSkills(directory) {
  if (!existsSync(directory)) return []
  const out = []
  for (const expected of VENDORED_GUIZANG_SKILL_NAMES) {
    const skillDir = join(directory, expected)
    const skillPath = join(skillDir, 'SKILL.md')
    if (!existsSync(skillPath)) continue
    let raw
    try {
      raw = readFileSync(skillPath, 'utf8')
    } catch {
      continue
    }
    raw = raw.replace(/^\uFEFF/u, '')
    const { frontmatter, content } = splitFrontmatter(raw)
    const name = frontmatterField(frontmatter, 'name')
    const description = frontmatterField(frontmatter, 'description')
    if (name !== expected || typeof description !== 'string' || description.trim() === '') continue
    const body = content.trim()
    if (body === '') continue
    const shared = {
      name,
      description,
      invocation: { modelInvocable: true, userInvocable: true },
      source: 'bundled',
      provider: GUIZANG_PROVIDER_NAME,
      resourceBase: { kind: 'directory', path: skillDir },
      path: skillPath,
    }
    out.push({
      candidate: { ...shared, rank: GUIZANG_BUNDLED_RANK, locator: skillPath },
      definition: { ...shared, content: renderVendoredSkillBody(name, body, skillDir) },
    })
  }
  return out
}

// ---------------------------------------------------------------- 作品接口

/** 预览作品文件需要的那几种类型；其余一律按二进制下发，不让浏览器猜。 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
}

const NO_STORE = { 'cache-control': 'no-store' }

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', ...NO_STORE })
  res.end(JSON.stringify(body))
}

function notFound(res) {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...NO_STORE })
  res.end('not found')
}

/**
 * 同源围栏：请求带 Origin 时，它的 host 必须就是这次请求的 host。
 * 本插件没有自己的鉴权（与宿主路由同一套信任模型），但不允许别的站点在浏览器里
 * 借用户的登录态读作品清单或改存放位置。
 */
export function originAllowed(headers) {
  const origin = headers?.origin
  if (typeof origin !== 'string' || origin === '') return true
  try {
    return new URL(origin).host === headers?.host
  } catch {
    return false
  }
}

/** 读一个 JSON 请求体（体积有上限，非 JSON 类型直接拒绝）。 */
export function readJson(req, max = 16 * 1024) {
  return new Promise((resolve, reject) => {
    if (req.method !== 'POST') return reject(Object.assign(new Error('method'), { status: 405 }))
    if (!/^application\/json\b/u.test(String(req.headers?.['content-type'] ?? ''))) {
      return reject(Object.assign(new Error('type'), { status: 415 }))
    }
    let size = 0
    let tooLarge = false
    let settled = false
    const chunks = []
    const fail = (code, status) => {
      if (settled) return
      settled = true
      reject(Object.assign(new Error(code), { status }))
    }
    req.on('data', (chunk) => {
      if (tooLarge) return
      size += chunk.length
      // 超限不 destroy：销毁请求会连带把响应连接一起断掉，413 就送不到客户端了
      // （实测客户端只会拿到 ECONNRESET）。这里丢弃后续分片，等 'end' 再回 413。
      if (size > max) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      if (tooLarge) return fail('too-large', 413)
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        settled = true
        resolve(body)
      } catch {
        fail('bad-json', 400)
      }
    })
    // 客户端半途断开时 'end' 不一定会来：不补这两个分支，Promise 会永远挂在这里，
    // 闭包与监听器都留在 IncomingMessage 上（反复半开 POST 就是一条慢速资源耗尽面）。
    req.on('aborted', () => fail('aborted', 400))
    req.on('close', () => fail('aborted', 400))
    req.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
  })
}

/** 单次搜索最多认多少个字符：查询只是标题 / 目录名的包含匹配。 */
const MAX_WORKS_QUERY = 80

function worksQuery(value) {
  return typeof value === 'string' ? value.trim().slice(0, MAX_WORKS_QUERY) : ''
}

function worksOffset(value) {
  const number = Number(value)
  return Number.isInteger(number) && number > 0 ? number : 0
}

function worksLimit(value) {
  const number = Number(value)
  return Number.isInteger(number) && number > 0 ? Math.min(number, MAX_WORKS_LIMIT) : undefined
}

/** 作品列表与存放位置的响应体：客户端只认这一份形状。 */
function payload(info, options = {}, thumbs = null) {
  const query = worksQuery(options.query)
  const offset = worksOffset(options.offset)
  const limit = worksLimit(options.limit)
  const { items, total, truncated, allTotal } = scanWorks(info.root, { query, offset, limit })
  return {
    ...info,
    // 每份作品带上自己的目录：客户端「在文件夹中打开」要用它，而不是每次都落到根目录。
    items: items.map((work) => ({
      ...work,
      folder: join(info.root, work.id),
      // 只有缓存里真有这张首屏图才标 true；客户端否则走按需生成（失败就退回实时预览）。
      // 有封面的作品不走缩略图；其余直接把已扫描出的 work 交给服务，避免再对每份作品做一次目录扫描。
      thumbnail: work.cover === null && thumbs !== null && typeof thumbs.has === 'function'
        && thumbs.has(work.id, info.root, work) === true,
    })),
    total,
    truncated,
    allTotal,
    query,
    offset,
  }
}

function snapshot(store, options = {}, thumbs = null) {
  const base = store.info()
  if (!base.exists) {
    // 打开作品页时有目录才算「有一个存放结果的地方」；建不出来就如实报 exists:false。
    try {
      store.ensure(base.root)
    } catch {
      // 权限/路径问题：下面按原样返回，界面自己提示
    }
  }
  return payload(store.info(), options, thumbs)
}

function serveFile(req, res, file, size) {
  const extension = extname(file).toLowerCase()
  // 打开一次、按 fd 取真实大小：`size` 是 resolveWorkFile 那一刻的快照，而作品正在被技能
  // 反复重写（重出网页、重渲视频），中间变大/变小时 content-length 会与流不符，客户端截断或等到超时。
  let handle
  try {
    handle = openSync(file, 'r')
    size = fstatSync(handle).size
  } catch {
    try {
      if (handle !== undefined) closeSync(handle)
    } catch {
      // 关不掉也不影响结论
    }
    return notFound(res)
  }
  const closeHandle = () => {
    try {
      closeSync(handle)
    } catch {
      // 已经关过
    }
  }
  const headers = {
    'content-type': MIME[extension] ?? 'application/octet-stream',
    'x-content-type-options': 'nosniff',
    // 视频要能拖动：声明支持区间请求，下面按 Range 回 206。
    'accept-ranges': 'bytes',
    ...NO_STORE,
  }
  // 作品页面和图片是本插件发的、却和宿主同源：不带 sandbox 的 HTML/SVG 在新标签页里
  // 能带着用户会话调宿主接口。这里补一层文档级 sandbox（顶层文档同样生效），
  // 与 iframe 上的 sandbox 属性一致——两条打开路径都被隔离。
  if (extension === '.html' || extension === '.htm') {
    // allow-popups-to-escape-sandbox：正文外链在新标签页里不再继承沙箱（点开的是普通网页）。
    headers['content-security-policy'] = "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms; frame-ancestors 'self'"
  } else if (extension === '.svg') {
    // SVG 没有 sandbox 这条通道，但同样不许跑脚本；顺便禁止被第三方站点嵌入。
    headers['content-security-policy'] = "script-src 'none'; frame-ancestors 'self'"
  }

  const range = req.method === 'GET' ? parseRange(req.headers?.range, size) : null
  if (range === null) {
    res.writeHead(200, { ...headers, 'content-length': String(size) })
    if (req.method === 'HEAD') {
      closeHandle()
      res.end()
      return
    }
    createReadStream(file, { fd: handle, autoClose: true })
      .on('error', () => {
        try {
          res.destroy()
        } catch {
          // 已经断开
        }
      })
      .pipe(res)
    return
  }

  res.writeHead(206, {
    ...headers,
    'content-length': String(range.end - range.start + 1),
    'content-range': `bytes ${range.start}-${range.end}/${size}`,
  })
  createReadStream(file, { fd: handle, start: range.start, end: range.end, autoClose: true })
    .on('error', () => {
      try {
        res.destroy()
      } catch {
        // 已经断开
      }
    })
    .pipe(res)
}

/**
 * 解析单段 `Range: bytes=…`。多段、非法、越界都返回 null（回 200 全量）——
 * 作品预览只需要「跳到某个位置」，多段响应要 multipart/byteranges，这里不做：
 * 只回第一段会让客户端拿到与请求不符的 206，不如老实回全量。
 * @param {string | undefined} header Range 头
 * @param {number} size 文件大小
 * @returns {{ start: number, end: number } | null}
 */
export function parseRange(header, size) {
  if (typeof header !== 'string' || !/^bytes=/u.test(header)) return null
  if (!Number.isFinite(size) || size <= 0) return null
  const spec = header.slice('bytes='.length).trim()
  if (spec.includes(',')) return null
  const match = /^(\d*)-(\d*)$/u.exec(spec)
  if (match === null) return null
  const [, rawStart = '', rawEnd = ''] = match
  if (rawStart === '' && rawEnd === '') return null
  if (rawStart === '') {
    // `bytes=-500`：最后 500 字节
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(rawStart)
  const end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null
  return { start, end }
}

/**
 * 生成 `/multichannel-story` 前缀路由。与 webServer 解耦，测试可以直接调用。
 * @param {{ store: object, hot?: object, skills?: () => Promise<object>, requestRejection?: (req: object) => number | undefined }} options
 *   `store` 是作品配置存取口；`requestRejection` 是宿主 connection 服务的准入结果
 *   （401/403/undefined），没有它时退回本插件自己的同源围栏（见 `originAllowed`）；
 *   `hot` 是热点服务（见 hot.js），测试可以换成不发网络请求的假实现；
 *   `skills` 是技能清单读取口（见 skills.js），默认回空清单——没有注册表时界面只是少一组选项；
 *   `togglePool` 是池内技能的开关（见 pool.js / pool-provider.js），默认回 unsupported。
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function createWorksRouter({ store, requestRejection, hot = createHotService(), voice = createVoiceService(), skills = async () => ({ ...EMPTY_INVENTORY }), togglePool = async () => ({ error: 'unsupported' }), tones = createToneStore(), toneExtractor = null, ttsConfigPath = defaultTtsConfigPath(), readiness = createReadinessService(), thumbs = createThumbService({ store }) }) {
  const route = async (req, res) => {
    // 宿主自己的 Host/Origin 围栏 + 浏览器认证。这一步同时挡住 DNS rebinding
    // （那种场景下 Origin 与 Host 会一起变成攻击者的域名，只比这两者没用）。
    let rejection
    try {
      rejection = typeof requestRejection === 'function' ? requestRejection(req) : undefined
    } catch {
      // 围栏自己出错一律按拒绝处理：绝不能让「围栏坏了」等价于「没有围栏」。
      return sendJson(res, 403, { error: 'forbidden' })
    }
    if (rejection !== undefined) {
      // 准入结果来自外部服务：状态码不合法时按 403 拒绝，而不是让 writeHead 抛出去。
      const status = Number.isInteger(rejection) && rejection >= 400 && rejection <= 599 ? rejection : 403
      return sendJson(res, status, { error: status === 401 ? 'unauthorized' : 'forbidden' })
    }
    if (!originAllowed(req.headers)) {
      return sendJson(res, 403, { error: 'origin' })
    }
    const url = new URL(String(req.url ?? '/'), 'http://localhost')
    let rest
    try {
      rest = decodeURIComponent(url.pathname.slice(WORKS_BASE.length)) || '/'
    } catch {
      return notFound(res)
    }

    // 热点页的数据：来源登记在 hot.js 的 `HOT_SOURCES`（AIHOT + 少数派的 RSS），
    // `source` 必须是登记过的 id（不拿用户输入拼地址），`force=1` 表示用户点了「刷新」、
    // 绕开该来源的进程内 5 分钟缓存。
    if (rest === '/api/hot') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'method' })
      const requested = url.searchParams.get('source') ?? DEFAULT_HOT_SOURCE
      if (!HOT_SOURCES.some((item) => item.id === requested)) return sendJson(res, 400, { error: 'bad-source' })
      try {
        const result = await hot.get({ source: requested, force: url.searchParams.get('force') === '1' })
        return sendJson(res, 200, result)
      } catch (error) {
        // 上游失败统一回 502：界面按 code 说明原因，并给一个「重试」。
        // 不在 Host 侧重试或改请求别的地址——热点只是工作台的一个入口。
        const code = typeof error?.code === 'string' ? error.code : 'upstream'
        return sendJson(res, 502, { error: code, source: requested })
      }
    }

    // 音色试听：本机能不能生成（界面据此提示，而不是画一个死按钮）。
    // `?all=1` 回全部引擎的能力表：工作台开局一次拿全，据此决定「引擎」那一排渲染几项。
    if (rest === '/api/voice/capability') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'method' })
      const requested = url.searchParams.get('provider') ?? DEFAULT_PROVIDER
      try {
        if (url.searchParams.get('all') === '1') {
          // 并行探测：每个引擎可能要起一次 python（最坏几秒），串行会让开局白等三倍。
          const results = await Promise.all(PROVIDERS.map(async (provider) => {
            try {
              return [provider, await voice.capability(provider)]
            } catch {
              return [provider, { available: false, reason: 'unknown' }]
            }
          }))
          return sendJson(res, 200, { provider: DEFAULT_PROVIDER, providers: Object.fromEntries(results) })
        }
        return sendJson(res, 200, { provider: requested, ...(await voice.capability(requested)) })
      } catch {
        // 探测本身出错也按「不可用」处理：试听只是锦上添花，不该变成 500。
        return sendJson(res, 200, { provider: requested, available: false, reason: 'unknown' })
      }
    }

    // 试听样本：按需生成一次、之后读磁盘缓存。voice id / provider 都必须是白名单里的（见 voice.js）。
    if (rest === '/api/voice/sample') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method' })
      const id = url.searchParams.get('voice') ?? ''
      const provider = url.searchParams.get('provider') ?? DEFAULT_PROVIDER
      // HEAD 只回已经生成好的样本：预检 / 代理的 HEAD 不该白跑一次 TTS 外呼（最长 30 秒）。
      if (req.method === 'HEAD') {
        try {
          const cachedSample = voice.cachedSample(id, provider)
          if (cachedSample === null) return sendJson(res, 404, { error: 'not-generated' })
          return serveFile(req, res, cachedSample.file, cachedSample.bytes)
        } catch (error) {
          const code = typeof error?.code === 'string' ? error.code : 'not-generated'
          return sendJson(res, code === 'bad-voice' || code === 'bad-provider' ? 400 : 404, { error: code })
        }
      }
      try {
        const sample = await voice.sample(id, provider)
        return serveFile(req, res, sample.file, sample.bytes)
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'tts-failed'
        if (code === 'bad-voice' || code === 'bad-provider') return sendJson(res, 400, { error: code })
        // 依赖类问题（没装 / 装坏了 / python 起不来）、「没配 Key」与「Key 被上游拒绝」分开：
        // 前端据此说不同的话。
        if (code === 'no-python' || code === 'no-edge-tts' || code === 'python-failed'
          || code === 'no-credentials' || code === 'unauthorized') {
          return sendJson(res, 503, { error: code })
        }
        return sendJson(res, 502, { error: code === 'cache-failed' ? code : 'tts-failed' })
      }
    }

    // 配音引擎的 API Key：只存在 Host 侧文件里（0600），**永不回显完整 Key**，
    // 界面只拿到「配没配 + 尾号」。设置页的输入框走这两个接口。
    if (rest === '/api/tts/credentials') {
      if (req.method === 'GET') {
        try {
          return sendJson(res, 200, ttsCredentialStatus(ttsConfigPath))
        } catch {
          return sendJson(res, 200, { configPath: ttsConfigPath, providers: {}, error: 'read-failed' })
        }
      }
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method' })
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        const status = typeof error?.status === 'number' ? error.status : 400
        return sendJson(res, status, { error: String(error?.code ?? error?.message ?? 'bad-json') })
      }
      try {
        const result = saveTtsCredential({ provider: body?.provider, apiKey: body?.apiKey }, ttsConfigPath)
        // 刚改完凭据，探测缓存必须失效：否则界面还要等正例 10 分钟 / 负例 30 秒。
        try {
          voice.reset?.()
        } catch {
          // 探针缓存清不掉不影响保存结果
        }
        return sendJson(res, 200, result)
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'write-failed'
        const status = code === 'bad-provider' || code === 'bad-key' ? 400 : 500
        return sendJson(res, status, { error: code })
      }
    }

    // 技能清单（只读）：开始页据此决定「写作方式」有哪几项可选，设置页用它列总览。
    // 读不到时回结构稳定的空清单 + error，界面只是少一组选项，不变成 500。
    // 这里只发名字、一句说明与来源类别：注册表里的路径与其它字段一律不出这个函数（见 skills.js）。
    if (rest === '/api/skills') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'method' })
      try {
        return sendJson(res, 200, await skills())
      } catch {
        // 注入进来的读取口自己出错也按「读不到」处理：这是增强项，不是主链路。
        return sendJson(res, 200, { ...EMPTY_INVENTORY })
      }
    }

    // 开跑前的环境就绪度：只按档位查这一档要用的依赖（见 readiness.js 的固定开关表）。
    // 结果缓存在进程内 30 秒，面板的「重新检查」用 force=1 绕过；自检失败只是提示，不拦开始。
    if (rest === '/api/readiness') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'method' })
      const preset = url.searchParams.get('preset') ?? 'deck'
      if (!READINESS_PRESETS.includes(preset)) return sendJson(res, 400, { error: 'bad-preset' })
      try {
        return sendJson(res, 200, await readiness.check({ preset, force: url.searchParams.get('force') === '1' }))
      } catch (error) {
        const code = error?.code === 'bad-preset' ? 'bad-preset' : error?.code === 'timeout' ? 'timeout' : 'preflight-failed'
        return sendJson(res, code === 'bad-preset' ? 400 : 502, { error: code, preset })
      }
    }

    // 池内技能的开关：只写登记表里的一个布尔值，随后由插件让技能目录失效（见 apply）。
    // 不移动任何文件——「打开」只是让 provider 下次 list() 时把它算进候选。
    if (rest === '/api/pool/toggle') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method' })
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        const status = typeof error?.status === 'number' ? error.status : 400
        return sendJson(res, status, { error: String(error?.code ?? error?.message ?? 'bad-json') })
      }
      const name = typeof body?.name === 'string' ? body.name : ''
      if (name === '' || typeof body?.enabled !== 'boolean') return sendJson(res, 400, { error: 'bad-request' })
      try {
        const result = await togglePool(name, body.enabled)
        if (result?.error !== undefined) {
          const status = result.error === 'bad-name' || result.error === 'bad-request'
            ? 400
            : result.error === 'not-found' ? 404 : 500
          return sendJson(res, status, { error: result.error })
        }
        // 回一份最新的整体清单：客户端不用再发一次 GET，界面也不会出现「开了但还显示关」。
        return sendJson(res, 200, await skills())
      } catch {
        return sendJson(res, 500, { error: 'failed' })
      }
    }

    if (rest === '/api/works/remove') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method' })
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        const status = typeof error?.status === 'number' ? error.status : 400
        return sendJson(res, status, { error: String(error?.code ?? error?.message ?? 'bad-json') })
      }
      const result = trashWork(store.resolveRoot(), typeof body?.id === 'string' ? body.id : '')
      if (result.error !== undefined) {
        const status = result.error === 'bad-id' ? 400 : result.error === 'not-found' ? 404 : 500
        return sendJson(res, status, { error: result.error })
      }
      // 删除成功后直接回一份新的列表：客户端不用再发一次 GET，也不会出现「删了但还挂在列表上」。
      // 还在搜索 / 翻页时回同一份筛选结果，删掉一条不会把用户的搜索词清空。
      return sendJson(res, 200, {
        ...payload(store.info(), { query: body?.query, offset: body?.offset, limit: body?.limit }, thumbs),
        removed: body.id,
        trashed: result.trashed,
      })
    }

    // 「继续编辑」前的快照：把当前作品复制到 <作品>/.history/<时间>/，原文件一个字节不动。
    // 返回最新列表（带 history），界面可直接显示「历史版本」数量。
    if (rest === '/api/works/snapshot') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method' })
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        const status = typeof error?.status === 'number' ? error.status : 400
        return sendJson(res, status, { error: String(error?.code ?? error?.message ?? 'bad-json') })
      }
      const result = await createWorkSnapshot(store.resolveRoot(), typeof body?.id === 'string' ? body.id : '')
      if (result.error !== undefined) {
        const status = result.error === 'bad-id' ? 400 : result.error === 'not-found' ? 404 : 500
        return sendJson(res, status, { error: result.error })
      }
      return sendJson(res, 200, {
        ...payload(store.info(), { query: body?.query, offset: body?.offset, limit: body?.limit }, thumbs),
        snapshot: result.snapshot,
      })
    }

    // 恢复到某个快照：先把现状再存一份，再替换回选中的版本（恢复本身也可逆）。
    if (rest === '/api/works/restore') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method' })
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        const status = typeof error?.status === 'number' ? error.status : 400
        return sendJson(res, status, { error: String(error?.code ?? error?.message ?? 'bad-json') })
      }
      const id = typeof body?.id === 'string' ? body.id : ''
      const result = await restoreWorkSnapshot(
        store.resolveRoot(),
        id,
        typeof body?.snapshotId === 'string' ? body.snapshotId : '',
      )
      if (result.error !== undefined) {
        const status = result.error === 'bad-id' || result.error === 'bad-snapshot'
          ? 400
          : result.error === 'not-found' ? 404 : 500
        return sendJson(res, status, { error: result.error })
      }
      const info = store.info()
      return sendJson(res, 200, {
        ...payload(info, { query: body?.query, offset: body?.offset, limit: body?.limit }, thumbs),
        restored: result.restored,
        snapshot: result.snapshot,
        // 恢复会把 updatedAt 拨回旧值或改掉标题：它可能掉出当前搜索词 / 已加载窗口，
        // 回包单独带上恢复后的作品描述，浮层才能留在原处并显示新的 history / files。
        work: id === '' ? null : describeWork(join(info.root, id), id),
      })
    }

    // 文字语气库：内置那份随包分发（只读），个人那份写在 `$DSH_HOME/multichannel-story/tones.json`。
    // GET 一次回两份清单，客户端不必发两个请求；POST 的 save / remove 成功时直接回最新清单，
    // 界面不会出现「存了但还显示旧的」。语气库是增强项：内置文件坏了只少一组选项，不回 500。
    if (rest === '/api/tones') {
      // 能不能用模型抽取：界面据此决定文字 / 作品 / 链接三条来源各走哪条路。每次现问，不缓存。
      // GET 与 POST（save / remove）都带上这个字段：客户端会用响应里的清单整体替换本地状态，
      // POST 若不带，保存/删除一次语气后界面就会误以为模型能力消失，直到重新 GET 才恢复。
      const extract = toneExtractor === null ? { available: false, canFetch: false } : toneExtractor.capability()
      if (req.method === 'GET') {
        try {
          return sendJson(res, 200, { ...tones.list(), extract })
        } catch {
          return sendJson(res, 200, { builtin: [], personal: [], extract })
        }
      }
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method' })
      let body
      try {
        // 这个路由要收「贴一整篇文章来提炼语气」的样本，不能用默认的 16 KiB。
        // 放宽只对这一个路由生效，而且不是把闸门交给这里：字符上限由 tones-analyze.js 再卡一道，
        // 超了回 `too-long`（带人话说明）。这里给 4 倍余量的原因：UTF-8 里一个汉字 3 字节，
        // 再算 JSON 转义，256 KiB 字符的样本最坏能到 ~800 KiB——请求体上限卡在 2 倍会在
        // 分析器看到之前就回 413，用户拿到的是没法解释的「请求太大」。
        body = await readJson(req, SAMPLE_MAX_CHARS * 4)
      } catch (error) {
        const status = typeof error?.status === 'number' ? error.status : 400
        return sendJson(res, status, { error: String(error?.code ?? error?.message ?? 'bad-json') })
      }
      const action = typeof body?.action === 'string' ? body.action : ''

      // 链接 → 一整条语气：抓取走宿主的 web 服务，模型走宿主的 llm 服务。
      // 插件自己不联网、不读 Key；这两个服务缺一个就回 503，界面退回「让 Agent 读」。
      if (action === 'extract') {
        if (toneExtractor === null) return sendJson(res, 503, { error: 'llm-unavailable' })
        const url = typeof body?.url === 'string' ? body.url.trim() : ''
        const text = typeof body?.text === 'string' ? body.text : ''
        if (url === '' && text.trim() === '') return sendJson(res, 400, { error: 'bad-request' })
        if (url !== '' && !/^https?:\/\//iu.test(url)) return sendJson(res, 400, { error: 'bad-url' })
        // 浏览器取消/超时断开后，宿主侧也要中止抓取和模型调用，别让已放弃的请求继续消耗额度。
        const controller = new AbortController()
        const abortOnClose = () => {
          if (res.writableEnded !== true) controller.abort()
        }
        if (typeof res.once === 'function') res.once('close', abortOnClose)
        try {
          const extracted = await toneExtractor.run({ url, text, signal: controller.signal })
          return sendJson(res, 200, { ok: true, ...extracted })
        } catch (error) {
          const code = typeof error?.code === 'string' ? error.code : 'model-failed'
          const status = code === 'bad-request' || code === 'bad-url'
            ? 400
            : code === 'bad-output' || code === 'empty-source'
              ? 422
              : code === 'llm-unavailable' || code === 'model-unavailable' || code === 'fetch-unavailable'
                ? 503
                : 502
          return sendJson(res, status, { error: code })
        } finally {
          if (typeof res.off === 'function') res.off('close', abortOnClose)
        }
      }

      try {
        const result = action === 'remove'
          ? tones.remove(typeof body?.id === 'string' ? body.id : '')
          : action === 'save'
            ? tones.save(body)
            : action === 'analyze'
              // 只回数字，不落盘、不出网：样本进的是本机 Host 进程。
              ? analyzeToneSample(body?.text)
              : { error: 'bad-action' }
        if (result.error !== undefined) {
          // 校验类错误都是「用户能自己改」的，回 4xx；只有未预期异常才 500。
          // `conflict` 单独回 409：文件在这一次读与写之间被别的实例改过，客户端该重读后重试，
          // 既不是请求写错了（400），也不是服务端坏了（500）。
          const status = result.error === 'not-found'
            ? 404
            : result.error === 'conflict'
              ? 409
              : /^(?:bad-|name-too-long|hint-too-long|body-too-(?:short|long)|too-many|file-(?:unreadable|too-large)|empty|too-long)/u.test(result.error) ? 400 : 500
          return sendJson(res, status, { error: result.error })
        }
        return sendJson(res, 200, action === 'save' || action === 'remove' ? { ...result, extract } : result)
      } catch {
        return sendJson(res, 500, { error: 'failed' })
      }
    }

    // 网页作品的落盘缩略图：GET / HEAD 读缓存（没有就 404），POST {id} 按需生成。
    // 生成是可选能力（本机 Playwright + 浏览器）：不可用时回 ok:false，客户端退回实时预览。
    if (rest === '/api/works/thumbnail') {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const file = thumbs.fileOf(url.searchParams.get('id') ?? '')
        return file === null ? sendJson(res, 404, { error: 'not-found' }) : serveFile(req, res, file, 0)
      }
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method' })
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        const status = typeof error?.status === 'number' ? error.status : 400
        return sendJson(res, status, { error: String(error?.code ?? error?.message ?? 'bad-json') })
      }
      const id = typeof body?.id === 'string' ? body.id : ''
      if (id === '') return sendJson(res, 400, { error: 'bad-id' })
      try {
        return sendJson(res, 200, await thumbs.ensure(id))
      } catch {
        return sendJson(res, 200, { ok: false, reason: 'render-failed' })
      }
    }

    if (rest === '/api/works' || rest === '/api/root' || rest === '/api/root/reset') {
      if (rest === '/api/works') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method' })
        return sendJson(res, 200, snapshot(store, {
          query: url.searchParams.get('q') ?? '',
          offset: url.searchParams.get('offset') ?? 0,
          limit: url.searchParams.get('limit') ?? undefined,
        }, thumbs))
      }
      try {
        const body = await readJson(req)
        const info = rest === '/api/root' ? store.saveRoot(body?.path) : store.resetRoot()
        return sendJson(res, 200, payload(info, {}, thumbs))
      } catch (error) {
        const status = typeof error?.status === 'number' ? error.status : 500
        return sendJson(res, status, { error: String(error?.code ?? error?.message ?? 'failed') })
      }
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res)
    const match = /^\/works\/([^/]+)\/(.+)$/u.exec(rest)
    if (match === null) return notFound(res)
    const resolved = resolveWorkFile(store.resolveRoot(), match[1], match[2])
    return resolved === null ? notFound(res) : serveFile(req, res, resolved.file, resolved.size)
  }

  // 兜底：路由里任何未预期异常都要回一个稳定的 500，而不是把 rejected promise 交给宿主
  // （宿主若没有 await/catch，就变成进程级的 unhandledRejection）。已经发出去的响应只断开连接。
  return async function handle(req, res) {
    try {
      await route(req, res)
    } catch {
      try {
        if (res.headersSent) res.destroy()
        else sendJson(res, 500, { error: 'internal' })
      } catch {
        // 连接已经断了：没有可做的事
      }
    }
  }
}

/**
 * 把「存放位置」写进技能正文：手动 `/multichannel-story` 调用时，技能也知道产物该放哪，
 * 而不是只能靠工作台按钮写进草稿的那一句。每次 get 时现读配置，所以改了设置不用重启。
 * @param {object} definition 技能定义
 * @param {string | undefined} root 当前存放位置（绝对路径）
 */
export function withWorksRoot(definition, root) {
  if (typeof root !== 'string' || root === '') return definition
  const note = [
    '',
    '## 存放位置（插件配置）',
    '',
    `这台机器的内容工作台把产物存放在 \`${root}\`：指令里没另给位置时，把本次的项目目录建在这里（一个作品一个子目录）；指令里给了别的目录就以指令为准。这个值来自插件设置（内容工作台 → 设置 → 存放位置），改了以界面为准。`,
    '',
  ].join('\n')
  return { ...definition, content: `${definition.content}${note}` }
}

/** 当前技能池：读不出来就当空池子，不注入一节假清单。 */
function currentPool() {
  try {
    return readPool()
  } catch {
    return { entries: [] }
  }
}

/** 当前存放位置：配置读不出来就不注入，绝不编一个路径。 */
function currentWorksRoot() {
  try {
    return createWorksStore().resolveRoot()
  } catch {
    return undefined
  }
}

/**
 * 把自持技能池的清单附在技能正文末尾。
 *
 * 池子里的技能**没有注册进 DSH 技能目录**，`/名字` 调不到。技能正文里本来就有
 * 「按 humanizer-zh 过一遍文案」这类句子：用户一旦把全局那份删掉，只靠这句话跑不起来。
 * 不注入这一段，池子里的副本就只是「存在感」，不是「可用性」。
 *
 * 空池子不注入：没有这回事的时候不该多出一节。
 * @param {object} definition 技能定义
 * @param {{ entries?: { name?: string, path?: string, description?: string }[] }} pool 池子清单
 */
export function withPoolNotes(definition, pool) {
  const entries = Array.isArray(pool?.entries)
    ? pool.entries.filter((entry) => typeof entry?.name === 'string' && entry.name !== '' && typeof entry?.path === 'string' && entry.path !== '')
    : []
  if (entries.length === 0) return definition
  const lines = [
    '',
    '## 本机自持技能池（插件的本地副本）',
    '',
    '下面这些技能是内容工作台从上游拷到本机的副本，**没有注册进 DSH 技能目录**，所以用 `/名字` 调不到。本文里提到要用它们时，直接读它的 `SKILL.md` 再照做，不要因为调不到就跳过：',
    '',
  ]
  for (const entry of entries) {
    const brief = typeof entry.description === 'string' && entry.description !== ''
      ? `——${entry.description.length > 60 ? `${entry.description.slice(0, 59)}…` : entry.description}`
      : ''
    lines.push(`- ${entry.name}：\`${entry.path}\`${brief}`)
  }
  lines.push('')
  return { ...definition, content: `${definition.content}${lines.join('\n')}` }
}

/**
 * Register the bundled skill provider for this plugin's lifetime.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Context carrying the skill registry.
 */
export function apply(ctx) {
  // `inject: ['skills']` already keeps this plugin inactive when the skill
  // registry is absent. A host older than the provider API would still expose
  // the service without `registerProvider`; degrade to "no skill" with a
  // diagnostic instead of failing the whole profile row.
  if (typeof ctx.skills.registerProvider !== 'function') {
    ctx.logger?.warn?.('dsh-multichannel-story: this DSH does not support skill providers; plugin inactive')
    return
  }
  const { candidate, definition } = loadBundledSkill(ASSET_DIR)
  ctx.effect(
    () => ctx.skills.registerProvider(() => ({
      name: SKILL_NAME,
      list: () => Promise.resolve([candidate]),
      get: () => Promise.resolve(withPoolNotes(withWorksRoot(definition, currentWorksRoot()), currentPool())),
    })),
    'dsh-multichannel-story: skill provider',
  )

  // 随包内置的「歸藏设计」技能（网页排版 / 图文卡片 / 网页 PPT / 去 AI 味）：
  // 上游插件停更且装不上 DSH 0.4，这里直接用自己的 provider 把它们挂进技能目录。
  // 缺失只告警不抛错：主技能仍可用，别让一个缺失的 vendor 目录把整行插件拖成不激活。
  // GZ_ROOT / MCS_NO_VENDOR 与 mcs 等脚本共用同一套优先级，避免技能正文与脚本指向不同版本。
  const guizangSkillsDir = resolveGuizangSkillsDir()
  const vendoredSkills = guizangSkillsDir === undefined ? [] : loadVendoredSkills(guizangSkillsDir)
  if (vendoredSkills.length > 0) {
    const byName = new Map(vendoredSkills.map((item) => [item.candidate.name, item]))
    ctx.effect(
      () => ctx.skills.registerProvider(() => ({
        name: GUIZANG_PROVIDER_NAME,
        list: () => Promise.resolve(vendoredSkills.map((item) => item.candidate)),
        get: (c) => Promise.resolve(byName.get(c?.name)?.definition),
      })),
      'dsh-multichannel-story: guizang skill provider',
    )
  }
  const loadedNames = new Set(vendoredSkills.map((item) => item.candidate.name))
  const missingNames = VENDORED_GUIZANG_SKILL_NAMES.filter((name) => !loadedNames.has(name))
  if (missingNames.length > 0) {
    ctx.logger?.warn?.(`dsh-multichannel-story: guizang skills unavailable (${guizangSkillsDir === undefined ? 'runtime directory not found' : missingNames.join(', ')}); page/card workflows may fail`)
  }

  // 自持技能池接成第二个 provider：它只把「已启用」的池内技能交给注册表，
  // 所以「插拔」= 改登记表里的一个布尔值 + 让目录失效，不移动任何文件。
  // `control` 是宿主在注册时给的，拿住它才能在开关之后立即刷新（不用重启）。
  const poolControl = { invalidate: () => {} }
  ctx.effect(() => {
    const dispose = ctx.skills.registerProvider((control) => {
      poolControl.invalidate = typeof control?.invalidate === 'function' ? control.invalidate : () => {}
      return createPoolSkillProvider({ read: () => readPool() })
    })
    return () => {
      poolControl.invalidate = () => {}
      dispose()
    }
  }, 'dsh-multichannel-story: pool skill provider')

  // 作品接口是可选能力：没有 webServer（headless、纯 CLI）时技能照常可用，
  // 只是工作台里没有作品页，所以放在子注入里，缺席也不影响插件加载。
  ctx.inject?.(['webServer'], (scope) => {
    const server = scope?.webServer ?? scope?.get?.('webServer')
    if (server === undefined || typeof server.register !== 'function') return
    const store = createWorksStore()
    // 语气库与作品位置分开两个文件：一个是界面偏好（可整份重建），一个是用户写的内容
    // （丢了就是真丢），混在一个 JSON 里会让「改存放位置」与「存语气」互相覆盖。
    const toneStore = createToneStore()
    // 每次请求现取 connection：它承载宿主的 Host/Origin 围栏与浏览器认证
    // （`requestRejection()` 同步返回 401/403/undefined，与 open-in-app 同一套）。
    //
    // 三条纪律（以前这里是「取不到就放行」）：
    //   - 服务在、返回 401/403 → 照旧拦下；
    //   - 服务在、但 `requestRejection()` 自己抛错 → 按拒绝处理（403），不放行；
    //   - 服务整个不在（headless / 老宿主 / 正在销毁）→ 降级成只剩同源围栏，并 warn 一次。
    //     这一档是「宿主没有这道门」时的兼容路径，不能假装它等于有门。
    let warnedNoFence = false
    const requestRejection = (req) => {
      let connection
      try {
        connection = scope?.get?.('connection') ?? ctx.get?.('connection')
      } catch {
        connection = undefined
      }
      if (typeof connection?.requestRejection !== 'function') {
        // DSH 0.3+ 用 connection.admit()/WebRoute.auth 取代了旧的 requestRejection()；本插件的
        // 路由注册显式声明 auth: 'required'，进入 handler 前由宿主 webServer 强制鉴权，
        // 这不是“没有围栏”，不要误报成缺少 connection 服务。
        if (typeof connection?.admit === 'function') return undefined
        if (!warnedNoFence) {
          warnedNoFence = true
          ctx.logger?.warn?.('dsh-multichannel-story: no connection service; works routes fall back to a same-origin fence only')
        }
        return undefined
      }
      try {
        return connection.requestRejection(req)
      } catch {
        // 围栏自身出错不能变成「没有围栏」：那是这个插件唯一的准入判断。
        return 403
      }
    }
    const voice = createVoiceService()
    // 语气抽取（可选能力）：宿主有 llm + web + 默认模型时才真正可用。
    // 三个都**现取**：它们可能在插件加载之后才就绪，也可能被停用；缺了只是界面退回 Agent 那条路。
    const readService = (key) => {
      try {
        return scope?.get?.(key) ?? ctx.get?.(key)
      } catch {
        return undefined
      }
    }
    const toneExtractor = createToneExtractor({
      getLlm: () => readService('llm'),
      getWeb: () => readService('web'),
      getModel: () => {
        const service = readService('agentDefaultModel')
        return typeof service?.currentSelection === 'function' ? service.currentSelection() : undefined
      },
    })
    // 技能清单每次请求现读注册表（不缓存）：用户装/卸技能后刷新面板就该看到变化，
    // 而 list() 本身只是把已注册的名字摆出来，没有扫描磁盘的开销。
    const registryInventory = createSkillInventory(ctx.skills, { logger: ctx.logger })
    // 一次响应里同时给出「注册表」与「自持技能池」：面板只发一个请求，
    // 两处说法也不会打架（池子里的技能不进系统提示，只有工作台会点名）。
    const readiness = createReadinessService()
    const thumbs = createThumbService({ store })
    const router = createWorksRouter({
      store,
      requestRejection,
      voice,
      readiness,
      thumbs,
      tones: toneStore,
      toneExtractor,
      skills: async () => {
        const inventory = await registryInventory()
        try {
          return { ...inventory, pool: readPool() }
        } catch {
          // 池子读挂了不影响注册表那一份：界面少一组「自持技能」而已。
          return { ...inventory, pool: { root: '', entries: [] } }
        }
      },
      togglePool: async (name, enabled) => {
        const result = setPoolEnabled({ name, enabled })
        // 写成功才刷新目录：失败时保持原样，别让界面和实际状态打架。
        if (result.error === undefined) poolControl.invalidate()
        return result
      },
    })
    const register = () => server.register({ kind: 'prefix', path: WORKS_BASE, auth: 'required', handler: router })
    // 子注入作用域自己有 effect 时优先用它：路由与试听用的 python 都随作用域销毁，
    // 而不是随整个插件（插件停用 / 升级时把还在跑的 python 收掉，别留最长 20 秒的后台任务）。
    const useScope = scope !== undefined && typeof scope.effect === 'function'
    const effect = (fn, label) => (useScope ? scope.effect(fn, label) : ctx.effect(fn, label))
    effect(register, 'dsh-multichannel-story: works routes')
    effect(() => () => {
      readiness.dispose()
      thumbs.dispose()
      voice.dispose()
    }, 'dsh-multichannel-story: host services')
  })

  // 图库工具（原独立插件 dsh-stock-images）随包提供：tools 是可选的宿主服务，
  // 缺它时只是少这三个工具，技能、网页、卡片、封面照常可用。独立插件仍装着的
  // profile 里同名工具已经存在，registerStockImageTools 会让位而不是注册第二份。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      const tools = scope?.tools ?? scope?.get?.('tools')
      if (tools === undefined || tools === null) return
      const useScope = scope !== undefined && typeof scope.effect === 'function'
      const effect = useScope ? (fn, label) => scope.effect(fn, label) : (fn, label) => ctx.effect(fn, label)
      let syncing = false
      // 本模块已成功注册的工具名：多次 tools/change 重同步时据此区分“自己的工具”
      // 与“别的插件提供的同名工具”，避免对着自己的工具反复报警。
      const ownedTools = new Set()
      const sync = () => {
        if (syncing) return
        syncing = true
        try {
          registerStockImageTools({ ctx, tools, effect, logger: ctx.logger, owned: ownedTools })
        } finally {
          syncing = false
        }
      }
      sync()
      // 独立插件先加载时这里会跳过同名工具；它被停用/卸载后 tools/change 触发重试，
      // 不必重启 DSH 就能接手。自己注册时同步触发的 tools/change 由 syncing 挡住重入。
      const on = typeof scope?.on === 'function'
        ? scope.on.bind(scope)
        : typeof ctx.on === 'function' ? ctx.on.bind(ctx) : undefined
      if (typeof on === 'function') {
        effect(() => on('tools/change', sync), 'dsh-multichannel-story: stock tool sync')
      }
    })
  } else {
    let tools
    try {
      tools = ctx.get?.('tools')
    } catch {
      tools = undefined
    }
    if (tools !== undefined) {
      registerStockImageTools({ ctx, tools, effect: (fn, label) => ctx.effect(fn, label), logger: ctx.logger })
    }
  }
}

/** Test seam: parsing, asset loading and the works router without a live Context. */
export const __internals = { splitFrontmatter, frontmatterField, loadBundledSkill, loadVendoredSkills, resolveGuizangSkillsDir }
