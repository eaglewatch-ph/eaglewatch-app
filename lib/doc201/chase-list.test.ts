import { describe, it, expect } from 'vitest'
import {
  buildChaseListRows, chaseCountsLine, chasePdfCountsLine, chaseGuardRows, chaseListTotals, chaseSelectionRows,
} from './chase-list'
import {
  DOC201_GRID_KEYS, DOC201_LESC_KEY, DOC201_MEDICAL_KEYS, DOC201_SEVERE_OVERDUE_DAYS,
  type Doc201GridKey,
} from './expiry'
import { buildGuardDocRows, type Doc201Guard, type Doc201Record } from './portal-rows'
import { addDaysPHT } from '@/lib/datetime/pht'

const TODAY = '2026-08-27'
const overdueBy = (n: number) => addDaysPHT(TODAY, -n)
const dueIn = (n: number) => addDaysPHT(TODAY, n)
/** Comfortably beyond the 30-day expiring window — the generic "ok" filler date. */
const FAR = dueIn(300)

function guard(id: string, fullName = `Guard ${id}`): Doc201Guard {
  return { id, fullName, guardCode: id, position: null, employeeType: 'guard', detachmentId: 'd1', detachmentName: 'Site' }
}

/** Every grid key filed and comfortably in-date, except the ones in `skip`
 *  (left with no record at all, i.e. missing) — callers add their own
 *  expired/expiring/pending overrides for the keys they skip. */
function fillOk(id: string, skip: Doc201GridKey[] = []): Doc201Record[] {
  return DOC201_GRID_KEYS.filter((k) => !skip.includes(k)).map((k) => ({ employeeId: id, docKey: k, expiryDate: FAR }))
}

describe('buildChaseListRows — one row per guard', () => {
  it('gives ONE row per guard no matter how many routes their documents span', () => {
    // This is the entire point of the rewrite (see the file-header comment on
    // chase-list.ts): an expired NBI (walk-in route), an expired Drug Test
    // (clinic route) and a never-filed LESC (licence route) used to print as
    // three separate rows on three separate sheets. Here they must collapse
    // into exactly one row carrying all three needs.
    const records: Doc201Record[] = [
      ...fillOk('g1', ['nbi_clearance', 'drug_test', 'lesc']),
      { employeeId: 'g1', docKey: 'nbi_clearance', expiryDate: overdueBy(50) },
      { employeeId: 'g1', docKey: 'drug_test', expiryDate: overdueBy(10) },
      // lesc: no record at all — never filed.
    ]
    const { rows } = buildGuardDocRows([guard('g1')], records, TODAY)
    const list = buildChaseListRows(rows)

    expect(list).toHaveLength(1)
    expect(list[0].needs).toHaveLength(3)
    // Worst-first: missing (lesc) leads, then expired most-overdue-first.
    expect(list[0].needs.map((n) => n.key)).toEqual(['lesc', 'nbi_clearance', 'drug_test'])
  })

  it('gives no row at all to a guard with only in-date documents', () => {
    const records = fillOk('g1') // every grid key, all comfortably in-date
    const { rows } = buildGuardDocRows([guard('g1')], records, TODAY)
    expect(buildChaseListRows(rows)).toEqual([])
  })
})

