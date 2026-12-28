#!/usr/bin/env node
/**
 * 视频工程的字体：把 OFL 中文字体按每场实际用字子集化，内联进 compositions/sN.html。
 *
 * 为什么不用系统字体：Songti SC / Heiti SC / PingFang SC 是 Apple 的系统字体，
 * 换到 Windows 渲染就掉字，把工程交给别人也复现不出来。这里只用 OFL-1.1 的
 * Noto Serif SC / Noto Sans SC——可以免费商用、可以嵌入、可以随工程分发。
 *
 * 字体文件和下载缓存都复用「歸藏设计」的 gz-fonts.mjs（同一份 manifest、同一套
 * 子集化实现、同一个缓存目录），不在这里再维护一份字体来源。
 *
 * 标记块形状（由 scaffold-video.py 写入，嵌入后自己带 sha / chars）：
 *
 *   /* mcs:fonts:start ids=noto-serif-sc,noto-sans-sc sha=<12位> chars=<字数> *\/
 *   @font-face{font-family:'Noto Serif SC'; …}
 *   /* mcs:fonts:end *\/
 *
 * sha 是「这场实际用到的字」的摘要：改完文案不重跑内联，sha 就对不上，
 * `mcs check` / `mcs video-fonts --check` 会直接指出来，不会静默掉字。
 *
 * 用法：
 *   node scripts/video-fonts.mjs <工程目录> [--check] [--json] [--gz-root <dir>]
 *
 * 只依赖 node 与随包内置的 guizang 运行时（GZ_ROOT 可覆盖定位）；--check 不写文件。
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

/** 随包内置的「歸藏设计」运行时目录（用于 gz-fonts.mjs 的字体清单与子集化）。 */
const VENDORED_GUIZANG_DIR = resolve(SCRIPT_DIR, '..', '..', '..', 'vendor', 'guizang-design')

/** 视频只用这两款中文字体：标题/数字用宋，正文/标签用黑。排序即内联顺序。 */
export const VIDEO_FONT_IDS = ['noto-serif-sc', 'noto-sans-sc']

const START_RE = /\/\*\s*mcs:fonts:start([^*]*)\*\//
const END_RE = /\/\*\s*mcs:fonts:end\s*\*\//

/** 越界码点（> U+10FFFF、代理区）原样保留：手改合成里的坏实体不能让整批检查报错。 */
function safeCodePoint(codepoint, original) {
  if (!Number.isInteger(codepoint) || codepoint < 0 || codepoint > 0x10ffff) return original
  if (codepoint >= 0xd800 && codepoint <= 0xdfff) return original
  return String.fromCodePoint(codepoint)
}

/** 解 HTML 实体：scaffold-video.py 用 html.escape 写入，这里要还原成真实字。 */
function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/giu, (raw, hex) => safeCodePoint(Number.parseInt(hex, 16), raw))
    .replace(/&#(\d+);/gu, (raw, dec) => safeCodePoint(Number(dec), raw))
    .replace(/&nbsp;/gu, ' ')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&amp;/gu, '&')
}

/** 合成里真正会被渲染的字：去掉注释、style、script 与标签。 */
export function visibleText(html) {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/gu, ' ')
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/giu, ' ')
      .replace(/<[^>]*>/gu, ' '),
  )
}

/**
 * 用字摘要：去重后按码点排序再哈希，等价于「这场需要哪些字」。
 * 只排序不保留顺序：调换段落顺序但用字不变时，子集仍然有效，不该判成过期。
 */
export function textDigest(text) {
  const unique = [...new Set(Array.from(text))].sort()
  return {
    chars: unique.length,
    sha: createHash('sha256').update(unique.join('')).digest('hex').slice(0, 12),
  }
}

/**
 * 读标记块。没有标记（旧骨架 / 手写合成）返回 undefined；
 * 有 start 没 end 说明文件被改坏，直接报错而不是猜一个边界。
 */
export function parseFontBlock(html) {
  const start = START_RE.exec(html)
  if (start === null) return undefined
  const tail = html.slice(start.index + start[0].length)
  const end = END_RE.exec(tail)
  if (end === null) throw new Error('mcs:fonts:start 没有配对的 mcs:fonts:end')
  const attrs = {}
  for (const token of start[1].trim().split(/\s+/u)) {
    if (token === '') continue
    const [key, value] = token.split('=', 2)
    if (value !== undefined && key !== '') attrs[key] = value
  }
  const ids = (attrs.ids ?? '').split(',').map((id) => id.trim()).filter((id) => id !== '')
  return {
    from: start.index,
    to: start.index + start[0].length + end.index + end[0].length,
    ids,
    sha: attrs.sha,
    chars: attrs.chars === undefined ? undefined : Number(attrs.chars),
  }
}

