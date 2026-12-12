import { describe, it, expect } from 'vitest'
import {
  serializeDetachmentFilter,
  parseDetachmentFilter,
  parseDetachmentFilterFromParams,
  buildFilterSummary,
  buildActiveFilters,
  PRESET_LABELS,
  isDetachmentPreset,
  type DetachmentFilter,
} from './filter'

const FULL: DetachmentFilter = {
  area: 'NCR', city: 'Makati', company: 'client-uuid-1', q: 'abiva', mySites: true,
}

describe('serializeDetachmentFilter / parseDetachmentFilter', () => {
  it('round-trips a full filter', () => {
    const s = serializeDetachmentFilter(FULL)
    expect(parseDetachmentFilter(s)).toEqual(FULL)
  })

  it('omits empty fields from the serialized form', () => {
    const s = serializeDetachmentFilter({ area: 'NCR' })
    expect(s).toEqual({ area: 'NCR' })
    expect(parseDetachmentFilter(s)).toEqual({ area: 'NCR' })
  })

  it('coerces mySites to a boolean', () => {
    const s = serializeDetachmentFilter({ mySites: false })
    expect(s.mySites).toBeUndefined()
    expect(parseDetachmentFilter({ mySites: true }).mySites).toBe(true)
  })
})

describe('buildFilterSummary', () => {
  it('joins active filters into a human string', () => {
    expect(buildFilterSummary(FULL, { 'client-uuid-1': 'Abiva Inc' })).toBe(
      'Area: NCR · City: Makati · Company: Abiva Inc · Search: “abiva” · My Sites',
    )
  })
  it('returns "All detachments" when no filter is active', () => {
    expect(buildFilterSummary({}, {})).toBe('All detachments')
  })
})

describe('buildActiveFilters', () => {
  it('emits one chip per active filter with a clearHref dropping just that key', () => {
    const chips = buildActiveFilters(FULL, { 'client-uuid-1': 'Abiva Inc' }, '/base')
    expect(chips.map((c) => c.key)).toEqual(['area', 'city', 'company', 'q', 'my_sites'])
    const area = chips.find((c) => c.key === 'area')!
    expect(area.label).toBe('Area: NCR')
    expect(area.clearHref).toContain('city=Makati')
    expect(area.clearHref).not.toContain('area=NCR')
  })
  it('returns [] when nothing is active', () => {
    expect(buildActiveFilters({}, {}, '/base')).toEqual([])
  })
})

describe('status filter (shared table+map)', () => {
  it('parseDetachmentFilterFromParams reads ?status=', () => {
    expect(parseDetachmentFilterFromParams({ status: 'single_post' }).status).toBe('single_post')
    expect(parseDetachmentFilterFromParams({ status: 'operational' }).status).toBe('operational')
    expect(parseDetachmentFilterFromParams({ status: 'terminated' }).status).toBe('terminated')
  })
  it('ignores an invalid status and treats missing as undefined', () => {
    expect(parseDetachmentFilterFromParams({ status: 'bogus' }).status).toBeUndefined()
    expect(parseDetachmentFilterFromParams({}).status).toBeUndefined()
  })
  it('parseDetachmentFilter (serialized) reads status', () => {
    expect(parseDetachmentFilter({ status: 'single_post' }).status).toBe('single_post')
    expect(parseDetachmentFilter({ status: 'nope' }).status).toBeUndefined()
  })
  it('serializeDetachmentFilter round-trips status', () => {
    expect(serializeDetachmentFilter({ status: 'operational' }).status).toBe('operational')
    expect(serializeDetachmentFilter({}).status).toBeUndefined()
  })
  it('buildActiveFilters emits a Status chip when status is set and clearHref drops status', () => {
    const chips = buildActiveFilters(
      { area: 'NCR', status: 'single_post' },
      {},
      '/base',
    )
    expect(chips.map((c) => c.key)).toContain('status')
    const chip = chips.find((c) => c.key === 'status')!
    expect(chip.label).toBe('Status: Single-post')
    expect(chip.clearHref).toContain('area=NCR')
    expect(chip.clearHref).not.toContain('status=')
    // reverse: clearing a sibling chip must PRESERVE status (paramValue registration)
    const areaChip = chips.find((c) => c.key === 'area')!
    expect(areaChip.clearHref).toContain('status=single_post')
  })
  it('buildFilterSummary includes status when set', () => {
    expect(buildFilterSummary({ status: 'terminated' }, {})).toBe('Status: Terminated')
    expect(buildFilterSummary({ area: 'NCR', status: 'single_post' }, {})).toBe('Area: NCR · Status: Single-post')
  })
  it('buildActiveFilters does not emit a Status chip when status is unset', () => {
    const chips = buildActiveFilters({ area: 'NCR' }, {}, '/base')
    expect(chips.find((c) => c.key === 'status')).toBeUndefined()
  })
})

