/* eslint-disable no-console */
import path from 'path'
import fs from 'fs/promises'
import { resolveConfig } from './config.js'
import { buildReport } from './report.js'
import { validateGolden, preflight } from './golden.js'
import { appendRun, readRuns, baselineRun } from './store.js'
import { sourceDbRuntime } from './retrieval/createSourceDb/createSourceDb.js'
import {
  retrievalRuntime,
  retrieveAll,
  readCapireVersion,
  findEmbeddingDirs
} from './retrieval/retrieval.js'

export async function evaluate({
  sourceDb,
  golden,
  config,
  label = '',
  capire_version = 'unknown'
} = {}) {
  const cfg = resolveConfig(config)

  // Only compare against runs with the same evaluation dimensions (K + golden
  // set); a baseline from a different config makes deltas meaningless. A pinned
  // baselineRunId is a deliberate anchor, so it still resolves against all runs.
  const allRuns = await readRuns(cfg)
  const candidates = cfg.baselineRunId
    ? allRuns
    : allRuns.filter(
        (run) => run.config?.k === cfg.k && run.config?.golden_set === golden.golden_set
      )
  const baseline = baselineRun(candidates, cfg.baselineRunId)
  if (cfg.baselineRunId && !baseline) {
    console.error(
      `(note: pinned baseline "${cfg.baselineRunId}" not found in result.jsonl — this run has no baseline)`
    )
  }

  const retrieve = await retrievalRuntime.makeSearchDocsRunner(cfg.k, sourceDb)
  const perQuestionRaw = await retrieveAll(golden, retrieve)

  const runConfig = {
    capire_version,
    golden_set: golden.golden_set,
    golden_set_size: golden.questions.length,
    k: cfg.k,
    label
  }
  const report = buildReport({
    config: runConfig,
    perQuestionRaw,
    baseline,
    gates: cfg.gates
  })
  const run_id = new Date().toISOString()
  const full = { run_id, ...report }

  const { path: resultsFile, total } = await appendRun(cfg, full)
  const status =
    report.overall_status === 'fail' ? `FAIL (${report.gated_failures.join(', ')})` : 'PASS'
  console.error(
    `${status} — appended run ${run_id} → ${path.relative(process.cwd(), resultsFile)}; ${total} run(s) on file`
  )

  return {
    code: report.overall_status === 'fail' ? 1 : 0,
    report: full,
    resultsFile,
    perQuestionRaw
  }
}

// Entry point for `npm run evals`: sweep all embedding subdirs under
// cfg.embeddingsDir, then build the comparison report.
export async function evaluateAndCompare() {
  const cfg = resolveConfig()

  let golden
  try {
    golden = JSON.parse(await fs.readFile(cfg.goldenSet, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (!golden || !Array.isArray(golden.questions)) {
    console.error(`Golden set missing or malformed at ${cfg.goldenSet}`)
    return { code: 1 }
  }
  const problems = validateGolden(golden.questions)
  if (problems.length > 0) {
    console.error(
      `Golden set at ${cfg.goldenSet} has ${problems.length} problem(s): ${JSON.stringify(problems)}`
    )
    return { code: 1 }
  }

  const sourceDb = await sourceDbRuntime.createSourceDb()

  const stale = await preflight(golden.questions, sourceDb)
  if (stale.length > 0) {
    throw new Error(
      `${stale.length} golden doc id(s) not in source db:\n${[...new Set(stale.map((p) => p.doc_id))].map((id) => `  - ${id}`).join('\n')}`
    )
  }

  let code
  const dirs = await findEmbeddingDirs(cfg.embeddingsDir)
  if (!dirs.length) throw new Error(`No embedding dirs found under ${cfg.embeddingsDir}`)
  console.error(`Sweep: found ${dirs.length} embedding dir(s) under ${cfg.embeddingsDir}`)
  let worstCode = 0

  for (const dir of dirs) {
    const label = [cfg.label, ...path.relative(cfg.embeddingsDir, dir).split(path.sep)]
      .filter(Boolean)
      .join('/')
    console.error(`\n→ ${label}`)
    process.env.CDS_MCP_OFFLINE_DIR = dir
    const capire_version = await readCapireVersion(dir)
    const { code: c } = await evaluate({
      sourceDb,
      golden,
      label,
      capire_version
    })
    if (c > worstCode) worstCode = c
  }
  code = worstCode

  try {
    const { compare } = await import('./compare/compare.js')
    await compare()
  } catch (err) {
    console.error(`(compare step failed: ${err.message})`)
    if (code === 0) code = 1
  }

  return { code }
}
