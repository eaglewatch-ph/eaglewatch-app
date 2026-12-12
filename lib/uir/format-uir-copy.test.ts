import { describe, it, expect } from 'vitest'
import { formatUirForCopy, buildUirSections, type UirForCopy } from './format-uir-copy'

const base: UirForCopy = {
  id: 'uir-1',
  uir_ref: 'UIR-2026-0042',
  guard_name: 'Juan Cruz',
  guard_code: 'G-1234',
  location_name: "McDonald's Ayala North Exchange",
  sa_name: 'Gemma',
  review_status: 'approved',
  risk_category: 'red',
  incident_type: 'Theft',
  incident_date: '2026-06-19T12:30:00.000Z',
  created_at: '2026-06-19T13:00:00.000Z',
  who_text: 'A customer',
  what_text: 'Took an item',
  when_text: 'Around 8pm',
  where_text: 'Counter 3',
  why_text: 'Unclear',
  how_text: 'Walked out',
  actions_taken: 'Reported to manager',
  agency_notified: true,
  guard_controllable: false,
  latitude: 14.55,
  longitude: 121.05,
  email_recipients: 'ops@example.com',
}

describe('formatUirForCopy — text', () => {
  it('includes header, ref, identity, status and risk', () => {
    const t = formatUirForCopy(base, 'text')
    expect(t).toContain('Unusual Incident Report')
    expect(t).toContain('UIR-2026-0042')
    expect(t).toContain('Juan Cruz')
    expect(t).toContain('G-1234')
    expect(t).toContain("McDonald's Ayala North Exchange")
    expect(t).toContain('Gemma')
    expect(t).toContain('Status: Approved')
    expect(t).toContain('Risk: Red')
    expect(t).toContain('Type: Theft')
  })

  it('renders all 5W+H labels with their values', () => {
    const t = formatUirForCopy(base, 'text')
    expect(t).toContain('WHO: A customer')
    expect(t).toContain('WHAT: Took an item')
    expect(t).toContain('WHEN: Around 8pm')
    expect(t).toContain('WHERE: Counter 3')
    expect(t).toContain('WHY: Unclear')
    expect(t).toContain('HOW: Walked out')
  })

  it('renders the response block', () => {
    const t = formatUirForCopy(base, 'text')
    expect(t).toContain('Actions taken: Reported to manager')
    expect(t).toContain('Agency notified: Yes')
    expect(t).toContain('Guard-controllable: No')
    expect(t).toContain('GPS: 14.55000, 121.05000')
    expect(t).toContain('Email cc: ops@example.com')
  })

  it('humanizes for_revision status', () => {
    expect(formatUirForCopy({ ...base, review_status: 'for_revision' }, 'text'))
      .toContain('Status: For Revision')
  })

  it('shows em-dash for empty 5W fields and omits optional empty rows', () => {
    const t = formatUirForCopy(
      { ...base, who_text: null, sa_name: null, guard_code: null, latitude: null, longitude: null, email_recipients: null, uir_ref: null },
      'text',
    )
    expect(t).toContain('WHO: —')
    expect(t).not.toContain('SA:')        // optional row omitted when empty
    expect(t).not.toContain('GPS:')       // omitted when no coords
    expect(t).not.toContain('Email cc:')  // omitted when empty
    expect(t).not.toMatch(/\(G-/)         // guard_code paren omitted
  })
})

describe('formatUirForCopy — html', () => {
  it('escapes html-significant characters in values', () => {
    const t = formatUirForCopy({ ...base, what_text: '<script>alert(1)</script> & "x"' }, 'html')
    expect(t).toContain('&lt;script&gt;')
    expect(t).toContain('&amp;')
    expect(t).toContain('&quot;')
    expect(t).not.toContain('<script>')
  })

  it('produces an html block with headings and the report ref', () => {
    const t = formatUirForCopy(base, 'html')
    expect(t).toContain('<h2')
    expect(t).toContain('UIR-2026-0042')
    expect(t).toContain('Juan Cruz')
  })
})

describe('buildUirSections', () => {
  it('groups identity, 5W+H and response rows', () => {
    const s = buildUirSections(base)
    const labels = (rows: { label: string }[]) => rows.map((r) => r.label)
    expect(labels(s.identity)).toEqual(
      expect.arrayContaining(['Ref', 'Guard', 'Location', 'SA', 'Status', 'Risk', 'Type', 'Incident date', 'Submitted']),
    )
    expect(labels(s.fiveWplusH)).toEqual(['WHO', 'WHAT', 'WHEN', 'WHERE', 'WHY', 'HOW'])
    expect(labels(s.response)).toEqual(
      expect.arrayContaining(['Actions taken', 'Agency notified', 'Guard-controllable', 'GPS', 'Email cc']),
    )
    for (const r of [...s.identity, ...s.fiveWplusH, ...s.response]) {
      expect(typeof r.value).toBe('string')
    }
  })

  it('drops optional rows when empty and em-dashes blank 5W fields', () => {
    const s = buildUirSections({
      ...base,
      uir_ref: null, sa_name: null, who_text: null,
      latitude: null, longitude: null, email_recipients: null,
    })
    const labels = (rows: { label: string }[]) => rows.map((r) => r.label)
    expect(labels(s.identity)).not.toContain('Ref')
    expect(labels(s.identity)).not.toContain('SA')
    expect(labels(s.response)).not.toContain('GPS')
    expect(labels(s.response)).not.toContain('Email cc')
    expect(s.fiveWplusH.find((r) => r.label === 'WHO')?.value).toBe('—')
  })
})
