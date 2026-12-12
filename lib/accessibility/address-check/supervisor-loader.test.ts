import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))

import { loadSupervisorAddressList, SUPERVISOR_LIST_MAX_PAGES, SUPERVISOR_LIST_PAGE, SUPERVISOR_LIST_UNAVAILABLE } from './supervisor-loader'

// The loader's own contract: it reads EVERY page of the SQL list (the API cuts one call at 1,000 rows) and hands the pick to the database.
const row = (n: number, total: number | null) => ({
  code: 'ok', live_since: '2027-01-01T00:00:00Z', waiting_count: null, total_count: total, scope_fingerprint: 42,
  report_id: `r-${n}`, employee_id: `e-${n}`, submitted_at: '2027-01-02T00:00:00Z', check_status: 'waiting',
}) as never

// an RPC double that serves `total` rows page by page, as the SQL function does (offset past the end = no rows)
function serve(total: number, dupeAt?: number) {
  return vi.fn(async (_fn: string, a: { p_limit: number; p_offset: number }) => {
    const rows: unknown[] = []
    for (let i = a.p_offset; i < Math.min(a.p_offset + a.p_limit, total); i++) rows.push(row(dupeAt !== undefined && i === dupeAt ? 0 : i, total))
    return { data: rows, error: null }
  })
}

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('loadSupervisorAddressList', () => {
  it('reads past the 1,000-row API cap: every page, in order, none missing (a 1,007-row list is not cut at 1,000)', async () => {
    const rpc = serve(1007)
    const r = await loadSupervisorAddressList({ rpc }, 'u1', 'waiting', null, { detachmentIds: null })
    expect('ok' in r && r.rows.length).toBe(1007)
    expect('ok' in r && r.rows[1006].id).toBe('r-1006')
    expect(rpc.mock.calls.map((c) => (c[1] as { p_offset: number }).p_offset)).toEqual([0, 500, 1000])
    expect(rpc.mock.calls.every((c) => (c[1] as { p_limit: number }).p_limit === SUPERVISOR_LIST_PAGE)).toBe(true)
  })

  it('a row shown on two pages (the list moved between calls) appears once', async () => {
    // 700 distinct rows, total 700; r-0 is served a second time at offset 600, so the list is 701 long
    const list = [...Array.from({ length: 600 }, (_, i) => i), 0, ...Array.from({ length: 100 }, (_, i) => 600 + i)]
    const rpc = vi.fn(async (_fn: string, a: { p_limit: number; p_offset: number }) => ({
      data: list.slice(a.p_offset, a.p_offset + a.p_limit).map((n) => row(n, 700)), error: null,
    }))
    const r = await loadSupervisorAddressList({ rpc }, 'u1', 'recent', null, { detachmentIds: null })
    expect('ok' in r && r.rows.filter((x) => x.id === 'r-0').length).toBe(1)
    expect('ok' in r && r.rows.length).toBe(700)
  })

  it('a row that leaves the list between page 1 and page 2 does not hide the row behind it: the read restarts and every row ends up read', async () => {
    // 501 waiting; after page 1 is served, r-0 is decided by a peer, so the last row slides to offset 499 and offset 500 is empty
    let live = Array.from({ length: 501 }, (_, i) => i)
    const rpc = vi.fn(async (_fn: string, a: { p_limit: number; p_offset: number }) => {
      const data = live.slice(a.p_offset, a.p_offset + a.p_limit).map((n) => row(n, live.length))
      if (a.p_offset === 0 && live.length === 501) live = live.slice(1) // decided right after page 1 was read (first pass only)
      return { data, error: null }
    })
    const r = await loadSupervisorAddressList({ rpc }, 'u1', 'waiting', null, { detachmentIds: null })
    expect('ok' in r && r.rows.some((x) => x.id === 'r-500')).toBe(true)
    expect('ok' in r && r.rows.length).toBe(500) // the re-read is a fresh pass: r-0 was decided, so it is gone and nothing else is lost
  })

  it('a list that stays short of its total after two re-reads is an error, never a silently cut list', async () => {
    const rpc = vi.fn(async (_fn: string, a: { p_limit: number; p_offset: number }) => ({
      data: a.p_offset === 0 ? Array.from({ length: SUPERVISOR_LIST_PAGE }, (_, i) => row(i, 600)) : [], error: null,
    }))
    const r = await loadSupervisorAddressList({ rpc }, 'u1', 'waiting', null, { detachmentIds: null })
    expect(r).toEqual({ error: SUPERVISOR_LIST_UNAVAILABLE })
    expect(rpc.mock.calls.filter((c) => (c[1] as { p_offset: number }).p_offset === 0)).toHaveLength(3)
  })

  it('a total that changes between pages invalidates the pass: the departed row cannot mask the report that slid under the page boundary', async () => {
    // 502 waiting; right after page 1 is read, r-0 is decided. Offset 500 now returns only the original 502nd report with total_count 501.
    let live = Array.from({ length: 502 }, (_, i) => i)
    const rpc = vi.fn(async (_fn: string, a: { p_limit: number; p_offset: number }) => {
      const data = live.slice(a.p_offset, a.p_offset + a.p_limit).map((n) => row(n, live.length))
      if (a.p_offset === 0 && live.length === 502) live = live.slice(1)
      return { data, error: null }
    })
    const r = await loadSupervisorAddressList({ rpc }, 'u1', 'waiting', null, { detachmentIds: null })
    expect('ok' in r && r.rows.some((x) => x.id === 'r-500')).toBe(true) // the original 501st report is read, never a 501-row list without it
    expect('ok' in r && r.rows.length).toBe(501)
  })

  it('one report leaving and another joining between pages keeps the total equal but changes the fingerprint: the mixed list is never returned', async () => {
    // 501 waiting (r-0..r-500). After page 1, r-0 is decided and r-501 is submitted: offset 500 now returns r-501 with total 501, so only the fingerprint tells the pass apart.
    let live = Array.from({ length: 501 }, (_, i) => i)
    const rpc = vi.fn(async (_fn: string, a: { p_limit: number; p_offset: number }) => {
      const data = live.slice(a.p_offset, a.p_offset + a.p_limit).map((n) => ({ ...(row(n, live.length) as object), scope_fingerprint: live.reduce((x, y) => x + y * 7 + 1, 0) }))
      if (a.p_offset === 0 && live[0] === 0) live = [...live.slice(1), 501] // first pass only
      return { data, error: null }
    })
    const r = await loadSupervisorAddressList({ rpc }, 'u1', 'waiting', null, { detachmentIds: null })
    const ids = 'ok' in r ? r.rows.map((x) => x.id) : []
    expect(ids).not.toContain('r-0') // the decided report is not shown beside the new one
    expect(ids).toContain('r-500')
    expect(ids).toContain('r-501')
    expect(ids).toHaveLength(501)
    expect(rpc.mock.calls.filter((c) => (c[1] as { p_offset: number }).p_offset === 0)).toHaveLength(2) // a fresh pass was read
  })

  it('a fingerprint that keeps changing on every pass is an error once the re-reads run out', async () => {
    let n = 0
    const rpc = vi.fn(async (_fn: string, a: { p_limit: number; p_offset: number }) => {
      const data = Array.from({ length: a.p_offset === 0 ? SUPERVISOR_LIST_PAGE : 1 }, (_, i) => ({ ...(row(a.p_offset + i, 501) as object), scope_fingerprint: ++n }))
      return { data, error: null }
    })
    expect(await loadSupervisorAddressList({ rpc }, 'u1', 'waiting', null, { detachmentIds: null })).toEqual({ error: SUPERVISOR_LIST_UNAVAILABLE })
  })

  it('a multi-page read whose pages carry no scope_fingerprint (a database still on the earlier revision) is an error, never trusted on the total alone', async () => {
    // same swap as above, but the rows come back without scope_fingerprint: two missing values must not count as equal
    let live = Array.from({ length: 501 }, (_, i) => i)
    const rpc = vi.fn(async (_fn: string, a: { p_limit: number; p_offset: number }) => {
      const data = live.slice(a.p_offset, a.p_offset + a.p_limit).map((n) => { const { scope_fingerprint: _f, ...old } = row(n, live.length) as Record<string, unknown>; return old })
      if (a.p_offset === 0 && live[0] === 0) live = [...live.slice(1), 501]
      return { data, error: null }
    })
    expect(await loadSupervisorAddressList({ rpc }, 'u1', 'waiting', null, { detachmentIds: null })).toEqual({ error: SUPERVISOR_LIST_UNAVAILABLE })
  })

  it('a multi-page read whose pages carry only the earlier revision\'s ids-only set_fingerprint is an error: it cannot see a scope change between pages', async () => {
    // the swap above, rows carry set_fingerprint (ids only, steady across pages) but no scope_fingerprint
    let live = Array.from({ length: 501 }, (_, i) => i)
    const rpc = vi.fn(async (_fn: string, a: { p_limit: number; p_offset: number }) => {
      const data = live.slice(a.p_offset, a.p_offset + a.p_limit).map((n) => { const { scope_fingerprint: _s, ...old } = row(n, live.length) as Record<string, unknown>; return { ...old, set_fingerprint: 42 } })
      if (a.p_offset === 0 && live[0] === 0) live = [...live.slice(1), 501]
      return { data, error: null }
    })
    expect(await loadSupervisorAddressList({ rpc }, 'u1', 'recent', null, { detachmentIds: null })).toEqual({ error: SUPERVISOR_LIST_UNAVAILABLE })
  })

  it('an exact multiple of the page size stops on the total, with no extra call', async () => {
    const rpc = serve(1000)
    await loadSupervisorAddressList({ rpc }, 'u1', 'waiting', null, { detachmentIds: null })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('passes the pick, the preview and the paging to the database; null stays null (no narrowing)', async () => {
    const rpc = serve(1)
    await loadSupervisorAddressList({ rpc }, 'u1', 'waiting', 'sup-1', { detachmentIds: ['dA'] })
    await loadSupervisorAddressList({ rpc }, 'u1', 'waiting', null, { detachmentIds: null })
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_actor: 'u1', p_view: 'waiting', p_preview_employee: 'sup-1', p_detachments: ['dA'], p_limit: SUPERVISOR_LIST_PAGE, p_offset: 0 })
    expect(rpc.mock.calls[1][1]).toMatchObject({ p_preview_employee: null, p_detachments: null })
  })

  it('the count view is one call, unpaged, with the pick', async () => {
    const rpc = vi.fn(async () => ({ data: [{ code: 'ok', live_since: null, waiting_count: 3, total_count: null }], error: null }))
    const r = await loadSupervisorAddressList({ rpc }, 'u1', 'count', null, { detachmentIds: ['dA'] })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0]).toEqual(['accessibility_address_supervisor_list', expect.objectContaining({ p_view: 'count', p_limit: null, p_detachments: ['dA'] })])
    expect('ok' in r && r.waitingCount).toBe(3)
  })

  it('a list that never ends fails after the page cap instead of showing a silently cut list', async () => {
    const rpc = vi.fn(async (_fn: string, a: { p_offset: number }) => ({
      data: Array.from({ length: SUPERVISOR_LIST_PAGE }, (_, i) => row(a.p_offset + i, 1_000_000)), error: null,
    }))
    const r = await loadSupervisorAddressList({ rpc }, 'u1', 'waiting', null, { detachmentIds: null })
    expect(r).toEqual({ error: SUPERVISOR_LIST_UNAVAILABLE })
    expect(rpc).toHaveBeenCalledTimes(SUPERVISOR_LIST_MAX_PAGES)
  })

  it('a failed later page is an error, never a short list', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({ data: Array.from({ length: SUPERVISOR_LIST_PAGE }, (_, i) => row(i, 900)), error: null })
      .mockResolvedValueOnce({ data: null, error: { code: '57014' } })
    expect(await loadSupervisorAddressList({ rpc }, 'u1', 'waiting', null, { detachmentIds: null })).toEqual({ error: SUPERVISOR_LIST_UNAVAILABLE })
  })

  it('a refusal on the first page ends the read at once (not_live -> notLive)', async () => {
    const rpc = vi.fn(async () => ({ data: [{ code: 'not_live' }], error: null }))
    expect(await loadSupervisorAddressList({ rpc }, 'u1', 'waiting', null, { detachmentIds: null })).toEqual({ notLive: true })
    expect(rpc).toHaveBeenCalledTimes(1)
  })
})
