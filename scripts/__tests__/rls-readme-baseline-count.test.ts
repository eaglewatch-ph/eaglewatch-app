// The README's baseline sentence must match docs/rls/admin-tier-baseline.json: a marker in the
// admin-tier-baseline row carries the four counts and this test recomputes them from the JSON.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(__dirname, '..', '..')

describe('docs/rls/README.md baseline counts', () => {
  it('match docs/rls/admin-tier-baseline.json', () => {
    const baseline = JSON.parse(readFileSync(resolve(root, 'docs/rls/admin-tier-baseline.json'), 'utf8')) as {
      policies: Array<{ prod_only?: boolean; kind?: string }>
    }
    const total = baseline.policies.length
    const prodOnly = baseline.policies.filter((p) => p.prod_only).length
    const viaFunction = baseline.policies.filter((p) => p.kind === 'via-function').length
    const literal = total - prodOnly - viaFunction

    const readme = readFileSync(resolve(root, 'docs/rls/README.md'), 'utf8')
    const marker = readme.match(
      /<!-- baseline-counts: total=(\d+) literal=(\d+) prod_only=(\d+) via_function=(\d+) -->/,
    )
    expect(marker, 'README needs the <!-- baseline-counts: ... --> marker').not.toBeNull()
    expect({
      total: Number(marker![1]),
      literal: Number(marker![2]),
      prod_only: Number(marker![3]),
      via_function: Number(marker![4]),
    }).toEqual({ total, literal, prod_only: prodOnly, via_function: viaFunction })
  })
})
