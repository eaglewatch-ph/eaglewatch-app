import { describe, it, expect } from 'vitest'
import { pinTooltipText } from './pin-tooltip'
import { pinLabelText } from './pin-label'
import { toPinRecord, lensCoverage, detachmentStatusPinColor, isApproximate, locationProvenance, popupFacts, markerShapeForStatus, clusterDonutArcs, coverageHealthPinColor, clusterHealthSummary, firstEmbed, rawDetachmentToMapRow, latestComputedAt, HEALTH_TINT, type MapRow, type RawDetachmentMapRow } from './pin-record'

const base: MapRow = {
  id: 'd1', name: 'McDo Trinoma', status: 'operational', detachment_id: 'MCD-1',
  client_id: 'c1',
  client_name: 'Golden Arches', city: 'Quezon City', area: 'NCR', contact_number: '0917',
  latitude: 14.65, longitude: 121.03, geocode_precision: 'rooftop', geocode_source: 'places', geocode_stale: null,
  dc_name: 'Sgt. Cruz', dc_contact: '0918', dc_employee_id: null,
  health: null, authorized: null, on_duty: null,
  drift_reconciled_at: null,
  pooled_into_detachment_id: null, pooled_into_name: null,
}

describe('toPinRecord', () => {
  it('maps a row with coords to a plottable pin', () => {
    const p = toPinRecord(base)
    // color now encodes coverage health (grey = no snapshot), not type/status
    expect(p).toMatchObject({ id: 'd1', name: 'McDo Trinoma', lat: 14.65, lng: 121.03, approximate: false, color: coverageHealthPinColor(null) })
  })
  it('flags approximate pins', () => {
    expect(toPinRecord({ ...base, geocode_precision: 'approximate' })!.approximate).toBe(true)
    expect(toPinRecord({ ...base, geocode_precision: 'manual' })!.approximate).toBe(false)
  })
  it('returns null when there are no coordinates (goes to the unmapped list)', () => {
    expect(toPinRecord({ ...base, latitude: null, longitude: null })).toBeNull()
    expect(toPinRecord({ ...base, geocode_precision: 'failed', latitude: null, longitude: null })).toBeNull()
    // partial geocode failure — one axis null — is still unmapped
    expect(toPinRecord({ ...base, latitude: 14.65, longitude: null })).toBeNull()
    expect(toPinRecord({ ...base, latitude: null, longitude: 121.03 })).toBeNull()
  })
  it('threads client_id through to the pin (showcase logo-rail filter)', () => {
    expect(toPinRecord({ ...base, client_id: 'c-77' })!.clientId).toBe('c-77')
    expect(toPinRecord({ ...base, client_id: null })!.clientId).toBeNull()
  })
})

describe('detachmentStatusPinColor', () => {
  it('gives distinct colors for the active statuses and a fallback', () => {
    expect(detachmentStatusPinColor('operational')).toBe('#10b981')
    expect(detachmentStatusPinColor('single_post')).toBe('#6366f1')
    // terminated is a real status but never plotted (active-only) — falls back to slate
    expect(detachmentStatusPinColor('terminated')).toBe('#64748b')
    expect(detachmentStatusPinColor('whatever')).toBe('#64748b')
  })
})

describe('isApproximate', () => {
  it('is true only for the approximate precision', () => {
    expect(isApproximate('approximate')).toBe(true)
    expect(isApproximate('rooftop')).toBe(false)
    expect(isApproximate(null)).toBe(false)
  })
})

describe('markerShapeForStatus', () => {
  it('operational → teardrop, single_post → diamond, else → teardrop', () => {
    expect(markerShapeForStatus('operational')).toBe('teardrop')
    expect(markerShapeForStatus('single_post')).toBe('diamond')
    expect(markerShapeForStatus('terminated')).toBe('teardrop')
  })
})

