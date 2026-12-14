// The account-link race arm (scripts/sql-arms/20261230100000-account-link-delete-race.mjs) loads link_account_to_employee from ONE pinned
// migration, because a spec may not list the migrations directory (scripts/lib/sql-arms-completeness.mjs). Failure caught: a later migration
// replaces the function and the arm keeps exercising the old body, so a lock-order regression in the installed function stays green (#3101).
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const REPO_ROOT = path.resolve(__dirname, '..', '..')
const MIGRATIONS = path.join(REPO_ROOT, 'supabase', 'migrations')
const ARM = path.join(REPO_ROOT, 'scripts', 'sql-arms', '20261230100000-account-link-delete-race.mjs')

// Case-insensitive and whitespace/quote tolerant, so a lower-case or re-quoted later restatement still counts as a definition.
const DEFINES_LINK = /create\s+(?:or\s+replace\s+)?function\s+(?:"?public"?\s*\.\s*)?"?link_account_to_employee"?\s*\(/i

describe('account-link race arm loads the final link function', () => {
  it('pins the last migration that defines link_account_to_employee', () => {
    const pinned = /const LINK_FINAL_MIG = 'supabase\/migrations\/([^']+\.sql)'/.exec(fs.readFileSync(ARM, 'utf8'))?.[1]
    expect(pinned, 'LINK_FINAL_MIG not found in the arm').toBeTruthy()
    const definers = fs
      .readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .filter((f) => {
        const sql = fs.readFileSync(path.join(MIGRATIONS, f), 'utf8')
        // an in-place edit of the live body (a DO block rewriting prosrc, e.g. 20270217100000) builds its CREATE at run time and restates nothing: the arm loads the last full body
        return DEFINES_LINK.test(sql) && !sql.includes('$rebuild$')
      })
    expect(definers.at(-1)).toBe(pinned)
  })
})