/** 生成新的标记块：ids 保留，sha / chars 记当前文案，方便下次判断过期。 */
export function formatFontBlock(ids, css, digest) {
  const head = `/* mcs:fonts:start ids=${ids.join(',')} sha=${digest.sha} chars=${digest.chars} */`
  return `${head}\n${css}\n/* mcs:fonts:end */`
}

/** 把整块（含标记）换成新的；只改这一段，别的字节不动。 */
export function replaceFontBlock(html, block, next) {
  return html.slice(0, block.from) + next + html.slice(block.to)
}

/**
 * 判断一个合成的字体状态：
 *   fresh       已内联，且子集覆盖当前文案
 *   stale       已内联，但文案改过、子集过期（可能掉字）
 *   local-only  只有 local() 兜底，没内联（换机器会掉字）
 *   none        没有标记块（旧骨架或手写）
 */
export function fontBlockStatus(html) {
  const block = parseFontBlock(html)
  if (block === undefined) return { state: 'none' }
  if (block.ids.length === 0) return { state: 'none' }
  const digest = textDigest(visibleText(html))
  const base = { ids: block.ids, digest, chars: digest.chars }
  if (!html.includes('data:font/woff2')) return { state: 'local-only', ...base }
  if (block.sha === undefined) return { state: 'stale', ...base }
  return { state: block.sha === digest.sha ? 'fresh' : 'stale', ...base }
}

/** 展示用短路径：家目录 → ~，DSH_HOME → $DSH_HOME（日志里不出现完整用户路径）。 */
function shortenPath(target) {
  let text = String(target)
  const home = homedir()
  if (home !== '' && text.startsWith(home)) text = `~${text.slice(home.length)}`
  const dshHome = process.env.DSH_HOME
  if (dshHome !== undefined && dshHome !== '' && text.startsWith(dshHome)) {
    text = `$DSH_HOME${text.slice(dshHome.length)}`
  }
  return text
}

/**
 * 覆盖一个文件：先写同目录临时文件再 rename，避免半个文件；拒绝符号链接，
 * 免得把内容写到工程目录之外（scaffold 的临时目录 + replace 是同一套思路）。
 */
function writeFileAtomic(path, content) {
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new Error(`合成文件是符号链接，拒绝写入：${shortenPath(path)}`)
  }
  const temp = `${path}.mcs-tmp-${process.pid}`
  try {
    writeFileSync(temp, content, 'utf8')
    renameSync(temp, path)
  } catch (error) {
    try {
      unlinkSync(temp)
    } catch {
      // 临时文件可能本来就没写出来，忽略清理失败
    }
    throw error
  }
}

/** 单个合成的内联；embedCss 由调用方注入（CLI 用歸藏的 gz-fonts.mjs），测试可换假实现。 */
export async function inlineComposition(html, { embedCss, log = () => {} } = {}) {
  const block = parseFontBlock(html)
  if (block === undefined || block.ids.length === 0) return { skipped: true, html }
  if (typeof embedCss !== 'function') throw new Error('内联字体需要 embedCss（用 mcs video-fonts 运行）')
  // 标记块的 id 是换字体的唯一入口：写错（或不在支持列表）在这里就报，不要让下游去猜。
  const unknown = block.ids.filter((id) => !VIDEO_FONT_IDS.includes(id))
  if (unknown.length > 0) {
    throw new Error(`标记块里的字体 id 不在支持列表：${unknown.join(', ')}`
      + `（要换字体，先确认「歸藏设计」字体清单里有，再更新 VIDEO_FONT_IDS[${VIDEO_FONT_IDS.join(', ')}]）`)
  }
  const text = visibleText(html)
  const digest = textDigest(text)
  const { css, report } = await embedCss(block.ids, text, { log })
  const bytes = (report ?? []).reduce((sum, item) => sum + (Number(item.bytes) || 0), 0)
  const next = replaceFontBlock(html, block, formatFontBlock(block.ids, css, digest))
  // 自校验：不接受“看起来写完了、其实没有 data URL”的结果（上游 embedCss 改为回退在线字体时会踩到）。
  const written = fontBlockStatus(next)
  if (written.state !== 'fresh') {
    return { skipped: false, written: false, state: written.state, ids: block.ids, digest, bytes }
  }
  return { skipped: false, written: true, state: 'fresh', html: next, ids: block.ids, digest, bytes }
}

