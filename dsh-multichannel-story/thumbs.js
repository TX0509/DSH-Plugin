/**
 * dsh-multichannel-story — 网页作品缩略图的落盘缓存（Host 半区，零依赖）。
 *
 * 没有封面图的网页作品原先在作品页里挂一个整页 iframe，作品一多内存就跟着涨。
 * 这里改成：用随插件安装的 Playwright（只有生成缩略图时才加载；解析不到仍回退实时）给入口 HTML
 * 截一张 1440×1080 首屏图，落盘到 `$DSH_HOME/multichannel-story/thumbs/`，作品页直接
 * 展示这张 JPEG。Playwright 不可用、浏览器起不来或截图失败时，接口返回 ok:false，
 * 客户端退回原来的实时 iframe——能力缺失不会白屏或留死卡片。
 *
 * 写入边界：只写插件自己的 thumbs 缓存目录（临时文件 + rename），不改作品里的任何文件。
 * 路径只认存放位置里的真实作品入口（resolveWorkFile 的越界防护），不接受外部路径。
 */

import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { defaultDshHome, describeWork, isSafeSegment, resolveWorkFile } from './works.js'

/** 缩略图尺寸：与卡片 4:3 比例一致；截首屏而不是整页，避免长图撑爆内存。 */
export const THUMB_WIDTH = 1440
export const THUMB_HEIGHT = 1080

/** 默认缓存目录（插件数据目录下，不污染作品目录）。 */
export function defaultThumbDir(dshHome = defaultDshHome()) {
  return join(dshHome, 'multichannel-story', 'thumbs')
}

/**
 * 加载 Playwright：本插件已把它列在根 package.json 的 dependencies（随包 guizang 运行时共用）。
 * 顺序：显式环境变量 `DSH_PLAYWRIGHT_MODULE` → 正常模块解析 → 随包 guizang 运行时
 * （经 vendor package.json 解析到插件根的 Playwright，截图与卡片共用）
 * → `$DSH_HOME/profiles/<name>/node_modules`。
 * 都没有就返回 null，由调用方退回实时预览。
 */
