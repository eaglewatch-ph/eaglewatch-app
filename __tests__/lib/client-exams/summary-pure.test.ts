import { describe, it, expect } from 'vitest'
import {
  GAP_THRESHOLD_PTS,
  appTakenThisQuarter,
  cellGapPts,
  computeStats,
  deriveGuardStatus,
  deriveStoreLabel,
  EXAM_ROW_FILTERS,
  findBlankScores,
  findNextBlankScore,
  isExamRowFilter,
  groupBySupervisor,
  hasFailure,
  isFullyEncoded,
  isPassingScore,
  matchesFilter,
  matchesSearch,
  resolveExamHomeStore,
  resolveSlotHome,
  rowGapPts,
  scorePct,
  validateScoreInput,
} from '@/lib/client-exams/summary-pure'
import type { AppExamCell, ClientExamDef, ExamGuardRow } from '@/lib/client-exams/types'

const def = (over: Partial<ClientExamDef> = {}): ClientExamDef => ({
  examKey: 'sl1',
  label: 'Security Level 1 (SL1)',
  shortLabel: 'SL1',
  kind: 'score',
  maxScore: 60,
  passScore: 55,
  position: 1,
  trainingExamId: 'exam-sl1',
  appQuestionCount: 12,
  appPassPct: 80,
  ...over,
})

const DEFS: ClientExamDef[] = [
  def(),
  def({ examKey: 'sl2', shortLabel: 'SL2', maxScore: 50, passScore: 45, position: 2, trainingExamId: 'exam-sl2' }),
  def({ examKey: 'rgm_feedback', shortLabel: 'RGM', kind: 'text', maxScore: null, passScore: null, position: 3, trainingExamId: null }),
]

const taken = (pct: number, passed = pct >= 80): AppExamCell => ({
  state: 'taken',
  scorePct: pct,
  passed,
  correct: Math.round((pct / 100) * 12),
  total: 12,
  submittedAt: '2026-08-01T02:00:00.000Z',
  attempts: 1,
})

function row(over: Partial<ExamGuardRow> = {}): ExamGuardRow {
  return {
    employeeId: 'e1',
    guardCode: 'G-001',
    fullName: 'Rabapu, Secefo Boy',
    detachmentId: 'd1',
    detachmentName: 'Eastwood',
    borrowedIn: false,
    storeLabel: 'Eastwood',
    storeRefs: [{ id: 'd1', name: 'Eastwood' }],
    coveredStoreNames: ['Eastwood'],
    status: 'regular',
    statusSource: 'duty',
    employmentStatus: 'on_duty',
    supervisorId: 's1',
    supervisorName: 'Nomifo, Raguno L.',
    hasAppAccount: true,
    gadc: {
      sl1: { score: 57, note: null, encodedByName: 'SA', encodedAt: '2026-08-02T01:00:00.000Z' },
      sl2: { score: 46, note: null, encodedByName: 'SA', encodedAt: '2026-08-02T01:00:00.000Z' },
      rgm_feedback: { score: null, note: 'Dependable.', encodedByName: 'SA', encodedAt: '2026-08-02T01:00:00.000Z' },
    },
    app: { sl1: taken(92), sl2: taken(92), rgm_feedback: { state: 'no_app_exam' } },
    editable: true,
    ...over,
  }
}

const blank = { score: null, note: null, encodedByName: null, encodedAt: null }

describe('scorePct / isPassingScore', () => {
  it('converts a raw client-sheet score to a percentage', () => {
    expect(scorePct(57, 60)).toBe(95)
    expect(scorePct(null, 60)).toBeNull()
    expect(scorePct(30, 0)).toBeNull()
  })

  it('compares against the raw pass mark, not the percentage', () => {
    expect(isPassingScore(55, 55)).toBe(true)
    expect(isPassingScore(54, 55)).toBe(false)
    expect(isPassingScore(null, 55)).toBeNull()
  })
})

