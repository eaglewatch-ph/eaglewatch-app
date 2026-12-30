import { describe, test, expect } from 'vitest'
import {
  buildIncidentEmailHtml,
  buildIncidentEmailSubject,
  resolveRiskKey,
  isImageUrl,
  RISK_BAND_COLORS,
  MAX_INLINE_PHOTOS,
} from './incident-email-template'

const base = {
  riskCategory: 'red',
  incidentDate: '2026-08-13T02:00:00.000Z',
  reportedAt: '2026-08-13T03:00:00.000Z',
  resolvedAt: null,
  locationName: 'Store 126',
  saName: 'Digu, Zufono C.',
  incidentType: 'Robbery',
  criticalityRating: 8,
  agencyRating: 6,
  guardRating: 3,
  narrative: { what: 'A guard reported a theft.' },
  reportUrl: 'https://ewiapp.eaglewatch.ph/dashboard/reports/securityassistant/critical-incident/abc',
}

describe('resolveRiskKey', () => {
  test('maps the four canonical categories', () => {
    expect(resolveRiskKey('blue')).toBe('blue')
    expect(resolveRiskKey('red')).toBe('red')
    expect(resolveRiskKey('orange')).toBe('orange')
    expect(resolveRiskKey('green')).toBe('green')
  })

  test('recovers the category from the test-copy prefix', () => {
    expect(resolveRiskKey('[TEST] red')).toBe('red')
  })

  test('is case-insensitive and tolerates padding', () => {
    expect(resolveRiskKey('  RED  ')).toBe('red')
  })

  test('returns null for an unknown value', () => {
    expect(resolveRiskKey('magenta')).toBeNull()
    expect(resolveRiskKey('')).toBeNull()
    expect(resolveRiskKey(null)).toBeNull()
  })
})

describe('buildIncidentEmailSubject', () => {
  test('keeps the established shape (owner mail filters key on it)', () => {
    expect(buildIncidentEmailSubject({ riskCategory: 'red', locationName: 'Store 126', incidentDate: base.incidentDate }))
      .toBe('[EAGLEWATCH] RED Incident — Store 126 — 8/13/2026')
  })

  test('falls back when the location is missing', () => {
    expect(buildIncidentEmailSubject({ riskCategory: 'blue', locationName: null, incidentDate: base.incidentDate }))
      .toContain('Unknown Location')
  })
})

describe('buildIncidentEmailHtml — branding', () => {
  test('renders the risk band in that category’s colour', () => {
    expect(buildIncidentEmailHtml({ ...base, riskCategory: 'orange' })).toContain(RISK_BAND_COLORS.orange)
  })

  test('Code Blue is treated as the most critical, not a calm colour', () => {
    const html = buildIncidentEmailHtml({ ...base, riskCategory: 'blue' })
    expect(html).toContain('CODE BLUE — HIGHLY CRITICAL')
  })

  test('an unknown category still renders, with a neutral band', () => {
    const html = buildIncidentEmailHtml({ ...base, riskCategory: 'magenta' })
    expect(html).toContain('MAGENTA')
    expect(html).not.toContain(RISK_BAND_COLORS.red)
  })

  test('a test copy keeps its [TEST] marker visible in the band', () => {
    expect(buildIncidentEmailHtml({ ...base, riskCategory: '[TEST] red' })).toContain('[TEST] RED')
  })

  test('carries the logo and uses inline styles only', () => {
    const html = buildIncidentEmailHtml(base)
    expect(html).toContain('https://eaglewatch.ph/logo.png')
    expect(html).not.toContain('<style')
    expect(html).not.toContain('class=')
  })
})

describe('buildIncidentEmailHtml — incident type', () => {
  test('headlines the incident type under the band', () => {
    const html = buildIncidentEmailHtml(base)
    expect(html).toContain('Incident type')
    expect(html).toContain('>Robbery<')
  })

  test('falls back to a generic headline for an unclassified incident', () => {
    expect(buildIncidentEmailHtml({ ...base, incidentType: null })).toContain('Unclassified incident')
    expect(buildIncidentEmailHtml({ ...base, incidentType: '   ' })).toContain('Unclassified incident')
  })

  test('escapes the incident type', () => {
    expect(buildIncidentEmailHtml({ ...base, incidentType: 'Lock & Keys' })).toContain('Lock &amp; Keys')
  })
})

