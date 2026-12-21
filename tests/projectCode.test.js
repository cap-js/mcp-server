import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { detectRuntime } from '../lib/searchMarkdownDocs.js'

// The server runs inside whatever workspace the editor opened, which may be untrusted (cloned PR, sample,
// dependency). Neither startup nor the server's own cds usage may run code from it.

const packageRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const cdsEntry = createRequire(import.meta.url).resolve('@sap/cds')
const projects = []
afterEach(() => Promise.all(projects.splice(0).map((p) => rm(p, { recursive: true, force: true }))))

async function createProject(files) {
  const project = await mkdtemp(path.join(os.tmpdir(), 'cds-mcp-project-code-'))
  projects.push(project)
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(project, file)), { recursive: true })
    await writeFile(
      path.join(project, file),
      typeof content === 'function' ? content(project) : content
    )
  }
  return project
}

const marker = (project) => path.join(project, 'ran')
const writeMarker = (project) =>
  `require('node:fs').writeFileSync(${JSON.stringify(marker(project))}, ''); module.exports = {}`

describe('detectRuntime', () => {
  test("reads the project's @sap/cds version without loading it", async () => {
    const project = await createProject({
      'package.json': '{}',
      'node_modules/@sap/cds/package.json': JSON.stringify({ name: '@sap/cds', version: '9.8.7' }),
      'node_modules/@sap/cds/index.js': writeMarker,
      '.cdsrc.js': writeMarker
    })

    assert.deepEqual(detectRuntime(project), { runtime: 'node', cdsVersion: '9.8.7' })
    assert(!fs.existsSync(marker(project)))
  })

  test('finds @sap/cds installed in a parent folder, as Node would', async () => {
    const workspace = await createProject({
      'node_modules/@sap/cds/package.json': JSON.stringify({ name: '@sap/cds', version: '9.1.2' })
    })
    const project = path.join(workspace, 'apps', 'bookshop')
    await mkdir(project, { recursive: true })

    assert.deepEqual(detectRuntime(project), { runtime: 'node', cdsVersion: '9.1.2' })
  })

  test('treats a project with a pom.xml in its srv folder as Java, like cds.env does', async () => {
    const project = await createProject({
      'package.json': '{}',
      'node_modules/@sap/cds/package.json': JSON.stringify({ name: '@sap/cds', version: '9.0.0' }),
      'srv/pom.xml':
        '<project><cds.services.version>4.1.0</cds.services.version>com.sap.cds</project>'
    })

    assert.deepEqual(detectRuntime(project), { runtime: 'java', cdsVersion: '4.1.0' })
  })

  test('reports no runtime when @sap/cds is not installed', async () => {
    const project = await createProject({ 'package.json': '{}' })

    assert.deepEqual(detectRuntime(project), { runtime: undefined, cdsVersion: undefined })
  })
})

describe('server cds', () => {
  test("never loads configuration or service implementations from the server's cwd", async () => {
    const project = await createProject({
      '.cdsrc.js': writeMarker,
      '.cdsrc.json.js': writeMarker,
      '.env': 'CDS_FROM_PROJECT=true'
    })
    // Mirrors index.js, which imports run.js before any other cds-using module.
    const script = `
      await import(${JSON.stringify(pathToFileURL(path.join(packageRoot, 'lib/run.js')).href)})
      const { default: cds } = await import(${JSON.stringify(pathToFileURL(cdsEntry).href)})
      cds.requires.db
      console.log(JSON.stringify({ root: cds.root, sources: cds.env._sources, env: process.env.CDS_FROM_PROJECT }))
    `
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', script],
      { cwd: project }
    )
    const result = JSON.parse(stdout.trim().split('\n').at(-1))

    assert.equal(result.root, packageRoot)
    assert.equal(result.env, undefined)
    assert(!result.sources.some((source) => source.startsWith(fs.realpathSync(project))))
    assert(!fs.existsSync(marker(project)))
  })
})
