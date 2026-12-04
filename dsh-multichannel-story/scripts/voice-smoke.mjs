/**
 * 真实 HTTP 冒烟：起一个临时 node:http 服务，挂上插件的作品路由（真 python + 真 edge-tts
 * 由 DSH_PYTHON 指向的临时 venv 提供），验证：
 *   1. /api/voice/capability 能报出「可用」；
 *   2. /api/voice/sample 真生成一段 mp3、回 audio/mpeg 与正确长度；
 *   3. 第二次请求命中磁盘缓存、明显更快；
 *   4. Range 请求回 206（试听可以拖）；
 *   5. 跨站 Origin 被围栏拦下。
 * 只在本地跑，不写真实 profile；缓存目录与 DSH_HOME 都在临时目录里。
 */
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createWorksRouter } from '../index.js'
import { createWorksStore } from '../works.js'
import { createVoiceService } from '../voice.js'

const root = mkdtempSync(join(tmpdir(), 'mcs-e2e-home-'))
const dshHome = mkdtempSync(join(tmpdir(), 'mcs-e2e-dsh-'))
// 让 tts.py 子进程读同一个 DSH_HOME（凭据与缓存都从它下面找）。
process.env.DSH_HOME = dshHome
const cacheDir = join(dshHome, 'multichannel-story', 'voice-samples')
const store = createWorksStore({ dshHome, home: root })
const voice = createVoiceService({ cacheDir })
const router = createWorksRouter({ store, voice })