describe('cellGapPts', () => {
  it('is the absolute percentage-point distance between the two banks', () => {
    // 46/50 = 92% on the sheet, 100% in the app → 8 points apart.
    expect(cellGapPts(46, DEFS[1], taken(100))).toBe(8)
    expect(cellGapPts(41, DEFS[1], taken(100))).toBe(18)
  })

  it('is null when either side is missing or the column is free text', () => {
    expect(cellGapPts(null, DEFS[0], taken(90))).toBeNull()
    expect(cellGapPts(57, DEFS[0], { state: 'not_taken' })).toBeNull()
    expect(cellGapPts(57, DEFS[2], taken(90))).toBeNull()
  })

  it('reports the WORST column for a row', () => {
    const r = row({
      gadc: { ...row().gadc, sl2: { ...blank, score: 41 } },
      app: { sl1: taken(92), sl2: taken(100), rgm_feedback: { state: 'no_app_exam' } },
    })
    expect(rowGapPts(r, DEFS)).toBe(18)
  })
})

describe('deriveGuardStatus', () => {
  it('trusts an explicit Reliever position first', () => {
    expect(deriveGuardStatus('Reliever', [])).toEqual({ status: 'reliever', source: 'position' })
    expect(deriveGuardStatus('fixed reliever', [])).toEqual({ status: 'reliever', source: 'position' })
  })

  it('falls back to duty history when position is blank (the McDonald’s case)', () => {
    const three = [
      { detachmentId: 'a', detachmentName: 'A', days: 10 },
      { detachmentId: 'b', detachmentName: 'B', days: 10 },
      { detachmentId: 'c', detachmentName: 'C', days: 10 },
    ]
    expect(deriveGuardStatus(null, three)).toEqual({ status: 'reliever', source: 'duty' })
  })

  it('keeps a regular who was moved once at their home store', () => {
    const mostlyOneStore = [
      { detachmentId: 'a', detachmentName: 'A', days: 85 },
      { detachmentId: 'b', detachmentName: 'B', days: 3 },
    ]
    expect(deriveGuardStatus(null, mostlyOneStore)).toEqual({ status: 'regular', source: 'duty' })
  })

  it('calls an evenly-split two-store guard a reliever', () => {
    const split = [
      { detachmentId: 'a', detachmentName: 'A', days: 20 },
      { detachmentId: 'b', detachmentName: 'B', days: 20 },
    ]
    expect(deriveGuardStatus(null, split)).toEqual({ status: 'reliever', source: 'duty' })
  })

  it('defaults to Regular when there is no duty at all', () => {
    expect(deriveGuardStatus(null, [])).toEqual({ status: 'regular', source: 'default' })
  })
})

