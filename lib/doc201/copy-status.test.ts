import { describe, expect, it, vi } from 'vitest'
import {
  COPY_STATUS_EXPORT_PAGE, COPY_STATUS_PAGE, loadAllCopyStatus, loadCopyStatus, loadCopyStatusForGuards, loadCopyStatusList, loadCopyStatusSnapshot, loadHardCopyCountsByDetachment, loadHardCopyOverview, loadPromiseDeliveryState,
} from '@/lib/doc201/copy-status'

const rows = (n: number, tag = 'r') => Array.from({ length: n }, (_, i) => ({ employee_id: `${tag}${i}` }))
const client = (impl: (fn: string, args: Record<string, unknown>) => { data?: unknown; error?: unknown }) => {
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => ({ data: null, error: null, ...impl(fn, args) }))
  return { rpc }
}

describe('loadCopyStatus', () => {
  it('maps the arguments onto the RPC parameters (null defaults, today passed through)', async () => {
    const c = client(() => ({ data: rows(1) }))
    await loadCopyStatus(c, { today: '2026-11-09', employeeIds: ['e1'], filter: 'hard_missing' })
    expect(c.rpc).toHaveBeenCalledWith('doc201_copy_status', {
      p_today: '2026-11-09', p_detachment_id: null, p_employee_ids: ['e1'], p_filter: 'hard_missing', p_sort: null,
      p_limit: COPY_STATUS_PAGE, p_offset: 0,
    })
  })

  it('throws the RPC error instead of returning []', async () => {
    const boom = { code: 'XX000', message: 'rpc failed' }
    const c = client(() => ({ error: boom }))
    await expect(loadCopyStatus(c, { today: '2026-11-09' })).rejects.toBe(boom)
  })
})

describe('loadCopyStatusSnapshot (#1894)', () => {
  it('makes exactly ONE rpc call with the snapshot arguments (no limit / offset / sort / employee ids) and returns the array as is', async () => {
    const data = rows(2500) // more than one 1000-row page: still one call
    const c = client(() => ({ data }))
    const out = await loadCopyStatusSnapshot(c, { today: '2026-11-09', detachmentId: 'd1', filter: 'hard_missing' })
    expect(c.rpc).toHaveBeenCalledTimes(1)
    expect(c.rpc).toHaveBeenCalledWith('doc201_copy_status_snapshot', { p_today: '2026-11-09', p_detachment_id: 'd1', p_filter: 'hard_missing' })
    expect(out).toBe(data)
  })
  it('null defaults for the optional arguments; an empty array is a valid (empty) snapshot', async () => {
    const c = client(() => ({ data: [] }))
    expect(await loadCopyStatusSnapshot(c, { today: '2026-11-09' })).toEqual([])
    expect(c.rpc).toHaveBeenCalledWith('doc201_copy_status_snapshot', { p_today: '2026-11-09', p_detachment_id: null, p_filter: null })
  })
  it('throws the RPC error instead of returning []', async () => {
    const boom = { code: '57014', message: 'statement timeout' }
    await expect(loadCopyStatusSnapshot(client(() => ({ error: boom })), { today: 'd' })).rejects.toBe(boom)
  })
  it('fails closed when the payload is not an array (null, an object, a string)', async () => {
    for (const data of [null, { rows: [] }, '[]']) {
      await expect(loadCopyStatusSnapshot(client(() => ({ data })), { today: 'd' })).rejects.toThrow('expected a JSON array')
    }
  })
})

