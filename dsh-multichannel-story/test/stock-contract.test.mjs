import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  registerStockImageTools,
  PACKAGE_NAME,
  KEY_REFS,
  STOCK_IMAGE_TOOL_NAMES,
  __internals as hostInternals
} from '../stock-images.js'

const { cacheSearchItems, cachedSearchItem } = hostInternals

test('the bundle ships the migrated stock-image module in its package files', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.name, PACKAGE_NAME)
  assert.ok(manifest.files.includes('stock-images.js'), 'files[] must ship stock-images.js')
})

/** Minimal Cordis context capturing registrations and effects. */
function createHostContext() {
  const registrations = []
  const effects = []
  const disposed = []
  const tools = {
    getAll() {
      return registrations.slice()
    },
    register(definition) {
      registrations.push(definition)
      return () => {}
    }
  }
  const ctx = {
    logger: { warn() {}, error() {} },
    get(name) {
      if (name === 'credentials') {
        return {
          async resolve() {
            return undefined
          }
        }
      }
      return undefined
    },
    effect(fn, label) {
      const disposer = fn()
      effects.push(label)
      if (typeof disposer === 'function') disposed.push(disposer)
      return disposer
    },
    tools
  }
  return { ctx, tools, registrations, effects, disposed }
}

/** Small valid value per tool, for the render contract check. */
const RENDER_FIXTURES = {
  stock_image_search: {
    query: 'x',
    alt_query: '',
    count: 0,
    policy: 'policy',
    results: [],
    providers: [],
    notes: []
  },
  stock_image_download: {
    relative_path: 'stock-images/a.jpg',
    bytes: 1,
    mime: 'image/jpeg',
    width: 1,
    height: 1,
    source: 'wikimedia',
    license: 'CC BY 4.0',
    rights: 'commercial use OK · modification OK · attribution required · risk: medium',
    risk: 'medium',
    rights_notes: [],
    attribution: 'credit',
    attribution_forced: false,
    attribution_file: null,
    attribution_error: null
  },
  stock_image_sources: {
    checked: false,
    providers: [],
    tool_names: [],
    default_directory: 'stock-images',
    max_image_bytes: 1
  }
}

/** A JPEG header: enough for the signature sniffer and the dimension parser. */
function jpegBytes(width = 640, height = 480) {
  const buffer = Buffer.alloc(64, 0)
  buffer.writeUInt8(0xff, 0)
  buffer.writeUInt8(0xd8, 1)
  buffer.writeUInt8(0xff, 2)
  buffer.writeUInt8(0xe0, 3)
  buffer.writeUInt16BE(16, 4)
  buffer.writeUInt8(0xff, 20)
  buffer.writeUInt8(0xc0, 21)
  buffer.writeUInt16BE(17, 22)
  buffer.writeUInt8(8, 24)
  buffer.writeUInt16BE(height, 25)
  buffer.writeUInt16BE(width, 27)
  return buffer
}

/** Compose a fetch Response-like object from bytes or JSON. */
function fakeResponse(body, status = 200) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8')
  return {
    status,
    headers: {
      get(name) {
        return name.toLowerCase() === 'content-type'
          ? Buffer.isBuffer(body)
            ? 'image/jpeg'
            : 'application/json'
          : null
      }
    },
    body: null,
    async arrayBuffer() {
      return buffer
    }
  }
}

/** Install a fetch stub that answers by URL matcher, and restore it after. */
async function withFetchStub(routes, run) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    calls.push({ url: target, init: init ?? {} })
    for (const [match, responder] of routes) {
      if (target.includes(match)) return responder(target)
    }
    return fakeResponse({ error: 'unexpected request' }, 500)
  }
  try {
    return await run(calls)
  } finally {
    globalThis.fetch = original
  }
}

