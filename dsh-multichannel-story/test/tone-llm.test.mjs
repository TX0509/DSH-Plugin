/**
 * tone-llm.js（链接 → 一整条语气）的单元测试。
 *
 * 全程用假 llm / web：不发网络请求、不碰真实模型，也不读任何 Key。
 * 覆盖的是我们自己的那层契约——能力判断、抓取降级、流式拼装、JSON 解析与校验。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  EXTRACT_MAX_SOURCE_CHARS,
  createToneExtractor,
  fitSections,
  htmlToText,
  parseExtraction,
} from '../tone-llm.js'

/** 一个按顺序吐 chunk 的假模型：可以给文本、也可以给失败收尾。 */
function fakeLlm({ text = '', finishKind = 'stop', failAt = -1, onRequest } = {}) {
  return {
    stream(request) {
      if (typeof onRequest === 'function') onRequest(request)
      if (failAt === 0) throw new Error('adapter blew up')
      return (async function* generate() {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        const pieces = text.match(/[\s\S]{1,20}/gu) ?? []
        for (const piece of pieces) yield { type: 'text-delta', index: 0, text: piece }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } }
        if (finishKind === 'error') {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'upstream' } } }
          return
        }
        if (finishKind === 'aborted') {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'aborted' } } }
          return
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

/** 假抓取：返回一段 html 或直接失败。 */
function fakeWeb({ html = '<p>正文</p>', statusCode = 200, throws = false } = {}) {
  return {
    async fetch() {
      if (throws) throw new Error('blocked')
      return { url: 'https://example.com/a', statusCode, body: { kind: 'html', content: html }, truncated: false }
    },
  }
}

const GOOD_JSON = JSON.stringify({
  name: '克制陈述',
  hint: '社会民生与调查类的事实陈述',
  voice: '- 记录者，不是评论员。\n- 信任来自不加工。',
  sentence: '- 平均句长 14 字，多数落在 11–18 字。\n- 长句（40 字以上）占 6%。',
  words: '- 多用具体名词与数字，少用形容词。\n- 不用感叹号。',
  structure: '- 段落 2–4 句。\n- 判断句单独成段。',
  never: '- 不用感叹号收句。\n- 不向读者发问。',
})

const extractor = (overrides = {}) => createToneExtractor({
  getLlm: () => fakeLlm({ text: GOOD_JSON }),
  getWeb: () => fakeWeb(),
  getModel: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }),
  ...overrides,
})

test('htmlToText：去脚本样式与标签，段落保留换行', () => {
  const html = '<div><style>a{}</style><h1>标题</h1><p>第一段&amp;实体</p><script>x()</script><p>第二段<br>换行</p></div>'
  const text = htmlToText(html)
  assert.ok(!text.includes('<'), '标签要清掉')
  assert.ok(!text.includes('a{}'), '样式要清掉')
  assert.ok(!text.includes('x()'), '脚本要清掉')
  assert.ok(text.includes('标题'))
  assert.ok(text.includes('第一段&实体'))
  assert.ok(text.includes('第二段\n换行'))
  assert.equal(htmlToText(''), '')
  assert.equal(htmlToText(null), '')
})

test('parseExtraction：剥掉 ```json 围栏和多出来的废话', () => {
  const parsed = parseExtraction(`好的，这是结果：\n\`\`\`json\n${GOOD_JSON}\n\`\`\`\n希望有用。`)
  assert.equal(parsed.name, '克制陈述')
  assert.ok(parsed.sections.voice.includes('记录者'))
  assert.equal(Object.keys(parsed.sections).sort().join(','), 'never,sentence,structure,voice,words')
})

test('parseExtraction：模型自带的小节标题会被剥掉（标题由界面统一加）', () => {
  const parsed = parseExtraction(JSON.stringify({
    ...JSON.parse(GOOD_JSON),
    voice: '## 声音\n- 记录者。',
  }))
  assert.equal(parsed.sections.voice, '- 记录者。')
})

test('parseExtraction：不是 JSON / 缺名称 / 正文太短都算 bad-output', () => {
  for (const raw of ['我觉得挺好的', '{}', JSON.stringify({ name: '', voice: 'x' }), JSON.stringify({ name: 'x' })]) {
    assert.throws(() => parseExtraction(raw), (error) => error.code === 'bad-output', raw.slice(0, 20))
  }
})

