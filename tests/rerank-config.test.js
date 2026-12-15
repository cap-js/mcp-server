import { test, describe, mock, after } from 'node:test'
import assert from 'node:assert'
import fsp from 'node:fs/promises'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { setEmbeddingsDir } from '../lib/calculateEmbeddings.js'
import { buildTestBundle, networkGuardUrl } from './helpers/test-bundle.js'

// All five rerank constants are evaluated at module load time in rerank.js.
// Set them before the dynamic imports below or they pick up the defaults.
process.env.CDS_MCP_RERANK_ENABLED = 'true'
process.env.CDS_MCP_RERANK_MODEL = 'test-org/test-reranker'
process.env.CDS_MCP_RERANK_DTYPE = 'fp32'
process.env.CDS_MCP_RERANK_EXTERNAL_DATA = 'true'
process.env.CDS_MCP_RERANK_BATCH_SIZE = '2'

const pretrainedCalls = []
let modelCallCount = 0

// mock.module must precede the dynamic import of rerank.js (which statically imports this).
mock.module('@huggingface/transformers', {
  namedExports: {
    AutoConfig: {},
    ModelRegistry: {},
    AutoTokenizer: {
      from_pretrained: async (model) => {
        pretrainedCalls.push({ kind: 'tokenizer', model })
        // Return a callable tokenizer; rerank() passes the return value straight
        // to the model, so any shape works as long as the model handles it.
        return (queries) => ({ queries })
      }
    },
    AutoModelForSequenceClassification: {
      from_pretrained: async (model, opts) => {
        pretrainedCalls.push({ kind: 'model', model, opts })
        return async (features) => {
          modelCallCount++
          return { logits: { tolist: () => features.queries.map((_, i) => [i]) } }
        }
      }
    }
  }
})

const tmpDir = await fsp.mkdtemp(os.tmpdir() + '/rerank-config-')
setEmbeddingsDir(tmpDir)

// Satisfy the module-load-time downloadEmbeddings() call in searchMarkdownDocs.js.
let _frame = null
mock.method(globalThis, 'fetch', async () => {
  if (!_frame) _frame = buildTestBundle()
  return new Response(await _frame, {
    status: 200,
    headers: {
      etag: 'W/"__test__"',
      'x-embeddings-version': '__test__',
      'content-type': 'application/octet-stream'
    }
  })
})

const { RERANK_ENABLED, getReranker, rerank } = await import('../lib/rerank.js')
const { default: searchMarkdownDocs } = await import('../lib/searchMarkdownDocs.js')

after(async () => {
  mock.restoreAll()
  setEmbeddingsDir()
  await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
})