test('host registration registers the three tools with a registry-ready shape', () => {
  const { ctx, tools, registrations, effects, disposed } = createHostContext()
  const registered = registerStockImageTools({ ctx, tools })
  assert.deepEqual(registered.slice().sort(), STOCK_IMAGE_TOOL_NAMES.slice().sort())

  assert.equal(registrations.length, 3)
  assert.deepEqual(
    registrations.map((definition) => definition.name).sort(),
    ['stock_image_download', 'stock_image_search', 'stock_image_sources']
  )
  for (const definition of registrations) {
    assert.equal(typeof definition.description, 'string')
    assert.ok(definition.description.length > 60, 'the description has to teach the model when to use it')
    assert.equal(definition.parameters.type, 'object')
    const required = definition.parameters.required ?? []
    if (definition.name === 'stock_image_search') assert.deepEqual(required, ['query'])
    else if (definition.name === 'stock_image_download') assert.deepEqual(required, ['url'])
    else assert.deepEqual(required, [])
    assert.equal(definition.parameters.additionalProperties, false)
    assert.equal(typeof definition.execute, 'function')
    assert.equal(definition.output.schema.type, 'object')
    assert.equal(typeof definition.output.render, 'function')
    const blocks = definition.output.render({}, RENDER_FIXTURES[definition.name])
    assert.ok(Array.isArray(blocks))
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].type, 'text')
    assert.ok(blocks[0].text.length > 0)
  }

  assert.equal(effects.length, 4)
  assert.equal(disposed.length, 4)
  // One of the disposers must drop the process-local search cache, so a
  // disable/unload leaves no validated-download metadata behind.
  cacheSearchItems([
    { downloadUrl: 'https://example.com/a.jpg', source: 'wikimedia', title: 'a', rights: { allowed: true } }
  ])
  for (const disposer of disposed) disposer()
  assert.equal(cachedSearchItem('https://example.com/a.jpg'), undefined)
  for (const disposer of disposed) disposer()
})

test('host tools validate arguments before touching the network', async () => {
  const { ctx, tools, registrations } = createHostContext()
  registerStockImageTools({ ctx, tools })
  const byName = new Map(registrations.map((definition) => [definition.name, definition]))

  await assert.rejects(() => byName.get('stock_image_search').execute({}, {}), /invalid arguments: query/)
  await assert.rejects(
    () => byName.get('stock_image_search').execute({ query: 'x', sources: ['nope'] }, {}),
    /unknown source/
  )
  await assert.rejects(() => byName.get('stock_image_download').execute({ url: 'http://example.com/a.jpg' }, {}), /https/)
  await assert.rejects(
    () => byName.get('stock_image_download').execute({ url: 'https://example.com/a.jpg' }, {}),
    /rights unverified/
  )

  const sources = await byName.get('stock_image_sources').execute({}, {})
  assert.equal(sources.checked, false)
  assert.equal(sources.providers.length, 5)
  assert.deepEqual(
    [...new Set(sources.providers.filter((provider) => provider.requires_key).map((provider) => provider.key_ref))].sort(),
    [KEY_REFS.pexels, KEY_REFS.pixabay, KEY_REFS.unsplash].sort()
  )
})

