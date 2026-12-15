#!/usr/bin/env node

import { emitWarning } from 'node:process'
process.emitWarning = (warning, ...args) => {
  if (typeof warning === 'string' && warning.includes('SQLite is an experimental feature')) return
  emitWarning(warning, ...args)
}

import { parseArgs } from 'node:util'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
import { isOffline } from './lib/utils.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

/* eslint-disable no-console */
const helpText = `Usage: cds-mcp [options] [tool] [args...]

Options:
  -h, --help                 Show this help message
  -v, --version              Show version number
      --download             Prepare embeddings, their query model, and the enabled reranker
      --download-embeddings  Alias for --download
      --offline              Use locally cached embeddings and local model files only
      --model <name>         Embedding model (e.g. org/model); default: BAAI/bge-small-en-v1.5

Environment variables:
  CDS_MCP_OFFLINE=true           Same as --offline
  CDS_MCP_OFFLINE_DIR=<path>     Folder containing code-chunks.json and code-chunks.bin; requires offline mode
  CDS_MCP_MODEL=<name>           Same as --model
  CDS_MCP_MANIFEST_TIMEOUT       Manifest request timeout in milliseconds (default: 15000)
  CDS_MCP_DOWNLOAD_TIMEOUT       Bundle response-header timeout in milliseconds (default: 30000)
  CDS_MCP_GENERIC_EMBEDDINGS=true  Search all runtimes (skip the detected-runtime filter)
  CDS_MCP_MAX_RESULTS            Upper limit on search_docs results (positive integer)
  CDS_MCP_RERANK_ENABLED=true    Rerank search_docs results with a local cross-encoder (default: false)
  CDS_MCP_RERANK_MODEL=<name>    Cross-encoder model for reranking (default: Xenova/ms-marco-MiniLM-L-6-v2)
  CDS_MCP_RERANK_DTYPE=<type>    Data type for the reranking model (default: q8; use fp32 if no model_quantized.onnx)
  CDS_MCP_RERANK_EXTERNAL_DATA   Set true for reranking models with external .onnx_data weight files
  CDS_MCP_RERANK_BATCH_SIZE      Results per reranking batch (positive integer, default: 1)

Tools:
  search_model <projectPath> [name] [kind] [topN] [namesOnly]
  search_docs <query> [maxResults]

Commands:
  createCapireEmbeddings [--model <name>] [--input <file>] [--output <directory>]
                        [--capireMetadata <json-or-file>] [--results <file>]
                        [--min-tokens <number>] [--max-heading-depth <number>]
                        Repeat --model to generate multiple models. Use --results to save JSON results.

Online preparation requires offline mode to be disabled. Neither download spelling
can be combined with --offline or CDS_MCP_OFFLINE=true.
Offline startup and search use locally cached embeddings and local query-model,
tokenizer, and enabled reranker files only. No runtime network requests occur.
Missing or invalid files fail without network repair.
Disable offline mode and run cds-mcp --download with the same reranker settings;
select the query encoder recorded in the chosen code-chunks.json with --model.
CDS_MCP_OFFLINE_DIR supplies locally cached embeddings only. Package-manager downloads before
cds-mcp starts (including npx downloads) are not covered by offline mode.`

const isEmbeddingCommand = process.argv[2] === 'createCapireEmbeddings'
let values, positionals
try {
  ;({ values, positionals } = parseArgs({
    args: process.argv.slice(isEmbeddingCommand ? 3 : 2),
    options: isEmbeddingCommand
      ? {
          input: { type: 'string' },
          output: { type: 'string' },
          model: { type: 'string', multiple: true },
          capireMetadata: { type: 'string' },
          results: { type: 'string' },
          'min-tokens': { type: 'string' },
          'max-heading-depth': { type: 'string' }
        }
      : {
          help: { type: 'boolean', short: 'h' },
          version: { type: 'boolean', short: 'v' },
          'download-embeddings': { type: 'boolean' },
          download: { type: 'boolean' },
          offline: { type: 'boolean' },
          model: { type: 'string' }
        },
    allowPositionals: !isEmbeddingCommand,
    strict: true
  }))
} catch (err) {
  if (isEmbeddingCommand) {
    process.stderr.write(`${err.stack}\n`)
  } else {
    console.error(helpText)
  }
  process.exit(1)
}

