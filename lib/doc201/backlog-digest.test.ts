import { describe, it, expect } from 'vitest'
import {
  BACKLOG_GUARD_CAP,
  backlogTrendLine,
  buildSupervisorBacklogDigests,
  overdueLabel,
  type BacklogRow,
} from '@/lib/doc201/backlog-digest'
import { parseDigestBody, digestNoun, countDigestDocs } from '@/lib/notifications/parse-digest'

const TODAY = '2026-08-19'

function row(over: Partial<BacklogRow> & { expiryDate: string }): BacklogRow {
  return {
    employeeId: over.employeeId ?? 'e1',
    guardName: over.guardName ?? 'Dela Cruz, Juan M.',
    detachmentId: 'detachmentId' in over ? over.detachmentId! : 'det-1',
    docKey: over.docKey ?? 'nbi_clearance',
    expiryDate: over.expiryDate,
  }
}

describe('overdueLabel', () => {
  it('keeps raw days up to 90', () => {
    expect(overdueLabel('2026-08-18', TODAY)).toBe('1 day overdue')
    expect(overdueLabel('2026-05-21', TODAY)).toBe('90 days overdue')
  })
  it('humanises past 90 days', () => {
    expect(overdueLabel('2026-05-20', TODAY)).toBe('2m overdue')
    expect(overdueLabel('2024-02-19', TODAY)).toBe('2y 6m overdue')
  })
})