describe('needs ordering — worst-first', () => {
  it('orders missing before expired before expiring, most-overdue and soonest-due first', () => {
    const records: Doc201Record[] = [
      ...fillOk('g1', ['neuro_psych', 'drug_test', 'nbi_clearance', 'medical_cert', 'chest_xray']),
      { employeeId: 'g1', docKey: 'drug_test', expiryDate: overdueBy(500) },
      { employeeId: 'g1', docKey: 'nbi_clearance', expiryDate: overdueBy(10) },
      { employeeId: 'g1', docKey: 'medical_cert', expiryDate: dueIn(5) },
      { employeeId: 'g1', docKey: 'chest_xray', expiryDate: dueIn(20) },
      // neuro_psych: no record — missing.
    ]
    const { rows } = buildGuardDocRows([guard('g1')], records, TODAY)
    const [row] = buildChaseListRows(rows)
    expect(row.needs.map((n) => n.key)).toEqual([
      'neuro_psych', // missing
      'drug_test', // expired, -500d (worse)
      'nbi_clearance', // expired, -10d
      'medical_cert', // expiring, due in 5d (sooner)
      'chest_xray', // expiring, due in 20d
    ])
  })

  it('breaks ties within a kind on canonical DOC201_GRID_KEYS order, not input order', () => {
    const records: Doc201Record[] = [
      ...fillOk('g1', ['barangay_clearance', 'chest_xray', 'neuro_psych', 'nbi_clearance']),
      // Insert nbi_clearance BEFORE neuro_psych to prove the sort ignores
      // input order — canonical order puts neuro_psych (index 0) first.
      { employeeId: 'g1', docKey: 'nbi_clearance', expiryDate: overdueBy(50) },
      { employeeId: 'g1', docKey: 'neuro_psych', expiryDate: overdueBy(50) },
      // barangay_clearance and chest_xray both missing, canonical order
      // (barangay_clearance index 3, chest_xray index 6) decides the tie.
    ]
    const { rows } = buildGuardDocRows([guard('g1')], records, TODAY)
    const [row] = buildChaseListRows(rows)
    expect(row.needs.map((n) => n.key)).toEqual([
      'barangay_clearance', 'chest_xray', // missing tie, canonical order
      'neuro_psych', 'nbi_clearance', // expired tie (both -50d), canonical order
    ])
  })
})

describe('tone — severity, not state', () => {
  it('colours red only at ≥DOC201_SEVERE_OVERDUE_DAYS overdue; missing is always red; expiring is always amber', () => {
    const records: Doc201Record[] = [
      ...fillOk('g1', ['nbi_clearance', 'drug_test', 'police_clearance', 'medical_cert']),
      { employeeId: 'g1', docKey: 'nbi_clearance', expiryDate: overdueBy(DOC201_SEVERE_OVERDUE_DAYS) }, // boundary
      { employeeId: 'g1', docKey: 'drug_test', expiryDate: overdueBy(DOC201_SEVERE_OVERDUE_DAYS - 1) },
      { employeeId: 'g1', docKey: 'medical_cert', expiryDate: dueIn(10) },
      // police_clearance: missing
    ]
    const { rows } = buildGuardDocRows([guard('g1')], records, TODAY)
    const [row] = buildChaseListRows(rows)
    const byKey = new Map(row.needs.map((n) => [n.key, n]))

    expect(byKey.get('nbi_clearance')?.days).toBe(-DOC201_SEVERE_OVERDUE_DAYS)
    expect(byKey.get('nbi_clearance')?.tone).toBe('red') // exactly the severe threshold
    expect(byKey.get('drug_test')?.days).toBe(-(DOC201_SEVERE_OVERDUE_DAYS - 1))
    expect(byKey.get('drug_test')?.tone).toBe('amber') // one day short of severe
    expect(byKey.get('police_clearance')?.tone).toBe('red') // missing is always red
    expect(byKey.get('medical_cert')?.tone).toBe('amber') // expiring is always amber
  })
})

describe('need text formatting', () => {
  it('formats NEVER FILED / Nd over / due in Nd / due today', () => {
    const records: Doc201Record[] = [
      ...fillOk('g1', ['nbi_clearance', 'drug_test', 'medical_cert', 'chest_xray']),
      { employeeId: 'g1', docKey: 'drug_test', expiryDate: overdueBy(142) },
      { employeeId: 'g1', docKey: 'medical_cert', expiryDate: dueIn(12) },
      { employeeId: 'g1', docKey: 'chest_xray', expiryDate: dueIn(0) },
      // nbi_clearance: missing
    ]
    const { rows } = buildGuardDocRows([guard('g1')], records, TODAY)
    const [row] = buildChaseListRows(rows)
    const byKey = new Map(row.needs.map((n) => [n.key, n.text]))

    expect(byKey.get('nbi_clearance')).toBe('NEVER FILED')
    expect(byKey.get('drug_test')).toBe('142d over')
    expect(byKey.get('medical_cert')).toBe('due in 12d')
    expect(byKey.get('chest_xray')).toBe('due today')
  })
})