describe('clusterDonutArcs', () => {
  it('returns dash-arrays proportional to counts (circumference normalized)', () => {
    const a = clusterDonutArcs({ operational: 1, single_post: 3 }, 100) // C=100
    expect(a.find(s => s.key === 'operational')!.len).toBeCloseTo(25, 1)
    expect(a.find(s => s.key === 'single_post')!.len).toBeCloseTo(75, 1)
    // offsets place arcs contiguously from 12 o'clock (negative running sum)
    expect(a.find(s => s.key === 'operational')!.offset).toBeCloseTo(0, 5)
    expect(a.find(s => s.key === 'single_post')!.offset).toBeCloseTo(-25, 1)
  })
  it('handles a single type (full ring) and zero total (empty)', () => {
    expect(clusterDonutArcs({ operational: 5, single_post: 0 }, 100).filter(s => s.len > 0)).toHaveLength(1)
    expect(clusterDonutArcs({ operational: 0, single_post: 0 }, 100)).toEqual([])
  })
})

describe('clusterHealthSummary', () => {
  it('worst-case ordering is red ▸ amber ▸ green ▸ grey', () => {
    expect(clusterHealthSummary(['green', 'amber', 'red', 'grey']).worst).toBe('red')
    expect(clusterHealthSummary(['green', 'amber', 'grey']).worst).toBe('amber')
    expect(clusterHealthSummary(['green', 'grey']).worst).toBe('green')
    expect(clusterHealthSummary(['grey', 'grey']).worst).toBe('grey')
  })
  it('counts red and amber children', () => {
    const s = clusterHealthSummary(['red', 'red', 'amber', 'green', 'grey'])
    expect(s.redCount).toBe(2)
    expect(s.amberCount).toBe(1)
    expect(s.worst).toBe('red')
  })
  it('treats unknown / null / undefined / missing entries as grey (no throw, no count)', () => {
    const s = clusterHealthSummary(['weird', null, undefined, '', 'amber'])
    expect(s.worst).toBe('amber') // amber present; the junk entries are grey
    expect(s.redCount).toBe(0)
    expect(s.amberCount).toBe(1)
  })
  it('all-grey / all-unknown cluster → grey worst, zero counts', () => {
    expect(clusterHealthSummary(['grey', null, 'nope'])).toEqual({ worst: 'grey', redCount: 0, amberCount: 0 })
  })
  it('empty input → grey / 0 / 0', () => {
    expect(clusterHealthSummary([])).toEqual({ worst: 'grey', redCount: 0, amberCount: 0 })
  })
})

describe('popupFacts', () => {
  it('builds the detailed popup fields, omitting blanks', () => {
    const f = popupFacts(toPinRecord(base)!)
    expect(f.title).toBe('McDo Trinoma')
    expect(f.subtitle).toBe('Golden Arches · Quezon City · NCR')
    expect(f.rows).toEqual([['Det. ID','MCD-1'],['Commander','Sgt. Cruz'],['Contact','0918'],['Location','Precise · via Places']])
    expect(f.approximate).toBe(false)
  })
  it('drops missing subtitle parts and fact rows', () => {
    // geocode_precision null → no Location provenance row either.
    const f = popupFacts(toPinRecord({ ...base, client_name: null, area: null, dc_name: null, dc_contact: null, detachment_id: null, geocode_precision: null, geocode_source: null })!)
    expect(f.subtitle).toBe('Quezon City')
    expect(f.rows).toEqual([])
  })
})

describe('locationProvenance', () => {
  it('labels precise hits with their resolver, falling back to address', () => {
    expect(locationProvenance('rooftop', 'places')).toBe('Precise · via Places')
    expect(locationProvenance('range', 'google')).toBe('Precise · via address')
    expect(locationProvenance('rooftop', null)).toBe('Precise · via address')
  })
  it('labels manual pins regardless of precision', () => {
    expect(locationProvenance('manual', 'manual')).toBe('Manual pin')
    expect(locationProvenance('rooftop', 'manual')).toBe('Manual pin')
  })
  it('flags approximate pins as needing a check', () => {
    expect(locationProvenance('approximate', 'google')).toBe('Approximate (city-level) · needs check')
  })
  it('returns null when there is nothing useful to say', () => {
    expect(locationProvenance('failed', 'google')).toBeNull()
    expect(locationProvenance(null, null)).toBeNull()
  })
})