/** 只读检查：不联网、不写文件，给 mcs check / --check 用。 */
export function inspectProjectFonts(dir) {
  const compDir = join(dir, 'compositions')
  if (!existsSync(compDir)) return { ok: false, error: `找不到 compositions 目录：${shortenPath(compDir)}`, items: [] }
  const files = readdirSync(compDir).filter((name) => name.endsWith('.html')).sort()
  const items = files.map((name) => {
    try {
      const html = readFileSync(join(compDir, name), 'utf8')
      return { file: name, ...fontBlockStatus(html) }
    } catch (error) {
      // 单个文件坏了（标记块不配对、读不了）不能把整批字体状态一起吞掉。
      return { file: name, state: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  })
  return { ok: true, items }
}

/**
 * 批量内联：每场各自算子集（一场的用字不会带到另一场），逐文件写回。
 * dryRun 时只报告状态，不改工程；单场失败只记在该场上，其余场次照常处理。
 */
export async function inlineProjectFonts(dir, { embedCss, dryRun = false, log = () => {} } = {}) {
  const compDir = join(dir, 'compositions')
  if (!existsSync(compDir)) return { ok: false, error: `找不到 compositions 目录：${shortenPath(compDir)}`, items: [] }
  const files = readdirSync(compDir).filter((name) => name.endsWith('.html')).sort()
  const items = []
  for (const name of files) {
    const path = join(compDir, name)
    try {
      const html = readFileSync(path, 'utf8')
      if (dryRun) {
        items.push({ file: name, ...fontBlockStatus(html) })
        continue
      }
      const result = await inlineComposition(html, { embedCss, log })
      if (result.skipped) {
        items.push({ file: name, state: 'none' })
        continue
      }
      if (!result.written) {
        // 自校验没过：不写盘（写了反而会把 local() 兜底换成空声明）
        items.push({
          file: name,
          state: result.state,
          ids: result.ids,
          chars: result.digest.chars,
          bytes: result.bytes,
        })
        continue
      }
      writeFileAtomic(path, result.html)
      items.push({ file: name, state: 'fresh', ids: result.ids, chars: result.digest.chars, bytes: result.bytes })
    } catch (error) {
      items.push({ file: name, state: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { ok: true, items }
}

/** 定位 guizang 运行时（GZ_ROOT → 随包内置 → profile 里的 dsh-guizang-design）；只认带 gz-fonts.mjs 的完整副本。 */
export function resolveGuizangRoot({ env = process.env, dshHome = env.DSH_HOME ?? join(homedir(), '.dsh') } = {}) {
  const candidates = []
  if (env.GZ_ROOT !== undefined && env.GZ_ROOT !== '') candidates.push(env.GZ_ROOT)
  if (env.MCS_NO_VENDOR !== '1') candidates.push(VENDORED_GUIZANG_DIR)
  const profiles = join(dshHome, 'profiles')
  if (existsSync(profiles)) {
    let entries = []
    try {
      entries = readdirSync(profiles, { withFileTypes: true })
    } catch {
      entries = []
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      candidates.push(join(profiles, entry.name, 'node_modules', 'dsh-guizang-design'))
    }
  }
  for (const root of candidates) {
    const gzFontsPath = join(root, 'skills', 'guizang-page-skill', 'scripts', 'gz-fonts.mjs')
    if (existsSync(gzFontsPath)) return { root, gzFontsPath }
  }
  return undefined
}

export const FONT_STATE_TEXT = {
  fresh: '已内联',
  stale: '文案改过，子集过期',
  'local-only': '未内联（只有系统字体兜底）',
  none: '没有字体标记（旧骨架/手写合成）',
  error: '字体标记块损坏/写入失败',
}

function summarise(items, { json = false } = {}) {
  const problems = items.filter((item) => item.state !== 'fresh')
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: problems.length === 0, items }, null, 2)}\n`)
    return problems
  }
  if (items.length === 0) {
    process.stdout.write('  ! compositions/ 下没有 html：还没生成骨架？\n')
    return problems
  }
  for (const item of items) {
    const detail = item.state === 'fresh'
      ? `${item.chars} 字${item.bytes === undefined ? '' : ` / ${Math.round(item.bytes / 1024)}KB`} · ${item.ids.join(',')}`
      : FONT_STATE_TEXT[item.state] ?? item.state
    process.stdout.write(`  ${item.state === 'fresh' ? '✓' : '!'} ${item.file}  ${detail}`
      + (item.message === undefined ? '' : `（${item.message}）`) + '\n')
  }
  return problems
}

function usage() {
  process.stdout.write('用法：node scripts/video-fonts.mjs <工程目录> [--check] [--json] [--gz-root <dir>]\n'
    + '  把 Noto Serif SC / Noto Sans SC（OFL-1.1）按每场用字子集化，内联进 compositions/sN.html。\n'
    + '  字体来自随包 guizang 运行时的字体缓存（~/.cache/guizang-design/fonts），首次需要联网。\n'
    + '  --check    只检查不写文件；有合成没内联或子集过期时退 1\n'
    + '  --gz-root  指定 guizang 运行时目录（默认 GZ_ROOT → vendor/guizang-design → $DSH_HOME/profiles/*/node_modules）\n')
}

async function main(argv) {
  const positionals = []
  let check = false
  let json = false
  let gzRoot
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '-h' || token === '--help') {
      usage()
      return 0
    }
    if (token === '--check') {
      check = true
      continue
    }
    if (token === '--json') {
      json = true
      continue
    }
    if (token === '--gz-root') {
      gzRoot = argv[index + 1]
      if (gzRoot === undefined) {
        process.stderr.write('--gz-root 需要一个目录\n')
        return 2
      }
      index += 1
      continue
    }
    if (token.startsWith('-')) {
      process.stderr.write(`未知参数：${token}\n`)
      usage()
      return 2
    }
    positionals.push(token)
  }
  const dir = positionals[0]
  if (dir === undefined) {
    usage()
    return 2
  }
  if (!existsSync(dir)) {
    process.stderr.write(`找不到工程目录：${shortenPath(dir)}\n`)
    return 1
  }

  if (!json) process.stdout.write(`== 视频字体：${shortenPath(dir)} ==\n`)
  let embedCss
  if (!check) {
    // 只有真要内联时才需要字体来源；--check 是纯静态检查，没装插件也能跑。
    const found = gzRoot === undefined
      ? resolveGuizangRoot()
      : resolveGuizangRoot({ env: { ...process.env, GZ_ROOT: gzRoot } })
    if (found === undefined) {
      process.stderr.write('找不到 guizang 运行时（视频字体复用它的字体清单与子集化实现）。\n'
        + '重装 dsh-multichannel-story（随包带 vendor/guizang-design），或用 --gz-root <运行时目录> 指定。\n')
      return 1
    }
    const module = await import(pathToFileURL(found.gzFontsPath).href)
    embedCss = module.embedCss
    if (typeof embedCss !== 'function') {
      process.stderr.write(`gz-fonts.mjs 没有 embedCss：${shortenPath(found.gzFontsPath)}（运行时版本不匹配，重装 dsh-multichannel-story 或检查 GZ_ROOT）\n`)
      return 1
    }
  }
  const result = await inlineProjectFonts(dir, {
    embedCss,
    dryRun: check,
    // --json 时把下载/进度写到 stderr：stdout 只留一份可解析的 JSON。
    log: (message) => (json ? process.stderr : process.stdout).write(`  ${message}\n`),
  })
  if (result.ok === false) {
    process.stderr.write(`${result.error}\n`)
    return 1
  }
  if (result.items.length === 0) {
    process.stderr.write('compositions/ 下没有 html：先跑 scaffold-video.py 生成骨架。\n')
    return 1
  }
  if (result.items.every((item) => item.state === 'none')) {
    process.stderr.write('没有找到 mcs:fonts 标记块：这是旧骨架或手写合成，没有可内联的位置。\n'
      + '重跑 scaffold-video.py --force 生成新骨架，或按 references/video.md 的「字体」一节补标记块。\n')
    return 1
  }
  const problems = summarise(result.items, { json })
  // 内联模式下，真正的问题（没写进 data URL / 子集过期 / 文件坏了）不能当成成功。
  const failed = result.items.filter((item) => item.state !== 'fresh' && item.state !== 'none')
  if (!check && failed.length > 0) {
    if (!json) {
      process.stderr.write(`\n! ${failed.length} 个合成没能内联到最新文案：`
        + failed.map((item) => item.file).join('、') + '\n')
    }
    return 1
  }
  if (check && problems.length > 0) {
    if (!json) process.stdout.write('  去掉 --check 重跑本命令（或 mcs video-fonts），把子集更新到当前文案\n')
    return 1
  }
  if (!check && !json) {
    const inlined = result.items.filter((item) => item.state === 'fresh')
    const total = inlined.reduce((sum, item) => sum + (item.bytes ?? 0), 0)
    const skipped = result.items.length - inlined.length
    process.stdout.write(`✓ ${inlined.length} 个合成已内联 OFL 字体子集（合计 ${Math.round(total / 1024)}KB）`
      + (skipped > 0 ? `；另有 ${skipped} 个没有标记块，未处理` : '') + '\n')
  }
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
