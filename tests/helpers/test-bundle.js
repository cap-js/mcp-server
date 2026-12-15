// Test bundle fixtures and setup helpers.
//
// A "bundle" is the server's binary frame: [4-byte BE meta length][meta JSON][bin].
// `buildTestBundle` builds a real embeddings frame from TEST_CHUNKS.

import { spawn } from 'node:child_process'
import { readFile, writeFile, mkdir, mkdtemp, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

// Count both fetch calls and lower-level connections, including swallowed failures.
export const networkGuardUrl = `data:text/javascript,${encodeURIComponent(`
  const { Socket } = await import('node:net')
  const { mock } = await import('node:test')
  let attempts = 0
  const deny = () => { attempts++; throw new Error('Unexpected network access') }
  mock.method(Socket.prototype, 'connect', deny)
  mock.method(globalThis, 'fetch', deny)
  process.on('exit', () => {
    process.stderr.write('Network attempts: ' + attempts + '\\n')
    if (attempts) process.exitCode = 1
  })
`)}`

// Serialized as a subprocess preload; keep its imports and state self-contained.
async function mockBundleFetch() {
  const { readFileSync } = await import('node:fs')
  const { mock } = await import('node:test')
  const prebuilt = readFileSync(process.env.CDS_MCP_TEST_BUNDLE_PATH)
  const commitId = process.env.CDS_MCP_TEST_BUNDLE_VERSION ?? '__test_bundle__'
  const fetch = globalThis.fetch
  mock.method(globalThis, 'fetch', async (url, options) => {
    if (!String(url).startsWith('https://cap.cloud.sap/resources/embeddings/'))
      return fetch(url, options)
    return new Response(prebuilt, {
      status: 200,
      headers: {
        etag: `W/"${commitId}"`,
        'x-embeddings-version': commitId,
        'content-type': 'application/octet-stream'
      }
    })
  })
}

export async function seedCliTestBundle() {
  const { getActiveEmbeddingsDir } = await import('../../lib/calculateEmbeddings.js')
  const { default: cds } = await import('@sap/cds')
  const commitId = '__test_bundle__'
  const frame = await buildTestBundle({
    metadata: TEST_CHUNKS.map((_, i) => ({
      headingPath: `Test Section ${i + 1}`,
      source: 'https://cap.cloud.sap/docs/test'
    }))
  })
  const metaLen = frame.readUInt32BE(0)
  const meta = frame.subarray(4, 4 + metaLen)
  const bin = frame.subarray(4 + metaLen)
  const bundlePath = join(tmpdir(), `cds-mcp-test-bundle-${process.pid}.bin`)
  const mockScriptUrl = `data:text/javascript,${encodeURIComponent(`await (${mockBundleFetch.toString()})()`)}`
  const dir = join(getActiveEmbeddingsDir(), commitId)
  const etagPath = join(getActiveEmbeddingsDir(), 'etags', cds.version, 'manifest.etag')
  const savedEtag = await readFile(etagPath, 'utf8').catch(() => null)

  await writeFile(bundlePath, frame)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'code-chunks.json'), meta)
  await writeFile(join(dir, 'code-chunks.bin'), bin)

  async function cleanup() {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    await unlink(bundlePath).catch(() => {})
    if (savedEtag !== null) {
      await mkdir(dirname(etagPath), { recursive: true })
      await writeFile(etagPath, savedEtag)
    } else {
      await rm(dirname(etagPath), { recursive: true, force: true }).catch(() => {})
    }
  }

  return { bundlePath, mockScriptUrl, commitId, versionDir: dir, cleanup }
}

export function runCliCommand(args, options = {}) {
  const cliPath = fileURLToPath(new URL('../../index.js', import.meta.url))
  const { execArgv = [], ...spawnOptions } = options
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...execArgv, cliPath, ...args], {
      ...spawnOptions,
      stdio: 'pipe'
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (data) => {
      stdout += data.toString()
    })
    child.stderr.on('data', (data) => {
      stderr += data.toString()
    })
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    child.on('error', reject)
  })
}