test('parseExtraction：模型写超了就按行裁到 2000 以内，不再整条丢弃', () => {
  // 回归：早先是 `body.length > 2000 → bad-output`，模型只要多写一点，整条结果就被丢掉，
  // 用户白等一次请求；现在裁尾部、保留结构，并在预览里让用户自己看裁到哪儿。
  const longVoice = Array.from({ length: 80 }, (_, index) => `- 声音第 ${index} 条：这里是一句足够长的描述，用来把正文撑过上限。`).join('\n')
  const raw = JSON.stringify({
    name: '啰嗦的语气',
    hint: '写得很长的模型输出',
    voice: longVoice,
    sentence: '- 平均句长 14 字，多数落在 11–18 字。',
    words: '- 多用具体名词，少用形容词。',
    structure: '- 段落 2–4 句。',
    never: '- 不用感叹号收句。',
  })
  const parsed = parseExtraction(raw)
  // 短节原样保留，长节被裁：整条规范仍然可存（80–2000 字）。
  assert.equal(parsed.sections.sentence, '- 平均句长 14 字，多数落在 11–18 字。')
  assert.equal(parsed.sections.never, '- 不用感叹号收句。')
  assert.ok(parsed.sections.voice.startsWith('- 声音第 0 条'), '从头保留，裁的是尾部')
  assert.ok(parsed.sections.voice.length < longVoice.length, '长节要被裁短')
  const fitted = fitSections(parsed.sections)
  assert.ok(fitted.body.length <= 2000, `正文 ${fitted.body.length} 字，必须能存进语气库`)
  assert.ok(fitted.body.length >= 80)
  assert.ok(fitted.body.indexOf('## 声音') < fitted.body.indexOf('## 不许'), '节的顺序不变')
})

test('fitSections：没有换行的超长整段按字数裁，不会为了删一行丢掉整节', () => {
  const fitted = fitSections({
    voice: '一'.repeat(2600),
    sentence: '- 平均句长 14 字。',
    words: '',
    structure: '',
    never: '',
  })
  assert.ok(fitted.sections.voice.length > 0, '整段也要留内容，不是清空')
  assert.ok(fitted.body.length <= 2000)
  assert.ok(fitted.body.startsWith('## 声音'))
  // 空节不写标题。
  assert.ok(!fitted.body.includes('## 用词'))
})

test('capability：模型与默认模型都要在；抓取能力单独报 canFetch', () => {
  assert.deepEqual(extractor().capability(), {
    available: true,
    provider: 'deepseek-official',
    model: 'deepseek-v4-flash',
    canFetch: true,
  })
  assert.equal(createToneExtractor({ getLlm: () => undefined }).capability().reason, 'no-llm')
  assert.equal(createToneExtractor({ getLlm: () => fakeLlm(), getModel: () => undefined, getWeb: () => fakeWeb() }).capability().reason, 'no-model')
  // 没有 web 不等于「用不了模型」：贴来的文字照样能提炼，只是链接抓不了。
  // 早先这里整体判成不具备，结果宿主缺抓取能力时自己的稿子也只能走本地统计。
  const noWeb = createToneExtractor({ getLlm: () => fakeLlm(), getModel: () => ({ provider: 'p', model: 'm' }) }).capability()
  assert.deepEqual(noWeb, { available: true, provider: 'p', model: 'm', canFetch: false })
  // getter 自己抛错也不能让调用方炸：当成不具备。
  assert.equal(createToneExtractor({ getLlm: () => { throw new Error('boom') } }).capability().available, false)
})

test('run：链接 → 抓正文 → 调模型 → 7 个字段', async () => {
  const requests = []
  const tone = extractor({
    getLlm: () => fakeLlm({ text: GOOD_JSON, onRequest: (request) => requests.push(request) }),
  })
  const result = await tone.run({ url: 'https://example.com/a' })
  assert.equal(result.name, '克制陈述')
  assert.equal(result.model, 'deepseek-official/deepseek-v4-flash')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].provider, 'deepseek-official')
  assert.equal(requests[0].model, 'deepseek-v4-flash')
  // 素材进的是 user 消息，指令进 system：模型要能分清「要求」和「样本」。
  assert.ok(requests[0].system.includes('JSON'))
  const user = requests[0].messages[0].content[0].text
  assert.ok(user.includes('【素材开始】') && user.includes('【素材结束】'))
  assert.ok(user.includes('正文'), '抓到的正文要带进去')
})

