// Every page under app/dashboard/admin/clients resolves EXACTLY its expected
// section gate through its layout ancestry (route groups included), and every
// route handler enforces its key inside the handler. Spec §4.2.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = 'app/dashboard/admin/clients'
const expectedKey = (rel: string) =>
  /^idof\/(\(hub\)\/)?augmentation(\/|$)/.test(rel) ? 'reports-admin' : 'clients'

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out); else out.push(p)
  }
  return out
}
// Code only: a comment quoting a gate call must never satisfy the guard (a
// commented example once made a deleted gate still read as present).
const code = (file: string) =>
  fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
function gatesFor(file: string): string[] {
  const keys: string[] = []
  for (let d = path.dirname(file); d.startsWith('app/dashboard/admin'); d = path.dirname(d)) {
    const l = path.join(d, 'layout.tsx')
    if (fs.existsSync(l)) for (const m of code(l).matchAll(/requireAdminSection\('([^']+)'\)/g)) keys.push(m[1])
  }
  return [...new Set(keys)]
}
const files = walk(ROOT).map(f => f.split(path.sep).join('/'))

describe('clients tree gates', () => {
  it('scans a realistic number of pages (anti-blindness)', () => {
    expect(files.filter(f => f.endsWith('/page.tsx')).length).toBeGreaterThan(20)
  })
  for (const f of files.filter(f => f.endsWith('/page.tsx'))) {
    const rel = f.slice(ROOT.length + 1)
    it(`page ${rel} → exactly '${expectedKey(rel)}'`, () => {
      expect(gatesFor(f)).toEqual([expectedKey(rel)])
    })
  }
  for (const f of files.filter(f => /\/route\.tsx?$/.test(f))) {
    const rel = f.slice(ROOT.length + 1)
    it(`handler ${rel} enforces '${expectedKey(rel)}' in-handler`, () => {
      const src = code(f)
      const key = expectedKey(rel)
      const direct = src.includes(`requireAdminSection('${key}')`)
      const viaView = /requireAdmin\(\)/.test(src) && src.includes(`canViewSection(access, '${key}')`) && /status:\s*403/.test(src)
      expect(direct || viaView).toBe(true)
    })
  }
})