describe('deriveStoreLabel', () => {
  const duty = [
    { detachmentId: 'a', detachmentName: 'Blueridge', days: 12 },
    { detachmentId: 'b', detachmentName: 'Eastwood', days: 30 },
  ]

  const eastwood = { id: 'b', name: 'Eastwood' }
  const katipunan = { id: 'k', name: 'Katipunan' }

  it('lists every covered store for a reliever, busiest first', () => {
    expect(deriveStoreLabel('reliever', eastwood, duty)).toEqual({
      storeLabel: 'Eastwood / Blueridge',
      coveredStoreNames: ['Eastwood', 'Blueridge'],
      storeRefs: [
        { id: 'b', name: 'Eastwood' },
        { id: 'a', name: 'Blueridge' },
      ],
    })
  })

  it('shows the assigned posting for a regular', () => {
    expect(deriveStoreLabel('regular', katipunan, duty).storeLabel).toBe('Katipunan')
    expect(deriveStoreLabel('regular', katipunan, duty).storeRefs).toEqual([
      { id: 'k', name: 'Katipunan' },
    ])
  })

  it('falls back to duty, then to a placeholder, when unassigned', () => {
    expect(deriveStoreLabel('regular', null, duty).storeLabel).toBe('Eastwood')
    expect(deriveStoreLabel('regular', null, duty).storeRefs).toEqual([
      { id: 'b', name: 'Eastwood' },
    ])
    expect(deriveStoreLabel('regular', null, []).storeLabel).toBe('— unassigned —')
    // Nothing to link to — the cell renders the placeholder as plain text.
    expect(deriveStoreLabel('regular', null, []).storeRefs).toEqual([
      { id: null, name: '— unassigned —' },
    ])
  })

  /**
   * A borrowed-in guard is a guard assigned somewhere else who worked this
   * client's stores. Their Store cell now links every name it shows, so a name
   * from OUTSIDE this client would hand an admin a link out of the client they
   * are looking at — and, worse, imply the guard is posted there.
   *
   * The scoping itself is upstream, in `loader.ts`: `dutyPairs` is filtered by
   * `detachmentNames.has(...)`, and that map is built only from THIS client's
   * ACTIVE detachments, so out-of-client duty never reaches this function. What
   * this pins is the other half of the contract — that `deriveStoreLabel` never
   * reaches past the refs it was handed to invent one of its own (e.g. by
   * "helpfully" falling back to the guard's own home detachment, which for a
   * visitor is by definition out of client).
   */
  it("never puts a store in storeRefs that wasn't in its inputs", () => {
    const inScope = new Set(['a', 'b', 'k', null])
    for (const result of [
      deriveStoreLabel('reliever', null, duty), // a visitor: no in-client posting
      deriveStoreLabel('reliever', eastwood, duty),
      deriveStoreLabel('regular', null, duty),
      deriveStoreLabel('regular', katipunan, duty),
      deriveStoreLabel('reliever', null, []), // worked nothing in scope
    ]) {
      for (const ref of result.storeRefs) expect(inScope.has(ref.id)).toBe(true)
    }
  })

  // The cell renders `storeRefs`, not `storeLabel`. If the two ever disagreed,
  // an admin and an SA would read different text off the same row.
  it('keeps storeRefs and storeLabel in lockstep', () => {
    for (const result of [
      deriveStoreLabel('reliever', eastwood, duty),
      deriveStoreLabel('regular', katipunan, duty),
      deriveStoreLabel('regular', null, duty),
      deriveStoreLabel('regular', null, []),
    ]) {
      expect(result.storeRefs.map((r) => r.name).join(' / ')).toBe(result.storeLabel)
    }
  })
})

describe('row predicates', () => {
  it('counts a guard as encoded only when every score column is filled', () => {
    expect(isFullyEncoded(row(), DEFS)).toBe(true)
    expect(isFullyEncoded(row({ gadc: { ...row().gadc, sl2: blank } }), DEFS)).toBe(false)
  })

  it('ignores the free-text column when judging encoding completeness', () => {
    expect(isFullyEncoded(row({ gadc: { ...row().gadc, rgm_feedback: blank } }), DEFS)).toBe(true)
  })

  it('detects a failure on either bank', () => {
    expect(hasFailure(row(), DEFS)).toBe(false)
    expect(hasFailure(row({ gadc: { ...row().gadc, sl1: { ...blank, score: 40 } } }), DEFS)).toBe(true)
    expect(
      hasFailure(row({ app: { ...row().app, sl1: taken(67, false) } }), DEFS),
    ).toBe(true)
  })

  it('knows whether anything was taken in-app this quarter', () => {
    expect(appTakenThisQuarter(row(), DEFS)).toBe(true)
    expect(
      appTakenThisQuarter(
        row({ app: { sl1: { state: 'not_taken' }, sl2: { state: 'no_account' }, rgm_feedback: { state: 'no_app_exam' } } }),
        DEFS,
      ),
    ).toBe(false)
  })
})

