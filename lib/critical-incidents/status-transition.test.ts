import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  buildCiStatusPatch, buildCiReviewRollbackPatch, tooManySelected, isReviewEmailInFlight,
  CI_EMAIL_SEND_LEASE_MS, CI_EMAIL_ACTION_MAX_SECONDS, CI_EMAIL_SEND_DEADLINE_MARGIN_MS, ciEmailSendNotAfter, hasLiveEmailSendClaim,
} from './status-transition'

const base = { actorId: 'u1', now: '2026-10-06T01:00:00.000Z', resolvedAt: null }

describe('buildCiStatusPatch', () => {
  it('unresolved → resolved stamps resolved_* with the actor (P2-9: the only place resolved_by is written)', () => {
    expect(buildCiStatusPatch({ ...base, from: 'unresolved', to: 'resolved', resolutionNotes: 'fixed' })).toEqual({
      status: 'resolved', is_resolved: true, resolved_at: base.now, resolved_by: 'u1', resolution_notes: 'fixed',
    })
  })
  it('unresolved → resolved keeps an earlier resolved_at', () => {
    expect(buildCiStatusPatch({ ...base, from: 'unresolved', to: 'resolved', resolvedAt: '2026-09-01T00:00:00.000Z' }).resolved_at)
      .toBe('2026-09-01T00:00:00.000Z')
  })
  it('resolved → email_sent sets review fields only — never resolved_by', () => {
    const p = buildCiStatusPatch({ ...base, from: 'resolved', to: 'email_sent', reviewerNotes: 'ok' })
    expect(p).toEqual({ status: 'email_sent', review_status: 'reviewed', reviewer_id: 'u1', reviewed_at: base.now, reviewer_notes: 'ok' })
    expect(p).not.toHaveProperty('resolved_by')
  })
  it('resolved → unresolved clears the resolve fields', () => {
    expect(buildCiStatusPatch({ ...base, from: 'resolved', to: 'unresolved' })).toEqual({
      status: 'unresolved', is_resolved: false, resolved_at: null, resolved_by: null, resolution_notes: null,
    })
  })
  it('email_sent → resolved (reopen) resets the review', () => {
    expect(buildCiStatusPatch({ ...base, from: 'email_sent', to: 'resolved' })).toEqual({
      status: 'resolved', review_status: 'pending', reviewer_id: null, reviewed_at: null, reviewer_notes: null,
    })
  })
  it('same status: notes only; no notes → {} (nothing to write)', () => {
    expect(buildCiStatusPatch({ ...base, from: 'resolved', to: 'resolved' })).toEqual({})
    expect(buildCiStatusPatch({ ...base, from: 'resolved', to: 'resolved', resolutionNotes: 'n', reviewerNotes: 'r' }))
      .toEqual({ resolution_notes: 'n', reviewer_notes: 'r' })
    expect(buildCiStatusPatch({ ...base, from: 'unresolved', to: 'unresolved', resolutionNotes: 'n' })).toEqual({})
  })
  it('stage skips throw', () => {
    expect(() => buildCiStatusPatch({ ...base, from: 'unresolved', to: 'email_sent' })).toThrow(/Invalid CI status transition/)
    expect(() => buildCiStatusPatch({ ...base, from: 'email_sent', to: 'unresolved' })).toThrow(/Invalid CI status transition/)
  })
})

describe('buildCiReviewRollbackPatch', () => {
  it('puts the incident back in resolved with the review state it had before the claim', () => {
    expect(buildCiReviewRollbackPatch({ review_status: 'pending', reviewer_id: null, reviewed_at: null }))
      .toEqual({ status: 'resolved', review_status: 'pending', reviewer_id: null, reviewed_at: null })
  })
  it('never touches reviewer_notes — what the reviewer typed for the failed send stays saved (owner decision 2026-10-07)', () => {
    expect(buildCiReviewRollbackPatch({ review_status: 'pending', reviewer_id: null, reviewed_at: null })).not.toHaveProperty('reviewer_notes')
  })
  it('a null prior review_status falls back to pending', () => {
    expect(buildCiReviewRollbackPatch({ review_status: null, reviewer_id: null, reviewed_at: null }).review_status).toBe('pending')
  })
})

describe('tooManySelected', () => {
  it('names the count and the cap', () => {
    expect(tooManySelected(73, 50, true)).toBe('You selected 73 incidents. Email at most 50 in one batch — narrow the selection.')
    expect(tooManySelected(201, 200, false)).toBe('You selected 201 incidents. Change at most 200 in one batch — narrow the selection.')
  })
})

