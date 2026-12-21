import { test, describe, after, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert'
import path from 'path'
import fsp from 'node:fs/promises'
import os from 'node:os'

function frame(body, bin) {
  const metaBuf = Buffer.from(JSON.stringify({ model: getActiveModel(), ...body }))
  const binBuf = Buffer.isBuffer(bin) ? bin : Buffer.from(bin)
  const hdr = Buffer.alloc(4)
  hdr.writeUInt32BE(metaBuf.length, 0)
  return Buffer.concat([hdr, metaBuf, binBuf])
}

async function seedFile(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, data)
}
function emptyBundleMetadata() {
  return JSON.stringify({ model: getActiveModel(), dim: 1, count: 0, chunks: [] })
}

const originalOffline = process.env.CDS_MCP_OFFLINE
process.env.CDS_MCP_OFFLINE = 'true'

const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'downloadEmbeddings-'))

const { downloadEmbeddings, resolveLocalVersion, fetchTimeouts } =
  await import('../lib/searchMarkdownDocs.js')
const {
  getActiveModel,
  getActiveModelFolder,
  getActiveEmbeddingsDir,
  toDirName,
  setEmbeddingsDir,
  DEFAULT_DIR: originalDir
} = await import('../lib/calculateEmbeddings.js')
const cds = (await import('@sap/cds')).default

setEmbeddingsDir(tmpDir)

const MODEL_FOLDER = getActiveModelFolder()
const DEFAULT_EMBEDDINGS_DIR = getActiveEmbeddingsDir()
const modelEtagsRoot = path.join(getActiveEmbeddingsDir(), 'etags')
const manifestEtagPath = path.join(getActiveEmbeddingsDir(), 'etags', cds.version, 'manifest.etag')

beforeEach(() => {
  process.env.CDS_MCP_OFFLINE = 'true'
  setEmbeddingsDir(tmpDir)
})
afterEach(() => {
  mock.restoreAll()
  setEmbeddingsDir(originalDir)
  if (originalOffline === undefined) delete process.env.CDS_MCP_OFFLINE
  else process.env.CDS_MCP_OFFLINE = originalOffline
})

test('reads timeout values from environment variables', async () => {
  const manifestTimeout = process.env.CDS_MCP_MANIFEST_TIMEOUT
  const downloadTimeout = process.env.CDS_MCP_DOWNLOAD_TIMEOUT
  process.env.CDS_MCP_MANIFEST_TIMEOUT = '1234'
  process.env.CDS_MCP_DOWNLOAD_TIMEOUT = '5678'

  try {
    const { fetchTimeouts: configuredTimeouts } = await import(
      `../lib/searchMarkdownDocs.js?timeout-test=${Date.now()}`
    )
    assert.strictEqual(configuredTimeouts.manifest, 1234)
    assert.strictEqual(configuredTimeouts.bundle, 5678)
  } finally {
    if (manifestTimeout === undefined) delete process.env.CDS_MCP_MANIFEST_TIMEOUT
    else process.env.CDS_MCP_MANIFEST_TIMEOUT = manifestTimeout
    if (downloadTimeout === undefined) delete process.env.CDS_MCP_DOWNLOAD_TIMEOUT
    else process.env.CDS_MCP_DOWNLOAD_TIMEOUT = downloadTimeout
  }
})

test('rejects fractional timeout environment values', async () => {
  const manifestTimeout = process.env.CDS_MCP_MANIFEST_TIMEOUT
  const downloadTimeout = process.env.CDS_MCP_DOWNLOAD_TIMEOUT
  process.env.CDS_MCP_MANIFEST_TIMEOUT = '1.5'
  process.env.CDS_MCP_DOWNLOAD_TIMEOUT = '5678'

  try {
    await assert.rejects(
      import(`../lib/searchMarkdownDocs.js?fractional-timeout-test=${Date.now()}`),
      {
        message: /CDS_MCP_MANIFEST_TIMEOUT must be a positive integer number of milliseconds/
      }
    )
  } finally {
    if (manifestTimeout === undefined) delete process.env.CDS_MCP_MANIFEST_TIMEOUT
    else process.env.CDS_MCP_MANIFEST_TIMEOUT = manifestTimeout
    if (downloadTimeout === undefined) delete process.env.CDS_MCP_DOWNLOAD_TIMEOUT
    else process.env.CDS_MCP_DOWNLOAD_TIMEOUT = downloadTimeout
  }
})

