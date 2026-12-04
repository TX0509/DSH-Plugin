/**
 * 网页后处理：删除工具品牌页脚、按栏宽收窄竖幅人像。
 *
 * 单独成文件是为了能单测：这段逻辑以前写在 mcs.mjs 里，命中 0 次也照样打印
 * “页脚已清理 / N 条规则”，把“没做”说成“做了”。现在它只返回事实
 * （删了几处、CSS 有没有真插进去、页脚是不是还残留），由调用方决定失败还是警告。
 *
 * 纯函数：不读盘、不打印、不改入参。
 */

/** 渲染器输出的工具页脚整块标签（中英文各一份），整块删除。 */
const TOOL_FOOTER_BLOCKS = [
  '<footer><p>归藏 Page · Built with constrained HTML</p></footer>',
  '<footer><p>歸藏 Page · Built with constrained HTML</p></footer>',
]

/** 页脚品牌串：即使标签结构变了，只要还能看到这个串就说明没清干净。 */
const TOOL_FOOTER_MARKERS = [
  '归藏 Page · Built with constrained HTML',
  '歸藏 Page · Built with constrained HTML',
]

/** 竖图文件名里绝不该出现的字符：尖括号会被当成 HTML/CSS 结构，控制字符/换行会截断规则。 */
const INVALID_FIGURE_NAME = /[\u0000-\u001F\u007F<>]/u

/**
 * 转义 CSS 属性选择器里的值（防御性）：反斜杠与双引号转义；`<` / `>` 用 CSS 十六进制转义
 * （`\3c ` / `\3e `）后再拼进选择器；CR/LF 直接剥离，避免把一条规则拆成两行。
 * 正常情况下 postProcessPage 会先用 assertFigureName 挡住非法名字，这里是最后一道保险。
 * 导出是为了单测能直接验证这层转义。
 */
export function escapeAttribute(value) {
  return String(value)
    .replace(/[\r\n]+/gu, '')
    .replace(/[\u0000-\u001F\u007F]/gu, '')
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('<', '\\3c ')
    .replaceAll('>', '\\3e ')
}

/** 竖图文件名必须是安全的普通文本；非法时抛错（保持纯函数，不打印、不静默降级）。 */
function assertFigureName(name) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new TypeError('postProcessPage 的 figureCaps[].name 必须是非空字符串')
  }
  if (INVALID_FIGURE_NAME.test(name)) {
    throw new TypeError(`postProcessPage 的 figureCaps[].name 含非法字符（<、>、控制字符或换行）：${JSON.stringify(name)}`)
  }
}

/**
 * 给 http(s) 外链补 `target="_blank" rel="noopener"`。
 *
 * 背景：作品预览是沙箱 iframe（无 allow-top-navigation），没有 target 的链接点击会被
 * 沙箱吞掉、表现为「点了没反应」。补上 target 后，配合 iframe 的 allow-popups，
 * 点击就在新标签页打开；同页锚点（#toc）与 mailto/tel 保持原样，不改导航行为。
 *
 * 跳过：非 http(s)、已有 target、页面内的 # 锚点。返回改动条数供调用方如实报告。
 */
export function decorateExternalLinks(html) {
  if (typeof html !== 'string') throw new TypeError('decorateExternalLinks 需要 HTML 字符串')
  let decorated = 0
  const next = html.replace(/<a\b([^>]*)>/giu, (tag, attrs) => {
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(attrs)
    const url = href === null ? '' : (href[1] ?? href[2] ?? '').trim()
    if (!/^https?:\/\//iu.test(url)) return tag
    if (/\btarget\s*=/iu.test(attrs)) return tag
    decorated += 1
    const hasRel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(attrs)
    if (hasRel === null) return `<a${attrs} target="_blank" rel="noopener">`
    const value = hasRel[1] ?? hasRel[2] ?? ''
    if (/\bnoopener\b/iu.test(value)) return `<a${attrs} target="_blank">`
    const nextRel = value.trim() === '' ? 'noopener' : `${value.trim()} noopener`
    return `<a${attrs.replace(hasRel[0], `rel="${nextRel}"`)} target="_blank">`
  })
  return { html: next, decorated }
}

/**
 * 对渲染结果做三条后处理（删工具页脚、外链开新标签页、竖图收窄），并如实报告是否生效。
 * @param {string} html - 渲染器写出的完整 HTML。
 * @param {ReadonlyArray<{name: string, width: string, height: string}>} [figureCaps] - 需要收窄的竖图。
 * @returns {{html: string, footerRemoved: number, leftoverFooter: boolean, figureRules: number, figureCssInjected: boolean, headMissing: boolean}}
 *   `leftoverFooter` 为 true 表示页脚还留在页面里；`headMissing` 为 true 表示有规则但页面没有 `</head>`，
 *   CSS 无处可插。两种都需要调用方按失败处理，而不是继续打印成功。
 */
export function postProcessPage(html, figureCaps = []) {
  if (typeof html !== 'string') throw new TypeError('postProcessPage 需要 HTML 字符串')
  if (!Array.isArray(figureCaps)) throw new TypeError('postProcessPage 的 figureCaps 必须是数组')

  let next = html
  let footerRemoved = 0
  for (const block of TOOL_FOOTER_BLOCKS) {
    const parts = next.split(block)
    const hits = parts.length - 1
    if (hits === 0) continue
    footerRemoved += hits
    next = parts.join('')
  }
  const leftoverFooter = TOOL_FOOTER_MARKERS.some((marker) => next.includes(marker))

  const linkResult = decorateExternalLinks(next)
  next = linkResult.html
  const externalLinksDecorated = linkResult.decorated

  let figureRules = 0
  let figureCssInjected = false
  if (figureCaps.length > 0 && next.includes('</head>')) {
    const rules = []
    for (const cap of figureCaps) {
      const name = cap?.name ?? ''
      assertFigureName(name)
      const width = String(cap?.width ?? '').trim()
      const height = String(cap?.height ?? '').trim()
      if (!/^\d+$/u.test(width) || !/^\d+$/u.test(height)) {
        throw new TypeError(`postProcessPage 的 figureCaps[].width/height 必须是像素数（收到：${width}x${height}）`)
      }
      const attribute = escapeAttribute(name)
      rules.push(`.section > .figure-card:has(img[src*="${attribute}"]){max-width:${width}px;margin-left:auto;margin-right:auto}`)
      rules.push(`.section > .figure-card:has(img[src*="${attribute}"]) img{width:100%;height:${height}px;object-fit:cover;object-position:center 18%}`)
    }
    const css = `<style id="task-figure-tuning">\n${rules.join('\n')}\n</style>\n`
    next = next.replace('</head>', `${css}</head>`)
    figureRules = figureCaps.length
    figureCssInjected = true
  }

  return {
    html: next,
    footerRemoved,
    leftoverFooter,
    figureRules,
    figureCssInjected,
    headMissing: figureCaps.length > 0 && !figureCssInjected,
    externalLinksDecorated,
  }
}
