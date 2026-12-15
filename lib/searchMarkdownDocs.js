import { createRequire } from 'node:module'
import { loadChunks, hybridSearch } from './embeddings.js'
import { rerank, getReranker, RERANK_ENABLED } from './rerank.js'
import {
  UNKNOWN_CDS_VERSION,
  DEFAULT_DIR,
  DEFAULT_EMBEDDINGS_URL,
  toDirName,
  getActiveModel,
  getActiveModelFolder,
  prepareQueryModel
} from './calculateEmbeddings.js'
import {
  configuredBoolean,
  configuredNonEmptyString,
  configuredPositiveInteger,
  isOffline
} from './utils.js'
import fs from 'fs/promises'
import { readFileSync } from 'fs'
import path from 'path'

const MAX_TIMEOUT_MILLISECONDS = 2_147_483_647

export const fetchTimeouts = {
  manifest: configuredPositiveInteger('CDS_MCP_MANIFEST_TIMEOUT', 15_000, {
    maximum: MAX_TIMEOUT_MILLISECONDS,
    unit: 'milliseconds'
  }),
  bundle: configuredPositiveInteger('CDS_MCP_DOWNLOAD_TIMEOUT', 30_000, {
    maximum: MAX_TIMEOUT_MILLISECONDS,
    unit: 'milliseconds'
  })
}

function etagPathFor(cdsVersion, modelFolder = getActiveModelFolder()) {
  return path.join(
    DEFAULT_DIR,
    modelFolder,
    'etags',
    cdsVersion || UNKNOWN_CDS_VERSION,
    'manifest.etag'
  )
}

