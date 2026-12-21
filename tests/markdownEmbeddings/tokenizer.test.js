import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it, mock } from 'node:test'
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import cds from '@sap/cds'

const utils = await import('@cap-js/ai/lib/vector_embedding/model-utils.js?original')
// Unit tests mock external AI/tokenizer boundaries, not the owned verification adapter.
const [approved] = JSON.parse(
  await readFile(new URL('../../lib/embedding-model-pins.json', import.meta.url), 'utf8')
)
const modelId = approved.repository
let modelDir, cacheRoot
let maxLength = 12
let documentPrompt = 'doc:'
const resolveModel = mock.fn(async () => ({
  modelDir,
  model: {
    maxLength,
    prompts: { document: documentPrompt },
    files: [
      { role: 'tokenizer', name: 'tokenizer.json' },
      { role: 'tokenizerConfig', name: 'tokenizer_config.json' }
    ]
  }
}))

const modelUtilsMock = mock.module('@cap-js/ai/lib/vector_embedding/model-utils.js', {
  namedExports: {
    ...utils,
    getModelRoots: () => [cacheRoot],
    readModelLock: async () => approved,
    verifyModelDirectory: async () => {},
    fileForRole: (model, role) => model.files.find((file) => file.role === role),
    loadTokenizerPackage: async () => ({
      Tokenizer: class {
        encode(text) {
          return { ids: [...text] }
        }
      }
    })
  }
})
const embeddingMock = mock.module('@cap-js/ai/lib/vector_embedding/embedding.js', {
  namedExports: {
    resolveEmbeddingModel: resolveModel,
    createTokenizerState: (_tokenizer, length) => ({
      maxLength: length,
      prefix: { ids: [1] },
      suffix: { ids: [2] }
    })
  }
})

const { createTokenMeasure } = await import('../../lib/capireEmbeddings/chunker/tokenizer.js')

before(async () => {
  cacheRoot = await mkdtemp(join(tmpdir(), 'mcp-tokenizer-'))
  modelDir = utils.getModelDirectory(cacheRoot, modelId)
  await mkdir(modelDir, { recursive: true })
  await writeFile(join(modelDir, 'tokenizer.json'), '{}')
  await writeFile(join(modelDir, 'tokenizer_config.json'), '{}')
})

after(async () => {
  modelUtilsMock.restore()
  embeddingMock.restore()
  await rm(cacheRoot, { recursive: true, force: true })
})
afterEach(() => {
  resolveModel.mock.resetCalls()
  maxLength = 12
  documentPrompt = 'doc:'
})

describe('generation tokenizer', () => {
  it('should resolve model artifacts using the SQLite inference configuration and caller root', async () => {
    const model = modelId

    await createTokenMeasure(model)

    assert.equal(resolveModel.mock.callCount(), 1)
    const [configuration, options] = resolveModel.mock.calls[0].arguments
    assert.equal(configuration.model, model)
    assert.equal(configuration.directory, cacheRoot)
    assert.equal(configuration.offline, true)
    assert.equal(options.root, cds.root)
  })

  it('should subtract special tokens and the document prompt from the content budget', async () => {
    const { measure, maxTokens } = await createTokenMeasure(modelId)

    assert.equal(measure('text'), 4)
    assert.equal(maxTokens, 6)
  })

  it('should reject a missing model before resolving artifacts', async () => {
    await assert.rejects(createTokenMeasure(), /modelId is required/)

    assert.equal(resolveModel.mock.callCount(), 0)
  })

  it('should reject a model whose overhead leaves no content budget', async () => {
    maxLength = 6

    await assert.rejects(createTokenMeasure(modelId), /no token budget/)
  })
})
