// Census of every denial lib/auth.ts THROWS. thrownFailure turns an exact member of GATE_DENIALS into the
// permission sentence; any other exception becomes "<Verb> failed — check your connection…", which tells a
// non-admin to retry something that can never succeed. A NEW `throw new Error('Forbidden…')` in lib/auth.ts that
// is not added to the set would regress to that text silently, so this test reads the gate file itself.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))

import { GATE_DENIALS, thrownFailure, PERMISSION_DENIED, failedText } from '../action-failure'

const AUTH = readFileSync(join(process.cwd(), 'lib', 'auth.ts'), 'utf8')

function thrownForbiddenLiterals(src: string): string[] {
  const out = new Set<string>()
  for (const m of src.matchAll(/throw\s+new\s+Error\(\s*(['"`])(Forbidden[^'"`]*)\1\s*\)/g)) out.add(m[2])
  return [...out]
}

describe('GATE_DENIALS vs the throws in lib/auth.ts', () => {
  const thrown = thrownForbiddenLiterals(AUTH)

  it('the scan finds the gate family (it is not blind)', () => {
    expect(thrown).toContain('Forbidden: admin role required')
    expect(thrown).toContain('Forbidden: supervisor or admin role required')
    expect(thrown.length).toBeGreaterThanOrEqual(5)
  })

  it.each(thrownForbiddenLiterals(AUTH))('%s is in GATE_DENIALS', (message) => {
    expect(GATE_DENIALS.has(message)).toBe(true)
  })

  it('GATE_DENIALS holds nothing lib/auth.ts no longer throws (a stale entry would mask a lookalike)', () => {
    for (const message of GATE_DENIALS) expect(thrown).toContain(message)
  })

  it.each(thrownForbiddenLiterals(AUTH))('thrownFailure maps %s to the permission sentence, not the failure sentence', (message) => {
    const r = thrownFailure(new Error(message), { verb: 'Remove', done: 'removed', wrote: false })
    expect(r).toEqual({ error: PERMISSION_DENIED })
    expect(r.error).not.toBe(failedText('Remove'))
  })
})
