import assert from 'node:assert/strict'
import { test, describe, before, afterEach, after, mock } from 'node:test'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getActiveModel } from '../lib/calculateEmbeddings.js'
import { seedCliTestBundle, runCliCommand, networkGuardUrl } from './helpers/test-bundle.js'
import { randomUUID, createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'

describe('isolated offline rerankers with real HuggingFace loaders', () => {
  for (const state of [
    'missing tokenizer',
    'missing model',
    'partial tokenizer',
    'corrupt tokenizer',
    'corrupt config',
    'corrupt ONNX',
    'missing external weights'
  ]) {
    for (const control of ['flag', 'environment']) {
      test(`${state} fails locally with offline ${control}`, async (t) => {
        const root = await fs.mkdtemp(join(tmpdir(), 'cds-mcp-local-reranker-'))
        t.after(() => fs.rm(root, { recursive: true, force: true }))
        const model = `fixture/reranker-${randomUUID()}`
        const dir = join(root, 'models', ...model.split('/'))
        await fs.mkdir(join(dir, 'onnx'), { recursive: true })
        await fs.writeFile(
          join(dir, 'config.json'),
          state === 'corrupt config' ? '{' : JSON.stringify({ model_type: 'bert' })
        )
        if (state !== 'missing tokenizer') {
          await fs.writeFile(
            join(dir, 'tokenizer_config.json'),
            JSON.stringify({ tokenizer_class: 'BertTokenizer' })
          )
          if (state !== 'partial tokenizer')
            await fs.writeFile(
              join(dir, 'tokenizer.json'),
              state === 'corrupt tokenizer'
                ? '{'
                : JSON.stringify({
                    version: '1.0',
                    added_tokens: [],
                    normalizer: null,
                    pre_tokenizer: null,
                    post_processor: null,
                    decoder: null,
                    model: {
                      type: 'WordPiece',
                      vocab: { '[UNK]': 0, '[CLS]': 1, '[SEP]': 2, '[PAD]': 3 },
                      unk_token: '[UNK]',
                      continuing_subword_prefix: '##',
                      max_input_chars_per_word: 100
                    }
                  })
            )
        }
        if (state === 'corrupt ONNX' || state === 'missing external weights')
          await fs.writeFile(join(dir, 'onnx', 'model_quantized.onnx'), 'invalid ONNX')
        const script = `
          const transformers = await import('@huggingface/transformers')
          const { env } = transformers
          env.localModelPath = ${JSON.stringify(join(root, 'models'))}
          env.cacheDir = ${JSON.stringify(join(root, 'cache'))}
          // Without a valid model fixture, its missing ONNX error can win the race.
          // Keep the real tokenizer loader and replace only the model in tokenizer cases.
          if (${JSON.stringify(state)}.includes('tokenizer')) {
            const { mock } = await import('node:test')
            mock.module('@huggingface/transformers', { namedExports: {
              ...transformers,
              AutoModelForSequenceClassification: { from_pretrained: async () => () => ({}) }
            } })
          }
          const { getReranker } = await import(${JSON.stringify(new URL('../lib/rerank.js', import.meta.url).href)})
          try { await getReranker(); process.stdout.write('Unexpected success') }
          catch (error) {
            if (!error.cause) throw new Error('Missing cause')
            process.stderr.write(error.message + '\\n')
            process.exitCode = 1
          }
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
            env: {
              ...process.env,
              HOME: root,
              USERPROFILE: root,
              CDS_MCP_OFFLINE: control === 'environment' ? 'true' : 'false',
              CDS_MCP_RERANK_MODEL: model,
              CDS_MCP_RERANK_DTYPE: 'q8',
              CDS_MCP_RERANK_EXTERNAL_DATA: state === 'missing external weights' ? 'true' : 'false'
            },
            encoding: 'utf8',
            timeout: 30000
          }
        )
        assert.equal(result.status, 1, result.stderr)
        assert.equal(result.stdout, '')
        assert(result.stderr.includes(`reranker model "${model}"`), result.stderr)
        assert.match(result.stderr, /Offline mode prevents downloading or repairing model files/)
        assert.match(result.stderr, /Disable offline mode and run cds-mcp --download/)
        assert.match(result.stderr, /CDS_MCP_RERANK_ENABLED=true/)
        assert.match(result.stderr, /model recorded in the selected code-chunks.json/)
        assert.match(result.stderr, /Network attempts: 0/)
        assert.doesNotMatch(result.stderr, /Unexpected network access/)
        if (state === 'missing tokenizer') assert.match(result.stderr, /tokenizer_config.json/)
        if (state === 'partial tokenizer') assert.match(result.stderr, /tokenizer.json/)
        if (state === 'corrupt tokenizer' || state === 'corrupt config')
          assert.match(result.stderr, /JSON|Unexpected|Expected property/)
        if (state === 'missing model') assert.match(result.stderr, /model_quantized.onnx/)
        if (state === 'missing external weights')
          assert.match(result.stderr, /model_quantized.onnx_data/)
        if (state === 'corrupt ONNX') assert.match(result.stderr, /ONNX|Protobuf|protobuf/)
      })
    }
  }

  test('online loading still reaches HuggingFace provisioning and retains useful detail', async (t) => {
    const root = await fs.mkdtemp(join(tmpdir(), 'cds-mcp-online-reranker-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const model = `fixture/reranker-${randomUUID()}`
    const script = `
      const { env } = await import('@huggingface/transformers')
      env.localModelPath = ${JSON.stringify(join(root, 'models'))}
      env.cacheDir = ${JSON.stringify(join(root, 'cache'))}
      const { getReranker } = await import(${JSON.stringify(new URL('../lib/rerank.js', import.meta.url).href)})
      try { await getReranker() }
      catch (error) { process.stderr.write(error.message + '\\n'); process.exitCode = 1 }
    `
    const result = spawnSync(
      process.execPath,
      ['--import', networkGuardUrl, '--input-type=module', '--eval', script],
      {
        env: {
          ...process.env,
          HOME: root,
          USERPROFILE: root,
          CDS_MCP_OFFLINE: 'false',
          CDS_MCP_RERANK_MODEL: model,
          CDS_MCP_RERANK_EXTERNAL_DATA: 'false'
        },
        encoding: 'utf8',
        timeout: 30000
      }
    )
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /Unexpected network access/)
    assert.match(result.stderr, /Network attempts: [1-9]\d*/)
    assert.match(result.stderr, /cross-encoder.*ONNX/)
    assert.match(result.stderr, /CDS_MCP_RERANK_DTYPE=fp32/)
    assert.match(result.stderr, /CDS_MCP_RERANK_EXTERNAL_DATA=true/)
    assert.doesNotMatch(result.stderr, /Offline mode prevents/)
  })
})

const noFetchEnv = {
  ...process.env,
  CDS_MCP_RERANK_ENABLED: 'false',
  NODE_OPTIONS: `--import "${networkGuardUrl}"`
}

describe('isolated offline query models with real AI', () => {
  async function fixture(t, state) {
    const root = await fs.mkdtemp(join(tmpdir(), 'cds-mcp-local-model-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const model = `fixture/offline-${randomUUID()}`
    const bundleDir = join(root, 'bundles', 'other--encoder', 'local')
    await fs.mkdir(bundleDir, { recursive: true })
    await fs.writeFile(
      join(bundleDir, 'code-chunks.json'),
      JSON.stringify({ dim: 1, count: 1, chunks: ['Local documentation'], model })
    )
    await fs.writeFile(
      join(bundleDir, 'code-chunks.bin'),
      Buffer.from(new Float32Array([1]).buffer)
    )
    const modelDir = join(root, '.cds', 'models', ...model.split('/'))
    if (state !== 'missing') {
      await fs.mkdir(modelDir, { recursive: true })
      const contents = {
        model: 'x',
        tokenizer: JSON.stringify({
          model: { type: 'WordLevel', vocab: { '[UNK]': 0 }, unk_token: '[UNK]' },
          decoder: null,
          normalizer: null,
          pre_tokenizer: null,
          post_processor: null,
          added_tokens: []
        }),
        tokenizerConfig: '{}'
      }
      const files = ['model', 'tokenizer', 'tokenizerConfig'].map((role) => ({
        role,
        name: `${role}.fixture`,
        path: `${role}.fixture`,
        size: Buffer.byteLength(contents[role]),
        sha256: createHash('sha256').update(contents[role]).digest('hex')
      }))
      const lock = {
        formatVersion: 2,
        repository: state === 'mismatched' ? 'fixture/another-model' : model,
        revision: 'a'.repeat(40),
        dimensions: 1,
        maxLength: 8,
        files,
        output: { name: 'embeddings', pooling: 'mean', normalize: true, includePrompt: false }
      }
      await fs.writeFile(
        join(modelDir, 'embedding.lock.json'),
        state === 'invalid lock' ? '{' : JSON.stringify(lock)
      )
      if (state === 'corrupt' || state === 'invalid ONNX') {
        for (const file of files)
          await fs.writeFile(
            join(modelDir, file.name),
            state === 'corrupt' ? 'y' : contents[file.role]
          )
      }
    }
    const setup = `data:text/javascript,${encodeURIComponent(`
      const { setEmbeddingsDir } = await import(${JSON.stringify(new URL('../lib/calculateEmbeddings.js', import.meta.url).href)})
      setEmbeddingsDir(${JSON.stringify(join(root, 'bundles'))})
    `)}`
    const env = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      CDS_MCP_MODEL: 'fixture/not-the-bundle-model',
      CDS_MCP_RERANK_ENABLED: 'false',
      NODE_OPTIONS: `--import "${networkGuardUrl}" --import "${setup}"`
    }
    delete env.CDS_MCP_OFFLINE_DIR
    return { root, model, modelDir, bundleDir, env }
  }

  for (const state of [
    'missing',
    'partial',
    'corrupt',
    'mismatched',
    'invalid lock',
    'invalid ONNX'
  ]) {
    for (const control of ['flag', 'environment']) {
      test(`${state} query model fails locally with offline ${control}`, async (t) => {
        const { root, model, modelDir, bundleDir, env } = await fixture(t, state)
        const result = await runCliCommand(
          control === 'flag'
            ? ['--offline', 'search_docs', 'documentation']
            : ['search_docs', 'documentation'],
          {
            cwd: root,
            env: {
              ...env,
              CDS_MCP_OFFLINE: control === 'flag' ? 'false' : 'true',
              // Exercise override and cross-bundle cache discovery in separate processes.
              ...(control === 'environment' ? { CDS_MCP_OFFLINE_DIR: bundleDir } : {})
            }
          }
        )
        assert.equal(result.code, 1, result.stderr)
        assert.equal(result.stdout, '')
        assert(result.stderr.includes(`query embedding model "${model}"`), result.stderr)
        assert.match(result.stderr, /Offline mode prevents downloading or repairing model files/)
        assert(result.stderr.includes(`cds-mcp --download --model "${model}"`), result.stderr)
        assert.match(result.stderr, /Network attempts: 0/)
        assert.doesNotMatch(result.stderr, /Unexpected network access/)
        if (state === 'missing') assert.match(result.stderr, /not available in offline mode/)
        if (state === 'partial' || state === 'corrupt')
          assert.match(result.stderr, /failed integrity checks.*Missing or invalid files/)
        if (state === 'mismatched')
          assert.match(result.stderr, /contains fixture\/another-model, not/)
        if (state === 'invalid lock')
          assert.match(result.stderr, /Cannot read embedding model lock/)
        if (state === 'invalid ONNX') assert.match(result.stderr, /ONNX|Protobuf|protobuf/)
        if (state !== 'missing') assert(result.stderr.includes(modelDir), result.stderr)
        assert.equal(
          JSON.parse(await fs.readFile(join(bundleDir, 'code-chunks.json'), 'utf8')).model,
          model
        )
      })
    }
  }

  test('online absence still reaches the normal AI provisioning path', async (t) => {
    const { root, model, env } = await fixture(t, 'missing')
    const result = await runCliCommand(['search_docs', 'documentation'], {
      cwd: root,
      env: { ...env, CDS_MCP_OFFLINE: 'false' }
    })
    assert.equal(result.code, 1, result.stderr)
    assert(result.stderr.includes(model), result.stderr)
    assert.match(result.stderr, /Failed to provision embedding model/)
    assert.match(result.stderr, /Network attempts: [1-9]\d*/)
    assert.doesNotMatch(result.stderr, /Offline mode prevents downloading or repairing model files/)
  })

  for (const state of ['missing', 'corrupt']) {
    test(`${state} locally cached embeddings fail without network repair or file deletion`, async (t) => {
      const { root, bundleDir, env } = await fixture(t, 'missing')
      const jsonPath = join(bundleDir, 'code-chunks.json')
      if (state === 'missing') await fs.rm(join(root, 'bundles'), { recursive: true })
      else await fs.writeFile(jsonPath, '{')
      const result = await runCliCommand(['--offline', 'search_docs', 'documentation'], {
        cwd: root,
        env: { ...env, CDS_MCP_OFFLINE: 'false' }
      })
      assert.equal(result.code, 1, result.stderr)
      assert.equal(result.stdout, '')
      assert.match(result.stderr, /Cannot load locally cached embeddings/)
      assert.match(result.stderr, /Offline mode prevents downloading or repairing embeddings/)
      assert.match(result.stderr, /cds-mcp --download --model/)
      assert.match(result.stderr, /Network attempts: 0/)
      if (state === 'missing') {
        assert.match(result.stderr, /No local embeddings version found/)
        await assert.rejects(fs.access(join(root, 'bundles')), { code: 'ENOENT' })
        await assert.rejects(fs.access(join(root, '.cds', 'models')), { code: 'ENOENT' })
      }
      if (state === 'corrupt') assert.equal(await fs.readFile(jsonPath, 'utf8'), '{')
    })
  }
})

describe('offline mode', () => {
  let ctx
  before(async () => {
    ctx = await seedCliTestBundle()
  })
  after(() => ctx.cleanup())

  test('--offline search_docs works without downloading', async () => {
    const result = await runCliCommand(['--offline', 'search_docs', 'select statement'], {
      env: noFetchEnv
    })
    assert.equal(result.code, 0, result.stderr)
    assert(result.stdout.length > 0)
    assert(result.stdout.includes('---'))
  })

  for (const download of ['--download', '--download-embeddings']) {
    for (const offline of ['flag', 'environment']) {
      test(`${download} rejects offline ${offline} before initialization`, async () => {
        const loader = `data:text/javascript,${encodeURIComponent(`
          export function resolve(specifier, context, nextResolve) {
            if (specifier.endsWith('/lib/run.js') || specifier.endsWith('/lib/searchMarkdownDocs.js'))
              throw new Error('Unexpected resource initialization')
            return nextResolve(specifier, context)
          }
        `)}`
        const rejectImports = `data:text/javascript,${encodeURIComponent(`
          const { register } = await import('node:module')
          register(${JSON.stringify(loader)})
        `)}`
        const result = await runCliCommand(
          offline === 'flag' ? ['--offline', download] : [download],
          {
            env: {
              ...noFetchEnv,
              CDS_MCP_OFFLINE: offline === 'environment' ? 'true' : 'false',
              NODE_OPTIONS: `--import "${networkGuardUrl}" --import "${rejectImports}"`
            }
          }
        )
        assert.equal(result.code, 1, result.stderr)
        assert.match(result.stderr, /Disable --offline and CDS_MCP_OFFLINE/)
        assert.match(result.stderr, /Network attempts: 0/)
        assert.doesNotMatch(result.stderr, /Unexpected resource initialization/)
        assert.equal(result.stdout, '')
      })
    }
  }

  test('CDS_MCP_OFFLINE=true search_docs works without downloading', async () => {
    const result = await runCliCommand(['search_docs', 'select statement'], {
      env: { ...noFetchEnv, CDS_MCP_OFFLINE: 'true' }
    })
    assert.equal(result.code, 0, result.stderr)
    assert(result.stdout.length > 0)
    assert(result.stdout.includes('---'))
  })

  describe('directory override', () => {
    for (const args of [
      ['--offline', 'search_docs', 'select statement'],
      ['search_docs', 'select statement']
    ]) {
      test(`selects an external bundle with ${args.includes('--offline') ? '--offline' : 'CDS_MCP_OFFLINE=true'}`, async (t) => {
        const dir = await fs.mkdtemp(join(tmpdir(), 'cds-mcp-offline-dir-'))
        t.after(() => fs.rm(dir, { recursive: true, force: true }))
        const meta = JSON.parse(await fs.readFile(join(ctx.versionDir, 'code-chunks.json'), 'utf8'))
        meta.model = getActiveModel()
        meta.chunks = meta.chunks.map((chunk) => `External generated bundle: ${chunk}`)
        await fs.writeFile(join(dir, 'code-chunks.json'), JSON.stringify(meta))
        await fs.copyFile(join(ctx.versionDir, 'code-chunks.bin'), join(dir, 'code-chunks.bin'))

        const result = await runCliCommand(args, {
          env: {
            ...noFetchEnv,
            CDS_MCP_OFFLINE: args.includes('--offline') ? 'false' : 'true',
            CDS_MCP_OFFLINE_DIR: '.',
            CDS_MCP_MODEL: 'unavailable/active-model'
          },
          cwd: dir
        })

        assert.equal(result.code, 0, result.stderr)
        assert(result.stdout.includes('External generated bundle:'), result.stdout)
        assert(!result.stderr.includes('Using:'), 'Must not use cache discovery')
      })
    }

    test('rejects a missing bundle without falling back to the cache', async (t) => {
      const dir = await fs.mkdtemp(join(tmpdir(), 'cds-mcp-offline-missing-'))
      t.after(() => fs.rm(dir, { recursive: true, force: true }))
      const result = await runCliCommand(['--offline', 'search_docs', 'select statement'], {
        env: { ...noFetchEnv, CDS_MCP_OFFLINE_DIR: dir }
      })
      assert.equal(result.code, 1, result.stderr)
      assert(result.stderr.includes('ENOENT'), result.stderr)
      assert(result.stderr.includes(join(dir, 'code-chunks.json')), result.stderr)
      assert.match(result.stderr, /Correct CDS_MCP_OFFLINE_DIR/)
      assert.match(result.stderr, /cds-mcp --download --model/)
      assert.match(result.stderr, /Network attempts: 0/)
    })

    test('rejects an empty directory setting', async () => {
      const result = await runCliCommand(['--offline', 'search_docs', 'select statement'], {
        env: { ...noFetchEnv, CDS_MCP_OFFLINE_DIR: '   ' }
      })
      assert.equal(result.code, 1, result.stderr)
      assert(result.stderr.includes('CDS_MCP_OFFLINE_DIR must not be empty'), result.stderr)
    })

    test('preserves corrupted generated files without downloading', async (t) => {
      const dir = await fs.mkdtemp(join(tmpdir(), 'cds-mcp-offline-corrupt-'))
      t.after(() => fs.rm(dir, { recursive: true, force: true }))
      const json = JSON.stringify({ dim: 1, count: 1, chunks: ['Generated content.'] })
      const bin = Buffer.from([0])
      await fs.writeFile(join(dir, 'code-chunks.json'), json)
      await fs.writeFile(join(dir, 'code-chunks.bin'), bin)
      const result = await runCliCommand(['search_docs', 'generated content'], {
        env: { ...noFetchEnv, CDS_MCP_OFFLINE: 'true', CDS_MCP_OFFLINE_DIR: dir }
      })
      assert.equal(result.code, 1, result.stderr)
      assert(result.stderr.includes('Corrupted files'), result.stderr)
      assert(result.stderr.includes(dir), result.stderr)
      assert.match(result.stderr, /prevents downloading or repairing embeddings/)
      assert.match(result.stderr, /Network attempts: 0/)
      assert(!result.stderr.includes('fetch disabled'), result.stderr)
      assert.equal(await fs.readFile(join(dir, 'code-chunks.json'), 'utf8'), json)
      assert.deepEqual(await fs.readFile(join(dir, 'code-chunks.bin')), bin)
    })

    test('is ignored outside offline mode', async () => {
      const result = await runCliCommand(['search_docs', 'select statement'], {
        env: {
          ...process.env,
          CDS_MCP_OFFLINE: 'false',
          CDS_MCP_OFFLINE_DIR: '/nonexistent/generated/embeddings',
          CDS_MCP_TEST_BUNDLE_PATH: ctx.bundlePath,
          NODE_OPTIONS: `--import "${ctx.mockScriptUrl}"`
        }
      })
      assert.equal(result.code, 0, result.stderr)
      assert(result.stdout.length > 0)
    })
  })

  describe('lazy directory selection', () => {
    let originalEnv, loadChunks, hybridSearch, fetchMock, moduleMock, offlineSearch
    before(async () => {
      originalEnv = {
        CDS_MCP_OFFLINE: process.env.CDS_MCP_OFFLINE,
        CDS_MCP_OFFLINE_DIR: process.env.CDS_MCP_OFFLINE_DIR,
        CDS_MCP_RERANK_ENABLED: process.env.CDS_MCP_RERANK_ENABLED,
        CDS_MCP_GENERIC_EMBEDDINGS: process.env.CDS_MCP_GENERIC_EMBEDDINGS
      }
      process.env.CDS_MCP_OFFLINE = 'true'
      process.env.CDS_MCP_OFFLINE_DIR = '/initial/generated/output'
      process.env.CDS_MCP_RERANK_ENABLED = 'false'
      process.env.CDS_MCP_GENERIC_EMBEDDINGS = 'true'
      loadChunks = mock.fn(async () => {
        const chunks = [{ content: 'Generated documentation.', embeddings: new Float32Array([1]) }]
        chunks.model = 'fixture/generated-model'
        return chunks
      })
      hybridSearch = mock.fn(async (_query, chunks) => chunks)
      moduleMock = mock.module('../lib/embeddings.js', {
        namedExports: { loadChunks, hybridSearch }
      })
      fetchMock = mock.method(globalThis, 'fetch', () =>
        assert.fail('Must not download in offline mode')
      )
      const offlineModule = await import('../lib/searchMarkdownDocs.js')
      offlineSearch = offlineModule.default
    })
    afterEach(() => {
      loadChunks.mock.resetCalls()
      hybridSearch.mock.resetCalls()
      fetchMock.mock.resetCalls()
      process.env.CDS_MCP_OFFLINE_DIR = '/initial/generated/output'
    })
    after(() => {
      moduleMock.restore()
      fetchMock.mock.restore()
      for (const [name, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    })
    test('defers loading the bundle until a search is requested', () => {
      assert.equal(loadChunks.mock.callCount(), 0)
      assert.equal(hybridSearch.mock.callCount(), 0)
      assert.equal(fetchMock.mock.callCount(), 0)
    })
    test('uses the current override on each search without downloading', async () => {
      for (const dir of ['/first/generated/output', '/second/generated/output']) {
        process.env.CDS_MCP_OFFLINE_DIR = dir
        const result = await offlineSearch('documentation', 1)
        assert.equal(result, 'Generated documentation.')
        assert.deepEqual(loadChunks.mock.calls.at(-1).arguments, [
          'code-chunks',
          dir,
          { deleteCorrupted: false }
        ])
        assert.equal(hybridSearch.mock.calls.at(-1).arguments[1].model, 'fixture/generated-model')
      }
      assert.equal(loadChunks.mock.callCount(), 2)
      assert.equal(fetchMock.mock.callCount(), 0)
    })
    test('locally cached embeddings errors preserve their cause and do not reach model loading', async () => {
      const cause = new Error('Unreadable code-chunks.json')
      loadChunks.mock.mockImplementationOnce(async () => {
        throw cause
      })
      await assert.rejects(offlineSearch('documentation'), (error) => {
        assert.equal(error.cause, cause)
        assert.match(error.message, /Unreadable code-chunks.json/)
        assert.match(error.message, /Correct CDS_MCP_OFFLINE_DIR/)
        return true
      })
      assert.equal(hybridSearch.mock.callCount(), 0)
      assert.equal(fetchMock.mock.callCount(), 0)
    })
  })
})