describe('coverageHealthPinColor', () => {
  it('maps each health to its colour', () => {
    expect(coverageHealthPinColor('green')).toBe('#16a34a')
    expect(coverageHealthPinColor('amber')).toBe('#f59e0b')
    expect(coverageHealthPinColor('red')).toBe('#dc2626')
    expect(coverageHealthPinColor('grey')).toBe('#94a3b8')
  })
  it('falls back to grey for unknown/missing', () => {
    expect(coverageHealthPinColor(null)).toBe('#94a3b8')
    expect(coverageHealthPinColor('weird')).toBe('#94a3b8')
    expect(coverageHealthPinColor('')).toBe('#94a3b8')
  })
})

describe('toPinRecord — health channel', () => {
  function row(extra: Partial<MapRow>): MapRow {
    return {
      id: '1', name: 'X', status: 'operational', detachment_id: null, client_id: null, client_name: null,
      city: null, area: null, contact_number: null, latitude: 14, longitude: 121,
      geocode_precision: 'rooftop', geocode_source: null, geocode_stale: null, dc_name: null, dc_contact: null, dc_employee_id: null,
      health: null, authorized: null, on_duty: null, drift_reconciled_at: null,
      pooled_into_detachment_id: null, pooled_into_name: null, ...extra,
    }
  }
  it('colours the pin by health, not status', () => {
    const p = toPinRecord(row({ status: 'operational', health: 'red' }))!
    expect(p.color).toBe('#dc2626') // red, NOT emerald
    expect(p.health).toBe('red')
  })
  it('defaults to grey when no snapshot health', () => {
    const p = toPinRecord(row({ health: null }))!
    expect(p.color).toBe('#94a3b8')
    expect(p.health).toBe('grey')
  })
})

describe('popupFacts — coverage line', () => {
  it('adds a coverage row when authorized > 0', () => {
    const p = toPinRecord({
      id: '1', name: 'X', status: 'operational', detachment_id: null, client_id: null, client_name: null,
      city: null, area: null, contact_number: null, latitude: 14, longitude: 121,
      geocode_precision: 'rooftop', geocode_source: null, geocode_stale: null, dc_name: null, dc_contact: null, dc_employee_id: null,
      health: 'amber', authorized: 10, on_duty: 9, drift_reconciled_at: null, pooled_into_detachment_id: null, pooled_into_name: null,
    })!
    const f = popupFacts(p)
    expect(f.rows).toContainEqual(['Coverage', '9 on duty · 1 lacking'])
  })
  it('omits the coverage row when there is no authorized strength', () => {
    const p = toPinRecord({
      id: '1', name: 'X', status: 'operational', detachment_id: null, client_id: null, client_name: null,
      city: null, area: null, contact_number: null, latitude: 14, longitude: 121,
      geocode_precision: 'rooftop', geocode_source: null, geocode_stale: null, dc_name: null, dc_contact: null, dc_employee_id: null,
      health: 'grey', authorized: 0, on_duty: 0, drift_reconciled_at: null, pooled_into_detachment_id: null, pooled_into_name: null,
    })!
    expect(popupFacts(p).rows.some((r) => r[0] === 'Coverage')).toBe(false)
    // DB-null path: toPinRecord converts null → 0 via ?? 0; coverage row must still be omitted
    const p2 = toPinRecord({
      id: '1', name: 'X', status: 'operational', detachment_id: null, client_id: null, client_name: null,
      city: null, area: null, contact_number: null, latitude: 14, longitude: 121,
      geocode_precision: 'rooftop', geocode_source: null, geocode_stale: null, dc_name: null, dc_contact: null, dc_employee_id: null,
      health: null, authorized: null, on_duty: null, drift_reconciled_at: null, pooled_into_detachment_id: null, pooled_into_name: null,
    })!
    expect(popupFacts(p2).rows.some((r) => r[0] === 'Coverage')).toBe(false)
  })
})

// ── Loader-side raw-row transform (PR1 single-query rewrite) ────────────────

const rawBase: RawDetachmentMapRow = {
  id: 'd1', name: 'McDo Trinoma', status: 'operational', detachment_id: 'MCD-1',
  client_id: 'c1', clients: { name: 'Golden Arches' },
  city: 'Quezon City', area: 'NCR', contact_number: '0917',
  latitude: 14.65, longitude: 121.03, geocode_precision: 'rooftop', geocode_source: 'places', geocode_stale: null,
  duty_ds_start: '06:00', duty_ds_end: '18:00', duty_ns_start: '18:00', duty_ns_end: '06:00',
  shift_cutoff_time: null, drift_reconciled_at: null,
  detachment_coverage_health: [{ health: 'red', authorized: 4, on_duty: 1, computed_at: '2026-06-12T01:00:00Z', pooled_into_detachment_id: null }],
  detachment_supervisors: [{ position: 'Detachment Commander', employees: { id: 'emp1', full_name: 'Sgt. Cruz', contact_number: '0918' } }],
}

