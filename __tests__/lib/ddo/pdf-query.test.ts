import { describe, it, expect } from 'vitest'
import { parseDdoPdfQuery, ddoPdfFilename } from '@/lib/ddo/pdf/query'

const sp = (q: string) => new URLSearchParams(q)

describe('parseDdoPdfQuery', () => {
  it('parses ?ids=a,b,c into a trimmed, de-duped, non-empty list', () => {
    expect(parseDdoPdfQuery(sp('ids=a, b ,a,,c'))).toEqual({ kind: 'ids', ids: ['a', 'b', 'c'] })
  })
  it('parses a single ?id= as ids', () => {
    expect(parseDdoPdfQuery(sp('id=x'))).toEqual({ kind: 'ids', ids: ['x'] })
  })
  it('merges ?id= and ?ids= (id first), preserving order + de-duping', () => {
    expect(parseDdoPdfQuery(sp('id=x&ids=y,x,z'))).toEqual({ kind: 'ids', ids: ['x', 'y', 'z'] })
  })
  it('parses ?client= into a client query (trimmed)', () => {
    expect(parseDdoPdfQuery(sp('client=  ACME '))).toEqual({ kind: 'client', client: 'ACME' })
  })
  it('prefers ids when both ids and client are present', () => {
    expect(parseDdoPdfQuery(sp('ids=a&client=ACME'))).toEqual({ kind: 'ids', ids: ['a'] })
  })
  it('returns none when nothing usable is present', () => {
    expect(parseDdoPdfQuery(sp('client=%20%20'))).toEqual({ kind: 'none' })
    expect(parseDdoPdfQuery(sp(''))).toEqual({ kind: 'none' })
  })
})

describe('ddoPdfFilename', () => {
  it('single → DDO-<ddoNo>.pdf with unsafe chars stripped', () => {
    expect(ddoPdfFilename({ kind: 'single', ddoNo: '2026-06-24-1', today: '2026-06-26' })).toBe('DDO-2026-06-24-1.pdf')
    expect(ddoPdfFilename({ kind: 'single', ddoNo: 'A/B"C', today: '2026-06-26' })).toBe('DDO-A-B-C.pdf')
  })
  it('batch → Duty-Detail-Orders-<today>.pdf', () => {
    expect(ddoPdfFilename({ kind: 'batch', today: '2026-06-26' })).toBe('Duty-Detail-Orders-2026-06-26.pdf')
  })
  it('client → DDO-<clientName>-<today>.pdf with spaces/unsafe chars collapsed', () => {
    expect(ddoPdfFilename({ kind: 'client', clientName: 'ACME Foods, Inc.', today: '2026-06-26' }))
      .toBe('DDO-ACME-Foods-Inc-2026-06-26.pdf')
  })
  it('client with no resolvable name falls back to a generic label', () => {
    expect(ddoPdfFilename({ kind: 'client', clientName: '', today: '2026-06-26' }))
      .toBe('DDO-client-bundle-2026-06-26.pdf')
  })
})