describe('buildIncidentEmailHtml — assessment', () => {
  test('renders the three 1–10 ratings with the scale the SA answered against', () => {
    const html = buildIncidentEmailHtml(base)
    expect(html).toContain('Assessment')
    expect(html).toContain('Criticality')
    expect(html).toContain('Agency response')
    expect(html).toContain('Guard controllability')
    expect(html).toContain('>8<span')
    expect(html).toContain('>6<span')
    expect(html).toContain('>3<span')
    expect(html).toContain('/10')
    expect(html).toContain('1 = Minor, 10 = Extremely critical')
    expect(html).toContain('1 = No response from Eagle Watch, 10 = Fully engaged and in control')
    expect(html).toContain('1 = Nothing the guard could have done')
  })

  test('shows a dash for a single missing rating rather than hiding the tile', () => {
    const html = buildIncidentEmailHtml({ ...base, guardRating: null })
    expect(html).toContain('Guard controllability')
    expect(html).toContain('>8<span')
    expect(html).toContain('>—</span>')
  })

  test('omits the section entirely when the incident predates the rating fields', () => {
    const html = buildIncidentEmailHtml({ ...base, criticalityRating: null, agencyRating: null, guardRating: null })
    expect(html).not.toContain('Assessment')
    expect(html).not.toContain('Agency response')
  })
})

