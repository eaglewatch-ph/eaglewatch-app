import { describe, it, expect } from 'vitest'
import { renderPersonalNotif, personalNotifHref } from '@/lib/notifications/render-personal'
import { nudgeCardBody } from '@/lib/sa-payroll/nudge-card-body'

const req = { request_type: 'vacation_leave' as const, start_date: '2026-06-10', end_date: '2026-06-14', subjectGuardName: 'Cruz, Juan' }

describe('renderPersonalNotif', () => {
  it('vote_needed uses guard + range', () => {
    expect(renderPersonalNotif('vote_needed', {}, { guardRequest: req })).toEqual({ title: 'Co-guard agreement requested', body: 'Cruz, Juan · 2026-06-10 → 2026-06-14' })
  })
  it('request_new_in_queue', () => {
    expect(renderPersonalNotif('request_new_in_queue', {}, { guardRequest: req })).toEqual({ title: 'New Vacation Leave request in queue', body: 'For Cruz, Juan · 2026-06-10 → 2026-06-14' })
  })
  it('request_flagged falls back when no reason', () => {
    expect(renderPersonalNotif('request_flagged', {}, { guardRequest: req }).body).toBe('See admin remarks')
  })
  it('movement_flagged with reason + related guard', () => {
    expect(renderPersonalNotif('movement_flagged', { actor_full_name: 'Admin A', reason: 'wrong post' }, { relatedGuardName: 'Reyes, Ana' })).toEqual({ title: '⚠ Movement flagged', body: 'Admin A flagged the movement you filed for Reyes, Ana. Reason: wrong post' })
  })
  it('dar.idof_shortfall reads payload counts', () => {
    expect(renderPersonalNotif('dar.idof_shortfall', { work_date: '2026-06-01', ds_rendered: 3, ds_authorized: 4, ns_rendered: 2, ns_authorized: 2 }, {})).toEqual({ title: 'DAR IDOF shortfall · 2026-06-01', body: 'DS: 3/4 · NS: 2/2' })
  })
  it('missing joins fall back gracefully', () => {
    expect(renderPersonalNotif('vote_cast', {}, {})).toEqual({ title: 'A co-guard agreed', body: 'request for a guard' })
  })
  it('unknown kind → kind as title', () => {
    expect(renderPersonalNotif('totally_unknown', {}, {})).toEqual({ title: 'totally_unknown', body: '' })
  })
  it('augmentation_reviewed — approved', () => {
    expect(renderPersonalNotif('augmentation_reviewed', { approved: true }, {})).toEqual({
      title: 'Your augmentation report was approved',
      body: 'It is now an authorized manhour entry.',
    })
  })
  it('augmentation_reviewed — rejected with reason', () => {
    expect(renderPersonalNotif('augmentation_reviewed', { approved: false, reason: 'wrong dates' }, {})).toEqual({
      title: 'Your augmentation report was rejected',
      body: 'Reason: wrong dates',
    })
  })
  it('augmentation_reviewed — rejected without reason falls back to em-dash', () => {
    expect(renderPersonalNotif('augmentation_reviewed', { approved: false }, {}).body).toBe('Reason: —')
  })
  it('arrival_soundoff_officer_escalation reads payload + officer wording', () => {
    expect(renderPersonalNotif('arrival_soundoff_officer_escalation',
      { guard_full_name: 'Cruz, Juan', detachment_name: 'Store 126', shift: 'Day Shift' }, {}))
      .toEqual({ title: '⚠ Still overdue — escalated',
        body: 'Cruz, Juan is STILL not sounded off at Store 126 (Day Shift). Escalated to deployment officers — dispatch a reliever or follow up now.' })
  })
  it('arrival_soundoff_manager_escalation reads payload + manager wording', () => {
    expect(renderPersonalNotif('arrival_soundoff_manager_escalation',
      { guard_full_name: 'Cruz, Juan', detachment_name: 'Store 126', shift: 'Day Shift' }, {}))
      .toEqual({ title: '⚠ Still overdue — escalated to manager',
        body: 'Cruz, Juan is STILL not sounded off at Store 126 (Day Shift). Still unresolved — escalated to the deployment manager. Immediate action needed.' })
  })
  it('escalation falls back to relatedGuardName + defaults when payload sparse', () => {
    expect(renderPersonalNotif('arrival_soundoff_officer_escalation', {}, { relatedGuardName: 'Reyes, Ana' }))
      .toEqual({ title: '⚠ Still overdue — escalated',
        body: 'Reyes, Ana is STILL not sounded off at their new post. Escalated to deployment officers — dispatch a reliever or follow up now.' })
  })
  it('discipline.stalled_case_nudge uses actor + related guard', () => {
    const out = renderPersonalNotif('discipline.stalled_case_nudge',
      { actor_full_name: 'Alex Cruz', ias_record_id: 'ias-1' }, { relatedGuardName: 'Cruz, Juan' })
    expect(out.title).toMatch(/stalled/i)
    expect(out.body).toContain('Alex Cruz')
    expect(out.body).toContain('Cruz, Juan')
  })
  it('discipline.stalled_case_nudge falls back to payload guard_name + defaults', () => {
    const out = renderPersonalNotif('discipline.stalled_case_nudge', { guard_name: 'Reyes, Ana' }, {})
    expect(out.body).toContain('An admin')
    expect(out.body).toContain('Reyes, Ana')
  })
  it('training.refresher_due_personal — due-soon wording with module + due day', () => {
    const out = renderPersonalNotif('training.refresher_due_personal',
      { module_title: 'Fire Safety', due_day: 'Jul 15, 2026', overdue: false }, {})
    expect(out.title).toBe('Your training refresher is due soon')
    expect(out.body).toBe('Your "Fire Safety" refresher is due Jul 15, 2026. Retake it in the training portal to stay certified.')
  })
  it('training.refresher_due_personal — overdue wording', () => {
    const out = renderPersonalNotif('training.refresher_due_personal',
      { module_title: 'Fire Safety', overdue: true }, {})
    expect(out.title).toBe('⏰ Your training refresher is overdue')
    expect(out.body).toContain('overdue')
  })
  it('training.refresher_due_personal — defaults when payload sparse', () => {
    const out = renderPersonalNotif('training.refresher_due_personal', {}, {})
    expect(out.body).toBe('Your "a training module" refresher is due soon. Retake it in the training portal to stay certified.')
  })
  it('sa_payroll.open_duty_nudge — unpaired_start formats the Start time in PHT', () => {
    // 20:00 UTC = 04:00 next day in Asia/Manila — proves the PHT pin.
    const out = renderPersonalNotif('sa_payroll.open_duty_nudge',
      { duty_kind: 'unpaired_start', at: '2026-07-01T20:00:00Z', soundoff_id: 'so-1' }, {})
    expect(out.title).toContain('Open duty')
    expect(out.body).toContain('End of Duty')
    expect(out.body).toContain('Jul 2, 2026, 4:00 AM')
  })
  it('sa_payroll.open_duty_nudge — orphan_end wording', () => {
    const out = renderPersonalNotif('sa_payroll.open_duty_nudge',
      { duty_kind: 'orphan_end', at: '2026-07-01T20:00:00Z', soundoff_id: 'so-1' }, {})
    expect(out.title).toContain('without a Start')
    expect(out.body).toContain('Jul 2, 2026, 4:00 AM')
  })
  it('sa_payroll.open_duty_nudge — missing `at` leaves no dangling " on " fragment', () => {
    const start = renderPersonalNotif('sa_payroll.open_duty_nudge', { duty_kind: 'unpaired_start', soundoff_id: 'so-1' }, {})
    expect(start.body).not.toContain(' on ')
    expect(start.body).toContain("haven't filed End of Duty")
    const end = renderPersonalNotif('sa_payroll.open_duty_nudge', { duty_kind: 'orphan_end', soundoff_id: 'so-1' }, {})
    expect(end.body).not.toContain(' on ')
    expect(end.body).toContain('no matching Start')
  })
})