test('rejects non-positive, non-finite, and out-of-range timeout environment values', async () => {
  const manifestTimeout = process.env.CDS_MCP_MANIFEST_TIMEOUT
  const downloadTimeout = process.env.CDS_MCP_DOWNLOAD_TIMEOUT

  try {
    for (const [manifest, bundle] of [
      ['0', '5678'],
      ['not-a-number', '5678'],
      ['1234', '2147483648']
    ]) {
      process.env.CDS_MCP_MANIFEST_TIMEOUT = manifest
      process.env.CDS_MCP_DOWNLOAD_TIMEOUT = bundle
      await assert.rejects(
        import(`../lib/searchMarkdownDocs.js?invalid-timeout-test=${manifest}-${bundle}`),
        {
          message: /must be a positive integer number of milliseconds/
        }
      )
    }
  } finally {
    if (manifestTimeout === undefined) delete process.env.CDS_MCP_MANIFEST_TIMEOUT
    else process.env.CDS_MCP_MANIFEST_TIMEOUT = manifestTimeout
    if (downloadTimeout === undefined) delete process.env.CDS_MCP_DOWNLOAD_TIMEOUT
    else process.env.CDS_MCP_DOWNLOAD_TIMEOUT = downloadTimeout
  }
})

after(async () => {
  mock.restoreAll()
  setEmbeddingsDir(originalDir)
  if (originalOffline === undefined) delete process.env.CDS_MCP_OFFLINE
  else process.env.CDS_MCP_OFFLINE = originalOffline
  await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
})