describe('loadCopyStatusList (#3381)', () => {
  it('makes exactly ONE rpc call to the narrow list RPC (never the full snapshot) with the snapshot arguments and returns the array as is', async () => {
    const data = rows(2500)
    const c = client(() => ({ data }))
    const out = await loadCopyStatusList(c, { today: '2026-11-09', detachmentId: 'd1', filter: 'hard_missing' })
    expect(c.rpc).toHaveBeenCalledTimes(1)
    expect(c.rpc).toHaveBeenCalledWith('doc201_copy_status_list', { p_today: '2026-11-09', p_detachment_id: 'd1', p_filter: 'hard_missing' })
    expect(out).toBe(data)
  })
  it('null defaults for the optional arguments', async () => {
    const c = client(() => ({ data: [] }))
    expect(await loadCopyStatusList(c, { today: '2026-11-09' })).toEqual([])
    expect(c.rpc).toHaveBeenCalledWith('doc201_copy_status_list', { p_today: '2026-11-09', p_detachment_id: null, p_filter: null })
  })
  it('fails closed: an RPC error throws, and a payload that is not an array throws (never an empty list)', async () => {
    const boom = { code: '57014', message: 'statement timeout' }
    await expect(loadCopyStatusList(client(() => ({ error: boom })), { today: 'd' })).rejects.toBe(boom)
    for (const data of [null, { rows: [] }, '[]']) {
      await expect(loadCopyStatusList(client(() => ({ data })), { today: 'd' })).rejects.toThrow('expected a JSON array')
    }
  })
})

describe('loadAllCopyStatus', () => {
  it('pages with an increasing offset and stops on the first short page', async () => {
    const pages = [rows(COPY_STATUS_PAGE, 'a'), rows(COPY_STATUS_PAGE, 'b'), rows(7, 'c')]
    const c = client((_fn, args) => ({ data: pages[(args.p_offset as number) / COPY_STATUS_PAGE] }))
    const out = await loadAllCopyStatus(c, { today: '2026-11-09' })
    expect(out).toHaveLength(COPY_STATUS_PAGE * 2 + 7)
    expect(c.rpc.mock.calls.map((x) => x[1].p_offset)).toEqual([0, COPY_STATUS_PAGE, COPY_STATUS_PAGE * 2])
  })

  it('a first short page is one call; an exact multiple of the page size costs one extra (empty) call', async () => {
    const short = client(() => ({ data: rows(3) }))
    expect(await loadAllCopyStatus(short, { today: 'd' })).toHaveLength(3)
    expect(short.rpc).toHaveBeenCalledTimes(1)

    const exact = client((_fn, args) => ({ data: args.p_offset === 0 ? rows(COPY_STATUS_PAGE) : [] }))
    expect(await loadAllCopyStatus(exact, { today: 'd' })).toHaveLength(COPY_STATUS_PAGE)
    expect(exact.rpc).toHaveBeenCalledTimes(2)
  })

  it('the export page size (1000, the RPC cap) is sent as p_limit and stops on the first short page', async () => {
    const pages = [rows(COPY_STATUS_EXPORT_PAGE, 'a'), rows(250, 'b')]
    const c = client((_fn, args) => ({ data: pages[(args.p_offset as number) / COPY_STATUS_EXPORT_PAGE] }))
    const out = await loadAllCopyStatus(c, { today: 'd' }, COPY_STATUS_EXPORT_PAGE)
    expect(out).toHaveLength(COPY_STATUS_EXPORT_PAGE + 250)
    expect(c.rpc.mock.calls.map((x) => [x[1].p_limit, x[1].p_offset])).toEqual([[1000, 0], [1000, 1000]])
  })

  it('a 100-row projection is ONE call at the export size (ten times fewer than the default page)', async () => {
    const c = client(() => ({ data: rows(100) }))
    expect(await loadAllCopyStatus(c, { today: 'd' }, COPY_STATUS_EXPORT_PAGE)).toHaveLength(100)
    expect(c.rpc).toHaveBeenCalledTimes(1)
  })

  it('the default page size stays 100 and a size outside the RPC range (1..1000) is refused before any call', async () => {
    const c = client(() => ({ data: rows(1) }))
    await loadAllCopyStatus(c, { today: 'd' })
    expect(c.rpc.mock.calls[0][1].p_limit).toBe(COPY_STATUS_PAGE)
    for (const bad of [0, 1001, 1.5, Number.NaN]) await expect(loadAllCopyStatus(c, { today: 'd' }, bad)).rejects.toThrow(RangeError)
    expect(c.rpc).toHaveBeenCalledTimes(1)
  })

  it('an error on a later page throws rather than returning the partial rows', async () => {
    const c = client((_fn, args) => (args.p_offset === 0 ? { data: rows(COPY_STATUS_PAGE) } : { error: new Error('page 2 failed') }))
    await expect(loadAllCopyStatus(c, { today: 'd' })).rejects.toThrow('page 2 failed')
  })
})

