import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

describe('migration 20260930180000 one live arrival per AO', () => {
  const sql = readFileSync(
    join(process.cwd(), 'supabase/migrations/20260930180000_deployment_soundoffs_one_live_arrival.sql'),
    'utf8',
  )
  // strip comments so prose can't satisfy the assertions
  const code = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join(' ').replace(/\s+/g, ' ')

  it('creates a UNIQUE index on deployment_soundoffs(movement_id)', () => {
    expect(code).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS \w+ ON deployment_soundoffs \(movement_id\)/i)
  })
  it('is partial on voided_at IS NULL so voiding frees the AO', () => {
    expect(code).toMatch(/WHERE voided_at IS NULL/i)
  })
})
