// Static guard (201 licence follow-ups): no app code writes employees.license_expiry_date directly. After this change the only
// writers of the column are the four SECURITY DEFINER functions (doc201_manual_record_write, doc201_manual_license_write,
// doc201_apply_renewal, doc201_apply_import_writes), so every change carries its compare-and-swap and its 'Edited by hand' /
// renewal history event. A direct `.update({ license_expiry_date ...})` (or upsert) skips both.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../..')
const SCAN_DIRS = ['app', 'lib', 'components']
const SKIP_DIRS = new Set(['node_modules', '.next', '__tests__', '.worktrees', 'dist', 'coverage'])
const CODE_FILE = /\.(ts|tsx)$/
const TEST_FILE = /\.(test|spec)\.(ts|tsx)$/

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length))
}

// An object literal passed straight to `.update(` / `.upsert(` that names the column. (A payload built elsewhere and passed by
// variable is not visible to a text scan; review catches that shape.)
const DIRECT_WRITE = /\.(update|upsert)\(\s*(\[\s*)?\{[^}]*\blicense_expiry_date\b/

export function directLicenseWrites(source: string): number {
  return (stripComments(source).match(new RegExp(DIRECT_WRITE.source, 'g')) ?? []).length
}

function walk(dir: string, out: string[]): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), out); continue }
    if (CODE_FILE.test(e.name) && !TEST_FILE.test(e.name)) out.push(path.join(dir, e.name))
  }
}

describe('no direct employees.license_expiry_date writer', () => {
  it('the scanner flags the shapes it must', () => {
    expect(directLicenseWrites(`await admin.from('employees').update({ license_expiry_date: x }).eq('id', id)`)).toBe(1)
    expect(directLicenseWrites(`.from('employees')\n  .update({\n    full_name: n,\n    license_expiry_date: x,\n  })`)).toBe(1)
    expect(directLicenseWrites(`.upsert({ id, license_expiry_date: x })`)).toBe(1)
    expect(directLicenseWrites(`// .update({ license_expiry_date: x })`)).toBe(0)
    expect(directLicenseWrites(`.select('license_expiry_date').eq('id', id)`)).toBe(0)
    expect(directLicenseWrites(`.rpc('doc201_manual_license_write', { p: { expiry_date: x } })`)).toBe(0)
  })

  it('app/, lib/ and components/ contain none', () => {
    const files: string[] = []
    for (const d of SCAN_DIRS) walk(path.join(ROOT, d), files)
    const offenders = files.filter((f) => directLicenseWrites(fs.readFileSync(f, 'utf8')) > 0).map((f) => path.relative(ROOT, f))
    expect(offenders).toEqual([])
  })
})
