/**
 * tones-analyze.js 的单元测试：句长/段落/标点/人称/口头禅这些**数字**必须可复算。
 *
 * 全部用构造样本，不依赖网络、时间或真实文件；每个期望值都能手算出来，
 * 断言的是「统计正确」而不是「文案好看」。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  GOOD_SENTENCES,
  MIN_SENTENCES,
  SAMPLE_MAX_CHARS,
  analyzeToneSample,
  charCount,
  splitParagraphs,
  splitSentences,
} from '../tones-analyze.js'

/** 造一个长度正好 n 的句子（不含标点，句长就是 n）。 */
const sentenceOf = (n) => `${'字'.repeat(n)}。`
/** 用给定句长拼一段样本。 */
const sampleOf = (lengths) => lengths.map(sentenceOf).join('')

// ---------------------------------------------------------------- 字数与切句

test('charCount：标点、空白、括号引号、Markdown 记号都不算字', () => {
  assert.equal(charCount('甲乙丙'), 3)
  assert.equal(charCount('甲，乙。丙！'), 3)
  assert.equal(charCount('  甲 乙  '), 2)
  assert.equal(charCount('「甲」《乙》'), 2)
  // 贴一份 .md 时标题与加粗记号不该算进句长。
  assert.equal(charCount('## 甲乙'), 2)
  assert.equal(charCount('**甲乙**'), 2)
  // 破折号与省略号是标点，不算字。
  assert.equal(charCount('甲——乙……丙'), 3)
})

test('charCount：emoji 按一个字符算（.length 会算成两个）', () => {
  assert.equal(charCount('甲乙'), 2)
  assert.equal(charCount('🙂'), 1)
  assert.equal(charCount('甲🙂乙'), 3)
})

test('charCount：空值与非字符串回 0，不抛', () => {
  for (const value of [undefined, null, '', 42, {}]) assert.equal(charCount(value), 0)
})

test('splitSentences：只在句末标点断开，逗号顿号分号不断', () => {
  assert.deepEqual(splitSentences('第一句。第二句！第三句？'), ['第一句', '第二句', '第三句'])
  // 分号两侧在中文里常常还是同一条长句：按它切会把长句系统性算短。
  assert.deepEqual(splitSentences('甲，乙；丙、丁。戊'), ['甲，乙；丙、丁', '戊'])
  assert.deepEqual(splitSentences('甲……乙'), ['甲', '乙'])
})

test('splitSentences：只有标点/空白的碎片不算句子', () => {
  assert.deepEqual(splitSentences('。。。甲。！！'), ['甲'])
  assert.deepEqual(splitSentences('   '), [])
  assert.deepEqual(splitSentences(undefined), [])
})

test('splitParagraphs：优先按空行分段，没有空行时退回按换行', () => {
  assert.deepEqual(splitParagraphs('甲段\n\n乙段'), ['甲段', '乙段'])
  assert.deepEqual(splitParagraphs('甲段\n乙段'), ['甲段', '乙段'])
  assert.deepEqual(splitParagraphs('   '), [])
})

// ---------------------------------------------------------------- 拒绝的输入

test('analyzeToneSample：空样本 / 只有空白 → empty', () => {
  assert.equal(analyzeToneSample('').error, 'empty')
  assert.equal(analyzeToneSample('   \n  ').error, 'empty')
  assert.equal(analyzeToneSample(undefined).error, 'empty')
  assert.equal(analyzeToneSample(42).error, 'empty')
})

test('analyzeToneSample：超过上限 → too-long（不是截断后硬算）', () => {
  const tooLong = '字'.repeat(SAMPLE_MAX_CHARS + 1)
  assert.equal(analyzeToneSample(tooLong).error, 'too-long')
  // 正好等于上限要放行。
  assert.equal(analyzeToneSample('字'.repeat(SAMPLE_MAX_CHARS)).error, undefined)
})

// ---------------------------------------------------------------- 句长

test('analyzeToneSample：平均句长按「去标点后的字数」算', () => {
  const { stats } = analyzeToneSample(sampleOf([4, 3]))
  assert.equal(stats.sentence.avg, 3.5)
  assert.equal(stats.sample.sentences, 2)
})

test('analyzeToneSample：样本偏短时不给分位数（给个假分布比不给更糟）', () => {
  const { stats } = analyzeToneSample(sampleOf([10, 12, 14]))
  assert.equal(stats.reliable, 'short')
  assert.equal(stats.sentence.p25, null)
  assert.equal(stats.sentence.p75, null)
  // 平均值仍然给：它比「凭感觉编一个区间」有用。
  assert.equal(stats.sentence.avg, 12)
})

