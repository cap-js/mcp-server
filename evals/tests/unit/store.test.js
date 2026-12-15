import { it, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs/promises'
import path from 'path'
import os from 'os'
import { readRuns, appendRun, baselineRun } from '../../lib/store.js'
import { resolveConfig } from '../../lib/config.js'

const cfg = (dir) => resolveConfig({ output: { runsDir: dir, resultsName: 'result.jsonl' } })

describe('store', () => {
  let tmpDir
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'evals-store-'))
  })
  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('should return an empty array when the results file does not exist', async () => {
    const result = await readRuns(cfg(tmpDir))

    assert.deepEqual(result, [])
  })

  it('should derive the results path from merged output settings without mutating overrides', () => {
    const overrides = { output: { runsDir: tmpDir, resultsName: 'custom.jsonl' } }
    const original = structuredClone(overrides)
    const config = resolveConfig(overrides)

    assert.equal(config.output.resultsPath, path.join(tmpDir, 'custom.jsonl'))
    assert.deepEqual(overrides, original)
  })

  it('should rethrow errors that are not ENOENT', async () => {
    await fs.mkdir(cfg(tmpDir).output.resultsPath)

    await assert.rejects(() => readRuns(cfg(tmpDir)), /EISDIR/)
  })

  it('should sort reports once and select the oldest or pinned baseline', async () => {
    const config = cfg(tmpDir)
    const early = { run_id: '2026-07-30T10:00:00.001Z', aggregate: {} }
    const late = { run_id: '2026-07-30T10:00:00.005Z', aggregate: {} }
    await fs.writeFile(
      config.output.resultsPath,
      `${JSON.stringify(late)}\n\n${JSON.stringify(early)}\n`
    )
    const runs = await readRuns(config)

    assert.deepEqual(runs, [early, late])
    assert.equal(baselineRun(runs), runs[0])
    assert.equal(baselineRun(runs, late.run_id), runs[1])
    assert.equal(baselineRun(runs, 'missing'), null)
  })

  it('should insert an older report in order and retain the newest reports', async () => {
    const config = resolveConfig({ output: { runsDir: tmpDir, keepRuns: 2 } })
    const early = { run_id: '2026-07-30T10:00:00.001Z', aggregate: {} }
    const middle = { run_id: '2026-07-30T10:00:00.003Z', aggregate: {} }
    const late = { run_id: '2026-07-30T10:00:00.005Z', aggregate: {} }
    await appendRun(config, late)
    await appendRun(config, early)
    const result = await appendRun(config, middle)

    assert.deepEqual(await readRuns(config), [middle, late])
    assert.equal(result.path, config.output.resultsPath)
    assert.equal(result.total, 2)
  })

  describe('side-effects', () => {
    it('should not mutate the config object passed to readRuns', async () => {
      const config = cfg(tmpDir)
      const keysBefore = Object.keys(config)

      await readRuns(config)

      assert.deepEqual(Object.keys(config), keysBefore)
    })
  })
})