// Isolated subprocess resources: exercise CLI coordination without remote model downloads.
async function mockPreparationResources() {
  const fs = await import('node:fs/promises')
  const { appendFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { mock } = await import('node:test')
  const root = process.env.CDS_MCP_TEST_PREPARATION_ROOT
  const record = (event) => fs.appendFile(join(root, 'events.jsonl'), JSON.stringify(event) + '\n')
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = (chunk, ...args) => {
    if (String(chunk).startsWith('{'))
      appendFileSync(join(root, 'events.jsonl'), JSON.stringify({ kind: 'success-output' }) + '\n')
    return write(chunk, ...args)
  }
  mock.module('@sap/cds', {
    defaultExport: {
      connect: {
        to: async (_name, options) => {
          await record({ kind: 'connect', model: options.embedding.model })
          return {
            options,
            run: async () => {
              const model = options.embedding.model
              await record({ kind: 'probe', model })
              if (process.env.CDS_MCP_TEST_QUERY_FAILURE) throw new Error('Query model load failed')
              const file = join(root, model.replaceAll('/', '--'))
              try {
                await fs.access(file)
              } catch {
                if (process.argv.includes('--offline')) throw new Error('Model was not prepared')
                await record({ kind: 'query-download', model })
                await fs.writeFile(file, 'prepared')
              }
              return [{ emb: '[1,0]' }]
            },
            disconnect: () => record({ kind: 'disconnect', model: options.embedding.model })
          }
        }
      }
    }
  })
  const load = async (kind, model, options) => {
    await record({ kind: `${kind}-start`, model, options })
    await new Promise((resolve) => setTimeout(resolve, 30))
    if (process.env.CDS_MCP_TEST_RERANK_FAILURE === kind) throw new Error(`${kind} load failed`)
    const dir = join(root, 'rerank', model.replaceAll('/', '--'))
    const files =
      kind === 'tokenizer'
        ? ['tokenizer.json', 'tokenizer_config.json']
        : [
            `model_${options.dtype}.onnx`,
            ...(options.use_external_data_format ? [`model_${options.dtype}.onnx_data`] : [])
          ]
    for (const name of files) {
      const file = join(dir, name)
      if (options?.local_files_only) {
        if ((await fs.readFile(file, 'utf8')) !== 'prepared')
          throw new Error(`Invalid local file: ${file}`)
      } else {
        await record({ kind: `${kind}-download`, model, file })
        await fs.mkdir(dir, { recursive: true })
        await fs.writeFile(file, 'prepared')
      }
    }
    await record({ kind: `${kind}-ready`, model })
  }
  mock.module('@huggingface/transformers', {
    namedExports: {
      AutoConfig: { from_pretrained: async () => ({ model_type: 'bert' }) },
      ModelRegistry: {
        get_file_metadata: async (model, file) => ({
          exists: await fs
            .access(join(root, 'rerank', model.replaceAll('/', '--'), file.replace('onnx/', '')))
            .then(
              () => true,
              () => false
            )
        }),
        get_model_files: async (_model, { dtype }) => [`onnx/model_${dtype}.onnx_data`]
      },
      AutoTokenizer: {
        from_pretrained: async (model, options) => {
          await load('tokenizer', model, options)
          return (queries) => ({ queries })
        }
      },
      AutoModelForSequenceClassification: {
        from_pretrained: async (model, options) => {
          await load('reranker', model, options)
          return async ({ queries }) => ({ logits: { tolist: () => queries.map(() => [1]) } })
        }
      }
    }
  })
  const { setEmbeddingsDir } = await import(process.env.CDS_MCP_TEST_CALCULATE_URL)
  setEmbeddingsDir(join(root, 'bundles'))
  mock.method(globalThis, 'fetch', async (url) => {
    await record({ kind: 'bundle-request', url: String(url) })
    if (process.env.CDS_MCP_TEST_BUNDLE_FAILURE) throw new Error('Bundle server unavailable')
    const meta = { dim: 2, count: 1, chunks: ['CDS associations'] }
    if (process.env.CDS_MCP_TEST_CORRUPT_BUNDLE) meta.count = 2
    if (!process.env.CDS_MCP_TEST_LEGACY_BUNDLE) meta.model = 'fixture/bundle-encoder'
    const json = Buffer.from(JSON.stringify(meta))
    const header = Buffer.alloc(4)
    header.writeUInt32BE(json.length)
    return new Response(
      Buffer.concat([header, json, Buffer.from(new Float32Array([1, 0]).buffer)]),
      {
        headers: { etag: 'W/"prepared"', 'x-embeddings-version': 'prepared' }
      }
    )
  })
}

export async function seedPreparationFixture() {
  const root = await mkdtemp(join(tmpdir(), 'cds-mcp-preparation-'))
  const script = `data:text/javascript,${encodeURIComponent(`await (${mockPreparationResources.toString()})()`)}`
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    CDS_MCP_MODEL: 'fixture/requested',
    CDS_MCP_OFFLINE: 'false',
    CDS_MCP_RERANK_ENABLED: 'false',
    CDS_MCP_TEST_PREPARATION_ROOT: root,
    CDS_MCP_TEST_CALCULATE_URL: new URL('../../lib/calculateEmbeddings.js', import.meta.url).href,
    NODE_OPTIONS: ''
  }
  delete env.CDS_MCP_OFFLINE_DIR
  return {
    root,
    run: (args, extraEnv = {}) =>
      runCliCommand(args, {
        env: { ...env, ...extraEnv },
        execArgv: [
          '--experimental-test-module-mocks',
          '--import',
          script,
          ...(args.includes('--offline') || extraEnv.CDS_MCP_OFFLINE === 'true'
            ? ['--import', networkGuardUrl]
            : [])
        ]
      }),
    events: async () =>
      (await readFile(join(root, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse),
    cleanup: () => rm(root, { recursive: true, force: true })
  }
}

export const TEST_CHUNKS = [
  'To create a new CAP project, run: cds init my-project. The cds init command scaffolds a minimal project.',
  'Use cds add hana to add HANA support. First run cds init to bootstrap the project structure.',
  'Enterprise messaging in CAP uses enterprise-messaging as the service binding kind in package.json under cds.requires.',
  'SAP Event Mesh (enterprise-messaging) enables async messaging between microservices in CAP applications.',
  'Define CDS entities: entity Books { key ID: Integer; title: String; author: Association to Authors; }',
  'Expose entities via services: service CatalogService { entity Books as projection on my.Books; }',
  'CQL SELECT statement syntax: SELECT from Books where title = :title order by title asc',
  'Register custom event handlers to add business logic to a CAP service.',
  'Register custom event handlers to add business logic to a CAP service.',
  'Register custom event handlers to add business logic to a CAP service.',
  'Provide localized texts for your model using i18n properties files.',
  'Provide localized texts for your model using i18n properties files.'
]

// Parallel metadata for TEST_CHUNKS: distinct labels for the runtime-specific
// duplicate trio so the surviving copy is identifiable; no label on the
// no-runtime duplicate pair to cover the label-free dedup path.
const _DEFAULT_METADATA = [
  { headingPath: 'Alpha > Init', source: 'https://example.test/docs/alpha#init' },
  { headingPath: 'Alpha > Init', source: 'https://example.test/docs/alpha#hana', label: 'node' },
  { headingPath: 'Beta > Messaging', source: 'https://example.test/docs/beta#em', label: 'node' },
  { headingPath: 'Beta > Messaging', source: 'https://example.test/docs/beta#mesh' },
  { headingPath: 'Gamma > Data', source: 'https://example.test/docs/gamma#entities' },
  { headingPath: 'Gamma > Data', source: 'https://example.test/docs/gamma#services' },
  { headingPath: 'Gamma > Query', source: 'https://example.test/docs/gamma#cql' },
  { headingPath: 'Delta > Dedup', source: 'https://example.test/docs/delta#dedup', label: 'node' },
  { headingPath: 'Delta > Dedup', source: 'https://example.test/docs/delta#dedup', label: 'java' },
  { headingPath: 'Delta > Dedup', source: 'https://example.test/docs/delta#dedup' },
  { headingPath: 'Epsilon > Generic', source: 'https://example.test/docs/epsilon#a' },
  { headingPath: 'Epsilon > Generic', source: 'https://example.test/docs/epsilon#b' }
]

export async function buildTestBundle({
  chunks = TEST_CHUNKS,
  metadata = chunks === TEST_CHUNKS ? _DEFAULT_METADATA : undefined
} = {}) {
  const { default: calculateEmbeddings, getActiveModel } =
    await import('../../lib/calculateEmbeddings.js')
  const vecs = []
  for (const chunk of chunks) vecs.push(await calculateEmbeddings(chunk))
  const dim = vecs[0].length
  const flat = new Float32Array(chunks.length * dim)
  for (let i = 0; i < vecs.length; i++) flat.set(vecs[i], i * dim)
  const meta = { dim, count: chunks.length, chunks, model: getActiveModel() }
  if (metadata) meta.metadata = metadata
  const metaBuf = Buffer.from(JSON.stringify(meta))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(metaBuf.length, 0)
  return Buffer.concat([header, metaBuf, Buffer.from(flat.buffer)])
}
