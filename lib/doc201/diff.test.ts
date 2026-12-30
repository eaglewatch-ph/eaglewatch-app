import { describe, it, expect } from 'vitest'
import { crossedReminderTiers } from '@/lib/employees/documents-pure'
import { diffDoc201, dedupeMatchedByEmployee, type Doc201DiffInput } from './diff'
import type { Doc201ParsedRow } from './types'

const TYPE_IDS = {
  neuro_psych: 't-neuro', drug_test: 't-drug', nbi_clearance: 't-nbi',
  barangay_clearance: 't-brgy', police_clearance: 't-police',
  medical_cert: 't-ape', chest_xray: 't-chestpa', training_sbr: 't-training',
}
const REMINDER_DAYS = {
  neuro_psych: [60, 30, 7], drug_test: [60, 30, 7], nbi_clearance: [60, 30, 7],
  barangay_clearance: [60, 30, 7], police_clearance: [60, 30, 7],
  medical_cert: [60, 30, 7], chest_xray: [60, 30, 7], training_sbr: [60, 30, 7],
}
const TODAY = '2026-07-16'
// Expected reminder stamp for an imported expiry (tiers already crossed as of TODAY).
const stamp = (expiry: string) => crossedReminderTiers(expiry, TODAY, [60, 30, 7], [])

const row = (
  employeeId: string,
  e: Partial<Record<keyof typeof TYPE_IDS, string | null>>,
  licenseExpiry: string | null = null,
): { employeeId: string; row: Doc201ParsedRow } => ({
  employeeId,
  row: {
    rowIndex: 1, guardCode: 'x', name: 'x', fileStatus: null, detachmentName: null,
    licenseExpiry,
    expiries: {
      neuro_psych: e.neuro_psych ?? null, drug_test: e.drug_test ?? null, nbi_clearance: e.nbi_clearance ?? null,
      barangay_clearance: e.barangay_clearance ?? null, police_clearance: e.police_clearance ?? null,
      medical_cert: e.medical_cert ?? null, chest_xray: e.chest_xray ?? null, training_sbr: e.training_sbr ?? null,
    },
  },
})
const base = (over: Partial<Doc201DiffInput>): Doc201DiffInput => ({
  matched: [], currentByKey: new Map(), typeIdByKey: TYPE_IDS, reminderDaysByType: REMINDER_DAYS,
  today: TODAY, previousImportDate: '2026-07-02', ...over,
})

