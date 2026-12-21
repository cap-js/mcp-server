import { test, describe, beforeEach, afterEach, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const utils = await import('@cap-js/ai/lib/vector_embedding/model-utils.js?original')
const [descriptor] = JSON.parse(
  await fs.readFile(new URL('../lib/embedding-model-pins.json', import.meta.url), 'utf8')
)
const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const callerRoot = '/caller-project'
let root, subject
let sequence = 0
const connect = mock.fn(async (_name, options) => ({ options, disconnect: async () => {} }))
const verify = mock.fn(async () => {})
// This connection unit test delegates artifact verification to the external AI boundary.
// The integrity suite exercises that verifier with real, complete artifact fixtures.
const modelUtilsMock = mock.module('@cap-js/ai/lib/vector_embedding/model-utils.js', {
  namedExports: { ...utils, getModelRoots: () => [root], verifyModelDirectory: verify }
})
const cdsMock = mock.module('@sap/cds', {
  defaultExport: { root: callerRoot, connect: { to: connect } }
})
const { default: cds } = await import('@sap/cds')
after(() => {
  modelUtilsMock.restore()
  cdsMock.restore()
})

describe('verified SQLite embedding connections', () => {
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-model-connection-'))
    const directory = utils.getModelDirectory(root, descriptor.repository)
    await fs.mkdir(directory, { recursive: true })
    await fs.writeFile(
      path.join(directory, 'embedding.lock.json'),
      JSON.stringify({ ...descriptor, formatVersion: 2 })
    )
    subject = await import(`../lib/calculateEmbeddings.js?connection-test=${sequence++}`)
    subject.setActiveModel(descriptor.repository)
  })
  afterEach(async () => {
    connect.mock.resetCalls()
    verify.mock.resetCalls()
    await fs.rm(root, { recursive: true, force: true })
  })

  test('should pass verified configuration to SQLite without changing the caller root', async () => {
    const model = descriptor.repository
    const db = await subject.getQueryDb(model)
    assert.equal(subject.MODEL_CACHE_ROOT, packageRoot)
    assert.deepEqual(db.options.embedding, { model, directory: root, offline: true })
    assert.equal(connect.mock.callCount(), 1)
    assert.equal(connect.mock.calls[0].arguments[0], 'embed-db')
    assert.equal(cds.root, callerRoot)
    assert.equal(verify.mock.callCount(), 1)
    assert.equal(await subject.getQueryDb(model), db)
    assert.equal(connect.mock.callCount(), 1)
    assert.equal(
      verify.mock.callCount(),
      1,
      'reuse the loaded runtime, not a verified configuration'
    )
  })

  test('should reject an unexpected query model before verification or connection', async () => {
    await assert.rejects(subject.getQueryDb('attacker/model'), {
      code: 'EMBEDDINGS_MODEL_MISMATCH'
    })
    assert.equal(connect.mock.callCount(), 0)
    assert.equal(verify.mock.callCount(), 0)
  })
})
