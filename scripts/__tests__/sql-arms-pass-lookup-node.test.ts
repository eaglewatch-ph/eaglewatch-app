import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { stripYamlNoise } from '../lib/expected-checks-matchers.mjs'

// The PR pass lookup (job `sql-arms-pass`, GitHub-hosted) can only skip a shard when its digest equals the shard's own
// (job `sql-arms-shard`, Ubicloud), and scripts/sql-arms-ci-pass-key.mjs puts `process.version` in that digest.
// `node-version: '24'` alone takes whatever 24.x each runner image has cached, and hosted and Ubicloud images cache
// different patches (run 40669665841: hosted v24.21.0, Ubicloud v24.22.0, so lookup digest 309d6ee3… vs shards
// f66776ae…): the lookup never hit, and all three shards ran on every PR. `check-latest: true` on both makes them
// resolve the same newest 24.x. This pins the two setup-node steps to identical settings, including that flag.

const body = readFileSync('.github/workflows/migration-replay.yml', 'utf8')
const lines = stripYamlNoise(body).split('\n')

const indentOf = (l: string): number => l.search(/[^ \t]/)

/** The `with:` settings of every `actions/setup-node` step inside one top-level job. */
function setupNodeWith(job: string): Array<Record<string, string>> {
  const start = lines.findIndex((l) => l === `  ${job}:`)
  if (start === -1) return []
  let end = lines.findIndex((l, i) => i > start && /^ {2}[A-Za-z0-9_-]+:/.test(l))
  if (end === -1) end = lines.length
  const block = lines.slice(start + 1, end)
  const found: Array<Record<string, string>> = []
  for (let i = 0; i < block.length; i++) {
    if (!/^\s*-\s+uses:\s*actions\/setup-node@/.test(block[i])) continue
    const stepIndent = indentOf(block[i])
    const settings: Record<string, string> = {}
    let inWith = false
    let withIndent = -1
    for (let j = i + 1; j < block.length; j++) {
      const l = block[j]
      if (l.trim() === '') continue
      const ind = indentOf(l)
      if (ind <= stepIndent) break
      if (/^\s*with:\s*$/.test(l)) {
        inWith = true
        withIndent = ind
        continue
      }
      if (inWith && ind > withIndent) {
        const m = l.trim().match(/^([\w-]+):\s*(.*)$/)
        if (m) settings[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
      } else if (inWith) {
        inWith = false
      }
    }
    found.push(settings)
  }
  return found
}

describe('the pass lookup and the shards resolve the same Node', () => {
  const lookup = setupNodeWith('sql-arms-pass')
  const shard = setupNodeWith('sql-arms-shard')

  it('each job has exactly one actions/setup-node step', () => {
    expect(lookup).toHaveLength(1)
    expect(shard).toHaveLength(1)
  })

  it('both steps use identical with: settings', () => {
    expect(lookup[0]).toBeDefined()
    expect(lookup[0]).toEqual(shard[0])
  })

  it('both set check-latest: true (runner images cache different 24.x patches)', () => {
    expect(lookup[0]?.['check-latest']).toBe('true')
    expect(shard[0]?.['check-latest']).toBe('true')
  })
})
