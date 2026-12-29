import { describe, it, expect } from 'vitest'
import { renderPersonalNotif, personalNotifHref } from '@/lib/notifications/render-personal'

const NO_JOINS = {} as Parameters<typeof renderPersonalNotif>[2]

describe('renderPersonalNotif — website.lead_assigned', () => {
  it('renders an inquiry assignment', () => {
    expect(renderPersonalNotif('website.lead_assigned', { leadKind: 'inquiry', leadLabel: 'Acme Co' }, NO_JOINS))
      .toEqual({ title: 'A website lead was assigned to you', body: 'Inquiry: Acme Co' })
  })
  it('renders an application assignment', () => {
    expect(renderPersonalNotif('website.lead_assigned', { leadKind: 'application', leadLabel: 'Juan Dela Cruz' }, NO_JOINS))
      .toEqual({ title: 'A website lead was assigned to you', body: 'Application: Juan Dela Cruz' })
  })
  it('omits the colon when no label', () => {
    expect(renderPersonalNotif('website.lead_assigned', { leadKind: 'inquiry' }, NO_JOINS))
      .toEqual({ title: 'A website lead was assigned to you', body: 'Inquiry' })
  })
})

describe('personalNotifHref — website.lead_assigned', () => {
  it('links to the right tab + row', () => {
    expect(personalNotifHref('website.lead_assigned', { leadKind: 'application', leadId: 'abc' }, null, null, true))
      .toBe('/dashboard/admin/website-leads?tab=applications&row=abc')
  })
  it('defaults to the inquiries tab', () => {
    expect(personalNotifHref('website.lead_assigned', { leadKind: 'inquiry', leadId: 'xyz' }, null, null, true))
      .toBe('/dashboard/admin/website-leads?tab=inquiries&row=xyz')
  })
})

describe('renderPersonalNotif — discipline.stalled_case_escalation', () => {
  it('renders with guard name (join) + blotter from payload', () => {
    expect(
      renderPersonalNotif(
        'discipline.stalled_case_escalation',
        { guard_name: 'Juan Dela Cruz', blotter: 'BL-2026-001', ias_record_id: 'abc' },
        { relatedGuardName: 'Juan Dela Cruz' },
      ),
    ).toEqual({
      title: '⚠ Stalled IAS case escalated — manager action needed',
      body: 'The IAS case for Juan Dela Cruz (BL-2026-001) was auto-nudged and still has no action. Escalated to the department manager.',
    })
  })
  it('falls back to "a guard" and omits blotter parens when absent', () => {
    expect(renderPersonalNotif('discipline.stalled_case_escalation', {}, {})).toEqual({
      title: '⚠ Stalled IAS case escalated — manager action needed',
      body: 'The IAS case for a guard was auto-nudged and still has no action. Escalated to the department manager.',
    })
  })
})

describe('personalNotifHref — discipline.stalled_case_escalation', () => {
  it('admins deep-link to the case; non-admins get null', () => {
    expect(personalNotifHref('discipline.stalled_case_escalation', { ias_record_id: 'abc' }, null, null, true))
      .toBe('/dashboard/admin/discipline-cases?case=abc')
    expect(personalNotifHref('discipline.stalled_case_escalation', {}, null, null, true))
      .toBe('/dashboard/admin/discipline-cases')
    expect(personalNotifHref('discipline.stalled_case_escalation', { ias_record_id: 'abc' }, null, null, false))
      .toBe(null)
  })
})

describe('renderPersonalNotif — doc201_renewal.self_decided approvals', () => {
  const K = 'doc201_renewal.self_decided'

  it('an uncorrected approval keeps the plain single-date body', () => {
    expect(renderPersonalNotif(K, { doc_label: 'Security License', outcome: 'approved', new_expiry: '2027-03-12' }, NO_JOINS)).toEqual({
      title: 'Security License renewal approved ✓',
      body: 'Your record now shows 2027-03-12.',
    })
  })

  it('an approval carrying no expiry keeps the generic fallback', () => {
    expect(renderPersonalNotif(K, { doc_label: 'NBI Clearance', outcome: 'approved' }, NO_JOINS).body)
      .toBe('Your record has been updated.')
  })

  it('a CORRECTED approval names both the recorded and the submitted date', () => {
    const body = renderPersonalNotif(
      K, { doc_label: 'Security License', outcome: 'approved', new_expiry: '2027-03-12', submitted_expiry: '2026-09-03' }, NO_JOINS,
    ).body
    expect(body).toContain('now shows 2027-03-12')
    expect(body).toContain('You submitted 2026-09-03')
  })

  // The corrected branch keys on a STRING submitted_expiry — a stray non-string
  // in the payload must fall through to the plain body, never render "[object
  // Object]" at a guard.
  it('a non-string submitted_expiry does not trigger the corrected wording', () => {
    expect(renderPersonalNotif(K, { doc_label: 'X', outcome: 'approved', new_expiry: '2027-03-12', submitted_expiry: 12345 }, NO_JOINS).body)
      .toBe('Your record now shows 2027-03-12.')
  })
})

