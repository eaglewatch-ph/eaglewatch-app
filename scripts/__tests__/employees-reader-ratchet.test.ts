// Ratchet: the `employees` IndexedDB store holds a per-user roster, so it may be read only
// through `readAdmittedEmployees` (lib/offline/offline-search.ts), which compares the owner
// stamp with the session cookie. A new direct reader outside lib/offline/ would bypass the
// stamp and show one user's roster to the next person on a shared phone (Fable F3a).
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..')
const SCAN = ['app', 'components', 'lib']

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name === '.next') continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) sourceFiles(full, out)
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) out.push(full)
  }
  return out
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

// idbGetAll('employees') / idbGet<T>('employees', id) / any idb* call whose first argument is 'employees'.
const EMPLOYEES_STORE_CALL = /\bidb[A-Z]\w*\s*(?:<[^()]*>)?\s*\(\s*(['"`])employees\1/

describe('employees store reader ratchet', () => {
  it('no direct idb call on the employees store outside lib/offline/', () => {
    const offenders: string[] = []
    for (const top of SCAN) {
      for (const file of sourceFiles(join(ROOT, top))) {
        const rel = file.slice(ROOT.length + 1)
        if (rel.startsWith('lib/offline/')) continue
        if (EMPLOYEES_STORE_CALL.test(stripComments(readFileSync(file, 'utf8')))) offenders.push(rel)
      }
    }
    expect(offenders).toEqual([])
  })

  it('the pattern catches the call shapes it must (and ignores comments)', () => {
    expect(EMPLOYEES_STORE_CALL.test(`await idbGetAll<Row>('employees')`)).toBe(true)
    expect(EMPLOYEES_STORE_CALL.test(`idbGet("employees", id)`)).toBe(true)
    expect(EMPLOYEES_STORE_CALL.test('idbBulkPut(`employees`, rows)')).toBe(true)
    expect(EMPLOYEES_STORE_CALL.test(`idbGetAll('detachments')`)).toBe(false)
    expect(EMPLOYEES_STORE_CALL.test(stripComments(`// idbGetAll('employees')`))).toBe(false)
  })
})
