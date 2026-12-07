import { it, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import cds from '@sap/cds'
import { resolveIds } from '../../lib/retrieval/ids.js'
import { createSourceDb } from '../../lib/retrieval/createSourceDb/createSourceDb.js'
import { preflight } from '../../lib/golden.js'

const SM = [
  { source: '/docs/get-started/', title: 'Getting Started', depth: 1 },
  { source: '/docs/get-started/#initial-setup', title: 'Initial Setup', depth: 2 },
  { source: '/docs/get-started/#nodejs-and-cds-dk', title: 'Node.js and _cds-dk_', depth: 3 }
]
const Q = { id: 'q1', question: 'test?' }

describe('ids', () => {
  it('should return one entry with the resolved id and original text for a single chunk', async () => {
    const text = '# Getting Started\n\nSource: /docs/get-started/\nbody'

    const result = await resolveIds([text], Q, SM)

    assert.equal(result.length, 1)
    assert.deepEqual(result[0].ids, ['/docs/get-started/'])
    assert.equal(result[0].text, text)
  })

  it('should resolve the id from a Source line that follows a blank line', async () => {
    const text = '# Section A\n\nSource: /docs/a\nmore'

    const result = await resolveIds([text], Q, [])

    assert.deepEqual(result[0].ids, ['/docs/a'])
  })

  it('should collect ids from all Source lines in a multi-section chunk', async () => {
    const text = [
      '# Getting Started',
      '',
      'Source: /docs/get-started/',
      'intro',
      '## Initial Setup',
      '',
      'Source: /docs/get-started/#initial-setup',
      'setup body'
    ].join('\n')

    const result = await resolveIds([text], Q, SM)

    assert.ok(result[0].ids.includes('/docs/get-started/'))
    assert.ok(result[0].ids.includes('/docs/get-started/#initial-setup'))
  })

  it('should return two entries for two independent chunks', async () => {
    const sm = [
      { source: '/a', title: 'A', depth: 1 },
      { source: '/b', title: 'B', depth: 1 }
    ]
    const c1 = '# A\n\nSource: /a\nbody'
    const c2 = '# B\n\nSource: /b\nbody'

    const result = await resolveIds([c1, c2], Q, sm)

    assert.equal(result.length, 2)
    assert.deepEqual(result[0].ids, ['/a'])
    assert.deepEqual(result[1].ids, ['/b'])
  })

  it('should return an empty array when given an empty chunks array', async () => {
    const result = await resolveIds([], Q, [])

    assert.deepEqual(result, [])
  })

  it('should throw "No IDs found" when text has a source prefix but no URL', async () => {
    await assert.rejects(() => resolveIds(['source: '], Q, []), { message: 'No IDs found' })
  })

  describe('with a source database built by the shared pipeline', () => {
    const source = (anchor) => `https://cap.cloud.sap/docs/fixtures/generation${anchor}`
    let sourceDb
    before(async () => {
      const text = await readFile(
        new URL('../../../tests/fixtures/embeddings-generation.txt', import.meta.url),
        'utf8'
      )
      sourceDb = await createSourceDb({
        text: `${text}

## Empty

> Source: /docs/fixtures/generation#empty

## Decoration

> Source: /docs/fixtures/generation#decoration

<br/>

## First copy

> Source: /docs/fixtures/generation#first-copy

Identical text remains indexed under both source anchors.

## Second copy

> Source: /docs/fixtures/generation#second-copy

Identical text remains indexed under both source anchors.

## Lookup

> Source: /docs/fixtures/generation#lookup-first

Configure the first lookup target with its own settings.

## Lookup

> Source: /docs/fixtures/generation#lookup-second

Configure the second lookup target with separate settings.
`
      })
    })
    after(async () => {
      await sourceDb?.disconnect()
    })

    it('should store deep heading metadata and separate runtime bodies', async () => {
      const { SELECT } = cds.ql
      const deep = await sourceDb.run(SELECT.from('SourceDocs').where({ source: source('#deep') }))
      assert.equal(deep.length, 1)
      assert.equal(deep[0].title, '###### Deep configuration')
      assert.equal(
        deep[0].headingPath,
        'Generation fixture > Runtime variants > Nested configuration > Further configuration > Advanced configuration'
      )
      assert.match(deep[0].chunk, /Deep configuration is folded/)
      assert.match(deep[0].ID, /^[\da-f-]{36}$/i)

      const runtimes = await sourceDb.run(
        SELECT.from('SourceDocs')
          .where({ source: source('#runtimes') })
          .orderBy('chunk')
      )
      assert.equal(runtimes.length, 2)
      assert.equal(runtimes.filter((row) => row.chunk.includes('Java configuration')).length, 1)
      assert.equal(runtimes.filter((row) => row.chunk.includes('Node.js configuration')).length, 1)
    })

    it('should retain empty, duplicate, and release sources for golden preflight', async () => {
      const expected = [
        source('#empty'),
        source('#decoration'),
        source('#first-copy'),
        source('#second-copy'),
        'https://cap.cloud.sap/docs/releases/fixture'
      ]
      const missing = await preflight([{ ...Q, relevant_doc_ids: expected }], sourceDb)
      assert.deepEqual(missing, [])
      const rows = await sourceDb.run(
        cds.ql.SELECT.from('SourceDocs').where({ source: source('#decoration') })
      )
      assert.equal(rows.length, 1)
      assert.equal(rows[0].chunk, '')
    })

    it('should resolve a legacy heading-only chunk by its stored title', async () => {
      const result = await resolveIds(['## Empty'], Q, sourceDb)
      assert.equal(result.length, 1)
      assert.deepEqual(result[0].ids, [source('#empty')])
    })

    it('should select missing question/source pairs including stale OR-group alternates', async () => {
      const missing = source("#missing'quoted")
      const questions = [
        { id: 'q1', relevant_doc_ids: [source('#empty'), missing] },
        { id: 'q2', relevant_doc_ids: [[source('#deep'), missing]] }
      ]
      const original = structuredClone(questions)

      const result = await preflight(questions, sourceDb)

      assert.equal(result.length, 2)
      assert.equal(result[0].question, 'q1')
      assert.equal(result[0].doc_id, missing)
      assert.equal(result[1].question, 'q2')
      assert.equal(result[1].doc_id, missing)
      assert.deepEqual(questions, original)
      assert.deepEqual(await preflight([], sourceDb), [])
    })

    it('should resolve duplicate legacy titles using the stored body', async () => {
      const result = await resolveIds(
        ['## Lookup\n\nConfigure the second lookup target with separate settings.'],
        Q,
        sourceDb
      )
      assert.equal(result.length, 1)
      assert.deepEqual(result[0].ids, [source('#lookup-second')])
    })

    it('should ignore headings inside fences, containers, and runtime divs', async () => {
      const text = [
        '# Generation fixture',
        `Source: ${source('')}`,
        '```md',
        '## Not a source heading',
        '```',
        '::: tip',
        '## Not a source heading',
        ':::',
        '<div class="impl java">',
        '## Not a source heading',
        '</div>',
        '###### Deep configuration',
        'Deep configuration is folded when the configured heading depth excludes this section boundary.'
      ].join('\n')
      const result = await resolveIds([text], Q, sourceDb)
      assert.equal(result.length, 1)
      assert.deepEqual(result[0].ids, [source(''), source('#deep')])
    })
  })

  describe('side-effects', () => {
    it('should not mutate the question object', async () => {
      const question = { id: 'q1', question: 'test?' }
      const keysBefore = Object.keys(question)

      await resolveIds(['# A\n\nSource: /a\nbody'], question, [])

      assert.deepEqual(Object.keys(question), keysBefore)
    })

    it('should not add properties to source map entries', async () => {
      const entry = { source: '/docs/get-started/', title: 'Getting Started', depth: 1 }
      const keysBefore = Object.keys(entry)

      await resolveIds(['# Getting Started\n\nSource: /docs/get-started/\nbody'], Q, [entry])

      assert.deepEqual(Object.keys(entry), keysBefore)
    })
  })
})