describe('buildSupervisorBacklogDigests', () => {
  it('drops rows with no detachment (nobody to route them to)', () => {
    const out = buildSupervisorBacklogDigests([row({ expiryDate: '2025-01-01', detachmentId: null })], TODAY)
    expect(out.size).toBe(0)
  })

  it('one line per guard, documents summarised, worst lapse as the timing', () => {
    const out = buildSupervisorBacklogDigests([
      row({ employeeId: 'a', expiryDate: '2024-02-19', docKey: 'nbi_clearance' }),
      row({ employeeId: 'a', expiryDate: '2026-07-01', docKey: 'drug_test' }),
    ], TODAY)
    expect(out.get('det-1')!.body.split('\n')).toEqual([
      '— Over a year overdue (1 guard) —',
      'Dela Cruz, Juan M. — Drug Test, NBI (2 documents) — worst 2y 6m overdue',
    ])
  })

  it('names documents in canonical grid order, not arrival order', () => {
    const out = buildSupervisorBacklogDigests([
      row({ expiryDate: '2026-08-01', docKey: 'police_clearance' }),
      row({ expiryDate: '2026-08-02', docKey: 'neuro_psych' }),
    ], TODAY)
    expect(out.get('det-1')!.body).toContain('Neuro-Psych, Police')
  })

  it('summarises past four document types instead of listing all seven', () => {
    const keys = ['neuro_psych', 'drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance', 'medical_cert'] as const
    const out = buildSupervisorBacklogDigests(
      keys.map((k, i) => row({ docKey: k, expiryDate: `2026-08-0${i + 1}` })), TODAY)
    expect(out.get('det-1')!.body).toContain('Neuro-Psych, Drug Test, NBI, Barangay +2 more (6 documents)')
  })

  it('counts guards and documents separately and names the oldest lapse', () => {
    const out = buildSupervisorBacklogDigests([
      row({ employeeId: 'a', expiryDate: '2024-02-19' }),
      row({ employeeId: 'a', expiryDate: '2026-07-01', docKey: 'drug_test' }),
      row({ employeeId: 'b', guardName: 'Reyes, Ana', expiryDate: '2026-08-01' }),
    ], TODAY)
    const d = out.get('det-1')!
    expect(d.guards).toBe(2)
    expect(d.docs).toBe(3)
    expect(d.oldestDays).toBe(912)
    expect(d.title).toBe('2 guards with expired 201 documents (3 documents, oldest 2y 6m overdue)')
  })

  it('splits the two bands on the 365-day severe line, worst first', () => {
    const out = buildSupervisorBacklogDigests([
      row({ employeeId: 'a', expiryDate: '2026-08-01', docKey: 'drug_test' }),
      row({ employeeId: 'b', guardName: 'Reyes, Ana', expiryDate: '2023-01-01' }),
    ], TODAY)
    expect(out.get('det-1')!.body.split('\n')).toEqual([
      '— Over a year overdue (1 guard) —',
      'Reyes, Ana — NBI — worst 3y 7m overdue',
      '— Under a year (1 guard) —',
      'Dela Cruz, Juan M. — Drug Test — worst 18 days overdue',
    ])
  })

  it('omits a band that is empty rather than printing a bare header', () => {
    const out = buildSupervisorBacklogDigests([row({ expiryDate: '2026-08-01' })], TODAY)
    expect(out.get('det-1')!.body).not.toContain('Over a year')
  })

  it('one digest per detachment', () => {
    const out = buildSupervisorBacklogDigests([
      row({ employeeId: 'a', expiryDate: '2026-08-01', detachmentId: 'det-1' }),
      row({ employeeId: 'b', expiryDate: '2026-08-01', detachmentId: 'det-2' }),
    ], TODAY)
    expect([...out.keys()].sort()).toEqual(['det-1', 'det-2'])
  })

  it('caps the listed guards but counts every one of them', () => {
    const rows = Array.from({ length: BACKLOG_GUARD_CAP + 5 }, (_, i) =>
      row({ employeeId: `g${i}`, guardName: `Guard ${String(i).padStart(2, '0')}`, expiryDate: `2020-01-${String(i + 1).padStart(2, '0')}` }))
    const d = buildSupervisorBacklogDigests(rows, TODAY).get('det-1')!
    expect(d.guards).toBe(BACKLOG_GUARD_CAP + 5)
    expect(d.body).toContain('…and 5 more guards')
    expect(d.body.split('\n').filter((l) => l.startsWith('Guard '))).toHaveLength(BACKLOG_GUARD_CAP)
    // The band header still reports the whole band, hidden guards included.
    expect(d.body).toContain(`— Over a year overdue (${BACKLOG_GUARD_CAP + 5} guards) —`)
  })

  it('the cap keeps the worst guards, not whichever band prints last', () => {
    const rows = Array.from({ length: BACKLOG_GUARD_CAP + 1 }, (_, i) =>
      row({ employeeId: `g${i}`, guardName: `Guard ${i}`, expiryDate: i === 0 ? '2019-01-01' : '2026-08-01' }))
    const d = buildSupervisorBacklogDigests(rows, TODAY).get('det-1')!
    expect(d.body).toContain('Guard 0 —') // the oldest lapse always survives
  })

  it('bodies round-trip through the in-app digest parser as expired guard rows', () => {
    const out = buildSupervisorBacklogDigests([
      row({ employeeId: 'a', expiryDate: '2023-01-01' }),
      row({ employeeId: 'b', guardName: 'Reyes, Ana', expiryDate: '2026-08-01' }),
    ], TODAY)
    const items = parseDigestBody(out.get('det-1')!.body)
    expect(items.filter((i) => i.kind === 'header')).toHaveLength(2)
    const docs = items.filter((i) => i.kind === 'doc')
    expect(docs).toHaveLength(2)
    // Every row in this digest is expired — the card must render it red.
    expect(docs.every((i) => i.kind === 'doc' && i.expired)).toBe(true)
    expect(digestNoun('doc201.expired_backlog_digest')).toBe('guards')
  })
})

describe('backlogTrendLine', () => {
  it('reads up / down / unchanged, thousands-separated', () => {
    expect(backlogTrendLine({ prev: 523, current: 627 }))
      .toBe('Trend: 627 expired — up 104 in the last 30 days')
    expect(backlogTrendLine({ prev: 700, current: 627 }))
      .toBe('Trend: 627 expired — down 73 in the last 30 days')
    expect(backlogTrendLine({ prev: 627, current: 627 }))
      .toBe('Trend: 627 expired — unchanged in the last 30 days')
    expect(backlogTrendLine({ prev: 1000, current: 2500 }))
      .toBe('Trend: 2,500 expired — up 1,500 in the last 30 days')
  })

  it('returns null with no trend data, so the digest still sends', () => {
    expect(backlogTrendLine(undefined)).toBeNull()
    expect(backlogTrendLine(null)).toBeNull()
  })
})

