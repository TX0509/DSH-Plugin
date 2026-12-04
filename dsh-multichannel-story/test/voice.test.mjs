/**
 * voice.js 的单元测试：python 候选、引擎探测与 TTL、样本生成、磁盘缓存、并发单飞、错误码。
 *
 * 全程不联网、不建真实 python 进程：`spawnImpl` 由用例注入，`--synth-one` 的假实现往
 * `--out` 指向的位置写一个够大的 mp3 占位文件。真实试听由 `scripts/voice-smoke.mjs` 冒烟。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  DEFAULT_PROVIDER,
  PROVIDERS,
  PROVIDER_VOICES,
  SAMPLE_TEXT,
  VOICE_SAMPLES,
  createVoiceService,
  defaultSampleDir,
  isKnownVoice,
  pythonCandidates,
  runCommand,
  sampleFileName,
  ttsScriptPath,
} from '../voice.js'

const CLIENT_FILE = new URL('../client.js', import.meta.url)

/** 一个假的子进程：可以指定退出码 / 输出 / 是否「命令不存在」。 */
function fakeChild({ code = 0, stdout = '', stderr = '', missing = false } = {}) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.killed = false
  child.kill = () => {
    child.killed = true
  }
  setImmediate(() => {
    if (missing) {
      child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))
      return
    }
    if (stdout !== '') child.stdout.emit('data', Buffer.from(stdout))
    if (stderr !== '') child.stderr.emit('data', Buffer.from(stderr))
    child.emit('close', code)
  })
  return child
}

/** 从 `--out` 参数里认出这次要写的文件并写满它（`--synth-one` 的假实现）。 */
function writeOutFile(args, bytes = 4096) {
  const index = args.indexOf('--out')
  const target = index >= 0 ? args[index + 1] : undefined
  if (typeof target === 'string' && target !== '') writeFileSync(target, Buffer.alloc(bytes, 1))
}

const isProbeCall = (args) => Array.isArray(args) && args.includes('--probe')
const isGenerateCall = (args) => Array.isArray(args) && args.includes('--synth-one')

/**
 * 造一个 spawnImpl，按 tts.py 的两个窄接口回话：
 * - `--probe --provider X`：stdout 一行 JSON（available/reason）
 * - `--synth-one … --out F`：把 F 写满
 *
 * probe: 'ok' | 'no-module' | 'missing' | 'no-credentials' | 'failed'
 * generate: 'ok' | 'empty' | 'fail' | 'hang' | 'no-credentials'
 */
function makeSpawn(t, { probe = 'ok', generate = 'ok', calls = [] } = {}) {
  return (command, args, options) => {
    calls.push({ command, args, options })
    if (isProbeCall(args)) {
      if (probe === 'missing') return fakeChild({ missing: true })
      if (probe === 'failed') return fakeChild({ code: 1, stderr: 'traceback' })
      if (probe === 'no-module') {
        return fakeChild({ code: 0, stdout: '{"available": false, "reason": "no-edge-tts"}\n' })
      }
      if (probe === 'no-credentials') {
        return fakeChild({ code: 0, stdout: '{"available": false, "reason": "no-credentials"}\n' })
      }
      return fakeChild({ code: 0, stdout: '{"available": true, "reason": null}\n' })
    }
    if (generate === 'fail') return fakeChild({ code: 1, stderr: 'boom' })
    if (generate === 'no-credentials') {
      return fakeChild({ code: 1, stderr: '引擎 doubao 还没配置 API Key：…\n' })
    }
    if (generate === 'unauthorized') {
      return fakeChild({ code: 1, stderr: '试听合成失败：上游拒绝了 API Key（unauthorized）：HTTP 401\n' })
    }
    if (generate === 'hang') {
      // 永不 close 的进程：只能靠超时 kill 收场。
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.killed = false
      child.kill = () => {
        child.killed = true
      }
      return child
    }
    if (generate === 'empty') {
      // 上游偶发返回空音频：命令成功退出，但文件小到不能当缓存。
      writeOutFile(args, 10)
      return fakeChild({ code: 0 })
    }
    setImmediate(() => writeOutFile(args, 4096))
    return fakeChild({ code: 0 })
  }
}

