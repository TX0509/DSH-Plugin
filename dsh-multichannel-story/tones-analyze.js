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

/**
 * 句末标点：切句用。省略号与叹号问号都算句末（中文里它们常常就是句子结束）。
 *
 * 中文句末标点保持原样：连续一串（`。。。`、`！！`）算一处断开。ASCII 的 `!` / `?` 也在里面，
 * 它们本来就是句末，行为不动。
 *
 * ASCII 句点 `.` 也算句末，但要加两道闸，否则小数点和版本号会把句子切碎：
 *   - 后面必须是空白或字符串结尾：`3.5 元`、`v1.20.0`、`a.b.c` 这类行内点不切（这一条已经挡住小数）；
 *   - 前面不能是数字：专门放过 `1. 第一点` 这种 Markdown 有序列表记号——
 *     列表项不是句子，按句末切开会把它们各算成一句短句，把长短句配比带偏。
 * 代价是「It costs 42. Then…」这种以数字收尾的英文句子不切，比把列表拆碎更划算。
 * 早先没有 ASCII 句点，一段四句英文会被算成 1 句、平均句长虚高一倍。
 */
const SENTENCE_END_RUN = '[。！？!?…]+'
/** 单独一个 ASCII 句点：`(?<![0-9])` 放过有序列表记号，`(?=\s|$)` 挡行内点与小数。 */
const SENTENCE_END_PERIOD = '(?<![0-9])\\.(?=\\s|$)'
/**
 * 一处句末标点。切句和取「句末标点串」共用这一份定义——
 * 两边规则一旦不同，「感叹句占比」的分母和分子就会互相打架。
 */
const SENTENCE_END_UNIT = `(?:${SENTENCE_END_RUN}|${SENTENCE_END_PERIOD})`

/**
 * 全局版：切句时逐个扫「每一处句末标点串」，串本身留着给占比用（见 splitSentenceParts）。
 * 必须先有一份能全局迭代的定义，`split` 会丢掉标点，占比就没法回答「这句怎么收的」。
 */
const SENTENCE_END_ALL = new RegExp(`${SENTENCE_END_UNIT}+`, 'gu')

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

/**
 * 人称：分了「我 / 我们」「你 / 你们」「大家」三档，用来判断是自述、对话还是面向群体。
 *
 * **顺序有意义**：同一位置取最长匹配，复数写法排在单数前面，档与档之间才互斥。
 * 早先是每档各自数一遍子串，`我们` 会同时命中 `我`，于是「第一人称」被算了两遍——
 * 而下游（client.js）把 first + firstPlural 相加写进规范，复数就重复计了一次。
 * 现在改成一次扫描：`我们|咱们|你们|大家|各位|我|你|您`，每个位置只归一个档。
 */
const PERSON_TOKENS = [
  ['firstPlural', ['我们', '咱们']],
  ['secondPlural', ['你们']],
  ['collective', ['大家', '各位']],
  ['first', ['我']],
  ['second', ['你', '您']],
]
/** 返回结构里各档的固定顺序（保持不变，界面按这个顺序读）。 */
const PERSON_KEYS = ['first', 'firstPlural', 'second', 'secondPlural', 'collective']
/** 单次扫描用的正则：按上表顺序拼，长的在前。 */
const PERSON_PATTERN = new RegExp(PERSON_TOKENS.flatMap(([, marks]) => marks).join('|'), 'gu')
/** 命中的写法 → 归哪一档。 */
const PERSON_OF = new Map(PERSON_TOKENS.flatMap(([key, marks]) => marks.map((mark) => [mark, key])))

/** 数人称：一次扫描，每个命中只归一个档，各档之和等于人称词的总出现次数。 */
function countPersons(text) {
  const counts = Object.fromEntries(PERSON_KEYS.map((key) => [key, 0]))
  for (const match of text.matchAll(PERSON_PATTERN)) {
    const key = PERSON_OF.get(match[0])
    if (key) counts[key] += 1
  }
  return counts
}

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
 *
 * Markdown 结构字符补齐到 `= _ < > / %`：否则 setext 标题的 `====`、`__加粗__` 的下划线、
 * HTML 标签的尖括号都会被算成字。它们抬高的不只是句长，还抬高所有 per1000 的分母。
 * 只加这几个：`+ & @` 之类既可能是正文也可能是记号，动了会让既有口径漂移。
 */
const NON_TEXT = /[\s，。、；：！？!?…—－\(\)（）「」『』“”"'‘’《》〈〉【】\[\]«»·.,;:\-`#*>~|=_<>\/%]/gu

/** 数字：半角与全角一起数（`２０２４` 和 `2024` 都是四个数字），单次扫描。 */
const DIGITS = /[0-9０-９]/gu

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
  return splitSentenceParts(text)
    .map((part) => part.text.trim())
    // 只剩标点/空白的碎片不算句子。
    .filter((sentence) => charCount(sentence) > 0)
}

/**
 * 切句，并且保留每句是**用什么标点收的**。
 *
 * `splitSentences` 丢掉句末标点后就无法回答「这一句是问句吗」，早先的占比是拿
 * 「全文的句末标点串数」当分子、拿「过滤后的句子数」当分母——两者并不是同一组东西：
 * `「走吗？」\n「？」\n「？」` 只有一个真正的句子，却有 3 个标点串，能算出 300%，
 * 而那个数字会原样写进用户保存的语气规范。现在两边都从这里出，占比不可能超过 100%。
 * @param {string} text
 * @returns {{ text: string, end: string }[]}
 */
export function splitSentenceParts(text) {
  const source = String(text ?? '')
  const parts = []
  let from = 0
  for (const match of source.matchAll(SENTENCE_END_ALL)) {
    const at = match.index + match[0].length
    parts.push({ text: source.slice(from, match.index), end: match[0] })
    from = at
  }
  if (from < source.length) parts.push({ text: source.slice(from), end: '' })
  return parts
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
  // 句子与「它是怎么收的」一次算出来：占比的分子分母必须来自同一组句子（见 splitSentenceParts）。
  const sentenceParts = splitSentenceParts(text)
    .map((part) => ({ ...part, length: charCount(part.text) }))
    .filter((part) => part.length > 0)
  const lengths = sentenceParts.map((part) => part.length)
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
  const personCounts = countPersons(text)
  for (const key of PERSON_KEYS) person[key] = per1000(personCounts[key], chars)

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

  // 每一句是用什么收的：直接看保留下来的那些句子，不再另数一遍标点串。
  // 早先这里是「感叹号字符数 ÷ 句数」——一句里连打三个感叹号就能算出 300%；
  // 后来改成数标点串，但分子分母仍不是同一组（会被只剩标点的碎片放大），照样能超 100%。
  const exclaimSentences = sentenceParts.filter((part) => /[！!]/u.test(part.end)).length
  const questionSentences = sentenceParts.filter((part) => /[？?]/u.test(part.end)).length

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
      // 半角与全角数字一起数：全角 `２０２４` 也是数字，早先只认 0-9 会把它算成 0。
      digitsPer1000: per1000((String(text).match(DIGITS) ?? []).length, chars),
    },
  }
}
