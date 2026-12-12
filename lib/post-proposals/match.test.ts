// lib/post-proposals/match.test.ts
import { describe, expect, it } from 'vitest'
import { applyItemsToPosts } from './apply-preview'
import { comparePostsToIdof } from './compare'
import { draftToMatchIdof } from './match'
import { validateProposal } from './validate'
import { etonPosts, idofLine, livePost } from './test-fixtures'
import type { LivePost, ProposalItem } from './types'

const TODAY = '2026-09-24'
function check(live: LivePost[], idofs: ReturnType<typeof idofLine>[]) {
  const { items } = draftToMatchIdof(live, idofs, TODAY)
  const after = applyItemsToPosts(live, items)
  expect(comparePostsToIdof(after, idofs, TODAY).mismatch).toBe(false)
  expect(validateProposal(live, items)).toEqual([])
  const perPost = items.filter(i => i.post_id).map(i => i.post_id)
  expect(new Set(perPost).size).toBe(perPost.length)
  return items
}
const MON = ['monday'] as const

describe('Phase 1 — whole-post operations', () => {
  it('Eton: exactly one move, DS-76 → NS-59, area and name carried', () => {
    const items = check(etonPosts(), [idofLine({ ds: 75, ns: 59 })])
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      op: 'update', post_id: 'post-DS-76', clientKey: 'post-DS-76', shift_filter: 'NS',
      post_code: 'NS-59', post_name: 'NS-59 - Station · Taxi Bay', area_id: 'area-station',
      expected_updated_at: 't0', note: 'Auto-drafted to match the IDOF',
    })
  })
  it('P/Q: moves P once instead of fragmenting across days', () => {
    const P = livePost({ post_code: 'DS-01', shift_filter: 'DS', days_active: ['monday', 'tuesday'], display_order: 1 })
    const Q = livePost({ post_code: 'DS-02', shift_filter: 'DS', days_active: ['monday'], display_order: 2 })
    const items = check([P, Q], [idofLine({ ds: { monday: 1 }, ns: { monday: 1, tuesday: 1 } })])
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ post_id: P.id, shift_filter: 'NS' })
  })
  it('BOTH extension is one update adding the day', () => {
    const B = livePost({ post_code: 'B-01', shift_filter: 'BOTH', days_active: [...MON] })
    const items = check([B], [idofLine({ ds: { monday: 1, tuesday: 1 }, ns: { monday: 1, tuesday: 1 } })])
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ op: 'update', post_id: B.id, days_active: ['monday', 'tuesday'] })
  })
  it('an already-matching site with a paused post yields zero items', () => {
    const paused = livePost({ post_code: 'DS-09', days_active: [] })
    const live = [livePost({ post_code: 'DS-01' }), paused]
    expect(draftToMatchIdof(live, [idofLine({ ds: 1 })], TODAY).items).toEqual([])
  })
  it('a paused post is never moved or extended', () => {
    const paused = livePost({ post_code: 'DS-09', days_active: [] })
    const items = check([paused], [idofLine({ ns: 1 })])
    expect(items.some(i => i.post_id === paused.id)).toBe(false)
  })
  it('rule 4 (extend single-shift): a lone DS post gains a short day with no Move candidate', () => {
    // P covers only Monday, where DS is exactly met (no surplus anywhere, so
    // rule 1's Move can never fire); Tuesday is DS-short with no post on it
    // at all, so rule 4 is the only rule that can close the gap.
    const P = livePost({ post_code: 'DS-01', shift_filter: 'DS', days_active: ['monday'] })
    const items = check([P], [idofLine({ ds: { monday: 1, tuesday: 1 } })])
    expect(items).toEqual([
      expect.objectContaining({ op: 'update', post_id: P.id, shift_filter: 'DS', days_active: ['monday', 'tuesday'] }),
    ])
  })
})