describe('matchesFilter', () => {
  const complete = row()
  const missing = row({ gadc: { ...row().gadc, sl2: blank } })
  const gapped = row({ gadc: { ...row().gadc, sl2: { ...blank, score: 41 } }, app: { ...row().app, sl2: taken(100) } })
  const noAccount = row({ hasAppAccount: false, app: { sl1: { state: 'no_account' }, sl2: { state: 'no_account' }, rgm_feedback: { state: 'no_app_exam' } } })

  it('passes everything through on "all"', () => {
    expect(matchesFilter(missing, DEFS, 'all')).toBe(true)
  })

  it('selects rows the SA still has to encode', () => {
    expect(matchesFilter(missing, DEFS, 'missing_gadc')).toBe(true)
    expect(matchesFilter(complete, DEFS, 'missing_gadc')).toBe(false)
  })

  it('selects only gaps at or beyond the threshold', () => {
    expect(rowGapPts(gapped, DEFS)).toBeGreaterThanOrEqual(GAP_THRESHOLD_PTS)
    expect(matchesFilter(gapped, DEFS, 'gap')).toBe(true)
    expect(matchesFilter(complete, DEFS, 'gap')).toBe(false)
  })

  it('selects guards with no app account', () => {
    expect(matchesFilter(noAccount, DEFS, 'no_account')).toBe(true)
    expect(matchesFilter(complete, DEFS, 'no_account')).toBe(false)
    expect(matchesFilter(noAccount, DEFS, 'not_taken_app')).toBe(true)
  })
})

describe('matchesSearch', () => {
  it('matches name, guard code, store and supervisor, case-insensitively', () => {
    const r = row()
    expect(matchesSearch(r, '')).toBe(true)
    expect(matchesSearch(r, 'secefo')).toBe(true)
    expect(matchesSearch(r, 'g-001')).toBe(true)
    expect(matchesSearch(r, 'eastwood')).toBe(true)
    expect(matchesSearch(r, 'nomifo')).toBe(true)
    expect(matchesSearch(r, 'katipunan')).toBe(false)
  })
})

describe('computeStats', () => {
  it('averages percentages across encoded cells and counts gaps per guard', () => {
    const rows = [
      row(),
      row({
        employeeId: 'e2',
        fullName: 'Lemifo, Dinose',
        gadc: { sl1: { ...blank, score: 56 }, sl2: { ...blank, score: 41 }, rgm_feedback: blank },
        app: { sl1: taken(100), sl2: taken(100), rgm_feedback: { state: 'no_app_exam' } },
      }),
      row({
        employeeId: 'e3',
        fullName: 'Mimimi, Yaputi',
        gadc: { sl1: blank, sl2: blank, rgm_feedback: blank },
        app: { sl1: { state: 'not_taken' }, sl2: { state: 'not_taken' }, rgm_feedback: { state: 'no_app_exam' } },
        hasAppAccount: true,
      }),
    ]
    const stats = computeStats(rows, DEFS)
    expect(stats.guards).toBe(3)
    expect(stats.encodedComplete).toBe(2)
    expect(stats.gadcEncodedCells).toBe(4)
    // 95, 92, 93, 82 → 90.5 → 91 (rounded)
    expect(stats.gadcAvgPct).toBe(91)
    // one of the four cells (41/50 = 82%) is below its raw pass mark of 45
    expect(stats.gadcPassRate).toBe(75)
    expect(stats.appTakenGuards).toBe(2)
    expect(stats.appAvgPct).toBe(96)
    expect(stats.gapGuards).toBe(1)
    expect(stats.noAccountGuards).toBe(0)
  })

  it('returns nulls rather than NaN when nothing is encoded', () => {
    const stats = computeStats([], DEFS)
    expect(stats.gadcAvgPct).toBeNull()
    expect(stats.appAvgPct).toBeNull()
    expect(stats.gadcPassRate).toBeNull()
  })
})