describe('diffDoc201', () => {
  it('creates records + new_record events for a fresh guard (backlog past date is still new_record)', () => {
    const out = diffDoc201(base({ matched: [row('e1', { neuro_psych: '2026-08-09', nbi_clearance: '2020-01-01' })] }))
    expect(out.recordWrites).toEqual([
      { employeeId: 'e1', documentTypeId: 't-neuro', expiry: '2026-08-09', op: 'insert', remindedThresholds: stamp('2026-08-09') },
      { employeeId: 'e1', documentTypeId: 't-nbi', expiry: '2020-01-01', op: 'insert', remindedThresholds: stamp('2020-01-01') },
    ])
    expect(out.events.filter((e) => e.kind === 'new_record')).toHaveLength(2)
    expect(out.events.filter((e) => e.kind === 'newly_expired')).toHaveLength(0)
    expect(out.stats.recordsCreated).toBe(2)
  })

  it('stamps reminder tiers so a bulk import never floods the sweep', () => {
    // expired doc → [-1] (already-expired suppressed); far-future doc → [] (nothing crossed → will fire later organically)
    const out = diffDoc201(base({ matched: [row('e1', { nbi_clearance: '2020-01-01', neuro_psych: '2030-01-01' })] }))
    const byType = Object.fromEntries(out.recordWrites.map((w) => [w.documentTypeId, w.remindedThresholds]))
    expect(byType['t-nbi']).toEqual([-1])
    expect(byType['t-neuro']).toEqual([])
  })

  it('emits renewed (and re-arms reminders → []) when the date moves forward to the future', () => {
    const cur = new Map([['e1:t-neuro', '2025-01-01']])
    const out = diffDoc201(base({ matched: [row('e1', { neuro_psych: '2027-01-01' })], currentByKey: cur }))
    expect(out.recordWrites).toEqual([{ employeeId: 'e1', documentTypeId: 't-neuro', expiry: '2027-01-01', op: 'update', remindedThresholds: [], prevExpiry: '2025-01-01' }])
    expect(out.events).toEqual([{ employeeId: 'e1', documentTypeId: 't-neuro', kind: 'renewed', oldExpiry: '2025-01-01', newExpiry: '2027-01-01' }])
    expect(out.stats.renewed).toBe(1)
  })

  it('a backward date change stamps the new (past) date’s crossed tiers', () => {
    const cur = new Map([['e1:t-police', '2026-12-01']])
    const out = diffDoc201(base({ matched: [row('e1', { police_clearance: '2026-07-05' })], currentByKey: cur }))
    expect(out.recordWrites).toEqual([{ employeeId: 'e1', documentTypeId: 't-police', expiry: '2026-07-05', op: 'update', remindedThresholds: stamp('2026-07-05'), prevExpiry: '2026-12-01' }])
  })

  it('treats a pre-existing NULL-expiry record as an UPDATE, not an insert (unique-constraint guard)', () => {
    const cur = new Map<string, string | null>([['e1:t-nbi', null]])
    const out = diffDoc201(base({ matched: [row('e1', { nbi_clearance: '2026-09-01' })], currentByKey: cur }))
    expect(out.recordWrites).toEqual([{ employeeId: 'e1', documentTypeId: 't-nbi', expiry: '2026-09-01', op: 'update', remindedThresholds: stamp('2026-09-01'), prevExpiry: null }])
    expect(out.events).toHaveLength(0) // no prior date → not a lifecycle event
    expect(out.stats.recordsCreated).toBe(0)
    expect(out.stats.recordsUpdated).toBe(1)
  })

  it('leaves a NULL-expiry record alone (no write, no wentBlank-vs-create confusion) on a blank incoming', () => {
    const cur = new Map<string, string | null>([['e1:t-nbi', null]])
    const out = diffDoc201(base({ matched: [row('e1', { nbi_clearance: null })], currentByKey: cur }))
    expect(out.recordWrites).toHaveLength(0)
    expect(out.stats.wentBlank).toBe(1)
  })

  it('emits renewed even when both old and new are in the future', () => {
    const cur = new Map([['e1:t-neuro', '2026-08-01']])
    const out = diffDoc201(base({ matched: [row('e1', { neuro_psych: '2027-08-01' })], currentByKey: cur }))
    expect(out.events[0].kind).toBe('renewed')
  })

  it('emits newly_expired for an unchanged date that just crossed today', () => {
    const cur = new Map([['e1:t-nbi', '2026-07-10']])
    const out = diffDoc201(base({ matched: [row('e1', { nbi_clearance: '2026-07-10' })], currentByKey: cur }))
    expect(out.recordWrites).toHaveLength(0) // unchanged → no write
    expect(out.events).toEqual([{ employeeId: 'e1', documentTypeId: 't-nbi', kind: 'newly_expired', oldExpiry: '2026-07-10', newExpiry: '2026-07-10' }])
    expect(out.stats.newlyExpired).toBe(1)
  })

  it('does NOT re-fire newly_expired for a date that was already past at the previous import', () => {
    const cur = new Map([['e1:t-nbi', '2026-06-01']])
    const out = diffDoc201(base({ matched: [row('e1', { nbi_clearance: '2026-06-01' })], currentByKey: cur }))
    expect(out.events).toHaveLength(0)
  })

  it('emits newly_expired when a future date is replaced by a past date', () => {
    const cur = new Map([['e1:t-police', '2026-12-01']]) // future at prev import
    const out = diffDoc201(base({ matched: [row('e1', { police_clearance: '2026-07-05' })], currentByKey: cur }))
    expect(out.recordWrites).toEqual([{ employeeId: 'e1', documentTypeId: 't-police', expiry: '2026-07-05', op: 'update', remindedThresholds: stamp('2026-07-05'), prevExpiry: '2026-12-01' }])
    expect(out.events).toEqual([{ employeeId: 'e1', documentTypeId: 't-police', kind: 'newly_expired', oldExpiry: '2026-12-01', newExpiry: '2026-07-05' }])
  })

  it('leaves an existing record untouched on a blank incoming cell (export hiccup guard)', () => {
    const cur = new Map([['e1:t-drug', '2026-05-01']])
    const out = diffDoc201(base({ matched: [row('e1', { drug_test: null })], currentByKey: cur }))
    expect(out.recordWrites).toHaveLength(0)
    expect(out.events).toHaveLength(0)
    expect(out.stats.wentBlank).toBe(1)
  })

  it('emits no newly_expired events at all when previousImportDate is null (first backfill)', () => {
    const cur = new Map([['e1:t-nbi', '2026-07-10']])
    const out = diffDoc201(base({ matched: [row('e1', { nbi_clearance: '2026-07-10' })], currentByKey: cur, previousImportDate: null }))
    expect(out.events.filter((e) => e.kind === 'newly_expired')).toHaveLength(0)
  })

  it('does not double-write when two file rows resolve to the same employee (deduped first)', () => {
    const matched = dedupeMatchedByEmployee([
      row('e1', { nbi_clearance: '2026-01-01' }),
      row('e1', { nbi_clearance: '2026-09-09' }), // later row wins
    ])
    const out = diffDoc201(base({ matched }))
    expect(out.recordWrites).toEqual([{ employeeId: 'e1', documentTypeId: 't-nbi', expiry: '2026-09-09', op: 'insert', remindedThresholds: stamp('2026-09-09') }])
  })
})

