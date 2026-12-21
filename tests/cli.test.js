// CLI test for cds-mcp command-line usage
import assert from 'node:assert'
import { test, describe, before, after } from 'node:test'
import { spawn } from 'node:child_process'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import fs from 'fs/promises'
import os from 'os'
import { seedCliTestBundle, runCliCommand } from './helpers/test-bundle.js'
const TEST_COMMIT_ID = '__test_bundle__'

const sampleProjectPath = join(dirname(fileURLToPath(import.meta.url)), 'sample')
const cdsMcpPath = join(dirname(fileURLToPath(import.meta.url)), '../index.js')

let ctx

before(async () => {
  ctx = await seedCliTestBundle()
})

after(async () => {
  await ctx.cleanup()
  // Release the fixture's inference runtime before native process teardown.
  const { getQueryDb } = await import('../lib/calculateEmbeddings.js')
  await (await getQueryDb()).disconnect()
})

describe('CLI usage', () => {
  test('search_model returns matching definitions for a project path', async () => {
    const result = await runCliCommand(['search_model', sampleProjectPath, 'Books', 'entity'])

    assert.equal(result.code, 0, 'Command should exit with code 0')
    assert(result.stdout.length > 0, 'Should produce output')

    const output = JSON.parse(result.stdout)
    assert(Array.isArray(output), 'Output should be an array')
    assert(output.length > 0, 'Should find at least one result')
    assert(output[0].name, 'Result should have a name property')
  })

  test('search_model accepts an explicit project path outside the CLI working directory', async () => {
    const result = await runCliCommand(
      ['--offline', 'search_model', sampleProjectPath, 'Books', 'entity'],
      {
        cwd: os.tmpdir()
      }
    )

    assert.equal(result.code, 0, 'Command should exit with code 0')
    assert.equal(JSON.parse(result.stdout)[0].name, 'AdminService.Books')
  })

  test('search_model accepts sibling model imports for an explicitly trusted CLI project', async (t) => {
    const monorepo = await fs.mkdtemp(join(os.tmpdir(), 'cds-mcp-cli-monorepo-'))
    const cwd = await fs.mkdtemp(join(os.tmpdir(), 'cds-mcp-cli-cwd-'))
    t.after(() =>
      Promise.all([
        fs.rm(monorepo, { recursive: true, force: true }),
        fs.rm(cwd, { recursive: true, force: true })
      ])
    )
    const project = join(monorepo, 'app')
    await Promise.all([
      fs.mkdir(join(project, 'srv'), { recursive: true }),
      fs.mkdir(join(monorepo, 'shared'))
    ])
    await fs.writeFile(
      join(monorepo, 'shared', 'model.cds'),
      'entity SharedBooks { key ID: Integer; }'
    )
    await fs.writeFile(
      join(project, 'srv', 'service.cds'),
      "using { SharedBooks } from '../../shared/model'; service MonorepoService { entity Books as projection on SharedBooks; }"
    )

    const result = await runCliCommand(
      ['--offline', 'search_model', project, 'SharedBooks', 'entity'],
      { cwd }
    )

    assert.equal(result.code, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout)[0].name, 'SharedBooks')
  })

  test('search_docs returns document chunks separated by --- for a query', async () => {
    const result = await runCliCommand(['search_docs', 'select statement'], {
      env: {
        ...process.env,
        CDS_MCP_TEST_BUNDLE_PATH: ctx.bundlePath,
        CDS_MCP_TEST_BUNDLE_VERSION: TEST_COMMIT_ID,
        NODE_OPTIONS: `--import "${ctx.mockScriptUrl}"`
      }
    })

    assert.equal(result.code, 0, 'Command should exit with code 0')
    assert(result.stdout.length > 0, 'Should produce output')
    assert(typeof result.stdout === 'string', 'Output should be a string')
    assert(result.stdout.includes('---'), 'Output should contain document separators')
  })

  test('search_docs produces no output on stderr', async () => {
    const result = await runCliCommand(['search_docs', 'select statement'], {
      env: {
        ...process.env,
        CDS_MCP_TEST_BUNDLE_PATH: ctx.bundlePath,
        CDS_MCP_TEST_BUNDLE_VERSION: TEST_COMMIT_ID,
        NODE_OPTIONS: `--import "${ctx.mockScriptUrl}"`
      }
    })

    assert.equal(result.code, 0, 'Command should exit with code 0')
    assert.equal(result.stderr, '', `Expected no stderr output, got: ${result.stderr}`)
    const lines = result.stdout.split('\n')
    assert.equal(
      lines[0].includes('headingPath:'),
      true,
      'stdout should start with output and nothing else'
    )
  })

  test('invalid tool name shows error', async () => {
    const result = await runCliCommand(['invalid_tool', 'arg1'])

    assert.equal(result.code, 1, 'Command should exit with code 1')
    assert(
      result.stderr.includes("Tool 'invalid_tool' not found"),
      'Should show tool not found error'
    )
    assert(result.stderr.includes('Available tools:'), 'Should list available tools')
  })

  test('--help shows usage information', async () => {
    const result = await runCliCommand(['--help'])

    assert.equal(result.code, 0, 'Command should exit with code 0')
    assert(result.stdout.includes('Usage: cds-mcp'), 'Should show usage line')
    assert(result.stdout.includes('--help'), 'Should list --help option')
    assert(result.stdout.includes('search_model'), 'Should list search_model tool')
    assert(result.stdout.includes('createCapireEmbeddings'), 'Should list embedding command')
  })

  test('createCapireEmbeddings rejects unknown generation flags', async () => {
    const result = await runCliCommand(['createCapireEmbeddings', '--foo'])

    assert.equal(result.code, 1)
    assert(result.stderr.includes("Unknown option '--foo'"), result.stderr)
    assert(!result.stderr.includes('Usage: cds-mcp'), 'Should use the generation argument parser')
  })

  for (const flag of ['--offline', '--download']) {
    test(`createCapireEmbeddings rejects ${flag}`, async () => {
      const result = await runCliCommand(['createCapireEmbeddings', flag])
      assert.equal(result.code, 1)
      assert(result.stderr.includes(`Unknown option '${flag}'`), result.stderr)
    })
  }

  test('createCapireEmbeddings rejects positional input', async () => {
    const result = await runCliCommand(['createCapireEmbeddings', 'input.md'])
    assert.equal(result.code, 1)
    assert(result.stderr.includes('Unexpected argument'), result.stderr)
  })

  test('server commands reject generation-only flags', async () => {
    const result = await runCliCommand(['search_docs', 'query', '--min-tokens', '0'])
    assert.equal(result.code, 1)
    assert(result.stderr.includes('Usage: cds-mcp'), result.stderr)
  })

  test('createCapireEmbeddings reports input errors', async (t) => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'cds-mcp-cli-input-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const input = join(root, 'empty.md')
    await fs.writeFile(input, '')

    const result = await runCliCommand([
      'createCapireEmbeddings',
      '--model',
      'fixture/custom-model',
      '--input',
      input
    ])

    assert.equal(result.code, 1)
    assert(result.stderr.includes('Markdown text is required'), result.stderr)
  })

  test('createCapireEmbeddings rejects invalid publication metadata before generation', async (t) => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'cds-mcp-metadata-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const file = join(root, 'metadata.json')
    for (const [text, error] of [
      ['{', 'SyntaxError'],
      ['null', 'JSON object'],
      ['[]', 'JSON object'],
      ['{"commitId":"../outside"}', 'single directory name'],
      ['{"commitId":".."}', 'single directory name'],
      ['{"commitId":123}', 'single directory name']
    ]) {
      await fs.writeFile(file, text)
      for (const input of [text, file]) {
        const result = await runCliCommand(['createCapireEmbeddings', '--capireMetadata', input])
        assert.equal(result.code, 1)
        assert.equal(result.stdout, '')
        assert(result.stderr.includes(error), result.stderr)
      }
    }
    const missing = await runCliCommand([
      'createCapireEmbeddings',
      '--capireMetadata',
      join(root, 'missing.json')
    ])
    assert.equal(missing.code, 1)
    assert.equal(missing.stdout, '')
    assert(missing.stderr.includes('ENOENT'), missing.stderr)
  })

  test('--version shows version number', async () => {
    const result = await runCliCommand(['--version'])

    assert.equal(result.code, 0, 'Command should exit with code 0')
    assert(/^\d+\.\d+\.\d+/.test(result.stdout.trim()), 'Should print a semver version')
  })

  test('unknown flag shows help and exits with error', async () => {
    const result = await runCliCommand(['--foo'])

    assert.equal(result.code, 1, 'Command should exit with code 1')
    assert(result.stderr.includes('Usage: cds-mcp'), 'Should show usage in stderr')
  })

  test('--download rejects extra arguments', async () => {
    const result = await runCliCommand(['--download', '--help'])

    assert.equal(result.code, 1, 'Command should exit with code 1')
    assert(result.stderr.includes('must be the only argument'), 'Should show error message')
  })

  test('--download returns commitId info', async () => {
    const result = await runCliCommand(['--download'], {
      env: {
        ...process.env,
        CDS_MCP_TEST_BUNDLE_PATH: ctx.bundlePath,
        CDS_MCP_TEST_BUNDLE_VERSION: TEST_COMMIT_ID,
        NODE_OPTIONS: `--import "${ctx.mockScriptUrl}"`
      }
    })

    assert.equal(result.code, 0, 'Command should exit with code 0')
    const output = JSON.parse(result.stdout)
    assert(typeof output.commitId === 'string', 'Should return a commitId string')
    assert(typeof output.updated === 'boolean', 'Should return an updated boolean')
  })

  test('no arguments starts MCP server mode', async () => {
    let stderr = ''
    const child = spawn('node', [cdsMcpPath], { stdio: 'pipe' })
    child.stderr.on('data', (d) => {
      stderr += d
    })

    await new Promise((resolve) => setTimeout(resolve, 100))

    child.kill('SIGTERM')
    const exitCode = await new Promise((resolve) => child.on('close', resolve))

    assert(
      exitCode === 0 || exitCode === null,
      `server crashed on startup (code=${exitCode}): ${stderr}`
    )
  })

  test('--model flag rejects a model without packaged integrity pins before fetching', async () => {
    const altModel = 'test-org/test-model'
    const result = await runCliCommand(['--model', altModel, '--download'], {
      env: {
        ...process.env,
        NODE_OPTIONS:
          '--import "data:text/javascript,globalThis.fetch = () => { throw new Error(\'unexpected fetch\') }"'
      }
    })
    assert.equal(result.code, 1, result.stderr)
    assert.match(result.stderr, /has no packaged integrity pins/)
    assert.doesNotMatch(result.stderr, /unexpected fetch/)
  })

  for (const selector of ['--model', 'CDS_MCP_MODEL']) {
    test(`${selector} selects an approved alternate model for offline search`, async (t) => {
      const model = 'Xenova/all-MiniLM-L6-v2'
      const output = await fs.mkdtemp(join(os.tmpdir(), 'mcp-cli-approved-model-'))
      t.after(() => fs.rm(output, { recursive: true, force: true }))
      const { createEmbeddings } = await import('../lib/calculateEmbeddings.js')
      const chunks = ['The cds init command creates a CAP project.']
      const { outDir } = await createEmbeddings('code-chunks', chunks, chunks, {
        model,
        dir: output
      })
      const args = [
        '--offline',
        ...(selector === '--model' ? ['--model', model] : []),
        'search_docs',
        'CAP project'
      ]
      const result = await runCliCommand(args, {
        env: {
          ...process.env,
          CDS_MCP_MODEL: selector === 'CDS_MCP_MODEL' ? model : 'BAAI/bge-small-en-v1.5',
          CDS_MCP_OFFLINE_DIR: outDir,
          NODE_OPTIONS:
            '--import "data:text/javascript,globalThis.fetch = () => { throw new Error(\'unexpected fetch\') }"'
        }
      })
      assert.equal(result.code, 0, result.stderr)
      assert.match(result.stdout, /cds init command/)
      assert.doesNotMatch(result.stderr, /unexpected fetch/)
    })
  }

  test('CDS_MCP_MODEL env rejects a model without packaged integrity pins before fetching', async () => {
    const altModel = 'env-org/env-model'
    const result = await runCliCommand(['--download'], {
      env: {
        ...process.env,
        CDS_MCP_MODEL: altModel,
        NODE_OPTIONS:
          '--import "data:text/javascript,globalThis.fetch = () => { throw new Error(\'unexpected fetch\') }"'
      }
    })
    assert.equal(result.code, 1, result.stderr)
    assert.match(result.stderr, /has no packaged integrity pins/)
    assert.doesNotMatch(result.stderr, /unexpected fetch/)
  })
})
