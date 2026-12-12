import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { describe, it, expect } from 'vitest'

// lint:utc-today scans scripts/ as well as the app: a script that stamps a file name or picks a "today"
// default from the UTC date is a day behind for eight hours of every Manila day (the guide PDF renderer
// shipped that way). `--list` prints exactly the files the guard would scan.
const listed = execFileSync('node', [path.join(__dirname, '..', 'check-utc-today.mjs'), '--list'], {
  cwd: path.join(__dirname, '..', '..'),
  encoding: 'utf8',
}).split('\n')

describe('check-utc-today scan roots', () => {
  it('scans the app roots', () => {
    expect(listed.some((f) => f.startsWith('lib/datetime/'))).toBe(true)
    expect(listed.some((f) => f.startsWith('app/'))).toBe(true)
  })

  it('scans scripts/ (.mjs and .ts) but not test folders', () => {
    expect(listed).toContain('scripts/guides/render-guide-pdfs.mjs')
    expect(listed).toContain('scripts/perf/lighthouse-baseline.mjs')
    expect(listed.some((f) => /^scripts\/.*\.ts$/.test(f))).toBe(true)
    expect(listed.some((f) => f.includes('__tests__'))).toBe(false)
  })
})