describe('renewal reconciliation', () => {
  it('auto-confirms a pending submission when the file shows same-or-later expiry', () => {
    const cur = new Map([['e1:t-nbi', '2026-03-01']])
    const out = diffDoc201(base({
      matched: [row('e1', { nbi_clearance: '2027-01-15' })],
      currentByKey: cur,
      pendingByKey: new Map([['e1:t-nbi', { submissionId: 'sub-1', proposedExpiry: '2027-01-15' }]]),
    }))
    expect(out.confirmedSubmissionIds).toEqual(['sub-1'])
    // normal write still happens (the file is authoritative for the record)
    expect(out.recordWrites).toHaveLength(1)
  })

  it('records the staging fence (the updated_at text as read) of each confirmed submission, verbatim; none for one read without it', () => {
    const cur = new Map([['e1:t-nbi', '2026-03-01'], ['e2:t-nbi', '2026-03-01']])
    const out = diffDoc201(base({
      matched: [row('e1', { nbi_clearance: '2027-01-15' }), row('e2', { nbi_clearance: '2027-01-15' })],
      currentByKey: cur,
      pendingByKey: new Map([
        ['e1:t-nbi', { submissionId: 'sub-1', proposedExpiry: '2027-01-15', updatedAt: '2026-11-27T10:00:00.12+00:00' }],
        ['e2:t-nbi', { submissionId: 'sub-2', proposedExpiry: '2027-01-15' }],
      ]),
    }))
    expect(out.confirmedSubmissionIds).toEqual(['sub-1', 'sub-2'])
    expect(out.confirmedSubmissionFences).toEqual({ 'sub-1': '2026-11-27T10:00:00.12+00:00' })
  })

  it('does NOT confirm when the file is older than the proposed expiry', () => {
    const cur = new Map([['e1:t-nbi', '2026-03-01']])
    const out = diffDoc201(base({
      matched: [row('e1', { nbi_clearance: '2026-03-01' })],
      currentByKey: cur,
      pendingByKey: new Map([['e1:t-nbi', { submissionId: 'sub-1', proposedExpiry: '2027-01-15' }]]),
    }))
    expect(out.confirmedSubmissionIds).toEqual([])
  })

  it('refuses to walk an approved renewal backwards; counts a conflict', () => {
    const cur = new Map([['e1:t-nbi', '2027-01-15']])
    const out = diffDoc201(base({
      matched: [row('e1', { nbi_clearance: '2026-03-01' })],
      currentByKey: cur,
      approvedExpiryByKey: new Map([['e1:t-nbi', '2027-01-15']]),
    }))
    expect(out.recordWrites).toHaveLength(0)
    expect(out.stats.renewalConflicts).toBe(1)
    expect(out.renewalConflicts).toEqual([
      { employeeId: 'e1', documentTypeId: 't-nbi', existing: '2027-01-15', incoming: '2026-03-01' },
    ])
  })

  it('backwards move WITHOUT an approved renewal keeps today\'s behavior (write, no event)', () => {
    const cur = new Map([['e1:t-nbi', '2027-01-15']])
    const out = diffDoc201(base({
      matched: [row('e1', { nbi_clearance: '2026-03-01' })],
      currentByKey: cur,
    }))
    expect(out.recordWrites).toHaveLength(1)
    expect(out.stats.renewalConflicts).toBe(0)
  })

  it('confirms a pending submission even when the file date is unchanged (locks confirm-before-unchanged-continue ordering)', () => {
    const cur = new Map([['e1:t-nbi', '2027-01-15']])
    const out = diffDoc201(base({
      matched: [row('e1', { nbi_clearance: '2027-01-15' })], // same as existing AND proposedExpiry
      currentByKey: cur,
      pendingByKey: new Map([['e1:t-nbi', { submissionId: 'sub-1', proposedExpiry: '2027-01-15' }]]),
    }))
    expect(out.confirmedSubmissionIds).toEqual(['sub-1'])
    expect(out.recordWrites).toHaveLength(0) // unchanged date → still no write
  })
})

