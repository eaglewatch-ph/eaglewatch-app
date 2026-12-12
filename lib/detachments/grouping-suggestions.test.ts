import { describe, it, expect, vi } from 'vitest'
import { loadGroupingSuggestions, splitSuggestions, suggestedSubIds, type GroupingDismissalRow } from './grouping-suggestions'
import type { ParentCandidate, SuggestedPair } from './parent-matcher'

const T = '2026-10-12'
const row = (id: string, name: string, over: Partial<ParentCandidate> = {}): ParentCandidate => ({ id, name, client_id: 'acc', area: 'NCR', status: 'operational', end_date: null, parent_detachment_id: null, is_main_office: false, ...over })
const pair = (mainId: string, subId: string, mainName: string, subName: string): SuggestedPair => ({ mainId, subId, mainName, subName, qualifier: 'adhoc' })
const dismissal = (main: string, sub: string, mainName: string, subName: string, over: Partial<GroupingDismissalRow> = {}): GroupingDismissalRow => ({
  main_id: main, sub_id: sub, main_name: mainName, sub_name: subName, note: null, dismissed_at: '2026-10-12T01:00:00+00:00', ...over,
})

describe('splitSuggestions', () => {
  const p = pair('a', 'b', 'Cyber Park', 'Cyber Park ADHOC')
  it('keeps a pair with no dismissal open', () => {
    expect(splitSuggestions([p], [])).toEqual({ pairs: [p], dismissed: [] })
  })
  it('moves a dismissed pair with both names unchanged to dismissed, carrying the revision and note', () => {
    const r = splitSuggestions([p], [dismissal('a', 'b', 'Cyber Park', 'Cyber Park ADHOC', { note: 'Two real sites' })])
    expect(r.pairs).toEqual([])
    expect(r.dismissed).toEqual([{ ...p, dismissedAt: '2026-10-12T01:00:00+00:00', note: 'Two real sites' }])
  })
  it('re-surfaces a dismissed pair when either side was renamed since', () => {
    expect(splitSuggestions([p], [dismissal('a', 'b', 'Cyber Park OLD', 'Cyber Park ADHOC')]).pairs).toEqual([p])
    expect(splitSuggestions([p], [dismissal('a', 'b', 'Cyber Park', 'Cyber Park ADHOC OLD')]).pairs).toEqual([p])
  })
  it('the dismissal is directed: the reverse (sub, main) row does not hide the pair', () => {
    expect(splitSuggestions([p], [dismissal('b', 'a', 'Cyber Park ADHOC', 'Cyber Park')]).pairs).toEqual([p])
  })
  it('ignores a dismissal for a pair the matcher no longer suggests', () => {
    expect(splitSuggestions([], [dismissal('a', 'b', 'Cyber Park', 'Cyber Park ADHOC')])).toEqual({ pairs: [], dismissed: [] })
  })
})

/** Records the calls so the loader's shape (paged, unique tiebreak, live statuses) is pinned. */
function fakeSupabase(detachments: ParentCandidate[], dismissals: GroupingDismissalRow[]) {
  const calls: Array<{ table: string; op: string; args: unknown[] }> = []
  return {
    calls,
    from(table: string) {
      const rows = table === 'detachments' ? detachments : dismissals
      const q: Record<string, unknown> = {}
      const rec = (op: string) => (...args: unknown[]) => { calls.push({ table, op, args }); return q }
      for (const m of ['select', 'in', 'order']) q[m] = rec(m)
      q.range = (from: number, to: number) => {
        calls.push({ table, op: 'range', args: [from, to] })
        return Promise.resolve({ data: rows.slice(from, to + 1), error: null })
      }
      return q
    },
  }
}

describe('loadGroupingSuggestions', () => {
  it('pairs live twins and hides the dismissed one (names unchanged)', async () => {
    const sb = fakeSupabase(
      [row('a', 'Accenture Cyber Park'), row('b', 'Accenture Cyber Park ADHOC'), row('c', 'Gateway'), row('d', 'Gateway ADHOC')],
      [dismissal('c', 'd', 'Gateway', 'Gateway ADHOC', { note: 'no' })],
    )
    const r = await loadGroupingSuggestions(sb, T)
    expect(r.pairs.map((x) => [x.mainId, x.subId])).toEqual([['a', 'b']])
    expect(r.dismissed.map((x) => [x.mainId, x.subId, x.note])).toEqual([['c', 'd', 'no']])
  })
  it('pages both reads with a unique tiebreak (dismissals by their composite key)', async () => {
    const sb = fakeSupabase([row('a', 'X'), row('b', 'X ADHOC')], [])
    await loadGroupingSuggestions(sb, T)
    const orders = (table: string) => sb.calls.filter((c) => c.table === table && c.op === 'order').map((c) => c.args[0])
    expect(orders('detachments')).toEqual(['id'])
    expect(orders('detachment_grouping_dismissals')).toEqual(['main_id', 'sub_id'])
  })
  it('reads only live-status detachments', async () => {
    const sb = fakeSupabase([], [])
    await loadGroupingSuggestions(sb, T)
    expect(sb.calls.find((c) => c.table === 'detachments' && c.op === 'in')?.args).toEqual(['status', ['operational', 'single_post']])
  })
  it('rejects on a read error so the caller can degrade (card hidden), never a half list', async () => {
    const failing = { from: () => { const q: Record<string, unknown> = {}; for (const m of ['select', 'in', 'order']) q[m] = () => q; q.range = () => Promise.resolve({ data: null, error: { message: 'boom' } }); return q } }
    await expect(loadGroupingSuggestions(failing, T)).rejects.toBeTruthy()
  })
  it('does not call the DB for anything but the two tables', async () => {
    const sb = fakeSupabase([], [])
    const spy = vi.spyOn(sb, 'from')
    await loadGroupingSuggestions(sb, T)
    expect(new Set(spy.mock.calls.map((c) => c[0]))).toEqual(new Set(['detachments', 'detachment_grouping_dismissals']))
  })
})

describe('suggestedSubIds', () => {
  const main = row('m', 'Accenture Cyber Park')

  it('tags exactly the candidates the matcher pairs with THIS main', () => {
    const cands = [row('a', 'Accenture Cyber Park ADHOC'), row('b', 'Accenture Gateway'), row('c', 'Accenture Gateway ADHOC')]
    expect([...suggestedSubIds(main, cands, [], T)]).toEqual(['a'])
  })
  it('a dismissed pair (names unchanged) is not tagged; a rename re-surfaces it', () => {
    const cands = [row('a', 'Accenture Cyber Park ADHOC')]
    const d = dismissal('m', 'a', 'Accenture Cyber Park', 'Accenture Cyber Park ADHOC')
    expect(suggestedSubIds(main, cands, [d], T).size).toBe(0)
    expect(suggestedSubIds(main, cands, [{ ...d, main_name: 'Old name' }], T).size).toBe(1)
  })
  it('a main that the matcher would not treat as a main (carries a scope word, or is a sub) tags nothing', () => {
    const cands = [row('a', 'Accenture Cyber Park ADHOC')]
    expect(suggestedSubIds(row('m', 'Accenture Cyber Park Annex'), cands, [], T).size).toBe(0)
    expect(suggestedSubIds(row('m', 'Accenture Cyber Park', { parent_detachment_id: 'z' }), cands, [], T).size).toBe(0)
  })
})