describe('firstEmbed', () => {
  it('unwraps arrays, passes objects through, nulls on empty/missing', () => {
    expect(firstEmbed([{ a: 1 }, { a: 2 }])).toEqual({ a: 1 })
    expect(firstEmbed({ a: 1 })).toEqual({ a: 1 })
    expect(firstEmbed([])).toBeNull()
    expect(firstEmbed(null)).toBeNull()
    expect(firstEmbed(undefined)).toBeNull()
  })
})

describe('rawDetachmentToMapRow', () => {
  it('flattens embedded commander + coverage health into the MapRow shape', () => {
    expect(rawDetachmentToMapRow(rawBase)).toMatchObject({
      id: 'd1', client_name: 'Golden Arches', dc_name: 'Sgt. Cruz', dc_contact: '0918',
      health: 'red', authorized: 4, on_duty: 1,
    })
  })
  it('tolerates object-form embeds (one-to-one detection) and missing embeds', () => {
    const objForm = {
      ...rawBase,
      detachment_coverage_health: { health: 'green', authorized: 1, on_duty: 1, computed_at: '2026-06-12T02:00:00Z', pooled_into_detachment_id: null },
      detachment_supervisors: null,
    }
    expect(rawDetachmentToMapRow(objForm as RawDetachmentMapRow)).toMatchObject({ health: 'green', dc_name: null, dc_contact: null })
    const bare = { ...rawBase, detachment_coverage_health: null, clients: null }
    expect(rawDetachmentToMapRow(bare)).toMatchObject({ health: null, authorized: null, on_duty: null, client_name: null })
  })
  it('feeds toPinRecord unchanged (loader → pin pipeline)', () => {
    const pin = toPinRecord(rawDetachmentToMapRow(rawBase))
    expect(pin).toMatchObject({ id: 'd1', health: 'red', color: coverageHealthPinColor('red') })
  })
  it('keeps client_id on the MapRow (was dropped pre-PR3-showcase)', () => {
    expect(rawDetachmentToMapRow(rawBase).client_id).toBe(rawBase.client_id)
  })
  it('threads dc_employee_id through MapRow and dcEmployeeId through PinRecord (PR8)', () => {
    const mapRow = rawDetachmentToMapRow(rawBase)
    expect(mapRow.dc_employee_id).toBe('emp1')
    const pin = toPinRecord(mapRow)
    expect(pin?.dcEmployeeId).toBe('emp1')
  })
})

describe('pooled sub-detachments (spec §5.1 / §6.2)', () => {
  const pooledRow: MapRow = { ...base, health: 'pooled', authorized: 3, on_duty: 0, pooled_into_detachment_id: 'm', pooled_into_name: 'Main' }

  it('toPinRecord keeps the pooled state and the main name', () => {
    const p = toPinRecord(pooledRow)!
    expect(p).toMatchObject({ health: 'pooled', pooledIntoId: 'm', pooledIntoName: 'Main', color: coverageHealthPinColor('pooled') })
    expect(p.color).toBe('#818cf8')
  })
  it('a non-pooled row with a stale pooled_into_detachment_id is a normal, unpooled pin', () => {
    const p = toPinRecord({ ...base, health: 'green', authorized: 4, on_duty: 4, pooled_into_detachment_id: 'old-main', pooled_into_name: 'Old Main' })!
    expect(p).toMatchObject({ health: 'green', pooledIntoId: null, pooledIntoName: null })
    expect(popupFacts(p).rows.some((r) => r[1].startsWith('Pooled with'))).toBe(false)
    expect(popupFacts(p).rows).toContainEqual(['Coverage', '4 on duty · fully manned'])
  })
  it('popupFacts shows "Pooled with <main>" instead of a coverage verdict', () => {
    const f = popupFacts(toPinRecord(pooledRow)!)
    expect(f.rows.filter((r) => r[0] === 'Coverage')).toEqual([['Coverage', 'Pooled with Main']])
  })
  it('popupFacts falls back to generic wording when the main name is unknown', () => {
    const f = popupFacts(toPinRecord({ ...pooledRow, pooled_into_name: null })!)
    expect(f.rows).toContainEqual(['Coverage', 'Pooled with its main detachment'])
  })
  it('rawDetachmentToMapRow carries the embedded pooled_into_detachment_id (name is filled by the loader)', () => {
    const raw: RawDetachmentMapRow = {
      ...rawBase,
      detachment_coverage_health: { health: 'pooled', authorized: 3, on_duty: 0, computed_at: 'T', pooled_into_detachment_id: 'm' },
    }
    expect(rawDetachmentToMapRow(raw)).toMatchObject({ health: 'pooled', pooled_into_detachment_id: 'm', pooled_into_name: null })
  })
})

