// lib/doc201/portal-rows.test.ts
import { describe, it, expect } from 'vitest'
import { buildGuardDocRows, buildPendingRows, buildRenewedRows, buildSingleGuardRow, gridKeysForRows, lescRecords } from './portal-rows'
import type { Doc201Guard, Doc201Record, Doc201RenewedEvent } from './portal-rows'
import { DOC201_DOC_KEYS, DOC201_GRID_KEYS, DOC201_LESC_KEY } from './expiry'
import { pendingKey } from '@/lib/doc201/renewal'

const TODAY = '2026-07-23'

const g = (id: string, name: string): Doc201Guard => ({
  id, fullName: name, guardCode: `C-${id}`, position: 'SG', employeeType: 'guard',
  detachmentId: 'det1', detachmentName: 'Alpha',
})

describe('buildGuardDocRows', () => {
  const guards = [g('g1', 'Cruz, Ana'), g('g2', 'Diaz, Ben'), g('g3', 'Enri, Cy')]
  const records: Doc201Record[] = [
    // g1: one badly expired, one expiring
    { employeeId: 'g1', docKey: 'nbi_clearance', expiryDate: '2026-01-01' },   // -203d
    { employeeId: 'g1', docKey: 'drug_test', expiryDate: '2026-08-01' },       // +9d
    // g2: mildly expired only
    { employeeId: 'g2', docKey: 'police_clearance', expiryDate: '2026-07-20' },// -3d
    // g3: expiring only, sooner than g1's
    { employeeId: 'g3', docKey: 'neuro_psych', expiryDate: '2026-07-25' },     // +2d
  ]

  it('expired list: only guards with ≥1 expired doc, worst-overdue first', () => {
    const { expired } = buildGuardDocRows(guards, records, TODAY)
    expect(expired.map((r) => r.guard.id)).toEqual(['g1', 'g2'])  // -203 before -3
    expect(expired[0].expiredCount).toBe(1)
    expect(expired[0].worstOverdue).toBe(-203)
  })

  it('expiring list: only guards with ≥1 expiring doc, soonest-due first', () => {
    const { expiring } = buildGuardDocRows(guards, records, TODAY)
    expect(expiring.map((r) => r.guard.id)).toEqual(['g3', 'g1'])  // +2 before +9
    expect(expiring[0].soonestDue).toBe(2)
  })

  it('a guard in both lists carries ALL cells in both (expired cell present in expiring row for grey context)', () => {
    const { expiring } = buildGuardDocRows(guards, records, TODAY)
    const g1row = expiring.find((r) => r.guard.id === 'g1')!
    expect(g1row.cells.nbi_clearance?.state).toBe('expired')
    expect(g1row.cells.drug_test?.state).toBe('expiring')
    expect(g1row.cells.neuro_psych).toBeUndefined()  // no record → missing cell
  })

  it('daysUntil is signed: negative overdue, positive until-due', () => {
    const { expired } = buildGuardDocRows(guards, records, TODAY)
    const g2row = expired.find((r) => r.guard.id === 'g2')!
    expect(g2row.cells.police_clearance?.daysUntil).toBe(-3)
  })

  it('name tiebreak when severity equal', () => {
    const tie = [
      { employeeId: 'g1', docKey: 'nbi_clearance', expiryDate: '2026-07-20' },
      { employeeId: 'g2', docKey: 'nbi_clearance', expiryDate: '2026-07-20' },
    ] as Doc201Record[]
    const { expired } = buildGuardDocRows(guards, tie, TODAY)
    expect(expired.map((r) => r.guard.fullName)).toEqual(['Cruz, Ana', 'Diaz, Ben'])
  })
})

describe('buildRenewedRows', () => {
  const guards = [g('g1', 'Cruz, Ana')]
  const events: Doc201RenewedEvent[] = [
    { employeeId: 'g1', docKey: 'drug_test', oldExpiry: '2026-06-01', newExpiry: '2026-12-01', createdAt: '2026-07-20T02:00:00.000Z', source: 'import' },
    { employeeId: 'g1', docKey: 'nbi_clearance', oldExpiry: null, newExpiry: '2027-01-01', createdAt: '2026-07-21T02:00:00.000Z', source: 'import' },
    { employeeId: 'gX', docKey: 'nbi_clearance', oldExpiry: null, newExpiry: '2027-01-01', createdAt: '2026-07-21T02:00:00.000Z', source: 'import' },
  ]

  it('joins to in-scope guards, drops out-of-scope, newest first, PHT date', () => {
    const rows = buildRenewedRows(guards, events)
    expect(rows).toHaveLength(2)               // gX dropped
    expect(rows[0].docKey).toBe('nbi_clearance')  // 07-21 before 07-20
    expect(rows[0].renewedOn).toBe('2026-07-21')  // PHT calendar date of createdAt
    expect(rows[1].oldExpiry).toBe('2026-06-01')
  })
})

