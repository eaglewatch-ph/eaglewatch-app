import { describe, it, expect } from 'vitest'
import { TERMINAL_MOVEMENT_TYPES } from '@/lib/movements/labels'
import { encodeTypesParam } from '@/lib/movements/calendar'
import {
  GUARD_MOVEMENT_BASE,
  extrasForPath,
  filterKeysForPath,
  filterChipStorageKey,
  STATUS_LABEL,
} from '@/lib/movements/filter-chip-registry'

const TODAY = '2026-07-24'

describe('filterChipStorageKey', () => {
  it('namespaces by pathname (matches the gm:lastfilter:<path> convention)', () => {
    expect(filterChipStorageKey(`${GUARD_MOVEMENT_BASE}/records`)).toBe(
      `gm:lastfilter:${GUARD_MOVEMENT_BASE}/records`,
    )
  })
})

describe('extrasForPath — unrecognized / base tabs', () => {
  it('returns [] for a path with no registered extras (e.g. Import)', () => {
    expect(extrasForPath(`${GUARD_MOVEMENT_BASE}/import`, TODAY)).toEqual([])
  })

  it('Queue (exact base path) surfaces only the movement-type filter', () => {
    const extras = extrasForPath(GUARD_MOVEMENT_BASE, TODAY)
    expect(extras.map((e) => e.key)).toEqual(['type'])
    expect(extras[0].kind).toBe('value')
  })
})

describe('extrasForPath — Tracker', () => {
  it('does not register the legacy "missing" flag (the group chip owns it; a restored flag would claim a filter not applied)', () => {
    const extras = extrasForPath(`${GUARD_MOVEMENT_BASE}/tracker`, TODAY)
    expect(extras).toEqual([])
  })
})

describe('extrasForPath — Records', () => {
  const extras = extrasForPath(`${GUARD_MOVEMENT_BASE}/records`, TODAY)

  it('surfaces type / status / startDate / endDate, in order', () => {
    expect(extras.map((e) => e.key)).toEqual(['type', 'status', 'startDate', 'endDate'])
  })

  it('type + status skip the "all" sentinel; date fields never skip', () => {
    const type = extras.find((e) => e.key === 'type')
    const status = extras.find((e) => e.key === 'status')
    const startDate = extras.find((e) => e.key === 'startDate')
    if (type?.kind !== 'value' || status?.kind !== 'value' || startDate?.kind !== 'value') {
      throw new Error('expected value-kind specs')
    }
    expect(type.skip?.('all')).toBe(true)
    expect(type.skip?.('on_sick_leave')).toBe(false)
    expect(status.skip?.('all')).toBe(true)
    expect(startDate.skip).toBeUndefined()
  })

  it('resolves labels via MOVEMENT_LABEL / STATUS_LABEL', () => {
    const type = extras.find((e) => e.key === 'type')
    const status = extras.find((e) => e.key === 'status')
    if (type?.kind !== 'value' || status?.kind !== 'value') throw new Error('expected value specs')
    expect(type.toText('on_sick_leave')).toBe('Sick Leave')
    expect(status.toText('pending')).toBe(STATUS_LABEL.pending)
  })
})

describe('extrasForPath — Calendar', () => {
  const extras = extrasForPath(`${GUARD_MOVEMENT_BASE}/calendar`, TODAY)

  it('surfaces start / end / types, in order', () => {
    expect(extras.map((e) => e.key)).toEqual(['start', 'end', 'types'])
  })

  it('skips start/end when they equal the default 14d-ending-today window', () => {
    const start = extras.find((e) => e.key === 'start')
    const end = extras.find((e) => e.key === 'end')
    if (start?.kind !== 'value' || end?.kind !== 'value') throw new Error('expected value specs')
    expect(start.skip?.('2026-07-10')).toBe(true) // 2026-07-24 - 14d
    expect(start.skip?.('2026-06-01')).toBe(false) // customized
    expect(end.skip?.(TODAY)).toBe(true)
    expect(end.skip?.('2026-07-20')).toBe(false)
  })

  it('formats start/end as short dates', () => {
    const start = extras.find((e) => e.key === 'start')
    if (start?.kind !== 'value') throw new Error('expected value spec')
    expect(start.toText('2026-07-08')).toMatch(/Jul/)
  })

  describe('types (multi) decode/encode round trip', () => {
    const typesSpec = extras.find((e) => e.key === 'types')
    if (typesSpec?.kind !== 'multi') throw new Error('expected multi spec')

    it('decodes the default off-set when the param equals it (order preserved, no sort)', () => {
      const encoded = encodeTypesParam(TERMINAL_MOVEMENT_TYPES, TERMINAL_MOVEMENT_TYPES)
      // Equal to default → the page never sets the param in that case, but the
      // decode function itself should still round-trip correctly if handed the
      // literal default list.
      expect(encoded).toBeNull()
      expect(typesSpec.decode(TERMINAL_MOVEMENT_TYPES.join(','))).toEqual([...TERMINAL_MOVEMENT_TYPES])
    })

    it('decodes "none" (all types shown) to an empty list', () => {
      expect(typesSpec.decode('none')).toEqual([])
    })

    it('removing one value from the off-set re-encodes the remainder', () => {
      const off = ['backout', 'resigned', 'dismissed']
      const decoded = typesSpec.decode(off.join(','))
      expect(decoded).toEqual(['backout', 'resigned', 'dismissed']) // input order preserved
      const remaining = decoded.filter((v) => v !== 'backout')
      expect(typesSpec.encode(remaining)).toBe('dismissed,resigned') // encode sorts its output
    })

    it('removing the last remaining off-value re-encodes to "none"', () => {
      const remaining: string[] = []
      expect(typesSpec.encode(remaining)).toBe('none')
    })

    it('resolves chip text via MOVEMENT_LABEL', () => {
      expect(typesSpec.toText('backout')).toBe('Back Out')
    })
  })
})

describe('filterKeysForPath', () => {
  it('always includes det + q ahead of the tab-specific extras', () => {
    expect(filterKeysForPath(`${GUARD_MOVEMENT_BASE}/tracker`, TODAY)).toEqual(['det', 'q'])
    expect(filterKeysForPath(`${GUARD_MOVEMENT_BASE}/calendar`, TODAY)).toEqual([
      'det', 'q', 'start', 'end', 'types',
    ])
  })
})
