import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { UNCERTAIN_PAUSE_AT } from '../sender'

// mcdo_send_finish_attempt pauses sending itself when an uncertain reply makes the streak reach the threshold (#2090); the threshold is a
// literal in SQL, so this keeps it equal to the sender's constant.
describe('uncertain-streak pause threshold', () => {
  it('the migration pauses at the same streak as UNCERTAIN_PAUSE_AT', () => {
    const sql = readFileSync('supabase/migrations/20261202100000_mcdo_send_hardening.sql', 'utf8')
    expect(sql).toContain(`consecutive_uncertain >= ${UNCERTAIN_PAUSE_AT};`)
  })
})