test('analyzeToneSample：句数够时给 P25 / P75 区间', () => {
  // 20 句：10 句 5 字 + 10 句 15 字 → 排序后 index round(19*.25)=5 → 5；round(19*.75)=14 → 15。
  const { stats } = analyzeToneSample(sampleOf([...Array(10).fill(5), ...Array(10).fill(15)]))
  assert.equal(stats.reliable, 'ok')
  assert.equal(stats.sentence.avg, 10)
  assert.equal(stats.sentence.p25, 5)
  assert.equal(stats.sentence.p75, 15)
})

test('analyzeToneSample：reliable 三档按句数分', () => {
  assert.equal(analyzeToneSample(sampleOf(Array(MIN_SENTENCES - 1).fill(8))).stats.reliable, 'short')
  assert.equal(analyzeToneSample(sampleOf(Array(MIN_SENTENCES).fill(8))).stats.reliable, 'ok')
  assert.equal(analyzeToneSample(sampleOf(Array(GOOD_SENTENCES - 1).fill(8))).stats.reliable, 'ok')
  assert.equal(analyzeToneSample(sampleOf(Array(GOOD_SENTENCES).fill(8))).stats.reliable, 'good')
})

test('analyzeToneSample：长短句占比按 40 / 10 字分界', () => {
  // 5 句：1 句 40 字（长）、3 句 10 字（短）、1 句 20 字。
  const { stats } = analyzeToneSample(sampleOf([40, 10, 10, 10, 20]))
  assert.equal(stats.sentence.longRatio, 20)
  assert.equal(stats.sentence.shortRatio, 60)
  assert.equal(stats.sentence.longest, 40)
})

test('analyzeToneSample：感叹句与疑问句占比按句子数算', () => {
  const text = '甲。乙！丙？丁。'
  const { stats } = analyzeToneSample(text)
  assert.equal(stats.sample.sentences, 4)
  assert.equal(stats.sentence.exclaimRatio, 25)
  assert.equal(stats.sentence.questionRatio, 25)
})

test('analyzeToneSample：一句里连打多个感叹号，比例也不会超过 100%', () => {
  // 回归：以前用「感叹号字符数 ÷ 句数」，这句能算出 300%，并原样写进用户保存的规范。
  const { stats } = analyzeToneSample('真的！！！太棒了！！！我服了！！！这也能行！！！')
  assert.equal(stats.sample.sentences, 4)
  assert.equal(stats.sentence.exclaimRatio, 100, '最多 100%')
  assert.ok(stats.sentence.questionRatio <= 100)
})

test('analyzeToneSample：单破折号与双破折号都算一次（中文里两种写法都常见）', () => {
  const single = analyzeToneSample('他说—这事成了。她又说—那句。').stats.punctuation.dash
  const double = analyzeToneSample('他说——这事成了。她又说——那句。').stats.punctuation.dash
  assert.ok(single > 0, '回归：单破折号以前被算成 0')
  assert.equal(single, double, '两种写法密度应一致')
  // 更长的破折号串也只算一次。
  assert.equal(analyzeToneSample('甲———乙。').stats.punctuation.dash,
    analyzeToneSample('甲—乙。').stats.punctuation.dash)
})

test('analyzeToneSample：引号按字符数（「」从不相邻出现，数相邻对永远是 0）', () => {
  const { stats } = analyzeToneSample('他说「这句话」，她还说「那句」。')
  assert.ok(stats.punctuation.quote > 0, '回归：以前这个指标恒为 0')
  // 两句各一对引号 = 4 个引号字符；字数（去掉标点）10 → 400/千字。
  assert.equal(stats.punctuation.quote, 400)
})

test('analyzeToneSample：省略号按连续串数，「……」只算一个', () => {
  const { stats } = analyzeToneSample('甲……乙。丙…丁。')
  assert.equal(stats.punctuation.ellipsis, 500, '2 串 / 4 字 × 1000')
})

// ---------------------------------------------------------------- 段落