describe('dedupeMatchedByEmployee', () => {
  it('keeps the last occurrence per employee', () => {
    const a = row('e1', { nbi_clearance: '2026-01-01' })
    const b = row('e1', { nbi_clearance: '2026-09-09' })
    const c = row('e2', { drug_test: '2027-01-01' })
    const out = dedupeMatchedByEmployee([a, b, c])
    expect(out).toHaveLength(2)
    expect(out.find((m) => m.employeeId === 'e1')).toBe(b)
    expect(out.find((m) => m.employeeId === 'e2')).toBe(c)
  })
})

// ---------------------------------------------------------------------------
// Security licence (LESC) — writes employees.license_expiry_date, not a record.
// ---------------------------------------------------------------------------
const LESC = 't-lesc'
const lescBase = (over: Partial<Doc201DiffInput>): Doc201DiffInput =>
  base({ lescTypeId: LESC, currentLicenseByEmployee: new Map(), ...over })

describe('diffDoc201 — security licence (LESC)', () => {
  it('writes a first licence and emits new_record', () => {
    const out = diffDoc201(lescBase({
      matched: [row('e1', {}, '2028-09-14')],
      currentLicenseByEmployee: new Map([['e1', null]]),
    }))
    expect(out.licenseWrites).toEqual([{ employeeId: 'e1', expiry: '2028-09-14', prevExpiry: null }])
    expect(out.events).toEqual([
      { employeeId: 'e1', documentTypeId: LESC, kind: 'new_record', oldExpiry: null, newExpiry: '2028-09-14' },
    ])
    // Counted on the licence stat, NOT recordsCreated: the write lands on
    // employees.license_expiry_date, so folding it into the record total made
    // the 2026-07-27 import report 2,220 "created" for 242 actual rows.
    expect(out.stats.licensesCreated).toBe(1)
    expect(out.stats.recordsCreated).toBe(0)
    // It must NOT leak into the employee_document_records write path.
    expect(out.recordWrites).toEqual([])
  })

  it('counts a licence date change as licensesUpdated, not recordsUpdated', () => {
    const out = diffDoc201(lescBase({
      matched: [row('e1', {}, '2030-01-01')],
      currentLicenseByEmployee: new Map([['e1', '2026-01-01']]),
    }))
    expect(out.stats.licensesUpdated).toBe(1)
    expect(out.stats.recordsUpdated).toBe(0)
  })

  it('keeps record and licence totals disjoint when a row carries both', () => {
    // One guard with a new NBI record AND a first licence: the record total
    // must be 1 and the licence total 1 — never 2 in either.
    const out = diffDoc201(lescBase({
      matched: [row('e1', { nbi_clearance: '2027-03-03' }, '2028-09-14')],
      currentLicenseByEmployee: new Map([['e1', null]]),
    }))
    expect(out.stats.recordsCreated).toBe(1)
    expect(out.stats.licensesCreated).toBe(1)
    expect(out.recordWrites).toHaveLength(1)
    expect(out.licenseWrites).toHaveLength(1)
  })

  it('emits renewed when the licence moves forward', () => {
    const out = diffDoc201(lescBase({
      matched: [row('e1', {}, '2030-01-01')],
      currentLicenseByEmployee: new Map([['e1', '2026-01-01']]),
    }))
    expect(out.licenseWrites).toEqual([{ employeeId: 'e1', expiry: '2030-01-01', prevExpiry: '2026-01-01' }])
    expect(out.events[0]).toMatchObject({ kind: 'renewed', oldExpiry: '2026-01-01', newExpiry: '2030-01-01' })
    expect(out.stats.renewed).toBe(1)
  })

  it('never nulls a held licence when the cell is blank', () => {
    const out = diffDoc201(lescBase({
      matched: [row('e1', {}, null)],
      currentLicenseByEmployee: new Map([['e1', '2027-05-05']]),
    }))
    expect(out.licenseWrites).toEqual([])
    expect(out.stats.wentBlank).toBe(1)
  })

  it('is a complete no-op when the file has no licence column at all', () => {
    // Every row parses licenseExpiry: null — an older export must import
    // exactly as it did before this channel existed.
    const out = diffDoc201(lescBase({
      matched: [row('e1', { neuro_psych: '2027-01-01' }, null)],
      currentLicenseByEmployee: new Map([['e1', null]]),
    }))
    expect(out.licenseWrites).toEqual([])
    expect(out.events.filter((e) => e.documentTypeId === LESC)).toEqual([])
  })

  it('stays inert when the caller supplies no LESC wiring', () => {
    const out = diffDoc201(base({ matched: [row('e1', {}, '2030-01-01')] }))
    expect(out.licenseWrites).toEqual([])
  })

  it('auto-confirms a pending licence renewal the file agrees with', () => {
    const out = diffDoc201(lescBase({
      matched: [row('e1', {}, '2030-06-01')],
      currentLicenseByEmployee: new Map([['e1', '2025-01-01']]),
      pendingByKey: new Map([[`e1:${LESC}`, { submissionId: 'sub-1', proposedExpiry: '2030-06-01' }]]),
    }))
    expect(out.confirmedSubmissionIds).toEqual(['sub-1'])
  })

  it('refuses to walk an APPROVED licence renewal backwards', () => {
    const out = diffDoc201(lescBase({
      matched: [row('e1', {}, '2026-01-01')],
      currentLicenseByEmployee: new Map([['e1', '2030-01-01']]),
      approvedExpiryByKey: new Map([[`e1:${LESC}`, '2030-01-01']]),
    }))
    expect(out.licenseWrites).toEqual([])
    expect(out.renewalConflicts).toEqual([
      { employeeId: 'e1', documentTypeId: LESC, existing: '2030-01-01', incoming: '2026-01-01' },
    ])
  })

  it('skips an employee absent from the current-licence map (no safe before-value)', () => {
    const out = diffDoc201(lescBase({
      matched: [row('e1', {}, '2030-01-01')],
      currentLicenseByEmployee: new Map(), // e1 not loaded
    }))
    expect(out.licenseWrites).toEqual([])
    expect(out.stats.recordsCreated).toBe(0)
    expect(out.stats.licensesCreated).toBe(0)
  })

  it('flags newly_expired when a licence lapsed since the previous import', () => {
    // previousImportDate = 2026-07-02, TODAY = 2026-07-16.
    const out = diffDoc201(lescBase({
      matched: [row('e1', {}, '2026-07-10')],
      currentLicenseByEmployee: new Map([['e1', '2026-07-10']]),
    }))
    expect(out.events[0]).toMatchObject({ kind: 'newly_expired', documentTypeId: LESC })
    expect(out.stats.newlyExpired).toBe(1)
  })
})