describe('Phase 2/3 — residual fill and serialisation', () => {
  it('Codex mask case: BOTH Mon–Thu → 1 update + 2 fragment creates with inherited windows and area', () => {
    const B = livePost({ post_code: 'DS-01', post_name: 'DS-01 - Lobby · Gate', shift_filter: 'BOTH',
      days_active: ['monday', 'tuesday', 'wednesday', 'thursday'], area_id: 'lobby', area_name: 'Lobby',
      ds_start: '07:00', ds_end: '19:00', ns_start: '19:00', ns_end: '07:00' })
    const items = check([B], [idofLine({ ds: { monday: 1, tuesday: 1 }, ns: { monday: 1, wednesday: 1 } })])
    expect(items.filter(i => i.op === 'update')).toEqual([expect.objectContaining({ post_id: B.id, shift_filter: 'BOTH', days_active: ['monday'] })])
    const creates = items.filter(i => i.op === 'create')
    expect(creates).toEqual(expect.arrayContaining([
      expect.objectContaining({ shift_filter: 'DS', days_active: ['tuesday'], area_id: 'lobby', ds_start: '07:00', ns_start: null }),
      expect.objectContaining({ shift_filter: 'NS', days_active: ['wednesday'], area_id: 'lobby', ns_start: '19:00', ds_start: null }),
    ]))
  })
  it('rev-1: asymmetric BOTH (Mon BOTH, DS 0 / NS 1) and its mirror', () => {
    const B = () => livePost({ post_code: 'B-01', shift_filter: 'BOTH', days_active: ['monday'] })
    expect(check([B()], [idofLine({ ns: { monday: 1 } })])[0]).toMatchObject({ shift_filter: 'NS' })
    expect(check([B()], [idofLine({ ds: { monday: 1 } })])[0]).toMatchObject({ shift_filter: 'DS' })
  })
  it('rev-2: DS-only + BOTH on Mon, DS 0 / NS 1', () => {
    check([livePost({ post_code: 'DS-01', days_active: ['monday'] }),
      livePost({ post_code: 'B-01', shift_filter: 'BOTH', days_active: ['monday'] })],
      [idofLine({ ns: { monday: 1 } })])
  })
  it('DC + BOTH, DS 1 / NS 1 → DC kept, BOTH converts to NS', () => {
    const dc = livePost({ post_code: 'DS-01', command_role: 'dc', days_active: ['monday'] })
    const items = check([dc, livePost({ post_code: 'B-01', shift_filter: 'BOTH', days_active: ['monday'] })],
      [idofLine({ ds: { monday: 1 }, ns: { monday: 1 } })])
    expect(items.some(i => i.post_id === dc.id)).toBe(false)
  })
  it('DS surplus with a DC: the non-command post goes first, the DC stays', () => {
    const dc = livePost({ post_code: 'DS-01', command_role: 'dc', days_active: ['monday'], display_order: 99 })
    const other = livePost({ post_code: 'DS-02', days_active: ['monday'], display_order: 1 })
    const items = check([dc, other], [idofLine({ ds: { monday: 1 } })])
    expect(items.some(i => i.post_id === dc.id)).toBe(false)
    expect(items).toEqual([expect.objectContaining({ post_id: other.id, op: 'deactivate' })])
  })
  it("authorisation moves off the DC's only day: the DC shifts days, it is never deactivated", () => {
    const dc = livePost({ post_code: 'DS-01', command_role: 'dc', days_active: ['monday'] })
    const items = check([dc], [idofLine({ ds: { tuesday: 1 } })])
    expect(items).toEqual([expect.objectContaining({ post_id: dc.id, op: 'update', days_active: ['tuesday'], command_role: 'dc' })])
  })
  it('IDOF below the command posts (A < kDS): the DC loses the day', () => {
    const dc = livePost({ post_code: 'DS-01', command_role: 'dc', days_active: ['monday', 'tuesday'] })
    const items = check([dc], [idofLine({ ds: { tuesday: 1 } })])
    expect(items).toEqual([expect.objectContaining({ post_id: dc.id, op: 'update', days_active: ['tuesday'] })])
  })
  it('Fable: 5 daily BOTH, DS 4 / NS 5', () => {
    check(Array.from({ length: 5 }, (_, n) => livePost({ post_code: `B-0${n + 1}`, shift_filter: 'BOTH' })),
      [idofLine({ ds: 4, ns: 5 })])
  })
  it('symmetric BOTH surplus drops the day', () => {
    const items = check([livePost({ post_code: 'B-01', shift_filter: 'BOTH', days_active: ['monday', 'tuesday'] })],
      [idofLine({ ds: { monday: 1 }, ns: { monday: 1 } })])
    expect(items[0]).toMatchObject({ days_active: ['monday'], shift_filter: 'BOTH' })
  })
  it('+2 Mon / +1 Tue → two creates (Mon+Tue, Mon)', () => {
    const items = check([], [idofLine({ ds: { monday: 2, tuesday: 1 } })])
    expect(items.map(i => i.days_active)).toEqual([['monday', 'tuesday'], ['monday']])
  })
  it('codes skip an inactive NS-59 and a temporary NS-60', () => {
    const live = [...etonPosts(),
      livePost({ post_code: 'NS-59', shift_filter: 'NS', is_active: false }),
      livePost({ post_code: 'NS-60', shift_filter: 'NS', post_type: 'temporary' })]
    const items = check(live, [idofLine({ ds: 75, ns: 59 })])
    expect(items[0]).toMatchObject({ post_code: 'NS-61' })
  })
  it('determinism: shuffled input and tied display_order give identical output', () => {
    const mk = () => [livePost({ id: 'a', post_code: 'DS-01', display_order: 1 }), livePost({ id: 'b', post_code: 'DS-02', display_order: 1 })]
    const one = draftToMatchIdof(mk(), [idofLine({ ds: 1 })], TODAY).items
    const two = draftToMatchIdof(mk().reverse(), [idofLine({ ds: 1 })], TODAY).items
    expect(two).toEqual(one)
  })

  it('P2: a lowercase-coded existing active post ("ds-01") is reserved case-insensitively — '
    + 'the generated code differs from it and validateProposal reports no duplicate', () => {
    const existing = livePost({ post_code: 'ds-01', shift_filter: 'DS', days_active: ['monday'] })
    // Authorized for two DS on Monday: the existing lowercase post covers one,
    // phase3 must generate a second — codeFactory must not hand back "DS-01"
    // (case-insensitively identical to the live "ds-01"), or `check`'s own
    // validateProposal assertion below fails with a duplicate-code issue.
    const items = check([existing], [idofLine({ ds: { monday: 2 } })])
    const created = items.find(i => i.op === 'create')
    expect(created).toBeDefined()
    expect(created!.post_code!.toLowerCase()).not.toBe('ds-01')
    expect(created!.post_code).toBe('DS-02')
  })

  it('an inactive lowercase "ns-03" still blocks generating "NS-03"', () => {
    const inactiveNs = livePost({ post_code: 'ns-03', shift_filter: 'NS', is_active: false })
    const items = check([inactiveNs], [idofLine({ ns: 1 })])
    expect(items).toEqual([expect.objectContaining({ op: 'create', post_code: 'NS-04' })])
  })
})
