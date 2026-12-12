import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { proposalEmail } from '@/lib/website-leads/emails'
import { PROPOSAL_SIGNATORY_DEFAULT_TITLE, PROPOSAL_LOGO_URL } from '@/lib/website-leads/proposal-signatory'
import { ProposalContactConfigError, proposalContactMobile, proposalReplyTo } from '@/lib/website-leads/proposal-contact'

// Synthetic signature block: the real name lives in the settings table, never in code.
const SIGNATORY = { name: 'Dana Reyes', title: PROPOSAL_SIGNATORY_DEFAULT_TITLE }

// Synthetic contact values: the real inbox and mobile come from env (PROPOSAL_REPLY_TO, PROPOSAL_CONTACT_MOBILE).
const REPLY_TO = ['proposals+synthetic@example.test', 'proposals-cc+synthetic@example.test']
const MOBILE = '+63 900 000 0001'

beforeEach(() => {
  vi.stubEnv('PROPOSAL_REPLY_TO', ` ${REPLY_TO.join(' , ')} `)
  vi.stubEnv('PROPOSAL_CONTACT_MOBILE', MOBILE)
})
afterEach(() => vi.unstubAllEnvs())

describe('proposalEmail', () => {
  it('subject contains the company name', () => {
    const { subject } = proposalEmail({ company: 'Acme Corp', contactPerson: 'Jane Doe', signatory: SIGNATORY })
    expect(subject).toContain('Acme Corp')
  })

  it('html contains the contact person name', () => {
    const { html } = proposalEmail({ company: 'Acme Corp', contactPerson: 'Jane Doe', signatory: SIGNATORY })
    expect(html).toContain('Jane Doe')
  })

  it('html contains the signatory name and title', () => {
    const { html } = proposalEmail({ company: 'Acme Corp', contactPerson: 'Jane Doe', signatory: SIGNATORY })
    expect(html).toContain(SIGNATORY.name)
    expect(html).toContain(SIGNATORY.title)
  })

  it('renders the branded navy header with the agency name', () => {
    const { html } = proposalEmail({ company: 'Acme Corp', contactPerson: 'Jane Doe', signatory: SIGNATORY })
    expect(html).toContain('EAGLEWATCH SECURITY SERVICES')
    expect(html).toContain('#0b2545') // navy band
  })

  it('loads the logo from the public marketing site', () => {
    const { html } = proposalEmail({ company: 'Acme Corp', contactPerson: 'Jane Doe', signatory: SIGNATORY })
    expect(html).toContain(PROPOSAL_LOGO_URL)
    expect(PROPOSAL_LOGO_URL).toContain('eaglewatch.ph')
  })

  it('renders a "Schedule a site survey" mailto button to the reply-to inbox', () => {
    const { html } = proposalEmail({ company: 'Acme Corp', contactPerson: 'Jane Doe', signatory: SIGNATORY })
    expect(html).toContain('Schedule a site survey')
    // Button mailto → the primary reply-to inbox, cc the rest, subject pre-filled.
    expect(html).toContain(`mailto:${REPLY_TO[0]}`)
    expect(html).toContain(`cc=${REPLY_TO.slice(1).join(',')}`)
    expect(html).toContain(encodeURIComponent('Site survey request — Acme Corp'))
  })

  it('offers reply + call fallbacks with the agency mobile', () => {
    const { html } = proposalEmail({ company: 'Acme Corp', contactPerson: 'Jane Doe', signatory: SIGNATORY })
    expect(html).toContain(MOBILE)
    expect(html.toLowerCase()).toContain('reply to this email')
  })

  it('escapes HTML-unsafe company and contact person (no raw <script> tag in html)', () => {
    // Both company and contactPerson are interpolated into HTML — both must be escaped.
    const { subject, html } = proposalEmail({
      company: 'A & B <script>alert(1)</script>',
      contactPerson: '"><script>bad()</script>',
      signatory: SIGNATORY,
    })
    // Subject is a plain-text email header — company name appears raw (safe there)
    expect(subject).toContain('A & B')
    // HTML must not contain any executable script from either field (body is esc()'d;
    // the mailto subject is encodeURIComponent'd, so neither yields a raw tag)
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('A &amp; B')
    expect(html).not.toContain('<script>alert(1)</script>')
  })

  it('escapes HTML-unsafe contact person name (no raw <script> tag)', () => {
    const { html } = proposalEmail({
      company: 'Safe Corp',
      contactPerson: '"><script>bad()</script>',
      signatory: SIGNATORY,
    })
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })

  it('escapes the signatory name and title', () => {
    const { html } = proposalEmail({
      company: 'Acme Corp',
      contactPerson: 'Jane Doe',
      signatory: { name: 'A <b>B</b>', title: 'T & Co' },
    })
    expect(html).not.toContain('<b>B</b>')
    expect(html).toContain('A &lt;b&gt;B&lt;/b&gt;')
    expect(html).toContain('T &amp; Co')
  })

  it('renders the signature block without a name line when the name is blank', () => {
    const { html } = proposalEmail({
      company: 'Acme Corp',
      contactPerson: 'Jane Doe',
      signatory: { name: '  ', title: PROPOSAL_SIGNATORY_DEFAULT_TITLE },
    })
    expect(html).toContain('Respectfully yours,')
    expect(html).toContain(PROPOSAL_SIGNATORY_DEFAULT_TITLE)
    expect(html).not.toMatch(/<p[^>]*>\s*<\/p>/)
  })
})

describe('proposal contact env', () => {
  // Failure caught: an unset env silently sending proposals with no reply-to inbox and a blank mobile.
  it('throws a config error naming the variable when it is unset or blank (no built-in fallback)', () => {
    vi.stubEnv('PROPOSAL_REPLY_TO', ' , ')
    vi.stubEnv('PROPOSAL_CONTACT_MOBILE', '  ')
    expect(() => proposalReplyTo()).toThrow(ProposalContactConfigError)
    expect(() => proposalReplyTo()).toThrow(/PROPOSAL_REPLY_TO/)
    expect(() => proposalContactMobile()).toThrow(/PROPOSAL_CONTACT_MOBILE/)
    expect(() => proposalEmail({ company: 'Acme Corp', contactPerson: 'Jane Doe', signatory: SIGNATORY })).toThrow(ProposalContactConfigError)
  })

  it('parses and trims the reply-to list, first entry primary', () => {
    expect(proposalReplyTo()).toEqual(REPLY_TO)
    expect(proposalContactMobile()).toBe(MOBILE)
  })
})
