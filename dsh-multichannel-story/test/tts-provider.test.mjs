/**
 * tts.py 的云端引擎（doubao / minimax）测试：真起一个本地 HTTP 假上游，不出公网。
 *
 * 覆盖：
 * - 火山豆包 V3 单向流式（SSE `data:` 帧、base64 音频、业务 code 判定、鉴权头）
 * - MiniMax t2a_v2（十六进制音频、base_resp 判定、Bearer 鉴权）
 * - 凭据来源（tts.json 与 DSH_TTS_* 环境变量、环境变量优先）
 * - `--probe` 的三态（有 Key / 没 Key / 非法引擎）、跨引擎抄错音色早退
 * - Key 不出现在任何输出里
 *
 * 需要本机 ffmpeg/ffprobe 与 libmp3lame（与 tts.test.mjs 同一套前置条件），缺失时整组跳过。
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TTS = join(PLUGIN_DIR, 'assets', 'multichannel-story', 'scripts', 'tts.py')
const SECRET = 'sk-test-DO-NOT-LEAK-8f3a'

function findPython() {
  for (const [command, prefix] of [['py', ['-3']], ['python3', []], ['python', []]]) {
    const probe = spawnSync(command, [...prefix, '--version'], { encoding: 'utf8', windowsHide: true })
    if (probe.status !== 0) continue
    const resolved = spawnSync(command, [...prefix, '-c', 'import sys;print(sys.executable)'], {
      encoding: 'utf8',
      windowsHide: true,
    })
    return { command, prefix, exe: resolved.status === 0 ? resolved.stdout.trim() || command : command }
  }
  return undefined
}

function probeTools() {
  for (const tool of ['ffmpeg', 'ffprobe']) {
    if (spawnSync(tool, ['-version'], { encoding: 'utf8', windowsHide: true }).status !== 0) {
      return { ok: false, reason: `没有可用的 ${tool}` }
    }
  }
  const encoders = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8', windowsHide: true })
  if (!/libmp3lame/u.test(`${encoders.stdout ?? ''}${encoders.stderr ?? ''}`)) {
    return { ok: false, reason: '本机 ffmpeg 没有 libmp3lame 编码器' }
  }
  return { ok: true }
}

const PYTHON = findPython()
const TOOLS = probeTools()

/** 造一小段真 mp3（0.8s 极轻正弦）：假上游要回真音频，混音链路才过得去。 */
function mp3Bytes(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-mp3-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return makeMp3(dir)
}

function makeMp3(dir, name = 'sample.mp3') {
  const file = join(dir, name)
  spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'sine=frequency=220:sample_rate=24000:duration=0.8', '-af', 'volume=0.01',
    '-c:a', 'libmp3lame', '-b:a', '64k', file], { encoding: 'utf8', windowsHide: true })
  return readFileSync(file)
}

/**
 * 假上游：按路径分发，把请求记下来供断言。
 * - `/api/v3/tts/unidirectional/sse`（豆包）：SSE 帧，音频切成两段 base64
 * - `/v1/t2a_v2`（MiniMax）：JSON，音频是十六进制
 */
async function startUpstream(t, mp3, options = {}) {
  const seen = []
  const server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body })
      if (options.failWith !== undefined) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(`data: ${JSON.stringify({ code: options.failWith, message: 'boom' })}\n\n`)
        return
      }
      if (req.url.includes('/api/v3/tts/unidirectional/sse')) {
        const half = Math.ceil(mp3.length / 2)
        const frames = [
          { code: 0, message: '', data: mp3.subarray(0, half).toString('base64') },
          { code: 20000000, message: 'ok', data: mp3.subarray(half).toString('base64') },
        ]
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''))
        return
      }
      if (req.url.includes('/v1/t2a_v2')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          data: { audio: mp3.toString('hex') },
          base_resp: { status_code: 0, status_msg: 'success' },
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  let connections = 0
  server.on('connection', () => {
    connections += 1
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise((done) => server.close(done)))
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    seen,
    get connections() {
      return connections
    },
  }
}