describe('perType breakdown', () => {
  it('counts creations, updates and already-expired arrivals per doc type', () => {
    const res = diffDoc201({
      matched: [
        row('e1', { medical_cert: '2020-01-01', chest_xray: '2030-01-01' }),
        row('e2', { medical_cert: '2030-06-01' }),
      ],
      currentByKey: new Map([['e2:t-ape', '2029-01-01']]), // e2 already has an APE record
      typeIdByKey: TYPE_IDS,
      reminderDaysByType: REMINDER_DAYS,
      today: '2026-08-05',
      previousImportDate: null,
    })
    const ape = res.stats.perType!.medical_cert
    expect(ape.created).toBe(1)          // e1
    expect(ape.updated).toBe(1)          // e2 2029-01-01 → 2030-06-01
    expect(ape.expiredIncoming).toBe(1)  // e1's 2020-01-01

    const chest = res.stats.perType!.chest_xray
    expect(chest.created).toBe(1)
    expect(chest.updated).toBe(0)
    expect(chest.expiredIncoming).toBe(0)
  })

  it('leaves untouched types at zero', () => {
    const res = diffDoc201({
      matched: [row('e1', { nbi_clearance: '2030-01-01' })],
      currentByKey: new Map(),
      typeIdByKey: TYPE_IDS,
      reminderDaysByType: REMINDER_DAYS,
      today: '2026-08-05',
      previousImportDate: null,
    })
    expect(res.stats.perType!.police_clearance).toEqual({ created: 0, updated: 0, expiredIncoming: 0 })
    expect(res.stats.perType!.nbi_clearance.created).toBe(1)
  })

  it('per-type creations sum to recordsCreated', () => {
    const res = diffDoc201({
      matched: [row('e1', { nbi_clearance: '2030-01-01', medical_cert: '2030-01-01', chest_xray: '2030-01-01' })],
      currentByKey: new Map(),
      typeIdByKey: TYPE_IDS,
      reminderDaysByType: REMINDER_DAYS,
      today: '2026-08-05',
      previousImportDate: null,
    })
    const summed = Object.values(res.stats.perType!).reduce((n, s) => n + s.created, 0)
    expect(summed).toBe(res.stats.recordsCreated)
  })
})