export async function loadPlaywright() {
  const explicit = process.env.DSH_PLAYWRIGHT_MODULE
  if (typeof explicit === 'string' && explicit !== '') {
    try {
      // 支持绝对路径（Playwright 包目录 / 入口文件）或一个模块说明符。
      const loader = createRequire(import.meta.url)
      const module = loader(explicit)
      if (typeof module?.chromium?.launch === 'function') return module
    } catch {
      // 环境变量指错了就忽略，不挡住其它候选
    }
  }
  try {
    const module = await import('playwright')
    if (typeof module?.chromium?.launch === 'function') return module
  } catch {
    // 继续找本机 profile 里已装的
  }
  try {
    // 随包运行时自带的 Playwright：截图不必依赖外部 guizang 插件。
    const loader = createRequire(new URL('./vendor/guizang-design/package.json', import.meta.url))
    const module = loader('playwright')
    if (typeof module?.chromium?.launch === 'function') return module
  } catch {
    // 没装随包依赖（或 package.json 缺失）就继续找其它来源
  }
  const profiles = join(defaultDshHome(), 'profiles')
  let names = []
  try {
    names = readdirSync(profiles, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    names = []
  }
  for (const name of names) {
    for (const base of [join(profiles, name), join(profiles, name, 'node_modules', 'dsh-guizang-design')]) {
      try {
        const loader = createRequire(join(base, 'package.json'))
        const module = loader('playwright')
        if (typeof module?.chromium?.launch === 'function') return module
      } catch {
        // 这个 profile 没装 playwright，继续找下一个
      }
    }
  }
  return null
}

/** 浏览器启动参数：无 GPU 的服务器 / 远程桌面也能截（与常见无头截图做法一致）。 */
const LAUNCH_ARGS = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']

/**
 * 用 Playwright 给入口 HTML 截首屏。
 * 返回 false 分两种：加载 / 启动 Playwright 失败（渲染器不可用），以及页面级失败。
 * 页面级失败会调用 `onPageFailure`，让服务只对该作品冷却、不连累其它作品。
 * @returns {Promise<boolean>} 真正写成文件才算成功；任何失败都返回 false，不抛。
 */
export async function renderThumbnailWithPlaywright({ entryFile, outFile, load = loadPlaywright, width = THUMB_WIDTH, height = THUMB_HEIGHT, onPageFailure, signal }) {
  if (signal?.aborted === true) return false
  let module
  try {
    module = await load()
  } catch {
    module = null
  }
  if (module === null || module === undefined || typeof module.chromium?.launch !== 'function') return false
  if (signal?.aborted === true) return false
  let browser
  const temp = `${outFile}.tmp-${process.pid}-${Date.now()}`
  try {
    browser = await module.chromium.launch({ args: LAUNCH_ARGS })
  } catch {
    return false
  }
  let abortHandler = null
  try {
    if (signal?.aborted === true) return false
    if (signal !== undefined && signal !== null && typeof signal.addEventListener === 'function') {
      abortHandler = () => {
        try {
          browser?.close?.()?.catch?.(() => {})
        } catch {
          // 浏览器可能已经退出
        }
      }
      signal.addEventListener('abort', abortHandler, { once: true })
    }
    // 首屏缩略图不需要执行页面脚本：禁掉 JavaScript 后，页面里的脚本无法读取本地文件、
    // 开 WebSocket 或借浏览器身份做任何事；只保留 HTML / CSS / 图片的静态渲染。
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, javaScriptEnabled: false })
    // 截首屏也不需要出网：把 http(s) 资源请求一律中断，避免外链请求借本机浏览器身份联网。
    await page.route(/^https?:\/\//iu, (route) => route.abort())
    // waitUntil 用 load 而不是 networkidle：外链字体/统计脚本可能一直不安静，首屏图不需要等它们。
    // 导航失败 / 超时不能被吞掉再截一张空白页：它会让坏图被当成「生成成功」永久缓存。
    await page.goto(pathToFileURL(entryFile).href, { waitUntil: 'load', timeout: 20_000 })
    if (signal?.aborted === true) return false
    await page.waitForTimeout(250)
    await page.screenshot({ path: temp, type: 'jpeg', quality: 82 })
    renameSync(temp, outFile)
    return true
  } catch {
    if (signal?.aborted !== true && typeof onPageFailure === 'function') {
      try {
        onPageFailure()
      } catch {
        // 通知失败不影响返回 false
      }
    }
    try {
      rmSync(temp, { force: true })
    } catch {
      // 临时文件清不掉不影响失败结论
    }
    return false
  } finally {
    if (abortHandler !== null) {
      try {
        signal?.removeEventListener?.('abort', abortHandler)
      } catch {
        // signal 已销毁
      }
    }
    try {
      await browser?.close?.()
    } catch {
      // 浏览器已经退出
    }
  }
}

/**
 * 缩略图缓存服务。
 * @param {object} options
 * @param {ReturnType<import('./works.js').createWorksStore>} options.store 作品存放位置配置
 * @param {string} [options.dir] 缓存目录
 * @param {Function} [options.render] 渲染实现（单测注入）
 * @param {() => number} [options.now] 时钟
 */