function parseJavaCdsVersion(text) {
  // Maven property: <cds.services.version>4.9.0</cds.services.version>
  const prop = text.match(/<cds\.services\.version>([^<]+)<\/cds\.services\.version>/)
  if (prop) return prop[1]
  // Gradle: id 'com.sap.cds.cds-services-bom' version '4.9.0'
  const gradle = text.match(/com\.sap\.cds[^\s'"]*['"]?\s+version\s+['"]([^'"]+)['"]/)
  if (gradle) return gradle[1]
  return undefined
}

export function detectRuntime(cwd = process.cwd()) {
  // 1. Node — @sap/cds present in caller's module graph
  try {
    const requireProject = createRequire(path.join(cwd, 'package.json'))
    const projectCds = requireProject('@sap/cds')
    const runtime = projectCds.env['project-nature']
    if (runtime === 'nodejs') {
      return { runtime: 'node', cdsVersion: projectCds.version }
    }
  } catch {
    /* not a cds node project */
  }

  // 2. Java — check cwd + srv/ first, then walk up.
  const BUILD_FILES = ['pom.xml', 'srv/pom.xml', 'build.gradle', 'build.gradle.kts']
  let dir = cwd
  while (true) {
    for (const name of BUILD_FILES) {
      let text
      try {
        text = readFileSync(path.join(dir, name), 'utf8')
      } catch {
        continue
      }
      if (!/com\.sap\.cds/.test(text)) continue
      return { runtime: 'java', cdsVersion: parseJavaCdsVersion(text) }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  return { runtime: undefined, cdsVersion: undefined }
}

function getBundleUrl(runtime, cdsVersion) {
  const params = new URLSearchParams({ model: getActiveModelFolder() })
  if (runtime) params.set('runtime', runtime)
  if (cdsVersion) params.set('cds', cdsVersion)
  return `${DEFAULT_EMBEDDINGS_URL}/getEmbeddings?${params.toString()}`
}

async function checkFilesExist(jsonPath, binPath) {
  const [j, b] = await Promise.all([
    fs
      .access(jsonPath)
      .then(() => true)
      .catch(() => false),
    fs
      .access(binPath)
      .then(() => true)
      .catch(() => false)
  ])
  return j && b
}

function coerceVersion(str) {
  const m = str.match(/(\d+)\.(\d+)\.(\d+)/)
  return m ? [+m[1], +m[2], +m[3]] : null
}

function versionGt(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return false
}

export async function resolveLocalVersion() {
  // Try etag file for the detected cds version first — it records the exact
  // commitId the server resolved for this runtime/cds combo last time we downloaded.
  // Etag path is scoped by active model, so any finding here inherently matches.
  const activeModelFolder = getActiveModelFolder()
  const modelDir = path.join(DEFAULT_DIR, activeModelFolder)
  const modelEtagsRoot = path.join(modelDir, 'etags')
  const { cdsVersion } = detectRuntime()
  const etagPath = etagPathFor(cdsVersion, activeModelFolder)
  const cached = await fs
    .readFile(etagPath, 'utf-8')
    .then(JSON.parse)
    .catch(() => null)
  if (cached?.commitId) {
    const localDir = path.join(modelDir, cached.commitId)
    const ok = await checkFilesExist(
      path.join(localDir, 'code-chunks.json'),
      path.join(localDir, 'code-chunks.bin')
    )
    if (ok) {
      // stderr, never stdout: stdout is the MCP JSON-RPC transport.
      /* eslint-disable no-console */
      console.error(`Using: ${localDir}`)
      return { commitId: cached.commitId, localDir }
    }
  }

  // fallback: newest cds version with a matching etag under this model's etag root
  let bestCds = null
  let best = null
  try {
    const cdsVersionDirs = await fs.readdir(modelEtagsRoot, { withFileTypes: true })
    for (const d of cdsVersionDirs) {
      if (!d.isDirectory()) continue
      const coerced = coerceVersion(d.name)
      // Non-semver names allowed only for UNKNOWN_CDS_VERSION pseudo-dir
      // (used when runtime detection misses); treated as lowest priority.
      const isPseudo = !coerced && d.name === UNKNOWN_CDS_VERSION
      if (!coerced && !isPseudo) continue
      if (best && coerced && bestCds && !versionGt(coerced, bestCds)) continue
      if (best && isPseudo && bestCds) continue // any real version beats pseudo
      const ep = path.join(modelEtagsRoot, d.name, 'manifest.etag')
      try {
        const c = JSON.parse(await fs.readFile(ep, 'utf-8'))
        if (!c?.commitId) continue
        const localDir = path.join(modelDir, c.commitId)
        const ok = await checkFilesExist(
          path.join(localDir, 'code-chunks.json'),
          path.join(localDir, 'code-chunks.bin')
        )
        if (ok) {
          best = { commitId: c.commitId, localDir }
          bestCds = coerced
        }
      } catch {
        /* etag file missing or invalid — skip */
      }
    }
  } catch {
    /* per-model etag dir absent — skip */
  }
  if (best) {
    /* eslint-disable no-console */
    console.error(`Using: ${best.localDir}`)
    return best
  }

  // last-resort: newest embedding folder by mtime, across ALL model folders
  // under DEFAULT_DIR (query encoder auto-aligns via chunks.model in the bundle).
  try {
    const modelDirs = await fs.readdir(DEFAULT_DIR, { withFileTypes: true })
    let newestTime = -1
    let newestResult = null
    for (const m of modelDirs) {
      if (!m.isDirectory()) continue
      const modelPath = path.join(DEFAULT_DIR, m.name)
      let commitDirs
      try {
        commitDirs = await fs.readdir(modelPath, { withFileTypes: true })
      } catch {
        continue
      }
      for (const d of commitDirs) {
        if (!d.isDirectory() || d.name === 'etags') continue
        const localDir = path.join(modelPath, d.name)
        const ok = await checkFilesExist(
          path.join(localDir, 'code-chunks.json'),
          path.join(localDir, 'code-chunks.bin')
        )
        if (!ok) continue
        const stat = await fs.stat(localDir).catch(() => null)
        if (!stat) continue
        const t = stat.mtimeMs
        if (t > newestTime) {
          newestTime = t
          newestResult = { commitId: d.name, localDir }
        }
      }
    }
    if (newestResult) {
      /* eslint-disable no-console */
      console.error(`Using: ${newestResult.localDir}`)
      return newestResult
    }
  } catch {
    /* embeddings dir unreadable — fall through */
  }
  return null
}

async function listAvailableModels() {
  try {
    const resp = await fetch(`${DEFAULT_EMBEDDINGS_URL}/manifest.json`, {
      signal: AbortSignal.timeout(fetchTimeouts.manifest)
    })
    if (!resp.ok) return null
    const manifest = await resp.json()
    return Object.entries(manifest).map(([_key, entry]) => entry[0].model)
  } catch {
    return null
  }
}

async function _downloadEmbeddings() {
  const activeModel = getActiveModel()
  const { runtime, cdsVersion } = detectRuntime()
  const etagPath = etagPathFor(cdsVersion)
  const cached = await fs
    .readFile(etagPath, 'utf-8')
    .then(JSON.parse)
    .catch(() => null)

  const ONE_DAY_MS = 86_400_000
  if (
    cached?.lastChecked &&
    cached?.commitId &&
    cached.runtime === runtime &&
    Date.now() - cached.lastChecked < ONE_DAY_MS
  ) {
    const localDir = path.join(
      path.join(DEFAULT_DIR, toDirName(cached.model ?? activeModel)),
      cached.commitId
    )
    const ok = await checkFilesExist(
      path.join(localDir, 'code-chunks.json'),
      path.join(localDir, 'code-chunks.bin')
    )
    if (ok) return { updated: false, commitId: cached.commitId, localDir }
  }

  // Blank Cache-Control/Pragma: undici's fetch auto-adds `no-cache`, which
  // trips Express `req.fresh` server-side and forces a 200 even when ETag matches.
  const headers = cached?.etag
    ? { 'If-None-Match': cached.etag.trim(), 'Cache-Control': '', Pragma: '' }
    : {}

  const fallbackToLocalVersion = async (networkError) => {
    console.error(
      `Embeddings server not available (${networkError.message})\nFalling back to local version`
    )
    const local = await resolveLocalVersion()
    if (local) return { updated: false, commitId: local.commitId, localDir: local.localDir }
    throw new Error('Offline mode: no local embeddings version found under ' + DEFAULT_DIR, {
      cause: networkError
    })
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => {
    const error = new Error('The operation was aborted due to timeout')
    error.name = 'TimeoutError'
    controller.abort(error)
  }, fetchTimeouts.bundle)
  timeout.unref?.()
  let resp
  try {
    resp = await fetch(getBundleUrl(runtime, cdsVersion), { headers, signal: controller.signal })
  } catch (networkError) {
    return fallbackToLocalVersion(networkError)
  } finally {
    // fetch() resolved: response headers arrived, so do not abort the body download.
    clearTimeout(timeout)
  }

  const isNonOk = resp.status !== 304 && !resp.ok
  let model =
    (resp.status === 304 ? cached.model : resp.headers.get('x-embeddings-model')) ?? activeModel

  if (isNonOk || model !== activeModel) {
    const available = await listAvailableModels()
    const suffix = available?.length ? `\nAvailable models:\n  ${available.join('\n  ')}` : ''
    if (isNonOk) {
      let detail = ''
      try {
        detail = (await resp.json()).detail ?? ''
      } catch {
        /* body unreadable — ignore */
      }
      throw new Error(
        `Failed to fetch bundle: ${resp.status}${detail ? ` – ${detail}` : ` ${resp.statusText}`}${suffix}`
      )
    }
    throw new Error(`Requested model "${activeModel}" not found.${suffix}`)
  }

  const embeddingsDir = path.join(DEFAULT_DIR, toDirName(model))

  if (resp.status === 304) {
    // Manifest unchanged for this cds version. Use the commit id we
    // stored alongside the etag — that's the exact version the server would
    // resolve for these query params. Newest-local can differ on cds
    // downgrade or when multiple cds versions share the cache.
    const commitId = cached?.commitId
    if (!commitId)
      throw new Error(`Bundle 304 but no commitId in ${etagPath}; delete to force refetch`)
    const localDir = path.join(embeddingsDir, commitId)
    const ok = await checkFilesExist(
      path.join(localDir, 'code-chunks.json'),
      path.join(localDir, 'code-chunks.bin')
    )
    if (!ok)
      throw new Error(
        `Bundle 304 but local dir ${localDir} missing files; delete ${etagPath} to force refetch`
      )
    await fs.mkdir(path.dirname(etagPath), { recursive: true })
    await fs
      .writeFile(etagPath, JSON.stringify({ ...cached, runtime, lastChecked: Date.now() }))
      .catch(() => {})
    return { updated: false, commitId, localDir }
  }

  const commitId = resp.headers.get('x-embeddings-version')
  if (!commitId) throw new Error('Bundle response missing X-Embeddings-Version header')
  const newEtag = resp.headers.get('etag')

  // Binary frame: [4-byte BE meta length][meta JSON bytes][bin bytes].
  let buf
  try {
    buf = Buffer.from(await resp.arrayBuffer())
  } catch (networkError) {
    return fallbackToLocalVersion(networkError)
  }
  if (buf.length < 4) throw new Error('Bundle response too short')
  const metaLen = buf.readUInt32BE(0)
  if (metaLen > buf.length - 4) throw new Error('Bundle framing: metaLen exceeds available bytes')
  if (metaLen === buf.length - 4) throw new Error('Bundle framing: metaLen leaves empty bin')
  const metaBytes = buf.subarray(4, 4 + metaLen)
  const binBytes = buf.subarray(4 + metaLen)

  const localDir = path.join(embeddingsDir, commitId)
  await fs.mkdir(localDir, { recursive: true })
  const jsonPath = path.join(localDir, 'code-chunks.json')
  const binPath = path.join(localDir, 'code-chunks.bin')
  const tempJsonPath = jsonPath + '.tmp'
  const tempBinPath = binPath + '.tmp'

  try {
    await fs.writeFile(tempJsonPath, metaBytes)
    await fs.writeFile(tempBinPath, binBytes)
    await fs.rename(tempJsonPath, jsonPath)
    await fs.rename(tempBinPath, binPath)
  } catch (writeError) {
    await fs.unlink(tempJsonPath).catch(() => {})
    await fs.unlink(tempBinPath).catch(() => {})
    throw writeError
  }

  if (newEtag) {
    await fs.mkdir(path.dirname(etagPath), { recursive: true })
    await fs
      .writeFile(
        etagPath,
        JSON.stringify({ etag: newEtag, commitId, model, runtime, lastChecked: Date.now() })
      )
      .catch(() => {})
  }

  return { updated: true, commitId, localDir }
}

let inFlightDownload = null
export function downloadEmbeddings() {
  if (inFlightDownload) return inFlightDownload
  inFlightDownload = _downloadEmbeddings().finally(() => {
    inFlightDownload = null
  })
  return inFlightDownload
}

export async function prepareSearchResources() {
  const result = await downloadEmbeddings()
  const chunks = await loadChunks('code-chunks', result.localDir)
  // Older bundles can omit the model, as in the normal search path.
  await prepareQueryModel(chunks.model)
  if (RERANK_ENABLED) await getReranker()
  return result
}

const offline = isOffline()
const RERANK_OVER_RETRIEVE = 5

let offlineResolved = null
async function offlineSetup() {
  const overrideDir = configuredNonEmptyString('CDS_MCP_OFFLINE_DIR')
  if (overrideDir)
    return { updated: false, offline: true, localDir: overrideDir, preserveFiles: true }
  if (offlineResolved) return offlineResolved
  const local = await resolveLocalVersion()
  if (!local)
    throw offlineDocumentationError(DEFAULT_DIR, new Error('No local embeddings version found'))
  offlineResolved = {
    updated: false,
    commitId: local.commitId,
    offline: true,
    localDir: local.localDir
  }
  return offlineResolved
}

function offlineDocumentationError(dir, cause) {
  const overrideHint =
    process.env.CDS_MCP_OFFLINE_DIR !== undefined
      ? ' Correct CDS_MCP_OFFLINE_DIR to contain valid code-chunks.json and code-chunks.bin files.'
      : ''
  return new Error(
    `Cannot load locally cached embeddings from "${dir}". Offline mode prevents downloading or repairing embeddings. ${cause.message}${overrideHint} Disable offline mode and run cds-mcp --download --model ${JSON.stringify(getActiveModel())}.`,
    { cause }
  )
}

let downloadPromise = null
const preparing =
  process.argv.includes('--download') || process.argv.includes('--download-embeddings')
if (!offline && !preparing) {
  downloadPromise = downloadEmbeddings()
  downloadPromise.catch(() => {}) // still fails when awaited by callers; only silences the module-load noise
  if (RERANK_ENABLED) getReranker().catch(() => {})
}

export function dedupByContent(ranked, limit) {
  const seen = new Set()
  const result = []
  for (const r of ranked) {
    if (seen.has(r.content)) continue
    seen.add(r.content)
    result.push(r)
    if (result.length >= limit) break
  }
  return result
}

export function formatResult(r) {
  const meta = { ...r.meta }
  const header = Object.entries(meta)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n')
  return header ? `${header}\n\n${r.content}` : r.content
}

export default async function searchMarkdownDocs(query, maxResults = 5) {
  const cap = configuredPositiveInteger('CDS_MCP_MAX_RESULTS', undefined)
  if (cap !== undefined) maxResults = Math.min(maxResults, cap)

  let respDownload
  if (offline) respDownload = await offlineSetup()
  else if (downloadPromise) respDownload = await downloadPromise

  // Filter the chunks by the project runtime (node/java) by default. Set
  // CDS_MCP_GENERIC_EMBEDDINGS=true to skip the filter and keep all runtimes.
  const genericEmbeddings = configuredBoolean('CDS_MCP_GENERIC_EMBEDDINGS')
  const runtime = genericEmbeddings ? undefined : detectRuntime().runtime

  async function searchWithRetry(versionDir, retryCount = 0) {
    try {
      let chunks
      try {
        chunks = await loadChunks('code-chunks', versionDir, {
          deleteCorrupted: !offline && !respDownload.preserveFiles
        })
      } catch (cause) {
        if (offline) throw offlineDocumentationError(versionDir, cause)
        throw cause
      }
      const allRanked = await hybridSearch(query, chunks, { runtime })
      const maxCand = RERANK_ENABLED ? maxResults * RERANK_OVER_RETRIEVE : maxResults
      const ranked = dedupByContent(allRanked, maxCand)
      let results = ranked
      if (RERANK_ENABLED) {
        try {
          results = await rerank(query, ranked, maxResults)
        } catch (cause) {
          if (offline)
            throw new Error(
              `${cause.message}\nFor this search, use --model ${JSON.stringify(chunks.model ?? getActiveModel())} for online preparation.`,
              { cause }
            )
          throw cause
        }
      }
      return results.map(formatResult).join('\n---\n')
    } catch (error) {
      if (error.code === 'EMBEDDINGS_CORRUPTED' && retryCount < 2) {
        if (offline) throw error
        downloadPromise = downloadEmbeddings()
        const { localDir: newDir } = await downloadPromise
        return searchWithRetry(newDir, retryCount + 1)
      }

      throw error
    }
  }

  return searchWithRetry(respDownload?.localDir)
}
