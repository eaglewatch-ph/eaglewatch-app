import { describe, it, expect } from 'vitest'
import {
  recipientsForEvent,
  EVENT_TO_KIND,
  filterCancelledRegistryRecipients,
} from '@/lib/guard-requests/notifications'

describe('recipientsForEvent', () => {
  it('Filed (Pending) — co-guards (Swap/Consec only) + admin pool', () => {
    expect(recipientsForEvent('filed', { requestType: 'swap_day_off' })).toEqual(
      new Set(['coguards', 'admin_pool'])
    )
    expect(recipientsForEvent('filed', { requestType: 'consecutive_day_off' })).toEqual(
      new Set(['coguards', 'admin_pool'])
    )
    expect(recipientsForEvent('filed', { requestType: 'vacation_leave' })).toEqual(
      new Set(['admin_pool'])
    )
    expect(recipientsForEvent('filed', { requestType: 'transfer' })).toEqual(
      new Set(['admin_pool'])
    )
  })

  it('Approved — subject guard + supervisor', () => {
    expect(recipientsForEvent('approved', { requestType: 'vacation_leave' })).toEqual(
      new Set(['subject_guard', 'supervisor'])
    )
  })

  it('Flagged — subject guard + supervisor', () => {
    expect(recipientsForEvent('flagged', { requestType: 'vacation_leave' })).toEqual(
      new Set(['subject_guard', 'supervisor'])
    )
  })

  it('Cancelled by supervisor — subject guard + admin', () => {
    expect(recipientsForEvent('cancelled', { requestType: 'vacation_leave', actorRole: 'supervisor' })).toEqual(
      new Set(['subject_guard', 'admin_pool'])
    )
  })

  it('Cancelled by admin — subject guard + supervisor', () => {
    expect(recipientsForEvent('cancelled', { requestType: 'vacation_leave', actorRole: 'admin' })).toEqual(
      new Set(['subject_guard', 'supervisor'])
    )
  })

  it('Resubmitted — admin pool (co-guards only if dates changed)', () => {
    expect(recipientsForEvent('resubmitted', { requestType: 'swap_day_off', datesChanged: false })).toEqual(
      new Set(['admin_pool'])
    )
    expect(recipientsForEvent('resubmitted', { requestType: 'swap_day_off', datesChanged: true })).toEqual(
      new Set(['admin_pool', 'coguards'])
    )
  })

  it('Materialized — subject guard', () => {
    expect(recipientsForEvent('materialized', { requestType: 'vacation_leave' })).toEqual(
      new Set(['subject_guard'])
    )
  })

  it('Auto-returned — subject guard', () => {
    expect(recipientsForEvent('auto_returned', { requestType: 'swap_day_off' })).toEqual(
      new Set(['subject_guard'])
    )
  })

  it('Materialization blocked — filing supervisor (mirrors the pg_cron-era SQL insert)', () => {
    expect(recipientsForEvent('materialization_blocked', { requestType: 'vacation_leave' })).toEqual(
      new Set(['supervisor'])
    )
  })
})

describe('registry-activated request events', () => {
  it('approved/flagged map to the kinds whose registry audience = filing_supervisor + subject_guard', () => {
    expect(EVENT_TO_KIND.approved).toBe('request_approved')
    expect(EVENT_TO_KIND.flagged).toBe('request_flagged')
  })

  it('cancelled maps to request_cancelled (registry union audience + actor-conditional filter)', () => {
    expect(EVENT_TO_KIND.cancelled).toBe('request_cancelled')
  })

  it('the three cron-fired events map to their kinds (fired by the guard-requests-materialize route)', () => {
    expect(EVENT_TO_KIND.materialized).toBe('request_materialized')
    expect(EVENT_TO_KIND.auto_returned).toBe('request_auto_returned')
    expect(EVENT_TO_KIND.materialization_blocked).toBe('request_materialization_blocked')
  })
})

describe('filterCancelledRegistryRecipients', () => {
  const subject = 'subject-uid'
  const sup = 'sup-uid'
  const adminA = 'admin-a'
  const adminB = 'admin-b'
  const union = [subject, sup, adminA, adminB]
  const base = {
    filingSupervisorId: sup,
    subjectGuardUserId: subject,
    adminUserIds: [adminA, adminB],
  }

  it('supervisor cancelled own request — drops the filing supervisor, keeps admins + subject (legacy parity)', () => {
    expect(filterCancelledRegistryRecipients(union, { ...base, actorRole: 'supervisor' }))
      .toEqual([subject, adminA, adminB])
  })

  it('admin cancelled — drops the admin pool, keeps subject + filing supervisor (legacy parity)', () => {
    expect(filterCancelledRegistryRecipients(union, { ...base, actorRole: 'admin' }))
      .toEqual([subject, sup])
  })

  it('admin cancelled — a filing supervisor who also holds the admin role is kept (legacy notified them via the supervisor leg)', () => {
    expect(
      filterCancelledRegistryRecipients(union, {
        ...base,
        actorRole: 'admin',
        adminUserIds: [adminA, adminB, sup],
      }),
    ).toEqual([subject, sup])
  })

  it('no actor context (defensive) — legacy notified the subject guard alone', () => {
    expect(filterCancelledRegistryRecipients(union, base)).toEqual([subject])
  })

  it('subtractive, not an allow-list — an owner-added recipient outside the legacy set survives', () => {
    const detachmentSup = 'detachment-sup-uid'
    expect(
      filterCancelledRegistryRecipients([...union, detachmentSup], { ...base, actorRole: 'admin' }),
    ).toEqual([subject, sup, detachmentSup])
    expect(
      filterCancelledRegistryRecipients([...union, detachmentSup], { ...base, actorRole: 'supervisor' }),
    ).toEqual([subject, adminA, adminB, detachmentSup])
  })

  it('tolerates a null subject guard (no linked account) without widening the audience', () => {
    expect(
      filterCancelledRegistryRecipients([sup, adminA], {
        ...base,
        subjectGuardUserId: null,
        actorRole: 'admin',
      }),
    ).toEqual([sup])
    expect(filterCancelledRegistryRecipients([sup, adminA], { ...base, subjectGuardUserId: null }))
      .toEqual([])
  })
})
