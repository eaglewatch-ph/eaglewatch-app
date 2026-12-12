import { describe, it, expect } from 'vitest'
import { buildIncidentSummaryText } from '../incident-summary'

describe('buildIncidentSummaryText', () => {
  it('includes present fields with labels, joined by newlines', () => {
    const text = buildIncidentSummaryText({
      incident_type: 'Theft',
      who_text: 'Guard A', what_text: 'Wallet missing',
      when_text: null, where_text: 'Aisle 3', why_text: null, how_text: null,
    })
    expect(text).toBe('TYPE: Theft\nWHO: Guard A\nWHAT: Wallet missing\nWHERE: Aisle 3')
  })

  it('returns empty string when everything is null/undefined', () => {
    expect(buildIncidentSummaryText({})).toBe('')
  })

  it('skips empty-string fields', () => {
    expect(buildIncidentSummaryText({ incident_type: '', who_text: 'X' })).toBe('WHO: X')
  })
})