describe('buildIncidentEmailHtml — 5W+H narrative', () => {
  const full = {
    who: 'Guard Dela Cruz and two unidentified males',
    what: 'Attempted robbery at the cashier',
    when: 'Around 9:40 PM',
    where: 'Front counter, near the drive-thru window',
    why: 'Suspects targeted the cash drawer',
    how: 'Entered through the side door',
  }

  test('renders each answered question as its own bold heading, in 5W+H order', () => {
    const html = buildIncidentEmailHtml({ ...base, narrative: full })
    expect(html).toContain('Incident narrative (5W + H)')
    const order = ['WHO', 'WHAT', 'WHEN', 'WHERE', 'WHY', 'HOW'].map((l) => html.indexOf(`>${l}<`))
    expect(order.every((i) => i > 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(html).toContain('Attempted robbery at the cashier')
  })

  test('headings are large bold labels, not inline "LABEL:" prefixes', () => {
    const html = buildIncidentEmailHtml({ ...base, narrative: full })
    expect(html).not.toContain('WHAT: ')
    expect(html).toMatch(/font-weight:800[^>]*>WHAT</)
  })

  test('skips unanswered questions instead of rendering empty headings', () => {
    const html = buildIncidentEmailHtml({ ...base, narrative: { what: 'x', why: '   ' } })
    expect(html).toContain('>WHAT<')
    expect(html).not.toContain('>WHO<')
    expect(html).not.toContain('>WHY<')
    expect(html).not.toContain('>HOW<')
  })

  test('escapes the answers and keeps line breaks', () => {
    const html = buildIncidentEmailHtml({ ...base, narrative: { what: '<script>alert(1)</script>\nline two' } })
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;<br/>line two')
  })

  test('collapses CRLF line endings (what phones submit) to a single break', () => {
    const html = buildIncidentEmailHtml({ ...base, narrative: { who: 'one\r\ntwo\rthree' } })
    expect(html).toContain('one<br/>two<br/>three')
    expect(html).not.toContain('\r')
  })

  test('says so when no narrative was recorded', () => {
    const html = buildIncidentEmailHtml({ ...base, narrative: {} })
    expect(html).toContain('No narrative was recorded')
  })

  test('the risk band colour runs down the side of each block', () => {
    const html = buildIncidentEmailHtml({ ...base, riskCategory: 'orange', narrative: { what: 'x' } })
    const blocks = html.split('>WHAT<')[0]
    expect(blocks.lastIndexOf(RISK_BAND_COLORS.orange)).toBeGreaterThan(html.indexOf('Incident narrative'))
  })
})

describe('buildIncidentEmailHtml — investigation & follow-up', () => {
  const followUp = {
    investigationResult: 'CCTV confirms the suspect entered via the side door.',
    actionsTaken: 'Blotter filed at Station 7; store manager briefed.',
    recommendation: 'Post a guard at the side door during the evening rush.',
  }

  test('renders each of the three as its own loud heading, in form order', () => {
    const html = buildIncidentEmailHtml({ ...base, ...followUp })
    expect(html).toContain('Investigation &amp; follow-up')
    const order = ['Result of Investigation', 'Actions Taken', 'Recommendation'].map((l) => html.indexOf(`>${l}<`))
    expect(order.every((i) => i > 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(html).toMatch(/font-weight:800[^>]*>Result of Investigation</)
    expect(html).toContain('Blotter filed at Station 7')
  })

  test('sits after the 5W+H narrative and before the photos', () => {
    const html = buildIncidentEmailHtml({ ...base, ...followUp, photoUrls: ['https://cdn.test/p0.jpg'] })
    expect(html.indexOf('Incident narrative')).toBeLessThan(html.indexOf('Investigation &amp; follow-up'))
    expect(html.indexOf('Investigation &amp; follow-up')).toBeLessThan(html.indexOf('Photos ('))
  })

  test('skips a blank field and omits the section when all three are blank', () => {
    const partial = buildIncidentEmailHtml({ ...base, ...followUp, recommendation: '  ' })
    expect(partial).toContain('>Actions Taken<')
    expect(partial).not.toContain('>Recommendation<')

    expect(buildIncidentEmailHtml(base)).not.toContain('Investigation &amp; follow-up')
  })

  test('escapes the text and keeps line breaks', () => {
    const html = buildIncidentEmailHtml({ ...base, actionsTaken: '<i>x</i>\nsecond line' })
    expect(html).toContain('&lt;i&gt;x&lt;/i&gt;<br/>second line')
  })
})

describe('buildIncidentEmailHtml — summary note', () => {
  test('is omitted on a live send (no note supplied)', () => {
    expect(buildIncidentEmailHtml(base)).not.toContain('>Summary<')
  })

  test('renders a diagnostic preamble above the narrative, escaped', () => {
    const html = buildIncidentEmailHtml({ ...base, summaryText: 'THIS IS A TEST COPY <b>' })
    expect(html).toContain('>Summary<')
    expect(html).toContain('THIS IS A TEST COPY &lt;b&gt;')
    expect(html.indexOf('>Summary<')).toBeLessThan(html.indexOf('Incident narrative'))
  })

  test('keeps newlines in the note as line breaks', () => {
    expect(buildIncidentEmailHtml({ ...base, summaryText: 'one\ntwo' })).toContain('one<br/>two')
  })

  test('a note with no narrative (deliverability test) does not claim nothing was recorded', () => {
    const html = buildIncidentEmailHtml({ ...base, narrative: undefined, summaryText: 'test only' })
    expect(html).not.toContain('No narrative was recorded')
  })
})

describe('buildIncidentEmailHtml — escaping', () => {
  test('escapes the location and SA name', () => {
    const html = buildIncidentEmailHtml({ ...base, locationName: 'A & B "Site"', saName: '<b>x</b>' })
    expect(html).toContain('A &amp; B &quot;Site&quot;')
    expect(html).not.toContain('<b>x</b>')
  })
})

describe('buildIncidentEmailHtml — photos', () => {
  test('omits the section entirely when there are no photos', () => {
    expect(buildIncidentEmailHtml(base)).not.toContain('Photos (')
  })

  test('inlines photos up to the cap and points at the report for the rest', () => {
    const photoUrls = Array.from({ length: MAX_INLINE_PHOTOS + 3 }, (_, i) => `https://cdn.test/p${i}.jpg`)
    const html = buildIncidentEmailHtml({ ...base, photoUrls })
    expect(html).toContain(`Photos (${MAX_INLINE_PHOTOS + 3})`)
    expect(html).toContain('https://cdn.test/p0.jpg')
    expect(html).not.toContain(`https://cdn.test/p${MAX_INLINE_PHOTOS}.jpg`)
    expect(html).toContain('+3 more photo(s)')
  })

  // Failure caught: the email sends a reader to the shared report page for photos that page does not show.
  test('never points to the share page for photos that could not be included', () => {
    const shareUrl = 'https://app.test/ci/share/t'
    const html = buildIncidentEmailHtml({ ...base, shareUrl, photosRefused: 2 })
    expect(html).toContain('Photos (2)')
    expect(html).toContain('2 photo(s) could not be included — please ask your Eagle Watch contact.')
    expect(html).not.toContain('View them on the shared report page')

    const staff = buildIncidentEmailHtml({ ...base, shareUrl, staffOnly: true, photosRefused: 1 })
    expect(staff).toContain(`1 photo(s) could not be included. <a href="${base.reportUrl}"`)
  })
})

describe('buildIncidentEmailHtml — CCTV', () => {
  test('omits the section when CCTV was not requested and no form is on file', () => {
    const html = buildIncidentEmailHtml(base)
    expect(html).not.toContain('>CCTV<')
    expect(html).not.toContain('CCTV request form')
  })

  test('shows the two toggles as Yes/No rows when CCTV was requested', () => {
    const html = buildIncidentEmailHtml({ ...base, cctvRequested: true, cctvGivenToPolice: false })
    expect(html).toContain('>CCTV<')
    expect(html).toContain('CCTV record requested')
    expect(html).toContain('Given to police')
    expect(html).toMatch(/CCTV record requested<\/td><td[^>]*>Yes</)
    expect(html).toMatch(/Given to police<\/td><td[^>]*>No</)
  })

  test('shows a photographed request form inline under its own label', () => {
    const html = buildIncidentEmailHtml({ ...base, cctvRequested: true, cctvForm: { src: 'cid:cctv-form' } })
    expect(html).toContain('<img src="cid:cctv-form" alt="CCTV request form"')
    expect(html).toContain('The CCTV request form is attached to this email.')
    expect(html).not.toContain('>Videos<')
  })

  // Failure caught: pressing the form's picture opens the shared report page, which does not show the form.
  test('never links the form picture to the share page', () => {
    const shareUrl = 'https://app.test/ci/share/t'
    const args = { ...base, cctvForm: { src: 'cid:cctv-form' }, photoUrls: ['cid:p1'] }
    const shared = buildIncidentEmailHtml({ ...args, shareUrl })
    expect(shared).toContain('<img src="cid:cctv-form"')
    expect(shared).not.toContain(`<a href="${shareUrl}"><img src="cid:cctv-form"`)
    expect(shared).toContain(`<a href="${shareUrl}"><img src="cid:p1"`)

    const staff = buildIncidentEmailHtml({ ...args, staffOnly: true })
    expect(staff).toContain(`<a href="${base.reportUrl}"><img src="cid:cctv-form"`)
  })

  test('names a PDF request form as attached, with no image and no link to it', () => {
    const html = buildIncidentEmailHtml({ ...base, cctvForm: { src: null } })
    expect(html).toContain('>CCTV<')
    expect(html).toContain('The CCTV request form is attached to this email.')
    expect(html).not.toContain('alt="CCTV request form"')
  })

  // Failure caught: a form that could not be attached goes unmentioned, or is "linked" to a page that does not show it.
  test('says a missing request form must be asked for, and never links it', () => {
    const html = buildIncidentEmailHtml({ ...base, cctvForm: 'missing', shareUrl: 'https://app.test/ci/share/t' })
    expect(html).toContain('The CCTV request form could not be attached. Please ask your Eagle Watch contact for it.')
    expect(html).not.toContain('CCTV request form is attached')
  })

  test('isImageUrl keys on the path extension only', () => {
    expect(isImageUrl('https://cdn.test/a.png')).toBe(true)
    expect(isImageUrl('https://cdn.test/a.jpeg?token=abc.pdf')).toBe(true)
    expect(isImageUrl('https://cdn.test/a.pdf')).toBe(false)
    expect(isImageUrl('https://cdn.test/a')).toBe(false)
  })
})

describe('buildIncidentEmailHtml — videos', () => {
  const shareUrl = 'https://app.test/ci/share/t'

  test('omits the section when there are no videos', () => {
    expect(buildIncidentEmailHtml({ ...base, cctvForm: { src: null } })).not.toContain('>Videos<')
  })

  test('numbers multiple videos but leaves a lone video unnumbered', () => {
    const many = buildIncidentEmailHtml({ ...base, videoCount: 2, shareUrl })
    expect(many).toContain('Video 1')
    expect(many).toContain('Video 2')

    const one = buildIncidentEmailHtml({ ...base, videoCount: 1, shareUrl })
    expect(one).toContain('>Video &rarr;<')
    expect(one).not.toContain('Video 1')
  })

  test('links videos to the share page rather than embedding a player', () => {
    const html = buildIncidentEmailHtml({ ...base, videoCount: 1, shareUrl })
    expect(html).toContain(`<a href="${shareUrl}" style="color:#0b2545;font-size:13px">Video &rarr;</a>`)
    expect(html).not.toContain('<video')
  })

  // Failure caught: a staff-only email (no share link) lists videos nobody can reach.
  test('links a staff-only email to the app report for videos and for photos left out', () => {
    const html = buildIncidentEmailHtml({ ...base, staffOnly: true, videoCount: 1, photoUrls: ['cid:p1'], photosMissing: 1 })
    expect(html).toContain(`<a href="${base.reportUrl}" style="color:#0b2545;font-size:13px">Video &rarr;</a>`)
    expect(html).toContain('1 photo(s) could not be attached. <a href=')
    expect(html).toContain(`<a href="${base.reportUrl}"><img src="cid:p1"`)
  })

  // Failure caught: with sharing off, a client is sent to a sign-in page as the way to the photos or videos.
  test('a client email without a share link says whom to ask, and links no file to the app', () => {
    const html = buildIncidentEmailHtml({ ...base, videoCount: 2, photoUrls: ['cid:p1'], photosMore: 2, photosMissing: 1 })
    expect(html).toContain('+2 more photo(s) — please ask your Eagle Watch contact.')
    expect(html).toContain('1 photo(s) could not be attached — please ask your Eagle Watch contact.')
    expect(html).toContain('2 video(s) on file — please ask your Eagle Watch contact.')
    expect(html).not.toContain('"><img src="cid:p1"')
    // the one link to the app left is the staff "full report" line at the foot
    expect(html.split(`href="${base.reportUrl}"`)).toHaveLength(2)
  })
})

describe('buildIncidentEmailHtml — share link', () => {
  test('shows only the authed link when no share link is supplied', () => {
    const html = buildIncidentEmailHtml(base)
    expect(html).toContain(base.reportUrl)
    expect(html).not.toContain('/ci/share/')
    expect(html).not.toContain('staff sign-in required')
  })

  test('adds the public link and marks the authed one as staff-only', () => {
    const html = buildIncidentEmailHtml({
      ...base,
      shareUrl: 'https://ewiapp.eaglewatch.ph/ci/share/tok123',
      shareExpiresAt: '2026-08-20T02:00:00.000Z',
    })
    expect(html).toContain('https://ewiapp.eaglewatch.ph/ci/share/tok123')
    expect(html).toContain('no sign-in needed')
    expect(html).toContain(base.reportUrl)
    expect(html).toContain('staff sign-in required')
  })

  test('states the expiry date in PHT', () => {
    const html = buildIncidentEmailHtml({
      ...base,
      shareUrl: 'https://ewiapp.eaglewatch.ph/ci/share/tok123',
      shareExpiresAt: '2026-08-20T02:00:00.000Z',
    })
    expect(html).toContain('expires on Aug 20, 2026')
  })

  test('omits the expiry sentence fragment when no expiry is known', () => {
    const html = buildIncidentEmailHtml({ ...base, shareUrl: 'https://ewiapp.eaglewatch.ph/ci/share/tok123' })
    expect(html).toContain('no sign-in needed.')
    expect(html).not.toContain('expires on')
  })
})

describe('buildIncidentEmailHtml — optional detail rows', () => {
  test('hides reference, time spent and GPS when not on file', () => {
    const html = buildIncidentEmailHtml(base)
    expect(html).not.toContain('Reference No.')
    expect(html).not.toContain('Time Spent')
    expect(html).not.toContain('>GPS<')
  })

  test('shows them when present, with a map link for the GPS fix', () => {
    const html = buildIncidentEmailHtml({ ...base, incidentRef: 'CI-2026-0042', timeSpentMins: 45, latitude: 14.65123456, longitude: 121.03987654 })
    expect(html).toContain('Reference No.')
    expect(html).toContain('CI-2026-0042')
    expect(html).toContain('45 min')
    expect(html).toContain('https://www.google.com/maps?q=14.65123456,121.03987654')
    expect(html).toContain('14.65123, 121.03988')
  })

  test('a zero-minute time spent still shows (0 is not N/A)', () => {
    expect(buildIncidentEmailHtml({ ...base, timeSpentMins: 0 })).toContain('0 min')
  })

  test('resolution notes render as a fourth follow-up block', () => {
    const html = buildIncidentEmailHtml({ ...base, resolutionNotes: 'Closed after client confirmation.' })
    expect(html).toContain('>Resolution Notes<')
    expect(html).toContain('Closed after client confirmation.')
  })
})

describe('buildIncidentEmailHtml — detail rows', () => {
  test('renders an em dash while the incident is unresolved', () => {
    expect(buildIncidentEmailHtml(base)).toContain('Resolved On')
    expect(buildIncidentEmailHtml(base)).toContain('—')
  })

  test('renders dates in PHT, not the runtime zone', () => {
    // 02:00Z on Aug 13 is 10:00 the same day in Manila.
    const html = buildIncidentEmailHtml(base)
    expect(html).toContain('8/13/2026')
  })
})
