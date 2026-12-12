import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { END_START_CHANGED_ERROR, isEndStartChanged } from '@/lib/soundoff/end-open-start-rule'

describe('isEndStartChanged', () => {
  it('matches exactly the trigger message', () => {
    expect(isEndStartChanged({ message: END_START_CHANGED_ERROR })).toBe(true)
    expect(isEndStartChanged({ message: `${END_START_CHANGED_ERROR} (detail)` })).toBe(false)
    expect(isEndStartChanged({ message: 'sa_correction_cap' })).toBe(false)
    expect(isEndStartChanged(null)).toBe(false)
    expect(isEndStartChanged(undefined)).toBe(false)
  })
})

describe('the End / open-Start trigger and the app agree', () => {
  it('the migration raises exactly the message the app maps (a typo on either side would leak the raw error)', () => {
    const sql = fs.readFileSync('supabase/migrations/20261014140200_sa_soundoff_insert_lock.sql', 'utf8')
    expect(sql).toContain(`RAISE EXCEPTION '${END_START_CHANGED_ERROR}'`)
  })
})
