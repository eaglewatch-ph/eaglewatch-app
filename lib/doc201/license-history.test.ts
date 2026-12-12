import { describe, expect, it } from 'vitest'
import {
  LICENSE_HISTORY_EMPTY,
  LICENSE_HISTORY_UNAVAILABLE,
  LICENSE_WRITER_LABELS,
  licenseChange,
  licenseHistoryTitle,
  licenseWriterLabel,
} from './license-history'

describe('licenseWriterLabel', () => {
  it('names every writer the change log can hold (A3 label list)', () => {
    expect(LICENSE_WRITER_LABELS).toEqual({
      apply_renewal: 'Renewal approved',
      manual_record_write: '201 record edited',
      manual_license_write: 'Licence date edited',
      import: 'Excel import',
      other: 'Changed without the 201 screens',
      ledger_backfill: 'On file when tracking started',
      ledger_write: 'Changed (screen not recorded)',
    })
    for (const [writer, label] of Object.entries(LICENSE_WRITER_LABELS)) expect(licenseWriterLabel(writer)).toBe(label)
  })

  it('an unknown writer is shown as a source that was not recorded, never the raw code', () => {
    expect(licenseWriterLabel('some_future_writer')).toBe('Changed (screen not recorded)')
    expect(licenseWriterLabel('')).toBe('Changed (screen not recorded)')
  })
})

describe('licenseChange', () => {
  it('old and new dates: a change', () => {
    expect(licenseChange('2026-03-01', '2028-03-01')).toEqual({ kind: 'changed', from: '2026-03-01', to: '2028-03-01' })
  })
  it('a new date over an empty old one: set to <new> (copied ledger rows have no old value)', () => {
    expect(licenseChange(null, '2028-03-01')).toEqual({ kind: 'set', to: '2028-03-01' })
  })
  it('an old date and no new one: cleared', () => {
    expect(licenseChange('2026-03-01', null)).toEqual({ kind: 'cleared' })
  })
  it('neither date (cannot happen from the trigger): a dash, not a made-up change', () => {
    expect(licenseChange(null, null)).toEqual({ kind: 'none' })
  })
})

describe('texts', () => {
  it('fixed texts', () => {
    expect(LICENSE_HISTORY_EMPTY).toBe('No licence changes recorded yet.')
    expect(LICENSE_HISTORY_UNAVAILABLE).toBe('Licence history unavailable')
  })
  it('title carries the count only when there are rows', () => {
    expect(licenseHistoryTitle(0)).toBe('Licence history')
    expect(licenseHistoryTitle(3)).toBe('Licence history (3)')
  })
})