describe('store_shifts.dq_confirm_post', () => {
  const note = 'Hi — McDo Blas Oples is authorized for a day shift guard, but no day sound-offs have been filed in the last 45 days. Is the day post still active, and what are its hours?'
  it('titles the card with the store and shows the stored note as the body', () => {
    const out = renderPersonalNotif('store_shifts.dq_confirm_post', { store: 'McDo Blas Oples', shift: 'day', note }, {})
    expect(out.title).toBe('Please confirm a store post · McDo Blas Oples')
    expect(out.body).toBe(note)
  })
  it('falls back to a sensible sentence when the note or store is missing', () => {
    const out = renderPersonalNotif('store_shifts.dq_confirm_post', { shift: 'night' }, {})
    expect(out.title).toBe('Please confirm a store post')
    expect(out.body).toContain('night')
    expect(out.body).toContain('still active')
    const none = renderPersonalNotif('store_shifts.dq_confirm_post', null, {})
    expect(none.body.length).toBeGreaterThan(0)
  })
  describe('digest card (bulk Ask SAs: payload.digest + payload.stores)', () => {
    const st = (store: string, shift: 'day' | 'night' = 'day') => ({ detachment_id: `d-${store}`, shift, store })
    it('titles it "Please confirm N store posts" and lists EVERY store with its shift (more than 3)', () => {
      const stores = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'].map((n) => st(n))
      const out = renderPersonalNotif('store_shifts.dq_confirm_post', { digest: true, stores, source: 'admin' }, {})
      expect(out.title).toBe('Please confirm 5 store posts')
      for (const n of ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon']) expect(out.body).toContain(`• ${n} (day shift)`)
      expect(out.body).not.toMatch(/more/i)
      expect(out.body).toContain('is the post still active, and what are its hours?')
    })
    it('lists both shifts of one store as two lines', () => {
      const out = renderPersonalNotif('store_shifts.dq_confirm_post', { digest: true, stores: [st('Alpha'), st('Alpha', 'night')] }, {})
      expect(out.title).toBe('Please confirm 2 store posts')
      expect(out.body).toContain('• Alpha (day shift)\n• Alpha (night shift)')
    })
    it('a digest of one store looks like the single-store card', () => {
      const out = renderPersonalNotif('store_shifts.dq_confirm_post', { digest: true, stores: [st('McDo Blas Oples', 'night')] }, {})
      expect(out.title).toBe('Please confirm a store post · McDo Blas Oples')
      expect(out.body).toContain('night')
    })
    it('a single-store payload is unchanged even if it carries stray keys, and an unusable digest falls back to the old path', () => {
      const single = renderPersonalNotif('store_shifts.dq_confirm_post', { store: 'McDo X', shift: 'day', note: 'the note' }, {})
      expect(single).toEqual({ title: 'Please confirm a store post · McDo X', body: 'the note' })
      const broken = renderPersonalNotif('store_shifts.dq_confirm_post', { digest: true, stores: [] }, {})
      expect(broken.title).toBe('Please confirm a store post')
    })
    it('has no deep link either', () => {
      expect(personalNotifHref('store_shifts.dq_confirm_post', { digest: true, stores: [st('A')] }, null, null, true)).toBeNull()
    })
  })
  it('has no deep link — no SA page can answer the question, so the card is not tappable', () => {
    expect(personalNotifHref('store_shifts.dq_confirm_post', { detachment_id: 'd1', shift: 'day' }, null, null, false)).toBeNull()
    expect(personalNotifHref('store_shifts.dq_confirm_post', { detachment_id: 'd1', shift: 'day' }, null, null, true)).toBeNull()
  })
})

describe('personalNotifHref', () => {
  it('movement deep-link', () => { expect(personalNotifHref('movement_acknowledged', {}, 'mov-1', null, true)).toBe('/dashboard/admin/deployment/guard-movement/mov-1') })
  it('request admin vs supervisor', () => {
    expect(personalNotifHref('request_approved', {}, null, 'req-1', true)).toBe('/dashboard/admin/deployment/guard-request/req-1')
    expect(personalNotifHref('request_approved', {}, null, 'req-1', false, true)).toBe('/dashboard/supervisors-portal/movements-requests?req=req-1')
  })
  it('dar uses payload url', () => { expect(personalNotifHref('dar.empty_pool_blocked', { dar_url: '/x' }, null, null, true)).toBe('/x') })
  it('augmentation_reviewed → supervisor daily-reports tab, regardless of viewer role', () => {
    expect(personalNotifHref('augmentation_reviewed', {}, null, null, false, true)).toBe('/dashboard/supervisors-portal/daily-reports')
    expect(personalNotifHref('augmentation_reviewed', {}, null, null, true)).toBe('/dashboard/supervisors-portal/daily-reports')
  })
  it('both escalation tiers deep-link to the overdue-filtered arrival board', () => {
    expect(personalNotifHref('arrival_soundoff_officer_escalation', {}, null, null, true)).toBe('/dashboard/admin/deployment/arrival-soundoffs?status=overdue')
    expect(personalNotifHref('arrival_soundoff_manager_escalation', {}, null, null, true)).toBe('/dashboard/admin/deployment/arrival-soundoffs?status=overdue')
  })
  it('discipline nudge → case drawer deep-link for admins; null for non-admins', () => {
    expect(personalNotifHref('discipline.stalled_case_nudge', { ias_record_id: 'ias-1' }, null, null, true)).toBe('/dashboard/admin/discipline-cases?case=ias-1')
    expect(personalNotifHref('discipline.stalled_case_nudge', {}, null, null, true)).toBe('/dashboard/admin/discipline-cases')
    expect(personalNotifHref('discipline.stalled_case_nudge', { ias_record_id: 'ias-1' }, null, null, false, true)).toBeNull()
  })
  it('training.refresher_due_personal → the guard training portal for any viewer', () => {
    expect(personalNotifHref('training.refresher_due_personal', {}, null, null, false)).toBe('/dashboard/training')
    expect(personalNotifHref('training.refresher_due_personal', {}, null, null, true)).toBe('/dashboard/training')
  })
  it('sa_payroll.open_duty_nudge — orphan_end → the soundoff edit page', () => {
    expect(personalNotifHref('sa_payroll.open_duty_nudge', { duty_kind: 'orphan_end', soundoff_id: 'so-1' }, null, null, false))
      .toBe('/dashboard/reports/securityassistant/soundoff/so-1/edit')
  })
  it('sa_payroll.open_duty_nudge — unpaired_start → new form pre-paired via ?end_for', () => {
    expect(personalNotifHref('sa_payroll.open_duty_nudge', { duty_kind: 'unpaired_start', soundoff_id: 'so-1' }, null, null, false))
      .toBe('/dashboard/reports/securityassistant/soundoff/new?end_for=so-1')
  })
  it('sa_payroll.open_duty_nudge — no soundoff_id → bare new form', () => {
    expect(personalNotifHref('sa_payroll.open_duty_nudge', { duty_kind: 'unpaired_start' }, null, null, false))
      .toBe('/dashboard/reports/securityassistant/soundoff/new')
  })
})

describe('personalNotifHref — request + movement viewer routing', () => {
  const REQ = 'req-1'
  const MOV = 'mov-1'

  it('admin request → full detail page (unchanged)', () => {
    expect(personalNotifHref('request_flagged', null, null, REQ, true, false)).toBe(
      '/dashboard/admin/deployment/guard-request/req-1',
    )
  })

  it('supervisor request → movements-requests with ?req highlight', () => {
    expect(personalNotifHref('request_flagged', null, null, REQ, false, true)).toBe(
      '/dashboard/supervisors-portal/movements-requests?req=req-1',
    )
  })

  it('guard request → null (no guard-facing request view)', () => {
    expect(personalNotifHref('request_approved', null, null, REQ, false, false)).toBeNull()
  })

  it('admin movement → admin detail (unchanged); supervisor movement → movements-requests; guard → null', () => {
    expect(personalNotifHref('movement_acknowledged', null, MOV, null, true, false)).toBe(
      '/dashboard/admin/deployment/guard-movement/mov-1',
    )
    expect(personalNotifHref('movement_acknowledged', null, MOV, null, false, true)).toBe(
      '/dashboard/supervisors-portal/movements-requests',
    )
    expect(personalNotifHref('movement_acknowledged', null, MOV, null, false, false)).toBeNull()
  })

  it('arrival + dar branches unchanged regardless of viewer role', () => {
    expect(personalNotifHref('arrival_soundoff_reminder', null, null, null, false, true)).toBe(
      '/dashboard/reports/guard/arrival',
    )
  })
})

describe('request_materialization_blocked', () => {
  const req = {
    request_type: 'vacation_leave' as const,
    start_date: '2026-06-10',
    end_date: '2026-06-14',
    subjectGuardName: 'Cruz, Juan',
  }

  it('names the guard, the terminal status, and what to do about it', () => {
    // Written by cron_materialize_due_requests; the supervisor who filed it has
    // no other signal that their approved request will never fire.
    const out = renderPersonalNotif(
      'request_materialization_blocked',
      { guard_status: 'dismissed' },
      { guardRequest: req },
    )
    expect(out.title).toBe('Vacation Leave request could not start')
    expect(out.body).toContain('Cruz, Juan')
    expect(out.body).toContain('Dismissed')
    expect(out.body).toContain('2026-06-10 → 2026-06-14')
    expect(out.body).toContain('Cancel the request')
  })

  it('falls back when the payload carries no status', () => {
    expect(renderPersonalNotif('request_materialization_blocked', {}, { guardRequest: req }).body)
      .toContain('permanently out')
  })

  it('renders without the request join', () => {
    const out = renderPersonalNotif('request_materialization_blocked', { guard_status: 'resigned' }, {})
    expect(out.title).toBe('request request could not start')
    expect(out.body).toContain('Resigned')
  })

  describe('block_reason store_closed (3b-1 B8)', () => {
    const transfer = { ...req, request_type: 'transfer' as const }

    it('names the guard, the closed target store and its date, and says to cancel and file a new transfer', () => {
      const out = renderPersonalNotif(
        'request_materialization_blocked',
        { block_reason: 'store_closed', store_name: 'Alpha Mall', end_date: '2026-11-01', request_type: 'transfer' },
        { guardRequest: transfer },
      )
      expect(out.title).toBe('Transfer request could not start')
      expect(out.body).toBe('Cruz, Juan was to move to Alpha Mall, which closed on November 1, 2026, so nothing was filed. Cancel this request and file a new transfer to an open store.')
    })

    it('falls back to generic wording when the store name or date is missing, and never shows the permanent-out copy', () => {
      const out = renderPersonalNotif('request_materialization_blocked', { block_reason: 'store_closed', store_name: null, end_date: null }, { guardRequest: transfer })
      expect(out.body).toBe('Cruz, Juan was to move to the target store, which has closed, so nothing was filed. Cancel this request and file a new transfer to an open store.')
      expect(out.body).not.toContain('re-enrolled')
      expect(out.body).not.toContain('permanently out')
    })

    it('an unknown block_reason keeps the permanent-out copy (old rows have no block_reason at all)', () => {
      expect(renderPersonalNotif('request_materialization_blocked', { block_reason: 'something_else', guard_status: 'dismissed' }, { guardRequest: req }).body)
        .toContain('re-enrolled')
    })
  })

  describe('block_reason still_busy (stuck transfer)', () => {
    const transfer = { ...req, request_type: 'transfer' as const }
    it('says the transfer was not applied on the nightly runs, that it keeps retrying, and what to do', () => {
      const out = renderPersonalNotif(
        'request_materialization_blocked',
        { block_reason: 'still_busy', request_type: 'transfer', first_night: '2026-11-01', nights: 7 },
        { guardRequest: transfer },
      )
      expect(out.title).toBe('Transfer request has not started yet')
      expect(out.body).toBe("Cruz, Juan's transfer was not applied on 7 nightly runs since November 1, 2026 (a guard or store record was busy, or the request changed). It keeps retrying; ask an admin to check, or cancel the request.")
      expect(out.body).not.toContain('re-enrolled')
    })
    it('without the night details it still reads sensibly', () => {
      const out = renderPersonalNotif('request_materialization_blocked', { block_reason: 'still_busy' }, { guardRequest: transfer })
      expect(out.body).toContain('was not applied on 7 nightly runs (a guard or store record was busy')
    })
  })

  it('deep-links a supervisor to the request via the generic request path', () => {
    expect(personalNotifHref('request_materialization_blocked', {}, null, 'req-1', false, true))
      .toBe('/dashboard/supervisors-portal/movements-requests?req=req-1')
    expect(personalNotifHref('request_materialization_blocked', {}, null, 'req-1', true, false))
      .toBe('/dashboard/admin/deployment/guard-request/req-1')
  })
})

// Real legacy payload on prod: all 70 sa_payroll.unsubmitted_nudge rows written
// before 2026-10-05 have exactly these four keys and NO body. Oldest-first.
const LEGACY_NUDGE_PAYLOAD = {
  title: '⚠ 10 payroll DMCs unsubmitted (10 overdue)',
  period_ids: [
    'f1e0eb5d-0000-4000-8000-000000000001', 'f1e0eb5d-0000-4000-8000-000000000002',
    'f1e0eb5d-0000-4000-8000-000000000003', 'f1e0eb5d-0000-4000-8000-000000000004',
    'f1e0eb5d-0000-4000-8000-000000000005', 'f1e0eb5d-0000-4000-8000-000000000006',
    'f1e0eb5d-0000-4000-8000-000000000007', 'f1e0eb5d-0000-4000-8000-000000000008',
    'f1e0eb5d-0000-4000-8000-000000000009', 'f1e0eb5d-0000-4000-8000-00000000000a',
  ],
  period_codes: ['0926', '1026', '1126', '1226', '1326', '1426', '1526', '1626', '1726', '1826'],
  overdue_count: 10,
}

describe('renderPersonalNotif — sa_payroll.unsubmitted_nudge', () => {
  const KIND = 'sa_payroll.unsubmitted_nudge'

  it('legacy payload (no body): keeps its title, lists at most 6 codes then "+N more"', () => {
    expect(renderPersonalNotif(KIND, LEGACY_NUDGE_PAYLOAD, {})).toEqual({
      title: '⚠ 10 payroll DMCs unsubmitted (10 overdue)',
      body: 'Unsubmitted: 0926, 1026, 1126, 1226, 1326, 1426 +4 more',
    })
  })

  it('lists up to 6 codes in full, with no "+N more"', () => {
    const out = renderPersonalNotif(KIND, { title: 'T', period_codes: ['0926', '1026', '1126', '1226', '1326', '1426'] }, {})
    expect(out.body).toBe('Unsubmitted: 0926, 1026, 1126, 1226, 1326, 1426')
  })

  it('legacy payload with no title falls back to a counted title built from the codes', () => {
    expect(renderPersonalNotif(KIND, { period_codes: ['1426'] }, {}).title).toBe('Payroll DMC 1426 not submitted')
    expect(renderPersonalNotif(KIND, { period_codes: ['1426', '1526'] }, {}).title).toBe('2 payroll DMCs not submitted')
  })

  it('new payload: title and body come straight from the payload', () => {
    const body = 'Your Weekly Accomplishment DMC for 1426 has not been submitted. Open SA Payroll.'
    expect(renderPersonalNotif(KIND, { title: 'Payroll DMC 1426 not submitted', body, period_codes: ['1426'] }, {}))
      .toEqual({ title: 'Payroll DMC 1426 not submitted', body })
  })

  it('open_duties note: names the blocked periods by code (capped at 6) when there is no stored body', () => {
    const out = renderPersonalNotif(KIND, {
      title: 'T',
      period_ids: ['a', 'b', 'c'],
      period_codes: ['1426', '1526', '1626'],
      open_duties: { a: 2, c: 1 },
    }, {})
    expect(out.body).toBe('Unsubmitted: 1426, 1526, 1626. Fix incomplete duties first: 1426 (2), 1626 (1)')
    const many = renderPersonalNotif(KIND, {
      title: 'T',
      period_ids: ['1', '2', '3', '4', '5', '6', '7', '8'],
      period_codes: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'],
      open_duties: { 1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1 },
    }, {})
    expect(many.body).toContain('Fix incomplete duties first: c1 (1), c2 (1), c3 (1), c4 (1), c5 (1), c6 (1) +2 more')
  })

  it('a stored body already carries the fix note, so open_duties is not appended twice', () => {
    const out = renderPersonalNotif(KIND, { title: 'T', body: 'stored body', period_ids: ['a'], period_codes: ['1426'], open_duties: { a: 2 } }, {})
    expect(out.body).toBe('stored body')
  })

  it('legacy and new rows with the same inputs render the identical body', () => {
    const periods = [{ id: 'a', code: '1426', n: 2 }, { id: 'b', code: '1526', n: 0 }]
    const legacy = { title: 'T', period_ids: periods.map((x) => x.id), period_codes: periods.map((x) => x.code), open_duties: { a: 2 } }
    const stored = nudgeCardBody({ codes: ['1426', '1526'], ids: ['a', 'b'], openDuties: { a: 2 } })
    expect(renderPersonalNotif(KIND, { ...legacy, body: stored }, {}).body)
      .toBe(renderPersonalNotif(KIND, legacy, {}).body)
  })

  it('an empty payload degrades to the kind-specific title and an empty body, never the raw kind', () => {
    const out = renderPersonalNotif(KIND, null, {})
    expect(out.title).not.toBe(KIND)
    expect(out.body).toBe('')
  })
})

describe('personalNotifHref — sa_payroll.unsubmitted_nudge', () => {
  const KIND = 'sa_payroll.unsubmitted_nudge'
  it('opens the OLDEST owed period (period_ids are oldest-first)', () => {
    expect(personalNotifHref(KIND, LEGACY_NUDGE_PAYLOAD, null, null, false))
      .toBe('/dashboard/reports/securityassistant/payroll?period=f1e0eb5d-0000-4000-8000-000000000001')
  })
  it('falls back to the bare payroll page when there are no period ids', () => {
    expect(personalNotifHref(KIND, {}, null, null, false)).toBe('/dashboard/reports/securityassistant/payroll')
    expect(personalNotifHref(KIND, null, null, null, false)).toBe('/dashboard/reports/securityassistant/payroll')
    expect(personalNotifHref(KIND, { period_ids: [] }, null, null, false)).toBe('/dashboard/reports/securityassistant/payroll')
  })
})

describe('sa_payroll.correction_decided', () => {
  const stored = { title: 'Correction not approved', body: 'Your missing End of Duty request for May 6, 2026, 4:00 AM was not approved. Reviewer\'s note: No gate log. If you still need it fixed, contact your reviewer.' }
  it('renders the approved card from the payload the sender stored', () => {
    const out = renderPersonalNotif('sa_payroll.correction_decided',
      { decision: 'approved', title: 'Correction approved', body: 'Your payroll now counts it.', note: null }, {})
    expect(out).toEqual({ title: 'Correction approved', body: 'Your payroll now counts it.' })
  })
  it('a rejected card shows the reviewer note', () => {
    const out = renderPersonalNotif('sa_payroll.correction_decided', { decision: 'rejected', note: 'No gate log', ...stored }, {})
    expect(out.title).toBe('Correction not approved')
    expect(out.body).toContain('No gate log')
  })
  it('a row without a stored title/body is rebuilt from decision + note', () => {
    const rej = renderPersonalNotif('sa_payroll.correction_decided', { decision: 'rejected', note: 'Wrong day' }, {})
    expect(rej.title).toBe('Correction not approved')
    expect(rej.body).toContain('Wrong day')
    expect(rej.body).toContain('contact your reviewer')
    const ok = renderPersonalNotif('sa_payroll.correction_decided', { decision: 'approved' }, {})
    expect(ok.title).toBe('Correction approved')
    expect(ok.body).toContain('payroll now counts it')
  })
  it('an unknown decision falls back to a neutral card and never throws (even with a stored title)', () => {
    expect(renderPersonalNotif('sa_payroll.correction_decided', { decision: 'withdrawn', title: 'Correction approved', body: 'lie' }, {}))
      .toEqual({ title: 'Correction request update', body: 'A reviewer updated your correction request.' })
    expect(() => renderPersonalNotif('sa_payroll.correction_decided', null, {})).not.toThrow()
    expect(renderPersonalNotif('sa_payroll.correction_decided', null, {}).title).toBe('Correction request update')
  })
  it('href: the SA payroll page, with ?period=<id> only when period_id is a string', () => {
    const href = (p: Record<string, unknown> | null) => personalNotifHref('sa_payroll.correction_decided', p, null, null, false)
    expect(href({ decision: 'approved', period_id: 'p 1' })).toBe('/dashboard/reports/securityassistant/payroll?period=p%201')
    expect(href({ decision: 'approved', period_id: null })).toBe('/dashboard/reports/securityassistant/payroll')
    expect(href({ period_id: 7 })).toBe('/dashboard/reports/securityassistant/payroll')
    expect(href(null)).toBe('/dashboard/reports/securityassistant/payroll')
  })
})
