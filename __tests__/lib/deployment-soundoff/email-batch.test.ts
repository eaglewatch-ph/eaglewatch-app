import { describe, it, expect } from 'vitest'
import {
  groupArrivalEmails,
  buildArrivalBatchEmail,
  countOthersOverdue,
  type ArrivalEmailItem,
} from '@/lib/deployment-soundoff/email-batch'

const item = (kind: string, recipients: string[], guard: string, movementId: string): ArrivalEmailItem => ({
  kind: kind as ArrivalEmailItem['kind'],
  recipientIds: recipients,
  movementId,
  payload: {
    guard_full_name: guard, detachment_name: 'Planet Sports Naga', shift: 'DS',
    effective_date: '2026-07-23', deadline: '2026-07-23T00:30:00.000Z',
  },
})

describe('groupArrivalEmails', () => {
  it('groups per (recipient, kind) preserving item order', () => {
    const sink = [
      item('arrival_soundoff_officer_escalation', ['u1', 'u2'], 'Guard A', 'm1'),
      item('arrival_soundoff_officer_escalation', ['u1'], 'Guard B', 'm2'),
      item('arrival_soundoff_overdue', ['u1'], 'Guard C', 'm3'),
    ]
    const groups = groupArrivalEmails(sink)
    expect(groups).toHaveLength(3) // u1×officer(2 items), u2×officer(1), u1×overdue(1)
    const u1officer = groups.find(g => g.recipientId === 'u1' && g.kind === 'arrival_soundoff_officer_escalation')
    expect(u1officer?.items.map(i => i.payload.guard_full_name)).toEqual(['Guard A', 'Guard B'])
  })
})

describe('countOthersOverdue', () => {
  it('counts scan-wide overdue obligations not in this email', () => {
    const scanned = [
      { movementId: 'm1', state: 'overdue' }, { movementId: 'm2', state: 'overdue' },
      { movementId: 'm3', state: 'overdue' }, { movementId: 'm4', state: 'pending' },
    ]
    expect(countOthersOverdue(scanned, ['m1', 'm2'])).toBe(1) // only m3
  })
})

describe('buildArrivalBatchEmail', () => {
  it('lists every guard and appends the others-overdue line', () => {
    const items = [
      item('arrival_soundoff_officer_escalation', ['u1'], 'Guard A', 'm1'),
      item('arrival_soundoff_officer_escalation', ['u1'], 'Guard B', 'm2'),
    ]
    const { subject, html } = buildArrivalBatchEmail(
      'arrival_soundoff_officer_escalation', items, 3,
      'https://x/dashboard/notifications', 'https://x')
    expect(subject).toContain('2') // count in subject
    expect(html).toContain('Guard A')
    expect(html).toContain('Guard B')
    expect(html).toContain('Planet Sports Naga')
    expect(html).toContain('3 other guard') // "…and 3 other guards are currently overdue"
  })
  it('singular forms for 1 item / 1 other', () => {
    const { subject, html } = buildArrivalBatchEmail(
      'arrival_soundoff_overdue', [item('arrival_soundoff_overdue', ['u1'], 'Guard A', 'm1')], 1,
      'https://x/dashboard/notifications', 'https://x')
    expect(subject).not.toContain('0')
    expect(html).toContain('1 other guard is')
  })
  it('HTML-escapes guard and detachment names (parity with templates.ts)', () => {
    const hostile: ArrivalEmailItem = {
      kind: 'arrival_soundoff_overdue',
      recipientIds: ['u1'],
      movementId: 'm1',
      payload: {
        guard_full_name: '<b>Guard & "X"</b>', detachment_name: "<img src=x> & 'Site'", shift: '<DS>',
        effective_date: '2026-07-23', deadline: '2026-07-23T00:30:00.000Z',
      },
    }
    const { html } = buildArrivalBatchEmail(
      'arrival_soundoff_overdue', [hostile], 0,
      'https://x/dashboard/notifications', 'https://x')
    expect(html).toContain('&lt;b&gt;')
    expect(html).toContain('&amp;')
    expect(html).toContain('&quot;X&quot;')
    expect(html).not.toContain('<b>Guard')
    expect(html).not.toContain('<img src=x>')
    expect(html).not.toContain('<DS>')
  })
  it('omits the others line at zero', () => {
    const { html } = buildArrivalBatchEmail(
      'arrival_soundoff_overdue', [item('arrival_soundoff_overdue', ['u1'], 'Guard A', 'm1')], 0,
      'https://x/dashboard/notifications', 'https://x')
    expect(html).not.toContain('other guard')
  })
  it('wraps the body in the Arial/max-width container (parity with templates.ts wrap())', () => {
    const { html } = buildArrivalBatchEmail(
      'arrival_soundoff_overdue', [item('arrival_soundoff_overdue', ['u1'], 'Guard A', 'm1')], 0,
      'https://x/dashboard/notifications', 'https://x')
    expect(html).toMatch(/^<div style="font-family:Arial/)
    expect(html).toContain('max-width:520px')
    expect(html).toMatch(/<\/div>$/)
  })
  it('admin kinds: dashboard link + others line + no unsubscribe', () => {
    const { html } = buildArrivalBatchEmail(
      'arrival_soundoff_overdue', [item('arrival_soundoff_overdue', ['u1'], 'Guard A', 'm1')], 2,
      'https://x/dashboard/notifications', 'https://x')
    expect(html).toContain('/dashboard/admin/deployment/arrival-soundoffs')
    expect(html).toContain('2 other guards are')
    expect(html).not.toContain('Unsubscribe')
  })
  it('reminder kind: guard-facing link, NO others line even when othersOverdue > 0', () => {
    const { html } = buildArrivalBatchEmail(
      'arrival_soundoff_reminder', [item('arrival_soundoff_reminder', ['u1'], 'Guard A', 'm1')], 5,
      'https://x/dashboard/notifications', 'https://x')
    // Guard must never see org-wide overdue counts or admin routes.
    expect(html).not.toContain('other guard')
    expect(html).not.toContain('/dashboard/admin')
    expect(html).toContain('https://x/dashboard/notifications')
  })
  it('reminder kind: appends the unsubscribe footer when provided', () => {
    const footer = '<p>UNSUB-FOOTER</p>'
    const { html } = buildArrivalBatchEmail(
      'arrival_soundoff_reminder', [item('arrival_soundoff_reminder', ['u1'], 'Guard A', 'm1')], 0,
      'https://x/dashboard/notifications', 'https://x', footer)
    expect(html).toContain('UNSUB-FOOTER')
    // Footer sits inside the container, after the body.
    expect(html.indexOf('UNSUB-FOOTER')).toBeGreaterThan(html.indexOf('Guard A'))
  })
})