describe('pending renewals', () => {
  it('a pending cell (record carries pendingRenewalId) never becomes a need, and a guard whose only problem is pending gets no row', () => {
    const records: Doc201Record[] = [
      ...fillOk('g1', ['nbi_clearance']),
      { employeeId: 'g1', docKey: 'nbi_clearance', expiryDate: overdueBy(5), pendingRenewalId: 'sub-1' },
    ]
    const { rows } = buildGuardDocRows([guard('g1')], records, TODAY)
    expect(buildChaseListRows(rows)).toEqual([])
  })

  it('a pending cell alongside a real need: excluded from needs, listed in pending, excluded from okCount', () => {
    const records: Doc201Record[] = [
      ...fillOk('g2', ['nbi_clearance', 'drug_test']),
      { employeeId: 'g2', docKey: 'nbi_clearance', expiryDate: overdueBy(5), pendingRenewalId: 'sub-1' },
      { employeeId: 'g2', docKey: 'drug_test', expiryDate: overdueBy(8) },
    ]
    const { rows } = buildGuardDocRows([guard('g2')], records, TODAY)
    const [row] = buildChaseListRows(rows)
    expect(row.needs.map((n) => n.key)).toEqual(['drug_test'])
    expect(row.pending.map((p) => p.key)).toEqual(['nbi_clearance'])
    expect(row.okCount).toBe(7) // 9 keys − 1 pending − 1 expired
  })

  it('a key that arrives only via pendingKeys (loader dropped the record) is treated the same: never a need, no row when it is the only issue', () => {
    const pendingSet = new Set(['g3:medical_cert'])
    const records = fillOk('g3', ['medical_cert']) // no record for medical_cert at all
    const { rows } = buildGuardDocRows([guard('g3')], records, TODAY, pendingSet)
    // portal-rows.ts confirms this shape directly:
    expect(rows[0].pendingKeys).toEqual(['medical_cert'])
    expect(rows[0].missingKeys).toEqual([])
    expect(buildChaseListRows(rows)).toEqual([])
  })

  it('a pendingKeys-only entry surfaces in `pending` alongside a real need, uncounted', () => {
    const pendingSet = new Set(['g4:medical_cert'])
    const records: Doc201Record[] = [
      ...fillOk('g4', ['medical_cert', 'nbi_clearance']),
      { employeeId: 'g4', docKey: 'nbi_clearance', expiryDate: overdueBy(3) },
    ]
    const { rows } = buildGuardDocRows([guard('g4')], records, TODAY, pendingSet)
    const [row] = buildChaseListRows(rows)
    expect(row.needs.map((n) => n.key)).toEqual(['nbi_clearance'])
    expect(row.pending.map((p) => p.key)).toEqual(['medical_cert'])
    expect(row.okCount).toBe(7)
  })
})

describe('okCount', () => {
  it('counts in-date documents only, and is narrowed by docKeysFilter', () => {
    const records: Doc201Record[] = [
      ...fillOk('g1', ['nbi_clearance', 'medical_cert', 'chest_xray']),
      { employeeId: 'g1', docKey: 'nbi_clearance', expiryDate: overdueBy(10) },
      { employeeId: 'g1', docKey: 'chest_xray', expiryDate: dueIn(5) },
      // medical_cert: missing
    ]
    const { rows } = buildGuardDocRows([guard('g1')], records, TODAY)

    const unfiltered = buildChaseListRows(rows)
    expect(unfiltered[0].okCount).toBe(6) // neuro_psych, drug_test, barangay_clearance, police_clearance, training_sbr, lesc

    const filtered = buildChaseListRows(rows, ['neuro_psych', 'drug_test', 'nbi_clearance'])
    expect(filtered[0].okCount).toBe(2) // neuro_psych, drug_test only
    expect(filtered[0].needs.map((n) => n.key)).toEqual(['nbi_clearance'])
    expect(filtered[0].missingCount).toBe(0) // medical_cert is outside the filter
  })
})

