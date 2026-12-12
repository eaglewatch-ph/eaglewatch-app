import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

// The supervisor portal shows a guard's CITY only (owner rule 2026-09-08). The two places a supervisor sees the full address are the upload dialog's
// loader (lib/doc201/renewal-address-load.ts, behind its own gate) and the Addresses to confirm page (addresses/, the SQL list function accessibility_address_supervisor_list;
// it proves the scope). Failure caught: a supervisor-portal page or loader starting to select
// street / barangay / province, which would put a home address on a page every supervisor can open.
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return e.name === '__tests__' || e.name === 'node_modules' ? [] : sourceFiles(p)
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\.(ts|tsx)$/.test(e.name) ? [p] : []
  })
}
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

describe('supervisor portal: no doorstep address columns', () => {
  it('no supervisor-portal source file names the street / barangay / province columns outside comments', () => {
    const root = path.resolve(__dirname, '..')
    const hits = sourceFiles(root).filter((f) => /\b(street|province)\b|\bbarangay\b(?!_)/.test(stripComments(fs.readFileSync(f, 'utf8'))))
    expect(hits.map((f) => path.relative(root, f))).toEqual([])
  })
})