test('analyzeToneSample：段落节奏（一句话成段的比例）', () => {
  // 三段：第一段 1 句、第二段 2 句、第三段 1 句 → 平均 1.3 句，一句话成段 66.7%。
  const text = `甲。\n\n乙。丙。\n\n丁。`
  const { stats } = analyzeToneSample(text)
  assert.equal(stats.paragraph.count, 3)
  assert.equal(stats.paragraph.avgSentences, 1.3)
  assert.equal(stats.paragraph.singleRatio, 66.7)
})

// ---------------------------------------------------------------- 标点 / 人称 / 数字

test('analyzeToneSample：标点按每千字报（分母是去掉标点后的字数）', () => {
  // 3 个字、2 个逗号 → 2/3*1000 = 666.7
  const { stats } = analyzeToneSample('我，你，他。')
  assert.equal(stats.sample.chars, 3)
  assert.equal(stats.punctuation.comma, 666.7)
  assert.equal(stats.punctuation.enumeration, 0)
})

test('analyzeToneSample：人称按每千字报，我 / 我们 / 你 分开计', () => {
  // 4 个字：我 我 你 他 → first 2/4、second 1/4
  const { stats } = analyzeToneSample('我。我。你。他。')
  assert.equal(stats.person.first, 500)
  assert.equal(stats.person.second, 250)
  assert.equal(stats.person.collective, 0)
})

test('analyzeToneSample：数字密度按每千字报', () => {
  // 5 个字（4 个数字 + 「年」，空格不算）→ 4/5*1000 = 800
  const { stats } = analyzeToneSample('2024 年')
  assert.equal(stats.digitsPer1000, 800)
})

// ---------------------------------------------------------------- 口头禅

test('analyzeToneSample：口头禅至少出现两次才报，按次数降序', () => {
  const { stats } = analyzeToneSample('其实这样。其实那样。说白了就是。说白了。反正。')
  // 两条都出现两次：次数相同保持候选表顺序（说白了 在 其实 前面），不额外排序。
  assert.deepEqual(stats.catchphrases.map((item) => item.word), ['说白了', '其实'])
  assert.deepEqual(stats.catchphrases.map((item) => item.count), [2, 2])
  // 只出现一次的「反正」不报。
  assert.equal(stats.catchphrases.some((item) => item.word === '反正'), false)
})

test('analyzeToneSample：口头禅最多报 6 条', () => {
  const words = ['说白了', '说真的', '讲真', '说实话', '反正', '其实', '好家伙', '问题是', '关键是', '不得不说']
  const { stats } = analyzeToneSample(words.map((word) => `${word}。${word}。`).join(''))
  assert.equal(stats.catchphrases.length, 6)
  // 降序：每条都出现两次，顺序稳定即可，只断言条数与结构。
  assert.ok(stats.catchphrases.every((item) => item.count === 2))
})

test('analyzeToneSample：语气词单独统计密度（单字不成口头禅）', () => {
  const { stats } = analyzeToneSample('走吧。走吧。')
  assert.ok(stats.particles['吧'] > 0)
  assert.equal(stats.catchphrases.length, 0, '单字不该被当成口头禅')
})

// ---------------------------------------------------------------- 结构完整性

test('analyzeToneSample：返回的字段齐全且都是有限数字（界面直接渲染，不能出 NaN）', () => {
  const { stats } = analyzeToneSample(sampleOf(Array(20).fill(12)))
  const numbers = [
    stats.sample.chars, stats.sample.sentences, stats.sample.paragraphs,
    stats.sentence.avg, stats.sentence.longest, stats.sentence.longRatio,
    stats.sentence.shortRatio, stats.sentence.exclaimRatio, stats.sentence.questionRatio,
    stats.paragraph.count, stats.paragraph.avgSentences, stats.paragraph.singleRatio,
    stats.digitsPer1000,
    ...Object.values(stats.punctuation), ...Object.values(stats.person),
  ]
  for (const value of numbers) assert.ok(Number.isFinite(value), `不是有限数字：${value}`)
  assert.deepEqual(Object.keys(stats.punctuation).sort(),
    ['colon', 'comma', 'dash', 'ellipsis', 'enumeration', 'exclaim', 'question', 'quote', 'semicolon'])
  assert.deepEqual(Object.keys(stats.person).sort(),
    ['collective', 'first', 'firstPlural', 'second', 'secondPlural'])
})

test('analyzeToneSample：纯标点样本不产生 NaN', () => {
  const { stats } = analyzeToneSample('。。。！！')
  assert.equal(stats.sample.sentences, 0)
  assert.equal(stats.sentence.avg, 0)
  assert.equal(stats.sentence.longRatio, 0)
})