describe('renderPersonalNotif — doc201_renewal.reopened', () => {
  const K = 'doc201_renewal.reopened'

  it('names the document and says no resubmission is needed', () => {
    const { title, body } = renderPersonalNotif(K, { doc_label: 'NBI Clearance' }, NO_JOINS)
    expect(title).toBe('NBI Clearance renewal reopened for review')
    expect(body).toContain('no need to resubmit')
  })

  it('falls back to a generic label when doc_label is missing', () => {
    expect(renderPersonalNotif(K, {}, NO_JOINS).title).toBe('Document renewal reopened for review')
  })
})

describe('personalNotifHref — doc201_renewal.reopened', () => {
  it('routes to My Documents, same as self_decided', () => {
    expect(personalNotifHref('doc201_renewal.reopened', {}, null, null, false)).toBe('/dashboard/documents')
  })
})

describe('sa_payroll.day_flagged', () => {
  it('renders the stored title and body', () => {
    expect(renderPersonalNotif('sa_payroll.day_flagged', { title: 'A day on your payroll was flagged', body: 'An admin flagged Nov 3, 2026 on your Nov 1 – Nov 15, 2026 payroll: fix End' }, NO_JOINS))
      .toEqual({ title: 'A day on your payroll was flagged', body: 'An admin flagged Nov 3, 2026 on your Nov 1 – Nov 15, 2026 payroll: fix End' })
  })
  it('rebuilds a card from the note when the stored copy is missing', () => {
    expect(renderPersonalNotif('sa_payroll.day_flagged', { note: ' fix End ' }, NO_JOINS))
      .toEqual({ title: 'A day on your payroll was flagged', body: 'An admin flagged a day on your payroll: fix End' })
    expect(renderPersonalNotif('sa_payroll.day_flagged', {}, NO_JOINS).title).toBe('A day on your payroll was flagged')
  })
  it('links to the SA payroll page of that period, or the page itself', () => {
    expect(personalNotifHref('sa_payroll.day_flagged', { period_id: 'per 1' }, null, null, false))
      .toBe('/dashboard/reports/securityassistant/payroll?period=per%201')
    expect(personalNotifHref('sa_payroll.day_flagged', {}, null, null, false)).toBe('/dashboard/reports/securityassistant/payroll')
  })
})