describe('docKeysFilter — medical-only preset', () => {
  it('restricts needs, missingCount and okCount to the filtered keys, and drops a guard whose only problems are outside it', () => {
    const medicalOnly = [...DOC201_MEDICAL_KEYS]
    const records: Doc201Record[] = [
      ...fillOk('g1', ['nbi_clearance', 'chest_xray', 'neuro_psych']),
      { employeeId: 'g1', docKey: 'chest_xray', expiryDate: overdueBy(5) }, // in filter
      { employeeId: 'g1', docKey: 'neuro_psych', expiryDate: overdueBy(20) }, // outside filter
      // nbi_clearance: missing, outside filter

      ...fillOk('g2', ['nbi_clearance']), // g2's only problem (missing NBI) is outside the filter
    ]
    const { rows } = buildGuardDocRows([guard('g1'), guard('g2')], records, TODAY)
    const list = buildChaseListRows(rows, medicalOnly)

    expect(list).toHaveLength(1) // g2 dropped out entirely
    expect(list[0].guard.id).toBe('g1')
    expect(list[0].needs.map((n) => n.key)).toEqual(['chest_xray'])
    expect(list[0].missingCount).toBe(0) // medical_cert IS on file and ok
    expect(list[0].okCount).toBe(1) // medical_cert only
  })
})

describe('a zero-record guard', () => {
  it('produces one row whose needs are all eight DOC201_GRID_KEYS, missing, in canonical order', () => {
    const { rows } = buildGuardDocRows([guard('g1')], [], TODAY)
    const list = buildChaseListRows(rows)
    expect(list).toHaveLength(1)
    expect(list[0].needs.every((n) => n.kind === 'missing')).toBe(true)
    expect(list[0].needs.map((n) => n.key)).toEqual([...DOC201_GRID_KEYS])
  })
})

describe('LESC participates like any other grid key', () => {
  it('can appear as a need via the cells path (not only via missingKeys)', () => {
    // A records-only view of the world is a known trap on this surface — LESC
    // is built from employees.license_expiry_date, not employee_document_records,
    // but once it reaches GuardDocRow.cells it must behave identically.
    const records: Doc201Record[] = [
      ...fillOk('g1', [DOC201_LESC_KEY]),
      { employeeId: 'g1', docKey: DOC201_LESC_KEY, expiryDate: overdueBy(5) },
    ]
    const { rows } = buildGuardDocRows([guard('g1')], records, TODAY)
    const [row] = buildChaseListRows(rows)
    const lescNeed = row.needs.find((n) => n.key === DOC201_LESC_KEY)
    expect(lescNeed).toBeDefined()
    expect(lescNeed?.kind).toBe('expired')
    expect(lescNeed?.label).toBe('LESC')
  })
})

describe('chaseListTotals', () => {
  it('sums expired/missing/expiring across rows and de-duplicates guards spanning multiple routes', () => {
    const records: Doc201Record[] = [
      // Guard p: 1 expired (walk-in), 1 missing (clinic), 1 expiring (clinic).
      ...fillOk('p', ['nbi_clearance', 'medical_cert', 'chest_xray']),
      { employeeId: 'p', docKey: 'nbi_clearance', expiryDate: overdueBy(5) },
      { employeeId: 'p', docKey: 'chest_xray', expiryDate: dueIn(3) },
      // medical_cert: missing

      // Guard q: 2 expired (clinic), 1 expiring (walk-in) — a different route mix.
      ...fillOk('q', ['neuro_psych', 'drug_test', 'barangay_clearance']),
      { employeeId: 'q', docKey: 'neuro_psych', expiryDate: overdueBy(9) },
      { employeeId: 'q', docKey: 'drug_test', expiryDate: overdueBy(2) },
      { employeeId: 'q', docKey: 'barangay_clearance', expiryDate: dueIn(1) },
    ]
    const { rows } = buildGuardDocRows([guard('p'), guard('q')], records, TODAY)
    const list = buildChaseListRows(rows)
    const totals = chaseListTotals(list)

    // Each guard has documents spanning more than one chase route; the
    // route-split predecessor would have counted them on every route they
    // touched (up to 6 rows for these two guards). One row per guard means
    // `guards` is simply how many people are on the sheet.
    expect(totals.guards).toBe(2)
    expect(totals.expiredDocs).toBe(list.reduce((sum, r) => sum + r.expiredCount, 0))
    expect(totals.expiredDocs).toBe(3)
    expect(totals.missingDocs).toBe(list.reduce((sum, r) => sum + r.missingCount, 0))
    expect(totals.missingDocs).toBe(1)
    expect(totals.expiringDocs).toBe(list.reduce((sum, r) => sum + r.expiringCount, 0))
    expect(totals.expiringDocs).toBe(2)
    // Guard counts: a guard holding two expired documents is ONE guard (3 expired documents here sit on fewer guards).
    expect(totals.expiredGuards).toBe(list.filter((r) => r.expiredCount > 0).length)
    expect(totals.expiredGuards).toBeLessThan(totals.expiredDocs)
    expect(totals.missingGuards).toBe(list.filter((r) => r.missingCount > 0).length)
    expect(totals.expiringGuards).toBe(list.filter((r) => r.expiringCount > 0).length)
  })
})