function workspace(t, providers) {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-tts-provider-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const home = join(dir, 'dsh')
  mkdirSync(join(home, 'multichannel-story'), { recursive: true })
  const configPath = join(home, 'multichannel-story', 'tts.json')
  writeFileSync(configPath, JSON.stringify({ providers }), 'utf8')
  return { dir, home, configPath }
}

/**
 * 异步跑 tts.py：**必须异步**——假上游跑在本进程里，spawnSync 会把事件循环卡住，
 * 服务器永远 accept 不到请求，最后只能等 tts.py 超时。
 */
function runTts(work, args, env = {}) {
  return new Promise((done) => {
    const child = spawn(PYTHON.exe, [TTS, ...args], {
      cwd: work.dir,
      windowsHide: true,
      env: { ...process.env, ...env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('close', (code) => done({ code, output: `${stdout}${stderr}`, stdout }))
    child.on('error', () => done({ code: -1, output: 'spawn failed', stdout: '' }))
  })
}

const skipReason = () => {
  if (PYTHON === undefined) return '没有可用的 Python'
  if (!TOOLS.ok) return TOOLS.reason
  return false
}

const specFor = (provider, voice) => ({
  provider,
  voice,
  total_duration: 4,
  segments: [
    { id: 's1', start: 0, text: '第一句旁白' },
    { id: 's2', start: 2, text: '第二句旁白' },
  ],
})

test('豆包：SSE 帧拼出音频、鉴权头正确、sidecar 记下引擎', async (t) => {
  const reason = skipReason()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const mp3 = mp3Bytes(t)
  const upstream = await startUpstream(t, mp3)
  const work = workspace(t, {
    doubao: { apiKey: SECRET, baseUrl: upstream.baseUrl, resourceId: 'seed-tts-2.0' },
  })
  writeFileSync(join(work.dir, 'spec.json'), JSON.stringify(specFor('doubao', 'zh_female_vv_uranus_bigtts')), 'utf8')

  const { code, output } = await runTts(work, ['spec.json', '--out', 'vo.mp3'], { DSH_HOME: work.home })
  assert.equal(code, 0, output)
  const sidecar = JSON.parse(readFileSync(join(work.dir, 'vo.mp3.json'), 'utf8'))
  assert.equal(sidecar.provider, 'doubao')
  assert.equal(sidecar.voice, 'zh_female_vv_uranus_bigtts')
  assert.equal(sidecar.segments.length, 2)
  assert.ok(Math.abs(sidecar.output_duration - 4) <= 0.15, `output_duration=${sidecar.output_duration}`)

  // 两句 → 两次请求，都是 SSE 端点，带 Key 与资源 id，body 里有 speaker 与文本。
  assert.equal(upstream.seen.length, 2)
  for (const request of upstream.seen) {
    assert.ok(request.url.startsWith('/api/v3/tts/unidirectional/sse'), request.url)
    assert.equal(request.headers['x-api-key'], SECRET)
    assert.equal(request.headers['x-api-resource-id'], 'seed-tts-2.0')
    const payload = JSON.parse(request.body)
    assert.equal(payload.req_params.speaker, 'zh_female_vv_uranus_bigtts')
    assert.ok(payload.req_params.text.length > 0)
    // 官方 V3 示例里的字段：缺了可能被上游判成参数错误，而这台机器没法用真 Key 提前发现。
    assert.equal(payload.req_params.sample_rate, 24000)
    assert.equal(payload.req_params.audio_params.bit_rate, 64000)
    assert.equal(payload.req_params.audio_params.loudness_rate, 0)
    assert.equal(payload.req_params.audio_params.format, 'mp3')
  }
  // Key 只能出现在请求头里，不能漏进命令输出（脚本的日志会被 Agent 读）。
  assert.ok(!output.includes(SECRET), '输出里出现了 API Key')
})

test('MiniMax：十六进制音频解码、Bearer 鉴权、环境变量覆盖文件', async (t) => {
  const reason = skipReason()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const mp3 = mp3Bytes(t)
  const upstream = await startUpstream(t, mp3)
  // 文件里写一个假地址，环境变量指到真上游：验证优先级。
  const work = workspace(t, { minimax: { apiKey: 'file-key', baseUrl: 'http://127.0.0.1:1' } })
  writeFileSync(join(work.dir, 'spec.json'), JSON.stringify(specFor('minimax', 'female-yujie')), 'utf8')

  const { code, output } = await runTts(work, ['spec.json', '--out', 'vo.mp3'], {
    DSH_HOME: work.home,
    DSH_TTS_MINIMAX_BASE_URL: upstream.baseUrl,
    DSH_TTS_MINIMAX_KEY: SECRET,
    DSH_TTS_MINIMAX_MODEL: 'speech-2.8-hd',
  })
  assert.equal(code, 0, output)
  assert.equal(upstream.seen.length, 2)
  for (const request of upstream.seen) {
    assert.equal(request.headers.authorization, `Bearer ${SECRET}`)
    const payload = JSON.parse(request.body)
    assert.equal(payload.model, 'speech-2.8-hd')
    assert.equal(payload.voice_setting.voice_id, 'female-yujie')
    assert.equal(payload.output_format, 'hex')
  }
  assert.ok(!output.includes(SECRET), '输出里出现了 API Key')
})

test('上游业务错误码：直接失败并指出 code，不写出半条音轨', async (t) => {
  const reason = skipReason()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const mp3 = mp3Bytes(t)
  const upstream = await startUpstream(t, mp3, { failWith: 45000001 })
  const work = workspace(t, { doubao: { apiKey: SECRET, baseUrl: upstream.baseUrl } })
  writeFileSync(join(work.dir, 'spec.json'), JSON.stringify(specFor('doubao', 'zh_female_vv_uranus_bigtts')), 'utf8')

  const { code, output } = await runTts(work, ['spec.json', '--out', 'vo.mp3'], { DSH_HOME: work.home })
  assert.equal(code, 1, output)
  assert.match(output, /45000001/u)
  // 失败不能留下半条音轨或 sidecar：下次重跑不会被 --force 保护挡在门外。
  assert.equal(existsSync(join(work.dir, 'vo.mp3')), false)
  assert.equal(existsSync(join(work.dir, 'vo.mp3.json')), false)
})

test('--probe：没 Key 报 no-credentials，有 Key 报可用，非法引擎报 bad-provider', async (t) => {
  // 这条只跑 --probe，不编码音频：只要有 python 就该跑，不能被 ffmpeg 门槛静默跳过
  // （否则「凭据探测」这唯一一份自动化覆盖会在 CI/精简机上消失）。
  if (PYTHON === undefined) {
    t.skip('没有可用的 Python')
    return
  }
  const empty = workspace(t, {})
  const none = await runTts(empty, ['--probe', '--provider', 'doubao'], { DSH_HOME: empty.home })
  assert.equal(none.code, 0, none.output)
  assert.deepEqual(JSON.parse(none.output.trim()), { available: false, reason: 'no-credentials' })

  const configured = workspace(t, { doubao: { apiKey: SECRET } })
  const ok = await runTts(configured, ['--probe', '--provider', 'doubao'], { DSH_HOME: configured.home })
  assert.deepEqual(JSON.parse(ok.output.trim()), { available: true, reason: null })

  // 环境变量也能让探测通过（不依赖文件）。
  const viaEnv = await runTts(empty, ['--probe', '--provider', 'minimax'], {
    DSH_HOME: empty.home,
    DSH_TTS_MINIMAX_KEY: SECRET,
  })
  assert.deepEqual(JSON.parse(viaEnv.output.trim()), { available: true, reason: null })

  const bad = await runTts(empty, ['--probe', '--provider', 'nope'], { DSH_HOME: empty.home })
  assert.notEqual(bad.code, 0, '非法引擎应当被 argparse 拒绝')
})

test('入口校验：跨引擎抄错音色 / 非法 provider 都在发请求前退出', async (t) => {
  const reason = skipReason()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const mp3 = mp3Bytes(t)
  const upstream = await startUpstream(t, mp3)
  const work = workspace(t, { doubao: { apiKey: SECRET, baseUrl: upstream.baseUrl } })

  writeFileSync(join(work.dir, 'spec.json'), JSON.stringify(specFor('doubao', 'zh-CN-YunjianNeural')), 'utf8')
  const crossed = await runTts(work, ['spec.json', '--out', 'vo.mp3'], { DSH_HOME: work.home })
  assert.equal(crossed.code, 1, crossed.output)
  assert.match(crossed.output, /edge-tts 的音色 id/u)
  assert.equal(upstream.seen.length, 0, '校验失败不许发请求')

  writeFileSync(join(work.dir, 'spec.json'), JSON.stringify(specFor('edge', 'male-qn-qingse')), 'utf8')
  const minimaxOnEdge = await runTts(work, ['spec.json', '--out', 'vo.mp3'], { DSH_HOME: work.home })
  assert.equal(minimaxOnEdge.code, 1, minimaxOnEdge.output)
  assert.match(minimaxOnEdge.output, /MiniMax 的音色 id/u, 'minimax 音色抄到 edge 上也要拦住')
  assert.equal(upstream.seen.length, 0, '校验失败不许发请求')

  writeFileSync(join(work.dir, 'spec.json'), JSON.stringify(specFor('nope', 'x')), 'utf8')
  const badProvider = await runTts(work, ['spec.json', '--out', 'vo.mp3'], { DSH_HOME: work.home })
  assert.equal(badProvider.code, 1, badProvider.output)
  assert.match(badProvider.output, /provider 非法/u)
  assert.equal(upstream.seen.length, 0)
})

test('--synth-one：试听走同一条链路（插件用它生成样本）', async (t) => {
  const reason = skipReason()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const mp3 = mp3Bytes(t)
  const upstream = await startUpstream(t, mp3)
  const work = workspace(t, { doubao: { apiKey: SECRET, baseUrl: upstream.baseUrl } })

  const { code, output } = await runTts(work, [
    '--synth-one', '--provider', 'doubao', '--voice', 'zh_female_xiaohe_uranus_bigtts',
    '--text', '这段旁白会用在成片里。', '--out', join(work.dir, 'sample.mp3'),
  ], { DSH_HOME: work.home })
  assert.equal(code, 0, output)
  const parsed = JSON.parse(output.trim().split('\n').pop())
  assert.equal(parsed.ok, true)
  assert.equal(parsed.provider, 'doubao')
  assert.ok(parsed.bytes > 0)
  assert.equal(upstream.seen.length, 1)
})

test('只写 voice 时按 id 反推引擎；写错引擎在发请求前就被拦住（只要 python）', async (t) => {
  if (PYTHON === undefined) {
    t.skip('没有可用的 Python')
    return
  }
  const work = workspace(t, {})

  // 豆包音色 + 没写 provider → 反推出 doubao，于是「没配 Key」而不是「edge 找不到音色」。
  writeFileSync(join(work.dir, 'spec.json'), JSON.stringify({
    voice: 'zh_female_vv_uranus_bigtts',
    total_duration: 4,
    segments: [{ id: 's1', start: 0, text: '一句' }],
  }), 'utf8')
  const inferred = await runTts(work, ['spec.json', '--out', 'vo.mp3'], { DSH_HOME: work.home })
  assert.equal(inferred.code, 1, inferred.output)
  assert.match(inferred.output, /doubao/u, '要能反推出豆包并提示配置')
  assert.match(inferred.output, /no-credentials/u)

  // 英文 edge 音色（en-US-…Neural）不能因为没有 zh- 前缀被误路由到付费引擎。
  writeFileSync(join(work.dir, 'spec.json'), JSON.stringify({
    voice: 'male-qn-qingse',
    total_duration: 4,
    segments: [{ id: 's1', start: 0, text: '一句' }],
  }), 'utf8')
  const minimax = await runTts(work, ['spec.json', '--out', 'vo.mp3'], { DSH_HOME: work.home })
  assert.equal(minimax.code, 1, minimax.output)
  assert.match(minimax.output, /minimax/u, 'MiniMax 的 id 要反推到 minimax')

  // 显式写 edge + 豆包音色：双向拦截，不能等到合成那一步才报。
  writeFileSync(join(work.dir, 'spec.json'), JSON.stringify({
    provider: 'edge',
    voice: 'zh_female_vv_uranus_bigtts',
    total_duration: 4,
    segments: [{ id: 's1', start: 0, text: '一句' }],
  }), 'utf8')
  const crossed = await runTts(work, ['spec.json', '--out', 'vo.mp3'], { DSH_HOME: work.home })
  assert.equal(crossed.code, 1, crossed.output)
  assert.match(crossed.output, /豆包的音色/u)
})

test('豆包帧解析：夹空帧 / [DONE] / 非 JSON 行也能拼出音频', async (t) => {
  const reason = skipReason()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const mp3 = mp3Bytes(t)
  // 手写一个带噪声的 SSE 响应：空 data、[DONE]、纯文本注释行、两段真音频。
  const noisy = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const half = Math.ceil(mp3.length / 2)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end([
        'event: message\n',
        'data: \n\n',
        ': keep-alive\n\n',
        `data: ${JSON.stringify({ code: 0, data: mp3.subarray(0, half).toString('base64') })}\n\n`,
        'data: [DONE]\n\n',
        `data: ${JSON.stringify({ code: 20000000, data: mp3.subarray(half).toString('base64') })}\n\n`,
      ].join(''))
    })
  })
  await new Promise((done) => noisy.listen(0, '127.0.0.1', done))
  t.after(() => new Promise((done) => noisy.close(done)))
  const work = workspace(t, {
    doubao: { apiKey: SECRET, baseUrl: `http://127.0.0.1:${noisy.address().port}` },
  })
  writeFileSync(join(work.dir, 'spec.json'), JSON.stringify(specFor('doubao', 'zh_female_vv_uranus_bigtts')), 'utf8')
  const { code, output } = await runTts(work, ['spec.json', '--out', 'vo.mp3'], { DSH_HOME: work.home })
  assert.equal(code, 0, output)
  const sidecar = JSON.parse(readFileSync(join(work.dir, 'vo.mp3.json'), 'utf8'))
  assert.equal(sidecar.provider, 'doubao')
  assert.equal(sidecar.segments.length, 2)
})

