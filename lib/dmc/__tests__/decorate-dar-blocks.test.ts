import { describe, it, expect } from 'vitest'
import type { DmcDayCell, DmcDetachmentBlock } from '@/lib/dmc/cell-types'
import type { DarContext } from '@/lib/dmc/dar-context'
import type { SoundoffSession } from '@/lib/dmc/dar-source'
import { decorateDarBlocks, hasDarSessions, joinDarNotices, openDarConflictKeys, type DarCellRow, type DarEntriesByDet } from '../decorate-dar-blocks'

const DATES = ['2026-06-02', '2026-06-03']
const TODAY = '2026-06-03'

const cell = (over: Partial<NonNullable<DmcDayCell>> = {}): DmcDayCell => ({
  entryId: 'e1', storeId: 's1', timeIn: null, timeOut: null, hours: 12, isExtension: false, status: 'present', shift: null, confirmed: false, edited: false,
  editReasonCode: null, editReasonDetail: null, editedByName: null, editedAt: null, rev: null, confirmedByName: null, confirmedAt: null,
  flagType: null, soundoffIds: { start: null, end: null, dayOff: null }, source: 'dar', darConflict: null, ...over,
})
const block = (over: Partial<DmcDetachmentBlock> = {}): DmcDetachmentBlock => ({
  detachmentId: 'd1', detachmentName: 'Store One', totalHours: 12, authByDate: {}, primarySa: null,
  guards: [{ guardId: 'g1', guardName: 'Ana', totalHours: 12, days: { '2026-06-02': cell(), '2026-06-03': null } }],
  ...over,
})
const row = (over: Partial<DarCellRow> = {}): DarCellRow => ({
  source: 'dar', manually_edited_at: null, status: 'present',
  time_in: '2026-06-02T00:00:00Z', time_out: '2026-06-02T12:00:00Z', hours_rendered: 12, hours_worked: null,
  updated_at: '2026-06-02T13:00:00.123456Z', ...over,
})
const session = (over: Partial<SoundoffSession> = {}): SoundoffSession => ({
  guardId: 'g1', guardName: 'Ana', workDate: '2026-06-02', detachmentId: 'd1',
  startAt: '2026-06-02T00:00:00Z', endAt: '2026-06-02T12:00:00Z', hours: 12, isDayOff: false,
  darClaims: 1, darEntryId: 'dar1', darDetachmentId: 'd1', darDrafts: 0, ...over,
})
const ctx = (over: Partial<DarContext> = {}): DarContext => ({
  ownedByDet: new Map([['d1', new Set(DATES)]]),
  ownsFromByDet: new Map([['d1', '2026-06-02']]),
  sessionsByDet: new Map([['d1', [session()]]]),
  resolutionsByKey: new Map(),
  error: null, ...over,
})
const entries = (r: DarCellRow = row()): DarEntriesByDet => new Map([['d1', new Map([['g1', new Map([['2026-06-02', r]])]])]])
const amendable = new Map([['d1', new Set(DATES)]])
const run = (over: { blocks?: DmcDetachmentBlock[]; darCtx?: DarContext; entriesByDet?: DarEntriesByDet } = {}) =>
  decorateDarBlocks({ blocks: [block()], darCtx: ctx(), amendable, entriesByDet: entries(), dates: DATES, today: TODAY, ...over })

