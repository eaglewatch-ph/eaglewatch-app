import { describe, it, expect } from 'vitest'
import { buildDisciplineNudgeEmail, buildDisciplineNudgeDigestEmail, buildEmailContent } from '@/lib/notifications/templates'

describe('buildDisciplineNudgeEmail', () => {
  const base = { guardName: 'Juan', blotter: 'IAS-2026-0007', actorName: 'Admin', iasId: 'abc-123' }
  it('subject includes the blotter when present', () => {
    expect(buildDisciplineNudgeEmail(base, { appUrl: 'https://x', recipientId: 'u1' }).subject).toContain('IAS-2026-0007')
  })
  it('CTA deep-links to ?case=<iasId>', () => {
    expect(buildDisciplineNudgeEmail(base, { appUrl: 'https://x', recipientId: 'u1' }).html)
      .toContain('/dashboard/admin/discipline-cases?case=abc-123')
  })
  it('escapes guard names', () => {
    expect(buildDisciplineNudgeEmail({ ...base, guardName: '<b>x</b>' }, { appUrl: 'https://x', recipientId: null }).html)
      .toContain('&lt;b&gt;x&lt;/b&gt;')
  })
  it('uses the mandatory footer (no unsubscribe link)', () => {
    const { html } = buildDisciplineNudgeEmail(base, { appUrl: 'https://x', recipientId: 'u1' })
    expect(html).toContain('required Eaglewatch notification')
    expect(html).not.toContain('Unsubscribe from this kind')
  })
})

describe('buildDisciplineNudgeDigestEmail', () => {
  const opts = { appUrl: 'https://x', recipientId: 'u', actorName: 'Adm' }
  it('subject pluralizes correctly', () => {
    expect(buildDisciplineNudgeDigestEmail([{ guardName: 'A', blotter: '1' }], opts).subject)
      .toBe('1 stalled IAS case needs action')
    expect(buildDisciplineNudgeDigestEmail([{ guardName: 'A', blotter: '1' }, { guardName: 'B', blotter: '2' }], opts).subject)
      .toBe('2 stalled IAS cases need action')
  })
  it('caps the list at 15 and shows "+N more"', () => {
    const cases = Array.from({ length: 18 }, (_, i) => ({ guardName: `G${i}`, blotter: `B${i}` }))
    expect(buildDisciplineNudgeDigestEmail(cases, opts).html).toContain('+3 more')
  })
  it('CTA deep-links to the stalled view', () => {
    expect(buildDisciplineNudgeDigestEmail([{ guardName: 'A', blotter: '1' }], opts).html)
      .toContain('/dashboard/admin/discipline-cases?status=stalled')
  })
})

describe('buildEmailContent: request_materialization_blocked still_busy (stuck transfer)', () => {
  const request = {
    id: 'r1', request_type: 'transfer' as const, start_date: '2026-11-01', end_date: null, status: 'approved' as const,
    guard_full_name: 'Cruz, Juan', detachment_name: 'Alpha', supervisor_full_name: null, admin_note: null,
  }
  it('renders the same wording as the in-app notice', () => {
    const { subject, html } = buildEmailContent(
      'request_materialization_blocked',
      { block_reason: 'still_busy', first_night: '2026-11-01', nights: 7 },
      request, 'https://x/dashboard/notifications', 'u1', 'https://x',
    )
    expect(subject).toBe('Transfer request for Cruz, Juan has not started yet')
    expect(html).toContain('was not applied on 7 nightly runs since')
    expect(html).toContain('It keeps retrying; ask an admin to check, or cancel the request.')
  })
  it('any other block reason keeps the generic fallback', () => {
    const { subject } = buildEmailContent('request_materialization_blocked', { block_reason: 'store_closed' }, request, 'https://x/i', 'u1', 'https://x')
    expect(subject).toBe('[Eaglewatch] An approved request could not start')
  })
})