describe('lescRecords', () => {
  it('maps only employees with a license date', () => {
    const recs = lescRecords([
      { id: 'a', licenseExpiryDate: '2026-01-01' },
      { id: 'b', licenseExpiryDate: null },
    ])
    expect(recs).toEqual([{ employeeId: 'a', docKey: 'lesc', expiryDate: '2026-01-01' }])
  })
})

describe('gridKeysForRows', () => {
  // The LESC column used to auto-hide unless the rendered scope had a licence
  // date. That is deliberately gone: a scope where NOBODY has one is exactly
  // the gap worth chasing, and hiding the column hid the only way to file a
  // first licence. See the function's comment.
  it('always includes the LESC column', () => {
    expect(gridKeysForRows()).toEqual(DOC201_GRID_KEYS)
  })

  it('includes LESC even when no guard in scope has a licence on file', () => {
    const guard = { id: 'a', fullName: 'A', guardCode: null, position: null, employeeType: 'guard', detachmentId: 'd1', detachmentName: null }
    const { expired } = buildGuardDocRows([guard], [{ employeeId: 'a', docKey: 'drug_test', expiryDate: '2020-01-01' }], '2026-07-24')
    expect(expired[0].cells[DOC201_LESC_KEY]).toBeUndefined() // nothing on file…
    expect(gridKeysForRows()).toContain(DOC201_LESC_KEY)       // …column still renders
  })
})

describe('buildGuardDocRows — the missing bucket (PR 3 item 8)', () => {
  const guard = g('z1', 'Zero, Record')

  it('keeps a guard with NO records at all, as an all-missing row', () => {
    // The defect this bucket exists to close: `if (!recs?.length) continue`
    // dropped these guards from every chase surface, so "holds nothing" and
    // "fully compliant" rendered identically.
    const { rows, missing, expired, expiring } = buildGuardDocRows([guard], [], TODAY)
    expect(rows).toHaveLength(1)
    expect(missing).toHaveLength(1)
    expect(expired).toHaveLength(0)
    expect(expiring).toHaveLength(0)
    expect(missing[0].missingKeys).toEqual([...DOC201_GRID_KEYS])
    expect(missing[0].missingCount).toBe(DOC201_GRID_KEYS.length)
  })

  it('excludes a doc that IS on file, whatever its state', () => {
    const records: Doc201Record[] = [
      { employeeId: 'z1', docKey: 'nbi_clearance', expiryDate: '2020-01-01' }, // long expired
      { employeeId: 'z1', docKey: 'drug_test', expiryDate: '2030-01-01' },     // fine
    ]
    const { missing } = buildGuardDocRows([guard], records, TODAY)
    expect(missing[0].missingKeys).not.toContain('nbi_clearance')
    expect(missing[0].missingKeys).not.toContain('drug_test')
    expect(missing[0].missingCount).toBe(DOC201_GRID_KEYS.length - 2)
  })

  it('counts a LESC-less guard as missing the licence', () => {
    const { missing } = buildGuardDocRows([guard], [], TODAY)
    expect(missing[0].missingKeys).toContain(DOC201_LESC_KEY)
    // …and stops once a licence date is synthesised into a record.
    const withLesc = buildGuardDocRows(
      [guard], lescRecords([{ id: 'z1', licenseExpiryDate: '2027-01-01' }]), TODAY,
    )
    expect(withLesc.missing[0].missingKeys).not.toContain(DOC201_LESC_KEY)
  })

  it('treats a doc awaiting renewal review as on file, not missing', () => {
    const records: Doc201Record[] = [
      { employeeId: 'z1', docKey: 'nbi_clearance', expiryDate: '2020-01-01', pendingRenewalId: 'sub-1' },
    ]
    const { missing, expired } = buildGuardDocRows([guard], records, TODAY)
    expect(missing[0].missingKeys).not.toContain('nbi_clearance')
    expect(missing[0].pendingKeys).toEqual(['nbi_clearance'])
    expect(expired).toHaveLength(0)
  })

  it('honours a pending key handed over WITHOUT its record (the chase loaders drop those rows)', () => {
    const pending = new Set([pendingKey('z1', 'police_clearance')])
    const { missing } = buildGuardDocRows([guard], [], TODAY, pending)
    expect(missing[0].missingKeys).not.toContain('police_clearance')
    expect(missing[0].pendingKeys).toEqual(['police_clearance'])
  })

  it('narrows to requiredKeys so ?types= never reports an unprinted document', () => {
    const { missing } = buildGuardDocRows([guard], [], TODAY, undefined, {
      requiredKeys: ['medical_cert', 'chest_xray'],
    })
    expect(missing[0].missingKeys).toEqual(['medical_cert', 'chest_xray'])
    expect(missing[0].missingCount).toBe(2)
  })

  it('sorts most-missing first', () => {
    const guards = [g('a', 'A'), g('b', 'B')]
    const records: Doc201Record[] = DOC201_DOC_KEYS.map((k) => ({
      employeeId: 'a', docKey: k, expiryDate: '2030-01-01',
    }))
    const { missing } = buildGuardDocRows(guards, records, TODAY)
    expect(missing.map((r) => r.guard.id)).toEqual(['b', 'a'])
  })
})