describe('decorateDarBlocks', () => {
  it('stamps block.dar with ownership and the amendable dates', () => {
    const { blocks } = run()
    expect(blocks[0].dar?.ownsFrom).toBe('2026-06-02')
    expect(Object.keys(blocks[0].dar!.ownedDates).sort()).toEqual(DATES)
    expect(Object.keys(blocks[0].dar!.canAmendDates).sort()).toEqual(DATES)
  })

  it('stamps an OPEN conflict on the cell and counts it', () => {
    // DAR 12h vs sound-off 8h -> hours conflict (>= 30 min apart)
    const { blocks, darConflictCount } = run({
      darCtx: ctx({ sessionsByDet: new Map([['d1', [session({ hours: 8, endAt: '2026-06-02T08:00:00Z' })]]]) }),
    })
    const c = blocks[0].guards[0].days['2026-06-02']!
    expect(c.darConflict?.open).toBe(true)
    expect(c.darConflict?.fields).toContain('hours')
    expect(darConflictCount).toBe(1)
  })

  it('a flagged cell in open conflict is ONE attention item: stamped open but not added to darConflictCount', () => {
    const flagged = block({ guards: [{ guardId: 'g1', guardName: 'Ana', totalHours: 12, days: { '2026-06-02': cell({ flagType: 'mismatch' }), '2026-06-03': null } }] })
    const { blocks, darConflictCount } = run({
      blocks: [flagged],
      darCtx: ctx({ sessionsByDet: new Map([['d1', [session({ hours: 8, endAt: '2026-06-02T08:00:00Z' })]]]) }),
    })
    expect(blocks[0].guards[0].days['2026-06-02']!.darConflict?.open).toBe(true)
    expect(darConflictCount).toBe(0)
  })

  it('an extension-flagged cell is not an attention item by its flag, so its conflict IS counted', () => {
    const ext = block({ guards: [{ guardId: 'g1', guardName: 'Ana', totalHours: 12, days: { '2026-06-02': cell({ flagType: 'extension', isExtension: true }), '2026-06-03': null } }] })
    const { darConflictCount } = run({
      blocks: [ext],
      darCtx: ctx({ sessionsByDet: new Map([['d1', [session({ hours: 8, endAt: '2026-06-02T08:00:00Z' })]]]) }),
    })
    expect(darConflictCount).toBe(1)
  })

  it('a capped DAR cell is compared by its time on duty, so matching evidence is no conflict', () => {
    const out = '2026-06-02T13:00:00Z'
    const { blocks, darConflictCount } = run({
      entriesByDet: entries(row({ time_out: out, hours_worked: 13, hours_rendered: 12 })),
      darCtx: ctx({ sessionsByDet: new Map([['d1', [session({ endAt: out, hours: 13 })]]]) }),
    })
    expect(blocks[0].guards[0].days['2026-06-02']!.darConflict).toBeNull()
    expect(darConflictCount).toBe(0)
  })

  it('agreeing cells carry no conflict and count 0', () => {
    const { blocks, darConflictCount } = run()
    expect(blocks[0].guards[0].days['2026-06-02']!.darConflict).toBeNull()
    expect(darConflictCount).toBe(0)
  })

  it('a conflict that was already resolved on the same values is stamped but NOT counted', () => {
    const history = [{
      choice: 'keep_dar' as const, resolvedAt: '2026-06-04T00:00:00Z', resolvedByName: 'Ana SA', note: null,
      dar: { status: 'present', timeIn: '2026-06-02T00:00:00Z', timeOut: '2026-06-02T12:00:00Z', hours: 12 },
      soundoff: { startAt: '2026-06-02T00:00:00Z', endAt: '2026-06-02T08:00:00Z', isDayOff: false, hours: 8 },
    }]
    const { blocks, darConflictCount } = run({
      darCtx: ctx({
        sessionsByDet: new Map([['d1', [session({ hours: 8, endAt: '2026-06-02T08:00:00Z' })]]]),
        resolutionsByKey: new Map([['d1|g1|2026-06-02', history]]),
      }),
    })
    expect(blocks[0].guards[0].days['2026-06-02']!.darConflict?.open).toBe(false)
    expect(darConflictCount).toBe(0)
  })

  it('a resolution made at ANOTHER site never closes this site\'s conflict (resolve_dtr_conflict is site-scoped)', () => {
    const history = [{
      choice: 'keep_dar' as const, resolvedAt: '2026-06-04T00:00:00Z', resolvedByName: 'Ana SA', note: null,
      dar: { status: 'present', timeIn: '2026-06-02T00:00:00Z', timeOut: '2026-06-02T12:00:00Z', hours: 12 },
      soundoff: { startAt: '2026-06-02T00:00:00Z', endAt: '2026-06-02T08:00:00Z', isDayOff: false, hours: 8 },
    }]
    const withResolutionAt = (det: string) => run({
      darCtx: ctx({
        sessionsByDet: new Map([['d1', [session({ hours: 8, endAt: '2026-06-02T08:00:00Z' })]]]),
        resolutionsByKey: new Map([[`${det}|g1|2026-06-02`, history]]),
      }),
    })
    // Site A's "Keep DAR" (identical values) must not suppress site B's (d1) conflict...
    const other = withResolutionAt('dA')
    expect(other.blocks[0].guards[0].days['2026-06-02']!.darConflict?.open).toBe(true)
    expect(other.darConflictCount).toBe(1)
    // ...while the same site's resolution still does.
    const same = withResolutionAt('d1')
    expect(same.blocks[0].guards[0].days['2026-06-02']!.darConflict?.open).toBe(false)
    expect(same.darConflictCount).toBe(0)
  })

  it('does not stamp a conflict on a hand-edited or non-DAR cell', () => {
    const { blocks, darConflictCount } = run({
      darCtx: ctx({ sessionsByDet: new Map([['d1', [session({ hours: 8, endAt: '2026-06-02T08:00:00Z' })]]]) }),
      entriesByDet: entries(row({ manually_edited_at: '2026-06-03T00:00:00Z' })),
    })
    expect(blocks[0].guards[0].days['2026-06-02']!.darConflict).toBeNull()
    expect(darConflictCount).toBe(0)
  })

  it('openDarConflictKeys finds exactly the open conflicts the grid stamps, keyed detachment|guard|date', () => {
    const conflicting = ctx({ sessionsByDet: new Map([['d1', [session({ hours: 8, endAt: '2026-06-02T08:00:00Z' })]]]) })
    expect([...openDarConflictKeys(conflicting, entries())]).toEqual(['d1|g1|2026-06-02'])
    expect(run({ darCtx: conflicting }).darConflictCount).toBe(1)
    // agreeing DAR and sound-off: nothing
    expect(openDarConflictKeys(ctx(), entries()).size).toBe(0)
    // a resolved conflict on the same values is not open
    const history = [{
      choice: 'keep_dar' as const, resolvedAt: '2026-06-04T00:00:00Z', resolvedByName: null, note: null,
      dar: { status: 'present', timeIn: '2026-06-02T00:00:00Z', timeOut: '2026-06-02T12:00:00Z', hours: 12 },
      soundoff: { startAt: '2026-06-02T00:00:00Z', endAt: '2026-06-02T08:00:00Z', isDayOff: false, hours: 8 },
    }]
    const resolved = ctx({ ...conflicting, resolutionsByKey: new Map([['d1|g1|2026-06-02', history]]) })
    expect(openDarConflictKeys(resolved, entries()).size).toBe(0)
    // a hand-edited cell is not a DAR cell: no conflict
    expect(openDarConflictKeys(conflicting, entries(row({ manually_edited_at: '2026-06-03T00:00:00Z' }))).size).toBe(0)
    // no entry for the day: nothing to flag
    expect(openDarConflictKeys(conflicting, new Map()).size).toBe(0)
  })

  it('a DAR site with sound-offs but no cells still gets its missing-DAR warning', () => {
    const empty = block({ guards: [], totalHours: 0 })
    const c = ctx({ sessionsByDet: new Map([['d1', [session({ darClaims: 0, darEntryId: null, darDetachmentId: null })]]]) })
    expect(hasDarSessions(c, 'd1')).toBe(true)
    const { blocks } = run({ blocks: [empty], darCtx: c, entriesByDet: new Map() })
    expect(blocks[0].dar?.missing.map((m) => m.guardId)).toEqual(['g1'])
  })

  it('a non-DAR detachment is left untouched', () => {
    const other = block({ detachmentId: 'd9' })
    const { blocks, darConflictCount } = run({ blocks: [other] })
    expect(blocks[0].dar).toBeUndefined()
    expect(blocks[0].guards[0].days['2026-06-02']!.darConflict).toBeNull()
    expect(darConflictCount).toBe(0)
  })

  it('an errored (empty) context leaves every block untouched', () => {
    const errored: DarContext = {
      ownedByDet: new Map(), ownsFromByDet: new Map(), sessionsByDet: new Map(), resolutionsByKey: new Map(),
      error: 'Could not load sound-off comparisons for DAR sites.',
    }
    const { blocks, darConflictCount } = run({ darCtx: errored })
    expect(blocks[0].dar).toBeUndefined()
    expect(darConflictCount).toBe(0)
  })

  it('returns the same block objects it was given (loaders sort and pass them on)', () => {
    const input = [block()]
    expect(run({ blocks: input }).blocks).toBe(input)
  })
})

describe('hasDarSessions / joinDarNotices', () => {
  it('hasDarSessions is false for an unknown or session-less detachment', () => {
    expect(hasDarSessions(ctx(), 'nope')).toBe(false)
    expect(hasDarSessions(ctx({ sessionsByDet: new Map([['d1', []]]) }), 'd1')).toBe(false)
  })
  it('joinDarNotices keeps only real messages, in order', () => {
    expect(joinDarNotices(null, undefined)).toBeNull()
    expect(joinDarNotices('a', null)).toBe('a')
    expect(joinDarNotices('a', 'b')).toBe('a b')
  })
})