describe('diffDoc201 — absent optional columns do not count as "went blank"', () => {
  const held = new Map<string, string | null>([['e1:t-ape', '2027-01-01'], ['e1:t-neuro', '2027-01-01']])

  it('absent lesc: held licences are not counted as blank and nothing is written', () => {
    const out = diffDoc201(lescBase({
      matched: [row('e1', {}, null), row('e2', {}, null)],
      currentLicenseByEmployee: new Map([['e1', '2027-05-05'], ['e2', '2028-01-01']]),
      absentOptionalColumns: ['lesc'],
    }))
    expect(out.stats.wentBlank).toBe(0)
    expect(out.licenseWrites).toEqual([])
    expect(out.stats.licensesCreated + out.stats.licensesUpdated).toBe(0)
  })

  it('lesc present with a blank cell: still counted', () => {
    const out = diffDoc201(lescBase({
      matched: [row('e1', {}, null)],
      currentLicenseByEmployee: new Map([['e1', '2027-05-05']]),
      absentOptionalColumns: ['medical_cert', 'chest_xray'],
    }))
    expect(out.stats.wentBlank).toBe(1)
    expect(out.licenseWrites).toEqual([])
  })

  it('absent medical_cert: not counted, other keys still counted', () => {
    const out = diffDoc201(base({
      matched: [row('e1', {})],
      currentByKey: held,
      absentOptionalColumns: ['medical_cert'],
    }))
    // e1 holds an APE (absent column, skipped) and a neuro_psych (blank cell, counted).
    expect(out.stats.wentBlank).toBe(1)
    expect(out.recordWrites).toEqual([])
  })

  it('without the input, behaviour is unchanged (every blank counted)', () => {
    const out = diffDoc201(base({ matched: [row('e1', {})], currentByKey: held }))
    expect(out.stats.wentBlank).toBe(2)
  })
})

describe('diffDoc201 — a preview staged before the ninth document', () => {
  // Failure caught: a preview parsed before training_sbr existed has no such key in its stored row; committing it after the deploy read
  // `undefined` as an incoming date, so a guard with no certificate got an empty record and one with a date had it blanked.
  it('a stored row without the training_sbr key writes nothing for it and does not count it as gone blank', () => {
    const legacy = (id: string) => {
      const r = row(id, {})
      delete (r.row.expiries as Partial<typeof r.row.expiries>).training_sbr
      return r
    }
    const held = new Map<string, string | null>([['e1:t-training', '2027-06-01']])
    const out = diffDoc201(base({ matched: [legacy('e1'), legacy('e2')], currentByKey: held }))
    expect(out.recordWrites).toEqual([])
    expect(out.stats.wentBlank).toBe(0)
    expect(out.stats.perType!.training_sbr).toEqual({ created: 0, updated: 0, expiredIncoming: 0 })
  })
})

