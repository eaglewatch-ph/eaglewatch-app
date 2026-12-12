import { describe, it, expect } from 'vitest'
import { sortIncidents } from './incident-sort'
import type { IncidentRow } from '@/components/reports/IncidentTable'

function row(over: Partial<IncidentRow> & { id: string }): IncidentRow {
  return {
    incident_ref: null,
    risk_category: 'green',
    incident_type: null,
    incident_date: '2026-06-01T02:00:00Z',
    created_at: '2026-06-01T02:00:00Z',
    status: 'unresolved',
    review_status: 'pending',
    is_resolved: false,
    resolved_at: null,
    sa_id: null,
    detachments: null,
    security_assistants: null,
    ...over,
  }
}

const ids = (rows: IncidentRow[]) => rows.map((r) => r.id)

const ACTIVE = { resolved: false, now: Date.parse('2026-06-20T00:00:00Z') }
const RESOLVED = { resolved: true, now: Date.parse('2026-06-20T00:00:00Z') }

describe('sortIncidents', () => {
  it('returns the input untouched for a null sort', () => {
    const rows = [row({ id: 'b' }), row({ id: 'a' })]
    expect(sortIncidents(rows, null, ACTIVE)).toBe(rows)
  })

  it('returns the input untouched for an unknown sort key', () => {
    const rows = [row({ id: 'b' }), row({ id: 'a' })]
    expect(sortIncidents(rows, { key: 'nope', dir: 'asc' }, ACTIVE)).toBe(rows)
  })

  it('does not mutate the input array', () => {
    const rows = [row({ id: 'b' }), row({ id: 'a' })]
    const before = ids(rows)
    sortIncidents(rows, { key: 'detachment', dir: 'asc' }, ACTIVE)
    expect(ids(rows)).toEqual(before)
  })

  describe('risk severity', () => {
    // Code Blue is the agency's MOST critical band — ascending must put it
    // first, NOT alphabetically after none.
    const rows = [
      row({ id: 'green', risk_category: 'green' }),
      row({ id: 'red', risk_category: 'red' }),
      row({ id: 'blue', risk_category: 'blue' }),
      row({ id: 'orange', risk_category: 'orange' }),
    ]

    it('ascending orders most-critical first (blue, red, orange, green)', () => {
      expect(ids(sortIncidents(rows, { key: 'risk', dir: 'asc' }, ACTIVE)))
        .toEqual(['blue', 'red', 'orange', 'green'])
    })

    it('descending orders least-critical first', () => {
      expect(ids(sortIncidents(rows, { key: 'risk', dir: 'desc' }, ACTIVE)))
        .toEqual(['green', 'orange', 'red', 'blue'])
    })

    it('sorts an unrecognised band last when ascending', () => {
      const withOdd = [row({ id: 'odd', risk_category: 'magenta' }), row({ id: 'blue', risk_category: 'blue' })]
      expect(ids(sortIncidents(withOdd, { key: 'risk', dir: 'asc' }, ACTIVE))).toEqual(['blue', 'odd'])
    })
  })

  describe('incident ref', () => {
    // Refs are zero-padded and sequential, so a text compare is chronological.
    const rows = [
      row({ id: 'b', incident_ref: 'INC-2026-078' }),
      row({ id: 'a', incident_ref: 'INC-2026-009' }),
      row({ id: 'c', incident_ref: 'INC-2026-100' }),
    ]

    it('ascending is oldest ref first', () => {
      expect(ids(sortIncidents(rows, { key: 'incidentRef', dir: 'asc' }, ACTIVE)))
        .toEqual(['a', 'b', 'c'])
    })

    it('descending is newest ref first', () => {
      expect(ids(sortIncidents(rows, { key: 'incidentRef', dir: 'desc' }, ACTIVE)))
        .toEqual(['c', 'b', 'a'])
    })

    it('sorts a row with no ref last in both directions', () => {
      const withNull = [row({ id: 'none', incident_ref: null }), row({ id: 'has', incident_ref: 'INC-2026-001' })]
      expect(ids(sortIncidents(withNull, { key: 'incidentRef', dir: 'asc' }, ACTIVE))).toEqual(['has', 'none'])
      expect(ids(sortIncidents(withNull, { key: 'incidentRef', dir: 'desc' }, ACTIVE))).toEqual(['has', 'none'])
    })
  })

  describe('missing values sort last in BOTH directions', () => {
    const rows = [
      row({ id: 'none', detachments: null }),
      row({ id: 'alpha', detachments: { name: 'Alpha Site' } }),
      row({ id: 'zulu', detachments: { name: 'Zulu Site' } }),
    ]

    it('ascending', () => {
      expect(ids(sortIncidents(rows, { key: 'detachment', dir: 'asc' }, ACTIVE)))
        .toEqual(['alpha', 'zulu', 'none'])
    })

    it('descending — the empty row does NOT float to the top', () => {
      expect(ids(sortIncidents(rows, { key: 'detachment', dir: 'desc' }, ACTIVE)))
        .toEqual(['zulu', 'alpha', 'none'])
    })

    it('treats a blank string as missing, not as an empty-string value', () => {
      const blanks = [
        row({ id: 'blank', incident_type: '   ' }),
        row({ id: 'real', incident_type: 'Theft' }),
      ]
      expect(ids(sortIncidents(blanks, { key: 'incidentType', dir: 'asc' }, ACTIVE)))
        .toEqual(['real', 'blank'])
    })
  })

  describe('dates', () => {
    const rows = [
      row({ id: 'jun', incident_date: '2026-06-10T00:00:00Z' }),
      row({ id: 'apr', incident_date: '2026-04-10T00:00:00Z' }),
      row({ id: 'may', incident_date: '2026-05-10T00:00:00Z' }),
    ]

    it('ascending is oldest first', () => {
      expect(ids(sortIncidents(rows, { key: 'incidentDate', dir: 'asc' }, ACTIVE)))
        .toEqual(['apr', 'may', 'jun'])
    })

    it('descending is newest first', () => {
      expect(ids(sortIncidents(rows, { key: 'incidentDate', dir: 'desc' }, ACTIVE)))
        .toEqual(['jun', 'may', 'apr'])
    })

    it('sorts an unparseable date last', () => {
      const bad = [row({ id: 'bad', incident_date: 'not-a-date' }), row({ id: 'ok' })]
      expect(ids(sortIncidents(bad, { key: 'incidentDate', dir: 'asc' }, ACTIVE))).toEqual(['ok', 'bad'])
    })

    it('sorts a never-resolved row last on resolvedAt, in both directions', () => {
      const rows2 = [
        row({ id: 'open', resolved_at: null }),
        row({ id: 'closed', resolved_at: '2026-06-05T00:00:00Z' }),
      ]
      expect(ids(sortIncidents(rows2, { key: 'resolvedAt', dir: 'asc' }, RESOLVED))).toEqual(['closed', 'open'])
      expect(ids(sortIncidents(rows2, { key: 'resolvedAt', dir: 'desc' }, RESOLVED))).toEqual(['closed', 'open'])
    })
  })

  describe('days', () => {
    it('active rows measure age against `now` — oldest is the largest', () => {
      const rows = [
        row({ id: 'new', created_at: '2026-06-18T00:00:00Z' }),   // 2 days
        row({ id: 'old', created_at: '2026-06-01T00:00:00Z' }),   // 19 days
        row({ id: 'mid', created_at: '2026-06-13T00:00:00Z' }),   // 7 days
      ]
      expect(ids(sortIncidents(rows, { key: 'days', dir: 'asc' }, ACTIVE))).toEqual(['new', 'mid', 'old'])
      expect(ids(sortIncidents(rows, { key: 'days', dir: 'desc' }, ACTIVE))).toEqual(['old', 'mid', 'new'])
    })

    it('resolved rows measure created→resolved, NOT created→now', () => {
      // `slow` is the newer incident but took longer to close, so a
      // created_at-based sort would order these the other way round.
      const rows = [
        row({ id: 'slow', created_at: '2026-06-10T00:00:00Z', resolved_at: '2026-06-19T00:00:00Z' }), // 9 days
        row({ id: 'fast', created_at: '2026-06-01T00:00:00Z', resolved_at: '2026-06-02T00:00:00Z' }), // 1 day
      ]
      expect(ids(sortIncidents(rows, { key: 'days', dir: 'asc' }, RESOLVED))).toEqual(['fast', 'slow'])
    })

    it('a resolved-section row with no resolved_at sorts last, not as still-open', () => {
      const rows = [
        row({ id: 'missing', created_at: '2026-06-01T00:00:00Z', resolved_at: null }),
        row({ id: 'closed', created_at: '2026-06-10T00:00:00Z', resolved_at: '2026-06-19T00:00:00Z' }),
      ]
      expect(ids(sortIncidents(rows, { key: 'days', dir: 'desc' }, RESOLVED))).toEqual(['closed', 'missing'])
    })

    it('active-row order depends on the passed `now`, never an ambient clock', () => {
      const rows = [
        row({ id: 'a', created_at: '2026-06-18T00:00:00Z' }), // 2 days as of ACTIVE.now
        row({ id: 'b', created_at: '2026-06-13T00:00:00Z' }), // 7 days as of ACTIVE.now
      ]
      expect(ids(sortIncidents(rows, { key: 'days', dir: 'desc' }, ACTIVE))).toEqual(['b', 'a'])
      // A much earlier `now` — both rows are still in the future relative to
      // it, so `days` floors at 0 for both and the order collapses to the
      // id tiebreak. Proves the sort reads `opts.now`, not Date.now().
      const earlier = { resolved: false, now: Date.parse('2026-06-01T00:00:00Z') }
      expect(ids(sortIncidents(rows, { key: 'days', dir: 'desc' }, earlier))).toEqual(['a', 'b'])
    })
  })

  describe('tiebreak', () => {
    it('breaks ties on id so paging is deterministic', () => {
      const rows = [
        row({ id: 'c', detachments: { name: 'Same Site' } }),
        row({ id: 'a', detachments: { name: 'Same Site' } }),
        row({ id: 'b', detachments: { name: 'Same Site' } }),
      ]
      expect(ids(sortIncidents(rows, { key: 'detachment', dir: 'asc' }, ACTIVE))).toEqual(['a', 'b', 'c'])
    })

    it('keeps the tiebreak ascending even when the sort is descending', () => {
      // Ties must not reverse with the direction, or the same two rows swap
      // between page 1 and page 2 of the same section.
      const rows = [
        row({ id: 'c', detachments: { name: 'Same Site' } }),
        row({ id: 'a', detachments: { name: 'Same Site' } }),
      ]
      expect(ids(sortIncidents(rows, { key: 'detachment', dir: 'desc' }, ACTIVE))).toEqual(['a', 'c'])
    })

    it('breaks ties on id among rows that are all missing the value', () => {
      const rows = [row({ id: 'c' }), row({ id: 'a' }), row({ id: 'b' })]
      expect(ids(sortIncidents(rows, { key: 'incidentType', dir: 'asc' }, ACTIVE))).toEqual(['a', 'b', 'c'])
    })
  })
})

describe('sortIncidents — no hidden clock default', () => {
  it('requires an explicit now (type-level: an optional now fails tsc here)', () => {
    // @ts-expect-error — `now` is required
    void (() => sortIncidents([], null, { resolved: false }))
    expect(true).toBe(true)
  })
})
