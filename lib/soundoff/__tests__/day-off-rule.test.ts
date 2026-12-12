import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isOneDayOffViolation } from '../day-off-rule'
import { isDuplicateClientSubmission } from '@/lib/supabase/idempotency'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

// The exact shape Postgres produced for this index on a real 17.6 database.
const dayOffError = {
  code: '23505',
  message: 'duplicate key value violates unique constraint "guard_soundoffs_one_day_off_per_pht_day"',
  details: "Key (guard_id, (timezone('Asia/Manila'::text, submitted_at)::date))=(…, 2026-09-29) already exists.",
}
const replayError = {
  code: '23505',
  message: 'duplicate key value violates unique constraint "guard_soundoffs_client_submission_id_key"',
  details: 'Key (client_submission_id)=(…) already exists.',
}

describe('one day-off per Manila day', () => {
  it('recognises the day-off index and nothing else', () => {
    expect(isOneDayOffViolation(dayOffError)).toBe(true)
    expect(isOneDayOffViolation({ ...dayOffError, message: dayOffError.message.replace('guard_', 'sa_') })).toBe(true)
    expect(isOneDayOffViolation(replayError)).toBe(false)
    expect(isOneDayOffViolation({ code: '23503', message: 'fk' })).toBe(false)
    expect(isOneDayOffViolation(null)).toBe(false)
  })

  it('is never mistaken for an offline replay (which reads as success)', () => {
    expect(isDuplicateClientSubmission(dayOffError)).toBe(false)
    expect(isDuplicateClientSubmission(replayError)).toBe(true)
  })

  it('the guard submit no longer treats every 23505 as "already saved"', () => {
    const s = src('app/dashboard/reports/guard/soundoff/actions.ts')
    expect(s).not.toMatch(/code\s*===\s*'23505'\)\s*return\s*\{\s*ok:\s*true\s*\}/)
    expect(s).toMatch(/if \(isDuplicateClientSubmission\(insertErr\)\) return \{ ok: true \}/)
    expect(s).toMatch(/if \(isOneDayOffViolation\(insertErr\)\)/)
  })

  it('every write path that can create or move a day-off words the refusal', () => {
    for (const p of [
      'app/dashboard/reports/guard/soundoff/actions.ts',
      'app/dashboard/reports/securityassistant/soundoff/actions.ts',
      'app/dashboard/admin/reports-trash/actions.ts',
    ]) expect(src(p), p).toMatch(/isOneDayOffViolation\(/)
  })

  it('the index and the app agree on the index name', () => {
    const sql = src('supabase/migrations/20260928190000_one_day_off_per_pht_day.sql')
    expect(sql).toMatch(/guard_soundoffs_one_day_off_per_pht_day/)
    expect(sql).toMatch(/sa_soundoffs_one_day_off_per_pht_day/)
  })
})