const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-voice-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('音色白名单与 client.js 的 VOICES 完全一致（漂移就会有人按听不到的 id 试听）', () => {
  const source = readFileSync(CLIENT_FILE, 'utf8')
  const entries = [...source.matchAll(/id: '([^']+)',\s*\n\s*provider: '([a-z]+)'/gu)]
    .map((match) => ({ id: match[1], provider: match[2] }))
  assert.ok(entries.length >= VOICE_SAMPLES.length, 'client 的音色目录解析失败')

  const edgeIds = entries.filter((item) => item.provider === 'edge').map((item) => item.id).sort()
  assert.deepEqual(edgeIds, VOICE_SAMPLES.map((item) => item.id).sort(), 'edge 音色两边要同一套')

  for (const provider of PROVIDERS.filter((item) => item !== 'edge')) {
    const ids = entries.filter((item) => item.provider === provider).map((item) => item.id).sort()
    assert.deepEqual(ids, [...PROVIDER_VOICES[provider]].sort(), `${provider} 音色两边要同一套`)
  }
  // 试听台词要短：太长会让每次试听都等好几秒。
  assert.ok(SAMPLE_TEXT.length <= 40, `试听台词 ${SAMPLE_TEXT.length} 字，太长了`)
})

test('引擎与文件命名：edge 沿用老文件名，云端按引擎分家，未知音色一律不认', () => {
  assert.deepEqual(PROVIDERS, ['edge', 'doubao', 'minimax'])
  assert.equal(DEFAULT_PROVIDER, 'edge')
  const edgeId = VOICE_SAMPLES[0].id
  assert.equal(sampleFileName('edge', edgeId), `${edgeId}.mp3`, 'edge 不能换文件名，否则已有缓存白跑一遍')
  assert.equal(sampleFileName('doubao', PROVIDER_VOICES.doubao[0]), `doubao--${PROVIDER_VOICES.doubao[0]}.mp3`)
  // 带空格 / 括号的 id（MiniMax 有这种）要落成安全文件名。
  assert.equal(sampleFileName('minimax', 'Chinese (Mandarin)_Gentle_Senior'),
    'minimax--Chinese_Mandarin__Gentle_Senior.mp3')
  assert.equal(isKnownVoice('edge', edgeId), true)
  assert.equal(isKnownVoice('doubao', edgeId), false, '跨引擎的 id 不能当成有效音色')
  assert.equal(isKnownVoice('doubao', PROVIDER_VOICES.doubao[0]), true)
  // tts.py 路径默认落在包内，且可以被环境变量覆盖（测试用）。
  assert.ok(ttsScriptPath({}).endsWith(join('assets', 'multichannel-story', 'scripts', 'tts.py')))
  assert.equal(ttsScriptPath({ DSH_MCS_TTS_SCRIPT: '/tmp/x.py' }), '/tmp/x.py')
})

test('python 候选：DSH_PYTHON 优先，其次按平台给常规名字', () => {
  const windows = pythonCandidates({ DSH_PYTHON: 'C:/py/python.exe' }, 'win32')
  assert.deepEqual(windows[0], ['C:/py/python.exe', []], '显式配置排第一')
  assert.ok(windows.some(([command, prefix]) => command === 'py' && prefix[0] === '-3'), 'Windows 上要试 py -3')
  const unix = pythonCandidates({}, 'darwin')
  assert.deepEqual(unix[0], ['python3', []])
  assert.ok(!unix.some(([command]) => command === 'py'), '非 Windows 不试 py')
})

