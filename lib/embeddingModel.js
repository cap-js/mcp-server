import fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { configuredBoolean } from './utils.js'

// Package data is the trust anchor, not a downloaded bundle or cache lock.
const approved = JSON.parse(
  readFileSync(new URL('./embedding-model-pins.json', import.meta.url), 'utf8')
)
export const MODEL_CACHE_ROOT = fileURLToPath(new URL('../', import.meta.url))

export function assertApprovedModel(model) {
  const descriptor = approved.find(({ repository }) => repository === model)
  if (!descriptor) {
    throw Object.assign(new Error(`Embedding model "${model}" has no packaged integrity pins`), {
      code: 'EMBEDDING_MODEL_UNAPPROVED'
    })
  }
  return descriptor
}

async function verifiedConfiguration(approved) {
  const model = approved.repository
  // Keep the dependency's internal provisioning API behind this adapter.
  const {
    getModelRoots,
    getModelDirectory,
    readModelLock,
    modelDescriptorDigest,
    verifyModelDirectory,
    provisionModel
  } = await import('@cap-js/ai/lib/vector_embedding/model-utils.js')
  const roots = getModelRoots(undefined, MODEL_CACHE_ROOT)
  let directory = roots[roots.length - 1]
  let modelDir
  for (const root of roots) {
    const candidate = getModelDirectory(root, model)
    const exists = await fs
      .lstat(candidate)
      .then(() => true)
      .catch((error) => {
        if (error.code === 'ENOENT') return false
        throw error
      })
    if (!exists) continue
    const locked = await readModelLock(candidate)
    if (modelDescriptorDigest(locked) !== modelDescriptorDigest(approved)) {
      throw new Error(`Embedding model lock does not match packaged pins in ${candidate}`)
    }
    // Reject corrupt installations. Do not let the provisioner silently repair them.
    await verifyModelDirectory(candidate, approved)
    directory = root
    modelDir = candidate
    break
  }
  if (!modelDir) {
    if (process.argv.includes('--offline') || configuredBoolean('CDS_MCP_OFFLINE')) {
      throw new Error(`Offline mode: pinned embedding model "${model}" is not installed`)
    }
    modelDir = getModelDirectory(directory, model)
    await provisionModel(approved, { directory: modelDir })
    await verifyModelDirectory(modelDir, approved)
  }
  // Explicit directory prevents AI from discovering or downloading another model.
  return { model, directory, offline: true }
}

const inFlightVerification = new Map()
export async function getVerifiedEmbeddingConfig(model) {
  const descriptor = assertApprovedModel(model)
  let verification = inFlightVerification.get(model)
  if (!verification) {
    verification = verifiedConfiguration(descriptor).finally(() => {
      inFlightVerification.delete(model)
    })
    inFlightVerification.set(model, verification)
  }
  return { ...(await verification) }
}