describe('diffDoc201 — dates moving earlier (warning only)', () => {
  it('lists a record whose incoming expiry is earlier, still writes, and counts it', () => {
    const out = diffDoc201(base({
      matched: [row('e1', { barangay_clearance: '2026-03-01' })],
      currentByKey: new Map([['e1:t-brgy', '2027-01-15']]),
    }))
    expect(out.datesMovedEarlier).toEqual([
      { employeeId: 'e1', documentTypeId: 't-brgy', existing: '2027-01-15', incoming: '2026-03-01' },
    ])
    expect(out.stats.datesMovedEarlier).toBe(1)
    expect(out.recordWrites).toEqual([
      expect.objectContaining({ employeeId: 'e1', documentTypeId: 't-brgy', expiry: '2026-03-01', op: 'update', prevExpiry: '2027-01-15' }),
    ])
  })

  it('does not list later, equal, null-existing or inserted dates', () => {
    const out = diffDoc201(base({
      matched: [row('e1', {
        nbi_clearance: '2028-01-01', // later than 2027-01-15
        neuro_psych: '2027-05-05', // equal
        drug_test: '2027-06-06', // existing record has no expiry
        police_clearance: '2027-07-07', // no record -> insert
      })],
      currentByKey: new Map<string, string | null>([
        ['e1:t-nbi', '2027-01-15'], ['e1:t-neuro', '2027-05-05'], ['e1:t-drug', null],
      ]),
    }))
    expect(out.datesMovedEarlier).toEqual([])
    expect(out.stats.datesMovedEarlier).toBe(0)
  })

  it('leaves an approved-renewal conflict in renewalConflicts only', () => {
    const out = diffDoc201(base({
      matched: [row('e1', { nbi_clearance: '2026-03-01' })],
      currentByKey: new Map([['e1:t-nbi', '2027-01-15']]),
      approvedExpiryByKey: new Map([['e1:t-nbi', '2027-01-15']]),
    }))
    expect(out.renewalConflicts).toHaveLength(1)
    expect(out.datesMovedEarlier).toEqual([])
    expect(out.stats.datesMovedEarlier).toBe(0)
  })

  it('lists a LESC licence moving earlier under lescTypeId, and still writes it', () => {
    const out = diffDoc201(lescBase({
      matched: [row('e1', {}, '2026-01-01')],
      currentLicenseByEmployee: new Map([['e1', '2030-01-01']]),
    }))
    expect(out.datesMovedEarlier).toEqual([
      { employeeId: 'e1', documentTypeId: LESC, existing: '2030-01-01', incoming: '2026-01-01' },
    ])
    expect(out.stats.datesMovedEarlier).toBe(1)
    expect(out.licenseWrites).toEqual([{ employeeId: 'e1', expiry: '2026-01-01', prevExpiry: '2030-01-01' }])
  })

  it('does not list a LESC approved-renewal conflict or a later licence date', () => {
    const conflict = diffDoc201(lescBase({
      matched: [row('e1', {}, '2026-01-01')],
      currentLicenseByEmployee: new Map([['e1', '2030-01-01']]),
      approvedExpiryByKey: new Map([[`e1:${LESC}`, '2030-01-01']]),
    }))
    expect(conflict.datesMovedEarlier).toEqual([])
    const later = diffDoc201(lescBase({
      matched: [row('e1', {}, '2031-01-01')],
      currentLicenseByEmployee: new Map([['e1', '2030-01-01']]),
    }))
    expect(later.datesMovedEarlier).toEqual([])
  })
})