test('python 候选：PATH 之外再补常见绝对路径（DSH Desktop 的 PATH 很窄）', (t) => {
  const home = tempDir(t)
  const bin = join(home, '.local', 'opt', 'python3.13', 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'python3'), '')
  const list = pythonCandidates({}, 'darwin', home).map(([command]) => command)
  assert.ok(list.includes(join(bin, 'python3')), '要能找到 ~/.local/opt 下的 python')
  assert.equal(new Set(list).size, list.length, '候选中不要重复')
  // Windows 不补 POSIX 绝对路径（路径形态不一样，补了只会多几次无效 spawn）。
  const win = pythonCandidates({}, 'win32', home).map(([command]) => command)
  assert.ok(!win.some((command) => command.startsWith(home)), 'Windows 不补 POSIX 路径')
})

test('runCommand：命令不存在、非零退出、超时都收敛成结果对象，不抛异常', async () => {
  const missing = await runCommand(() => fakeChild({ missing: true }), 'nope', [], 50)
  assert.equal(missing.missing, true)

  const failed = await runCommand(() => fakeChild({ code: 3, stderr: 'bad' }), 'x', [], 50)
  assert.equal(failed.code, 3)
  assert.equal(failed.stderr, 'bad')

  // 永不退出的进程：到点 SIGKILL，返回 timedOut。
  let killed = false
  const hang = await runCommand(() => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {
      killed = true
    }
    return child
  }, 'x', [], 20)
  assert.equal(hang.timedOut, true)
  assert.equal(killed, true)
})

test('capability：没 python / 有 python 没 edge-tts / 能用，三种结论分得清', async (t) => {
  const dir = tempDir(t)
  const none = createVoiceService({ spawnImpl: makeSpawn(t, { probe: 'missing' }), cacheDir: dir })
  assert.deepEqual(await none.capability(), { available: false, reason: 'no-python' })

  const noModule = createVoiceService({ spawnImpl: makeSpawn(t, { probe: 'no-module' }), cacheDir: dir })
  assert.deepEqual(await noModule.capability(), { available: false, reason: 'no-edge-tts' })

  const ok = createVoiceService({ spawnImpl: makeSpawn(t, { probe: 'ok' }), cacheDir: dir })
  assert.deepEqual(await ok.capability(), { available: true })
})

test('capability：前一个 python 没装 edge-tts 时继续试下一个候选，不提前下结论', async (t) => {
  const dir = tempDir(t)
  const calls = []
  // 第一个候选：python 在、但没装 edge_tts；第二个候选：可用。
  const spawnImpl = (command, args) => {
    calls.push({ command, args })
    if (isProbeCall(args)) {
      if (command === 'sys-python') {
        return fakeChild({ code: 0, stdout: '{"available": false, "reason": "no-edge-tts"}\n' })
      }
      if (command === 'homebrew-python') {
        return fakeChild({ code: 0, stdout: '{"available": true, "reason": null}\n' })
      }
      return fakeChild({ missing: true })
    }
    setImmediate(() => writeOutFile(args))
    return fakeChild({ code: 0 })
  }
  const service = createVoiceService({
    spawnImpl,
    cacheDir: dir,
    candidates: [['sys-python', []], ['homebrew-python', []]],
  })
  assert.deepEqual(await service.capability('edge'), { available: true }, '第二个候选装了就应当可用')
  assert.deepEqual(calls.map((call) => call.command), ['sys-python', 'homebrew-python'], '要按顺序试到可用的那个')

  // 生成也要用那个可用的解释器，而不是第一个。
  const sample = await service.sample(VOICE_SAMPLES[0].id)
  assert.ok(existsSync(sample.file))
  const generation = calls.filter((call) => isGenerateCall(call.args)).pop()
  assert.equal(generation.command, 'homebrew-python', '生成必须用装了依赖的解释器')
})

test('capability：候选全都卡住时按预算收手，不会让客户端超时后一无所知', async (t) => {
  const dir = tempDir(t)
  const calls = []
  // 每个候选都「起了但永不 close」：只能靠单次 timeout 收场。
  const spawnImpl = (command, args) => {
    calls.push({ command, args })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    return child
  }
  const service = createVoiceService({
    spawnImpl,
    cacheDir: dir,
    candidates: [['py1', []], ['py2', []], ['py3', []], ['py4', []], ['py5', []]],
    probeBudgetMs: 90,
    probePerCandidateMs: 30,
  })
  const started = Date.now()
  const value = await service.capability('edge')
  const elapsed = Date.now() - started
  assert.deepEqual(value, { available: false, reason: 'probe-timeout' })
  assert.ok(elapsed < 1000, `探测应在预算附近收手（用了 ${elapsed}ms）`)
  assert.ok(calls.length <= 5, '预算内最多把候选试一遍')
})

