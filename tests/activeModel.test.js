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

const originalOffline = process.env.CDS_MCP_OFFLINE
process.env.CDS_MCP_OFFLINE = 'true'

const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'activeModel-'))

const { downloadEmbeddings } = await import('../lib/searchMarkdownDocs.js')
const {
  setActiveModel,
  getActiveModel,
  toDirName,
  getActiveEmbeddingsDir,
  setEmbeddingsDir,
  DEFAULT_DIR: originalDir
} = await import('../lib/calculateEmbeddings.js')
const cds = (await import('@sap/cds')).default

setEmbeddingsDir(tmpDir)

const DEFAULT_MODEL = getActiveModel()

const getManifestEtagPath = () =>
  path.join(getActiveEmbeddingsDir(), 'etags', cds.version, 'manifest.etag')

// Etag path for the module-default model (captured after setEmbeddingsDir).
const otherEtagPath = path.join(tmpDir, toDirName('foo/bar'), 'etags', cds.version, 'manifest.etag')

after(async () => {
  mock.restoreAll()
  setActiveModel(DEFAULT_MODEL)
  setEmbeddingsDir(originalDir)
  if (originalOffline === undefined) delete process.env.CDS_MCP_OFFLINE
  else process.env.CDS_MCP_OFFLINE = originalOffline
  await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
})

