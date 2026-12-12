import { describe, expect, it } from 'vitest'
import {
  RECORD_LIST_MAX_ITEMS,
  RECORD_LIST_TTL_MS,
  detailPatternFor,
  isRecordListContext,
  pagerPosition,
  recordListClick,
  type RecordListContext,
} from '../record-pager'

const GM = '/dashboard/admin/deployment/guard-movement'
const a = `${GM}/aaa`
const b = `${GM}/bbb`
const c = `${GM}/ccc`
const NOW = 1_800_000_000_000

function click(clickedPath: string, pagePaths: string[], sourcePathname = GM, sourceSearch = '?status=open') {
  return recordListClick({ clickedPath, pagePaths, sourcePathname, sourceSearch, now: NOW })
}

describe('detailPatternFor', () => {
  it('matches only pages whose last segment is dynamic', () => {
    expect(detailPatternFor(a)).toBe(`${GM}/[id]`)
    expect(detailPatternFor(`${a}/`)).toBe(`${GM}/[id]`)
    expect(detailPatternFor(`${a}/print`)).toBeNull()
    expect(detailPatternFor(GM)).toBeNull()
    expect(detailPatternFor('/dashboard/admin/clients/detachments/new')).toBeNull()
    expect(detailPatternFor('/dashboard/nowhere/x')).toBeNull()
  })
})

describe('recordListClick', () => {
  it('records the same-kind links in on-screen order, deduped, with the list URL', () => {
    const d = click(b, [a, '/dashboard/admin/users', b, `${a}/print`, a, c])
    expect(d).toEqual({
      action: 'set',
      ctx: { pattern: `${GM}/[id]`, paths: [a, b, c], sourceHref: `${GM}?status=open`, savedAt: NOW },
    })
  })

  it('keeps the list for non-detail links and record-to-record moves', () => {
    expect(click('/dashboard/admin/users', [a, b])).toEqual({ action: 'keep' })
    expect(click(b, [a, b, c], a, '')).toEqual({ action: 'keep' })
  })

  it('clears it when a record is opened from a page with only one of its kind', () => {
    expect(click(a, [a, '/dashboard/admin/users'], '/dashboard/admin/discipline-cases')).toEqual({ action: 'clear' })
  })

  it('windows a huge list around the clicked row', () => {
    const many = Array.from({ length: RECORD_LIST_MAX_ITEMS + 100 }, (_, i) => `${GM}/r${i}`)
    const d = click(many[RECORD_LIST_MAX_ITEMS + 50], many)
    expect(d.action).toBe('set')
    if (d.action !== 'set') return
    expect(d.ctx.paths).toHaveLength(RECORD_LIST_MAX_ITEMS)
    expect(d.ctx.paths).toContain(many[RECORD_LIST_MAX_ITEMS + 50])
    expect(d.ctx.paths.at(-1)).toBe(many.at(-1))
  })
})

describe('pagerPosition', () => {
  const ctx: RecordListContext = { pattern: `${GM}/[id]`, paths: [a, b, c], sourceHref: `${GM}?status=open`, savedAt: NOW }

  it('gives position and neighbours', () => {
    expect(pagerPosition(ctx, b, NOW)).toEqual({ index: 1, total: 3, prevHref: a, nextHref: c, sourceHref: `${GM}?status=open` })
    expect(pagerPosition(ctx, a, NOW)?.prevHref).toBeNull()
    expect(pagerPosition(ctx, c, NOW)?.nextHref).toBeNull()
  })

  it('hides for a record not in the list, an expired list, or junk storage', () => {
    expect(pagerPosition(ctx, `${GM}/zzz`, NOW)).toBeNull()
    expect(pagerPosition(ctx, b, NOW + RECORD_LIST_TTL_MS + 1)).toBeNull()
    expect(pagerPosition(null, b, NOW)).toBeNull()
    expect(pagerPosition({ ...ctx, paths: ['https://evil.example/x'] } as RecordListContext, b, NOW)).toBeNull()
  })

  it('rejects any list or record link that could leave the app', () => {
    for (const href of ['//evil.example', '/\\evil.example/x', '/dashboard/\\x', 'https://evil.example', '/login', 'javascript:alert(1)']) {
      expect(isRecordListContext({ ...ctx, sourceHref: href })).toBe(false)
      expect(isRecordListContext({ ...ctx, paths: [a, href] })).toBe(false)
    }
    expect(isRecordListContext(ctx)).toBe(true)
  })
})