describe('chaseCountsLine', () => {
  it('formats the headline and singularises "guard"', () => {
    expect(chaseCountsLine({ expiredDocs: 3, missingDocs: 1, expiringDocs: 2, guards: 2, expiredGuards: 3, missingGuards: 1, expiringGuards: 2 })).toBe(
      '3 expired · 1 never filed · 2 expiring ≤30d · 2 guards',
    )
    expect(chaseCountsLine({ expiredDocs: 0, missingDocs: 0, expiringDocs: 0, guards: 1, expiredGuards: 0, missingGuards: 0, expiringGuards: 0 })).toBe(
      '0 expired · 0 never filed · 0 expiring ≤30d · 1 guard',
    )
  })

  // Owner 2026-11-12 reversed the 2026-11-11 decision: the compliance count lines carry no originals figure (the Hard copies pack has it).
  it('carries no originals figure', () => {
    const c = { expiredDocs: 3, missingDocs: 1, expiringDocs: 2, guards: 2, expiredGuards: 3, missingGuards: 1, expiringGuards: 2 }
    expect(chaseCountsLine(c)).toBe('3 expired · 1 never filed · 2 expiring ≤30d · 2 guards')
    expect(chaseCountsLine(c)).not.toMatch(/original/i)
  })
})

describe('chaseGuardRows', () => {
  it('returns the listed guards, in list order, in GuardDocRow shape — excluding a guard not on the list', () => {
    const records: Doc201Record[] = [
      ...fillOk('a', ['nbi_clearance']), // missing → 1 hard failure, worstOverdue 0
      ...fillOk('b', ['drug_test']),
      { employeeId: 'b', docKey: 'drug_test', expiryDate: overdueBy(5) }, // expired → 1 hard failure, worstOverdue -5
      ...fillOk('c'), // fully in-date, earns no row
    ]
    const { rows } = buildGuardDocRows([guard('a'), guard('b'), guard('c')], records, TODAY)
    const list = buildChaseListRows(rows)

    // b's worstOverdue (-5) beats a's (0), so b leads; c has no needs at all.
    expect(list.map((r) => r.guard.id)).toEqual(['b', 'a'])

    const result = chaseGuardRows(rows, list)
    expect(result.map((r) => r.guard.id)).toEqual(['b', 'a'])
    expect(result[0]).toEqual(rows.find((r) => r.guard.id === 'b'))
    expect(result[1]).toEqual(rows.find((r) => r.guard.id === 'a'))
  })

  it('skips a list entry with no matching row instead of throwing', () => {
    const records = fillOk('a', ['nbi_clearance'])
    const { rows } = buildGuardDocRows([guard('a')], records, TODAY)
    const list = buildChaseListRows(rows)
    const ghostList = [...list, { ...list[0], guard: { ...list[0].guard, id: 'ghost-not-in-rows' } }]

    expect(() => chaseGuardRows(rows, ghostList)).not.toThrow()
    expect(chaseGuardRows(rows, ghostList).map((r) => r.guard.id)).toEqual(['a'])
  })
})