describe('loadCopyStatusForGuards', () => {
  it('passes the (de-duplicated) ids and today through, in chunks of 50', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `g${i}`)
    const c = client(() => ({ data: rows(1) }))
    const out = await loadCopyStatusForGuards(c, [...ids, 'g0', 'g1'], '2026-11-09')
    expect(c.rpc.mock.calls.map((x) => (x[1].p_employee_ids as string[]).length)).toEqual([50, 50, 20])
    expect(c.rpc.mock.calls.every((x) => x[1].p_today === '2026-11-09')).toBe(true)
    expect((c.rpc.mock.calls[2][1].p_employee_ids as string[])[19]).toBe('g119')
    expect(out).toHaveLength(3)
  })

  it('no guards = no RPC call', async () => {
    const c = client(() => ({ data: rows(1) }))
    expect(await loadCopyStatusForGuards(c, [], 'd')).toEqual([])
    expect(c.rpc).not.toHaveBeenCalled()
  })

  it('a failed chunk throws (the caller then hides badges) instead of returning the rows read so far', async () => {
    const c = client((_fn, args) => ((args.p_employee_ids as string[])[0] === 'g50' ? { error: new Error('chunk failed') } : { data: rows(1) }))
    const ids = Array.from({ length: 60 }, (_, i) => `g${i}`)
    await expect(loadCopyStatusForGuards(c, ids, 'd')).rejects.toThrow('chunk failed')
  })
})

describe('loadHardCopyCountsByDetachment (R1-B5, #1765)', () => {
  const JSON_FN = 'doc201_hard_copy_counts_by_detachment_json'
  const TABLE_FN = 'doc201_hard_copy_counts_by_detachment'
  const group = (i: number) => ({
    detachment_id: `d${String(i).padStart(4, '0')}`, doc_key: 'security_license', lane: 'current', hard_missing: '1', promised: 0, overdue: 0, with_supervisor: 0,
  })
  // a PostgREST-like client: the JSON function answers with `json`; the table function pages (an awaited call without .range() is cut at the 1,000-row API cap)
  const pg = (all: unknown[], json: { data?: unknown; error?: unknown }) => {
    const ranges: Array<[number, number]> = []
    const calls: string[] = []
    const rpc = vi.fn((fn: string) => {
      calls.push(fn)
      if (fn === JSON_FN) return Promise.resolve({ data: null, error: null, ...json })
      const b: any = {
        order: () => b,
        range: async (from: number, to: number) => { ranges.push([from, to]); return { data: all.slice(from, Math.min(to, from + 999) + 1), error: null, status: 200 } },
        then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: all.slice(0, 1000), error: null, status: 200 }).then(ok),
      }
      return b
    })
    return { rpc, ranges, calls }
  }
  const missing = (code: string) => ({ error: { code, message: 'Could not find the function' } })

  it('reads every group through ONE json call: 1,680 groups, no paging, rows mapped to numbers', async () => {
    const all = Array.from({ length: 1680 }, (_, i) => group(i))
    const c = pg(all, { data: all })
    const out = await loadHardCopyCountsByDetachment(c, '2026-11-09')
    expect(c.calls).toEqual([JSON_FN])
    expect(c.rpc).toHaveBeenCalledWith(JSON_FN, { p_today: '2026-11-09' })
    expect(c.ranges).toEqual([])
    expect(out).toHaveLength(1680)
    expect(out[1679]).toEqual({ detachment_id: 'd1679', doc_key: 'security_license', lane: 'current', hard_missing: 1, promised: 0, overdue: 0, with_supervisor: 0 })
  })

  it('an empty json array is "no groups", not an error', async () => {
    expect(await loadHardCopyCountsByDetachment(pg([], { data: [] }), 'd')).toEqual([])
  })

  it.each(['PGRST202', '42883'])('falls back to paging the table function when the json rpc is not deployed (%s): 1,008 groups all reach the totals', async (code) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const c = pg(Array.from({ length: 1008 }, (_, i) => group(i)), missing(code))
    const out = await loadHardCopyCountsByDetachment(c, '2026-11-09')
    expect(c.calls[0]).toBe(JSON_FN)
    expect(c.calls.slice(1).every((fn) => fn === TABLE_FN)).toBe(true)
    expect(out).toHaveLength(1008)
    expect(c.ranges).toEqual([[0, 999], [1000, 1999]])
    expect(out[1007]).toMatchObject({ detachment_id: 'd1007', hard_missing: 1 })
    expect(warn).toHaveBeenCalledWith('[doc201] counts json rpc not deployed, paging the table function', { code })   // constant message (h14)
    warn.mockRestore()
  })

  it('any other json error is not swallowed: it throws (carrying its code) and the table function is never read', async () => {
    const c = pg([group(1)], { error: { code: '42501', message: 'permission denied for function' } })
    await expect(loadHardCopyCountsByDetachment(c, 'd')).rejects.toMatchObject({ message: 'permission denied for function', code: '42501' })
    expect(c.calls).toEqual([JSON_FN])
  })

  it('a non-array answer throws instead of reading as zero groups', async () => {
    await expect(loadHardCopyCountsByDetachment(pg([], { data: null }), 'd')).rejects.toThrow('non-array')
  })

  it('an error on a fallback page throws instead of returning the groups read so far', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rpc = vi.fn((fn: string) => {
      if (fn === JSON_FN) return Promise.resolve({ data: null, error: { code: 'PGRST202', message: 'missing' } })
      const b: any = { order: () => b, range: async () => ({ data: null, error: { code: 'XX000', message: 'boom' }, status: 500 }) }
      return b
    })
    await expect(loadHardCopyCountsByDetachment({ rpc }, 'd')).rejects.toThrow('boom')
    vi.restoreAllMocks()
  })
})

