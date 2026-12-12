// lib/pagasa/__tests__/parse.test.ts
// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parsePagasa } from '../parse'

const read = (f: string) => readFileSync(join(__dirname, 'fixtures', f), 'utf8')
const NOW = '2026-06-22T00:00:00.000Z'

describe('parsePagasa', () => {
  it('returns quiet when no cyclone is active', () => {
    const s = parsePagasa(read('quiet.html'), NOW)
    expect(s.active).toBe(false)
    expect(s.signals).toEqual([])
  })
  it('extracts cyclone name + per-area signal levels when active', () => {
    const s = parsePagasa(read('active.html'), NOW)
    expect(s.active).toBe(true)
    expect(s.cyclone?.name).toBeTruthy()
    expect(s.signals.length).toBeGreaterThan(0)
    for (const sig of s.signals) {
      expect(sig.level).toBeGreaterThanOrEqual(1)
      expect(sig.level).toBeLessThanOrEqual(5)
      expect(typeof sig.province).toBe('string')
      expect(sig.province.trim().length).toBeGreaterThan(0)
    }
  })
})
