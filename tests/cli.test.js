// CLI test for cds-mcp command-line usage
import assert from 'node:assert'
import { test, describe, before, after } from 'node:test'
import { spawn } from 'node:child_process'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import fs from 'fs/promises'
import os from 'os'
import { DEFAULT_DIR, getActiveModel } from '../lib/calculateEmbeddings.js'
import { seedCliTestBundle, seedPreparationFixture, runCliCommand } from './helpers/test-bundle.js'
const TEST_COMMIT_ID = '__test_bundle__'

const sampleProjectPath = join(dirname(fileURLToPath(import.meta.url)), 'sample')
const cdsMcpPath = join(dirname(fileURLToPath(import.meta.url)), '../index.js')

let ctx

describe('search resource preparation', () => {
  async function fixture(t) {
    const resources = await seedPreparationFixture()
    t.after(resources.cleanup)
    return resources
  }

  test('prepares the selected bundle encoder once, then searches in a fresh offline process', async (t) => {
    const resources = await fixture(t)
    const prepared = await resources.run(['--download'])
    assert.equal(prepared.code, 0, prepared.stderr)
    assert.deepEqual(JSON.parse(prepared.stdout), {
      updated: true,
      commitId: 'prepared',
      localDir: join(resources.root, 'bundles', 'fixture--requested', 'prepared')
    })
    const events = await resources.events()
    assert.equal(events.filter((event) => event.kind === 'bundle-request').length, 1)
    assert.match(events.find((event) => event.kind === 'bundle-request').url, /fixture--requested/)
    assert.equal(
      events.find((event) => event.kind === 'query-download').model,
      'fixture/bundle-encoder'
    )
    assert.equal(events.at(-2).kind, 'disconnect')
    assert.equal(events.at(-1).kind, 'success-output')
    assert.equal(
      events.some((event) => event.kind === 'reranker-start' || event.kind === 'tokenizer-start'),
      false
    )

    const searched = await resources.run(['--offline', 'search_docs', 'CDS'])
    assert.equal(searched.code, 0, searched.stderr)
    assert.match(searched.stdout, /CDS associations/)
    const searchEvents = (await resources.events()).slice(events.length)
    assert.deepEqual(
      searchEvents.map((event) => event.kind),
      ['connect', 'probe']
    )
    assert.equal(searchEvents[0].model, 'fixture/bundle-encoder')
  })

  test('prepares a missing query model even when documentation is already current', async (t) => {
    const resources = await fixture(t)
    assert.equal((await resources.run(['--download'])).code, 0)
    await fs.unlink(join(resources.root, 'fixture--bundle-encoder'))
    const before = (await resources.events()).length
    const result = await resources.run(['--download-embeddings'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).updated, false)
    assert.deepEqual(
      (await resources.events()).slice(before).map((event) => event.kind),
      ['connect', 'probe', 'query-download', 'disconnect', 'success-output']
    )
  })

  test('prepares the encoder of a cross-model cached fallback', async (t) => {
    const resources = await fixture(t)
    assert.equal((await resources.run(['--download'])).code, 0)
    await fs.unlink(join(resources.root, 'fixture--bundle-encoder'))
    const before = (await resources.events()).length
    const result = await resources.run(['--download'], {
      CDS_MCP_MODEL: 'fixture/uncached',
      CDS_MCP_TEST_BUNDLE_FAILURE: 'true'
    })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).updated, false)
    assert.equal(
      (await resources.events()).slice(before).find((event) => event.kind === 'query-download')
        .model,
      'fixture/bundle-encoder'
    )
  })

  test('legacy bundle metadata uses the configured encoder', async (t) => {
    const resources = await fixture(t)
    const result = await resources.run(['--download-embeddings'], {
      CDS_MCP_TEST_LEGACY_BUNDLE: 'true'
    })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(
      (await resources.events()).find((event) => event.kind === 'probe').model,
      'fixture/requested'
    )
  })

  test('query model failures return no success JSON and release the database', async (t) => {
    const resources = await fixture(t)
    const result = await resources.run(['--download'], { CDS_MCP_TEST_QUERY_FAILURE: 'true' })
    assert.equal(result.code, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /Failed to prepare query embedding model "fixture\/bundle-encoder"/)
    assert.match(result.stderr, /Query model load failed/)
    assert.equal((await resources.events()).at(-1).kind, 'disconnect')
  })

  test('rejects invalid bundle contents before model preparation', async (t) => {
    const resources = await fixture(t)
    const result = await resources.run(['--download'], { CDS_MCP_TEST_CORRUPT_BUNDLE: 'true' })
    assert.equal(result.code, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /Corrupted files/)
    assert.equal(
      (await resources.events()).some((event) => event.kind === 'connect'),
      false
    )
  })

  test('enabled reranking awaits tokenizer and model with configured weights', async (t) => {
    const resources = await fixture(t)
    const result = await resources.run(['--download'], {
      CDS_MCP_RERANK_ENABLED: 'true',
      CDS_MCP_RERANK_MODEL: 'fixture/reranker',
      CDS_MCP_RERANK_DTYPE: 'fp32',
      CDS_MCP_RERANK_EXTERNAL_DATA: 'true'
    })
    assert.equal(result.code, 0, result.stderr)
    const events = await resources.events()
    assert.equal(events.filter((event) => event.kind === 'tokenizer-ready').length, 1)
    assert.equal(events.filter((event) => event.kind === 'reranker-ready').length, 1)
    assert.equal(events.at(-1).kind, 'success-output')
    const model = events.find((event) => event.kind === 'reranker-start')
    assert.equal(model.model, 'fixture/reranker')
    assert.deepEqual(model.options, { dtype: 'fp32', use_external_data_format: true })
    for (const control of ['flag', 'environment']) {
      const before = (await resources.events()).length
      const searched = await resources.run(
        control === 'flag' ? ['--offline', 'search_docs', 'CDS'] : ['search_docs', 'CDS'],
        {
          CDS_MCP_OFFLINE: control === 'environment' ? 'true' : 'false',
          CDS_MCP_MODEL: 'fixture/not-the-selected-encoder',
          CDS_MCP_RERANK_ENABLED: 'true',
          CDS_MCP_RERANK_MODEL: 'fixture/reranker',
          CDS_MCP_RERANK_DTYPE: 'fp32',
          CDS_MCP_RERANK_EXTERNAL_DATA: 'true'
        }
      )
      assert.equal(searched.code, 0, searched.stderr)
      assert.match(searched.stdout, /CDS associations/)
      assert.match(searched.stderr, /Network attempts: 0/)
      const searchEvents = (await resources.events()).slice(before)
      assert.equal(
        searchEvents.some((event) => event.kind.endsWith('-download')),
        false
      )
      assert.equal(
        searchEvents.find((event) => event.kind === 'connect').model,
        'fixture/bundle-encoder'
      )
      assert.deepEqual(searchEvents.find((event) => event.kind === 'tokenizer-start').options, {
        local_files_only: true
      })
      assert.deepEqual(searchEvents.find((event) => event.kind === 'reranker-start').options, {
        dtype: 'fp32',
        use_external_data_format: true,
        local_files_only: true
      })
    }
  })

  for (const file of ['tokenizer.json', 'model_fp32.onnx', 'model_fp32.onnx_data']) {
    for (const state of ['missing', 'corrupt']) {
      test(`${state} prepared reranker ${file} fails offline without success output`, async (t) => {
        const resources = await fixture(t)
        const settings = {
          CDS_MCP_RERANK_ENABLED: 'true',
          CDS_MCP_RERANK_MODEL: 'fixture/reranker',
          CDS_MCP_RERANK_DTYPE: 'fp32',
          CDS_MCP_RERANK_EXTERNAL_DATA: 'true'
        }
        assert.equal((await resources.run(['--download'], settings)).code, 0)
        const path = join(resources.root, 'rerank', 'fixture--reranker', file)
        if (state === 'missing') await fs.unlink(path)
        else await fs.writeFile(path, 'corrupt')
        const result = await resources.run(['--offline', 'search_docs', 'CDS'], settings)
        assert.equal(result.code, 1, result.stderr)
        assert.equal(result.stdout, '')
        assert.match(result.stderr, /Failed to load reranker model "fixture\/reranker"/)
        assert(result.stderr.includes(file), result.stderr)
        assert.match(result.stderr, /Offline mode prevents downloading or repairing model files/)
        assert.match(result.stderr, /For this search, use --model "fixture\/bundle-encoder"/)
        assert.match(result.stderr, /Network attempts: 0/)
      })
    }
  }

  for (const kind of ['tokenizer', 'reranker']) {
    test(`${kind} preparation failure returns nonzero without success JSON`, async (t) => {
      const resources = await fixture(t)
      const result = await resources.run(['--download-embeddings'], {
        CDS_MCP_RERANK_ENABLED: 'true',
        CDS_MCP_TEST_RERANK_FAILURE: kind
      })
      assert.equal(result.code, 1)
      assert.equal(result.stdout, '')
      assert.match(result.stderr, /Failed to load reranker model/)
      assert.equal(
        (await resources.events()).filter((event) => event.kind === `${kind}-start`).length,
        1
      )
    })
  }
})