test('baseUrl：远端必须 https、本机回环允许 http、带路径前缀也照用', async (t) => {
  const reason = skipReason()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const mp3 = mp3Bytes(t)
  const upstream = await startUpstream(t, mp3)

  // 远端 http：Key 会明文上网，入口直接拒绝（不发请求）。
  const insecure = workspace(t, { doubao: { apiKey: SECRET, baseUrl: 'http://tts.example.com' } })
  writeFileSync(join(insecure.dir, 'spec.json'), JSON.stringify(specFor('doubao', 'zh_female_vv_uranus_bigtts')), 'utf8')
  const refused = await runTts(insecure, ['spec.json', '--out', 'vo.mp3'], { DSH_HOME: insecure.home })
  assert.equal(refused.code, 1, refused.output)
  assert.match(refused.output, /必须用 https/u)
  assert.equal(upstream.seen.length, 0, '不安全的 baseUrl 不许发请求')

  // 带路径前缀（内网网关 / 反代）要保留，不能被悄悄截成 origin。
  const prefixed = workspace(t, {
    doubao: { apiKey: SECRET, baseUrl: `${upstream.baseUrl}/tts-proxy` },
  })
  writeFileSync(join(prefixed.dir, 'spec.json'), JSON.stringify(specFor('doubao', 'zh_female_vv_uranus_bigtts')), 'utf8')
  const ok = await runTts(prefixed, ['spec.json', '--out', 'vo.mp3'], { DSH_HOME: prefixed.home })
  assert.equal(ok.code, 0, ok.output)
  assert.ok(upstream.seen.every((request) => request.url.startsWith('/tts-proxy/')), JSON.stringify(upstream.seen.map((r) => r.url)))
})