describe('renderPersonalNotif / personalNotifHref — resignation reminders (#2607)', () => {
  const ID = '11111111-1111-4111-8111-111111111111'
  const base = { employee_id: ID, employee_name: 'Juan Test', last_day: '2026-12-12', days_left: 10, tier: 14, paper: 'not_with_hr' }
  it('a coming last day reads with the real day count, the date and the paper line', () => {
    expect(renderPersonalNotif('resignation_last_day_sa', base, NO_JOINS)).toEqual({
      title: 'Resignation: last working day in 10 days',
      body: "Juan Test's last working day is in 10 days (Dec 12) — line up a replacement. Original letter: not yet with HR.",
    })
    expect(renderPersonalNotif('resignation_last_day_hr', { ...base, days_left: 1 }, NO_JOINS).title).toBe('Resignation: last working day in 1 day')
    expect(renderPersonalNotif('resignation_last_day_hr', { ...base, days_left: 0 }, NO_JOINS).title).toBe('Resignation: last working day today')
  })
  it('the overdue notice says they are still not marked resigned', () => {
    expect(renderPersonalNotif('resignation_last_day_hr', { ...base, days_left: -1, last_day: '2026-12-11', tier: -1 }, NO_JOINS)).toEqual({
      title: 'Resignation: last working day has passed',
      body: "Juan Test's last working day was Dec 11 and they are still not marked resigned. Original letter: not yet with HR.",
    })
  })
  it('the overdue notice names the waiting Resignation movement for both kinds; a malformed key and the links stay as before (decision 6)', () => {
    const MV = '22222222-2222-4222-8222-222222222222'
    const over = { ...base, days_left: -1, last_day: '2026-12-11', tier: -1 }
    const tail = ' A Resignation movement is waiting on Guard Movement for Discipline or Deployment to acknowledge.'
    for (const kind of ['resignation_last_day_hr', 'resignation_last_day_sa']) {
      expect(renderPersonalNotif(kind, { ...over, movement_id: MV }, NO_JOINS).body)
        .toBe(`Juan Test's last working day was Dec 11 and they are still not marked resigned. Original letter: not yet with HR.${tail}`)
      expect(renderPersonalNotif(kind, { ...over, movement_id: 'not-a-uuid' }, NO_JOINS).body).not.toContain('Resignation movement')
      expect(renderPersonalNotif(kind, { ...over, movement_id: 5 }, NO_JOINS).body).not.toContain('Resignation movement')
    }
    // a coming-day notice never carries the sentence, and the hrefs ignore the key
    expect(renderPersonalNotif('resignation_last_day_hr', { ...base, movement_id: MV }, NO_JOINS).body).not.toContain('Resignation movement')
    expect(personalNotifHref('resignation_last_day_hr', { ...over, movement_id: MV }, null, null, true)).toBe(`/dashboard/admin/human-resources/employees/${ID}?tab=documents`)
    expect(personalNotifHref('resignation_last_day_sa', { ...over, movement_id: MV }, null, null, false, true)).toBe(`/dashboard/supervisors-portal/guards/${ID}`)
  })
  it('resignation_movement_filed: filed and no_site read as the plan says, and link to the movement or the queue (only a uuid is trusted)', () => {
    const MV = '22222222-2222-4222-8222-222222222222'
    const p = { movement_id: MV, employee_id: ID, employee_name: 'Juan Test', last_day: '2026-12-11', state: 'filed' }
    expect(renderPersonalNotif('resignation_movement_filed', p, NO_JOINS)).toEqual({
      title: 'Resignation filed automatically',
      body: "Juan Test's last working day (11 Dec 2026) passed with no Resignation movement. It is waiting on Guard Movement: acknowledge it, or cancel it if the guard is staying.",
    })
    expect(renderPersonalNotif('resignation_movement_filed', { ...p, movement_id: undefined, state: 'no_site' }, NO_JOINS)).toEqual({
      title: 'Resignation not filed: no site on record',
      body: "Juan Test's last working day (11 Dec 2026) passed, but the guard has no site on record, so it was not filed automatically. File the Resignation by hand.",
    })
    expect(personalNotifHref('resignation_movement_filed', p, null, null, true)).toBe(`/dashboard/admin/deployment/guard-movement/${MV}`)
    expect(personalNotifHref('resignation_movement_filed', { ...p, state: 'no_site' }, null, null, true)).toBe('/dashboard/admin/deployment/guard-movement')
    expect(personalNotifHref('resignation_movement_filed', { ...p, movement_id: '../x' }, null, null, true)).toBeNull()
  })
  it('the paper line follows the projection: with HR, guard to bring, collected by', () => {
    const body = (paper: string, paper_by?: string) => renderPersonalNotif('resignation_last_day_hr', { ...base, paper, paper_by }, NO_JOINS).body
    expect(body('with_hr')).toContain('Original letter: with HR.')
    expect(body('to_bring')).toContain('Original letter: guard to bring.')
    expect(body('collected', 'Ana SA')).toContain('Original letter: collected by Ana SA.')
  })
  it('links: the SA to the site guard page, HR to the Documents tab; a payload without a valid id gets no link', () => {
    expect(personalNotifHref('resignation_last_day_sa', base, null, null, false, true)).toBe(`/dashboard/supervisors-portal/guards/${ID}`)
    expect(personalNotifHref('resignation_last_day_hr', base, null, null, true)).toBe(`/dashboard/admin/human-resources/employees/${ID}?tab=documents`)
    expect(personalNotifHref('resignation_last_day_hr', { ...base, employee_id: '../x' }, null, null, true)).toBeNull()
    // R1-B7: an SA whose only role is sa cannot open the supervisor portal, so the notice carries no link for them
    expect(personalNotifHref('resignation_last_day_sa', base, null, null, false, false)).toBeNull()
    expect(personalNotifHref('resignation_last_day_sa', base, null, null, true, false)).toBe(`/dashboard/supervisors-portal/guards/${ID}`)
  })
})

