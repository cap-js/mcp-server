import {
  AutoTokenizer,
  AutoModelForSequenceClassification,
  AutoConfig,
  ModelRegistry
} from '@huggingface/transformers'
import {
  configuredBoolean,
  configuredNonEmptyString,
  configuredPositiveInteger,
  isOffline
} from './utils.js'

export const RERANK_ENABLED = configuredBoolean('CDS_MCP_RERANK_ENABLED')
const RERANK_MODEL = configuredNonEmptyString(
  'CDS_MCP_RERANK_MODEL',
  'Xenova/ms-marco-MiniLM-L-6-v2'
)
const RERANK_DTYPE = configuredNonEmptyString('CDS_MCP_RERANK_DTYPE', 'q8')
const RERANK_EXTERNAL_DATA = configuredBoolean('CDS_MCP_RERANK_EXTERNAL_DATA')
const RERANK_BATCH_SIZE = configuredPositiveInteger('CDS_MCP_RERANK_BATCH_SIZE', 1)

let _reranker = null

async function requireLocalFile(file, options) {
  const metadata = await ModelRegistry.get_file_metadata(RERANK_MODEL, file, options)
  if (!metadata.exists) throw new Error(`Missing local reranker file "${RERANK_MODEL}/${file}"`)
}

async function loadTokenizer(options) {
  // Transformers 4.3 tokenizer discovery does not forward local_files_only.
  // Check the discovery file first through its public local-only metadata API.
  if (options?.local_files_only) await requireLocalFile('tokenizer_config.json', options)
  return AutoTokenizer.from_pretrained(RERANK_MODEL, options)
}

async function loadModel(options) {
  if (options.local_files_only && RERANK_EXTERNAL_DATA) {
    // Missing external data currently rejects outside the Transformers loader's promise.
    // Validate those files first so the error follows our normal diagnostic path.
    const config = await AutoConfig.from_pretrained(RERANK_MODEL, options)
    const files = await ModelRegistry.get_model_files(RERANK_MODEL, {
      config: {
        ...config,
        'transformers.js_config': {
          ...config['transformers.js_config'],
          use_external_data_format: RERANK_EXTERNAL_DATA
        }
      },
      dtype: RERANK_DTYPE
    })
    for (const file of files.filter((file) => file.includes('.onnx_data')))
      await requireLocalFile(file, options)
  }
  return AutoModelForSequenceClassification.from_pretrained(RERANK_MODEL, options)
}

export async function getReranker() {
  if (!_reranker) {
    const offline = isOffline()
    const localOptions = offline ? { local_files_only: true } : undefined
    _reranker = Promise.all([
      loadTokenizer(localOptions),
      loadModel({
        dtype: RERANK_DTYPE,
        use_external_data_format: RERANK_EXTERNAL_DATA,
        ...localOptions
      })
    ]).catch((e) => {
      const recovery = offline
        ? `Offline mode prevents downloading or repairing model files. Disable offline mode and run cds-mcp --download with CDS_MCP_RERANK_ENABLED=true, CDS_MCP_RERANK_MODEL=${JSON.stringify(RERANK_MODEL)}, CDS_MCP_RERANK_DTYPE=${JSON.stringify(RERANK_DTYPE)}, and CDS_MCP_RERANK_EXTERNAL_DATA=${RERANK_EXTERNAL_DATA}. Select the query encoder with --model using the model recorded in the selected code-chunks.json (or the configured query model for a legacy bundle).\n`
        : ''
      throw new Error(
        `Failed to load reranker model "${RERANK_MODEL}". ${e.message}\n` +
          recovery +
          `The model must be a cross-encoder (sequence classification) with ONNX files and a model_type in config.json.\n` +
          `For models without model_quantized.onnx set CDS_MCP_RERANK_DTYPE=fp32 (default is q8).\n` +
          `For models with external weight files (.onnx_data) set CDS_MCP_RERANK_EXTERNAL_DATA=true.`,
        { cause: e }
      )
    })
  }
  return _reranker
}

export async function rerank(query, results, topK) {
  const [tokenizer, model] = await getReranker()
  const scores = []
  for (let i = 0; i < results.length; i += RERANK_BATCH_SIZE) {
    const batch = results.slice(i, i + RERANK_BATCH_SIZE)
    const features = tokenizer(
      batch.map(() => query),
      { text_pair: batch.map((r) => r.content), padding: true, truncation: true }
    )
    const { logits } = await model(features)
    scores.push(...logits.tolist().map((row) => row[0]))
  }
  return results
    .map((r, i) => ({ ...r, score: scores[i] }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
}