test('上游 401：报 unauthorized、只发一次请求（不重试）、Key 不出现在输出里', async (t) => {
  const reason = skipReason()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const mp3 = mp3Bytes(t)
  // 401 + 响应体回显了 Key：既要判成认证失败，也要把 Key 抹掉。
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: `invalid key ${SECRET}` }))
    })
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise((done) => server.close(done)))
  let hits = 0
  server.on('request', () => {
    hits += 1
  })

  const work = workspace(t, {
    minimax: { apiKey: SECRET, baseUrl: `http://127.0.0.1:${server.address().port}` },
  })
  writeFileSync(join(work.dir, 'spec.json'), JSON.stringify(specFor('minimax', 'female-yujie')), 'utf8')
  const { code, output } = await runTts(work, ['spec.json', '--out', 'vo.mp3'], { DSH_HOME: work.home })
  assert.equal(code, 1, output)
  assert.match(output, /unauthorized/u, '要能区分「Key 被拒」与「网络或上游限流」')
  assert.equal(hits, 1, '认证失败不重试')
  assert.ok(!output.includes(SECRET), '输出里出现了 API Key')
  assert.match(output, /\*\*\*/u, '错误体里的 Key 要被打码')
  assert.equal(mp3.length > 0, true)
})

test('HTTP 连接复用：多句合成只建一次 TCP 连接', async (t) => {
  const reason = skipReason()
  if (reason !== false) {
    t.skip(reason)
    return
  }
  const mp3 = mp3Bytes(t)
  const upstream = await startUpstream(t, mp3)
  const work = workspace(t, { doubao: { apiKey: SECRET, baseUrl: upstream.baseUrl } })
  // 默认 spec 两句 → 两个请求；连接复用应让 TCP 连接数保持 1。
  writeFileSync(join(work.dir, 'spec.json'), JSON.stringify(specFor('doubao', 'zh_female_vv_uranus_bigtts')), 'utf8')
  const { code, output } = await runTts(work, ['spec.json', '--out', 'vo.mp3'], { DSH_HOME: work.home })
  assert.equal(code, 0, output)
  assert.equal(upstream.seen.length, 2, '两句两次请求')
  assert.equal(upstream.connections, 1, `逐句合成应复用连接（实际建了 ${upstream.connections} 条）`)
})