describe('loadHardCopyOverview (#2064)', () => {
  const OV_FN = 'doc201_hard_copy_overview_json'
  const JSON_FN = 'doc201_hard_copy_counts_by_detachment_json'
  const COUNT_FN = 'doc201_copy_status_count'
  const grp = { detachment_id: 'd1', doc_key: 'nbi_clearance', lane: 'current', hard_missing: '4', promised: 0, overdue: '2', with_supervisor: 0 }
  const mapped = { detachment_id: 'd1', doc_key: 'nbi_clearance', lane: 'current', hard_missing: 4, promised: 0, overdue: 2, with_supervisor: 0 }
  const rpcOf = (answers: Record<string, { data?: unknown; error?: unknown }>) => {
    const calls: string[] = []
    const rpc = vi.fn((fn: string) => { calls.push(fn); return Promise.resolve({ data: null, error: null, ...(answers[fn] ?? {}) }) })
    return { rpc, calls }
  }

  it('one rpc answers both parts: counts mapped to numbers, the total as given', async () => {
    const c = rpcOf({ [OV_FN]: { data: { counts: [grp], past_due_total: 12 } } })
    expect(await loadHardCopyOverview(c, '2026-11-09')).toEqual({ counts: [mapped], pastDue: 12 })
    expect(c.calls).toEqual([OV_FN])
    expect(c.rpc).toHaveBeenCalledWith(OV_FN, { p_today: '2026-11-09' })
  })

  it('a real 0 total is 0 and an empty counts array is "no groups"', async () => {
    const c = rpcOf({ [OV_FN]: { data: { counts: [], past_due_total: 0 } } })
    expect(await loadHardCopyOverview(c, 'd')).toEqual({ counts: [], pastDue: 0 })
  })

  it.each(['PGRST202', '42883'])('falls back to the two older reads when the overview rpc is not deployed (%s) and still returns both parts', async (code) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const c = rpcOf({ [OV_FN]: { error: { code, message: 'missing' } }, [JSON_FN]: { data: [grp] }, [COUNT_FN]: { data: 7 } })
    expect(await loadHardCopyOverview(c, '2026-11-09')).toEqual({ counts: [mapped], pastDue: 7 })
    expect(c.calls[0]).toBe(OV_FN)
    expect(c.calls.slice(1).sort()).toEqual([COUNT_FN, JSON_FN].sort())
    expect(c.rpc).toHaveBeenCalledWith(COUNT_FN, { p_today: '2026-11-09', p_detachment_id: null, p_employee_ids: null, p_filter: 'promise_overdue' })
    expect(warn).toHaveBeenCalledWith('[doc201] overview json rpc not deployed, reading counts and past-due total separately', { code })   // constant message (h14)
    warn.mockRestore()
  })

  it('in the fallback a failed past-due read leaves pastDue null (never 0) while the counts survive', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const c = rpcOf({ [OV_FN]: { error: { code: 'PGRST202', message: 'missing' } }, [JSON_FN]: { data: [grp] }, [COUNT_FN]: { error: { code: '57014', message: 'timeout' } } })
    expect(await loadHardCopyOverview(c, 'd')).toEqual({ counts: [mapped], pastDue: null })
    err.mockRestore()
    vi.restoreAllMocks()
  })

  it('a non-array counts throws instead of reading as no groups; so does a non-object answer', async () => {
    await expect(loadHardCopyOverview(rpcOf({ [OV_FN]: { data: { counts: null, past_due_total: 1 } } }), 'd')).rejects.toThrow('malformed')
    await expect(loadHardCopyOverview(rpcOf({ [OV_FN]: { data: [] } }), 'd')).rejects.toThrow('malformed')
    await expect(loadHardCopyOverview(rpcOf({ [OV_FN]: { data: null } }), 'd')).rejects.toThrow('malformed')
  })

  it('a total that is not a number gives pastDue null with the counts intact (never 0)', async () => {
    for (const bad of [null, undefined, '12', Number.NaN]) {
      const c = rpcOf({ [OV_FN]: { data: { counts: [grp], past_due_total: bad } } })
      expect(await loadHardCopyOverview(c, 'd')).toEqual({ counts: [mapped], pastDue: null })
    }
  })

  it('any other error throws (carrying its code) and the older reads are never tried', async () => {
    const c = rpcOf({ [OV_FN]: { error: { code: '42501', message: 'permission denied for function' } } })
    await expect(loadHardCopyOverview(c, 'd')).rejects.toMatchObject({ code: '42501' })
    expect(c.calls).toEqual([OV_FN])
  })
})