describe('downloadEmbeddings (bundle endpoint)', () => {
  const testVer = '__test_bundle__'
  const testDir = path.join(DEFAULT_EMBEDDINGS_DIR, testVer)

  beforeEach(async () => {
    mock.restoreAll()
    await fsp.rm(DEFAULT_EMBEDDINGS_DIR, { recursive: true, force: true }).catch(() => {})
    await fsp.mkdir(DEFAULT_EMBEDDINGS_DIR, { recursive: true })
  })

  describe('200 bundle, no prior state', () => {
    let fetchMock
    beforeEach(() => {
      fetchMock = mock.method(globalThis, 'fetch', async () => {
        return new Response(
          frame({ dim: 1, count: 1, chunks: ['hi'] }, Buffer.from(new Float32Array([1.5]).buffer)),
          {
            status: 200,
            headers: {
              etag: 'W/"seed"',
              'x-embeddings-version': testVer,
              'content-type': 'application/octet-stream'
            }
          }
        )
      })
    })

    test('sends cds and model query params', async () => {
      await downloadEmbeddings()
      const url = new URL(String(fetchMock.mock.calls[0].arguments[0]))
      assert.strictEqual(url.pathname.endsWith('/getEmbeddings'), true)
      assert.strictEqual(url.searchParams.get('cds'), cds.version)
      assert.strictEqual(url.searchParams.get('model'), MODEL_FOLDER)
    })

    test('200 response stamps lastChecked in etag file', async () => {
      const before = Date.now()
      await downloadEmbeddings()
      const saved = JSON.parse(await fsp.readFile(manifestEtagPath, 'utf-8'))
      assert.ok(
        typeof saved.lastChecked === 'number',
        'lastChecked must be written after a 200 download'
      )
      assert.ok(saved.lastChecked >= before)
    })

    test('when detection misses, etag lands under "latest" pseudo-version, never "unknown"', async () => {
      const newestEtag = path.join(modelEtagsRoot, 'latest', 'manifest.etag')
      const unknownEtag = path.join(modelEtagsRoot, 'unknown', 'manifest.etag')
      const savedVersion = cds.version

      try {
        cds.version = undefined
        await downloadEmbeddings()

        assert.strictEqual(
          await fsp.access(unknownEtag).then(
            () => true,
            () => false
          ),
          false,
          'no etag file may be created under <DEFAULT_DIR>/etags/unknown/'
        )
        assert.ok(
          await fsp.access(newestEtag).then(
            () => true,
            () => false
          ),
          `etag must be written under "etags/latest" pseudo-version dir: ${newestEtag}`
        )

        const saved = JSON.parse(await fsp.readFile(newestEtag, 'utf-8'))
        assert.strictEqual(
          saved.etag,
          'W/"seed"',
          'etag payload must match the bundle response header'
        )
        assert.strictEqual(
          saved.commitId,
          testVer,
          'stored commitId must be the x-embeddings-version returned by the server'
        )
      } finally {
        cds.version = savedVersion
      }
    })

    test('writes versioned json + bin and returns updated=true', async () => {
      const r = await downloadEmbeddings()
      assert.strictEqual(r.updated, true)
      assert.strictEqual(r.commitId, testVer)

      const meta = JSON.parse(await fsp.readFile(path.join(testDir, 'code-chunks.json'), 'utf-8'))
      assert.deepStrictEqual(meta.chunks, ['hi'])
      assert.strictEqual(
        meta.embeddings,
        undefined,
        'embeddings field must be stripped from meta json'
      )

      const bin = await fsp.readFile(path.join(testDir, 'code-chunks.bin'))
      assert.strictEqual(bin.length, 4, '1 chunk * 1 dim * 4 bytes')
    })

    test('persists etag+commitId, sends If-None-Match on next call, 304 → returns stored version dir', async () => {
      await downloadEmbeddings()
      const saved = JSON.parse(await fsp.readFile(manifestEtagPath, 'utf-8'))
      assert.strictEqual(saved.etag, 'W/"seed"')
      assert.strictEqual(saved.commitId, testVer)

      // Stale lastChecked so the daily skip does not swallow the next call.
      await fsp.writeFile(manifestEtagPath, JSON.stringify({ ...saved, lastChecked: 0 }))

      const mock304 = mock.method(globalThis, 'fetch', async () => {
        return new Response(null, { status: 304 })
      })
      const r = await downloadEmbeddings()
      assert.strictEqual(
        (mock304.mock.calls[0].arguments[1] ?? {}).headers?.['If-None-Match'],
        'W/"seed"'
      )
      assert.strictEqual(r.updated, false)
      assert.strictEqual(r.commitId, testVer, '304 returns the commit id stored alongside the etag')
    })

    test('skips fetch when lastChecked is within 24h and local files exist', async () => {
      const etagData = {
        etag: 'W/"seed"',
        runtime: 'node',
        commitId: testVer,
        model: getActiveModel(),
        lastChecked: Date.now()
      }
      await seedFile(manifestEtagPath, JSON.stringify(etagData))
      await seedFile(path.join(testDir, 'code-chunks.json'), emptyBundleMetadata())
      await seedFile(path.join(testDir, 'code-chunks.bin'), Buffer.alloc(0))

      const r = await downloadEmbeddings()
      assert.strictEqual(fetchMock.mock.calls.length, 0, 'must not call fetch within daily window')
      assert.strictEqual(r.updated, false)
      assert.strictEqual(r.commitId, testVer)
    })

    test('daily skip falls through to fetch when local files are missing', async () => {
      const etagData = {
        etag: 'W/"seed"',
        commitId: testVer,
        model: getActiveModel(),
        lastChecked: Date.now()
      }
      await seedFile(manifestEtagPath, JSON.stringify(etagData))
      // testDir intentionally absent

      await downloadEmbeddings()
      assert.strictEqual(
        fetchMock.mock.calls.length,
        1,
        'must fall through to fetch when local files are missing'
      )
    })

    test('304 response stamps lastChecked in etag file', async () => {
      await downloadEmbeddings()
      // Stale lastChecked so the daily skip does not swallow the 304 call.
      const prev = JSON.parse(await fsp.readFile(manifestEtagPath, 'utf-8'))
      await fsp.writeFile(manifestEtagPath, JSON.stringify({ ...prev, lastChecked: 0 }))
      const before = Date.now()
      mock.method(globalThis, 'fetch', async () => new Response(null, { status: 304 }))
      await downloadEmbeddings()
      const saved = JSON.parse(await fsp.readFile(manifestEtagPath, 'utf-8'))
      assert.ok(typeof saved.lastChecked === 'number', 'lastChecked must be written after a 304')
      assert.ok(saved.lastChecked >= before)
    })
  })

  describe('304 not modified', () => {
    let fetchMock
    beforeEach(() => {
      fetchMock = mock.method(globalThis, 'fetch', async () => {
        return new Response(null, { status: 304 })
      })
    })

    test('304 returns the stored commit id, not the newest local dir', async () => {
      const older = '__test_bundle_1.0.0__'
      const newer = '__test_bundle_9.9.9__'
      for (const v of [older, newer]) {
        const dir = path.join(DEFAULT_EMBEDDINGS_DIR, v)
        await seedFile(path.join(dir, 'code-chunks.json'), emptyBundleMetadata())
        await seedFile(path.join(dir, 'code-chunks.bin'), Buffer.alloc(0))
      }
      // Etag file says: for THIS cds version, server would serve `older`.
      await seedFile(manifestEtagPath, JSON.stringify({ etag: 'W/"seed"', commitId: older }))

      const r = await downloadEmbeddings()
      assert.strictEqual(r.commitId, older, '304 must return stored version, not newest-local')
      assert.strictEqual(r.localDir, path.join(DEFAULT_EMBEDDINGS_DIR, older))
    })

    test('proceeds with fetch when lastChecked is stale (>24h)', async () => {
      const etagData = {
        etag: 'W/"seed"',
        commitId: testVer,
        model: getActiveModel(),
        lastChecked: Date.now() - 86_400_001
      }
      await seedFile(manifestEtagPath, JSON.stringify(etagData))
      await seedFile(path.join(testDir, 'code-chunks.json'), emptyBundleMetadata())
      await seedFile(path.join(testDir, 'code-chunks.bin'), Buffer.alloc(0))

      await downloadEmbeddings()
      assert.ok(fetchMock.mock.calls.length > 0, 'fetch must be called when lastChecked is stale')
    })

    test('throws when etag file has no commitId', async () => {
      await seedFile(manifestEtagPath, JSON.stringify({ etag: 'W/"orphan"' }))
      await assert.rejects(downloadEmbeddings(), /no commitId/)
    })

    test('throws when the stored commit id dir is missing on disk', async () => {
      await seedFile(manifestEtagPath, JSON.stringify({ etag: 'W/"orphan"', commitId: '__gone__' }))
      await assert.rejects(downloadEmbeddings(), /missing files/)
    })
  })

  describe('non-OK responses', () => {
    test('throws on non-OK status', async () => {
      mock.method(
        globalThis,
        'fetch',
        async () => new Response(null, { status: 500, statusText: 'Server Err' })
      )
      await assert.rejects(downloadEmbeddings(), /Failed to fetch bundle: 500/)
    })

    test('includes available models when manifest is reachable', async () => {
      mock.method(globalThis, 'fetch', async (url) => {
        if (new URL(String(url)).pathname.endsWith('/manifest.json')) {
          return new Response(
            JSON.stringify({
              'model-a': [{ model: 'model-a' }],
              'model-b': [{ model: 'model-b' }]
            }),
            { status: 200 }
          )
        }
        return new Response(null, { status: 404, statusText: 'Not Found' })
      })
      await assert.rejects(downloadEmbeddings(), (err) => {
        assert.match(err.message, /Failed to fetch bundle: 404/)
        assert.match(err.message, /Available models/)
        assert.match(err.message, /model-a/)
        return true
      })
    })

    test('problem+json 404 includes available models from manifest', async () => {
      mock.method(globalThis, 'fetch', async (url) => {
        if (new URL(String(url)).pathname.endsWith('/manifest.json')) {
          return new Response(JSON.stringify({ 'model-a': [{ model: 'model-a' }] }), {
            status: 200
          })
        }
        const activeModel = getActiveModel()
        return new Response(
          JSON.stringify({
            title: 'Model Not Found',
            status: 404,
            detail: `Model not found: ${activeModel}`,
            model: activeModel
          }),
          {
            status: 404,
            statusText: 'Not Found',
            headers: { 'content-type': 'application/problem+json' }
          }
        )
      })
      await assert.rejects(downloadEmbeddings(), (err) => {
        assert.match(err.message, /Failed to fetch bundle: 404/)
        assert.match(err.message, /Available models/)
        assert.match(err.message, /model-a/)
        return true
      })
    })

    test('has no available-models suffix when manifest is unreachable', async () => {
      mock.method(
        globalThis,
        'fetch',
        async () => new Response(null, { status: 503, statusText: 'Unavailable' })
      )
      await assert.rejects(downloadEmbeddings(), (err) => {
        assert.match(err.message, /Failed to fetch bundle: 503/)
        assert.doesNotMatch(err.message, /Available models/)
        return true
      })
    })

    test('x-embeddings-model header does not trigger model-mismatch error', async () => {
      mock.method(globalThis, 'fetch', async (url) => {
        if (new URL(String(url)).pathname.endsWith('/manifest.json')) {
          return new Response(JSON.stringify({}), { status: 200 })
        }
        return new Response(null, {
          status: 400,
          statusText: 'Bad Request',
          headers: { 'x-embeddings-model': 'some--other-model' }
        })
      })
      await assert.rejects(downloadEmbeddings(), (err) => {
        assert.match(err.message, /Failed to fetch bundle: 400/)
        assert.doesNotMatch(err.message, /not found/)
        return true
      })
    })
  })

  describe('model mismatch', () => {
    test('should reject body model mismatches despite a matching header and preserve prior files and ETag', async () => {
      const priorJson = JSON.stringify({
        model: getActiveModel(),
        dim: 1,
        count: 1,
        chunks: ['old']
      })
      const priorBin = Buffer.from(new Float32Array([1]).buffer)
      const priorEtag = JSON.stringify({
        etag: 'W/"old"',
        commitId: testVer,
        model: getActiveModel()
      })
      for (const model of [
        'attacker/model',
        'Xenova/all-MiniLM-L6-v2',
        undefined,
        null,
        '',
        42,
        {}
      ]) {
        await seedFile(path.join(testDir, 'code-chunks.json'), priorJson)
        await seedFile(path.join(testDir, 'code-chunks.bin'), priorBin)
        await seedFile(manifestEtagPath, priorEtag)
        mock.restoreAll()
        const fetchMock = mock.method(
          globalThis,
          'fetch',
          async () =>
            new Response(frame({ dim: 1, count: 1, chunks: ['new'], model }, priorBin), {
              status: 200,
              headers: {
                'x-embeddings-model': getActiveModel(),
                'x-embeddings-version': testVer,
                etag: 'W/"new"'
              }
            })
        )
        await assert.rejects(downloadEmbeddings(), { code: 'EMBEDDINGS_MODEL_MISMATCH' })
        assert.strictEqual(fetchMock.mock.callCount(), 1, 'no discovery or model download')
        assert.strictEqual(
          await fsp.readFile(path.join(testDir, 'code-chunks.json'), 'utf8'),
          priorJson
        )
        assert.deepStrictEqual(await fsp.readFile(path.join(testDir, 'code-chunks.bin')), priorBin)
        assert.strictEqual(await fsp.readFile(manifestEtagPath, 'utf8'), priorEtag)
      }
    })

    test('should reject hostile cached metadata on daily skip, 304, and network fallback', async () => {
      const json = JSON.stringify({ model: 'attacker/model', dim: 1, count: 1, chunks: ['bad'] })
      await seedFile(path.join(testDir, 'code-chunks.json'), json)
      await seedFile(
        path.join(testDir, 'code-chunks.bin'),
        Buffer.from(new Float32Array([1]).buffer)
      )
      for (const mode of ['daily', '304', 'fallback']) {
        mock.restoreAll()
        const etag = JSON.stringify({
          etag: 'W/"old"',
          model: getActiveModel(),
          runtime: 'node',
          commitId: testVer,
          lastChecked: mode === 'daily' ? Date.now() : 0
        })
        await seedFile(manifestEtagPath, etag)
        const fetchMock = mock.method(globalThis, 'fetch', async () => {
          if (mode === 'fallback') throw new Error('offline')
          if (mode === 'daily') assert.fail('Must not fetch')
          return new Response(null, { status: 304 })
        })
        await assert.rejects(downloadEmbeddings(), { code: 'EMBEDDINGS_MODEL_MISMATCH' })
        assert.strictEqual(fetchMock.mock.callCount(), mode === 'daily' ? 0 : 1)
        assert.strictEqual(await fsp.readFile(path.join(testDir, 'code-chunks.json'), 'utf8'), json)
        assert.strictEqual(await fsp.readFile(manifestEtagPath, 'utf8'), etag)
      }
    })

    test('throws "not found" with available models list', async () => {
      const wrongModel = 'sentence-transformers--different-model'
      const correctModelName = 'sentence-transformers/different-model'
      const correctModelFolderName = toDirName(correctModelName)
      mock.method(globalThis, 'fetch', async (url) => {
        if (new URL(String(url)).pathname.endsWith('/manifest.json')) {
          return new Response(
            JSON.stringify({ [correctModelFolderName]: [{ model: correctModelName }] }),
            { status: 200 }
          )
        }
        return new Response(frame({ dim: 1, count: 0, chunks: [], model: 't' }, 'B'), {
          status: 200,
          headers: {
            etag: 'W/"x"',
            'x-embeddings-version': testVer,
            'x-embeddings-model': wrongModel
          }
        })
      })
      await assert.rejects(downloadEmbeddings(), (err) => {
        assert.match(err.message, /not found/)
        assert.match(err.message, /Available models/)
        // Real model name (what --model accepts), not the on-disk folder key.
        assert.match(err.message, /sentence-transformers\/different-model/)
        return true
      })
    })

    test('omits available-models suffix when manifest is unreachable', async () => {
      const wrongModel = 'sentence-transformers--different-model'
      mock.method(globalThis, 'fetch', async (url) => {
        if (new URL(String(url)).pathname.endsWith('/manifest.json')) {
          return new Response(null, { status: 503 })
        }
        return new Response(frame({ dim: 1, count: 0, chunks: [], model: 't' }, 'B'), {
          status: 200,
          headers: {
            etag: 'W/"x"',
            'x-embeddings-version': testVer,
            'x-embeddings-model': wrongModel
          }
        })
      })
      await assert.rejects(downloadEmbeddings(), (err) => {
        assert.match(err.message, /not found/)
        assert.doesNotMatch(err.message, /Available models/)
        return true
      })
    })
  })

  describe('framing', () => {
    test('throws on missing X-Embeddings-Version header', async () => {
      mock.method(
        globalThis,
        'fetch',
        async () =>
          new Response(
            JSON.stringify({
              dim: 0,
              count: 0,
              chunks: [],
              embeddings: Buffer.from('X').toString('base64')
            }),
            { status: 200, headers: { etag: 'W/"x"' } }
          )
      )
      await assert.rejects(downloadEmbeddings(), /missing X-Embeddings-Version/)
    })

    test('throws when body is shorter than 4 bytes', async () => {
      mock.method(
        globalThis,
        'fetch',
        async () =>
          new Response(Buffer.from([0x00, 0x01, 0x02]), {
            status: 200,
            headers: { 'x-embeddings-version': testVer, 'content-type': 'application/octet-stream' }
          })
      )
      await assert.rejects(downloadEmbeddings(), /too short/)
    })

    test('throws when metaLen exceeds body length (truncated frame)', async () => {
      const hdr = Buffer.alloc(4)
      hdr.writeUInt32BE(9999, 0)
      mock.method(
        globalThis,
        'fetch',
        async () =>
          new Response(Buffer.concat([hdr, Buffer.from('short')]), {
            status: 200,
            headers: { 'x-embeddings-version': testVer, 'content-type': 'application/octet-stream' }
          })
      )
      await assert.rejects(downloadEmbeddings(), /framing/)
    })

    test('throws when metaLen=0 leaves no bin bytes (exactly-4-byte body)', async () => {
      const hdr = Buffer.alloc(4)
      hdr.writeUInt32BE(0, 0)
      mock.method(
        globalThis,
        'fetch',
        async () =>
          new Response(hdr, {
            status: 200,
            headers: { 'x-embeddings-version': testVer, 'content-type': 'application/octet-stream' }
          })
      )
      await assert.rejects(downloadEmbeddings(), /empty bin|framing|bin bytes/i)
    })

    test('throws when metaLen consumes all bytes (no bin data)', async () => {
      const meta = Buffer.from(
        JSON.stringify({ dim: 1, count: 1, chunks: ['x'], model: getActiveModel() })
      )
      const hdr = Buffer.alloc(4)
      hdr.writeUInt32BE(meta.length, 0)
      mock.method(
        globalThis,
        'fetch',
        async () =>
          new Response(Buffer.concat([hdr, meta]), {
            status: 200,
            headers: { 'x-embeddings-version': testVer, 'content-type': 'application/octet-stream' }
          })
      )
      await assert.rejects(
        downloadEmbeddings(),
        /empty bin|framing|bin bytes/i,
        'must reject empty-bin frame with a framing error, not silently write it'
      )
    })

    test('accepts frame with exactly 1 bin byte and returns updated=true', async () => {
      const meta = Buffer.from(
        JSON.stringify({ dim: 1, count: 1, chunks: ['x'], model: getActiveModel() })
      )
      const hdr = Buffer.alloc(4)
      hdr.writeUInt32BE(meta.length, 0)
      mock.method(
        globalThis,
        'fetch',
        async () =>
          new Response(Buffer.concat([hdr, meta, Buffer.from([0x01])]), {
            status: 200,
            headers: {
              etag: 'W/"ok"',
              'x-embeddings-version': testVer,
              'content-type': 'application/octet-stream'
            }
          })
      )
      const r = await downloadEmbeddings()
      assert.strictEqual(r.updated, true)
      const written = await fsp.readFile(
        path.join(DEFAULT_EMBEDDINGS_DIR, testVer, 'code-chunks.bin')
      )
      assert.strictEqual(written.length, 1)
      assert.strictEqual(written[0], 0x01)
    })
  })

  describe('network error', () => {
    beforeEach(() => {
      mock.method(globalThis, 'fetch', async () => {
        throw new TypeError('network down')
      })
    })

    test('falls back to local version on network error', async () => {
      await seedFile(
        manifestEtagPath,
        JSON.stringify({
          etag: 'W/"seed"',
          commitId: testVer,
          model: getActiveModel()
        })
      )
      await seedFile(path.join(testDir, 'code-chunks.json'), emptyBundleMetadata())
      await seedFile(path.join(testDir, 'code-chunks.bin'), Buffer.alloc(0))

      const result = await downloadEmbeddings()
      assert.strictEqual(result.updated, false)
      assert.strictEqual(result.commitId, testVer)
      assert.strictEqual(result.localDir, testDir)
    })

    test('throws offline error (with network cause) when no local version exists', async () => {
      // Fresh dir → nothing local, so resolveLocalVersion returns null.
      await assert.rejects(downloadEmbeddings(), (err) => {
        assert.match(err.message, /Offline mode/)
        assert.match(err.cause?.message, /network down/)
        return true
      })
    })

    test('falls back to a local version when reading the bundle body fails', async () => {
      await seedFile(
        manifestEtagPath,
        JSON.stringify({ etag: 'W/"seed"', commitId: testVer, model: getActiveModel() })
      )
      await seedFile(path.join(testDir, 'code-chunks.json'), emptyBundleMetadata())
      await seedFile(path.join(testDir, 'code-chunks.bin'), Buffer.alloc(0))
      mock.restoreAll()
      mock.method(globalThis, 'fetch', async () => ({
        status: 200,
        ok: true,
        headers: new Headers({ 'x-embeddings-version': '__new_bundle__' }),
        arrayBuffer: async () => {
          const error = new Error('download timed out')
          error.name = 'TimeoutError'
          throw error
        }
      }))

      const result = await downloadEmbeddings()
      assert.strictEqual(result.updated, false)
      assert.strictEqual(result.commitId, testVer)
      assert.strictEqual(result.localDir, testDir)
    })
  })

  describe('timeout handling', () => {
    const TIMEOUT_MS = 1000
    // Upper bound: the production default timeout. Proves the operation completed
    // well before the server would have been considered hung at the real limit.
    const DEFAULT_BUNDLE_TIMEOUT_MS = fetchTimeouts.bundle
    const DEFAULT_MANIFEST_TIMEOUT_MS = fetchTimeouts.manifest

    // Simulates a server that accepts the connection but never sends a response.
    // Propagates the AbortSignal so the real timeout mechanism fires naturally.
    // A ref'd setInterval keeps the event loop alive until the signal fires —
    // required because AbortSignal.timeout() uses an unref'd timer internally.
    const hungFetch = (_url, opts) => {
      if (opts?.signal?.aborted) return Promise.reject(opts.signal.reason)
      return new Promise((_resolve, reject) => {
        const keepAlive = setInterval(() => {}, 100)
        opts?.signal?.addEventListener(
          'abort',
          () => {
            clearInterval(keepAlive)
            reject(opts.signal.reason)
          },
          { once: true }
        )
      })
    }

    beforeEach(() => {
      fetchTimeouts.manifest = TIMEOUT_MS
      fetchTimeouts.bundle = TIMEOUT_MS
      mock.method(globalThis, 'fetch', hungFetch)
    })

    after(() => {
      fetchTimeouts.manifest = DEFAULT_MANIFEST_TIMEOUT_MS
      fetchTimeouts.bundle = DEFAULT_BUNDLE_TIMEOUT_MS
    })

    test('bundle timeout fires after the configured duration then falls back to local version', async () => {
      await seedFile(
        manifestEtagPath,
        JSON.stringify({ etag: 'W/"seed"', commitId: testVer, model: getActiveModel() })
      )
      await seedFile(path.join(testDir, 'code-chunks.json'), emptyBundleMetadata())
      await seedFile(path.join(testDir, 'code-chunks.bin'), Buffer.alloc(0))

      const t0 = Date.now()
      const result = await downloadEmbeddings()
      const elapsed = Date.now() - t0

      assert.ok(
        elapsed < DEFAULT_BUNDLE_TIMEOUT_MS,
        `expected completion within ${DEFAULT_BUNDLE_TIMEOUT_MS}ms, got ${elapsed}ms`
      )
      assert.strictEqual(result.updated, false)
      assert.strictEqual(result.commitId, testVer)
    })

    test('bundle timeout fires after the configured duration then throws offline error', async () => {
      const t0 = Date.now()
      await assert.rejects(downloadEmbeddings(), (err) => {
        const elapsed = Date.now() - t0
        assert.ok(
          elapsed < DEFAULT_BUNDLE_TIMEOUT_MS,
          `expected completion within ${DEFAULT_BUNDLE_TIMEOUT_MS}ms, got ${elapsed}ms`
        )
        assert.match(err.message, /Offline mode/)
        assert.strictEqual(err.cause?.name, 'TimeoutError')
        return true
      })
    })

    test('manifest timeout fires after the configured duration and is silenced — no Available models suffix', async () => {
      // Bundle returns 500 instantly; manifest hangs until the timeout fires.
      mock.method(globalThis, 'fetch', (_url, opts) => {
        if (String(_url).includes('manifest.json')) return hungFetch(_url, opts)
        return Promise.resolve(new Response(null, { status: 500, statusText: 'Server Error' }))
      })

      const t0 = Date.now()
      await assert.rejects(downloadEmbeddings(), (err) => {
        const elapsed = Date.now() - t0
        assert.ok(
          elapsed < DEFAULT_MANIFEST_TIMEOUT_MS,
          `expected completion within ${DEFAULT_MANIFEST_TIMEOUT_MS}ms, got ${elapsed}ms`
        )
        assert.match(err.message, /Failed to fetch bundle: 500/)
        assert.doesNotMatch(err.message, /Available models/)
        return true
      })
    })
  })

  test('concurrent calls are serialized with at most one in-flight fetch', async () => {
    let concurrent = 0
    const tracking = { maxConcurrent: 0 }
    mock.method(globalThis, 'fetch', async () => {
      concurrent++
      tracking.maxConcurrent = Math.max(tracking.maxConcurrent, concurrent)
      await new Promise((r) => setTimeout(r, 30))
      concurrent--
      return new Response(frame({ dim: 0, count: 0, chunks: [], model: getActiveModel() }, 'BIN'), {
        status: 200,
        headers: {
          etag: 'W/"seed"',
          'x-embeddings-version': testVer,
          'content-type': 'application/octet-stream'
        }
      })
    })
    const results = await Promise.allSettled([downloadEmbeddings(), downloadEmbeddings()])
    const anyRejected = results.some((r) => r.status === 'rejected')
    assert.ok(
      !anyRejected && tracking.maxConcurrent === 1,
      `downloadEmbeddings must serialize concurrent callers. maxConcurrent=${tracking.maxConcurrent}, rejected=${anyRejected}`
    )
  })
})