describe('groupBySupervisor', () => {
  it('groups, counts, and sorts unassigned last', () => {
    const groups = groupBySupervisor(
      [
        row({ employeeId: 'a', supervisorId: null, supervisorName: 'Unassigned', storeLabel: 'Zamboanga', detachmentName: 'Zamboanga' }),
        row({ employeeId: 'b', supervisorId: 's2', supervisorName: 'Yabono, Kakaka H.', storeLabel: 'Charbel', detachmentName: 'Charbel' }),
        row({ employeeId: 'c', supervisorId: 's1', supervisorName: 'Nomifo, Raguno L.', storeLabel: 'Eastwood', detachmentName: 'Eastwood' }),
        row({
          employeeId: 'd',
          supervisorId: 's1',
          supervisorName: 'Nomifo, Raguno L.',
          // A reliever posted to Blueridge who also covered Eastwood: the group
          // still counts ONE store for them, not both.
          storeLabel: 'Blueridge / Eastwood',
          detachmentName: 'Blueridge',
          status: 'reliever',
          coveredStoreNames: ['Blueridge', 'Eastwood'],
          gadc: { sl1: blank, sl2: blank, rgm_feedback: blank },
        }),
      ],
      DEFS,
    )
    expect(groups.map((g) => g.supervisorName)).toEqual([
      'Nomifo, Raguno L.',
      'Yabono, Kakaka H.',
      'Unassigned',
    ])
    const nomifo = groups[0]
    expect(nomifo.rows.map((r) => r.storeLabel)).toEqual(['Blueridge / Eastwood', 'Eastwood'])
    expect(nomifo.storeCount).toBe(2)
    expect(nomifo.encodedComplete).toBe(1)
    expect(nomifo.appTaken).toBe(2)
  })
})

describe('validateScoreInput', () => {
  it('accepts a blank cell as a clear', () => {
    expect(validateScoreInput('  ', def())).toEqual({ ok: true, value: null })
  })

  it('rejects non-integers and anything above the max', () => {
    expect(validateScoreInput('12.5', def())).toMatchObject({ ok: false })
    expect(validateScoreInput('-3', def())).toMatchObject({ ok: false })
    expect(validateScoreInput('abc', def())).toMatchObject({ ok: false })
    expect(validateScoreInput('61', def())).toMatchObject({ ok: false, error: 'Max is 60.' })
  })

  it('accepts the boundary values', () => {
    expect(validateScoreInput('60', def())).toEqual({ ok: true, value: 60 })
    expect(validateScoreInput('0', def())).toEqual({ ok: true, value: 0 })
  })
})

describe('resolveSlotHome', () => {
  const duty = (pairs: [string, number][]) => new Map(pairs)

  it('no links → null (fall back to employees.detachment_id)', () => {
    expect(resolveSlotHome([], duty([]))).toBeNull()
  })

  it('a single line-slot link wins even with zero duty (live: San Pablo @ Northgrove)', () => {
    expect(resolveSlotHome([{ detachmentId: 'northgrove', slotNumber: 2 }], duty([]))).toBe('northgrove')
  })

  it('line slots outrank the Group Reliever slot', () => {
    expect(
      resolveSlotHome(
        [
          { detachmentId: 'group-first-branch', slotNumber: 5 },
          { detachmentId: 'own-post', slotNumber: 1 },
        ],
        duty([['group-first-branch', 40]]),
      ),
    ).toBe('own-post')
  })

  it('multiple line links resolve to the store with the most duty days', () => {
    expect(
      resolveSlotHome(
        [
          { detachmentId: 'a', slotNumber: 1 },
          { detachmentId: 'b', slotNumber: 3 },
        ],
        duty([['a', 2], ['b', 30]]),
      ),
    ).toBe('b')
  })

  it('reliever-only links resolve to the most-worked branch of the group', () => {
    expect(
      resolveSlotHome(
        [
          { detachmentId: 'saguin', slotNumber: 5 },
          { detachmentId: 'maimpis', slotNumber: 5 },
        ],
        duty([['maimpis', 12], ['saguin', 4]]),
      ),
    ).toBe('maimpis')
  })

  it('all ties → first link', () => {
    expect(
      resolveSlotHome(
        [
          { detachmentId: 'x', slotNumber: 1 },
          { detachmentId: 'y', slotNumber: 2 },
        ],
        duty([]),
      ),
    ).toBe('x')
  })
})

