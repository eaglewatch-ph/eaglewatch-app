import { describe, it, expect } from 'vitest'
import {
  emailUsable, filterNoLoginRows, inviteStateFor, planNoLoginInvites, summarizeByDetachment, type NoLoginRow,
} from './no-login'

const NOW = Date.parse('2026-03-10T00:00:00Z')
const row = (over: Partial<NoLoginRow>): NoLoginRow => ({
  id: 'e1', name: 'Sample Guard', code: 'G-1', type: 'guard', position: null, status: 'on_duty',
  detachmentId: 'd1', detachment: 'Demo Store', email: 'one@example.test', isPlaceholder: false,
  invite: 'never', inviteExpiresAt: null, ...over,
})

describe('who a "Send invites" click e-mails', () => {
  // The failures caught: somebody with a live link is e-mailed again, or an expired link blocks a new one forever.
  it('leaves out a live invite and includes an expired one', () => {
    const live = inviteStateFor([{ consumed_at: null, expires_at: '2026-03-12T00:00:00+00:00' }], NOW)
    const expired = inviteStateFor([{ consumed_at: null, expires_at: '2026-03-01T00:00:00+00:00' }], NOW)
    expect([live.state, expired.state]).toEqual(['waiting', 'expired'])
    const plan = planNoLoginInvites([row({ id: 'live', invite: live.state }), row({ id: 'old', invite: expired.state })], { includeDiscipline: false })
    expect(plan.send.map((t) => t.employeeId)).toEqual(['old'])
    expect(plan.leftOut.alreadyInvited).toBe(1)
  })

  // The failure caught: an SA, supervisor or placeholder record gets a link that cannot link them, or an AWOL guard is e-mailed by default.
  it('leaves out people an invite cannot link, discipline statuses and unusable addresses', () => {
    const people = [
      row({ id: 'sa', type: 'sa' }), row({ id: 'sup', type: 'supervisor' }), row({ id: 'ph', isPlaceholder: true }),
      row({ id: 'awol', status: 'awol_confirmed' }), row({ id: 'fake', email: 'x@eaglewatch.com.ph' }), row({ id: 'none', email: null }),
    ]
    const plan = planNoLoginInvites(people, { includeDiscipline: false })
    expect(plan.send).toEqual([])
    expect(plan.leftOut).toEqual({ noEmail: 2, alreadyInvited: 0, discipline: 1, notByInvite: 3 })
    const withTyped = planNoLoginInvites(people, { includeDiscipline: true, typedEmail: { id: 'none', email: ' typed@example.test ' } })
    expect(withTyped.send.map((t) => [t.employeeId, t.email])).toEqual([['awol', 'one@example.test'], ['none', 'typed@example.test']])
  })
})

describe('what a "Send invites" click tells the server', () => {
  // The failure caught: without the address the list showed, the server cannot tell a corrected address from a typed one.
  it('states the address on file beside the one to send to', () => {
    const plan = planNoLoginInvites([row({ id: 'a' }), row({ id: 'none', email: null })], {
      includeDiscipline: false, typedEmail: { id: 'none', email: 'typed@example.test' },
    })
    expect(plan.send.map((t) => [t.email, t.expectedEmail])).toEqual([['one@example.test', 'one@example.test'], ['typed@example.test', null]])
  })
})

describe('the list and its summary', () => {
  // The failure caught: the CSV or the page shows people the chosen filters should have removed.
  it('filters by detachment (including none), usable e-mail and accent-free name or code search', () => {
    const rows = [row({ id: 'a', name: 'Niño Sample' }), row({ id: 'b', detachmentId: null, detachment: null, email: null, code: 'G-2' })]
    expect(filterNoLoginRows(rows, { det: 'none' }).map((r) => r.id)).toEqual(['b'])
    expect(filterNoLoginRows(rows, { email: 'yes' }).map((r) => r.id)).toEqual(['a'])
    expect(filterNoLoginRows(rows, { q: 'nino' }).map((r) => r.id)).toEqual(['a'])
    expect(filterNoLoginRows(rows, { q: 'g-2' }).map((r) => r.id)).toEqual(['b'])
    expect(emailUsable('not-an-address')).toBe(false)
  })

  // The failure caught: "No detachment" vanishes from the summary, or the share is taken over the wrong denominator.
  it('counts no-login against current employees, largest first, with No detachment as its own line', () => {
    const at = (detachmentId: string | null, noLogin: boolean) => ({ detachmentId, detachment: detachmentId && `Store ${detachmentId}`, noLogin })
    expect(summarizeByDetachment([at('d1', true), at('d1', false), at(null, true), at(null, true), at('d2', false)])).toEqual([
      { id: 'none', name: 'No detachment', noLogin: 2, current: 2 },
      { id: 'd1', name: 'Store d1', noLogin: 1, current: 2 },
    ])
  })
})