describe('parseDetachmentFilterFromParams (raw URL form — shared by page + map)', () => {
  it('reads the same keys the masterlist page does', () => {
    expect(parseDetachmentFilterFromParams({
      area: 'NCR', city: 'Quezon City', company: 'client-1', q: 'mcdo', preset: 'understaffed',
    })).toEqual({ area: 'NCR', city: 'Quezon City', company: 'client-1', q: 'mcdo', preset: 'understaffed' })
  })
  it('maps the URL flag my_sites=1 → mySites:true (the map-drift bug)', () => {
    expect(parseDetachmentFilterFromParams({ my_sites: '1' }).mySites).toBe(true)
    // anything other than the exact string '1' is NOT my-sites
    expect(parseDetachmentFilterFromParams({ my_sites: '0' }).mySites).toBeUndefined()
    expect(parseDetachmentFilterFromParams({}).mySites).toBeUndefined()
  })
  it('ignores an invalid preset and empty strings', () => {
    expect(parseDetachmentFilterFromParams({ preset: 'bogus', area: '' })).toEqual({})
  })
  it('takes the first value for array params (defensive)', () => {
    expect(parseDetachmentFilterFromParams({ area: ['NCR', 'Luzon'] }).area).toBe('NCR')
  })
  it('does NOT understand the serialized camelCase form (that is parseDetachmentFilter)', () => {
    // The serialized engine form uses `mySites: true`; the URL parser only reads `my_sites=1`.
    // This documents why the map must use THIS parser, not parseDetachmentFilter.
    expect(parseDetachmentFilterFromParams({ mySites: 'true' } as Record<string, string>).mySites).toBeUndefined()
    expect(parseDetachmentFilter({ mySites: true }).mySites).toBe(true)
  })
})

it('parseDetachmentFilterFromParams accepts critically_short preset', () => {
  expect(parseDetachmentFilterFromParams({ preset: 'critically_short' }).preset).toBe('critically_short')
})
it('PRESET_LABELS has a critically_short label', () => {
  expect(PRESET_LABELS.critically_short).toBe('Critically short today')
})

describe('drifting preset', () => {
  it('parses ?preset=drifting from URL params', () => {
    expect(parseDetachmentFilterFromParams({ preset: 'drifting' }).preset).toBe('drifting')
  })
  it('parses drifting from the serialized form', () => {
    expect(parseDetachmentFilter({ preset: 'drifting' }).preset).toBe('drifting')
  })
  it('labels it for the active-filter chip', () => {
    expect(PRESET_LABELS.drifting).toBe('Drifting')
  })
})

describe('no_client_emails preset', () => {
  it('parses from URL params', () => {
    expect(parseDetachmentFilterFromParams({ preset: 'no_client_emails' }).preset)
      .toBe('no_client_emails')
  })
  it('parses from the serialized bulk form', () => {
    expect(parseDetachmentFilter({ preset: 'no_client_emails' }).preset)
      .toBe('no_client_emails')
  })
  it('has a label', () => {
    expect(PRESET_LABELS.no_client_emails).toBe('No client emails')
  })
})

describe('no_phone preset', () => {
  it('parses from URL params', () => {
    expect(parseDetachmentFilterFromParams({ preset: 'no_phone' }).preset).toBe('no_phone')
  })
  it('parses from the serialized bulk form', () => {
    expect(parseDetachmentFilter({ preset: 'no_phone' }).preset).toBe('no_phone')
  })
  it('has a label', () => {
    expect(PRESET_LABELS.no_phone).toBe('No site phone')
  })
})

describe('no_commander preset', () => {
  it('parses from URL params and the serialized bulk form', () => {
    expect(parseDetachmentFilterFromParams({ preset: 'no_commander' }).preset).toBe('no_commander')
    expect(parseDetachmentFilter({ preset: 'no_commander' }).preset).toBe('no_commander')
  })
  it('has a label', () => {
    expect(PRESET_LABELS.no_commander).toBe('No commander')
  })
})

