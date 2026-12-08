/**
 * dsh-multichannel-story — 文字语气的**样本统计**（Host 半区，纯函数、零依赖）。
 *
 * 用途只有一个：用户新建语气时贴一段自己写过的文字，这里把它量出来，
 * 填进「句式」「用词」两节的草稿，省掉「凭感觉编平均句长」那一步。
 *
 * # 它不做什么（重要）
 *
 * 它**不理解语义**。能算的是：句长分布、长短句配比、段落节奏、标点偏好、人称频率、
 * 口头禅密度。算不出来的是「这个人对读者什么姿态」「开头怎么起」「禁止什么」——
 * 那些是读内容才有的判断，硬翻译成统计就是编。所以调用方只能把结果当**两节草稿**，
 * 必须过用户的表单，不能直接存成一条语气（见 client.js 的分节表单）。
 *
 * # 为什么不放浏览器
 *
 * 纯文本统计在 Node 里用 `node:test` 直测，比为它搭一层假 React 干净；
 * 客户端半区也不必为它多背一份代码。样本只进本机 Host 进程，不出网、不落盘。
 */

/** 一次最多分析多少字符：256 KiB 足够一篇长文，也是请求体上限（见 index.js 的 analyze 路由）。 */
export const SAMPLE_MAX_CHARS = 256 * 1024

/**
 * 样本量门槛。分位数要有点意义至少得十几句：低于 `MIN_SENTENCES` 只给平均值，
 * 并标成 `short` 让界面提示「样本偏短」——给一个假分布比不给更糟。
 */
export const MIN_SENTENCES = 15
export const GOOD_SENTENCES = 40

/** 长短句的分界（含标点的字数按「字」算，见 charCount）。 */
const LONG_SENTENCE = 40
const SHORT_SENTENCE = 10

/** 句末标点：切句用。省略号与叹号问号都算句末（中文里它们常常就是句子结束）。 */
const SENTENCE_END = /[。！？!?…]+/u
/** 同一份规则的全局版：用来取「每一个句末标点串」，据此判断每句是怎么收的。 */
const SENTENCE_END_ALL = /[。！？!?…]+/gu

/**
 * 标点清单：逐项统计「每千字出现次数」，不参与句长计算。
 *
 * 三项字段：`key` / 参与计数的字符（可以是多个，比如全角与半角）/ 计数方式。
 * 计数方式有两种，选错会让指标永远为 0：
 *   - `chars`：按**字符**数，一个算一次（逗号、顿号、感叹号…）；
 *   - `runs`：按**连续串**数，「——」「……」本身就是一个标点，串多长都只算一次。
 * 直角引号必须按字符数：`「」` 从不相邻出现（真实文本是 `「引文」`），
 * 早先按「相邻对」数，结果这个指标永远是 0。
 */
const PUNCTUATION = [
  ['comma', ['，'], 'chars', '逗号'],
  ['enumeration', ['、'], 'chars', '顿号'],
  ['semicolon', ['；'], 'chars', '分号'],
  ['colon', ['：'], 'chars', '冒号'],
  // 破折号：单破折号「—」在中文里很常见，只认双破折号会把一半样本算成「不用破折号」。
  ['dash', ['—', '－'], 'runs', '破折号'],
  ['ellipsis', ['…'], 'runs', '省略号'],
  ['exclaim', ['！', '!'], 'chars', '感叹号'],
  ['question', ['？', '?'], 'chars', '问号'],
  ['quote', ['「', '」'], 'chars', '直角引号'],
]

/** 人称：分了「我 / 我们」「你 / 你们」「大家」三档，用来判断是自述、对话还是面向群体。 */
const PERSONS = [
  ['first', ['我']],
  ['firstPlural', ['我们', '咱们']],
  ['second', ['你', '您']],
  ['secondPlural', ['你们']],
  ['collective', ['大家', '各位']],
]

/**
 * 口头禅候选：两字以上的固定说法。
 *
 * 只放**虚词性、不承载主题**的说法。高频实词与专名绝不能进这份清单——
 * 一篇讲某公司的稿子里，「该公司」出现五十次，写进语气规范就会让以后每篇都带上它。
 */
const CATCHPHRASES = [
  '说白了', '说真的', '讲真', '说实话', '反正', '其实', '就那种', '好家伙',
  '你想想', '问题是', '关键是', '换句话说', '不得不说', '怎么说呢', '老实说',
  '不是吗', '对吧', '是吧', '也就是说', '顺便说一句', '简单说',
]