if (isEmbeddingCommand) {
  try {
    const chunkingConfig = { input: values.input }
    if (values['min-tokens'] !== undefined) chunkingConfig.minTokens = Number(values['min-tokens'])
    if (values['max-heading-depth'] !== undefined)
      chunkingConfig.maxHeadingDepth = Number(values['max-heading-depth'])
    let capireMetadata
    if (values.capireMetadata !== undefined) {
      try {
        capireMetadata = JSON.parse(values.capireMetadata)
      } catch (error) {
        // Malformed JSON objects and arrays are not file paths.
        const input = values.capireMetadata.trimStart()
        if (input.startsWith('{') || input.startsWith('[')) throw error
        capireMetadata = JSON.parse(await readFile(values.capireMetadata, 'utf8'))
      }
      if (!capireMetadata || typeof capireMetadata !== 'object' || Array.isArray(capireMetadata))
        throw new Error('--capireMetadata must contain a JSON object or name a file containing one')
      const { commitId } = capireMetadata
      if (
        commitId !== undefined &&
        (typeof commitId !== 'string' ||
          !commitId.trim() ||
          commitId === '.' ||
          commitId === '..' ||
          /[/\\]/.test(commitId))
      )
        throw new Error('metadata commitId must be a single directory name')
    }
    const { createCapireEmbeddings } = await import('./lib/api.js')
    const result = await createCapireEmbeddings(chunkingConfig, {
      model: values.model,
      output: values.output,
      capireMetadata
    })
    const json = `${JSON.stringify(Array.isArray(result) ? result : [result])}\n`
    if (values.results !== undefined) await writeFile(values.results, json, 'utf8')
    else process.stdout.write(json)
  } catch (err) {
    process.stderr.write(`${err.stack}\n`)
    process.exitCode = 1
  }
} else {
  let offline
  try {
    offline = isOffline()
    if (values.download || values['download-embeddings']) {
      if (offline)
        throw new Error(
          '--download cannot be used in offline mode. Disable --offline and CDS_MCP_OFFLINE for online preparation.'
        )
      const otherFlags = Object.entries(values).filter(
        ([k, v]) => v && k !== 'model' && k !== 'download' && k !== 'download-embeddings'
      )
      if (otherFlags.length > 0 || positionals.length > 0)
        throw new Error('--download must be the only argument (aside from --model)')
    }
  } catch (err) {
    process.stderr.write(`${err.message}\n`)
    process.exit(1)
  }

  // Set model BEFORE any import that triggers embeddings download side-effects.
  if (values.model !== undefined) process.env.CDS_MCP_MODEL = values.model

  // CDS interprets these names as mcp.offline and mcp.offline.dir, which conflict.
  // Keep the offline setting as a CLI flag before CDS reads the environment.
  if (process.env.CDS_MCP_OFFLINE_DIR !== undefined && offline) {
    if (!process.argv.includes('--offline')) process.argv.push('--offline')
    delete process.env.CDS_MCP_OFFLINE
  }

  const { default: run, runTool } = await import('./lib/run.js')
  const { prepareSearchResources } = await import('./lib/searchMarkdownDocs.js')

  if (values.download || values['download-embeddings']) {
    try {
      const result = await prepareSearchResources()
      console.log(JSON.stringify(result))
    } catch (err) {
      process.stderr.write(`${err.stack}\n`)
      process.exitCode = 1
    }
  } else if (values.help) {
    console.log(helpText)
  } else if (values.version) {
    const pkg = JSON.parse(await readFile(join(__dirname, 'package.json'), 'utf-8'))
    console.log(pkg.version)
  } else if (positionals.length > 0) {
    const [toolName, ...toolArgs] = positionals
    runTool(toolName, ...toolArgs)
  } else {
    run()
  }
}
