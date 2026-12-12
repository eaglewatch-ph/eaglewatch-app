// lib/dashboard/anomalies/rules/__tests__/episode-missing-date.test.ts
// Fix 6a of the 2026-07-27 episode-date-integrity spec. The one rule this
// predicate must never break: `source='legacy_array'` rows are prior-guard-code
// markers, dateless by design, and `employees.previous_guard_codes` is rebuilt
// from them — flagging them is what made the old 854-row diagnostic useless.
import { describe, it, expect } from 'vitest'
import { missingDateKind, PRIOR_CODE_SOURCE, type EpisodeDateRow } from '../episode-missing-date'

const base: EpisodeDateRow = {
  id: 'ep-1',
  employee_id: 'emp-1',
  source: 'movement',
  exit_reason: null,
  start_date: '2026-06-01',
  end_date: null,
  employee_start_date: '2026-06-01',
}

describe('missingDateKind', () => {
  it('fires on a terminal episode with no exit date', () => {
    expect(missingDateKind({ ...base, exit_reason: 'resigned', end_date: null }))
      .toBe('missing_exit_date')
  })

  it('fires on an open episode with no start date when the employee record has one', () => {
    expect(missingDateKind({ ...base, start_date: null, employee_start_date: '2026-07-03' }))
      .toBe('missing_start_date')
  })

  it('never fires on a prior-code marker, whatever shape it has', () => {
    const marker: EpisodeDateRow = {
      ...base,
      source: PRIOR_CODE_SOURCE,
      exit_reason: 'unknown_legacy',
      start_date: null,
      end_date: null,
    }
    expect(missingDateKind(marker)).toBeNull()
    // Even a legacy row wearing a real exit reason stays excluded — the source
    // is the authority, so a stray reason can't drag 862 rows onto the card.
    expect(missingDateKind({ ...marker, exit_reason: 'resigned' })).toBeNull()
  })

  it('does not fire on unknown_legacy from any source (not a terminal reason)', () => {
    expect(missingDateKind({ ...base, source: 'xls_import', exit_reason: 'unknown_legacy', end_date: null }))
      .toBeNull()
  })

  it('does not fire on a properly dated open episode', () => {
    expect(missingDateKind(base)).toBeNull()
  })

  it('does not fire on a properly dated closed episode', () => {
    expect(missingDateKind({ ...base, exit_reason: 'backout', end_date: '2026-06-10' })).toBeNull()
  })

  it('does not fire on a zero-length backout (start = end is real, not missing)', () => {
    expect(missingDateKind({ ...base, exit_reason: 'backout', end_date: '2026-06-01' })).toBeNull()
  })

  it('does not fire when the start is unknown on BOTH the episode and the employee', () => {
    // Not an inconsistency — an unknown. On prod this set is seeded TEST
    // fixtures plus a new_guard who has not started; flagging them would park
    // the card at a permanent, unclearable count.
    expect(missingDateKind({ ...base, start_date: null, employee_start_date: null })).toBeNull()
  })
})