test('search returns only policy-approved items and reports what it refused', async () => {
  const { ctx, tools, registrations } = createHostContext()
  registerStockImageTools({ ctx, tools })
  const search = registrations.find((definition) => definition.name === 'stock_image_search')

  const payload = {
    results: [
      {
        id: 'ok-1',
        title: 'Allowed photo',
        creator: 'Jane Doe',
        license: 'by',
        license_version: '4.0',
        license_url: 'https://creativecommons.org/licenses/by/4.0',
        width: 1600,
        height: 900,
        foreign_landing_url: 'https://example.org/photo-1',
        thumbnail: 'https://93.184.216.34/thumb-1.jpg',
        url: 'https://93.184.216.34/photo-1.jpg',
        attribution: 'Allowed photo by Jane Doe is licensed under CC BY 4.0.'
      },
      {
        id: 'nc-1',
        title: 'Non-commercial photo',
        creator: 'NC Photographer',
        license: 'by-nc',
        license_version: '4.0',
        license_url: 'https://creativecommons.org/licenses/by-nc/4.0',
        width: 1600,
        height: 900,
        url: 'https://93.184.216.34/photo-nc.jpg'
      },
      {
        id: 'nd-1',
        title: 'No-derivatives photo',
        license: 'by-nd',
        license_version: '4.0',
        width: 1600,
        height: 900,
        url: 'https://93.184.216.34/photo-nd.jpg'
      }
    ]
  }

  const value = await withFetchStub([['api.openverse.org', () => fakeResponse(payload)]], () =>
    search.execute({ query: 'test subject', sources: ['openverse'], count: 5 }, {})
  )

  assert.equal(value.count, 1)
  assert.equal(value.results[0].source, 'openverse')
  assert.match(value.results[0].rights, /commercial use OK/)
  assert.equal(value.results[0].risk, 'medium')
  assert.match(value.results[0].attribution, /CC BY 4\.0/)
  assert.match(value.policy, /commercial use and modification allowed/)

  const openverse = value.providers.find((provider) => provider.id === 'openverse')
  assert.equal(openverse.status, 'ok')
  assert.match(openverse.note, /refused/)
  assert.match(openverse.note, /non-commercial/)
  assert.match(openverse.note, /no-derivatives/)

  // Nothing that was refused may later be downloaded.
  const download = registrations.find((definition) => definition.name === 'stock_image_download')
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-stock-images-contract-'))
  try {
    const exec = { agent: { session: { header: { cwd: workspace } } } }
    await assert.rejects(
      () => download.execute({ url: 'https://93.184.216.34/photo-nc.jpg' }, exec),
      /rights unverified/
    )
    await assert.rejects(
      () => download.execute({ url: 'https://93.184.216.34/not-searched.jpg' }, exec),
      /rights unverified/
    )

    const saved = await withFetchStub([['93.184.216.34', () => fakeResponse(jpegBytes(1600, 900))]], () =>
      download.execute({ url: 'https://93.184.216.34/photo-1.jpg', filename: 'allowed-photo' }, exec)
    )
    assert.equal(saved.relative_path, 'stock-images/allowed-photo.jpg')
    assert.equal(saved.mime, 'image/jpeg')
    assert.equal(saved.width, 1600)
    assert.equal(saved.height, 900)
    assert.match(saved.rights, /attribution required/)
    assert.equal(saved.attribution_forced, false)
    assert.equal(saved.attribution_error, null)
    assert.equal(saved.attribution_file, 'stock-images/ATTRIBUTION.md')
    assert.ok((await stat(join(workspace, saved.relative_path))).size > 0)
    assert.match(await readFile(join(workspace, 'stock-images', 'ATTRIBUTION.md'), 'utf8'), /CC BY 4\.0/)

    // Attribution is a license condition: asking to skip it is overridden.
    const forced = await withFetchStub([['93.184.216.34', () => fakeResponse(jpegBytes())]], () =>
      download.execute(
        { url: 'https://93.184.216.34/photo-1.jpg', filename: 'forced', attribution: false },
        exec
      )
    )
    assert.equal(forced.attribution_forced, true)
    assert.equal(forced.attribution_file, 'stock-images/ATTRIBUTION.md')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a source mismatch is refused even when the result was cached', async () => {
  const { ctx, tools, registrations } = createHostContext()
  registerStockImageTools({ ctx, tools })
  const search = registrations.find((definition) => definition.name === 'stock_image_search')
  const download = registrations.find((definition) => definition.name === 'stock_image_download')

  const payload = {
    results: [
      {
        id: 'ok-2',
        title: 'Allowed photo',
        license: 'cc0',
        license_version: '1.0',
        license_url: 'https://creativecommons.org/publicdomain/zero/1.0',
        width: 1600,
        height: 900,
        url: 'https://93.184.216.34/photo-2.jpg'
      }
    ]
  }
  await withFetchStub([['api.openverse.org', () => fakeResponse(payload)]], () =>
    search.execute({ query: 'another subject', sources: ['openverse'] }, {})
  )

  const workspace = await mkdtemp(join(tmpdir(), 'dsh-stock-images-contract-'))
  try {
    const exec = { agent: { session: { header: { cwd: workspace } } } }
    await assert.rejects(
      () => download.execute({ url: 'https://93.184.216.34/photo-2.jpg', source: 'pexels' }, exec),
      /belongs to the openverse result/
    )
    // CC0 carries no attribution obligation, so the credit file is optional.
    const saved = await withFetchStub([['93.184.216.34', () => fakeResponse(jpegBytes())]], () =>
      download.execute({ url: 'https://93.184.216.34/photo-2.jpg', attribution: false }, exec)
    )
    assert.equal(saved.attribution_forced, false)
    assert.equal(saved.attribution_file, null)
    assert.match(saved.license, /^CC0/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('search reports size filters and forwards the requested page', async () => {
  const { ctx, tools, registrations } = createHostContext()
  registerStockImageTools({ ctx, tools })
  const search = registrations.find((definition) => definition.name === 'stock_image_search')

  const payload = {
    results: [
      {
        id: 'wide-1',
        title: 'Wide photo',
        license: 'cc0',
        width: 1600,
        height: 900,
        license_url: 'https://creativecommons.org/publicdomain/zero/1.0/',
        url: 'https://93.184.216.34/wide-1.jpg',
        foreign_landing_url: 'https://example.org/wide-1'
      },
      {
        id: 'narrow-1',
        title: 'Narrow photo',
        license: 'cc0',
        width: 600,
        height: 900,
        license_url: 'https://creativecommons.org/publicdomain/zero/1.0/',
        url: 'https://93.184.216.34/narrow-1.jpg',
        foreign_landing_url: 'https://example.org/narrow-1'
      }
    ]
  }

  let requestedUrl = ''
  await withFetchStub(
    [['api.openverse.org', (url) => ((requestedUrl = url), fakeResponse(payload))]],
    async () => {
      const value = await search.execute(
        { query: 'filter report subject', sources: ['openverse'], count: 1, min_width: 1200, page: 2 },
        {}
      )
      assert.equal(value.page, 2)
      assert.equal(value.count, 1)
      const openverse = value.providers.find((provider) => provider.id === 'openverse')
      assert.match(openverse.note, /filtered out: 1 narrower than min_width 1200px/)
      assert.ok(value.notes.some((note) => /filtered out by min_width\/orientation/.test(note)))
    }
  )
  assert.equal(new URL(requestedUrl).searchParams.get('page'), '2')
})

test('pagination continues after the previous page without skipping candidates', async () => {
  const { ctx, tools, registrations } = createHostContext()
  registerStockImageTools({ ctx, tools })
  const search = registrations.find((definition) => definition.name === 'stock_image_search')
  const dataset = Array.from({ length: 24 }, (_, index) => ({
    id: `page-photo-${index}`,
    title: `Page photo ${index}`,
    creator: 'Tester',
    license: 'cc0',
    license_version: '1.0',
    width: 1600,
    height: 900,
    license_url: 'https://creativecommons.org/publicdomain/zero/1.0/',
    url: `https://93.184.216.34/page-photo-${index}.jpg`,
    foreign_landing_url: `https://example.org/page-photo-${index}`,
    thumbnail: `https://93.184.216.34/page-photo-${index}-thumb.jpg`
  }))
  await withFetchStub(
    [
      [
        'api.openverse.org',
        (url) => {
          const parsed = new URL(url)
          const page = Number(parsed.searchParams.get('page'))
          const size = Number(parsed.searchParams.get('page_size'))
          return fakeResponse({ results: dataset.slice((page - 1) * size, page * size) })
        }
      ]
    ],
    async () => {
      const first = await search.execute(
        { query: 'pagination no gap', sources: ['openverse'], count: 8, min_width: 0 },
        {}
      )
      const second = await search.execute(
        { query: 'pagination no gap', sources: ['openverse'], count: 8, min_width: 0, page: 2 },
        {}
      )
      assert.deepEqual(
        first.results.map((result) => result.id),
        dataset.slice(0, 8).map((item) => item.id)
      )
      assert.deepEqual(
        second.results.map((result) => result.id),
        dataset.slice(8, 16).map((item) => item.id)
      )
    }
  )
})

test('multi-provider pagination keeps per-provider shares and continues without a gap', async () => {
  const previousKey = process.env.PEXELS_API_KEY
  process.env.PEXELS_API_KEY = 'test-pagination-key'
  try {
    const { ctx, tools, registrations } = createHostContext()
    registerStockImageTools({ ctx, tools })
    const search = registrations.find((definition) => definition.name === 'stock_image_search')
    const openverse = Array.from({ length: 12 }, (_, index) => ({
      id: `ov-${index}`,
      title: `Openverse ${index}`,
      license: 'cc0',
      width: 1600,
      height: 900,
      license_url: 'https://creativecommons.org/publicdomain/zero/1.0/',
      url: `https://93.184.216.34/ov-${index}.jpg`,
      foreign_landing_url: `https://example.org/ov-${index}`
    }))
    const pexels = Array.from({ length: 12 }, (_, index) => ({
      id: index,
      width: 1600,
      height: 900,
      url: `https://www.pexels.com/photo/${index}/`,
      photographer: 'Tester',
      photographer_url: '',
      alt: `Pexels ${index}`,
      src: { original: `https://93.184.216.34/px-${index}.jpg` }
    }))
    await withFetchStub(
      [
        [
          'api.openverse.org',
          (url) => {
            const parsed = new URL(url)
            const page = Number(parsed.searchParams.get('page'))
            const size = Number(parsed.searchParams.get('page_size'))
            return fakeResponse({ results: openverse.slice((page - 1) * size, page * size) })
          }
        ],
        [
          'api.pexels.com',
          (url) => {
            const parsed = new URL(url)
            const page = Number(parsed.searchParams.get('page'))
            const size = Number(parsed.searchParams.get('per_page'))
            return fakeResponse({ photos: pexels.slice((page - 1) * size, page * size) })
          }
        ]
      ],
      async () => {
        const args = { query: 'multi provider pagination', sources: ['openverse', 'pexels'], count: 5 }
        const first = await search.execute(args, {})
        const second = await search.execute({ ...args, page: 2 }, {})
        assert.deepEqual(
          first.results.map((result) => result.id),
          ['0', 'ov-0', '1', 'ov-1', '2']
        )
        assert.deepEqual(
          second.results.map((result) => result.id),
          ['3', 'ov-2', '4', 'ov-3', '5']
        )
      }
    )
  } finally {
    hostInternals.clearSearchCache()
    if (previousKey === undefined) delete process.env.PEXELS_API_KEY
    else process.env.PEXELS_API_KEY = previousKey
  }
})

test('a provider JSON error payload is reported as an error, not as empty results', async () => {
  const { ctx, tools, registrations } = createHostContext()
  registerStockImageTools({ ctx, tools })
  const search = registrations.find((definition) => definition.name === 'stock_image_search')
  await withFetchStub(
    [['api.openverse.org', () => fakeResponse({ error: { message: 'Search is too busy' } })]],
    async () => {
      await assert.rejects(
        () => search.execute({ query: 'provider error payload test', sources: ['openverse'], count: 1 }, {}),
        /provider returned an error payload: Search is too busy/
      )
    }
  )
})

test('the query cache bypasses an unconfigured answer after a key is added', async () => {
  const previousPexelsKey = process.env.PEXELS_API_KEY
  delete process.env.PEXELS_API_KEY
  hostInternals.clearSearchCache()
  try {
    const { ctx, tools, registrations } = createHostContext()
    registerStockImageTools({ ctx, tools })
    const search = registrations.find((definition) => definition.name === 'stock_image_search')
    const openversePayload = {
      results: [
        {
          id: 'cache-openverse',
          title: 'Cached Openverse photo',
          license: 'cc0',
          width: 1600,
          height: 900,
          url: 'https://93.184.216.34/cache-openverse.jpg',
          foreign_landing_url: 'https://example.org/cache-openverse'
        }
      ]
    }
    const pexelsPayload = {
      photos: [
        {
          id: 9001,
          width: 1600,
          height: 900,
          url: 'https://www.pexels.com/photo/9001/',
          photographer: 'Jane Doe',
          photographer_url: 'https://www.pexels.com/@jane',
          alt: 'A desk',
          src: {
            original: 'https://93.184.216.34/cache-pexels.jpg',
            large: 'https://93.184.216.34/cache-pexels-preview.jpg',
            medium: 'https://93.184.216.34/cache-pexels-medium.jpg'
          }
        }
      ]
    }
    const args = { query: 'cache readiness subject', sources: ['openverse', 'pexels'], count: 2 }
    await withFetchStub(
      [
        ['api.openverse.org', () => fakeResponse(openversePayload)],
        ['api.pexels.com', () => fakeResponse(pexelsPayload)]
      ],
      async () => {
        const before = await search.execute(args, {})
        assert.equal(before.providers.find((provider) => provider.id === 'pexels').status, 'unconfigured')
        process.env.PEXELS_API_KEY = 'test-readiness-key'
        const after = await search.execute(args, {})
        assert.equal(after.providers.find((provider) => provider.id === 'pexels').status, 'ok')
        assert.ok(after.results.some((result) => result.source === 'pexels'))
      }
    )
  } finally {
    hostInternals.clearSearchCache()
    if (previousPexelsKey === undefined) delete process.env.PEXELS_API_KEY
    else process.env.PEXELS_API_KEY = previousPexelsKey
  }
})

test('the Unsplash download_location call authenticates with Client-ID', async () => {
  const previousKey = process.env.UNSPLASH_ACCESS_KEY
  process.env.UNSPLASH_ACCESS_KEY = 'test-unsplash-key'
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-stock-images-unsplash-'))
  hostInternals.clearSearchCache()
  try {
    const { ctx, tools, registrations } = createHostContext()
    registerStockImageTools({ ctx, tools })
    const search = registrations.find((definition) => definition.name === 'stock_image_search')
    const download = registrations.find((definition) => definition.name === 'stock_image_download')
    const exec = { agent: { session: { header: { cwd: workspace } } } }
    const payload = {
      results: [
        {
          id: 'u-ok',
          alt_description: 'A desk',
          width: 1600,
          height: 900,
          user: { name: 'Jane Doe', links: { html: 'https://unsplash.com/@jane' } },
          links: {
            html: 'https://unsplash.com/photos/u-ok',
            download_location: 'https://api.unsplash.com/photos/u-ok/download?ixid=test'
          },
          urls: {
            full: 'https://images.unsplash.com/photo-u-ok?q=85',
            regular: 'https://images.unsplash.com/photo-u-ok?q=80&w=1080',
            small: 'https://images.unsplash.com/photo-u-ok?q=80&w=400'
          }
        }
      ]
    }

    await withFetchStub(
      [
        ['api.unsplash.com/search/photos', () => fakeResponse(payload)],
        ['api.unsplash.com/photos/u-ok/download', () => fakeResponse({ url: 'https://images.unsplash.com/photo-u-ok?q=85' })],
        ['images.unsplash.com', () => fakeResponse(jpegBytes(1600, 900))]
      ],
      async (calls) => {
        const value = await search.execute({ query: 'unsplash callback success', sources: ['unsplash'], count: 1 }, {})
        assert.equal(value.count, 1)
        const saved = await download.execute(
          { url: value.results[0].download_url, filename: 'unsplash-callback' },
          exec
        )
        assert.equal(saved.unsplash_tracking_error, null)
        const callback = calls.find((call) => call.url.includes('api.unsplash.com/photos/u-ok/download'))
        assert.ok(callback, 'the download_location endpoint must be called')
        assert.equal(callback.init.headers.authorization, 'Client-ID test-unsplash-key')
        assert.equal(download.output.render({}, saved)[0].text.includes('download callback failed'), false)
      }
    )
  } finally {
    hostInternals.clearSearchCache()
    if (previousKey === undefined) delete process.env.UNSPLASH_ACCESS_KEY
    else process.env.UNSPLASH_ACCESS_KEY = previousKey
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a failed Unsplash download callback is surfaced in the download result', async () => {
  const previousKey = process.env.UNSPLASH_ACCESS_KEY
  process.env.UNSPLASH_ACCESS_KEY = 'test-unsplash-key'
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-stock-images-unsplash-fail-'))
  hostInternals.clearSearchCache()
  try {
    const { ctx, tools, registrations } = createHostContext()
    registerStockImageTools({ ctx, tools })
    const search = registrations.find((definition) => definition.name === 'stock_image_search')
    const download = registrations.find((definition) => definition.name === 'stock_image_download')
    const exec = { agent: { session: { header: { cwd: workspace } } } }
    const payload = {
      results: [
        {
          id: 'u-fail',
          alt_description: 'A desk',
          width: 1600,
          height: 900,
          user: { name: 'Jane Doe', links: { html: 'https://unsplash.com/@jane' } },
          links: {
            html: 'https://unsplash.com/photos/u-fail',
            download_location: 'https://api.unsplash.com/photos/u-fail/download?ixid=test'
          },
          urls: { full: 'https://images.unsplash.com/photo-u-fail?q=85' }
        }
      ]
    }

    await withFetchStub(
      [
        ['api.unsplash.com/search/photos', () => fakeResponse(payload)],
        ['api.unsplash.com/photos/u-fail/download', () => fakeResponse({ errors: ['bad key'] }, 401)],
        ['images.unsplash.com', () => fakeResponse(jpegBytes(1600, 900))]
      ],
      async () => {
        const value = await search.execute({ query: 'unsplash callback failure', sources: ['unsplash'], count: 1 }, {})
        const saved = await download.execute({ url: value.results[0].download_url, filename: 'unsplash-fail' }, exec)
        assert.match(saved.unsplash_tracking_error, /HTTP 401/)
        assert.match(download.output.render({}, saved)[0].text, /WARNING: the Unsplash download callback failed/)
      }
    )
  } finally {
    hostInternals.clearSearchCache()
    if (previousKey === undefined) delete process.env.UNSPLASH_ACCESS_KEY
    else process.env.UNSPLASH_ACCESS_KEY = previousKey
    await rm(workspace, { recursive: true, force: true })
  }
})

test('an off-host Unsplash download_location never receives the Client-ID', async () => {
  const previousKey = process.env.UNSPLASH_ACCESS_KEY
  process.env.UNSPLASH_ACCESS_KEY = 'test-unsplash-key'
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-stock-images-unsplash-host-'))
  hostInternals.clearSearchCache()
  try {
    const { ctx, tools, registrations } = createHostContext()
    registerStockImageTools({ ctx, tools })
    const search = registrations.find((definition) => definition.name === 'stock_image_search')
    const download = registrations.find((definition) => definition.name === 'stock_image_download')
    const exec = { agent: { session: { header: { cwd: workspace } } } }
    const payload = {
      results: [
        {
          id: 'u-host',
          alt_description: 'A desk',
          width: 1600,
          height: 900,
          user: { name: 'Jane Doe', links: { html: 'https://unsplash.com/@jane' } },
          links: {
            html: 'https://unsplash.com/photos/u-host',
            download_location: 'https://evil.example/photos/u-host/download'
          },
          urls: { full: 'https://images.unsplash.com/photo-u-host?q=85' }
        }
      ]
    }
    await withFetchStub(
      [
        ['api.unsplash.com/search/photos', () => fakeResponse(payload)],
        ['images.unsplash.com', () => fakeResponse(jpegBytes(1600, 900))]
      ],
      async (calls) => {
        const value = await search.execute({ query: 'unsplash off-host callback', sources: ['unsplash'], count: 1 }, {})
        const saved = await download.execute({ url: value.results[0].download_url, filename: 'unsplash-host' }, exec)
        assert.match(saved.unsplash_tracking_error, /not on api\.unsplash\.com/)
        assert.equal(calls.some((call) => call.url.includes('evil.example')), false)
        assert.match(download.output.render({}, saved)[0].text, /WARNING: the Unsplash download callback failed/)
      }
    )
  } finally {
    hostInternals.clearSearchCache()
    if (previousKey === undefined) delete process.env.UNSPLASH_ACCESS_KEY
    else process.env.UNSPLASH_ACCESS_KEY = previousKey
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the migrated module reports the owning package name', () => {
  assert.equal(PACKAGE_NAME, 'dsh-multichannel-story')
})

test('tools already offered by another plugin are left alone', () => {
  const { ctx, tools, registrations, effects } = createHostContext()
  tools.getAll = () => [
    { name: 'stock_image_search' },
    { name: 'stock_image_download' },
    { name: 'stock_image_sources' }
  ]
  const registered = registerStockImageTools({ ctx, tools })
  assert.deepEqual(registered, [])
  assert.equal(registrations.length, 0, 'no duplicate registrations')
  assert.equal(effects.length, 0, 'no cache effect without any owned tool')
})

test('a partial overlap registers only the missing tools', () => {
  const { ctx, tools, registrations, effects } = createHostContext()
  tools.getAll = () => [{ name: 'stock_image_search' }]
  const registered = registerStockImageTools({ ctx, tools })
  assert.deepEqual(registered.slice().sort(), ['stock_image_download', 'stock_image_sources'])
  assert.deepEqual(
    registrations.map((definition) => definition.name).sort(),
    ['stock_image_download', 'stock_image_sources']
  )
  assert.equal(effects.length, 3, 'two tools plus the cache effect')
})

test('a failing registration is not reported as registered and adds no cache effect', () => {
  const { ctx, tools, effects } = createHostContext()
  tools.register = () => {
    throw new Error('duplicate tool name')
  }
  const registered = registerStockImageTools({ ctx, tools })
  assert.deepEqual(registered, [], '失败的注册不能出现在返回值里')
  assert.equal(
    effects.includes('dsh-multichannel-story: stock image cache'),
    false,
    '没有任何工具注册成功时不需要缓存清理 effect',
  )
})