test('capability：负例缓存 30 秒、装好依赖后不用重启进程', async (t) => {
  const dir = tempDir(t)
  let clock = 1_000_000
  let mode = 'no-module'
  const calls = []
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options })
    if (isProbeCall(args)) {
      if (mode === 'ok') return fakeChild({ code: 0, stdout: '{"available": true, "reason": null}\n' })
      if (mode === 'no-module') {
        return fakeChild({ code: 0, stdout: '{"available": false, "reason": "no-edge-tts"}\n' })
      }
      return fakeChild({ missing: true })
    }
    setImmediate(() => writeOutFile(args))
    return fakeChild({ code: 0 })
  }
  const service = createVoiceService({ spawnImpl, cacheDir: dir, now: () => clock })
  assert.equal((await service.capability()).reason, 'no-edge-tts')
  const probed = calls.length
  // 30 秒内的第二次探测直接吃缓存，不再起进程。
  clock += 10_000
  await service.capability()
  assert.equal(calls.length, probed, '负例在 TTL 内不重新探测')
  // 越过 TTL + 用户装好了 edge-tts：下次探测就能用，不必重启 DSH。
  clock += 30_000
  mode = 'ok'
  assert.deepEqual(await service.capability(), { available: true })
})

test('sample：成功生成、落盘为正式文件名、再次调用不再起进程', async (t) => {
  const dir = tempDir(t)
  const calls = []
  const service = createVoiceService({ spawnImpl: makeSpawn(t, { calls }), cacheDir: dir })
  const id = VOICE_SAMPLES[0].id
  const first = await service.sample(id)
  assert.equal(first.file, join(dir, `${id}.mp3`))
  assert.ok(existsSync(first.file), '生成后要 rename 成正式文件名')
  assert.ok(statSync(first.file).size > 2_000)
  assert.ok(!existsSync(`${first.file}.part`), '不留临时文件')

  const generationCalls = calls.filter((call) => isGenerateCall(call.args)).length
  assert.equal(generationCalls, 1, '只生成一次')
  // 探测通过的那个解释器要复用：不能再为生成多起一次 --probe。
  assert.equal(calls.filter((call) => isProbeCall(call.args)).length, 1, '生成前只探测一次')
  const second = await service.sample(id)
  assert.deepEqual(second, first)
  assert.equal(calls.filter((call) => isGenerateCall(call.args)).length, 1, '缓存命中不再起进程')
})

test('sample：缓存文件被删掉之后会重新生成（不会一直回 404 到重启）', async (t) => {
  const dir = tempDir(t)
  const id = VOICE_SAMPLES[0].id
  const calls = []
  const service = createVoiceService({ spawnImpl: makeSpawn(t, { calls }), cacheDir: dir })
  const first = await service.sample(id)
  assert.ok(existsSync(first.file))

  // README 就教用户怎么删缓存：内存里记过的文件没了，必须重新生成，而不是一直返回死路径。
  rmSync(first.file)
  const again = await service.sample(id)
  assert.ok(existsSync(again.file), '删掉缓存后要重新生成')
  assert.equal(calls.filter((call) => isGenerateCall(call.args)).length, 2, '第二次真的又跑了一次生成')
})

test('cachedSample：只读缓存不触发生成，非法 id 给 bad-voice', async (t) => {
  const dir = tempDir(t)
  const calls = []
  const service = createVoiceService({ spawnImpl: makeSpawn(t, { calls }), cacheDir: dir })
  assert.equal(service.cachedSample(VOICE_SAMPLES[0].id), null, '没生成过就是 null')
  assert.deepEqual(calls, [], '不许因为 peek 去跑 python')
  assert.throws(() => service.cachedSample('zh-CN-Evil'), (error) => error.code === 'bad-voice')
})

