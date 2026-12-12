// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import { UirPdf } from './UirPdf'
import type { UirForCopy } from './format-uir-copy'

const sample: UirForCopy = {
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

describe('UirPdf', () => {
  it('renders a non-empty PDF buffer', async () => {
    const buf = await renderToBuffer(UirPdf({ uir: sample, photoCount: 2 }))
    expect(buf.length).toBeGreaterThan(1000)
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)

  it('renders with null/optional fields without throwing', async () => {
    const minimal: UirForCopy = {
      ...sample,
      uir_ref: null,
      sa_name: null,
      guard_code: null,
      who_text: null,
      actions_taken: null,
      latitude: null,
      longitude: null,
      email_recipients: null,
    }
    const buf = await renderToBuffer(UirPdf({ uir: minimal, photoCount: 0 }))
    expect(buf.length).toBeGreaterThan(800)
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)
})
