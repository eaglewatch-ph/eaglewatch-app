// Regression cover for the digest run-on-paragraph bug. renderAdminEmailBody
// got the line-by-line fix in #695; renderSupervisorEmailBody never did, so the
// live supervisor document-expiry digest was rendering as one paragraph. Both
// now share this renderer.
import { describe, it, expect } from 'vitest'
import { renderBodyLines, escapeHtml } from '@/lib/notifications/email-body-lines'

describe('renderBodyLines', () => {
  it('renders each line separately — newlines must NOT collapse', () => {
    const html = renderBodyLines('Alpha\nBravo\nCharlie')
    expect(html.match(/<p /g) ?? []).toHaveLength(3)
    expect(html).toContain('Alpha')
    expect(html).toContain('Bravo')
    // The failure mode this guards: one <p> containing everything.
    expect(html).not.toMatch(/Alpha\s*Bravo/)
  })

  it('renders a single-line body as exactly one line, unchanged', () => {
    expect(renderBodyLines('Just one line').match(/<p /g) ?? []).toHaveLength(1)
  })

  it('promotes "— Group —" to a bold sub-header, not a normal row', () => {
    const html = renderBodyLines('— A&F MOA —\nDela Cruz, R. — 18 consecutive days — since Aug 1')
    expect(html).toContain('font-weight:600')
    // The em-dashes are stripped from the rendered header text.
    expect(html).toContain('A&amp;F MOA')
    expect(html).not.toContain('— A&amp;F MOA —')
  })

  it('turns a blank line into vertical space rather than a collapsed gap', () => {
    expect(renderBodyLines('Alpha\n\nBravo')).toContain('height:8px')
  })

  it('escapes HTML in body content', () => {
    expect(renderBodyLines('<script>alert(1)</script>')).toContain('&lt;script&gt;')
  })
})

describe('escapeHtml', () => {
  it('escapes all five entities', () => {
    expect(escapeHtml(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;')
  })
})
