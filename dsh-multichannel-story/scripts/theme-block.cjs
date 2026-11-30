/**
 * 「配色数据块」豁免的共享实现。
 *
 * client.js 里只允许两块地方出现字面色值，它们都是**内容配色**（画预览色块用），不是界面配色：
 *   1. `mcs:themes` —— 风格/配色表（纸色 + 强调色），由 `scripts/sync-themes.mjs` 生成；
 *   2. `mcs:brand`  —— 自定义配色的基准色预设（只有基准色；收敛结果由上游渲染时现算），手写。
 * 检查「界面不允许写死颜色」的两处（scripts/check-package.cjs 与 test/client.test.mjs）都走这里，
 * 避免各写一份切片、各换一个锚点，最后悄悄把豁免范围撑大。
 *
 * 标记缺失时返回 ok=false、outside=原文：宁可让检查失败，也不要因为找不到标记就放行整个文件。
 */
'use strict'

const BEGIN = 'mcs:themes:begin'
const END = 'mcs:themes:end'
const BRAND_BEGIN = 'mcs:brand:begin'
const BRAND_END = 'mcs:brand:end'

/**
 * 把一对标记所在的整行从正文里剪掉，并单独返回这段内容。
 * 扩到整行是因为注释标记本身也在这一行上：标记里的 `mcs:themes` 字样会被当成重复的标记。
 *
 * @returns {{ ok: boolean, outside: string, block: string }}
 */
function cutBlock(source, beginMark, endMark) {
  const begin = source.indexOf(beginMark)
  const end = source.indexOf(endMark)
  if (begin === -1 || end === -1 || end < begin) {
    return { ok: false, outside: source, block: '' }
  }
  const lineStart = source.lastIndexOf('\n', begin) + 1
  const lineEnd = source.indexOf('\n', end)
  const after = lineEnd === -1 ? source.length : lineEnd
  return {
    ok: true,
    outside: source.slice(0, lineStart) + source.slice(after),
    block: source.slice(lineStart, after),
  }
}

/**
 * @param {string} source client.js 全文
 * @returns {{ ok: boolean, outside: string, palette: string, brandOk: boolean, brand: string }}
 *   outside 是「不该出现字面色值」的部分（两块数据都已剪掉）；palette / brand 各自的数据区。
 *   ok 只看主题块（老约定不变）；brandOk 单独给自定义配色块用。
 */
function splitThemes(source) {
  const themes = cutBlock(source, BEGIN, END)
  if (!themes.ok) return { ok: false, outside: source, palette: '', brandOk: false, brand: '' }
  const brand = cutBlock(themes.outside, BRAND_BEGIN, BRAND_END)
  return {
    ok: true,
    outside: brand.outside,
    palette: themes.block,
    brandOk: brand.ok,
    brand: brand.block,
  }
}

module.exports = { splitThemes, BEGIN, END, BRAND_BEGIN, BRAND_END }
