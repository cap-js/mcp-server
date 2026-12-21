import { test, beforeEach, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const utils = await import('@cap-js/ai/lib/vector_embedding/model-utils.js?original')
const descriptors = JSON.parse(
  await fs.readFile(new URL('../lib/embedding-model-pins.json', import.meta.url), 'utf8')
)
const approved = descriptors[0]
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-model-integrity-'))
const modelDir = utils.getModelDirectory(root, approved.repository)
let verifiedFixture = false
const verify = mock.fn((directory, model) =>
  verifiedFixture ? Promise.resolve(directory) : utils.verifyModelDirectory(directory, model)
)
const moduleMock = mock.module('@cap-js/ai/lib/vector_embedding/model-utils.js', {
  namedExports: { ...utils, getModelRoots: () => [root], verifyModelDirectory: verify }
})
let sequence = 0
let fetchMock
const originalOffline = process.env.CDS_MCP_OFFLINE
const adapter = () => import(`../lib/embeddingModel.js?test=${sequence++}`)
beforeEach(async () => {
  fetchMock?.mock.restore()
  verifiedFixture = false
  verify.mock.resetCalls()
  delete process.env.CDS_MCP_OFFLINE
  for (const descriptor of descriptors) {
    await fs.rm(utils.getModelDirectory(root, descriptor.repository), {
      recursive: true,
      force: true
    })
  }
})
after(async () => {
  fetchMock?.mock.restore()
  moduleMock.restore()
  if (originalOffline === undefined) delete process.env.CDS_MCP_OFFLINE
  else process.env.CDS_MCP_OFFLINE = originalOffline
  await fs.rm(root, { recursive: true, force: true })
})
async function writeLock(model) {
  const modelDir = utils.getModelDirectory(root, model.repository)
  await fs.mkdir(modelDir, { recursive: true })
  await fs.writeFile(
    path.join(modelDir, 'embedding.lock.json'),
    JSON.stringify({ ...model, formatVersion: 2 })
  )
}

test('rejects unsupported models before any network access', async () => {
  const fetch = (fetchMock = mock.method(globalThis, 'fetch', () => assert.fail('Must not fetch')))
  const { getVerifiedEmbeddingConfig } = await adapter()
  await assert.rejects(getVerifiedEmbeddingConfig('attacker/model'), {
    code: 'EMBEDDING_MODEL_UNAPPROVED'
  })
  assert.equal(fetch.mock.callCount(), 0)
})

test('approves exactly the five published models with complete packaged descriptors', async () => {
  const { assertApprovedModel } = await adapter()
  const repositories = [
    'BAAI/bge-small-en-v1.5',
    'Xenova/all-MiniLM-L6-v2',
    'sentence-transformers/all-MiniLM-L6-v2',
    'nomic-ai/nomic-embed-text-v1.5',
    'jinaai/jina-embeddings-v2-base-code'
  ]
  assert.deepEqual(
    descriptors.map(({ repository }) => repository),
    repositories
  )
  for (const descriptor of descriptors) {
    assert.deepEqual(assertApprovedModel(descriptor.repository), descriptor)
    assert.match(utils.modelDescriptorDigest(descriptor), /^[a-f0-9]{64}$/)
  }
})

test('coalesces same-model verification without sharing results between models', async () => {
  verifiedFixture = true
  for (const descriptor of descriptors) await writeLock(descriptor)
  const { getVerifiedEmbeddingConfig } = await adapter()
  const results = await Promise.all(
    descriptors.flatMap(({ repository }) => [
      getVerifiedEmbeddingConfig(repository),
      getVerifiedEmbeddingConfig(repository)
    ])
  )
  assert.equal(verify.mock.callCount(), descriptors.length)
  for (let i = 0; i < descriptors.length; i++) {
    const expected = { model: descriptors[i].repository, directory: root, offline: true }
    assert.deepEqual(results[2 * i], expected)
    assert.deepEqual(results[2 * i + 1], expected)
    assert.notEqual(results[2 * i], results[2 * i + 1])
  }
})

test('one model failure does not affect another model success or subsequent verification', async () => {
  verifiedFixture = true
  const other = descriptors[1]
  await writeLock(approved)
  await writeLock({ ...other, revision: 'a'.repeat(40) })
  const fetch = (fetchMock = mock.method(globalThis, 'fetch', () => assert.fail('Must not fetch')))
  const { getVerifiedEmbeddingConfig } = await adapter()
  const [valid, invalid] = await Promise.allSettled([
    getVerifiedEmbeddingConfig(approved.repository),
    getVerifiedEmbeddingConfig(other.repository)
  ])
  assert.equal(valid.status, 'fulfilled')
  assert.equal(valid.value.model, approved.repository)
  assert.equal(invalid.status, 'rejected')
  assert.match(invalid.reason.message, /does not match packaged pins/)
  await writeLock(other)
  const recovered = await Promise.all([
    getVerifiedEmbeddingConfig(approved.repository),
    getVerifiedEmbeddingConfig(other.repository)
  ])
  assert.deepEqual(
    recovered.map(({ model }) => model),
    [approved.repository, other.repository]
  )
  assert.equal(verify.mock.callCount(), 3)
  assert.equal(fetch.mock.callCount(), 0)
})

test('rejects self-consistent locks with a different revision, settings, or hashes', async () => {
  const fetch = (fetchMock = mock.method(globalThis, 'fetch', () => assert.fail('Must not fetch')))
  const { getVerifiedEmbeddingConfig } = await adapter()
  for (const model of [
    { ...approved, revision: 'a'.repeat(40) },
    { ...approved, output: { ...approved.output, pooling: 'mean' } },
    { ...approved, prompts: { query: 'injected:' } },
    { ...approved, files: approved.files.map((file) => ({ ...file, sha256: 'a'.repeat(64) })) }
  ]) {
    await writeLock(model)
    await assert.rejects(
      getVerifiedEmbeddingConfig(approved.repository),
      /does not match packaged pins/
    )
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('rejects wrong cached artifact bytes without repair or model loading', async () => {
  await writeLock(approved)
  await fs.writeFile(path.join(modelDir, 'model.onnx'), 'corrupt')
  await fs.writeFile(path.join(modelDir, 'tokenizer_config.json'), 'x'.repeat(366))
  const fetch = (fetchMock = mock.method(globalThis, 'fetch', () => assert.fail('Must not repair')))
  const { getVerifiedEmbeddingConfig } = await adapter()
  await assert.rejects(
    getVerifiedEmbeddingConfig(approved.repository),
    /failed integrity checks.*tokenizer_config.json/
  )
  assert.equal(await fs.readFile(path.join(modelDir, 'model.onnx'), 'utf8'), 'corrupt')
  assert.equal(fetch.mock.callCount(), 0)
})

test('shares verification and returns a fixed offline runtime configuration for a valid cache', async () => {
  await writeLock(approved)
  verifiedFixture = true
  const fetch = (fetchMock = mock.method(globalThis, 'fetch', () => assert.fail('Must not fetch')))
  const { getVerifiedEmbeddingConfig } = await adapter()
  const [first, second] = await Promise.all([
    getVerifiedEmbeddingConfig(approved.repository),
    getVerifiedEmbeddingConfig(approved.repository)
  ])
  assert.deepEqual(first, { model: approved.repository, directory: root, offline: true })
  assert.deepEqual(second, first)
  assert.notEqual(first, second)
  assert.equal(verify.mock.callCount(), 1)
  assert.deepEqual(verify.mock.calls[0].arguments, [modelDir, approved])
  assert.equal(fetch.mock.callCount(), 0)
})

test('rechecks the packaged pins after successful verification and retries after rejection', async () => {
  await writeLock(approved)
  verifiedFixture = true
  const fetch = (fetchMock = mock.method(globalThis, 'fetch', () => assert.fail('Must not fetch')))
  const { getVerifiedEmbeddingConfig } = await adapter()
  await getVerifiedEmbeddingConfig(approved.repository)
  assert.equal(verify.mock.callCount(), 1)

  await writeLock({ ...approved, revision: 'a'.repeat(40) })
  await assert.rejects(
    getVerifiedEmbeddingConfig(approved.repository),
    /does not match packaged pins/
  )
  assert.equal(verify.mock.callCount(), 1, 'reject the changed descriptor before artifact loading')

  await writeLock(approved)
  await getVerifiedEmbeddingConfig(approved.repository)
  assert.equal(verify.mock.callCount(), 2)
  await getVerifiedEmbeddingConfig(approved.repository)
  assert.equal(verify.mock.callCount(), 3, 'each fresh request must verify the cached artifacts')
  assert.equal(fetch.mock.callCount(), 0)
})

test('missing offline cache fails without network requests', async () => {
  process.env.CDS_MCP_OFFLINE = 'true'
  const fetch = (fetchMock = mock.method(globalThis, 'fetch', () => assert.fail('Must not fetch')))
  const { getVerifiedEmbeddingConfig } = await adapter()
  await assert.rejects(
    getVerifiedEmbeddingConfig(approved.repository),
    /Offline mode.*not installed/
  )
  assert.equal(fetch.mock.callCount(), 0)
})

test('absent cache requests only pinned resolve URLs and rejects bad downloads', async () => {
  const fetch = (fetchMock = mock.method(
    globalThis,
    'fetch',
    async () => new Response('bad bytes')
  ))
  const { getVerifiedEmbeddingConfig } = await adapter()
  await assert.rejects(getVerifiedEmbeddingConfig(approved.repository), /Invalid size/)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(
    fetch.mock.calls[0].arguments[0],
    `https://huggingface.co/${approved.repository}/resolve/${approved.revision}/${approved.files[0].path}`
  )
  await assert.rejects(fs.access(modelDir), { code: 'ENOENT' })
})

test('missing cache with --offline fails without network requests', async (t) => {
  process.argv.push('--offline')
  t.after(() => process.argv.pop())
  const fetch = (fetchMock = mock.method(globalThis, 'fetch', () => assert.fail('Must not fetch')))
  const { getVerifiedEmbeddingConfig } = await adapter()
  await assert.rejects(
    getVerifiedEmbeddingConfig(approved.repository),
    /Offline mode.*not installed/
  )
  assert.equal(fetch.mock.callCount(), 0)
})

test('provisioner rejects equal-sized downloaded bytes with the wrong SHA-256', async () => {
  const file = { size: 3, sha256: 'a'.repeat(64) }
  const output = path.join(root, 'bad-download')
  await assert.rejects(
    utils.downloadFile('https://example.test/pinned', output, file, {
      fetchImpl: async () => new Response('bad')
    }),
    /Invalid SHA-256/
  )
  await assert.rejects(fs.access(output), { code: 'ENOENT' })
})
