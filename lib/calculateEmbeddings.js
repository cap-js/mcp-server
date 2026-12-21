import fs from 'fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'path'
import { fileURLToPath } from 'url'
import cds from '@sap/cds'
import { configuredNonEmptyString } from './utils.js'
import { DEFAULT_MODEL } from './api.js'
import { getVerifiedEmbeddingConfig } from './embeddingModel.js'
export { MODEL_CACHE_ROOT } from './embeddingModel.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const UNKNOWN_CDS_VERSION = 'latest'
export let DEFAULT_DIR = path.join(__dirname, '..', 'embeddings')
export function setEmbeddingsDir(dir) {
  DEFAULT_DIR = dir
}
export const DEFAULT_EMBEDDINGS_URL = `https://cap.cloud.sap/resources/embeddings`

let _activeModel = configuredNonEmptyString('CDS_MCP_MODEL', DEFAULT_MODEL)
export function setActiveModel(m) {
  _activeModel = m || DEFAULT_MODEL
}
export function getActiveModel() {
  return _activeModel
}
export function assertActiveModel(model) {
  if (typeof model !== 'string' || model !== _activeModel) {
    throw Object.assign(new Error(`Embedding bundle model must be "${_activeModel}"`), {
      code: 'EMBEDDINGS_MODEL_MISMATCH'
    })
  }
}
export function getActiveModelFolder() {
  return toDirName(_activeModel)
}
export function getActiveEmbeddingsDir() {
  return path.join(DEFAULT_DIR, getActiveModelFolder())
}

export function toDirName(model) {
  return model.replace(/\//g, '--')
}

async function connectEmbedDb(dbFile, model = _activeModel) {
  const config = {
    kind: 'sqlite',
    embedding: await getVerifiedEmbeddingConfig(model),
    impl: '@cap-js/ai/lib/sqlite/AISQLiteService.js',
    credentials: { url: dbFile ?? ':memory:' }
  }
  return cds.connect.to('embed-db', config)
}

// only for docs-resources embeddings creation
export async function createEmbeddings(
  id,
  chunks,
  canonicalChunks,
  { dir = DEFAULT_DIR, dbFile, metadata, capire, model = _activeModel } = {}
) {
  if (!chunks.length) throw new Error('No chunks to save')
  if (metadata !== undefined && metadata.length !== chunks.length)
    throw new Error('metadata length must match chunks length')
  if (canonicalChunks.length !== chunks.length)
    throw new Error('canonicalChunks length must match chunks length')

  const modelFolderName = toDirName(model)
  const versionFolder = capire?.commitId
  const outDir = versionFolder
    ? path.join(dir, modelFolderName, versionFolder)
    : path.join(dir, modelFolderName)
  if (dbFile) await fs.unlink(dbFile).catch(() => {})

  const db = await connectEmbedDb(dbFile, model)

  await db.run(`
    CREATE TABLE Docs (
      ID    TEXT PRIMARY KEY,
      chunk TEXT NOT NULL,
      emb   TEXT GENERATED ALWAYS AS (VECTOR_EMBEDDING(chunk, 'DOCUMENT')) STORED
    )
  `)

  const rows = chunks.map((c) => ({ ID: randomUUID(), chunk: c }))
  const values = rows.map(() => '(?, ?)').join(',')
  const params = rows.flatMap((r) => [r.ID, r.chunk])
  await db.run(`INSERT INTO Docs(ID, chunk) VALUES ${values}`, params)

  const stored = await db.run('SELECT chunk, emb FROM Docs ORDER BY rowid')
  await db.disconnect()

  const dim = JSON.parse(stored[0].emb).length
  const flat = new Float32Array(stored.length * dim)
  stored.forEach((r, i) => {
    flat.set(JSON.parse(r.emb), i * dim)
  })

  await fs.mkdir(outDir, { recursive: true })
  const binPath = path.join(outDir, `${id}.bin`)
  const jsonPath = path.join(outDir, `${id}.json`)
  await fs.unlink(binPath).catch(() => {})
  await fs.unlink(jsonPath).catch(() => {})
  await fs.writeFile(binPath, Buffer.from(flat.buffer))
  const json = {
    dim,
    count: stored.length,
    model,
    createdAt: new Date().toISOString(),
    chunks: canonicalChunks
  }
  if (capire !== undefined) json.capire = capire
  if (metadata !== undefined) json.metadata = metadata
  await fs.writeFile(jsonPath, JSON.stringify(json, null, 2))

  return { dim, count: stored.length, outDir, modelFolderName }
}

let queryDb = null

export async function getQueryDb(model) {
  const wanted = model ?? _activeModel
  assertActiveModel(wanted)
  if (queryDb) {
    const currModel = queryDb.options?.embedding?.model
    if (currModel === wanted) return queryDb
    await queryDb.disconnect()
  }
  queryDb = await connectEmbedDb(':memory:', wanted)
  return queryDb
}

export default async function calculateEmbeddings(text, model) {
  const db = await getQueryDb(model)
  const [row] = await db.run("SELECT VECTOR_EMBEDDING(?, 'QUERY', '') AS emb", [text])
  const vec = JSON.parse(row.emb)
  return Float32Array.from(vec)
}
