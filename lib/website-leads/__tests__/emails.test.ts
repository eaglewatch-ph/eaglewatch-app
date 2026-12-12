import { describe, it, expect } from 'vitest'
import { leadInboxUrl, instantLeadEmail, digestEmail } from '@/lib/website-leads/emails'
import type { LeadDigest } from '@/lib/website-leads/digest'

const APP = 'https://ewiapp.eaglewatch.ph'

describe('leadInboxUrl', () => {
  it('builds an absolute tab+row deep-link', () => {
    expect(leadInboxUrl('inquiry', 'abc', APP)).toBe(
      'https://ewiapp.eaglewatch.ph/dashboard/admin/website-leads?tab=inquiries&row=abc')
    expect(leadInboxUrl('application', 'xyz', APP)).toContain('tab=applications&row=xyz')
  })
})

describe('instantLeadEmail', () => {
  it('inquiry: subject names the company; body links to the row', () => {
    const { subject, html } = instantLeadEmail('inquiry',
      { id: 'i1', company: 'Acme Corp', contactPerson: 'Juan', numGuards: 8, detail: 'Lobby', source: 'google / cpc' }, APP)
    expect(subject).toContain('Acme Corp')
    expect(html).toContain('/website-leads?tab=inquiries&row=i1')
    expect(html).toContain('8')
  })
})

describe('HTML escaping (XSS)', () => {
  it('neutralizes HTML in lead-supplied fields', () => {
    const { html } = instantLeadEmail('inquiry',
      { id: 'x', company: '<img src=x onerror=alert(1)>', contactPerson: '"><script>bad()</script>' }, APP)
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;img src=x') // escaped, not executable
  })
})

describe('digestEmail', () => {
  it('subject summarizes counts; renders the stale section', () => {
    const digest: LeadDigest = {
      newLeads: [{ id: 'n1', label: 'New Co', sub: '5 guards', status: 'new', ageDays: 1, idleDays: 1 }],
      won: [], lost: [],
      stale: [{ id: 's1', label: 'Slow Co', sub: null, status: 'contacted', ageDays: 9, idleDays: 9 }],
      openByStage: [{ status: 'new', count: 1 }], isEmpty: false,
    }
    const { subject, html } = digestEmail('inquiry', digest, APP, { since: '2026-06-12', now: '2026-06-16' })
    expect(subject).toMatch(/Client Leads/)
    expect(html).toContain('Slow Co')
    expect(html).toContain('/website-leads?tab=inquiries&row=s1')
  })
})

import { applicantStatusChangeEmail, surveyReminderEmail } from '@/lib/website-leads/emails'

describe('surveyReminderEmail', () => {
  it('builds a navy-header email with escaped company + when-line', () => {
    const { subject, html } = surveyReminderEmail({
      company: 'Acme, Inc.', contactPerson: 'Jane', date: '2026-07-01', note: 'gate B',
      daysUntil: 1, inboxUrl: 'https://x/dashboard/admin/website-leads?row=1',
    })
    expect(subject).toContain('Site survey reminder')
    expect(subject).toContain('Acme, Inc.')
    expect(html).toContain('#0b2545')               // navy header
    expect(html).toContain('tomorrow')              // daysUntil === 1
    expect(html).toContain('Acme, Inc.')            // company present
    expect(html).toContain('href="https://x/dashboard/admin/website-leads?row=1"')
  })
})

describe('applicantStatusChangeEmail', () => {
  it('returns subject + html containing the friendly EN label and next step', () => {
    const { subject, html } = applicantStatusChangeEmail({
      fullName: 'Juan Dela Cruz', statusKey: 'interview', lang: 'en',
      statusUrl: 'https://ewiapp.eaglewatch.ph/applicant-status',
    })
    expect(subject.length).toBeGreaterThan(0)
    expect(html).toContain('Eaglewatch')
    expect(html.toLowerCase()).toContain('interview')
    expect(html).toContain('applicant-status') // link back to the status page
  })

  it('escapes html-unsafe characters in the applicant name', () => {
    const { html } = applicantStatusChangeEmail({
      fullName: '<script>x</script>', statusKey: 'hired', lang: 'en',
      statusUrl: 'https://ewiapp.eaglewatch.ph/applicant-status',
    })
    expect(html).not.toContain('<script>x</script>')
    expect(html).toContain('&lt;script&gt;')
  })
})