test('python 起不来（EACCES 之类）与「没有 python」分开报，别让人去装一个装了的 python', async (t) => {
  const dir = tempDir(t)
  const spawnImpl = () => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    setImmediate(() => child.emit('error', Object.assign(new Error('EACCES'), { code: 'EACCES' })))
    return child
  }
  const service = createVoiceService({ spawnImpl, cacheDir: dir })
  assert.deepEqual(await service.capability(), { available: false, reason: 'python-failed' })
  await assert.rejects(service.sample(VOICE_SAMPLES[0].id), (error) => error.code === 'python-failed')
})

test('dispose：插件停用时把还在跑的 python 杀掉，不留后台进程', async (t) => {
  const dir = tempDir(t)
  const killed = []
  const spawnImpl = (command, args) => {
    if (isProbeCall(args)) return fakeChild({ code: 0, stdout: '{"available": true, "reason": null}\n' })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = (signal) => {
      killed.push(signal)
      // 真实的 kill 之后也会 close：这里不 close，验证 dispose 本身不依赖它。
    }
    return child
  }
  // timeoutMs 调小：假子进程被 kill 后不会自己 close（真实进程会），别让用例等满 20 秒。
  const service = createVoiceService({ spawnImpl, cacheDir: dir, timeoutMs: 100 })
  const pending = service.sample(VOICE_SAMPLES[0].id).catch((error) => error)
  // 等 python 真的起来（探测 + 生成两次 spawn）
  await new Promise((resolve) => setTimeout(resolve, 30))
  service.dispose()
  assert.deepEqual(killed, ['SIGKILL'], 'dispose 要杀掉在跑的子进程')
  const result = await pending
  assert.equal(result instanceof Error, true)
})

test('sample：新进程复用磁盘上的缓存（不重新合成）', async (t) => {
  const dir = tempDir(t)
  const id = VOICE_SAMPLES[1].id
  writeFileSync(join(dir, `${id}.mp3`), Buffer.alloc(4096, 1))

  const calls = []
  const service = createVoiceService({ spawnImpl: makeSpawn(t, { calls }), cacheDir: dir })
  const sample = await service.sample(id)
  assert.equal(sample.bytes, 4096)
  assert.deepEqual(calls, [], '磁盘缓存命中时一个进程都不起')
})

test('sample：非法 id / 空音频 / 上游失败 / 超时都给稳定错误码，且不留临时文件', async (t) => {
  const dir = tempDir(t)
  const bad = createVoiceService({ spawnImpl: makeSpawn(t), cacheDir: dir })
  await assert.rejects(bad.sample('zh-CN-Evil'), (error) => error.code === 'bad-voice')
  await assert.rejects(bad.sample(''), (error) => error.code === 'bad-voice')

  const empty = createVoiceService({ spawnImpl: makeSpawn(t, { generate: 'empty' }), cacheDir: dir })
  await assert.rejects(empty.sample(VOICE_SAMPLES[2].id), (error) => error.code === 'tts-failed')

  const failing = createVoiceService({ spawnImpl: makeSpawn(t, { generate: 'fail' }), cacheDir: dir })
  await assert.rejects(failing.sample(VOICE_SAMPLES[3].id), (error) => error.code === 'tts-failed')

  const hanging = createVoiceService({
    spawnImpl: makeSpawn(t, { generate: 'hang' }),
    cacheDir: dir,
    timeoutMs: 20,
  })
  await assert.rejects(hanging.sample(VOICE_SAMPLES[4].id), (error) => error.code === 'timeout')

  // 失败路径不能留下半成品：目录里除了成功过的样本，不该有 .part 文件。
  const leftovers = readdirSync(dir).filter((name) => name.endsWith('.part'))
  assert.deepEqual(leftovers, [])
})

