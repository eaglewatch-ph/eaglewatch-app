// Every PAGE under the SA portal gates with requireSaOrAdminPage (redirects a denied user). The throwing
// requireSaOrAdmin is for server actions: from a page it rendered the 500 crash screen when a guard or supervisor opened a
// shared McDonald's manpower / store-shifts link (Sentry EWIAPP-1Q / EWIAPP-4). The same holds for the Critical Incident
// Statistics page: it gates with requireSaSupervisorOrAdminPage, the throwing requireSaSupervisorOrAdmin is for actions (#2880).
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = 'app/dashboard/reports/securityassistant'
function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out); else out.push(p)
  }
  return out
}
// Code only: a comment quoting the throwing gate must not count as a call.
const code = (file: string) =>
  fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
// Pages, plus the shared _section components that several routes render (a UIR link opened by a guard-only account
// reaches the gate through them, not through the page).
const pages = walk(ROOT).map((f) => f.split(path.sep).join('/')).filter((f) => f.endsWith('/page.tsx') || /\/_section\/[^/]+\.tsx$/.test(f))

describe('SA portal pages gate', () => {
  it('scans a realistic number of pages (anti-blindness)', () => {
    expect(pages.length).toBeGreaterThan(15)
  })
  for (const f of pages) {
    it(`${f.slice(ROOT.length + 1)} never calls the throwing requireSaOrAdmin()`, () => {
      expect(code(f)).not.toMatch(/\brequireSaOrAdmin\(\)/)
    })
    it(`${f.slice(ROOT.length + 1)} never calls the throwing requireSaSupervisorOrAdmin() (500 crash for a guard-only account)`, () => {
      expect(code(f)).not.toMatch(/\brequireSaSupervisorOrAdmin\(\)/)
    })
  }
})