describe('resolveExamHomeStore', () => {
  const base = {
    slotHome: null,
    assignedDetachmentId: null,
    assignedInScope: false,
    dutyAnchorInScope: null,
  }

  it('the slot link outranks the employee record (live: Taslimin @ Caloocan-MCU)', () => {
    // The record still said Timog Tobias — out of JO Marlon's scope — while the
    // Manpower slot put him at MCU, which is Aquino's. The grid rendered the row
    // editable off the slot; the save gate used to see only the record and
    // refused it. Both now read this.
    expect(
      resolveExamHomeStore({
        ...base,
        slotHome: 'caloocan-mcu',
        assignedDetachmentId: 'timog-tobias',
        assignedInScope: false,
      }),
    ).toBe('caloocan-mcu')
  })

  it('the slot link outranks a duty anchor too', () => {
    expect(
      resolveExamHomeStore({ ...base, slotHome: 'mcu', dutyAnchorInScope: 'monumento' }),
    ).toBe('mcu')
  })

  it('no slot → the assigned store, when it is in scope', () => {
    expect(
      resolveExamHomeStore({
        ...base,
        assignedDetachmentId: 'monumento',
        assignedInScope: true,
        dutyAnchorInScope: 'navotas',
      }),
    ).toBe('monumento')
  })

  it('assigned OUT of scope → the store they actually worked in scope (borrowed in)', () => {
    expect(
      resolveExamHomeStore({
        ...base,
        assignedDetachmentId: 'madison-ortigas',
        assignedInScope: false,
        dutyAnchorInScope: 'monumento',
      }),
    ).toBe('monumento')
  })

  it('assigned to another client entirely → the duty anchor', () => {
    // [name removed]'s record points at an Eton Properties detachment; he reaches this
    // page through McDo Store 126 duty. The caller passes null for a record
    // that is not one of the client's active stores.
    expect(resolveExamHomeStore({ ...base, dutyAnchorInScope: 'eton-centris' })).toBe(
      'eton-centris',
    )
  })

  it('out-of-scope assignment with no duty → still names the store, for the refusal', () => {
    // Not "may edit" — the caller scope-checks the result. Returning the store
    // instead of null is what lets the error say WHICH store mans the guard.
    expect(
      resolveExamHomeStore({
        ...base,
        assignedDetachmentId: 'timog-tobias',
        assignedInScope: false,
      }),
    ).toBe('timog-tobias')
  })

  it('nothing anywhere → null', () => {
    expect(resolveExamHomeStore(base)).toBeNull()
  })
})

