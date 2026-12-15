import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const calls = []
let queryError
let disconnectError
let connectError
const callerRoot = '/caller-project'
mock.module('@sap/cds', {
  defaultExport: {
    root: callerRoot,
    connect: {
      to: async (name, options) => {
        calls.push({ name, options })
        if (connectError) throw connectError
        const db = {
          options,
          disconnected: false,
          run: async () => {
            assert.equal(db.disconnected, false)
            if (queryError) throw queryError
            return [{ emb: '[1, 0]' }]
          },
          disconnect: async () => {
            db.disconnected = true
            if (disconnectError) throw disconnectError
          }
        }
        calls.at(-1).db = db
        return db
      }
    }
  }
})
const {
  default: calculateEmbeddings,
  getQueryDb,
  closeQueryDb,
  prepareQueryModel,
  MODEL_CACHE_ROOT
} = await import('../lib/calculateEmbeddings.js')
const { default: cds } = await import('@sap/cds')

test('SQLite delegates cache selection to AI with a package-root lookup override', async () => {
  const model = 'BAAI/bge-small-en-v1.5'
  const db = await getQueryDb(model)
  assert.equal(MODEL_CACHE_ROOT, packageRoot)
  assert.deepEqual(db.options.embedding, { model, root: packageRoot, offline: false })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'embed-db')
  assert.equal(cds.root, callerRoot)
  assert.equal(await getQueryDb(model), db)
  assert.equal(calls.length, 1)
})

test('preparation probes the query encoder and releases the cached database', async () => {
  const db = await getQueryDb('BAAI/bge-small-en-v1.5')
  await prepareQueryModel('BAAI/bge-small-en-v1.5')
  assert.equal(db.disconnected, true)
  const next = await getQueryDb('BAAI/bge-small-en-v1.5')
  assert.notEqual(next, db)
  await closeQueryDb()
})

test('a query-model probe failure retains its cause and closes the database', async () => {
  queryError = new Error('Invalid ONNX model')
  try {
    await assert.rejects(prepareQueryModel('fixture/broken'), (error) => {
      assert.match(error.message, /fixture\/broken/)
      assert.match(error.message, /Invalid ONNX model/)
      assert.equal(error.cause, queryError)
      return true
    })
    assert.equal(calls.at(-1).db.disconnected, true)
  } finally {
    queryError = undefined
  }
})

test('a disconnect failure does not retain a disconnected query database', async () => {
  const db = await getQueryDb('fixture/cleanup')
  disconnectError = new Error('Disconnect failed')
  try {
    await assert.rejects(closeQueryDb(), disconnectError)
  } finally {
    disconnectError = undefined
  }
  assert.notEqual(await getQueryDb('fixture/cleanup'), db)
  await closeQueryDb()
})

test('offline controls pass the AI policy when creating a connection', async () => {
  const saved = process.env.CDS_MCP_OFFLINE
  try {
    process.env.CDS_MCP_OFFLINE = 'true'
    const offline = await getQueryDb('fixture/policy')
    assert.equal(offline.options.embedding.offline, true)
    assert.equal(offline.options.embedding.root, packageRoot)
    assert.equal(await getQueryDb('fixture/policy'), offline)
    await closeQueryDb()
    process.env.CDS_MCP_OFFLINE = 'false'
    process.argv.push('--offline')
    const flagged = await getQueryDb('fixture/policy')
    assert.equal(flagged.options.embedding.offline, true)
    assert.equal(await getQueryDb('fixture/policy'), flagged)
  } finally {
    if (process.argv.at(-1) === '--offline') process.argv.pop()
    if (saved === undefined) delete process.env.CDS_MCP_OFFLINE
    else process.env.CDS_MCP_OFFLINE = saved
    await closeQueryDb()
  }
})

test('offline connection errors retain the AI cause and bundle encoder', async () => {
  const saved = process.env.CDS_MCP_OFFLINE
  const cause = new Error('Invalid local model at /isolated/model.onnx')
  try {
    process.env.CDS_MCP_OFFLINE = 'true'
    connectError = cause
    await assert.rejects(calculateEmbeddings('query', 'fixture/bundle-encoder'), (error) => {
      assert.equal(error.cause, cause)
      assert.match(error.message, /in offline mode/)
      assert.match(error.message, /\/isolated\/model.onnx/)
      assert.match(error.message, /cds-mcp --download --model "fixture\/bundle-encoder"/)
      return true
    })
  } finally {
    connectError = undefined
    if (saved === undefined) delete process.env.CDS_MCP_OFFLINE
    else process.env.CDS_MCP_OFFLINE = saved
    await closeQueryDb()
  }
})

for (const offline of ['true', 'false']) {
  test(`query errors keep their identity with CDS_MCP_OFFLINE=${offline}`, async () => {
    const saved = process.env.CDS_MCP_OFFLINE
    queryError = new Error('Unrelated database error')
    try {
      process.env.CDS_MCP_OFFLINE = offline
      await assert.rejects(
        calculateEmbeddings('query', 'fixture/query-error'),
        (error) => error === queryError
      )
    } finally {
      queryError = undefined
      if (saved === undefined) delete process.env.CDS_MCP_OFFLINE
      else process.env.CDS_MCP_OFFLINE = saved
      await closeQueryDb()
    }
  })
}