test('sample：同一音色并发只生成一次（单飞）', async (t) => {
  const dir = tempDir(t)
  const calls = []
  const service = createVoiceService({ spawnImpl: makeSpawn(t, { calls }), cacheDir: dir })
  const id = VOICE_SAMPLES[5].id
  const [a, b, c] = await Promise.all([service.sample(id), service.sample(id), service.sample(id)])
  assert.deepEqual(a, b)
  assert.deepEqual(b, c)
  const generationCalls = calls.filter((call) => isGenerateCall(call.args)).length
  assert.equal(generationCalls, 1, '并发三次只跑一次 python')
})

test('sample：没有可用 python 时抛出可解释的依赖错误（不是笼统失败）', async (t) => {
  const dir = tempDir(t)
  const service = createVoiceService({ spawnImpl: makeSpawn(t, { probe: 'missing' }), cacheDir: dir })
  await assert.rejects(service.sample(VOICE_SAMPLES[0].id), (error) => error.code === 'no-python')
  const noModule = createVoiceService({ spawnImpl: makeSpawn(t, { probe: 'no-module' }), cacheDir: dir })
  await assert.rejects(noModule.sample(VOICE_SAMPLES[0].id), (error) => error.code === 'no-edge-tts')
})

test('云端引擎：没配 Key 时 capability 与 sample 都给出 no-credentials（不起生成进程）', async (t) => {
  const dir = tempDir(t)
  const calls = []
  const service = createVoiceService({ spawnImpl: makeSpawn(t, { probe: 'no-credentials', calls }), cacheDir: dir })
  assert.deepEqual(await service.capability('doubao'), { available: false, reason: 'no-credentials' })
  await assert.rejects(
    service.sample(PROVIDER_VOICES.doubao[0], 'doubao'),
    (error) => error.code === 'no-credentials',
  )
  assert.equal(calls.filter((call) => isGenerateCall(call.args)).length, 0, '没凭据不该起生成进程')

  // Key 被上游拒绝与「没配 Key」是两回事：界面要能分别说。
  const rejected = createVoiceService({ spawnImpl: makeSpawn(t, { generate: 'unauthorized' }), cacheDir: dir })
  await assert.rejects(
    rejected.sample(VOICE_SAMPLES[0].id),
    (error) => error.code === 'unauthorized',
  )

  assert.deepEqual(await service.capability('nope'), { available: false, reason: 'bad-provider' })
  await assert.rejects(service.sample('anything', 'nope'), (error) => error.code === 'bad-provider')
})

test('云端引擎：样本按 provider 前缀落盘，同一 id 在两个引擎上不共用缓存', async (t) => {
  const dir = tempDir(t)
  const calls = []
  const service = createVoiceService({ spawnImpl: makeSpawn(t, { calls }), cacheDir: dir })
  const doubao = await service.sample(PROVIDER_VOICES.doubao[0], 'doubao')
  assert.equal(doubao.file, join(dir, `doubao--${PROVIDER_VOICES.doubao[0]}.mp3`))

  // 起 python 时要把引擎与音色都传下去，tts.py 才知道走哪家 API。
  const generation = calls.find((call) => isGenerateCall(call.args))
  assert.equal(generation.args[generation.args.indexOf('--provider') + 1], 'doubao')
  assert.equal(generation.args[generation.args.indexOf('--voice') + 1], PROVIDER_VOICES.doubao[0])

  // 跨引擎不能互相命中缓存：同一段文本换引擎就是另一个声音。
  assert.throws(
    () => service.cachedSample(PROVIDER_VOICES.doubao[0], 'minimax'),
    (error) => error.code === 'bad-voice',
    'minimax 不认豆包的音色 id',
  )
})

test('defaultSampleDir 跟随 DSH_HOME，与配置文件同一个插件目录', () => {
  assert.equal(defaultSampleDir('/custom/dsh', '/home/x'), '/custom/dsh/multichannel-story/voice-samples')
  assert.equal(defaultSampleDir('', '/home/x'), '/home/x/.dsh/multichannel-story/voice-samples')
  assert.equal(defaultSampleDir('  /trim/me  ', '/home/x'), '/trim/me/multichannel-story/voice-samples')
})
