import { describe, it, expect } from 'vitest'
import { fmtInt, fmtPct, fmtHours, fmtDelta, NBSP, sentenceCase } from './format'

describe('format', () => {
  it('formats integers en-PH', () => {
    expect(fmtInt(8337)).toBe('8,337')
    expect(fmtInt(0)).toBe('0')
  })
  it('formats percentages with one decimal and a nbsp', () => {
    expect(fmtPct(7947, 8075)).toBe(`98.4${NBSP}%`)
    expect(fmtPct(1, 0)).toBe('—')
  })
  it('formats hours as h or d with a nbsp', () => {
    expect(fmtHours(24.64)).toBe(`24.6${NBSP}h`)
    expect(fmtHours(189.5)).toBe(`7.9${NBSP}d`)
    expect(fmtHours(null)).toBe('—')
  })
  it('describes a delta with arrow, colour intent and word', () => {
    expect(fmtDelta(262, 140, { goodWhen: 'down', unit: '' })).toEqual({ text: `▲ 122 more`, tone: 'bad' })
    expect(fmtDelta(24.6, 30.7, { goodWhen: 'down', unit: 'h', word: ['faster', 'slower'] })).toEqual({ text: `▼ 6.1${NBSP}h faster`, tone: 'good' })
    expect(fmtDelta(10, 10, { goodWhen: 'up', unit: '' })).toEqual({ text: '— no change', tone: 'flat' })
    expect(fmtDelta(5, null, { goodWhen: 'up', unit: '' })).toBeNull()
  })
})

describe('sentenceCase', () => {
  // Found on the live page after PR3: the Sites card's screen-reader summary read
  // "Top site by most uirs" because it called label.toLowerCase(). PR3 had already
  // fixed the same bug once on the summary card; these are the other three callers.
  it('leaves a first word that is an acronym alone', () => {
    expect(sentenceCase('UIRs per guard-day')).toBe('UIRs per guard-day')
    expect(sentenceCase('GPS captured')).toBe('GPS captured')
    expect(sentenceCase('GPS far from the site')).toBe('GPS far from the site')
  })

  it('leaves a first word that is a proper noun alone', () => {
    // a plain toLowerCase() rendered "mcdonald's sites with no store record"
    expect(sentenceCase("McDonald's sites with no store record")).toBe("McDonald's sites with no store record")
  })

  it('lowercases an ordinary first word but never a later capital', () => {
    expect(sentenceCase('Most UIRs')).toBe('most UIRs')
    expect(sentenceCase('No GPS')).toBe('no GPS')
    expect(sentenceCase('Sites with no Security Assistant')).toBe('sites with no Security Assistant')
    expect(sentenceCase('Agency notified')).toBe('agency notified')
    expect(sentenceCase('Filed more than 24 h late')).toBe('filed more than 24 h late')
  })

  it('survives the degenerate inputs', () => {
    expect(sentenceCase('')).toBe('')
    expect(sentenceCase('A')).toBe('a')
    expect(sentenceCase('Pending')).toBe('pending')
  })

  it('never emits the lowercased acronym for any label the callers pass it', () => {
    const labels = [
      'Most UIRs', 'Per guard-day', 'Risk-weighted', 'Most rejected',
      'Agency notified', 'With photos', 'GPS captured', 'Filed within 2 h',
      'No risk code', 'No GPS', 'GPS far from the site',
      'Filed more than 24 h late', 'Incident time after the filing time',
      "McDonald's sites with no store record", 'Sites with no Security Assistant',
      'UIRs per guard-day', 'Total UIRs', 'Decided within 24 h',
    ]
    for (const l of labels) {
      const out = sentenceCase(l)
      expect(out.toLowerCase()).toBe(l.toLowerCase())   // only casing may differ
      expect(out).not.toMatch(/\buirs\b/)
      expect(out).not.toMatch(/\bgps\b/)
      expect(out).not.toMatch(/\bmcdonald/)
    }
  })
})