describe('row ordering — worst-first across guards', () => {
  it('sorts by (expired+missing) descending, then worst-overdue, then soonest-due, then name — with a fixture where each level actually decides', () => {
    const records: Doc201Record[] = [
      // Alpha: 3 missing, nothing else wrong → highest hard-failure count.
      ...fillOk('a', ['chest_xray', 'medical_cert', 'police_clearance']),

      // Bravo & Charlie: 2 hard failures each (tie) — worstOverdue decides.
      ...fillOk('b', ['police_clearance', 'nbi_clearance']),
      { employeeId: 'b', docKey: 'nbi_clearance', expiryDate: overdueBy(300) },
      ...fillOk('c', ['police_clearance', 'nbi_clearance']),
      { employeeId: 'c', docKey: 'nbi_clearance', expiryDate: overdueBy(50) },

      // Delta: 1 hard failure (an expired doc) — worse worstOverdue than the
      // rest of the 1-hard-failure tier, so it leads that tier.
      ...fillOk('d', ['nbi_clearance']),
      { employeeId: 'd', docKey: 'nbi_clearance', expiryDate: overdueBy(100) },

      // Echo, Yankee, Zulu: 1 hard failure each, all a MISSING doc (so
      // worstOverdue ties at 0) — soonestDue, then name, decide the rest.
      ...fillOk('e', ['police_clearance', 'medical_cert']),
      { employeeId: 'e', docKey: 'medical_cert', expiryDate: dueIn(5) },
      ...fillOk('yankee', ['police_clearance', 'medical_cert']),
      { employeeId: 'yankee', docKey: 'medical_cert', expiryDate: dueIn(20) },
      ...fillOk('zulu', ['police_clearance', 'medical_cert']),
      { employeeId: 'zulu', docKey: 'medical_cert', expiryDate: dueIn(20) }, // ties Yankee — name breaks it
    ]
    // Guards handed in scrambled order, and Zulu's records inserted before
    // Yankee's — the output order must come entirely from the sort, not from
    // input order.
    const guards = [
      guard('zulu', 'Zulu'), guard('yankee', 'Yankee'), guard('e', 'Echo'), guard('d', 'Delta'),
      guard('c', 'Charlie'), guard('b', 'Bravo'), guard('a', 'Alpha'),
    ]
    const { rows } = buildGuardDocRows(guards, records, TODAY)
    const list = buildChaseListRows(rows)

    expect(list.map((r) => r.guard.fullName)).toEqual([
      'Alpha', // 3 hard failures
      'Bravo', 'Charlie', // 2 hard failures, worstOverdue -300 then -50
      'Delta', // 1 hard failure, worstOverdue -100
      'Echo', // 1 hard failure, worstOverdue 0, soonestDue 5
      'Yankee', 'Zulu', // 1 hard failure, worstOverdue 0, soonestDue 20 (tie) — name breaks it
    ])
  })
})