describe('personalNotifHref — dmc.signed_scan_by_sa', () => {
  const DET = '55555555-5555-4555-8555-555555555555'
  it('opens the DMC of that store and period', () => {
    expect(personalNotifHref('dmc.signed_scan_by_sa', { detachment_id: DET, period_code: '2026-11-A' }, null, null, true)).toBe(`/dashboard/admin/manhour/dmc/${DET}/2026-11-A`)
  })
  it('falls back to the DMC dashboard for a missing or unsafe id / period code, never putting them in the URL', () => {
    expect(personalNotifHref('dmc.signed_scan_by_sa', null, null, null, true)).toBe('/dashboard/admin/manhour/dmc')
    expect(personalNotifHref('dmc.signed_scan_by_sa', { detachment_id: DET, period_code: '../x' }, null, null, true)).toBe('/dashboard/admin/manhour/dmc')
    expect(personalNotifHref('dmc.signed_scan_by_sa', { detachment_id: 'x', period_code: 'P1' }, null, null, true)).toBe('/dashboard/admin/manhour/dmc')
  })
})

describe('renderPersonalNotif — dmc.signed_scan_by_sa', () => {
  it('shows the stored title and body, or the generic line when the row has none', () => {
    expect(renderPersonalNotif('dmc.signed_scan_by_sa', { title: 'T', body: 'B' }, NO_JOINS)).toEqual({ title: 'T', body: 'B' })
    expect(renderPersonalNotif('dmc.signed_scan_by_sa', {}, NO_JOINS).title).toBe('Signed DMC copy attached by the SA')
  })
})

describe('address-check notices (renderPersonalNotif + link)', () => {
  const EV = { event_id: 7, submitted_on: '2026-12-04' }
  const flagged = (outcome: string, reason = 'wrong_address', extra: Record<string, unknown> = {}) =>
    renderPersonalNotif('accessibility_address_flagged', { ...EV, outcome, reason, ...extra }, NO_JOINS)

  it('flagged: each outcome tells the guard what happened to the address on file (catches the guard being told the wrong thing, or the inbox showing the raw kind code)', () => {
    expect(flagged('restored')).toEqual({
      title: 'Your address update was flagged',
      body: 'Your address update on December 4, 2026 was flagged by your supervisor (Reason: Wrong address). Your address on file was put back to the one before. Please talk to your supervisor or HR.',
    })
    expect(flagged('changed_since').body).toBe(
      'Your address update on December 4, 2026 was flagged by your supervisor (Reason: Wrong address). Your address on file was not changed. Please talk to your supervisor or HR.')
    expect(flagged('disputed').body).toBe(
      'Your address update on December 4, 2026 was flagged by your supervisor (Reason: Wrong address). Your address on file stays as it is. Please talk to your supervisor or HR.')
  })

  it('flagged: the four reason codes read as their labels and an unknown code never prints raw', () => {
    expect(flagged('restored', 'looks_fake').body).toContain('(Reason: Looks fake)')
    expect(flagged('restored', 'could_not_explain').body).toContain("(Reason: Guard couldn't explain)")
    expect(flagged('restored', 'other').body).toContain('(Reason: Other)')
    expect(flagged('restored', 'zzz_raw').body).not.toContain('zzz_raw')
  })

  it('withdrawn and ruled: fixed plain-English copy, no raw kind code, non-empty body', () => {
    const w = renderPersonalNotif('accessibility_address_flag_withdrawn', { ...EV, outcome: 'withdrawn' }, NO_JOINS)
    expect(w).toEqual({ title: 'The flag on your address update was withdrawn', body: 'Your supervisor withdrew the flag on your address update. No action needed.' })
    const r = renderPersonalNotif('accessibility_address_ruled', { ...EV, outcome: 'keep_old' }, NO_JOINS)
    expect(r).toEqual({ title: 'HR finished reviewing your address', body: 'HR finished reviewing your address. Open Accessibility to see the address on file.' })
    for (const n of [w, r]) { expect(n.title).not.toMatch(/accessibility_address/); expect(n.body).not.toBe('') }
  })

  it('flag_date_is_submission_pht_date: submitted 2026-12-04 23:30 PHT, flagged 12-06 → the body names 4 December, never the flag day', () => {
    // the SQL stores submitted_on as the report's PHT date; the notice's own created_at must play no part
    const n = renderPersonalNotif('accessibility_address_flagged',
      { ...EV, outcome: 'restored', reason: 'other', created_at: '2026-12-06T02:00:00+08:00' }, NO_JOINS)
    expect(n.body).toContain('December 4, 2026')
    expect(n.body).not.toContain('December 6')
  })

  it('a missing or malformed submitted_on drops the date instead of printing garbage', () => {
    expect(flagged('restored', 'other', { submitted_on: 'nope' }).body).toMatch(/^Your address update was flagged by your supervisor/)
  })

  it('all three kinds link the guard to the Accessibility form', () => {
    for (const k of ['accessibility_address_flagged', 'accessibility_address_flag_withdrawn', 'accessibility_address_ruled']) {
      expect(personalNotifHref(k, EV, null, null, false)).toBe('/accessibility/new')
    }
  })
})

