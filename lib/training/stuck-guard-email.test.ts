import { describe, it, expect } from 'vitest'
import { buildGuardStuckEmailSubject, buildGuardStuckEmailHtml } from './stuck-guard-email'

const base = {
  guardName: 'Dela Cruz, Juan',
  curriculumName: 'EWI Supervisor Training',
  daysStuck: 9,
  neverStarted: false,
  portalUrl: 'https://ewiapp.eaglewatch.ph/dashboard/training',
}

describe('buildGuardStuckEmailSubject', () => {
  it('introduces the track when they never started it', () => {
    expect(buildGuardStuckEmailSubject({ ...base, neverStarted: true }))
      .toBe('You have training waiting: EWI Supervisor Training')
  })

  it('asks them to continue when they started and stalled', () => {
    expect(buildGuardStuckEmailSubject(base))
      .toBe('Continue your training: EWI Supervisor Training')
  })
})

describe('buildGuardStuckEmailHtml', () => {
  it('says the track was assigned — not that they stalled — when never started', () => {
    // A newly-targeted supervisor was never told the track exists, so "you
    // haven't made progress" would be the wrong accusation.
    const html = buildGuardStuckEmailHtml({ ...base, neverStarted: true })
    expect(html).toContain('has been assigned to you')
    expect(html).not.toContain('9 days')
  })

  it('names the stall length when they did start', () => {
    const html = buildGuardStuckEmailHtml(base)
    expect(html).toContain("haven't made progress in 9 days")
  })

  it('links to the portal, and omits the button when the app URL is unknown', () => {
    expect(buildGuardStuckEmailHtml(base)).toContain('href="https://ewiapp.eaglewatch.ph/dashboard/training"')
    // NEXT_PUBLIC_APP_URL is not readable in every environment (see the Vercel
    // sensitive-env limitation), so a missing URL must degrade to text, not to a
    // dead `href="null"` button.
    const noUrl = buildGuardStuckEmailHtml({ ...base, portalUrl: null })
    expect(noUrl).not.toContain('href=')
    expect(noUrl).toContain('My Training')
  })

  it('escapes HTML in the name and track so copy cannot inject markup', () => {
    const html = buildGuardStuckEmailHtml({
      ...base,
      guardName: '<script>x</script>',
      curriculumName: 'A & B "track"',
    })
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('A &amp; B &quot;track&quot;')
  })

  it('always tells them how to challenge a wrong assignment', () => {
    expect(buildGuardStuckEmailHtml(base)).toContain('assigned to you by mistake')
  })
})