describe('findBlankScores', () => {
  // A group is only a container here — `findBlankScores` walks it in render
  // order, so the shape that matters is the row order inside it.
  const group = (id: string | null, rows: ExamGuardRow[]) => ({
    supervisorId: id,
    supervisorName: id ?? 'Unassigned',
    rows,
    storeCount: 1,
    supervisedStoreCount: 1,
    encodedComplete: 0,
    appTaken: 0,
  })

  const full = row({ employeeId: 'full' })
  const missingBoth = row({
    employeeId: 'blank',
    fullName: 'Reyes, Ana',
    gadc: { sl1: { ...blank }, sl2: { ...blank }, rgm_feedback: { ...blank } },
  })
  const missingSecond = row({
    employeeId: 'half',
    gadc: {
      sl1: { score: 57, note: null, encodedByName: 'SA', encodedAt: null },
      sl2: { ...blank },
      rgm_feedback: { ...blank },
    },
  })

  it('finds nothing when every score column is filled', () => {
    expect(findBlankScores([group('s1', [full])], DEFS)).toEqual({ first: null, remaining: 0 })
  })

  it('returns the first blank in render order, and counts the rest', () => {
    const result = findBlankScores([group('s1', [full, missingSecond]), group('s2', [missingBoth])], DEFS)
    expect(result.first).toEqual({ employeeId: 'half', examKey: 'sl2', fullName: 'Rabapu, Secefo Boy' })
    expect(result.remaining).toBe(3) // half:sl2 + blank:sl1 + blank:sl2
  })

  // Free text is optional commentary. Counting it would leave the button lit
  // forever on a roster whose scores are all in.
  it('ignores the free-text column', () => {
    const scoredNoFeedback = row({
      employeeId: 'noFeedback',
      gadc: {
        sl1: { score: 57, note: null, encodedByName: 'SA', encodedAt: null },
        sl2: { score: 46, note: null, encodedByName: 'SA', encodedAt: null },
        rgm_feedback: { ...blank },
      },
    })
    expect(findBlankScores([group('s1', [scoredNoFeedback])], DEFS)).toEqual({
      first: null,
      remaining: 0,
    })
  })

  // A read-only row renders a DISABLED input. Jumping to it would put the
  // cursor nowhere and read as a broken button.
  it('skips rows the viewer may not encode', () => {
    const locked = { ...missingBoth, editable: false }
    expect(findBlankScores([group('s1', [locked])], DEFS)).toEqual({ first: null, remaining: 0 })
    expect(findBlankScores([group('s1', [locked, missingSecond])], DEFS).first?.employeeId).toBe('half')
  })

  // The page is paginated by supervisor group. The button used to be handed
  // only the visible page, so it vanished the moment the SA in front of you
  // was done — while gaps sat one page over.
  describe('findNextBlankScore', () => {
    const clean = (id: string) => group(id, [row({ employeeId: `${id}-full` })])
    const dirty = (id: string) =>
      group(id, [row({ employeeId: `${id}-blank`, fullName: `Reyes, ${id}`, gadc: { sl1: { ...blank }, sl2: { ...blank }, rgm_feedback: { ...blank } } })])

    it('prefers a gap on the page already on screen', () => {
      const groups = [dirty('a'), dirty('b'), dirty('c'), dirty('d')]
      const result = findNextBlankScore(groups, DEFS, 2, 2)
      expect(result.page).toBe(2)
      expect(result.target?.employeeId).toBe('c-blank')
      expect(result.remaining).toBe(8) // 4 groups × 1 guard × 2 score columns
      expect(result.remainingOnPage).toBe(4)
    })

    it('walks forward when the current page is clean', () => {
      // Pages of two: [a b] is clean, [c d] is not.
      const groups = [clean('a'), clean('b'), dirty('c'), dirty('d')]
      const result = findNextBlankScore(groups, DEFS, 2, 1)
      expect(result.page).toBe(2)
      expect(result.target?.employeeId).toBe('c-blank')
      expect(result.remainingOnPage).toBe(0)
      // The badge counts the whole filter, so it does not read zero while the
      // page in view happens to be finished.
      expect(result.remaining).toBe(4)
    })

    // Forward-then-wrap, so a long encoding session reads as one sweep rather
    // than restarting at page 1 every time the page in view goes clean.
    it('wraps past the last page back to the first', () => {
      const groups = [dirty('a'), clean('b'), clean('c')]
      const result = findNextBlankScore(groups, DEFS, 1, 3)
      expect(result.page).toBe(1)
      expect(result.target?.employeeId).toBe('a-blank')
    })

    it('reports nothing left when every page is clean', () => {
      const result = findNextBlankScore([clean('a'), clean('b')], DEFS, 1, 1)
      expect(result).toEqual({ target: null, page: 1, remaining: 0, remainingOnPage: 0 })
    })

    // "All SAs" is spelled 999-per-page by the pager; an empty filter result
    // and an out-of-range page both have to stay on a real page number.
    it('clamps a page bigger than the list and survives an empty list', () => {
      expect(findNextBlankScore([dirty('a')], DEFS, 999, 7).page).toBe(1)
      expect(findNextBlankScore([], DEFS, 2, 1)).toEqual({
        target: null,
        page: 1,
        remaining: 0,
        remainingOnPage: 0,
      })
    })
  })
})

describe('isExamRowFilter', () => {
  // `?filter=` arrives as an arbitrary string from a shared link, so both the
  // page loader and the CSV route validate rather than cast.
  it('accepts every option the select offers', () => {
    for (const value of EXAM_ROW_FILTERS) expect(isExamRowFilter(value)).toBe(true)
  })

  it('rejects anything else, including empty and missing', () => {
    for (const value of ['', 'missing', 'MISSING_GADC', 'drop table', null, undefined]) {
      expect(isExamRowFilter(value)).toBe(false)
    }
  })
})
