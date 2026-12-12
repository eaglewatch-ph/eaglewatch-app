// Failure this catches: a later migration that rewrites materialize_one_request (the posting gate) would leave
// scripts/sql-arms/20270117100900-materialize-inherited-login-no-role.mjs testing the OLD body and stay green, so a rewrite that trusts any login whose role
// setting is 'none' would ship unseen. A sql-arms spec may only readFileSync (it cannot list supabase/migrations), so this test does the listing and pins the
// spec's MIG_DEPLOY to the newest definition.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const REPO_ROOT = path.resolve(__dirname, '..', '..')
const SPEC = 'scripts/sql-arms/20270117100900-materialize-inherited-login-no-role.mjs'
// any case and spacing, optional double quotes, optional public. qualifier (20260604140001 already writes it in lowercase)
const DEFINES = /create\s+(or\s+replace\s+)?function\s+(?:"?public"?\s*\.\s*)?"?materialize_one_request"?\s*\(/i

describe('the inherited-login sql-arms spec tests the newest materialize_one_request body', () => {
  it('MIG_DEPLOY is the newest migration that defines the function', () => {
    const dir = path.join(REPO_ROOT, 'supabase', 'migrations')
    const newest = fs.readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()
      .filter((n) => DEFINES.test(fs.readFileSync(path.join(dir, n), 'utf8'))).pop()
    const pinned = /const MIG_DEPLOY = 'supabase\/migrations\/([^']+\.sql)'/.exec(fs.readFileSync(path.join(REPO_ROOT, SPEC), 'utf8'))?.[1]
    expect(pinned, `${SPEC}: MIG_DEPLOY not found`).toBeTruthy()
    expect(
      pinned,
      `supabase/migrations/${newest} now defines materialize_one_request: re-point MIG_DEPLOY in ${SPEC} at it (and check the REVOKE/GRANT slice and the two control mutations still apply)`,
    ).toBe(newest)
  })
})