describe('loadPromiseDeliveryState (R1-F1)', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${String(i).padStart(4, '0')}`)
  // 6 notice rows per promise, the whole response cut at the 1,000-row API cap like PostgREST does
  const delivery = (perPromise: number) => {
    const rpc = vi.fn(async (_fn: string, args: { p_promise_ids: string[] }) => {
      const all = args.p_promise_ids.flatMap((p) => Array.from({ length: perPromise }, (_, k) => ({ promise_id: p, channel: 'in_app', kind: `k${k}`, state: 'sent', sent_at: null, attempts: 1 })))
      return { data: all.slice(0, 1000), error: null }
    })
    return { rpc }
  }

  it('every promise gets its delivery state even when a chunk would exceed 1,000 rows', async () => {
    const c = delivery(11)   // 100 ids x 11 rows = 1,100 > cap per chunk
    const out = await loadPromiseDeliveryState(c, ids(250))
    expect(out.size).toBe(250)
    expect(out.get('p0249')?.attempts).toBe(1)
    expect(c.rpc.mock.calls.every((x) => (x[1].p_promise_ids as string[]).length <= 100)).toBe(true)
  })

  it('not deployed (42883): degrades to no delivery information', async () => {
    const rpc = vi.fn(async () => ({ data: null, error: { code: '42883' } }))
    expect((await loadPromiseDeliveryState({ rpc }, ids(3))).size).toBe(0)
  })

  it('a real error throws', async () => {
    const rpc = vi.fn(async () => ({ data: null, error: new Error('nope') }))
    await expect(loadPromiseDeliveryState({ rpc }, ids(3))).rejects.toThrow('nope')
  })
})