describe('lensCoverage — what the hover tooltip / always-on label may show (spec §4/§8, D11)', () => {
  const pooledRow: MapRow = { ...base, health: 'pooled', authorized: 3, on_duty: 0, pooled_into_detachment_id: 'm', pooled_into_name: 'Main' }

  it('a pooled sub has no coverage figures, so the tooltip and label fall back to the name only', () => {
    const pin = toPinRecord(pooledRow)!
    expect(lensCoverage(pin)).toBeUndefined()
    expect(pinTooltipText({ name: pin.name, coverage: lensCoverage(pin) })).toBe('McDo Trinoma')
    expect(pinLabelText({ name: pin.name, coverage: lensCoverage(pin) })).toBe('McDo Trinoma')
    for (const text of [pinTooltipText({ name: pin.name, coverage: lensCoverage(pin) }), pinLabelText({ name: pin.name, coverage: lensCoverage(pin) })]) {
      expect(text).not.toMatch(/short|0\/3|on duty/i)
    }
  })
  it('a normal pin keeps its figures', () => {
    const pin = toPinRecord({ ...base, health: 'amber', authorized: 12, on_duty: 8 })!
    expect(lensCoverage(pin)).toEqual({ onDuty: 8, authorized: 12 })
    expect(pinTooltipText({ name: pin.name, coverage: lensCoverage(pin) })).toBe('McDo Trinoma · On duty 8/12 · 4 short')
  })
  it('a non-pooled row with a stale pooled_into_detachment_id still shows its figures', () => {
    const pin = toPinRecord({ ...base, health: 'green', authorized: 4, on_duty: 4, pooled_into_detachment_id: 'old', pooled_into_name: 'Old' })!
    expect(lensCoverage(pin)).toEqual({ onDuty: 4, authorized: 4 })
  })
})

describe('latestComputedAt', () => {
  it('returns the max computed_at across rows, null when none', () => {
    const r2: RawDetachmentMapRow = { ...rawBase, id: 'd2', detachment_coverage_health: [{ health: 'green', authorized: 1, on_duty: 1, computed_at: '2026-06-12T03:00:00Z', pooled_into_detachment_id: null }] }
    expect(latestComputedAt([rawBase, r2])).toBe('2026-06-12T03:00:00Z')
    expect(latestComputedAt([{ ...rawBase, detachment_coverage_health: null }])).toBeNull()
    expect(latestComputedAt([])).toBeNull()
  })
  it('also works when the embed arrives as an object — the live shape (detachment_id is the PK → one-to-one detection)', () => {
    const objForm: RawDetachmentMapRow = {
      ...rawBase,
      detachment_coverage_health: { health: 'amber', authorized: 2, on_duty: 1, computed_at: '2026-06-12T05:00:00Z', pooled_into_detachment_id: null },
    }
    expect(latestComputedAt([objForm])).toBe('2026-06-12T05:00:00Z')
  })
})

describe('HEALTH_TINT', () => {
  it('maps the 5 health keys to the pale cluster-centre palette', () => {
    expect(HEALTH_TINT).toEqual({ red: '#fee2e2', amber: '#fef3c7', green: '#dcfce7', grey: '#f1f5f9', pooled: '#eef2ff' })
  })
})