describe('document exclusion (the ?types= include-list)', () => {
  // g1: Drug Test + NBI expired. g2: only Drug Test expired. g3: Drug Test never filed, everything else current.
  const build = () => {
    const records: Doc201Record[] = [
      ...fillOk('g1', ['drug_test', 'nbi_clearance']),
      { employeeId: 'g1', docKey: 'drug_test', expiryDate: overdueBy(10) },
      { employeeId: 'g1', docKey: 'nbi_clearance', expiryDate: overdueBy(40) },
      ...fillOk('g2', ['drug_test']),
      { employeeId: 'g2', docKey: 'drug_test', expiryDate: overdueBy(5) },
      ...fillOk('g3', ['drug_test']),
    ]
    return buildGuardDocRows([guard('g1'), guard('g2'), guard('g3')], records, TODAY).rows
  }
  const NO_DRUG = DOC201_GRID_KEYS.filter((k) => k !== 'drug_test')

  it('drops a guard whose only gap was the excluded document and never lists the document on anyone', () => {
    const rows = build()
    expect(buildChaseListRows(rows).map((r) => r.guard.id).sort()).toEqual(['g1', 'g2', 'g3'])
    const list = buildChaseListRows(rows, NO_DRUG)
    expect(list.map((r) => r.guard.id)).toEqual(['g1'])
    expect(list.flatMap((r) => r.needs.map((n) => n.key))).toEqual(['nbi_clearance'])
    expect(chaseListTotals(list)).toEqual({ expiredDocs: 1, expiringDocs: 0, missingDocs: 0, guards: 1, expiredGuards: 1, missingGuards: 0, expiringGuards: 0 })
  })

  it('chaseSelectionRows recomputes each kept row over the selected documents only', () => {
    const rows = build()
    const kept = chaseSelectionRows(rows, buildChaseListRows(rows, NO_DRUG))
    expect(kept).toHaveLength(1)
    expect(kept[0].expiredCount).toBe(1)          // was 2 with Drug Test
    expect(kept[0].worstOverdue).toBe(-40)
    expect(kept[0].missingKeys).toEqual([])
    const g3 = chaseSelectionRows(rows, buildChaseListRows(rows, ['drug_test']))
    expect(g3.find((r) => r.guard.id === 'g3')!.missingKeys).toEqual(['drug_test'])   // g3 never filed it: kept only while it is selected
  })

  it('with every document selected it equals chaseGuardRows', () => {
    const rows = build()
    const list = buildChaseListRows(rows)
    expect(chaseSelectionRows(rows, list)).toEqual(chaseGuardRows(rows, list))
  })
})

describe('the compliance list lists documents only — a guard who owes only a paper original is not on it', () => {
  // g1: expired NBI (a date need). g2: everything in date, one document pending. g3 and g0: everything in date.
  // g2 / g3 / g0 may owe a paper original, but the pack never lists them for that (owner 2026-11-12).
  const rows = () => {
    const guards = [guard('g1', 'Zeta, Zed'), guard('g2', 'Beta, Bea'), guard('g3', 'Gamma, Gus'), guard('g0', 'Alpha, Al')]
    const records: Doc201Record[] = [
      ...fillOk('g1', ['nbi_clearance']), { employeeId: 'g1', docKey: 'nbi_clearance', expiryDate: overdueBy(10) },
      ...fillOk('g2', ['drug_test']), { employeeId: 'g2', docKey: 'drug_test', expiryDate: overdueBy(10), pendingRenewalId: 'sub' },
      ...fillOk('g3'), ...fillOk('g0'),
    ]
    return buildGuardDocRows(guards, records, TODAY).rows
  }

  it('only the guard with an expired document is listed; in-date and pending-only guards earn no row', () => {
    const list = buildChaseListRows(rows())
    expect(list.map((r) => r.guard.id)).toEqual(['g1'])
    expect(list.every((r) => r.needs.length > 0)).toBe(true)
  })

  it('the same holds under a document selection', () => {
    expect(buildChaseListRows(rows(), ['nbi_clearance', 'drug_test']).map((r) => r.guard.id)).toEqual(['g1'])
  })
})

describe('chasePdfCountsLine — the PDF-only counts line', () => {
  it('says "not filed" and "due" on paper, with no originals figure; the screen line keeps "never filed"', () => {
    const c = { expiredDocs: 6, expiringDocs: 2, missingDocs: 4, guards: 5, expiredGuards: 3, missingGuards: 2, expiringGuards: 2 }
    // Guards lead, documents in brackets: 3 guards hold the 6 expired documents (a guard with two is not two guards).
    expect(chasePdfCountsLine(c)).toBe('3 guards w/ expired (6 docs) · 2 not filed (4 docs) · 2 due ≤30d (2 docs) · 5 guards')
    expect(chasePdfCountsLine({ ...c, guards: 1 })).toMatch(/ · 1 guard$/)
    expect(chasePdfCountsLine({ ...c, expiredGuards: 1 })).toMatch(/^1 guard w\/ expired \(6 docs\)/)
    expect(chasePdfCountsLine(c)).not.toMatch(/original/i)
    expect(chaseCountsLine(c)).toContain('4 never filed')
    expect(chaseCountsLine(c)).not.toContain('not filed')
  })
})