test('run：抓取失败 / 空正文 / 非 http 链接各有自己的错误码', async () => {
  const failingFetch = extractor({ getWeb: () => fakeWeb({ throws: true }) })
  await assert.rejects(failingFetch.run({ url: 'https://example.com/a' }), (error) => error.code === 'fetch-failed')
  const empty = extractor({ getWeb: () => fakeWeb({ html: '   ' }) })
  await assert.rejects(empty.run({ url: 'https://example.com/a' }), (error) => error.code === 'empty-source')
  const noWeb = extractor({ getWeb: () => undefined })
  await assert.rejects(noWeb.run({ url: 'https://example.com/a' }), (error) => error.code === 'fetch-unavailable')
  await assert.rejects(extractor().run({}), (error) => error.code === 'bad-request')
})

test('run：模型中途报错走 model-failed，不把半截输出当结果', async () => {
  const failing = extractor({ getLlm: () => fakeLlm({ text: GOOD_JSON, finishKind: 'error' }) })
  await assert.rejects(failing.run({ url: 'https://example.com/a' }), (error) => error.code === 'model-failed')
  const aborted = extractor({ getLlm: () => fakeLlm({ text: GOOD_JSON, finishKind: 'aborted' }) })
  await assert.rejects(aborted.run({ url: 'https://example.com/a' }), (error) => error.code === 'aborted')
})

test('run：没有模型服务时先回 llm-unavailable（不白抓一次页面）', async () => {
  let fetched = 0
  const tone = createToneExtractor({
    getLlm: () => undefined,
    getWeb: () => ({ async fetch() { fetched += 1; return { statusCode: 200, body: { kind: 'text', content: 'x' } } } }),
    getModel: () => ({ provider: 'p', model: 'm' }),
  })
  await assert.rejects(tone.run({ url: 'https://example.com/a' }), (error) => error.code === 'llm-unavailable')
  assert.equal(fetched, 0)
})

test('run：直接给文字时不需要 web 也能用', async () => {
  const tone = createToneExtractor({
    getLlm: () => fakeLlm({ text: GOOD_JSON }),
    getModel: () => ({ provider: 'p', model: 'm' }),
    // 注意：没有 getWeb
  })
  // 只有链接才需要抓取；文字路径不该被 web 缺失挡住。
  await assert.rejects(tone.run({ url: 'https://example.com/a' }), (error) => error.code === 'fetch-unavailable')
  const result = await tone.run({ text: '一段写过的文字。' })
  assert.equal(result.name, '克制陈述')
  assert.equal(result.model, 'p/m')
})

test('run：超长素材截到上限，不会把整篇塞给模型', async () => {
  const requests = []
  const tone = extractor({ getLlm: () => fakeLlm({ text: GOOD_JSON, onRequest: (request) => requests.push(request) }) })
  await tone.run({ text: '字'.repeat(EXTRACT_MAX_SOURCE_CHARS + 5000) })
  const user = requests[0].messages[0].content[0].text
  assert.ok(user.length < EXTRACT_MAX_SOURCE_CHARS + 200, '素材要在上限附近，不能整篇带进去')
})

// ---------------------------------------------------------------- 请求字段与取消/超时语义（回归）

test('run：reasoningEffort 缺省 / 空串 / 纯空白时不发送该字段，有值时才带上', async () => {
  const capture = async (selection) => {
    const requests = []
    const tone = createToneExtractor({
      getLlm: () => fakeLlm({ text: GOOD_JSON, onRequest: (request) => requests.push(request) }),
      getModel: () => selection,
    })
    await tone.run({ text: '一段写过的文字。' })
    return requests[0]
  }
  for (const selection of [
    { provider: 'p', model: 'm' },
    { provider: 'p', model: 'm', reasoningEffort: undefined },
    { provider: 'p', model: 'm', reasoningEffort: null },
    { provider: 'p', model: 'm', reasoningEffort: '' },
    { provider: 'p', model: 'm', reasoningEffort: '   ' },
  ]) {
    const request = await capture(selection)
    assert.equal(Object.hasOwn(request, 'reasoningEffort'), false, `不应发送 reasoningEffort：${JSON.stringify(selection)}`)
  }
  const withEffort = await capture({ provider: 'p', model: 'm', reasoningEffort: ' high ' })
  assert.equal(withEffort.reasoningEffort, 'high')
})