export function createThumbService({ store, dir = defaultThumbDir(), render = renderThumbnailWithPlaywright, now = () => Date.now() } = {}) {
  /** 渲染器不可用后的冷却时间：同一进程不再每张卡片都去试一次启动浏览器。 */
  let unavailableUntil = 0
  /** 单个作品渲染失败的冷却（按缓存键）：只跳过这一份，不影响其它作品。 */
  const failedUntil = new Map()
  const COOLDOWN_MS = 5 * 60_000
  /** 串行化浏览器截图：作品页可能一次滚动到很多张，不能同时起 N 个 Chromium。 */
  let queue = Promise.resolve()
  /** 同一缓存键的并发请求合并。 */
  const pending = new Map()
  const abort = new AbortController()
  let disposed = false

  const workFailed = (name) => {
    const until = failedUntil.get(name)
    if (until === undefined) return false
    if (until > now()) return true
    failedUntil.delete(name)
    return false
  }
  const markWorkFailed = (name) => {
    const at = now()
    failedUntil.set(name, at + COOLDOWN_MS)
    if (failedUntil.size > 200) {
      for (const [key, until] of failedUntil) {
        if (until <= at) failedUntil.delete(key)
      }
    }
  }

  /** 计算一份作品当前的缩略图缓存定位；不是网页作品 / 路径不合法返回 null。 */
  const locate = (id, rootOverride = undefined, workOverride = undefined) => {
    // id 来自 HTTP / 路由参数时也不可信：先挡掉分隔符与 `..`，不拿它去拼根目录外的路径。
    if (typeof id !== 'string' || id === '' || id.length > 200 || !isSafeSegment(id)) return null
    let root = rootOverride
    if (typeof root !== 'string' || root === '') {
      try {
        root = store.resolveRoot()
      } catch {
        return null
      }
    }
    // 列表 payload 已经拿到了 describeWork 的结果，直接传进来可避免每份作品再扫一遍目录。
    const work = workOverride !== undefined ? workOverride : describeWork(join(root, id), id)
    if (work === null || typeof work.entry !== 'string') return null
    if (!/\.html?$/iu.test(work.entry)) return null
    const resolved = resolveWorkFile(root, id, work.entry)
    if (resolved === null) return null
    let stats
    try {
      stats = statSync(resolved.file)
    } catch {
      return null
    }
    // 入口 HTML 的 mtime/size + 作品 updatedAt 任一变了就换缓存键，旧图自然失效。
    const sourceKey = createHash('sha1').update(`${resolved.file}\0${stats.mtimeMs}\0${stats.size}\0${work.updatedAt}`).digest('hex').slice(0, 16)
    const name = `${id.replace(/[^\w.-]/gu, '_').slice(0, 40)}-${sourceKey}.jpg`
    return { id, entryFile: resolved.file, file: join(dir, name), name }
  }

  const has = (id, root = undefined, work = undefined) => {
    const found = locate(id, root, work)
    if (found === null) return false
    try {
      return lstatSync(found.file).isFile() && existsSync(found.file)
    } catch {
      return false
    }
  }

  const fileOf = (id) => {
    const found = locate(id)
    if (found === null) return null
    try {
      if (!lstatSync(found.file).isFile()) return null
      return found.file
    } catch {
      return null
    }
  }

  /**
   * 确保某份作品的缩略图已落盘。
   * @returns {Promise<{ok: true, cached: boolean} | {ok: false, reason: string}>}
   */
  const ensure = async (id) => {
    if (disposed) return { ok: false, reason: 'disposed' }
    const found = locate(id)
    if (found === null) return { ok: false, reason: 'not-a-page' }
    if (has(id)) return { ok: true, cached: true }
    if (now() < unavailableUntil) return { ok: false, reason: 'renderer-unavailable' }
    if (workFailed(found.name)) return { ok: false, reason: 'render-failed' }
    if (pending.has(found.name)) return pending.get(found.name)
    const job = queue.then(async () => {
      if (disposed) return { ok: false, reason: 'disposed' }
      if (has(id)) return { ok: true, cached: true }
      if (now() < unavailableUntil) return { ok: false, reason: 'renderer-unavailable' }
      if (workFailed(found.name)) return { ok: false, reason: 'render-failed' }
      try {
        mkdirSync(dir, { recursive: true })
      } catch {
        return { ok: false, reason: 'cache-unwritable' }
      }
      // 目录可能被替换成链接：只接受真实目录。
      try {
        if (!lstatSync(dir).isDirectory()) return { ok: false, reason: 'cache-unwritable' }
      } catch {
        return { ok: false, reason: 'cache-unwritable' }
      }
      let rendered = false
      let pageFailed = false
      try {
        rendered = await render({
          entryFile: found.entryFile,
          outFile: found.file,
          width: THUMB_WIDTH,
          height: THUMB_HEIGHT,
          signal: abort.signal,
          onPageFailure: () => {
            pageFailed = true
          },
        })
      } catch {
        rendered = false
        pageFailed = false
      }
      if (disposed) return { ok: false, reason: 'disposed' }
      if (rendered !== true || !existsSync(found.file)) {
        if (pageFailed) {
          // 页面级失败（导航超时 / 页面异常）：只冷却这份作品自己的缓存键，
          // 其它作品照常生成；否则一张坏页面会把整组卡片的落盘缩略图都拖回实时 iframe。
          markWorkFailed(found.name)
        } else {
          unavailableUntil = now() + COOLDOWN_MS
        }
        return { ok: false, reason: 'render-failed' }
      }
      failedUntil.delete(found.name)
      return { ok: true, cached: false }
    })
    const settled = job.catch(() => ({ ok: false, reason: 'render-failed' })).finally(() => {
      if (pending.get(found.name) === settled) pending.delete(found.name)
    })
    pending.set(found.name, settled)
    queue = settled.then(() => {}, () => {})
    return settled
  }

  /** 停用 / 卸载：中止排队与正在进行的截图，之后不再接受生成请求。 */
  const dispose = () => {
    if (disposed) return
    disposed = true
    try {
      abort.abort()
    } catch {
      // AbortController 已释放
    }
  }

  return { has, fileOf, ensure, dir, dispose }
}