before(async () => {
  ctx = await seedCliTestBundle()
})

after(() => ctx.cleanup())

describe('CLI usage', () => {
  test('search_model returns matching definitions for a project path', async () => {
    const result = await runCliCommand(['search_model', sampleProjectPath, 'Books', 'entity'])

    assert.equal(result.code, 0, 'Command should exit with code 0')
    assert(result.stdout.length > 0, 'Should produce output')

    const output = JSON.parse(result.stdout)
    assert(Array.isArray(output), 'Output should be an array')
    assert(output.length > 0, 'Should find at least one result')
    assert(output[0].name, 'Result should have a name property')
  })

  test('search_model accepts an explicit project path outside the CLI working directory', async () => {
    const result = await runCliCommand(
      ['--offline', 'search_model', sampleProjectPath, 'Books', 'entity'],
      {
        cwd: os.tmpdir()
      }
    )

    assert.equal(result.code, 0, 'Command should exit with code 0')
    assert.equal(JSON.parse(result.stdout)[0].name, 'AdminService.Books')
  })

  test('search_model accepts sibling model imports for an explicitly trusted CLI project', async (t) => {
    const monorepo = await fs.mkdtemp(join(os.tmpdir(), 'cds-mcp-cli-monorepo-'))
    const cwd = await fs.mkdtemp(join(os.tmpdir(), 'cds-mcp-cli-cwd-'))
    t.after(() =>
      Promise.all([
        fs.rm(monorepo, { recursive: true, force: true }),
        fs.rm(cwd, { recursive: true, force: true })
      ])
    )
    const project = join(monorepo, 'app')
    await Promise.all([
      fs.mkdir(join(project, 'srv'), { recursive: true }),
      fs.mkdir(join(monorepo, 'shared'))
    ])
    await fs.writeFile(
      join(monorepo, 'shared', 'model.cds'),
      'entity SharedBooks { key ID: Integer; }'
    )
    await fs.writeFile(
      join(project, 'srv', 'service.cds'),
      "using { SharedBooks } from '../../shared/model'; service MonorepoService { entity Books as projection on SharedBooks; }"
    )

    const result = await runCliCommand(
      ['--offline', 'search_model', project, 'SharedBooks', 'entity'],
      { cwd }
    )

    assert.equal(result.code, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout)[0].name, 'SharedBooks')
  })

  test('search_docs returns document chunks separated by --- for a query', async () => {
    const result = await runCliCommand(['search_docs', 'select statement'], {
      env: {
        ...process.env,
        CDS_MCP_TEST_BUNDLE_PATH: ctx.bundlePath,
        CDS_MCP_TEST_BUNDLE_VERSION: TEST_COMMIT_ID,
        NODE_OPTIONS: `--import "${ctx.mockScriptUrl}"`
      }
    })

    assert.equal(result.code, 0, 'Command should exit with code 0')
    assert(result.stdout.length > 0, 'Should produce output')
    assert(typeof result.stdout === 'string', 'Output should be a string')
    assert(result.stdout.includes('---'), 'Output should contain document separators')
  })

  test('search_docs produces no output on stderr', async () => {
    const result = await runCliCommand(['search_docs', 'select statement'], {
      env: {
        ...process.env,
        CDS_MCP_TEST_BUNDLE_PATH: ctx.bundlePath,
        CDS_MCP_TEST_BUNDLE_VERSION: TEST_COMMIT_ID,
        NODE_OPTIONS: `--import "${ctx.mockScriptUrl}"`
      }
    })

    assert.equal(result.code, 0, 'Command should exit with code 0')
    assert.equal(result.stderr, '', `Expected no stderr output, got: ${result.stderr}`)
    const lines = result.stdout.split('\n')
    assert.equal(
      lines[0].includes('headingPath:'),
      true,
      'stdout should start with output and nothing else'
    )
  })

  test('invalid tool name shows error', async () => {
    const result = await runCliCommand(['invalid_tool', 'arg1'])

    assert.equal(result.code, 1, 'Command should exit with code 1')
    assert(
      result.stderr.includes("Tool 'invalid_tool' not found"),
      'Should show tool not found error'
    )
    assert(result.stderr.includes('Available tools:'), 'Should list available tools')
  })

  test('--help shows usage information', async () => {
    const result = await runCliCommand(['--help'])

    assert.equal(result.code, 0, 'Command should exit with code 0')
    assert(result.stdout.includes('Usage: cds-mcp'), 'Should show usage line')
    assert(result.stdout.includes('--help'), 'Should list --help option')
    assert(result.stdout.includes('search_model'), 'Should list search_model tool')
    assert(result.stdout.includes('createCapireEmbeddings'), 'Should list embedding command')
    assert.match(result.stdout, /Offline startup and search use locally cached embeddings/)
    assert.match(result.stdout, /enabled reranker files only/)
    assert.match(result.stdout, /Package-manager downloads before/)
    assert.doesNotMatch(result.stdout, /not yet enforced/)
  })

  test('createCapireEmbeddings rejects unknown generation flags', async () => {
    const result = await runCliCommand(['createCapireEmbeddings', '--foo'])

    assert.equal(result.code, 1)
    assert(result.stderr.includes("Unknown option '--foo'"), result.stderr)
    assert(!result.stderr.includes('Usage: cds-mcp'), 'Should use the generation argument parser')
  })

  for (const flag of ['--offline', '--download']) {
    test(`createCapireEmbeddings rejects ${flag}`, async () => {
      const result = await runCliCommand(['createCapireEmbeddings', flag])
      assert.equal(result.code, 1)
      assert(result.stderr.includes(`Unknown option '${flag}'`), result.stderr)
    })
  }

  test('createCapireEmbeddings rejects positional input', async () => {
    const result = await runCliCommand(['createCapireEmbeddings', 'input.md'])
    assert.equal(result.code, 1)
    assert(result.stderr.includes('Unexpected argument'), result.stderr)
  })

  test('server commands reject generation-only flags', async () => {
    const result = await runCliCommand(['search_docs', 'query', '--min-tokens', '0'])
    assert.equal(result.code, 1)
    assert(result.stderr.includes('Usage: cds-mcp'), result.stderr)
  })

  test('createCapireEmbeddings reports input errors', async (t) => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'cds-mcp-cli-input-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const input = join(root, 'empty.md')
    await fs.writeFile(input, '')

    const result = await runCliCommand([
      'createCapireEmbeddings',
      '--model',
      'fixture/custom-model',
      '--input',
      input
    ])

    assert.equal(result.code, 1)
    assert(result.stderr.includes('Markdown text is required'), result.stderr)
  })

  test('createCapireEmbeddings rejects invalid publication metadata before generation', async (t) => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'cds-mcp-metadata-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const file = join(root, 'metadata.json')
    for (const [text, error] of [
      ['{', 'SyntaxError'],
      ['null', 'JSON object'],
      ['[]', 'JSON object'],
      ['{"commitId":"../outside"}', 'single directory name'],
      ['{"commitId":".."}', 'single directory name'],
      ['{"commitId":123}', 'single directory name']
    ]) {
      await fs.writeFile(file, text)
      for (const input of [text, file]) {
        const result = await runCliCommand(['createCapireEmbeddings', '--capireMetadata', input])
        assert.equal(result.code, 1)
        assert.equal(result.stdout, '')
        assert(result.stderr.includes(error), result.stderr)
      }
    }
    const missing = await runCliCommand([
      'createCapireEmbeddings',
      '--capireMetadata',
      join(root, 'missing.json')
    ])
    assert.equal(missing.code, 1)
    assert.equal(missing.stdout, '')
    assert(missing.stderr.includes('ENOENT'), missing.stderr)
  })

  test('--version shows version number', async () => {
    const result = await runCliCommand(['--version'])

    assert.equal(result.code, 0, 'Command should exit with code 0')
    assert(/^\d+\.\d+\.\d+/.test(result.stdout.trim()), 'Should print a semver version')
  })

  test('unknown flag shows help and exits with error', async () => {
    const result = await runCliCommand(['--foo'])

    assert.equal(result.code, 1, 'Command should exit with code 1')
    assert(result.stderr.includes('Usage: cds-mcp'), 'Should show usage in stderr')
  })

  test('--download rejects extra arguments', async () => {
    const result = await runCliCommand(['--download', '--help'])

    assert.equal(result.code, 1, 'Command should exit with code 1')
    assert(result.stderr.includes('must be the only argument'), 'Should show error message')
  })

  test('--download returns commitId info', async () => {
    const result = await runCliCommand(['--download'], {
      env: {
        ...process.env,
        CDS_MCP_TEST_BUNDLE_PATH: ctx.bundlePath,
        CDS_MCP_TEST_BUNDLE_VERSION: TEST_COMMIT_ID,
        NODE_OPTIONS: `--import "${ctx.mockScriptUrl}"`
      }
    })

    assert.equal(result.code, 0, 'Command should exit with code 0')
    const output = JSON.parse(result.stdout)
    assert(typeof output.commitId === 'string', 'Should return a commitId string')
    assert(typeof output.updated === 'boolean', 'Should return an updated boolean')
  })

  test('prepared resources load with real AI in a fresh process without network access', async (t) => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'cds-mcp-real-preparation-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const model = getActiveModel()
    const relativeModelDir = join('.cds', 'models', ...model.split('/'))
    // Copy only fixture model files. Do not change the user's model cache.
    const source = await fs.access(join(DEFAULT_DIR, '..', relativeModelDir)).then(
      () => join(DEFAULT_DIR, '..', relativeModelDir),
      () => join(os.homedir(), relativeModelDir)
    )
    await fs.cp(source, join(root, relativeModelDir), { recursive: true })
    const reranker = 'Xenova/ms-marco-MiniLM-L-6-v2'
    const rerankCache = join(root, 'rerank-cache')
    const { env: transformersEnv } = await import('@huggingface/transformers')
    const cachedReranker = join(transformersEnv.cacheDir, ...reranker.split('/'))
    if (
      await fs.access(cachedReranker).then(
        () => true,
        () => false
      )
    )
      await fs.cp(cachedReranker, join(rerankCache, ...reranker.split('/')), { recursive: true })
    const setup = `
      const { env } = await import(${JSON.stringify(import.meta.resolve('@huggingface/transformers'))})
      env.cacheDir = ${JSON.stringify(rerankCache)}
      env.localModelPath = ${JSON.stringify(join(root, 'local-rerank-models'))}
      const { setEmbeddingsDir } = await import(${JSON.stringify(new URL('../lib/calculateEmbeddings.js', import.meta.url).href)})
      setEmbeddingsDir(${JSON.stringify(join(root, 'bundles'))})
    `
    const setupUrl = `data:text/javascript,${encodeURIComponent(setup)}`
    const env = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      CDS_MCP_MODEL: model,
      CDS_MCP_OFFLINE: 'false',
      CDS_MCP_RERANK_ENABLED: 'true',
      CDS_MCP_RERANK_MODEL: reranker,
      CDS_MCP_RERANK_DTYPE: 'q8',
      CDS_MCP_RERANK_EXTERNAL_DATA: 'false',
      CDS_MCP_TEST_BUNDLE_PATH: ctx.bundlePath,
      CDS_MCP_TEST_BUNDLE_VERSION: TEST_COMMIT_ID,
      NODE_OPTIONS: `--import "${setupUrl}" --import "${ctx.mockScriptUrl}"`
    }
    delete env.CDS_MCP_OFFLINE_DIR
    const prepared = await runCliCommand(['--download'], { env })
    assert.equal(prepared.code, 0, prepared.stderr)
    const bundle = JSON.parse(prepared.stdout)
    assert.equal(bundle.localDir.startsWith(root), true)
    await fs.access(join(rerankCache, ...reranker.split('/'), 'onnx', 'model_quantized.onnx'))
    const guard = `
      const { Socket } = await import('node:net')
      const { mock } = await import('node:test')
      let attempts = 0
      const deny = () => { attempts++; throw new Error('Unexpected network access') }
      mock.method(Socket.prototype, 'connect', deny)
      mock.method(globalThis, 'fetch', deny)
      process.on('exit', () => { if (attempts) process.exitCode = 1 })
    `
    const guardUrl = `data:text/javascript,${encodeURIComponent(guard)}`
    const searched = await runCliCommand(['--offline', 'search_docs', 'CDS associations'], {
      env: { ...env, NODE_OPTIONS: `--import "${setupUrl}" --import "${guardUrl}"` }
    })
    assert.equal(searched.code, 0, searched.stderr)
    assert.match(searched.stdout, /headingPath: Test Section/)
  })

  test('no arguments starts MCP server mode', async () => {
    let stderr = ''
    const child = spawn('node', [cdsMcpPath], { stdio: 'pipe' })
    child.stderr.on('data', (d) => {
      stderr += d
    })

    await new Promise((resolve) => setTimeout(resolve, 100))

    child.kill('SIGTERM')
    const exitCode = await new Promise((resolve) => child.on('close', resolve))

    assert(
      exitCode === 0 || exitCode === null,
      `server crashed on startup (code=${exitCode}): ${stderr}`
    )
  })

  test('--model flag routes bundle download under model-scoped dir', async () => {
    const altModel = 'test-org/test-model'
    const altFolder = 'test-org--test-model'
    const altDir = join(DEFAULT_DIR, altFolder)
    await fs.rm(altDir, { recursive: true, force: true }).catch(() => {})

    try {
      const result = await runCliCommand(['--model', altModel, '--download'], {
        env: {
          ...process.env,
          CDS_MCP_MODEL: 'test-org/overridden-model',
          CDS_MCP_TEST_BUNDLE_PATH: ctx.bundlePath,
          CDS_MCP_TEST_BUNDLE_VERSION: TEST_COMMIT_ID,
          NODE_OPTIONS: `--import "${ctx.mockScriptUrl}"`
        }
      })

      assert.equal(result.code, 0, 'Command should exit with code 0')
      const output = JSON.parse(result.stdout)
      assert.strictEqual(output.commitId, TEST_COMMIT_ID)

      // Bundle written under the alt model dir
      const bundleJson = join(altDir, TEST_COMMIT_ID, 'code-chunks.json')
      const exists = await fs
        .access(bundleJson)
        .then(() => true)
        .catch(() => false)
      assert.ok(exists, `bundle must land under ${altDir}`)

      // Etag written under alt model's own etags subdir
      const etagFile = join(altDir, 'etags')
      const etagExists = await fs
        .access(etagFile)
        .then(() => true)
        .catch(() => false)
      assert.ok(etagExists, `etag dir must land under ${etagFile}`)
    } finally {
      await fs.rm(altDir, { recursive: true, force: true }).catch(() => {})
    }
  })

  test('CDS_MCP_MODEL env routes bundle download under model-scoped dir', async () => {
    const altModel = 'env-org/env-model'
    const altFolder = 'env-org--env-model'
    const altDir = join(DEFAULT_DIR, altFolder)
    await fs.rm(altDir, { recursive: true, force: true }).catch(() => {})

    try {
      const result = await runCliCommand(['--download'], {
        env: {
          ...process.env,
          CDS_MCP_MODEL: altModel,
          CDS_MCP_TEST_BUNDLE_PATH: ctx.bundlePath,
          CDS_MCP_TEST_BUNDLE_VERSION: TEST_COMMIT_ID,
          NODE_OPTIONS: `--import "${ctx.mockScriptUrl}"`
        }
      })

      assert.equal(result.code, 0, 'Command should exit with code 0')
      const bundleJson = join(altDir, TEST_COMMIT_ID, 'code-chunks.json')
      const exists = await fs
        .access(bundleJson)
        .then(() => true)
        .catch(() => false)
      assert.ok(exists, `bundle must land under ${altDir}`)
    } finally {
      await fs.rm(altDir, { recursive: true, force: true }).catch(() => {})
    }
  })
})
