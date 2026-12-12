// Failure this catches: a later migration that redefines the 9-argument reclassify_employee (for example a new lock order) would leave
// scripts/sql-arms/20261112100000-reclassify-employee-race.mjs proving the OLD body and stay green. A sql-arms spec may only readFileSync (it cannot list
// supabase/migrations), so this test does the listing and pins the spec's MIG_LIVE_FILE to the newest definition.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
// @ts-expect-error plain .mjs without types
import { extractFunctions } from '../lib/rls-active-gate-matchers.mjs'

const REPO_ROOT = path.resolve(__dirname, '..', '..')
const SPEC = 'scripts/sql-arms/20261112100000-reclassify-employee-race.mjs'

describe('the reclassify_employee race spec proves the newest 9-argument definition', () => {
  it('MIG_LIVE_FILE is the newest migration that defines reclassify_employee with 9 arguments', () => {
    const dir = path.join(REPO_ROOT, 'supabase', 'migrations')
    const newest = fs.readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()
      .filter((n) => extractFunctions(fs.readFileSync(path.join(dir, n), 'utf8'))
        .some((f: { schema: string; name: string; arity: number }) => f.schema === 'public' && f.name === 'reclassify_employee' && f.arity === 9))
      .pop()
    const pinned = /const MIG_LIVE_FILE = 'supabase\/migrations\/([^']+\.sql)'/.exec(fs.readFileSync(path.join(REPO_ROOT, SPEC), 'utf8'))?.[1]
    expect(pinned, `${SPEC}: MIG_LIVE_FILE not found`).toBeTruthy()
    expect(
      pinned,
      `supabase/migrations/${newest} now defines reclassify_employee/9: re-point MIG_LIVE_FILE in ${SPEC} at it (and check the lock anchors and the controls still apply)`,
    ).toBe(newest)
  })
})
