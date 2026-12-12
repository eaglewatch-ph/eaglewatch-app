import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { CHECK_CASES, serverRows, compareCases, checkPageUrl } from '../check-cases'

const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./pht-datetime.fixtures.json', import.meta.url)), 'utf8')) as { cases: { id: string; expected: string }[] }
const hdr = (o: Record<string, string>) => ({ get: (n: string) => o[n.toLowerCase()] ?? null })

describe('check cases', () => {
  it('every check case is a fixture case and the server prints the fixture text', () => {
    const want = new Map(fixture.cases.map((c) => [c.id, c.expected]))
    for (const r of serverRows()) expect([r.id, r.server]).toEqual([r.id, want.get(r.id)])
    expect(CHECK_CASES.length).toBeGreaterThanOrEqual(9 * 4)
  })
  it('compareCases: equal → ok; differ → not ok with both strings; missing → not ok', () => {
    const server = [{ id: 'a', server: 'X' }, { id: 'b', server: 'Y' }, { id: 'c', server: 'Z' }]
    expect(compareCases(server, { a: 'X', b: 'Y at' })).toEqual([
      { id: 'a', ok: true, server: 'X', browser: 'X' },
      { id: 'b', ok: false, server: 'Y', browser: 'Y at' },
      { id: 'c', ok: false, server: 'Z', browser: null },
    ])
  })
  it('checkPageUrl: forwarded host + proto; rejects a malformed host', () => {
    expect(checkPageUrl(hdr({ 'x-forwarded-host': 'ewiapp.eaglewatch.ph', 'x-forwarded-proto': 'https' }))).toBe('https://ewiapp.eaglewatch.ph/dashboard/admin/health/datetime')
    expect(checkPageUrl(hdr({ host: 'localhost:4000' }))).toBe('http://localhost:4000/dashboard/admin/health/datetime')
    expect(checkPageUrl(hdr({ host: 'evil.com/<script>' }))).toBe('/dashboard/admin/health/datetime')
  })
  it('checkPageUrl: a missing or empty host gives the relative path (no QR is drawn for it)', () => {
    expect(checkPageUrl(hdr({}))).toBe('/dashboard/admin/health/datetime')
    expect(checkPageUrl(hdr({ host: '' }))).toBe('/dashboard/admin/health/datetime')
    expect(checkPageUrl(hdr({ 'x-forwarded-host': '  ', host: '' }))).toBe('/dashboard/admin/health/datetime')
  })
  it('checkPageUrl: a hostile x-forwarded-proto is normalised to https (only "http" passes through)', () => {
    for (const proto of ['javascript', 'javascript:alert(1)//', 'ftp', 'HTTP\r\nX: y', '']) {
      expect(checkPageUrl(hdr({ 'x-forwarded-host': 'ewiapp.eaglewatch.ph', 'x-forwarded-proto': proto }))).toBe('https://ewiapp.eaglewatch.ph/dashboard/admin/health/datetime')
    }
    expect(checkPageUrl(hdr({ 'x-forwarded-host': 'ewiapp.eaglewatch.ph', 'x-forwarded-proto': 'https, http' }))).toBe('https://ewiapp.eaglewatch.ph/dashboard/admin/health/datetime')
    expect(checkPageUrl(hdr({ host: 'localhost:4000', 'x-forwarded-proto': 'javascript' }))).toBe('https://localhost:4000/dashboard/admin/health/datetime')
  })
})