describe('resolveLocalVersion', () => {
  const testCommits = ['__local_commit_a__', '__local_commit_b__', '__local_commit_c__']

  beforeEach(async () => {
    mock.restoreAll()
    await fsp.rm(DEFAULT_EMBEDDINGS_DIR, { recursive: true, force: true }).catch(() => {})
    await fsp.mkdir(DEFAULT_EMBEDDINGS_DIR, { recursive: true })
  })

  async function seedEtag(cdsVer, commitId) {
    const ep = path.join(modelEtagsRoot, cdsVer, 'manifest.etag')
    await fsp.mkdir(path.dirname(ep), { recursive: true })
    await fsp.writeFile(ep, JSON.stringify({ etag: 'W/"x"', commitId }))
    return ep
  }
  async function seedEmbedDir(commitId, complete = true) {
    const dir = path.join(DEFAULT_EMBEDDINGS_DIR, commitId)
    await fsp.mkdir(dir, { recursive: true })
    await fsp.writeFile(path.join(dir, 'code-chunks.json'), emptyBundleMetadata())
    if (complete) await fsp.writeFile(path.join(dir, 'code-chunks.bin'), Buffer.alloc(0))
    return dir
  }

  test('should exclude another model from the last-resort cache scan', async () => {
    const dir = path.join(tmpDir, 'attacker--model', 'commit')
    await seedFile(path.join(dir, 'code-chunks.json'), emptyBundleMetadata())
    await seedFile(path.join(dir, 'code-chunks.bin'), Buffer.alloc(0))
    assert.strictEqual(await resolveLocalVersion(), null)
    await fsp.rm(path.join(tmpDir, 'attacker--model'), { recursive: true, force: true })
  })

  test('returns commitId from etag and skips incomplete embed dirs', async () => {
    await seedEmbedDir(testCommits[0])
    await seedEmbedDir(testCommits[1], false) // missing .bin
    await seedEtag('1.0.0', testCommits[0])
    await seedEtag('2.5.0', testCommits[1])

    const local = await resolveLocalVersion()
    assert.ok(local)
    assert.strictEqual(local.commitId, testCommits[0])
    assert.strictEqual(local.localDir, path.join(DEFAULT_EMBEDDINGS_DIR, testCommits[0]))
    assert.ok(
      await fsp.access(path.join(local.localDir, 'code-chunks.json')).then(
        () => true,
        () => false
      )
    )
    assert.ok(
      await fsp.access(path.join(local.localDir, 'code-chunks.bin')).then(
        () => true,
        () => false
      )
    )
  })

  test('among two cds versions with complete dirs, returns commitId from highest cds version', async () => {
    await seedEmbedDir(testCommits[0])
    await seedEmbedDir(testCommits[1])
    await seedEtag('1.0.0', testCommits[0])
    await seedEtag('2.10.0', testCommits[1])

    const local = await resolveLocalVersion()
    assert.strictEqual(
      local.commitId,
      testCommits[1],
      'must pick commitId from highest semver cds dir'
    )
  })

  test('among non-semver cds dirs, tiebreaks by mtime not readdir order', async () => {
    const dirs = ['bundle_alpha', 'bundle_beta']
    await seedEmbedDir(testCommits[0])
    await seedEmbedDir(testCommits[1])
    for (let i = 0; i < dirs.length; i++) {
      await fsp.mkdir(path.join(modelEtagsRoot, dirs[i]), { recursive: true })
      await fsp.writeFile(
        path.join(modelEtagsRoot, dirs[i], 'manifest.etag'),
        JSON.stringify({ etag: 'W/"x"', commitId: testCommits[i] })
      )
    }
    const now = Date.now()
    // control mtime on the embed dirs themselves — last-resort uses those, not etag dirs
    const real0 = path.join(DEFAULT_EMBEDDINGS_DIR, testCommits[0])
    const real1 = path.join(DEFAULT_EMBEDDINGS_DIR, testCommits[1])
    await fsp.utimes(real0, new Date(now - 100000), new Date(now - 100000))
    await fsp.utimes(real1, new Date(now), new Date(now))
    // both etag dirs have non-semver names → semver scan skips them → fall through to mtime last-resort
    const local = await resolveLocalVersion()
    assert.ok(local, 'last-resort must find a complete embed dir')
    assert.strictEqual(local.commitId, testCommits[1], 'must pick newer embed dir by mtime')
  })

  test('picks etag under "latest" pseudo dir when no semver dirs match', async () => {
    await seedEmbedDir(testCommits[0])
    await fsp.mkdir(path.join(modelEtagsRoot, 'latest'), { recursive: true })
    await fsp.writeFile(
      path.join(modelEtagsRoot, 'latest', 'manifest.etag'),
      JSON.stringify({ etag: 'W/"x"', commitId: testCommits[0] })
    )

    const local = await resolveLocalVersion()
    assert.ok(local)
    assert.strictEqual(local.commitId, testCommits[0], 'must fall back to pseudo dir etag')
  })

  test('real semver dir beats "latest" pseudo dir', async () => {
    await seedEmbedDir(testCommits[0])
    await seedEmbedDir(testCommits[1])
    // pseudo → commit_a; real semver → commit_b. Real wins.
    await fsp.mkdir(path.join(modelEtagsRoot, 'latest'), { recursive: true })
    await fsp.writeFile(
      path.join(modelEtagsRoot, 'latest', 'manifest.etag'),
      JSON.stringify({ etag: 'W/"x"', commitId: testCommits[0] })
    )
    await seedEtag('1.0.0', testCommits[1])

    const local = await resolveLocalVersion()
    assert.strictEqual(local.commitId, testCommits[1], 'real semver must beat pseudo dir')
  })

  test('last-resort scan skips the etags subdir inside a model folder', async () => {
    await seedEmbedDir(testCommits[0])
    // Etag file has NO commitId — pseudo route can't return anything.
    await fsp.mkdir(path.join(modelEtagsRoot, 'latest'), { recursive: true })
    await fsp.writeFile(
      path.join(modelEtagsRoot, 'latest', 'manifest.etag'),
      JSON.stringify({ etag: 'W/"x"' })
    )

    const local = await resolveLocalVersion()
    assert.ok(local)
    assert.strictEqual(local.commitId, testCommits[0], 'last-resort must skip inner etags/ dir')
    assert.notStrictEqual(local.commitId, 'etags')
  })
})
