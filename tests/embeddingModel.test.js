import { test, describe, beforeEach, afterEach, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import * as nativeFs from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'

const utils = await import('@cap-js/ai/lib/vector_embedding/model-utils.js?original')
const pinsUrl = new URL('../lib/embedding-model-pins.json', import.meta.url)
const published = JSON.parse(await fs.readFile(pinsUrl, 'utf8'))
// Small artifact bytes exercise the real integrity verifier, not inference.
const artifacts = {
  'model.onnx': 'valid model bytes',
  'tokenizer.json': '{}',
  'tokenizer_config.json': '{}',
  'config.json': '{}'
}
const fixtures = published.map((descriptor) => ({
  ...descriptor,
  files: descriptor.files.map((file) => ({
    ...file,
    size: Buffer.byteLength(artifacts[file.name]),
    sha256: createHash('sha256').update(artifacts[file.name]).digest('hex')
  }))
}))
const approved = fixtures[0]
let pins = fixtures
let root, fetchMock, originalOffline, originalArguments
let sequence = 0
const adapter = () => import(`../lib/embeddingModel.js?test=${sequence++}`)
const verify = mock.fn(utils.verifyModelDirectory)
// Replace package-file input and cache location at external filesystem/AI boundaries.
const filesystemMock = mock.module('node:fs', {
  namedExports: {
    ...nativeFs,
    readFileSync: (file, ...options) =>
      String(file) === String(pinsUrl)
        ? JSON.stringify(pins)
        : nativeFs.readFileSync(file, ...options)
  }
})
const modelUtilsMock = mock.module('@cap-js/ai/lib/vector_embedding/model-utils.js', {
  namedExports: { ...utils, getModelRoots: () => [root], verifyModelDirectory: verify }
})
after(() => {
  filesystemMock.restore()
  modelUtilsMock.restore()
})

async function writeLock(model) {
  const directory = utils.getModelDirectory(root, model.repository)
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(
    path.join(directory, 'embedding.lock.json'),
    JSON.stringify({ ...model, formatVersion: 2 })
  )
}

async function seedModel(model) {
  await writeLock(model)
  const directory = utils.getModelDirectory(root, model.repository)
  for (const file of model.files)
    await fs.writeFile(path.join(directory, file.name), artifacts[file.name])
  return directory
}

function forbidFetch() {
  fetchMock = mock.method(globalThis, 'fetch', () => assert.fail('Must not fetch model files'))
  return fetchMock
}

describe('packaged embedding model integrity', () => {
  beforeEach(async () => {
    originalOffline = process.env.CDS_MCP_OFFLINE
    originalArguments = [...process.argv]
    delete process.env.CDS_MCP_OFFLINE
    pins = fixtures
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-model-integrity-'))
    verify.mock.resetCalls()
  })
  afterEach(async () => {
    fetchMock?.mock.restore()
    fetchMock = undefined
    pins = fixtures
    verify.mock.resetCalls()
    if (originalOffline === undefined) delete process.env.CDS_MCP_OFFLINE
    else process.env.CDS_MCP_OFFLINE = originalOffline
    process.argv.splice(0, process.argv.length, ...originalArguments)
    await fs.rm(root, { recursive: true, force: true })
  })

  test('should reject an unsupported model before network access', async () => {
    const fetch = forbidFetch()
    const { getVerifiedEmbeddingConfig } = await adapter()
    await assert.rejects(getVerifiedEmbeddingConfig('attacker/model'), {
      code: 'EMBEDDING_MODEL_UNAPPROVED'
    })
    assert.equal(fetch.mock.callCount(), 0)
    assert.equal(verify.mock.callCount(), 0)
  })

  test('should approve exactly the five published models with complete packaged pins', async () => {
    pins = published
    const { assertApprovedModel } = await adapter()
    const repositories = [
      'BAAI/bge-small-en-v1.5',
      'Xenova/all-MiniLM-L6-v2',
      'sentence-transformers/all-MiniLM-L6-v2',
      'nomic-ai/nomic-embed-text-v1.5',
      'jinaai/jina-embeddings-v2-base-code'
    ]
    assert.equal(published.length, repositories.length)
    assert.deepEqual(
      published.map(({ repository }) => repository),
      repositories
    )
    for (const descriptor of published) {
      assert.deepEqual(assertApprovedModel(descriptor.repository), descriptor)
      assert.match(utils.modelDescriptorDigest(descriptor), /^[a-f0-9]{64}$/)
    }
  })

  test('should coalesce same-model verification without sharing results between models', async () => {
    for (const descriptor of fixtures) await seedModel(descriptor)
    const { getVerifiedEmbeddingConfig } = await adapter()
    const results = await Promise.all(
      fixtures.flatMap(({ repository }) => [
        getVerifiedEmbeddingConfig(repository),
        getVerifiedEmbeddingConfig(repository)
      ])
    )
    assert.equal(results.length, fixtures.length * 2)
    assert.equal(verify.mock.callCount(), fixtures.length)
    for (let i = 0; i < fixtures.length; i++) {
      const expected = { model: fixtures[i].repository, directory: root, offline: true }
      assert.deepEqual(results[2 * i], expected)
      assert.deepEqual(results[2 * i + 1], expected)
      assert.notEqual(results[2 * i], results[2 * i + 1])
    }
  })

  test('should keep model verification success and retry independent of another model failure', async () => {
    const other = fixtures[1]
    await seedModel(approved)
    await seedModel(other)
    await writeLock({ ...other, revision: 'a'.repeat(40) })
    const fetch = forbidFetch()
    const { getVerifiedEmbeddingConfig } = await adapter()
    const results = await Promise.allSettled([
      getVerifiedEmbeddingConfig(approved.repository),
      getVerifiedEmbeddingConfig(other.repository)
    ])
    assert.equal(results.length, 2)
    assert.equal(results[0].status, 'fulfilled')
    assert.equal(results[0].value.model, approved.repository)
    assert.equal(results[1].status, 'rejected')
    assert.ok(results[1].reason instanceof Error)
    assert.match(results[1].reason.message, /does not match packaged pins/)
    await writeLock(other)
    const recovered = await Promise.all([
      getVerifiedEmbeddingConfig(approved.repository),
      getVerifiedEmbeddingConfig(other.repository)
    ])
    assert.equal(recovered.length, 2)
    assert.deepEqual(
      recovered.map(({ model }) => model),
      [approved.repository, other.repository]
    )
    assert.equal(verify.mock.callCount(), 3)
    assert.equal(fetch.mock.callCount(), 0)
  })

  for (const [field, change] of [
    ['revision', (model) => ({ ...model, revision: 'a'.repeat(40) })],
    ['pooling', (model) => ({ ...model, output: { ...model.output, pooling: 'mean' } })],
    ['query prompt', (model) => ({ ...model, prompts: { query: 'injected:' } })],
    [
      'model checksum',
      (model) => ({
        ...model,
        files: model.files.map((file, i) => (i === 0 ? { ...file, sha256: 'a'.repeat(64) } : file))
      })
    ]
  ]) {
    test(`should reject a cache lock with a changed ${field} before artifact verification`, async () => {
      await seedModel(approved)
      await writeLock(change(approved))
      const fetch = forbidFetch()
      const { getVerifiedEmbeddingConfig } = await adapter()
      await assert.rejects(
        getVerifiedEmbeddingConfig(approved.repository),
        /does not match packaged pins/
      )
      assert.equal(verify.mock.callCount(), 0)
      assert.equal(fetch.mock.callCount(), 0)
    })
  }

  test('should reject one equal-sized altered cached artifact without repairing it', async () => {
    const directory = await seedModel(approved)
    await utils.verifyModelDirectory(directory, approved)
    const file = path.join(directory, 'model.onnx')
    const corrupted = artifacts['model.onnx'].replace('valid', 'wrong')
    await fs.writeFile(file, corrupted)
    const fetch = forbidFetch()
    const { getVerifiedEmbeddingConfig } = await adapter()
    await assert.rejects(
      getVerifiedEmbeddingConfig(approved.repository),
      /Missing or invalid files: model\.onnx$/
    )
    assert.equal(await fs.readFile(file, 'utf8'), corrupted)
    assert.equal(verify.mock.callCount(), 1)
    assert.equal(fetch.mock.callCount(), 0)
  })

  test('should share verification and return separate fixed offline configuration objects', async () => {
    const directory = await seedModel(approved)
    const fetch = forbidFetch()
    const { getVerifiedEmbeddingConfig } = await adapter()
    const results = await Promise.all([
      getVerifiedEmbeddingConfig(approved.repository),
      getVerifiedEmbeddingConfig(approved.repository)
    ])
    assert.equal(results.length, 2)
    assert.deepEqual(results[0], { model: approved.repository, directory: root, offline: true })
    assert.deepEqual(results[1], results[0])
    assert.notEqual(results[0], results[1])
    assert.equal(verify.mock.callCount(), 1)
    assert.deepEqual(verify.mock.calls[0].arguments, [directory, approved])
    assert.equal(fetch.mock.callCount(), 0)
  })

  test('should recheck pins after a successful request and retry after lock rejection', async () => {
    await seedModel(approved)
    const fetch = forbidFetch()
    const { getVerifiedEmbeddingConfig } = await adapter()
    await getVerifiedEmbeddingConfig(approved.repository)
    assert.equal(verify.mock.callCount(), 1)
    await writeLock({ ...approved, revision: 'a'.repeat(40) })
    await assert.rejects(
      getVerifiedEmbeddingConfig(approved.repository),
      /does not match packaged pins/
    )
    assert.equal(verify.mock.callCount(), 1)
    await writeLock(approved)
    await getVerifiedEmbeddingConfig(approved.repository)
    await getVerifiedEmbeddingConfig(approved.repository)
    assert.equal(verify.mock.callCount(), 3)
    assert.equal(fetch.mock.callCount(), 0)
  })

  test('should recheck cached artifact hashes on a later configuration request', async () => {
    const directory = await seedModel(approved)
    const fetch = forbidFetch()
    const { getVerifiedEmbeddingConfig } = await adapter()
    await getVerifiedEmbeddingConfig(approved.repository)
    await fs.writeFile(
      path.join(directory, 'model.onnx'),
      artifacts['model.onnx'].replace('valid', 'wrong')
    )
    await assert.rejects(
      getVerifiedEmbeddingConfig(approved.repository),
      /Missing or invalid files: model\.onnx$/
    )
    assert.equal(verify.mock.callCount(), 2)
    assert.equal(fetch.mock.callCount(), 0)
  })

  for (const setting of ['CDS_MCP_OFFLINE', '--offline']) {
    test(`should reject an absent model cache without fetching when ${setting} is set`, async () => {
      if (setting === 'CDS_MCP_OFFLINE') process.env.CDS_MCP_OFFLINE = 'true'
      else process.argv.push('--offline')
      const fetch = forbidFetch()
      const { getVerifiedEmbeddingConfig } = await adapter()
      await assert.rejects(
        getVerifiedEmbeddingConfig(approved.repository),
        /Offline mode.*not installed/
      )
      assert.equal(fetch.mock.callCount(), 0)
    })
  }

  test('should provision an absent cache using only pinned artifact URLs', async () => {
    fetchMock = mock.method(globalThis, 'fetch', async (url) => {
      const file = approved.files.find((file) => url.endsWith(`/${file.path}`))
      return new Response(artifacts[file.name])
    })
    const { getVerifiedEmbeddingConfig } = await adapter()
    const configuration = await getVerifiedEmbeddingConfig(approved.repository)
    assert.deepEqual(configuration, { model: approved.repository, directory: root, offline: true })
    const urls = fetchMock.mock.calls.map(({ arguments: [url] }) => url)
    assert.equal(urls.length, approved.files.length)
    assert.deepEqual(
      urls,
      approved.files.map(
        (file) =>
          `https://huggingface.co/${approved.repository}/resolve/${approved.revision}/${file.path}`
      )
    )
    await utils.verifyModelDirectory(utils.getModelDirectory(root, approved.repository), approved)
  })

  test('should reject one equal-sized downloaded artifact with a wrong checksum before publication', async () => {
    fetchMock = mock.method(globalThis, 'fetch', async (url) => {
      const file = approved.files.find((file) => url.endsWith(`/${file.path}`))
      const bytes =
        file.name === 'model.onnx'
          ? artifacts[file.name].replace('valid', 'wrong')
          : artifacts[file.name]
      return new Response(bytes)
    })
    const { getVerifiedEmbeddingConfig } = await adapter()
    await assert.rejects(getVerifiedEmbeddingConfig(approved.repository), /Invalid SHA-256/)
    assert.equal(fetchMock.mock.callCount(), 1)
    assert.equal(
      fetchMock.mock.calls[0].arguments[0],
      `https://huggingface.co/${approved.repository}/resolve/${approved.revision}/${approved.files[0].path}`
    )
    await assert.rejects(fs.access(utils.getModelDirectory(root, approved.repository)), {
      code: 'ENOENT'
    })
  })
})