describe('buildSupervisorBacklogDigests — trend line', () => {
  const rows = [row({ employeeId: 'a', expiryDate: '2024-02-19' })]

  it('leads the body, and survives the parser as its OWN kind (not a guard row)', () => {
    const out = buildSupervisorBacklogDigests(rows, TODAY, new Map([
      ['det-1', { prev: 40, current: 52 }],
    ]))
    const body = out.get('det-1')!.body
    expect(body.split('\n')[0]).toBe('Trend: 52 expired — up 12 in the last 30 days')

    // The whole point of the new kind: this line contains " — ", so without a
    // dedicated match it would parse as a guard named after the sentence.
    const items = parseDigestBody(body)
    expect(items[0]).toEqual({
      kind: 'trend',
      text: '52 expired — up 12 in the last 30 days',
      direction: 'up',
    })
    expect(items.filter((i) => i.kind === 'doc')).toHaveLength(1)
  })

  it('omits the line entirely when the detachment has no trend data', () => {
    const out = buildSupervisorBacklogDigests(rows, TODAY, new Map())
    expect(out.get('det-1')!.body.startsWith('Trend:')).toBe(false)
    // Absent trend map behaves the same as an empty one.
    const none = buildSupervisorBacklogDigests(rows, TODAY)
    expect(none.get('det-1')!.body).toBe(out.get('det-1')!.body)
  })

  it('a falling backlog parses as direction=down', () => {
    const out = buildSupervisorBacklogDigests(rows, TODAY, new Map([
      ['det-1', { prev: 90, current: 52 }],
    ]))
    const items = parseDigestBody(out.get('det-1')!.body)
    expect(items[0]).toMatchObject({ kind: 'trend', direction: 'down' })
  })
})

