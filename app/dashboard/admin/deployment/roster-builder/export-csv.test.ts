import { describe, it, expect } from 'vitest'
import { rosterToCsv } from './export-csv'
import type { RosterPlan, RosterCandidate } from '@/lib/roster/types'
import type { ResolvedScreeningCriteria } from '@/lib/screening/types'

const emptyCriteria: ResolvedScreeningCriteria = {
  min_age: null,
  max_age: null,
  min_height_cm: null,
  min_education: null,
  extra: {},
  sources: { min_age: null, max_age: null, min_height_cm: null, min_education: null },
}

const baseCandidate: RosterCandidate = {
  guardId: 'guard-1',
  fullName: 'Cruz, Juan',
  guardCode: 'GC001',
  status: 'on_duty',
  group: 'available',
  distanceKm: 3.456,
  homeLat: null,
  homeLng: null,
  availabilityDate: null,
  sourceDetachmentId: null,
  sourceDetachmentName: null,
  sourceBalance: null,
  overqualifiedAtSource: false,
  fit: {
    overall: 72.5,
    subscores: [],
    screening: null,
    hasNeed: true,
    eligible: true,
  },
  screening: { pass: true, results: [], failures: [] },
}

const transferCandidate: RosterCandidate = {
  guardId: 'guard-2',
  fullName: 'Santos, Maria',
  guardCode: 'GC002',
  status: 'on_duty',
  group: 'transfer',
  distanceKm: 8.1,
  homeLat: null,
  homeLng: null,
  availabilityDate: '2026-07-01',
  sourceDetachmentId: 'det-source',
  sourceDetachmentName: 'Eastwood Site',
  sourceBalance: {
    detachmentId: 'det-source',
    detachmentName: 'Eastwood Site',
    onDutyBefore: 10,
    onDutyAfter: 9,
    requiredManpower: 8,
    relieverStatus: 'EXCESS',
    breaksSource: false,
  },
  overqualifiedAtSource: false,
  fit: {
    overall: 88.0,
    subscores: [],
    screening: null,
    hasNeed: true,
    eligible: true,
  },
  screening: null,
}

const plan: RosterPlan = {
  target: {
    detachmentId: 'det-1',
    name: 'Makati CBD',
    clientName: 'Acme Corp',
    city: 'Makati',
    address: '123 Ayala Ave, Makati',
    lat: 14.5573,
    lng: 121.0222,
    criteria: emptyCriteria,
    hasCriteria: false,
    need: { need: 5, regularGap: 3, relieverGap: 2, source: 'live' },
    poolMemberIds: ['det-1'],
    poolMainName: null,
  },
  slots: { total: 5, regulars: 3, relievers: 2, buffer: 5 },
  available: [baseCandidate],
  transfers: [transferCandidate],
  transferMode: 'surplus',
}

describe('rosterToCsv', () => {
  it('emits the correct header line', () => {
    const csv = rosterToCsv(plan)
    const [header] = csv.split('\n')
    expect(header).toBe(
      'group,name,guard_code,status,distance_km,fit_overall,screening_pass,source_detachment,source_after_balance,availability_date',
    )
  })

  it('emits available candidate row with correct values', () => {
    const csv = rosterToCsv(plan)
    const lines = csv.split('\n')
    // line index 1 = first available candidate
    expect(lines[1]).toBe('available,"Cruz, Juan",GC001,on_duty,3.46,72.50,true,,,')
    // Cross-check name quoting explicitly
    expect(lines[1]).toContain('"Cruz, Juan"')
  })

  it('emits transfer candidate row with source balance and availability date', () => {
    const csv = rosterToCsv(plan)
    const lines = csv.split('\n')
    // line index 2 = first transfer candidate
    const row = lines[2]
    expect(row).toContain('transfer')
    expect(row).toContain('Santos')
    expect(row).toContain('10→9')
    expect(row).toContain('2026-07-01')
    expect(row).toContain('Eastwood Site')
  })

  it('screening_pass is blank when screening is null', () => {
    const csv = rosterToCsv(plan)
    const lines = csv.split('\n')
    const transferRow = lines[2]
    // screening_pass column should be empty → fit_overall,<empty>,source_detachment pattern
    // "Santos, Maria" is quoted so full row is parseable; check via the full expected row
    expect(transferRow).toBe('transfer,"Santos, Maria",GC002,on_duty,8.10,88.00,,Eastwood Site,10→9,2026-07-01')
  })

  it('produces exactly header + 1 available + 1 transfer = 3 lines', () => {
    const csv = rosterToCsv(plan)
    expect(csv.split('\n')).toHaveLength(3)
  })

  it('returns only header when plan has no candidates', () => {
    const empty: RosterPlan = { ...plan, available: [], transfers: [] }
    const csv = rosterToCsv(empty)
    expect(csv.split('\n')).toHaveLength(1)
  })

  it('escapes internal commas in names by wrapping in quotes', () => {
    const csv = rosterToCsv(plan)
    // "Cruz, Juan" should be wrapped in double-quotes
    expect(csv).toContain('"Cruz, Juan"')
  })

  it('distance_km rounds to 2 decimal places', () => {
    const csv = rosterToCsv(plan)
    // 3.456 → 3.46
    expect(csv).toContain('3.46')
  })
})
