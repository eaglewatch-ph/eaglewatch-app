import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { POOL_COPY } from '../pool-copy'

const SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/20261012120000_sub_detachments_schema.sql'),
  'utf8',
)

describe('pool-copy ↔ trigger text', () => {
  for (const [key, text] of Object.entries(POOL_COPY)) {
    it(`${key} appears verbatim (SQL-escaped) in the migration`, () => {
      expect(SQL).toContain(`'${text.replace(/'/g, "''")}'`)
    })
  }
})