describe('isDetachmentPreset', () => {
  it('accepts every labelled preset and nothing else', () => {
    for (const k of Object.keys(PRESET_LABELS)) expect(isDetachmentPreset(k)).toBe(true)
    for (const v of ['', 'nope', 'toString', '__proto__', undefined, 1, null]) expect(isDetachmentPreset(v)).toBe(false)
  })
  it('drops an unknown preset from both parsers', () => {
    expect(parseDetachmentFilterFromParams({ preset: 'toString' }).preset).toBeUndefined()
    expect(parseDetachmentFilter({ preset: 'bogus' }).preset).toBeUndefined()
  })
})

describe('relation filter (Main / Sub)', () => {
  it.each(['main', 'sub'] as const)('round-trips %s through serialize / parse', (relation) => {
    const s = serializeDetachmentFilter({ relation })
    expect(s).toEqual({ relation })
    expect(parseDetachmentFilter(s)).toEqual({ relation })
  })
  it('parseDetachmentFilter ignores an unknown relation', () => {
    expect(parseDetachmentFilter({ relation: 'both' })).toEqual({})
  })
  it('reads ?relation= from raw URL params (page, map and export share this parser)', () => {
    expect(parseDetachmentFilterFromParams({ relation: 'sub' }).relation).toBe('sub')
    expect(parseDetachmentFilterFromParams({ relation: ['main', 'sub'] }).relation).toBe('main')
    expect(parseDetachmentFilterFromParams({ relation: 'x' }).relation).toBeUndefined()
  })
  it('is described in the summary', () => {
    expect(buildFilterSummary({ relation: 'main' }, {})).toBe('Main detachments')
    expect(buildFilterSummary({ area: 'NCR', relation: 'sub' }, {})).toBe('Area: NCR · Sub-detachments')
  })
  it('emits a chip whose clearHref drops only relation, and other chips keep it', () => {
    const chips = buildActiveFilters({ area: 'NCR', relation: 'sub' }, {}, '/base')
    expect(chips.map((c) => c.key)).toEqual(['area', 'relation'])
    expect(chips.find((c) => c.key === 'relation')).toMatchObject({ label: 'Sub-detachments', clearHref: '/base?area=NCR' })
    expect(chips.find((c) => c.key === 'area')!.clearHref).toBe('/base?relation=sub')
  })
})

describe('client group filter (Group / No group)', () => {
  const GID = '11111111-1111-4111-8111-111111111111'
  const groupNames = { [GID]: 'Ayala Properties' }
  it('round-trips through the serialized bulk form', () => {
    const f: DetachmentFilter = { clientGroup: GID, company: 'c1' }
    expect(serializeDetachmentFilter(f)).toEqual({ company: 'c1', clientGroup: GID })
    expect(parseDetachmentFilter(serializeDetachmentFilter(f))).toEqual(f)
    expect(parseDetachmentFilter(serializeDetachmentFilter({ clientGroup: 'none' }))).toEqual({ clientGroup: 'none' })
    expect(serializeDetachmentFilter({}).clientGroup).toBeUndefined()
    expect(parseDetachmentFilter({ clientGroup: 5 as unknown as string }).clientGroup).toBeUndefined()
  })
  it('reads ?client_group= from raw URL params (page, map and export share this parser)', () => {
    expect(parseDetachmentFilterFromParams({ client_group: GID }).clientGroup).toBe(GID)
    expect(parseDetachmentFilterFromParams({ client_group: 'none' }).clientGroup).toBe('none')
    expect(parseDetachmentFilterFromParams({ client_group: [GID, 'x'] }).clientGroup).toBe(GID)
    expect(parseDetachmentFilterFromParams({ client_group: '' }).clientGroup).toBeUndefined()
  })
  it('is described in the summary with the group name, or "No group"', () => {
    expect(buildFilterSummary({ clientGroup: GID }, {}, groupNames)).toBe('Group: Ayala Properties')
    expect(buildFilterSummary({ clientGroup: 'none' }, {}, groupNames)).toBe('No group')
    expect(buildFilterSummary({ area: 'NCR', clientGroup: GID }, {}, groupNames)).toBe('Area: NCR · Group: Ayala Properties')
  })
  it('emits a chip whose clearHref drops only client_group, and other chips keep it', () => {
    const chips = buildActiveFilters({ area: 'NCR', clientGroup: GID }, {}, '/base', groupNames)
    const chip = chips.find((c) => c.key === 'client_group')!
    expect(chip.label).toBe('Group: Ayala Properties')
    expect(chip.clearHref).toBe('/base?area=NCR')
    expect(chips.find((c) => c.key === 'area')!.clearHref).toBe(`/base?client_group=${GID}`)
    expect(buildActiveFilters({ clientGroup: 'none' }, {}, '/base')[0]).toMatchObject({ key: 'client_group', label: 'No group', clearHref: '/base' })
  })
})