/**
 * 语气词（单字）：单独统计密度，和口头禅分开报——它们更像节奏，不像用词。
 * 只统计「有点像停顿」的那几个，不含「的/了/着」这类语法词。
 */
const PARTICLES = ['吧', '呢', '啊', '呀', '嘛', '哦', '啦', '哈']

/**
 * 不参与「字数」统计的字符：空白、标点、括号引号，以及 Markdown 记号（`#` `*` `>` 等）。
 * 它们算进句长只会让长句虚高——贴一份 .md 样本时，`## 标题` 里的井号不该算成字。
 */
const NON_TEXT = /[\s，。、；：！？!?…—－\(\)（）「」『』“”"'‘’《》〈〉【】\[\]«»·.,;:\-`#*>~|]/gu

/**
 * 「字数」：去掉空白、标点与括号引号之后的字符数。
 *
 * 用 `Array.from` 而不是 `.length`：`length` 是 UTF-16 码元，emoji 会被算成两个。
 * 作者不会因为样本里有一个 emoji 就改变判断，但「平均 14 字」这种数字不该被它带偏。
 */
export function charCount(text) {
  // 非字符串一律 0：`String(42)` 会得到 "42"，在统计里变成一个「两个字」的假样本。
  if (typeof text !== 'string') return 0
  return Array.from(text.replace(NON_TEXT, '')).length
}

/** 每千字的频率：分母为 0 时回 0（空样本不产生 NaN）。 */
function per1000(count, chars) {
  return chars === 0 ? 0 : Math.round((count / chars) * 1000 * 10) / 10
}

/** 分位数（最近秩法）：p 取 0–1，返回该位置的样本值。空数组回 0。 */
function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)))
  return sorted[index]
}

/**
 * 数「连续串」出现多少次：`——` 与 `—` 都算 1 次，`———` 也只算 1 次。
 * 中文里的破折号 / 省略号本身就是一个标点，长度视书写习惯而定，按字符数会重复计数。
 * @param {string} haystack
 * @param {string} mark 单个字符
 * @returns {number}
 */
function countRuns(haystack, mark) {
  if (mark === '') return 0
  const escaped = mark.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return (haystack.match(new RegExp(`[${escaped}]+`, 'gu')) ?? []).length
}

/** 按标点表的口径数一次：`chars` 逐个字符数，`runs` 按连续串数。 */
function countMarks(text, marks, mode) {
  return marks.reduce((sum, mark) => sum + (mode === 'runs' ? countRuns(text, mark) : countAll(text, mark)), 0)
}

/** 数一个子串出现多少次（子串为空时回 0，避免无限循环）。 */
function countAll(haystack, needle) {
  if (needle === '') return 0
  let count = 0
  let from = 0
  while (true) {
    const at = haystack.indexOf(needle, from)
    if (at === -1) return count
    count += 1
    from = at + needle.length
  }
}

/**
 * 切句。返回句子原文（已 trim、已去掉空串）。
 *
 * 只有句末标点才算断句；逗号顿号分号都不断——中文里分号两侧常常还是一条完整的长句，
 * 按它切开会把「长句」系统性算短。
 * @param {string} text
 * @returns {string[]}
 */
export function splitSentences(text) {
  return String(text ?? '')
    .split(SENTENCE_END)
    .map((sentence) => sentence.trim())
    // 只剩标点/空白的碎片不算句子。
    .filter((sentence) => charCount(sentence) > 0)
}

/**
 * 切段：空行分段；整篇没有空行时退回按换行分段（很多粘贴来的草稿是一行一段）。
 * @param {string} text
 * @returns {string[]}
 */
export function splitParagraphs(text) {
  const source = String(text ?? '').trim()
  if (source === '') return []
  const blocks = source.split(/\n\s*\n/u).map((block) => block.trim()).filter((block) => block !== '')
  if (blocks.length >= 2) return blocks
  return source.split(/\n+/u).map((block) => block.trim()).filter((block) => block !== '')
}

/** 取两个小数的一份「区间」字符串用不到格式化，这里只保留一位小数。 */
const round1 = (value) => Math.round(value * 10) / 10

/**
 * 分析一段样本文字。
 *
 * 成功时回 `{ stats }`；样本为空 / 太长时回 `{ error }`（错误码由路由翻成 4xx，
 * 客户端按码显示文案）。**样本太短不算错误**：照样算，只是 `reliable` 标成 `short`。
 *
 * @param {unknown} raw 用户粘贴或上传的文本
 * @returns {{ stats: object } | { error: 'empty' | 'too-long' }}
 */
