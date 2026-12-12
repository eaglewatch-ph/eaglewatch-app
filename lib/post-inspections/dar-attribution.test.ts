import { describe, it, expect } from 'vitest'
import { darAttributionKeys, SUBMITTED_DAR_STATES } from './dar-attribution'

describe('SUBMITTED_DAR_STATES', () => {
  it('is exactly the two states the compliance matrix counts', () => {
    // A draft DAR must never attribute blame — this is the PR4 fix (20260707130000).
    expect(SUBMITTED_DAR_STATES).toEqual(['submitted', 'amended'])
  })
})

describe('darAttributionKeys', () => {
  it('extracts the three join keys from a missed_round details blob', () => {
    expect(darAttributionKeys({
      supervisory_post_id: 'post-1', eff_date: '2026-09-02', shift: 'DS', filed: 0,
    })).toEqual({ postId: 'post-1', workDate: '2026-09-02', shift: 'DS' })
  })

  it('returns null when any key is missing', () => {
    expect(darAttributionKeys({ eff_date: '2026-09-02', shift: 'DS' })).toBeNull()
    expect(darAttributionKeys({ supervisory_post_id: 'p', shift: 'DS' })).toBeNull()
    expect(darAttributionKeys({ supervisory_post_id: 'p', eff_date: '2026-09-02' })).toBeNull()
  })

  it('returns null for a null or undefined details blob', () => {
    expect(darAttributionKeys(null)).toBeNull()
    expect(darAttributionKeys(undefined)).toBeNull()
  })

  it('returns null when a key is present but not a string', () => {
    expect(darAttributionKeys({ supervisory_post_id: 42, eff_date: '2026-09-02', shift: 'DS' })).toBeNull()
  })

  it('returns null for an empty-string key, matching the falsy check it replaced', () => {
    // Not pedantry: the repair script reads "no DAR matched" as "nobody was on
    // duty" and resolves the finding. An empty key would match nothing and get
    // a finding auto-resolved off a malformed blob. Unattributable means null.
    expect(darAttributionKeys({ supervisory_post_id: '', eff_date: '2026-09-02', shift: 'DS' })).toBeNull()
    expect(darAttributionKeys({ supervisory_post_id: 'p', eff_date: '', shift: 'DS' })).toBeNull()
    expect(darAttributionKeys({ supervisory_post_id: 'p', eff_date: '2026-09-02', shift: '' })).toBeNull()
  })
})