describe('buildSingleGuardRow', () => {
  const guard = g('g1', 'Cruz, Ana')

  it('returns a row with expiredCount 0 when all docs are ok (unlike buildGuardDocRows, which omits the guard entirely)', () => {
    const records: Doc201Record[] = [
      { employeeId: 'g1', docKey: 'nbi_clearance', expiryDate: '2027-01-01' },
      { employeeId: 'g1', docKey: 'drug_test', expiryDate: '2027-06-01' },
    ]
    const row = buildSingleGuardRow(guard, records, TODAY)
    expect(row).not.toBeNull()
    expect(row!.expiredCount).toBe(0)
    expect(row!.expiringCount).toBe(0)
    expect(row!.cells.nbi_clearance?.state).toBe('ok')
  })

  it('returns null when the guard has zero records', () => {
    const row = buildSingleGuardRow(guard, [], TODAY)
    expect(row).toBeNull()
  })

  it('still counts expired/expiring cells identically to buildGuardDocRows for the same guard', () => {
    const records: Doc201Record[] = [
      { employeeId: 'g1', docKey: 'nbi_clearance', expiryDate: '2026-01-01' },
      { employeeId: 'g1', docKey: 'drug_test', expiryDate: '2026-08-01' },
    ]
    const row = buildSingleGuardRow(guard, records, TODAY)
    const { expired } = buildGuardDocRows([guard], records, TODAY)
    expect(row).toEqual(expired[0])
  })
})

describe('pending-aware buckets', () => {
  const guard = { id: 'e1', fullName: 'CRUZ, JUAN', guardCode: '100', position: 'SG', employeeType: 'guard', detachmentId: 'd1', detachmentName: 'Det 1' }
  const today = '2026-07-26'

  it('a pending doc leaves the expired count but keeps its cell (flagged)', () => {
    const records = [
      { employeeId: 'e1', docKey: 'nbi_clearance' as const, expiryDate: '2026-01-01' },
      { employeeId: 'e1', docKey: 'drug_test' as const, expiryDate: '2026-02-01' },
    ]
    const pending = new Set([pendingKey('e1', 'nbi_clearance')])
    const { expired } = buildGuardDocRows([guard], records, today, pending)
    expect(expired).toHaveLength(1)          // drug_test still chases
    expect(expired[0].expiredCount).toBe(1)  // nbi excluded from the count
    expect(expired[0].cells.nbi_clearance?.pending).toBe(true)
  })

  it('a guard whose ONLY expired doc is pending leaves the Expired bucket entirely', () => {
    const records = [{ employeeId: 'e1', docKey: 'nbi_clearance' as const, expiryDate: '2026-01-01' }]
    const pending = new Set([pendingKey('e1', 'nbi_clearance')])
    const { expired, expiring } = buildGuardDocRows([guard], records, today, pending)
    expect(expired).toHaveLength(0)
    expect(expiring).toHaveLength(0)
  })

  it('pending also excludes from the expiring bucket', () => {
    const records = [{ employeeId: 'e1', docKey: 'drug_test' as const, expiryDate: '2026-08-05' }]
    const pending = new Set([pendingKey('e1', 'drug_test')])
    const { expiring } = buildGuardDocRows([guard], records, today, pending)
    expect(expiring).toHaveLength(0)
  })
})

describe('buildPendingRows', () => {
  it('joins submissions to in-scope guards, oldest first, drops out-of-scope', () => {
    const guard = { id: 'e1', fullName: 'CRUZ, JUAN', guardCode: '100', position: 'SG', employeeType: 'guard', detachmentId: 'd1', detachmentName: 'Det 1' }
    const subs = [
      { id: 's2', employeeId: 'e1', docKey: 'drug_test' as const, status: 'pending' as const, oldExpiry: null, proposedExpiry: '2027-02-01', documentNumber: null, fileName: 'b.pdf', submittedAt: '2026-07-25T02:00:00Z', rejectedReason: null },
      { id: 's1', employeeId: 'e1', docKey: 'nbi_clearance' as const, status: 'pending' as const, oldExpiry: '2026-01-01', proposedExpiry: '2027-01-15', documentNumber: 'N-1', fileName: 'a.jpg', submittedAt: '2026-07-20T02:00:00Z', rejectedReason: null },
      { id: 's3', employeeId: 'e-out-of-scope', docKey: 'nbi_clearance' as const, status: 'pending' as const, oldExpiry: null, proposedExpiry: '2027-01-15', documentNumber: null, fileName: null, submittedAt: '2026-07-21T02:00:00Z', rejectedReason: null },
    ]
    const rows = buildPendingRows([guard], subs)
    expect(rows.map((r) => r.submission.id)).toEqual(['s1', 's2'])
    expect(rows[0].guard.fullName).toBe('CRUZ, JUAN')
  })
})
