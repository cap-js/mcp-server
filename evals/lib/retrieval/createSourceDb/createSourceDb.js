import fs from 'fs/promises'
import cds from '@sap/cds'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runPipeline } from '../../../../lib/capireEmbeddings/chunker/pipeline.js'

const { INSERT, SELECT } = cds.ql
const DEFAULT_SRC = fileURLToPath(new URL('llms-full.txt', import.meta.url))

export async function createSourceDb({ text } = {}) {
  if (text === undefined) {
    try {
      text = await fs.readFile(DEFAULT_SRC, 'utf8')
    } catch (e) {
      const response = await fetch('https://cap.cloud.sap/docs/llms-full.txt')
      if (!response.ok)
        throw new Error(`fetch failed: ${response.status} ${response.statusText}`, { cause: e })
      text = await response.text()
    }
  }

  const config = {
    maxHeadingDepth: Infinity,
    minTokens: 0,
    maxTokens: Infinity,
    measure: () => 1
  }
  const chunks = runPipeline(text, {
    ...config,
    skipStages: ['mergeSections', 'filter'],
    preserveEmptySections: true
  })
  const entries = chunks.map((chunk) => ({
    ID: randomUUID(),
    headingPath: chunk.breadcrumb,
    source: chunk.source,
    title: chunk.heading,
    chunk: chunk.embeddingBody
  }))
  const model = await cds.load(fileURLToPath(new URL('./source-docs.cds', import.meta.url)))
  const sourceDb = await cds.connect.to({
    embedding: { model: 'sentence-transformers/all-MiniLM-L6-v2' },
    impl: '@cap-js/ai/lib/sqlite/AISQLiteService.js',
    kind: 'sqlite',
    credentials: { url: ':memory:' }
  })
  await cds.deploy(model).to(sourceDb)

  await sourceDb.run(INSERT.into('SourceDocs').entries(entries))
  const textSources = text
    .split('\n')
    .filter((l) => l.startsWith('> Source: /docs'))
    .map((l) => 'https://cap.cloud.sap' + l.slice('> Source: '.length).trim())

  const indexed = new Set(
    (await sourceDb.run(SELECT('source').from('SourceDocs'))).map((r) => r.source)
  )
  const missing = textSources.filter((s) => !indexed.has(s))
  // eslint-disable-next-line no-console
  if (missing.length) console.log(`${missing.length} sources not in source db`)

  return sourceDb
}

export const sourceDbRuntime = {
  createSourceDb
}