describe('renderPersonalNotif — dar.claim_clash_decided closed-pay hold outcomes (#2968)', () => {
  const base = { guard_name: 'Juan Test', work_date: '2032-01-05', attempt_detachment_name: 'Site B', site_name: 'Site A' }
  it('hold_kept names the site that keeps the guard and says the line is Borrowed (a fallback "No site counts" here would tell B to file a guard the office just kept at A)', () => {
    expect(renderPersonalNotif('dar.claim_clash_decided', { ...base, outcome: 'hold_kept' }, NO_JOINS)).toEqual({
      title: 'Juan Test counts at Site A',
      body: "The office kept Juan Test's hours at Site A on January 5, 2032. Juan Test is marked Borrowed on your report.",
    })
  })
  it('hold_counted names the reader\'s own site', () => {
    expect(renderPersonalNotif('dar.claim_clash_decided', { ...base, outcome: 'hold_counted' }, NO_JOINS)).toEqual({
      title: 'Juan Test counts at Site B',
      body: 'The office counted Juan Test at Site B on January 5, 2032.',
    })
  })
})

describe('personalNotifHref / renderPersonalNotif — seven_day.* notices', () => {
  const DUTY = '66666666-6666-4666-8666-666666666666'
  const DET = '77777777-7777-4777-8777-777777777777'
  const GUARD = '88888888-8888-4888-8888-888888888888'
  const KINDS = ['created', 'restored', 'site_changed', 'overdue', 'voided', 'submitted', 'resubmitted', 'advance_submitted', 'advance_resubmitted', 'advance_applied',
    'approved', 'returned', 'rejected', 'reopened', 'repeat', 'upcoming']
  // failure caught: a kind with no case falling through to the generic "new notification" card, or a link into the wrong client's tab
  it('every kind has its own card and the day kinds open the tab of their client on the case', () => {
    for (const e of KINDS) {
      const card = renderPersonalNotif(`seven_day.${e}`, { guard_name: 'Sample, Guard', client_kind: 'planet-sports', duty_id: DUTY, day_count: 2, first_work_date: '2027-01-10', last_work_date: '2027-01-11' }, NO_JOINS)
      expect(card.title, e).not.toBe('7th-day duty update')
    }
    expect(personalNotifHref('seven_day.approved', { client_kind: 'planet-sports', duty_id: DUTY }, null, null, false))
      .toBe(`/dashboard/reports/securityassistant/planet-sports/seven-day-duty?case=${DUTY}`)
  })
  it('the batch notice opens the tab on its site and the repeat flag opens the guard history', () => {
    expect(personalNotifHref('seven_day.created', { client_kind: 'mcdonalds', detachment_id: DET }, null, null, false))
      .toBe(`/dashboard/reports/securityassistant/mcdonalds/seven-day-duty?detachment=${DET}`)
    expect(personalNotifHref('seven_day.repeat', { guard_id: GUARD }, null, null, true)).toBe(`/dashboard/employees/${GUARD}/deviations`)
  })
  // failure caught: the day-6 notice opening the tab away from the guard it is about, or a gap in its payload leaving a broken sentence in the bell
  it('the day-6 notice opens its site at the Coming up list and reads as a sentence without a name, site or date', () => {
    expect(personalNotifHref('seven_day.upcoming', { client_kind: 'mcdonalds', detachment_id: DET }, null, null, false))
      .toBe(`/dashboard/reports/securityassistant/mcdonalds/seven-day-duty?detachment=${DET}#coming-up`)
    expect(renderPersonalNotif('seven_day.upcoming', {}, NO_JOINS).body)
      .toBe('A guard is on a 6th straight duty day. Working the next day makes it a 7th-day duty: arrange a reliever, or send an advance request.')
  })
  // failure caught: a discipline flag naming the month the notice is read in (a month-end streak read after the 1st, or a late correction) instead of the month of the streaks
  it('the repeat flag names the month of the streaks, and an advance application says what state the request is in', () => {
    const repeat = renderPersonalNotif('seven_day.repeat', { guard_name: 'Sample, Guard', event_month: '2027-11-01' }, NO_JOINS)
    expect(repeat.title).toContain('November 2027')
    expect(repeat.body).toContain('November 2027')
    expect(repeat.body).not.toContain('this month')
    const applied = (status: string) => renderPersonalNotif('seven_day.advance_applied', { guard_name: 'Sample, Guard', applied_status: status }, NO_JOINS).body
    expect(applied('for_approval')).toContain('waiting for an approver')
    expect(applied('for_approval')).not.toContain('decision')
    expect(applied('approved')).toContain('approval now applies')
    expect(applied('rejected')).toContain('rejection now applies')
  })
  it('a voided notice words the decided state, never a raw status key', () => {
    expect(renderPersonalNotif('seven_day.voided', { guard_name: 'Sample, Guard', was: 'rejected' }, NO_JOINS).body).toContain('was rejected')
    expect(renderPersonalNotif('seven_day.voided', { guard_name: 'Sample, Guard', was: 'pending_sa' }, NO_JOINS).body).toContain('was decided')
  })
  // failure caught: one notice about several guards reading as the first guard alone, or opening that guard's case instead of the approvals page filtered to their SA
  it('a waiting notice about several guards names the submitter and guards and opens the approvals page, filtered to the SA when there is one', () => {
    const SA = '99999999-9999-4999-8999-999999999999'
    const guards = [{ name: 'Sample, Guard A' }, { name: 'Sample, Guard B' }, { name: 'Sample, Guard C' }]
    const p = { client_kind: 'mcdonalds', duty_id: DUTY, guard_name: 'Sample, Guard A', day_count: 4, guard_count: 3, guards, submitted_by_name: 'Sample, SA', sa_id: SA }
    expect(renderPersonalNotif('seven_day.submitted', p, NO_JOINS)).toEqual({
      title: '3 guards waiting for 7th-day duty approval',
      body: 'Sent by Sample, SA. Guards: Sample, Guard A; Sample, Guard B; and 1 more. 4 days in all.',
    })
    expect(renderPersonalNotif('seven_day.resubmitted', { ...p, guard_count: 2, guards: guards.slice(0, 2), submitted_by_name: null, day_count: 2 }, NO_JOINS)).toEqual({
      title: 'Returned 7th-day duty reasons sent again for 2 guards',
      body: 'Guards: Sample, Guard A; Sample, Guard B. 2 days in all.',
    })
    const approvals = '/dashboard/reports/securityassistant/seven-day-approvals'
    expect(personalNotifHref('seven_day.submitted', p, null, null, true)).toBe(`${approvals}?sa=${SA}`)
    expect(personalNotifHref('seven_day.resubmitted', { ...p, sa_id: null }, null, null, true)).toBe(approvals)
    expect(personalNotifHref('seven_day.submitted', { ...p, sa_id: '../x' }, null, null, true)).toBe(approvals)
  })
  // failure caught: one guard with two waiting streaks opening only the first case, or the title counting that guard as several reasons or "1 guards"
  it('one guard with two waiting cases reads as one guard and opens the approvals page', () => {
    const p = { client_kind: 'mcdonalds', duty_id: DUTY, guard_name: 'Sample, Guard', day_count: 3, guard_count: 1, case_count: 2, guards: [{ name: 'Sample, Guard' }], sa_id: null }
    const body = 'Guard: Sample, Guard. 3 days in all.'
    expect(renderPersonalNotif('seven_day.submitted', p, NO_JOINS)).toEqual({ title: '1 guard waiting for 7th-day duty approval', body })
    expect(renderPersonalNotif('seven_day.resubmitted', p, NO_JOINS)).toEqual({ title: 'Returned 7th-day duty reasons sent again for 1 guard', body })
    expect(personalNotifHref('seven_day.submitted', p, null, null, true)).toBe('/dashboard/reports/securityassistant/seven-day-approvals')
  })
  // failure caught: a one-case notice, or one stored before the payload counted guards, losing its own words and case link
  it('a waiting notice about one case, or without a guard count, still reads and opens as its case', () => {
    const p = { client_kind: 'mcdonalds', duty_id: DUTY, guard_name: 'Sample, Guard', day_count: 1 }
    for (const payload of [p, { ...p, guard_count: 1, case_count: 1, sa_id: '99999999-9999-4999-8999-999999999999' }, { ...p, guard_count: 1 }]) {
      expect(renderPersonalNotif('seven_day.submitted', payload, NO_JOINS)).toEqual({ title: '7th-day duty reason waiting for approval', body: 'Sample, Guard: 1 day waiting for an approver.' })
      expect(personalNotifHref('seven_day.submitted', payload, null, null, true)).toBe(`/dashboard/reports/securityassistant/mcdonalds/seven-day-duty?case=${DUTY}`)
    }
  })
  // failure caught: a stored id or client put into the URL unchecked
  it('a malformed id or client never reaches the URL', () => {
    expect(personalNotifHref('seven_day.approved', { client_kind: 'mcdonalds', duty_id: '../x' }, null, null, false)).toBe('/dashboard/reports/securityassistant/mcdonalds/seven-day-duty')
    expect(personalNotifHref('seven_day.approved', { client_kind: 'other', duty_id: DUTY }, null, null, false)).toBeNull()
    expect(personalNotifHref('seven_day.upcoming', { client_kind: 'mcdonalds', detachment_id: '../x' }, null, null, false)).toBe('/dashboard/reports/securityassistant/mcdonalds/seven-day-duty#coming-up')
  })
})