export function analyzeToneSample(raw) {
  const text = typeof raw === 'string' ? raw : ''
  if (text.trim() === '') return { error: 'empty' }
  // 按码点算长度：和 charCount 同一把尺子，别一个说有 200 KB 一个说没有。
  if (Array.from(text).length > SAMPLE_MAX_CHARS) return { error: 'too-long' }

  const chars = charCount(text)
  const sentences = splitSentences(text)
  const lengths = sentences.map(charCount).filter((length) => length > 0)
  const sorted = [...lengths].sort((left, right) => left - right)
  const sentenceCount = lengths.length
  const totalLength = lengths.reduce((sum, length) => sum + length, 0)

  const reliable = sentenceCount >= GOOD_SENTENCES
    ? 'good'
    : sentenceCount >= MIN_SENTENCES ? 'ok' : 'short'

  const paragraphs = splitParagraphs(text)
  const paragraphSentences = paragraphs.map((block) => splitSentences(block).length)
  const singleSentenceParagraphs = paragraphSentences.filter((count) => count === 1).length

  const punctuation = {}
  for (const [key, marks, mode] of PUNCTUATION) {
    punctuation[key] = per1000(countMarks(text, marks, mode), chars)
  }
  const person = {}
  for (const [key, marks] of PERSONS) {
    person[key] = per1000(marks.reduce((sum, mark) => sum + countAll(text, mark), 0), chars)
  }

  const particles = {}
  for (const mark of PARTICLES) {
    const density = per1000(countAll(text, mark), chars)
    if (density > 0) particles[mark] = density
  }

  // 口头禅：至少出现两次才算「习惯」，只出现一次的词多半是偶然。
  const catchphrases = CATCHPHRASES
    .map((word) => ({ word, count: countAll(text, word) }))
    .filter((item) => item.count >= 2)
    .sort((left, right) => right.count - left.count)
    .slice(0, 6)

  // 句末标点串：一个句子一个。据此判断「这句是用什么收的」。
  // 早先这里是「感叹号字符数 ÷ 句数」——一句里连打三个感叹号就能算出 300%，
  // 而那个数字会原样写进用户保存的语气规范。
  const terminators = String(text).match(SENTENCE_END_ALL) ?? []
  const exclaimSentences = terminators.filter((run) => /[！!]/u.test(run)).length
  const questionSentences = terminators.filter((run) => /[？?]/u.test(run)).length

  return {
    stats: {
      sample: { chars, sentences: sentenceCount, paragraphs: paragraphs.length },
      reliable,
      sentence: {
        avg: sentenceCount === 0 ? 0 : round1(totalLength / sentenceCount),
        // 样本偏短时分位数没有意义，给 null 让界面只说平均值。
        p25: reliable === 'short' ? null : percentile(sorted, 0.25),
        p75: reliable === 'short' ? null : percentile(sorted, 0.75),
        longest: sorted.length === 0 ? 0 : sorted[sorted.length - 1],
        longRatio: sentenceCount === 0 ? 0 : round1((lengths.filter((length) => length >= LONG_SENTENCE).length / sentenceCount) * 100),
        shortRatio: sentenceCount === 0 ? 0 : round1((lengths.filter((length) => length <= SHORT_SENTENCE).length / sentenceCount) * 100),
        exclaimRatio: sentenceCount === 0 ? 0 : round1((exclaimSentences / sentenceCount) * 100),
        questionRatio: sentenceCount === 0 ? 0 : round1((questionSentences / sentenceCount) * 100),
      },
      paragraph: {
        count: paragraphs.length,
        avgSentences: paragraphs.length === 0 ? 0 : round1(paragraphSentences.reduce((sum, count) => sum + count, 0) / paragraphs.length),
        singleRatio: paragraphs.length === 0 ? 0 : round1((singleSentenceParagraphs / paragraphs.length) * 100),
      },
      punctuation,
      person,
      particles,
      catchphrases,
      digitsPer1000: per1000(countAll(text, '0') + countAll(text, '1') + countAll(text, '2') + countAll(text, '3')
        + countAll(text, '4') + countAll(text, '5') + countAll(text, '6') + countAll(text, '7')
        + countAll(text, '8') + countAll(text, '9'), chars),
    },
  }
}
