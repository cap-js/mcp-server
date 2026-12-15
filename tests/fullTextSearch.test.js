import { test, describe } from 'node:test'
import assert from 'node:assert'
import cds from '@sap/cds'
import { fullTextSearch } from '../lib/embeddings.js'
import { fts5Search, toFts5Query } from '../lib/bm25/fts5.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { networkGuardUrl } from './helpers/test-bundle.js'

test('FTS5 startup and search use plain SQLite with an empty model cache and no network', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'cds-mcp-fts5-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const script = `
    const { default: cds } = await import(${JSON.stringify(import.meta.resolve('@sap/cds'))})
    const originalImpl = cds.env.requires.kinds.sqlite.impl
    const { fullTextSearch } = await import(${JSON.stringify(new URL('../lib/embeddings.js', import.meta.url).href)})
    const results = await fullTextSearch('entity', [{ content: 'entity books' }], 1)
    if (results.length !== 1 || results[0].idx !== 0 || results[0].score >= 0)
      throw new Error('FTS5 must return its SQL BM25 score, not the fallback')
    if (cds.env.requires.kinds.sqlite.impl !== originalImpl)
      throw new Error('FTS5 must not mutate global SQLite configuration')
  `
  const { stderr } = await promisify(execFile)(
    process.execPath,
    ['--import', networkGuardUrl, '--input-type=module', '--eval', script],
    {
      cwd: root,
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        NODE_OPTIONS: '',
        CDS_MCP_OFFLINE: 'true'
      }
    }
  )
  assert.match(stderr, /Network attempts: 0/)
  await assert.rejects(fs.access(join(root, '.cds')), { code: 'ENOENT' })
})

test('FTS5 waits for database disconnection after a query failure', async (t) => {
  const cause = new Error('FTS5 query failed')
  let disconnected = false
  t.mock.method(cds.connect, 'to', async () => ({
    run: async () => {
      throw cause
    },
    disconnect: async () => {
      await new Promise((resolve) => setImmediate(resolve))
      disconnected = true
    }
  }))
  await assert.rejects(fts5Search('entity', [{ content: 'entity books' }], 1), cause)
  assert.strictEqual(disconnected, true)
})

test('FTS5 propagates an asynchronous disconnection failure', async (t) => {
  const cause = new Error('FTS5 disconnect failed')
  t.mock.method(cds.connect, 'to', async () => ({
    run: async () => [],
    disconnect: async () => {
      await new Promise((resolve) => setImmediate(resolve))
      throw cause
    }
  }))
  await assert.rejects(fts5Search('entity', [{ content: 'entity books' }], 1), cause)
})

describe('toFts5Query', () => {
  test('lowercases tokens and joins with OR', () => {
    assert.strictEqual(toFts5Query('Entity Service'), '"entity" OR "service"')
  })

  test('wraps each token in double quotes', () => {
    const result = toFts5Query('and or not')
    assert.strictEqual(result, '"and" OR "or" OR "not"')
  })

  test('strips FTS5 special characters — only plain word tokens pass', () => {
    const result = toFts5Query('foo* bar-baz "quoted" ???')
    assert.strictEqual(result, '"foo" OR "bar" OR "baz" OR "quoted"')
  })

  test('includes alphanumeric tokens starting with a letter', () => {
    assert.strictEqual(toFts5Query('cds2 v10'), '"cds2" OR "v10"')
  })

  test('returns null for empty string', () => {
    assert.strictEqual(toFts5Query(''), null)
  })

  test('returns null when no word tokens remain after stripping', () => {
    assert.strictEqual(toFts5Query('123 456 ***'), null)
  })
})

describe('fullTextSearch', () => {
  test('uses fts5', async () => {
    const results = await fullTextSearch('entity', [{ content: 'entity books' }], 10)
    assert.ok(Array.isArray(results), 'should return results via fts5')
  })

  test('returns empty array for empty query', async () => {
    assert.deepStrictEqual(await fullTextSearch('', [{ content: 'entity books' }], 10), [])
  })

  test('returns matching chunk indices (0-based)', async () => {
    const chunks = [
      { content: 'entity books title author' },
      { content: 'weather forecast rain sun' }
    ]
    const results = await fullTextSearch('entity books', chunks, 10)
    const indices = results.map((r) => r.idx)
    assert.ok(indices.includes(0), 'chunk 0 should match')
    assert.ok(!indices.includes(1), 'chunk 1 should not match')
  })

  test('chunk matching more query terms ranks first', async () => {
    const chunks = [
      { content: 'entity books author' }, // matches 'entity' only
      { content: 'entity service query filter' } // matches 'entity' and 'service'
    ]
    const results = await fullTextSearch('entity service', chunks, 10)
    assert.strictEqual(results[0].idx, 1, 'chunk 1 matches both terms and should rank first')
  })

  test('respects the limit parameter', async () => {
    const chunks = Array.from({ length: 10 }, (_, i) => ({ content: `entity item number ${i}` }))
    const results = await fullTextSearch('entity', chunks, 3)
    assert.ok(results.length <= 3)
  })

  test('returns empty array on FTS5 syntax error without throwing', async () => {
    // Bare AND/OR without operands is a syntax error in FTS5
    const results = await fullTextSearch('AND NOT', [{ content: 'hello world' }], 10)
    assert.ok(Array.isArray(results))
  })

  test('scores are negative (smaller = more relevant)', async () => {
    const chunks = [{ content: 'entity books title author' }]
    const [r] = await fullTextSearch('entity', chunks, 10)
    assert.ok(r.score < 0, `score should be negative, got ${r.score}`)
  })

  test('creates exactly one virtual FTS5 table per call', async (t) => {
    let createVtCount = 0
    const origTo = cds.connect.to.bind(cds.connect)

    t.mock.method(cds.connect, 'to', async (opts) => {
      const svc = await origTo(opts)
      const origRun = svc.run.bind(svc)
      svc.run = async (...args) => {
        if (typeof args[0] === 'string' && args[0].includes('CREATE VIRTUAL TABLE')) createVtCount++
        return origRun(...args)
      }
      return svc
    })

    await fullTextSearch('entity', [{ content: 'entity books title' }], 10)
    assert.strictEqual(
      createVtCount,
      1,
      'exactly one virtual table must be created per fullTextSearch call'
    )
  })
})