describe('env var → model options', () => {
  for (const control of ['flag', 'environment']) {
    for (const failure of ['tokenizer', 'model']) {
      test(`${failure} offline ${control} errors preserve the cause and initialize only once`, () => {
        const script = `
          import assert from 'node:assert/strict'
          import { mock } from 'node:test'
          const calls = []
          const cause = new Error('Corrupt local file /fixture/${failure}')
          mock.module('@huggingface/transformers', { namedExports: {
            AutoConfig: { from_pretrained: async () => ({ model_type: 'bert' }) },
            ModelRegistry: { get_file_metadata: async () => ({ exists: true }), get_model_files: async () => [] },
            AutoTokenizer: { from_pretrained: async (model, options) => {
              calls.push({ kind: 'tokenizer', model, options })
              if (${JSON.stringify(failure)} === 'tokenizer') throw cause
              return () => ({})
            } },
            AutoModelForSequenceClassification: { from_pretrained: async (model, options) => {
              calls.push({ kind: 'model', model, options })
              if (${JSON.stringify(failure)} === 'model') throw cause
              return () => ({})
            } }
          } })
          const { getReranker } = await import('./lib/rerank.js')
          assert.equal(calls.length, 0)
          const results = await Promise.allSettled([getReranker(), getReranker()])
          for (const result of results) {
            assert.equal(result.status, 'rejected')
            assert.equal(result.reason.cause, cause)
            assert.match(result.reason.message, /Corrupt local file/)
            assert.match(result.reason.message, /CDS_MCP_RERANK_MODEL="test-org\\/test-reranker"/)
            assert.match(result.reason.message, /CDS_MCP_RERANK_DTYPE="fp32"/)
            assert.match(result.reason.message, /CDS_MCP_RERANK_EXTERNAL_DATA=true/)
          }
          assert.equal(calls.length, 2)
          for (const call of calls) assert.equal(call.options.local_files_only, true)
        `
        const result = spawnSync(
          process.execPath,
          [
            '--experimental-test-module-mocks',
            '--import',
            networkGuardUrl,
            '--input-type=module',
            '--eval',
            script,
            ...(control === 'flag' ? ['--', '--offline'] : [])
          ],
          {
            env: { ...process.env, CDS_MCP_OFFLINE: control === 'environment' ? 'true' : 'false' },
            encoding: 'utf8'
          }
        )
        assert.equal(result.status, 0, result.stderr)
        assert.match(result.stderr, /Network attempts: 0/)
      })
    }
  }

  test('CDS_MCP_RERANK_BATCH_SIZE rejects non-positive and non-integer values', () => {
    for (const value of ['0', '-1', '1.5', 'not-a-number']) {
      const result = spawnSync(
        process.execPath,
        ['--input-type=module', '--eval', "import('./lib/rerank.js')"],
        {
          cwd: process.cwd(),
          env: { ...process.env, CDS_MCP_RERANK_BATCH_SIZE: value },
          encoding: 'utf8'
        }
      )
      assert.notStrictEqual(result.status, 0, `expected ${value} to be rejected`)
      assert.match(result.stderr, /CDS_MCP_RERANK_BATCH_SIZE must be a positive integer/)
    }
  })

  test('RERANK_ENABLED is true when env var is "true"', () => {
    assert.strictEqual(RERANK_ENABLED, true)
  })

  test('CDS_MCP_RERANK_MODEL is passed to AutoTokenizer.from_pretrained', async () => {
    await getReranker()
    assert.strictEqual(
      pretrainedCalls.find((c) => c.kind === 'tokenizer')?.model,
      'test-org/test-reranker'
    )
  })

  test('CDS_MCP_RERANK_MODEL is passed to AutoModelForSequenceClassification.from_pretrained', async () => {
    await getReranker()
    assert.strictEqual(
      pretrainedCalls.find((c) => c.kind === 'model')?.model,
      'test-org/test-reranker'
    )
  })

  test('CDS_MCP_RERANK_DTYPE is passed as dtype option to AutoModelForSequenceClassification.from_pretrained', async () => {
    await getReranker()
    assert.strictEqual(pretrainedCalls.find((c) => c.kind === 'model')?.opts?.dtype, 'fp32')
  })

  test('CDS_MCP_RERANK_EXTERNAL_DATA is passed as use_external_data_format option', async () => {
    await getReranker()
    assert.strictEqual(
      pretrainedCalls.find((c) => c.kind === 'model')?.opts?.use_external_data_format,
      true
    )
  })

  test('CDS_MCP_RERANK_BATCH_SIZE=2 processes 4 items in 2 model calls', async () => {
    const prev = modelCallCount
    await rerank(
      'test query',
      [{ content: 'a' }, { content: 'b' }, { content: 'c' }, { content: 'd' }],
      4
    )
    assert.strictEqual(modelCallCount - prev, 2)
  })
})

describe('searchMarkdownDocs integration', () => {
  test('CDS_MCP_RERANK_ENABLED=true causes searchMarkdownDocs to invoke the reranker', async () => {
    const prev = modelCallCount
    await searchMarkdownDocs('entity definition', 3)
    assert.ok(
      modelCallCount > prev,
      `expected model calls during reranked search; got ${modelCallCount - prev}`
    )
  })

  test('CDS_MCP_RERANK_ENABLED=true over-retrieves candidates (maxResults * 5) before reranking', async () => {
    // maxResults=1, RERANK_OVER_RETRIEVE=5 → rerank() receives up to 5 candidates.
    // batch_size=2 → ceil(5/2) = 3 model calls. Without over-retrieve: 1 call.
    const prev = modelCallCount
    await searchMarkdownDocs('entity definition', 1)
    assert.ok(
      modelCallCount - prev > 1,
      `expected >1 model call from over-retrieve; got ${modelCallCount - prev}`
    )
  })
})