describe('dates corrected from HR’s tracker sheet', () => {
  const KEY = 'e1:t-nbi'
  // The sheet replaced 2026-09-01 with 2027-03-01.
  const run = (incoming: string, over: Partial<Doc201DiffInput> = {}, existing = '2027-03-01') => diffDoc201(base({
    matched: [row('e1', { nbi_clearance: incoming })], currentByKey: new Map([[KEY, existing]]),
    trackerByKey: new Map([[KEY, { expiry: '2027-03-01', replacedExpiry: '2026-09-01' }]]), ...over,
  }))

  // Failure caught: the old system's export puts the replaced date back without anyone seeing it.
  it('holds the old date: no write, no event, no renewal confirmed', () => {
    const pendingByKey = new Map([[KEY, { submissionId: 's1', proposedExpiry: '2026-08-01' }]])
    const out = run('2026-09-01', { pendingByKey })
    expect(out.recordWrites).toEqual([])
    expect(out.events).toEqual([])
    expect(out.confirmedSubmissionIds).toEqual([])
    expect(out.trackerDatesKept).toEqual([{ employeeId: 'e1', documentTypeId: 't-nbi', existing: '2027-03-01', incoming: '2026-09-01', kind: 'old_date' }])
    expect(out.stats).toMatchObject({ trackerDatesKept: 1, recordsUpdated: 0, datesMovedEarlier: 0 })
  })

  // Failure caught: only earlier dates are guarded, so a later wrong date overwrites the correction.
  it.each(['2027-06-01', '2026-12-25'])('holds a date neither had (%s), marked to be checked', (incoming) => {
    const out = run(incoming)
    expect(out.recordWrites).toEqual([])
    expect(out.trackerDatesKept).toEqual([expect.objectContaining({ incoming, kind: 'new_date' })])
  })

  // Failure caught: the tick does nothing, so the person cannot use the file's date.
  it('writes the file date the person accepted', () => {
    const out = run('2026-09-01', { acceptedHeld: [{ key: KEY, existing: '2027-03-01', incoming: '2026-09-01' }] })
    expect(out.recordWrites).toEqual([expect.objectContaining({ expiry: '2026-09-01', prevExpiry: '2027-03-01' })])
    expect(out.trackerDatesKept).toEqual([])
    expect(out.trackerDatesAccepted).toBe(1)
  })

  // Failure caught: a tick made against one date is applied to a record that has since changed.
  it('ignores a tick made against a date the record no longer has', () => {
    const out = run('2026-09-01', { acceptedHeld: [{ key: KEY, existing: '2027-01-15', incoming: '2026-09-01' }] })
    expect(out.recordWrites).toEqual([])
    expect(out.trackerDatesKept).toHaveLength(1)
  })

  // Failure caught: matching changed between preview and Confirm, and a file date the person never saw is written.
  it('ignores a tick made against a file date the row no longer has', () => {
    const out = run('2027-06-01', { acceptedHeld: [{ key: KEY, existing: '2027-03-01', incoming: '2026-09-01' }] })
    expect(out.recordWrites).toEqual([])
    expect(out.trackerDatesKept).toHaveLength(1)
  })

  it('an accepted date still cannot undo an approved renewal', () => {
    const out = run('2026-09-01', { acceptedHeld: [{ key: KEY, existing: '2027-03-01', incoming: '2026-09-01' }], approvedExpiryByKey: new Map([[KEY, '2027-03-01']]) })
    expect(out.recordWrites).toEqual([])
    expect(out.renewalConflicts).toHaveLength(1)
    expect(out.trackerDatesKept).toEqual([])
  })

  // Failure caught: a real renewal the guard already scanned is held, and the submission stays pending.
  it('lets a later date through when the guard’s pending renewal scan agrees, and confirms it', () => {
    const out = run('2028-03-01', { pendingByKey: new Map([[KEY, { submissionId: 's1', proposedExpiry: '2028-03-01' }]]) })
    expect(out.recordWrites).toEqual([expect.objectContaining({ expiry: '2028-03-01' })])
    expect(out.confirmedSubmissionIds).toEqual(['s1'])
    expect(out.trackerDatesKept).toEqual([])
  })

  it('holds a later date the pending scan does not reach', () => {
    const out = run('2028-03-01', { pendingByKey: new Map([[KEY, { submissionId: 's1', proposedExpiry: '2028-04-01' }]]) })
    expect(out.recordWrites).toEqual([])
    expect(out.confirmedSubmissionIds).toEqual([])
  })

  // Failure caught: a scan proposing no later than the kept date lets any later old-system date through and is confirmed.
  it('holds a later date when the pending scan does not go past the kept date', () => {
    const out = run('2028-06-01', {
      trackerByKey: new Map([[KEY, { expiry: '2027-06-01', replacedExpiry: '2026-09-01' }]]),
      pendingByKey: new Map([[KEY, { submissionId: 's1', proposedExpiry: '2027-03-01' }]]),
    }, '2027-06-01')
    expect(out.recordWrites).toEqual([])
    expect(out.confirmedSubmissionIds).toEqual([])
    expect(out.trackerDatesKept).toHaveLength(1)
  })

  // Failure caught: a newer tracker upload is blocked by the dates of the one before it.
  it('never holds a tracker sheet file', () => {
    const out = run('2027-06-01', { source: 'tracker_sheet' })
    expect(out.recordWrites).toEqual([expect.objectContaining({ expiry: '2027-06-01' })])
    expect(out.trackerDatesKept).toEqual([])
  })

  // Failure caught: a record renewed or edited since the sheet stays frozen at the old mark.
  it('no longer protects a record that moved on from the marked date', () => {
    const out = run('2028-05-01', {}, '2028-03-01')
    expect(out.recordWrites).toEqual([expect.objectContaining({ expiry: '2028-05-01' })])
    expect(out.trackerDatesKept).toEqual([])
  })

  // Failure caught: a kept date that has now lapsed never reaches the newly-expired list.
  it('still reports a kept date that just expired', () => {
    const out = diffDoc201(base({
      matched: [row('e1', { nbi_clearance: '2026-03-01' })], currentByKey: new Map([[KEY, '2026-07-10']]),
      trackerByKey: new Map([[KEY, { expiry: '2026-07-10', replacedExpiry: '2026-03-01' }]]),
    }))
    expect(out.recordWrites).toEqual([])
    expect(out.events).toEqual([{ employeeId: 'e1', documentTypeId: 't-nbi', kind: 'newly_expired', oldExpiry: '2026-07-10', newExpiry: '2026-07-10' }])
    expect(out.stats.newlyExpired).toBe(1)
  })
})