// Licence rows (docKey 'lesc') count in the headline but are NOT chased per guard: the licence notices own that. The body only says how many
// are expired and where to see them (Fable F6: two folds).
describe('buildSupervisorBacklogDigests — licence count line', () => {
  // X: NBI 21 days overdue + a licence expired ~2 years ago. Y: a licence only.
  const X_NBI = row({ employeeId: 'x', guardName: 'Xavier, X.', expiryDate: '2026-07-29' })
  const X_LESC = row({ employeeId: 'x', guardName: 'Xavier, X.', docKey: 'lesc', expiryDate: '2024-06-01' })
  const Y_LESC = row({ employeeId: 'y', guardName: 'Yap, Y.', docKey: 'lesc', expiryDate: '2025-01-01' })
  const COUNT_LINE = (n: number) => `Licences: ${n} expired — see the Licences list`

  it("headline counts all rows; the body has X's NBI line, no per-guard licence line and the count line", () => {
    const d = buildSupervisorBacklogDigests([X_NBI, X_LESC, Y_LESC], TODAY).get('det-1')!
    expect(d.guards).toBe(2)
    expect(d.docs).toBe(3)
    expect(d.oldestDays).toBe(Math.round((Date.parse(TODAY) - Date.parse('2024-06-01')) / 86_400_000))
    expect(d.title).toBe('2 guards with expired 201 documents (3 documents, oldest 2y 2m overdue)')
    expect(d.body.split('\n')).toEqual([
      '— Under a year (1 guard) —',
      'Xavier, X. — NBI — worst 21 days overdue',
      COUNT_LINE(2),
    ])
  })

  it("X sits in the NBI's band with the NBI's worst label, not the licence's; Y takes no band slot", () => {
    const body = buildSupervisorBacklogDigests([X_NBI, X_LESC, Y_LESC], TODAY).get('det-1')!.body
    expect(body).not.toContain('Over a year')
    expect(body).not.toContain('Yap')
    expect(body).not.toContain('LESC')
    expect(body).toContain('Xavier, X. — NBI — worst 21 days overdue')
  })

  it('band header counts and the "…and N more guards" tail ignore licence-only guards', () => {
    const nbi = Array.from({ length: BACKLOG_GUARD_CAP + 3 }, (_, i) =>
      row({ employeeId: `g${i}`, guardName: `Guard ${String(i).padStart(2, '0')}`, expiryDate: '2026-07-' + String((i % 28) + 1).padStart(2, '0') }))
    const licenceOnly = Array.from({ length: 10 }, (_, i) => row({ employeeId: `l${i}`, guardName: `Licence ${i}`, docKey: 'lesc', expiryDate: '2024-01-01' }))
    const d = buildSupervisorBacklogDigests([...nbi, ...licenceOnly], TODAY).get('det-1')!
    expect(d.guards).toBe(BACKLOG_GUARD_CAP + 3 + 10) // headline: every guard
    const lines = d.body.split('\n')
    expect(lines).toContain(`— Under a year (${BACKLOG_GUARD_CAP + 3} guards) —`) // band: NBI guards only
    expect(lines.filter((l) => l.startsWith('Guard '))).toHaveLength(BACKLOG_GUARD_CAP)
    expect(lines).toContain('…and 3 more guards')
    expect(lines.some((l) => l.startsWith('Licence '))).toBe(false)
  })

  it('the count line sits after the bands and BEFORE the "…and N more guards" tail', () => {
    const nbi = Array.from({ length: BACKLOG_GUARD_CAP + 2 }, (_, i) =>
      row({ employeeId: `g${i}`, guardName: `Guard ${i}`, expiryDate: '2026-07-01' }))
    const lines = buildSupervisorBacklogDigests([...nbi, Y_LESC], TODAY).get('det-1')!.body.split('\n')
    expect(lines.slice(-2)).toEqual([COUNT_LINE(1), '…and 2 more guards'])
    expect(lines.findIndex((l) => l.startsWith('Licences:'))).toBeGreaterThan(lines.findIndex((l) => l.startsWith('— Under')))
  })

  it('the trend line stays first, ahead of the bands and the count line', () => {
    const lines = buildSupervisorBacklogDigests([X_NBI, Y_LESC], TODAY, new Map([['det-1', { prev: 1, current: 2 }]])).get('det-1')!.body.split('\n')
    expect(lines[0]).toMatch(/^Trend: /)
    expect(lines.at(-1)).toBe(COUNT_LINE(1))
  })

  it('a licence-only detachment still gets a digest: headline plus the count line, no band headers', () => {
    const d = buildSupervisorBacklogDigests([Y_LESC, X_LESC], TODAY).get('det-1')!
    expect(d.guards).toBe(2)
    expect(d.docs).toBe(2)
    expect(d.title).toBe('2 guards with expired 201 documents (2 documents, oldest 2y 2m overdue)')
    expect(d.body).toBe(COUNT_LINE(2))
  })

  it('one licence reads "1 expired"', () => {
    expect(buildSupervisorBacklogDigests([Y_LESC], TODAY).get('det-1')!.body).toBe(COUNT_LINE(1))
  })

  it('a detachment with no licence rows gets no count line', () => {
    expect(buildSupervisorBacklogDigests([X_NBI], TODAY).get('det-1')!.body).not.toContain('Licences:')
  })

  it('the count line parses as its own item and is not a document row', () => {
    const items = parseDigestBody(buildSupervisorBacklogDigests([X_NBI, X_LESC, Y_LESC], TODAY).get('det-1')!.body)
    expect(items.filter((i) => i.kind === 'licences')).toEqual([{ kind: 'licences', count: 2, text: COUNT_LINE(2) }])
    expect(items.filter((i) => i.kind === 'doc')).toHaveLength(1)
    expect(countDigestDocs(items)).toBe(1)
  })
})
