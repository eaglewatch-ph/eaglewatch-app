import { describe, it, expect } from 'vitest'
import { renderAdminEmailBody } from '@/lib/notifications/admin-email-body'
import type { AdminNotifyInput } from '@/lib/notifications/admin-notify'

function input(body: string): AdminNotifyInput {
  return { type: 'document.expiry_digest', priority: 'high', title: 'Digest', body, allFailed: 'queue' }
}

const INBOX = 'https://ewiapp.eaglewatch.ph/dashboard/admin/notifications'

describe('renderAdminEmailBody', () => {
  it('renders a single-line body as one line (unchanged common case)', () => {
    const html = renderAdminEmailBody(input('A guard has not sounded off.'), INBOX)
    expect(html).toContain('A guard has not sounded off.')
    // One body <p>, no spurious spacer.
    expect(html).not.toContain('height:8px')
  })

  it('preserves newlines instead of collapsing them into a run-on paragraph', () => {
    const body = 'Katiya, Disera M. — Barangay Clearance — in 7 days\n' +
      'Cegudi, Kavo M. — Police Clearance — expired'
    const html = renderAdminEmailBody(input(body), INBOX)
    // Each document line lands in its own <p> — the two names are NOT joined by a space.
    expect(html).toContain('Katiya, Disera M. — Barangay Clearance — in 7 days</p>')
    expect(html).toContain('Cegudi, Kavo M. — Police Clearance — expired</p>')
    expect(html).not.toContain('in 7 days Cegudi')
  })

  it('bolds detachment group headers (— Site —) but not document lines', () => {
    const body = '— UP-Ayala TechnoHub —\nKatiya, Disera M. — Barangay Clearance — in 7 days'
    const html = renderAdminEmailBody(input(body), INBOX)
    // Header: em-dashes stripped, bold weight.
    expect(html).toContain('font-weight:600; color:#0f172a">UP-Ayala TechnoHub</p>')
    // Document line: keeps its inline em-dashes, normal weight.
    expect(html).toContain('>Katiya, Disera M. — Barangay Clearance — in 7 days</p>')
  })

  it('turns a blank line (paragraph break) into vertical space, not a collapsed gap', () => {
    const body = 'Per-SA summary:\nAvila, R. — worked 8h\n\nOpen the payroll page.'
    const html = renderAdminEmailBody(input(body), INBOX)
    expect(html).toContain('height:8px')
    expect(html).toContain('Open the payroll page.</p>')
  })

  it('escapes HTML in the body', () => {
    const html = renderAdminEmailBody(input('5 < 10 & "quoted"'), INBOX)
    expect(html).toContain('5 &lt; 10 &amp; &quot;quoted&quot;')
  })
})
