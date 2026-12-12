import { describe, expect, it } from 'vitest'
import {
  PRINT_BATCH_PATH, PRINT_BATCH_URL_ID_CAP, parsePrintBatchParams, printBatchUrl,
} from '../print-batch-url'
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'

const FILTER: SerializedFilter = { type: 'all', det: null, q: 'dela cruz & co', pending_from: '2026-10-09', pending_to: '' }
const ids = (n: number) => Array.from({ length: n }, (_, i) => `id-${i}`)
const search = (url: string) => Object.fromEntries(new URL(url, 'http://x').searchParams)

describe('printBatchUrl', () => {
  it('ids mode → ?ids=a,b on the print-batch route', () => {
    expect(printBatchUrl({ mode: 'ids', ids: ['a', 'b'] }))
      .toEqual({ ok: true, url: '/dashboard/admin/deployment/guard-movement/print-batch?ids=a,b' })
    expect(PRINT_BATCH_PATH).toBe('/dashboard/admin/deployment/guard-movement/print-batch')
  })

  it('ids mode de-duplicates and refuses an empty selection', () => {
    expect(printBatchUrl({ mode: 'ids', ids: ['a', 'a', 'b'] })).toEqual({ ok: true, url: `${PRINT_BATCH_PATH}?ids=a,b` })
    expect(printBatchUrl({ mode: 'ids', ids: [] }).ok).toBe(false)
  })

  it('filter mode → ?filter=<encoded JSON>, plus &excluded=<ids> only when any', () => {
    const r = printBatchUrl({ mode: 'filter', filter: FILTER, excludedIds: [] })
    expect(r).toEqual({ ok: true, url: `${PRINT_BATCH_PATH}?filter=${encodeURIComponent(JSON.stringify(FILTER))}` })
    const r2 = printBatchUrl({ mode: 'filter', filter: FILTER, excludedIds: ['x1', 'x2'] })
    expect(r2.ok && r2.url).toBe(`${PRINT_BATCH_PATH}?filter=${encodeURIComponent(JSON.stringify(FILTER))}&excluded=x1,x2`)
    if (r2.ok) expect(JSON.parse(search(r2.url).filter)).toEqual(FILTER)   // the & inside q survived the encoding
  })

  it('exactly 100 ids / excluded ids are accepted', () => {
    expect(PRINT_BATCH_URL_ID_CAP).toBe(100)
    expect(printBatchUrl({ mode: 'ids', ids: ids(100) }).ok).toBe(true)
    expect(printBatchUrl({ mode: 'filter', filter: FILTER, excludedIds: ids(100) }).ok).toBe(true)
  })

  it('more than 100 ticked ids is refused with the count', () => {
    expect(printBatchUrl({ mode: 'ids', ids: ids(101) })).toEqual({
      ok: false,
      error: 'Too many rows ticked to print at once (101). Untick some, or use "Select all matching".',
    })
  })

  it('more than 100 excluded ids is refused (select-all minus 101 unticked)', () => {
    const r = printBatchUrl({ mode: 'filter', filter: FILTER, excludedIds: ids(101) })
    expect(r).toEqual({ ok: false, error: 'Too many rows unticked to print at once (101). Narrow the filter instead.' })
  })
})

describe('parsePrintBatchParams (inverse)', () => {
  it('round-trips both modes', () => {
    const a = printBatchUrl({ mode: 'ids', ids: ['a', 'b'] })
    expect(a.ok && parsePrintBatchParams(search(a.url))).toEqual({ ok: true, selection: { mode: 'ids', ids: ['a', 'b'] } })
    const f = printBatchUrl({ mode: 'filter', filter: FILTER, excludedIds: ['x1'] })
    expect(f.ok && parsePrintBatchParams(search(f.url)))
      .toEqual({ ok: true, selection: { mode: 'filter', filter: FILTER, excludedIds: ['x1'] } })
  })

  it('rejects: nothing, both modes, repeated params, bad JSON, non-object filter', () => {
    expect(parsePrintBatchParams({}).ok).toBe(false)
    expect(parsePrintBatchParams({ ids: 'a', filter: '{}' }).ok).toBe(false)
    expect(parsePrintBatchParams({ ids: 'a', excluded: 'b' }).ok).toBe(false)
    expect(parsePrintBatchParams({ ids: ['a', 'b'] }).ok).toBe(false)
    expect(parsePrintBatchParams({ filter: '{nope' }).ok).toBe(false)
    expect(parsePrintBatchParams({ filter: '[1]' }).ok).toBe(false)
    expect(parsePrintBatchParams({ filter: 'null' }).ok).toBe(false)
    expect(parsePrintBatchParams({ ids: '' }).ok).toBe(false)
  })

  it('applies the URL cap to ids and to excluded', () => {
    expect(parsePrintBatchParams({ ids: ids(100).join(',') }).ok).toBe(true)
    expect(parsePrintBatchParams({ ids: ids(101).join(',') }).ok).toBe(false)
    expect(parsePrintBatchParams({ filter: '{}', excluded: ids(100).join(',') }).ok).toBe(true)
    expect(parsePrintBatchParams({ filter: '{}', excluded: ids(101).join(',') }).ok).toBe(false)
  })
})
