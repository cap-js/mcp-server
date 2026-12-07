import fs from 'fs/promises'

// Read reports in chronological order; an absent file means no runs yet.
export async function readRuns(cfg) {
  let text
  try {
    text = await fs.readFile(cfg.output.resultsPath, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
  const runs = []
  for (const [index, line] of text.split('\n').entries()) {
    const t = line.trim()
    if (!t) continue
    const parsed = JSON.parse(t)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.run_id !== 'string' ||
      typeof parsed.aggregate !== 'object' ||
      parsed.aggregate === null
    ) {
      throw new Error(`Invalid run report at ${cfg.output.resultsPath}:${index + 1}`)
    }
    runs.push(parsed)
  }
  return runs.toSorted((a, b) => a.run_id.localeCompare(b.run_id))
}

// Use the pinned run, or the oldest run when no baseline is pinned.
export function baselineRun(runs, pinnedId) {
  if (pinnedId) return runs.find((r) => r.run_id === pinnedId) || null
  return runs[0] || null
}

// Append one run, then cap the file to the most recent `keep` runs (keep < 0 =
// keep all). Rewrites the whole file so the cap is enforced deterministically.
export async function appendRun(cfg, report) {
  await fs.mkdir(cfg.output.runsDir, { recursive: true })
  const runs = await readRuns(cfg)
  const position = runs.findIndex((run) => run.run_id > report.run_id)
  runs.splice(position < 0 ? runs.length : position, 0, report)
  let kept = runs
  const keep = cfg.output.keepRuns
  if (keep >= 0 && kept.length > keep) {
    kept = kept.slice(kept.length - keep)
  }
  const body = kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : '')
  await fs.writeFile(cfg.output.resultsPath, body)
  return { path: cfg.output.resultsPath, total: kept.length }
}
