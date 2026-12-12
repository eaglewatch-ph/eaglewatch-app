import { describe, it, expect } from 'vitest'
import { tallyBySource } from '../by-source'
import type { DeviationCaseRow } from '@/app/dashboard/admin/discipline-cases/lib/types'

/** Minimal DeviationCaseRow stub — only `source` matters for tallyBySource. */
function row(source: DeviationCaseRow['source']): DeviationCaseRow {
  return {
    kind: 'ias',
    id: Math.random().toString(36).slice(2),
    iasId: null,
    blotterCaseNo: null,
    guardId: null,
    guardName: '—',
    guardCode: null,
    guardContactNumber: null,
    detachmentId: null,
    detachmentName: '—',
    deviation: '—',
    source,
    filedAt: null,
    actionTaken: null,
    voidedAt: null,
    voidReason: null,
    incidentWho: null,
    incidentWhat: null,
    incidentWhere: null,
    incidentWhen: null,
    incidentWhy: null,
    timeObserved: null,
    offense: null,
    demeritsOffense: null,
    demeritsTotal6mo: null,
    commanderSignedAt: null,
    disciplineOfficerSignedAt: null,
    guardSignedAt: null,
    sourceType: null,
    sourceId: null,
    deviationCategory: null,
    deviationReason: null,
    flaggedByName: null,
    filedById: null,
    filedByName: null,
    guardExplanationUrl: null,
  }
}

describe('tallyBySource', () => {
  it('returns empty array for empty input', () => {
    expect(tallyBySource([])).toEqual([])
  })

  it('tallies and sorts by count descending', () => {
    const rows = [row('biometric'), row('biometric'), row('manual')]
    const result = tallyBySource(rows)
    expect(result).toEqual([
      { source: 'biometric', count: 2 },
      { source: 'manual', count: 1 },
    ])
  })

  it('handles all same source', () => {
    const rows = [row('arrival'), row('arrival'), row('arrival')]
    const result = tallyBySource(rows)
    expect(result).toEqual([{ source: 'arrival', count: 3 }])
  })

  it('sorts ties alphabetically', () => {
    const rows = [row('manual'), row('biometric')]
    const result = tallyBySource(rows)
    // Both count=1; alphabetical: biometric < manual
    expect(result[0].source).toBe('biometric')
    expect(result[1].source).toBe('manual')
  })

  it('handles all five DeviationSource values', () => {
    const rows = [
      row('biometric'),
      row('single_post'),
      row('arrival'),
      row('deviation_queue'),
      row('manual'),
      row('biometric'),
    ]
    const result = tallyBySource(rows)
    expect(result[0]).toEqual({ source: 'biometric', count: 2 })
    expect(result).toHaveLength(5)
  })
})
