import { describe, it, expect } from 'vitest'
import { ciBulkCap, formatCiBulkSummary } from './bulk-summary'

const ok = (processed: number, skipped = 0, failed = 0, skippedNoRecipients?: number) =>
  ({ ok: true as const, processed, skipped, failed, ...(skippedNoRecipients === undefined ? {} : { skippedNoRecipients }) })

describe('ciBulkCap', () => {
  it('status changes cap at 200, emails at 50', () => {
    expect(ciBulkCap('resolved')).toBe(200)
    expect(ciBulkCap('email_sent')).toBe(50)
    expect(ciBulkCap('resend')).toBe(50)
  })
})

describe('formatCiBulkSummary', () => {
  it('a clean run is a success with only the head', () => {
    expect(formatCiBulkSummary('resolved', ok(3))).toEqual({ tone: 'success', message: 'Marked 3 resolved' })
    expect(formatCiBulkSummary('email_sent', ok(1, 0, 0, 0))).toEqual({ tone: 'success', message: 'Reviewed & emailed 1' })
    expect(formatCiBulkSummary('resend', ok(1))).toEqual({ tone: 'success', message: 'Resent 1 email' })
    expect(formatCiBulkSummary('resend', ok(4))).toEqual({ tone: 'success', message: 'Resent 4 emails' })
    expect(formatCiBulkSummary('reopen_unresolved', ok(2))).toEqual({ tone: 'success', message: 'Reopened 2 → Active' })
    expect(formatCiBulkSummary('reopen_resolved', ok(1))).toEqual({ tone: 'success', message: 'Reopened 1 → Resolved' })
  })

  it('skips are a warning and are counted', () => {
    expect(formatCiBulkSummary('resolved', ok(3, 2))).toEqual({ tone: 'warning', message: 'Marked 3 resolved · 2 skipped (already changed)' })
    expect(formatCiBulkSummary('email_sent', ok(2, 0, 0, 1))).toEqual({ tone: 'warning', message: 'Reviewed & emailed 2 · 1 skipped (no recipients)' })
    // A2: a resend row with nobody on To is skipped, not failed — amber, not red.
    expect(formatCiBulkSummary('resend', ok(2, 0, 0, 1))).toEqual({ tone: 'warning', message: 'Resent 2 emails · 1 skipped (no recipients)' })
    expect(formatCiBulkSummary('resend', ok(0, 0, 0, 3))).toEqual({ tone: 'warning', message: '3 skipped (no recipients)' })
  })

  it('a row whose review email is still sending is its own skip, never "already changed"', () => {
    const inFlight = (processed: number, skippedInFlight: number, skipped = 0) => ({ ok: true as const, processed, skipped, failed: 0, skippedInFlight })
    expect(formatCiBulkSummary('resend', inFlight(2, 1))).toEqual({ tone: 'warning', message: 'Resent 2 emails · 1 skipped (an email is still being sent)' })
    expect(formatCiBulkSummary('resend', inFlight(0, 3))).toEqual({ tone: 'warning', message: '3 skipped (an email is still being sent)' })
    expect(formatCiBulkSummary('resend', inFlight(1, 2, 1))).toEqual({ tone: 'warning', message: 'Resent 1 email · 1 skipped (already changed) · 2 skipped (an email is still being sent)' })
    expect(formatCiBulkSummary('resend', inFlight(1, 0))).toEqual({ tone: 'success', message: 'Resent 1 email' })
  })

  it('any failure is an error and says where the incident went', () => {
    expect(formatCiBulkSummary('email_sent', ok(1, 1, 1, 1))).toEqual({
      tone: 'error',
      message: 'Reviewed & emailed 1 · 1 skipped (already changed) · 1 skipped (no recipients) · 1 not sent — left in Resolved & Pending Review',
    })
    expect(formatCiBulkSummary('resend', ok(2, 0, 1))).toEqual({ tone: 'error', message: 'Resent 2 emails · 1 failed to send' })
    expect(formatCiBulkSummary('reopen_resolved', ok(1, 0, 2))).toEqual({ tone: 'error', message: 'Reopened 1 → Resolved · 2 could not be updated — try again' })
  })

  it('a send that failed AND could not be rolled back is its own error line', () => {
    expect(formatCiBulkSummary('email_sent', { ok: true, processed: 1, skipped: 0, failed: 0, skippedNoRecipients: 0, rollbackFailed: 2 })).toEqual({
      tone: 'error',
      message: 'Reviewed & emailed 1 · 2 not sent and could not be moved back — check Reviewed & Emailed',
    })
    // 0 / absent adds nothing
    expect(formatCiBulkSummary('email_sent', { ok: true, processed: 1, skipped: 0, failed: 0, rollbackFailed: 0 })).toEqual({ tone: 'success', message: 'Reviewed & emailed 1' })
  })

  it('nothing processed: no misleading "0" head', () => {
    expect(formatCiBulkSummary('resolved', ok(0, 2))).toEqual({ tone: 'warning', message: '2 skipped (already changed)' })
    expect(formatCiBulkSummary('email_sent', ok(0, 0, 3, 0))).toEqual({ tone: 'error', message: '3 not sent — left in Resolved & Pending Review' })
  })

  it('an { error } result is passed through as an error', () => {
    expect(formatCiBulkSummary('resolved', { error: 'No incidents selected.' })).toEqual({ tone: 'error', message: 'No incidents selected.' })
  })
})

// Failure caught: rows the run never reached go unmentioned, so the admin thinks everything selected was sent.
describe('formatCiBulkSummary: rows not started', () => {
  it('says how many are left and that they are still selected', () => {
    expect(formatCiBulkSummary('resend', { ok: true, processed: 2, skipped: 0, failed: 0, notStarted: ['c', 'd'] }))
      .toEqual({ tone: 'warning', message: 'Resent 2 emails · 2 not started, still selected: send again' })
  })
})