describe('isReviewEmailInFlight (F2: the no-migration resend gate)', () => {
  const now = Date.parse('2026-10-08T10:02:00.000Z')
  const row = (o: Partial<Parameters<typeof isReviewEmailInFlight>[0]>) => ({ status: 'email_sent', reviewed_at: '2026-10-08T10:01:30.000Z', last_emailed_at: null, ...o })
  it('email_sent, reviewed 30s ago, never emailed → in flight', () => {
    expect(isReviewEmailInFlight(row({}), now)).toBe(true)
  })
  it('last_emailed_at earlier than reviewed_at (an older send) → still in flight', () => {
    expect(isReviewEmailInFlight(row({ last_emailed_at: '2026-10-07T00:00:00.000Z' }), now)).toBe(true)
  })
  it('last_emailed_at at or after reviewed_at → the send finished', () => {
    expect(isReviewEmailInFlight(row({ last_emailed_at: '2026-10-08T10:01:30.000Z' }), now)).toBe(false)
    expect(isReviewEmailInFlight(row({ last_emailed_at: '2026-10-08T10:01:45.000Z' }), now)).toBe(false)
  })
  it('claimed more than 2 minutes ago and never emailed → stranded, not in flight (a resend must fix it)', () => {
    expect(isReviewEmailInFlight(row({ reviewed_at: '2026-10-08T09:59:59.000Z' }), now)).toBe(false)
    expect(isReviewEmailInFlight(row({ reviewed_at: '2026-10-08T10:00:00.000Z' }), now)).toBe(true) // exactly 2 min: still in the window
  })
  it('not email_sent, or no reviewed_at → never in flight', () => {
    expect(isReviewEmailInFlight(row({ status: 'resolved' }), now)).toBe(false)
    expect(isReviewEmailInFlight(row({ reviewed_at: null }), now)).toBe(false)
  })
})

// #2915: the send claim's 10-minute lease must outlast any invocation that could still be sending. A server action runs under the
// maxDuration of the page that invoked it; if someone raises one past half the lease, a takeover could start while the first
// sender is still alive and the incident would be emailed twice.
describe('CI email send claim lease', () => {
  function maxDurations(dir: string, out: number[] = []): number[] {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) maxDurations(p, out)
      else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name)) {
        const m = fs.readFileSync(p, 'utf8').match(/^export const maxDuration = (\d+)/m)
        if (m) out.push(Number(m[1]))
      }
    }
    return out
  }
  it('is at least twice the largest maxDuration anywhere in app/', () => {
    const all = maxDurations(path.resolve(process.cwd(), 'app'))
    expect(all.length).toBeGreaterThan(0)
    expect(CI_EMAIL_SEND_LEASE_MS).toBeGreaterThanOrEqual(2 * Math.max(...all) * 1000)
  })
  it('the sender deadline falls before the lease ends, and is measured from the local time before the claim call', () => {
    expect(ciEmailSendNotAfter(1_000)).toBe(1_000 + CI_EMAIL_SEND_LEASE_MS - CI_EMAIL_SEND_DEADLINE_MARGIN_MS)
    expect(CI_EMAIL_SEND_DEADLINE_MARGIN_MS).toBeGreaterThan(0)
  })
  it('hasLiveEmailSendClaim: a claim younger than the lease is live; an old or absent one is not', () => {
    const now = Date.parse('2026-12-02T10:00:00.000Z')
    expect(hasLiveEmailSendClaim({ email_send_claim: 't', email_send_claimed_at: '2026-12-02T09:55:00.000Z' }, now)).toBe(true)
    expect(hasLiveEmailSendClaim({ email_send_claim: 't', email_send_claimed_at: '2026-12-02T09:49:59.000Z' }, now)).toBe(false)
    expect(hasLiveEmailSendClaim({ email_send_claim: null, email_send_claimed_at: null }, now)).toBe(false)
    expect(hasLiveEmailSendClaim({}, now)).toBe(false)
  })
})

// Failure caught: a page an incident email is sent from keeps a shorter limit than the send deadlines are counted from, and the
// action is killed mid-send.
describe('pages that send incident emails', () => {
  it.each([
    'app/dashboard/reports/securityassistant/critical-incident/page.tsx',
    'app/dashboard/reports/securityassistant/critical-incident/[id]/page.tsx',
    'app/dashboard/admin/settings/page.tsx',
  ])('%s exports the action limit', (file) => {
    expect(fs.readFileSync(path.resolve(process.cwd(), file), 'utf8'))
      .toMatch(new RegExp(`^export const maxDuration = ${CI_EMAIL_ACTION_MAX_SECONDS}$`, 'm'))
  })
})