test('--list-voices --locale：按语言过滤 edge 音色（不联网，用桩模块）', async (t) => {
  if (PYTHON === undefined) {
    t.skip('没有可用的 Python')
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'mcs-edge-stub-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'edge_tts'), { recursive: true })
  writeFileSync(join(dir, 'edge_tts', '__init__.py'), [
    'async def list_voices():',
    '    return [',
    '        {"ShortName": "zh-CN-YunjianNeural", "Locale": "zh-CN", "Gender": "Male", "VoiceTag": {"VoicePersonalities": ["Passion"]}},',
    '        {"ShortName": "en-US-AriaNeural", "Locale": "en-US", "Gender": "Female", "VoiceTag": {"VoicePersonalities": ["Positive"]}},',
    '    ]',
    '',
  ].join('\n'), 'utf8')

  const work = workspace(t, {})
  const zh = await runTts(work, ['--list-voices', '--provider', 'edge', '--locale', 'zh-CN'], {
    PYTHONPATH: dir,
  })
  assert.equal(zh.code, 0, zh.output)
  assert.match(zh.output, /zh-CN-YunjianNeural/u)
  assert.ok(!zh.output.includes('en-US-AriaNeural'), `--locale zh-CN 不该列出英文音色：${zh.output}`)

  const en = await runTts(work, ['--list-voices', '--provider', 'edge', '--locale', 'en-US'], {
    PYTHONPATH: dir,
  })
  assert.equal(en.code, 0, en.output)
  assert.match(en.output, /en-US-AriaNeural/u)
  assert.ok(!en.output.includes('zh-CN-YunjianNeural'), `--locale en-US 不该列出中文音色：${en.output}`)
})