test('run：预中止的 signal 直接回 aborted，不启动抓取也不调模型', async () => {
  let fetched = 0
  let streamed = 0
  const controller = new AbortController()
  controller.abort()
  const tone = createToneExtractor({
    getModel: () => ({ provider: 'p', model: 'm' }),
    getWeb: () => ({
      async fetch() {
        fetched += 1
        return { statusCode: 200, body: { kind: 'text', content: '正文' } }
      },
    }),
    getLlm: () => ({
      stream() {
        streamed += 1
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }),
  })
  await assert.rejects(tone.run({ url: 'https://example.com/a', signal: controller.signal }), (error) => error.code === 'aborted')
  await assert.rejects(tone.run({ text: '一段写过的文字。', signal: controller.signal }), (error) => error.code === 'aborted')
  assert.equal(fetched, 0, '预中止后不能再抓页面')
  assert.equal(streamed, 0, '预中止后不能再调模型')
})

test('run：抓取因超时被 abort 时归类 timeout，而不是 fetch-failed', async () => {
  // 适配器按约定监听 signal，超时 abort 后抛 DOMException(AbortError)，数字 code 是 20。
  const abortAwareWeb = {
    fetch(_init, signal) {
      return new Promise((_, reject) => {
        const fail = () => reject(new DOMException('The operation was aborted', 'AbortError'))
        if (signal.aborted) fail()
        else signal.addEventListener('abort', fail, { once: true })
      })
    },
  }
  const tone = extractor({ getWeb: () => abortAwareWeb, timeoutMs: 20 })
  await assert.rejects(tone.run({ url: 'https://example.com/a' }), (error) => {
    assert.equal(error.code, 'timeout')
    assert.equal(typeof error.code, 'string')
    return true
  })
})

test('run：抓取完全不响应 abort 时，超时仍会及时收敛为 timeout', { timeout: 1500 }, async () => {
  const hangingWeb = { fetch: () => new Promise(() => {}) }
  const tone = extractor({ getWeb: () => hangingWeb, timeoutMs: 20 })
  const started = Date.now()
  await assert.rejects(tone.run({ url: 'https://example.com/a' }), (error) => error.code === 'timeout')
  assert.ok(Date.now() - started < 1000, '不能等一个不响应 abort 的抓取')
})

test('run：外部取消时抓取以 aborted 收敛，且不再调模型', { timeout: 2000 }, async () => {
  let streamed = 0
  const controller = new AbortController()
  const abortAwareWeb = {
    fetch(_init, signal) {
      return new Promise((_, reject) => {
        const fail = () => reject(new DOMException('The operation was aborted', 'AbortError'))
        if (signal.aborted) fail()
        else signal.addEventListener('abort', fail, { once: true })
      })
    },
  }
  const tone = extractor({
    getWeb: () => abortAwareWeb,
    getLlm: () => ({
      stream() {
        streamed += 1
        return fakeLlm({ text: GOOD_JSON }).stream()
      },
    }),
    timeoutMs: 5000,
  })
  const pending = tone.run({ url: 'https://example.com/a', signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(pending, (error) => error.code === 'aborted')
  assert.equal(streamed, 0, '取消后不能再调模型')
})

test('run：抓取返回非 2xx 时即使正文非空也报 fetch-failed，不把错误页送进模型', async () => {
  for (const statusCode of [300, 403, 404, 500]) {
    let streamed = 0
    const tone = extractor({
      getWeb: () => fakeWeb({ statusCode, html: '<p>错误页也有一大段看起来像正文的内容。</p>' }),
      getLlm: () => fakeLlm({ text: GOOD_JSON, onRequest: () => { streamed += 1 } }),
    })
    await assert.rejects(tone.run({ url: 'https://example.com/a' }), (error) => error.code === 'fetch-failed', `HTTP ${statusCode}`)
    assert.equal(streamed, 0, `HTTP ${statusCode} 的错误页不能送给模型`)
  }
})

test('run：WebFetchResult 缺省 / 非法 statusCode 按真实契约拒绝，不放宽成默认 200', async () => {
  for (const result of [
    { url: 'https://example.com/a', body: { kind: 'html', content: '<p>正文</p>' }, truncated: false },
    { url: 'https://example.com/a', statusCode: null, body: { kind: 'html', content: '<p>正文</p>' }, truncated: false },
    { url: 'https://example.com/a', statusCode: '200', body: { kind: 'html', content: '<p>正文</p>' }, truncated: false },
  ]) {
    let streamed = 0
    const tone = extractor({
      getWeb: () => ({ async fetch() { return result } }),
      getLlm: () => fakeLlm({ text: GOOD_JSON, onRequest: () => { streamed += 1 } }),
    })
    await assert.rejects(tone.run({ url: 'https://example.com/a' }), (error) => error.code === 'fetch-failed')
    assert.equal(streamed, 0)
  }
})

test('run：宿主抓取超时 WEB_FETCH_TIMEOUT 映射为 timeout，不误报 fetch-failed', async () => {
  const timeoutWeb = {
    async fetch() {
      throw Object.assign(new Error('web fetch timed out'), { name: 'WebError', code: 'WEB_FETCH_TIMEOUT' })
    },
  }
  const tone = extractor({ getWeb: () => timeoutWeb })
  await assert.rejects(tone.run({ url: 'https://example.com/a' }), (error) => {
    assert.equal(error.code, 'timeout')
    assert.equal(typeof error.code, 'string')
    return true
  })
})

/**
 * 自定义迭代器（不是真实 async generator）：永远不 yield、不响应 abort。
 * return() 记录的是我们有没有发出 best-effort 的收尾请求，不代表真实生成器一定执行 finally。
 */
function silentLlm({ onReturn } = {}) {
  return {
    stream() {
      return {
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise(() => {}),
            return: () => {
              if (typeof onReturn === 'function') onReturn()
              return Promise.resolve({ done: true, value: undefined })
            },
          }
        },
      }
    },
  }
}

/** 监听请求 signal：一被 abort 就按 DOMException(AbortError) 失败（带数字 code=20）。 */
function abortRejectingLlm() {
  return {
    stream(request) {
      return (async function* () {
        await new Promise((_, reject) => {
          const fail = () => reject(new DOMException('The operation was aborted', 'AbortError'))
          if (request.signal.aborted) fail()
          else request.signal.addEventListener('abort', fail, { once: true })
        })
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

test('run：自定义迭代器不响应 abort 时，超时以 timeout 收敛并 best effort 发出 return() 请求', { timeout: 1500 }, async () => {
  let returned = 0
  const tone = extractor({ getLlm: () => silentLlm({ onReturn: () => { returned += 1 } }), timeoutMs: 20 })
  const started = Date.now()
  await assert.rejects(tone.run({ text: '一段写过的文字。' }), (error) => error.code === 'timeout')
  assert.ok(Date.now() - started < 1000, '不能等一个不响应 abort 的流')
  assert.equal(returned, 1, '收敛时应发出 best-effort 的 iterator.return() 请求')
})

test('run：外部取消时自定义迭代器不响应 abort 也会以 aborted 收敛并 best effort 发出 return()', { timeout: 1500 }, async () => {
  let returned = 0
  const controller = new AbortController()
  const tone = extractor({ getLlm: () => silentLlm({ onReturn: () => { returned += 1 } }), timeoutMs: 5000 })
  const pending = tone.run({ text: '一段写过的文字。', signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(pending, (error) => error.code === 'aborted')
  assert.equal(returned, 1)
})

/**
 * 真实 async generator：等待输出时监听 request.signal，abort 时解除等待，于是 finally 能执行。
 * listenToSignal=false 模拟忽略信号的生成器：await 永不落定，排队的 return() 不会触发 finally。
 */
function signalCleanupLlm({ onCleanup, listenToSignal = true } = {}) {
  return {
    stream(request) {
      return (async function* generate() {
        try {
          await new Promise((_, reject) => {
            if (!listenToSignal) return
            const fail = () => reject(new DOMException('The operation was aborted', 'AbortError'))
            if (request.signal.aborted) fail()
            else request.signal.addEventListener('abort', fail, { once: true })
          })
          yield { type: 'finish', reason: { kind: 'stop' } }
        } finally {
          if (typeof onCleanup === 'function') onCleanup()
        }
      })()
    },
  }
}

test('run：真实 async generator 监听 signal 时，超时以 timeout 收敛并执行 finally 清理', { timeout: 1500 }, async () => {
  let cleaned = 0
  const tone = extractor({
    getLlm: () => signalCleanupLlm({ onCleanup: () => { cleaned += 1 } }),
    timeoutMs: 20,
  })
  await assert.rejects(tone.run({ text: '一段写过的文字。' }), (error) => error.code === 'timeout')
  // 生成器要等内部的 abort rejection 落定后才进入 finally；给事件循环一个回合再断言。
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(cleaned, 1, '监听 signal 的真实生成器应能通过自己的 finally 清理')
})

test('run：真实 async generator 忽略 signal 时只保证及时以 timeout 收敛，不承诺 finally', { timeout: 1500 }, async () => {
  const tone = extractor({
    getLlm: () => signalCleanupLlm({ listenToSignal: false }),
    timeoutMs: 20,
  })
  const started = Date.now()
  await assert.rejects(tone.run({ text: '一段写过的文字。' }), (error) => error.code === 'timeout')
  assert.ok(Date.now() - started < 1000, '生成器忽略 signal 也不能拖住 run')
  // 它的 pending await 不会落定，return() 只是排队：这里只验收 run 及时收敛，不断言 finally。
})

test('run：超时触发的 DOMException 数字 code 不原样透传，归类 timeout', { timeout: 2000 }, async () => {
  const tone = extractor({ getLlm: () => abortRejectingLlm(), timeoutMs: 20 })
  await assert.rejects(tone.run({ text: '一段写过的文字。' }), (error) => {
    assert.equal(error.code, 'timeout')
    assert.equal(typeof error.code, 'string')
    return true
  })
})

test('run：外部取消触发的 DOMException 数字 code 归类 aborted，不走原始异常', { timeout: 2000 }, async () => {
  const controller = new AbortController()
  const tone = extractor({ getLlm: () => abortRejectingLlm(), timeoutMs: 5000 })
  const pending = tone.run({ text: '一段写过的文字。', signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'aborted')
    assert.equal(typeof error.code, 'string')
    return true
  })
})

test('run：适配器自己抛 DOMException 时归成 model-failed，不把数字 code 当业务码', async () => {
  const tone = extractor({
    getLlm: () => ({
      stream() {
        const error = new DOMException('upstream aborted', 'AbortError')
        assert.equal(typeof error.code, 'number')
        throw error
      },
    }),
  })
  await assert.rejects(tone.run({ text: '一段写过的文字。' }), (error) => {
    assert.equal(error.code, 'model-failed')
    assert.equal(typeof error.code, 'string')
    return true
  })
})

// ---------------------------------------------------------------- 正文裁剪收敛（回归）

/** 600 行、每行一个字：总长 ~1200 字以内，但极短行会让「每轮删一行」需要远超 400 轮。 */
const tinyLines = () => Array.from({ length: 600 }, (_, index) => String.fromCharCode(0x4e00 + (index % 50))).join('\n')

test('fitSections：大量极短行不会被固定轮数上限截断，正文保证 <= 2000', () => {
  const tiny = tinyLines()
  assert.ok(tiny.length < 1200, '每节都在单节上限内')
  const fitted = fitSections({ voice: tiny, sentence: tiny, words: tiny, structure: tiny, never: tiny })
  assert.ok(fitted.body.length <= 2000, `正文 ${fitted.body.length} 字，必须能存进语气库`)
  assert.ok(fitted.body.length > 0)
  assert.ok(fitted.body.startsWith('## 声音'), '裁的是尾部，第一节从头保留')
  // 每节只能是原内容的头部（或裁空），不能出现拼接错位。
  for (const key of ['voice', 'sentence', 'words', 'structure', 'never']) {
    assert.ok(fitted.sections[key] === '' || tiny.startsWith(fitted.sections[key]), `${key} 应保留原内容的头部`)
  }
})

test('parseExtraction：五节都是大量极短行时也会裁进上限，不返回超长规范', () => {
  const tiny = tinyLines()
  const raw = JSON.stringify({
    name: '海量短行',
    hint: '边界输出',
    voice: tiny,
    sentence: tiny,
    words: tiny,
    structure: tiny,
    never: tiny,
  })
  const parsed = parseExtraction(raw)
  const titles = { voice: '声音', sentence: '句式', words: '用词', structure: '结构', never: '不许' }
  const body = ['voice', 'sentence', 'words', 'structure', 'never']
    .filter((key) => parsed.sections[key] !== '')
    .map((key) => `## ${titles[key]}\n${parsed.sections[key]}`)
    .join('\n\n')
  assert.ok(body.length >= 80, '裁完仍然不能过短')
  assert.ok(body.length <= 2000, `parseExtraction 返回的正文 ${body.length} 字必须 <= 2000`)
})
