import { describe, it, expect } from 'vitest'
import { buildDisciplineEscalationDigestEmail } from '@/lib/notifications/templates'

const OPTS = { appUrl: 'https://ewiapp.eaglewatch.ph', recipientId: 'user-1' }

describe('buildDisciplineEscalationDigestEmail', () => {
  it('subjects + lists the escalated cases, links to the stalled filter, mandatory footer', () => {
    const { subject, html } = buildDisciplineEscalationDigestEmail(
      [
        { guardName: 'Juan Dela Cruz', blotter: 'BL-2026-001' },
        { guardName: 'Maria Santos', blotter: null },
      ],
      OPTS,
    )
    expect(subject).toBe('Escalated: 2 stalled IAS cases still unactioned')
    expect(html).toContain('Juan Dela Cruz')
    expect(html).toContain('BL-2026-001')
    expect(html).toContain('Maria Santos')
    expect(html).toContain('/dashboard/admin/discipline-cases?status=stalled')
    expect(html).toContain('cannot be turned off')
  })
  it('singularises for one case and escapes HTML', () => {
    const { subject, html } = buildDisciplineEscalationDigestEmail(
      [{ guardName: '<b>x</b>', blotter: null }],
      OPTS,
    )
    expect(subject).toBe('Escalated: 1 stalled IAS case still unactioned')
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;')
    expect(html).not.toContain('<b>x</b>')
  })
})