describe('personalNotifHref / renderPersonalNotif — dmc.signed_overdue_sa and dmc.signed_overdue_admin_count', () => {
  const DET = '55555555-5555-4555-8555-555555555555'
  const sa = { detachment_id: DET, client_name: 'McDonalds', period_start: '2026-12-07', period_end: '2026-12-21' }
  it('the SA reminder opens the SA DMC page of the store\'s client on that period', () => {
    expect(personalNotifHref('dmc.signed_overdue_sa', sa, null, null, false)).toBe(`/dashboard/reports/securityassistant/mcdonalds/dtr/dmc?periodStart=2026-12-07&periodEnd=2026-12-21&detachment=${DET}`)
    expect(personalNotifHref('dmc.signed_overdue_sa', { ...sa, client_name: 'Planet Sports' }, null, null, false)).toContain('/planet-sports/dtr/dmc?')
  })
  it('a bad id, a bad date or a client without a DMC page falls back to the SA reports home, never into the URL', () => {
    for (const bad of [{ ...sa, detachment_id: '../x' }, { ...sa, period_start: 'x"><' }, { ...sa, client_name: 'Other Client' }, null]) {
      expect(personalNotifHref('dmc.signed_overdue_sa', bad, null, null, false)).toBe('/dashboard/reports/securityassistant')
    }
  })
  it('the admin count opens the Unsigned DMC tab', () => {
    expect(personalNotifHref('dmc.signed_overdue_admin_count', { count: 3 }, null, null, true)).toBe('/dashboard/admin/manhour/dmc/unsigned')
  })
  it('both show the stored title and body, or a generic line when the row has none', () => {
    for (const k of ['dmc.signed_overdue_sa', 'dmc.signed_overdue_admin_count']) {
      expect(renderPersonalNotif(k, { title: 'T', body: 'B' }, NO_JOINS)).toEqual({ title: 'T', body: 'B' })
      expect(renderPersonalNotif(k, {}, NO_JOINS).title.length).toBeGreaterThan(0)
    }
  })
})