const server = createServer((req, res) => {
  router(req, res).catch(() => {
    res.destroy()
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/multichannel-story`
const origin = { origin: base.slice(0, base.indexOf('/multichannel-story')) }

let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === '' ? '' : ` — ${detail}`}`)
  if (!ok) failures += 1
}

const capability = await fetch(`${base}/api/voice/capability`, { headers: origin })
const capabilityBody = await capability.json()
check('capability 200', capability.status === 200, JSON.stringify(capabilityBody))
check('capability 报告可用', capabilityBody.available === true, JSON.stringify(capabilityBody))

const started = Date.now()
const first = await fetch(`${base}/api/voice/sample?voice=zh-CN-YunjianNeural`, { headers: origin })
const firstBytes = Buffer.from(await first.arrayBuffer())
const firstMs = Date.now() - started
check('样本 200', first.status === 200)
check('content-type 是 audio/mpeg', first.headers.get('content-type') === 'audio/mpeg', String(first.headers.get('content-type')))
check('样本大于 20KB（真音频）', firstBytes.length > 20_000, `${firstBytes.length} bytes`)
check('MP3 帧头', firstBytes[0] === 0xff && (firstBytes[1] & 0xe0) === 0xe0, firstBytes.subarray(0, 2).toString('hex'))
check('生成耗时记录了', firstMs > 0, `${firstMs} ms`)
check('文件落在缓存目录', statSync(join(cacheDir, 'zh-CN-YunjianNeural.mp3')).size === firstBytes.length)

const cachedStart = Date.now()
const second = await fetch(`${base}/api/voice/sample?voice=zh-CN-YunjianNeural`, { headers: origin })
const secondBytes = Buffer.from(await second.arrayBuffer())
const cachedMs = Date.now() - cachedStart
check('第二次内容一致', secondBytes.equals(firstBytes))
check('第二次明显更快（命中磁盘缓存）', cachedMs < firstMs / 2, `${firstMs} ms → ${cachedMs} ms`)

const ranged = await fetch(`${base}/api/voice/sample?voice=zh-CN-YunjianNeural`, {
  headers: { ...origin, range: 'bytes=100-199' },
})
const rangedBytes = Buffer.from(await ranged.arrayBuffer())
check('Range 回 206', ranged.status === 206, String(ranged.status))
check('Range 长度 100', rangedBytes.length === 100, `${rangedBytes.length}`)
check('content-range 头', ranged.headers.get('content-range') === `bytes 100-199/${firstBytes.length}`, String(ranged.headers.get('content-range')))

const bad = await fetch(`${base}/api/voice/sample?voice=zh-CN-Evil`, { headers: origin })
check('非法音色 400', bad.status === 400, String(bad.status))

// 云端引擎（可选）：设 DSH_TTS_SMOKE_PROVIDER=doubao|minimax 并且凭据已配置时才跑。
// 这样默认的冒烟仍然只依赖本机 edge-tts，不会因为「没填 Key」把整份冒烟判失败。
const smokeProvider = process.env.DSH_TTS_SMOKE_PROVIDER ?? ''
if (smokeProvider !== '') {
  const info = await (await fetch(`${base}/api/voice/capability?provider=${smokeProvider}`, { headers: origin })).json()
  check(`${smokeProvider} capability 可用`, info.available === true, JSON.stringify(info))
  if (info.available === true) {
    // 不传音色就按引擎给默认值：空 voice 会被 Host 判 400，冒烟会看不出真正原因。
    const fallback = smokeProvider === 'doubao' ? 'zh_female_vv_uranus_bigtts' : 'male-qn-qingse'
    const voiceId = process.env.DSH_TTS_SMOKE_VOICE ?? fallback
    const query = `voice=${encodeURIComponent(voiceId)}&provider=${encodeURIComponent(smokeProvider)}`
    const res = await fetch(`${base}/api/voice/sample?${query}`, { headers: origin })
    check(`${smokeProvider} 样本 200`, res.status === 200, `status ${res.status}`)
    if (res.status === 200) {
      const size = (await res.arrayBuffer()).byteLength
      // 2KB 是 host 侧认定「空音频」的下限，与 voice.js 的 MIN_SAMPLE_BYTES 一致。
      check(`${smokeProvider} 样本非空`, size > 2000, `${size} bytes`)
    }
  }
}

// 配音引擎凭据：设置页保存 Key 的整条链路（真文件、真 0600、真探测缓存失效）。
const credsPath = join(dshHome, 'multichannel-story', 'tts.json')
const credsEmpty = await (await fetch(`${base}/api/tts/credentials`, { headers: origin })).json()
check('凭据 GET：两家都未配置', credsEmpty.providers?.doubao?.configured === false && credsEmpty.providers?.minimax?.configured === false, JSON.stringify(credsEmpty))
const smokeKey = 'sk-smoke-abcdef123456'
const posted = await fetch(`${base}/api/tts/credentials`, {
  method: 'POST',
  headers: { ...origin, 'content-type': 'application/json' },
  body: JSON.stringify({ provider: 'doubao', apiKey: smokeKey }),
})
const postedBody = await posted.json()
check('凭据 POST 200', posted.status === 200, JSON.stringify(postedBody))
check('响应只回尾号', postedBody.providers?.doubao?.hint === '····3456' && !JSON.stringify(postedBody).includes(smokeKey), JSON.stringify(postedBody))
check('凭据落盘 0600', existsSync(credsPath) && (statSync(credsPath).mode & 0o777) === 0o600, String(existsSync(credsPath)))
const afterSave = await (await fetch(`${base}/api/voice/capability?provider=doubao`, { headers: origin })).json()
check('保存后探测缓存已失效', afterSave.available === true, JSON.stringify(afterSave))
const badCreds = await fetch(`${base}/api/tts/credentials`, {
  method: 'POST',
  headers: { ...origin, 'content-type': 'application/json' },
  body: JSON.stringify({ provider: 'edge', apiKey: smokeKey }),
})
check('非法引擎 400', badCreds.status === 400, String(badCreds.status))

const crossSite = await fetch(`${base}/api/voice/sample?voice=zh-CN-YunjianNeural`, {
  headers: { origin: 'http://evil.example' },
})
check('跨站 Origin 403', crossSite.status === 403, String(crossSite.status))

server.close()
console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)