describe('active model wiring into download', () => {
  const testVer = '__test_model_bundle__'

  // Fresh tmp dir per test → clean slate, no real etag/bundle in play.
  beforeEach(async () => {
    process.env.CDS_MCP_OFFLINE = 'true'
    setActiveModel(DEFAULT_MODEL)
    setEmbeddingsDir(tmpDir)
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    await fsp.mkdir(tmpDir, { recursive: true })
  })
  afterEach(() => {
    mock.restoreAll()
    setActiveModel(DEFAULT_MODEL)
    setEmbeddingsDir(originalDir)
    if (originalOffline === undefined) delete process.env.CDS_MCP_OFFLINE
    else process.env.CDS_MCP_OFFLINE = originalOffline
  })

  // Mock: 200 framed bundle whose model matches the active model.
  describe('bundle 200, server model matches', () => {
    let fetchMock
    beforeEach(() => {
      fetchMock = mock.method(globalThis, 'fetch', async () => {
        return new Response(frame({ dim: 1, count: 1, chunks: [] }, 'BIN'), {
          status: 200,
          headers: {
            etag: 'W/"seed"',
            'x-embeddings-version': testVer,
            'content-type': 'application/octet-stream'
          }
        })
      })
    })

    test('should include the active model in the bundle request', async () => {
      await downloadEmbeddings()
      const url = new URL(String(fetchMock.mock.calls[0].arguments[0]))
      assert.strictEqual(url.searchParams.get('model'), toDirName(DEFAULT_MODEL))
    })

    test('no throw when server model matches requested', async () => {
      await downloadEmbeddings() // must not throw
    })

    test('should exclude another model ETag from the active model request', async () => {
      // Another model's etag must not enter the active model's request.
      await seedFile(
        otherEtagPath,
        JSON.stringify({
          etag: 'W/"seed"',
          commitId: testVer,
          model: 'foo/bar'
        })
      )

      await downloadEmbeddings()
      assert.strictEqual(
        (fetchMock.mock.calls[0].arguments[1] ?? {}).headers?.['If-None-Match'],
        undefined,
        'active model uses its own etag scope'
      )
    })

    test('should record the active model when the response omits the model header', async () => {
      await downloadEmbeddings()
      const saved = JSON.parse(await fsp.readFile(getManifestEtagPath(), 'utf-8'))
      assert.strictEqual(saved.model, DEFAULT_MODEL, 'must persist active model as fallback')
    })
  })

  // Mock: bundle reports a different model (wrongModel) + manifest endpoint.
  describe('model mismatch (bundle wrongModel + manifest)', () => {
    test('should reject a different server model and list available models', async () => {
      mock.method(globalThis, 'fetch', async (url) => {
        if (new URL(String(url)).pathname.endsWith('/manifest.json')) {
          return new Response(
            JSON.stringify({
              [toDirName('sentence-transformers/all-MiniLM-L6-v2')]: [
                { model: 'sentence-transformers/all-MiniLM-L6-v2' }
              ],
              [toDirName('Xenova/all-MiniLM-L6-v2')]: [{ model: 'Xenova/all-MiniLM-L6-v2' }]
            }),
            { status: 200 }
          )
        }
        return new Response(frame({ dim: 1, count: 0, chunks: [], model: 't' }, 'B'), {
          status: 200,
          headers: {
            etag: 'W/"x"',
            'x-embeddings-version': testVer,
            'x-embeddings-model': 'foo/bar'
          }
        })
      })

      await assert.rejects(
        downloadEmbeddings(),
        (err) =>
          /Requested model .* not found/.test(err.message) &&
          /sentence-transformers\/all-MiniLM-L6-v2/.test(err.message) &&
          /Xenova\/all-MiniLM-L6-v2/.test(err.message)
      )
    })

    test('should reject a different server model when the manifest is unavailable', async () => {
      mock.method(globalThis, 'fetch', async (url) => {
        if (new URL(String(url)).pathname.endsWith('/manifest.json')) {
          return new Response(null, { status: 500 })
        }
        return new Response(frame({ dim: 1, count: 0, chunks: [], model: 't' }, 'B'), {
          status: 200,
          headers: {
            etag: 'W/"x"',
            'x-embeddings-version': testVer,
            'x-embeddings-model': 'foo/bar'
          }
        })
      })

      await assert.rejects(
        downloadEmbeddings(),
        (err) =>
          /Requested model .* not found/.test(err.message) && !/Available models/.test(err.message)
      )
    })

    test('should request the available model manifest once after a model mismatch', async () => {
      const fetchMock = mock.method(globalThis, 'fetch', async (url) => {
        const u = String(url)
        if (new URL(u).pathname.endsWith('/manifest.json')) {
          return new Response(JSON.stringify({ [toDirName('a/b')]: [{ model: 'a/b' }] }), {
            status: 200
          })
        }
        return new Response(frame({ dim: 1, count: 0, chunks: [], model: 't' }, 'B'), {
          status: 200,
          headers: {
            etag: 'W/"x"',
            'x-embeddings-version': testVer,
            'x-embeddings-model': 'foo/bar'
          }
        })
      })

      await assert.rejects(downloadEmbeddings())
      const manifestHits = fetchMock.mock.calls.filter((c) =>
        String(c.arguments[0]).endsWith('/manifest.json')
      )
      assert.strictEqual(manifestHits.length, 1, 'must call manifest endpoint once')
      assert.ok(
        String(manifestHits[0].arguments[0]).startsWith('https://'),
        'manifest URL must be absolute'
      )
    })
  })

  // Mock: 304 Not Modified.
  describe('bundle 304 not modified', () => {
    test('should use the active model cache for a not-modified response', async () => {
      const activeEtagPath = getManifestEtagPath()
      await seedFile(
        activeEtagPath,
        JSON.stringify({
          etag: 'W/"seed"',
          commitId: testVer,
          model: DEFAULT_MODEL
        })
      )

      const dir = path.join(getActiveEmbeddingsDir(), testVer)
      await seedFile(
        path.join(dir, 'code-chunks.json'),
        JSON.stringify({ model: DEFAULT_MODEL, dim: 1, count: 0, chunks: [] })
      )
      await seedFile(path.join(dir, 'code-chunks.bin'), Buffer.alloc(0))

      const fetchMock = mock.method(globalThis, 'fetch', async () => {
        return new Response(null, { status: 304 })
      })

      const r = await downloadEmbeddings()
      assert.strictEqual(
        (fetchMock.mock.calls[0].arguments[1] ?? {}).headers?.['If-None-Match'],
        'W/"seed"'
      )
      assert.strictEqual(r.updated, false)
      assert.strictEqual(r.commitId, testVer)
    })
  })
  test('should reject an unapproved active model before any network request', async () => {
    setActiveModel('foo/bar')
    const fetchMock = mock.method(globalThis, 'fetch', () => assert.fail('Must not fetch'))
    await assert.rejects(downloadEmbeddings(), { code: 'EMBEDDING_MODEL_UNAPPROVED' })
    assert.strictEqual(fetchMock.mock.callCount(), 0)
  })
})
