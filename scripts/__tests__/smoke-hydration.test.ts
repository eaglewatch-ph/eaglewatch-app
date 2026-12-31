// Unit tests for the hydration smoke's pure decisions (scripts/lib/smoke-hydration.mjs).
// The smoke runs against PRODUCTION, so every decision that could turn a broken
// page into a "pass" or a write into "allowed" lives here, tested on its own —
// dominated by negatives, same discipline as expected-checks-matchers.test.ts.
import { describe, expect, it } from 'vitest'
import {
  parseTarget, pagesFor, expandPath, selectPages, roleFromEmployeeType,
} from '../lib/smoke-hydration.mjs'

describe('parseTarget', () => {
  it('has no default target: none given names all three ways to give one', () => {
    expect(() => parseTarget({})).toThrow(/no target.*--target.*--guard-code.*SMOKE_GUARD_CODE/)
    expect(() => parseTarget({}, {})).toThrow(/no target/)
    expect(() => parseTarget({}, { SMOKE_GUARD_CODE: '' })).toThrow(/no target/)
    // a flag that is present but empty fails closed; it never falls back to the env
    expect(() => parseTarget({ 'guard-code': '' }, { SMOKE_GUARD_CODE: '90002' })).toThrow(/bad --guard-code/)
    expect(() => parseTarget({ target: '' }, { SMOKE_GUARD_CODE: '90002' })).toThrow(/bad --target/)
  })
  it('uses SMOKE_GUARD_CODE when no flag is given', () => {
    expect(parseTarget({}, { SMOKE_GUARD_CODE: '90002' })).toEqual({ kind: 'guard', code: '90002' })
  })
  it('--guard-code and --target win over SMOKE_GUARD_CODE', () => {
    expect(parseTarget({ 'guard-code': '90004' }, { SMOKE_GUARD_CODE: '90002' })).toEqual({ kind: 'guard', code: '90004' })
    expect(parseTarget({ target: 'guard:777' }, { SMOKE_GUARD_CODE: '90002' })).toEqual({ kind: 'guard', code: '777' })
  })
  it('keeps --guard-code as an alias', () => {
    expect(parseTarget({ 'guard-code': '90004' })).toEqual({ kind: 'guard', code: '90004' })
  })
  it('parses guard: and employee: targets', () => {
    expect(parseTarget({ target: 'guard:777' })).toEqual({ kind: 'guard', code: '777' })
    expect(parseTarget({ target: 'employee:9ba3625b-e721-4845-a13b-b5907264c1ed' }))
      .toEqual({ kind: 'employee', id: '9ba3625b-e721-4845-a13b-b5907264c1ed' })
  })
  it.each(['nope', 'guard:', 'employee:not-a-uuid', 'admin:x'])('rejects %s', (t) => {
    expect(() => parseTarget({ target: t })).toThrow(/bad --target/)
  })
  it('rejects --target and --guard-code together', () => {
    expect(() => parseTarget({ target: 'guard:1', 'guard-code': '2' })).toThrow(/bad --target/)
  })
})

describe('roleFromEmployeeType', () => {
  it('maps the three portal roles', () => {
    expect(roleFromEmployeeType('guard')).toBe('guard')
    expect(roleFromEmployeeType('sa')).toBe('sa')
    expect(roleFromEmployeeType('supervisor')).toBe('supervisor')
  })
  it('refuses anything else (an office/admin target is not a portal smoke)', () => {
    expect(() => roleFromEmployeeType('office')).toThrow()
    expect(() => roleFromEmployeeType('')).toThrow()
  })
})

describe('pagesFor', () => {
  it.each(['guard', 'sa', 'supervisor'] as const)('%s: every spec has a marker, none is the greeting', (role) => {
    const specs = pagesFor(role)
    expect(specs.length).toBeGreaterThan(5)
    for (const s of specs) {
      expect(s.marker.length).toBeGreaterThan(2)
      expect(s.marker).not.toMatch(/Good \(?morning/i)
      expect(() => new RegExp(s.marker, 'i')).not.toThrow()
    }
  })
  it('the Sentry hotspot is in the guard list', () => {
    expect(pagesFor('guard').map((s) => s.path)).toContain('/dashboard/reports/guard/soundoff')
  })
  it('the SA list has no securityassistant/inspection index (no page.tsx)', () => {
    expect(pagesFor('sa').map((s) => s.path)).not.toContain('/dashboard/reports/securityassistant/inspection')
  })
  it('the SA list targets the Sound-off & Inspection tabs, not the retired list URLs', () => {
    const sa = pagesFor('sa')
    const base = '/dashboard/reports/securityassistant'
    const byPath = new Map(sa.map((s) => [s.path, s.marker]))
    // The shared header's h1 "Sound-off & Inspection" is also painted by every
    // loading skeleton, so it can pass on a skeleton. Only the real page renders
    // the h2 "Sound-off"; anchored so it cannot match the h1.
    expect(byPath.get(`${base}/soundoff`)).toBe('^Sound-off$')
    expect(byPath.get(`${base}/soundoff/inspection/mcdonalds`)).toBe('Inspection — Single Post')
    expect(byPath.get(`${base}/soundoff/inspection/planet-sports`)).toBe('Inspection — Single Post')
    expect(byPath.get(`${base}/soundoff/inspection/planet-sports/detachments`)).toBe('Inspection — Detachment')
    // Other Detachments inspection (a Sound-off & Inspection tab since clean-up 3): the page's own h2, not the h1 its skeleton also paints.
    expect(byPath.get(`${base}/inspection/det`)).toBe('Inspection — Other Detachments')
    expect(byPath.has(`${base}/mcdonalds/inspection`)).toBe(false)
  })
  it('no Sound-off & Inspection marker can be satisfied by the shared header (it is in every loading skeleton)', () => {
    const header = 'Sound-off & Inspection'
    const tabs = pagesFor('sa').filter((s) => s.path.includes('/securityassistant/soundoff'))
    expect(tabs.length).toBe(4)
    for (const s of tabs) expect(new RegExp(s.marker, 'i').test(header)).toBe(false)
  })
  it("render writers are exactly: guard /dashboard (training-gate redirect), /dashboard/training, /dashboard/documents (every role)", () => {
    const writers = (["guard", "sa", "supervisor"] as const).flatMap((r) => pagesFor(r).filter((s) => s.renderWrites).map((s) => `${r} ${s.path}`))
    expect(writers.sort()).toEqual(["guard /dashboard", "guard /dashboard/documents", "guard /dashboard/training", "sa /dashboard/documents", "supervisor /dashboard/documents"])
  })
  it('guard /dashboard may land on the training gate and pass — and is a render writer because of it', () => {
    const ok = { status: 200, markerVisible: true, hydrationErrors: [], cardErrors: [], swControlled: false }
    const spec = pagesFor('guard').find((p) => p.path === '/dashboard')!
    expect(judgePage({ ...ok, finalPath: '/dashboard/training' }, spec).pass).toBe(true)
    expect(new RegExp(spec.marker, 'i').test('Overall progress')).toBe(true)
    expect(spec.renderWrites).toBe(true)
  })
  it('render writers are refused BEFORE navigation unless --allow-render-writes', () => {
    const def = selectPages({ role: 'guard' }).pages.map((p) => p.path)
    expect(def).not.toContain('/dashboard')
    expect(def).not.toContain('/dashboard/documents')
    const only = selectPages({ role: 'guard', only: '/dashboard,/dashboard/documents' })
    expect(only.pages).toEqual([])
    expect(only.refused.map((r) => r.path)).toEqual(['/dashboard', '/dashboard/documents'])
    expect(selectPages({ role: 'guard', allowRenderWrites: true }).pages.map((p) => p.path)).toEqual(expect.arrayContaining(['/dashboard', '/dashboard/documents']))
  })
  // Failure caught: the portal home's heading is renamed and the post-deploy smoke fails on a healthy page.
  it('every marker judged on the supervisor portal home is a heading that page renders', () => {
    const SP = '/dashboard/supervisors-portal'
    const headings = [...readFileSync('app/dashboard/supervisors-portal/page.tsx', 'utf8').matchAll(/<h2[^>]*>([^<{]+)<\/h2>/g)].map((m) => m[1])
    // /dashboard only redirects, and a supervisor lands on the portal home; a guard is turned away from it (wrong-role control).
    const specs = [
      ...pagesFor('supervisor').filter((p) => p.path === '/dashboard' || p.path === SP),
      selfTestControls('guard').find((c) => c.control === 'wrong role')!.spec,
    ]
    expect(specs.map((s) => s.path)).toEqual(['/dashboard', SP, SP])
    for (const s of specs) expect(headings.some((h) => new RegExp(s.marker, 'i').test(h)), `${s.path}: ${s.marker}`).toBe(true)
  })
  it('guide marker matches the EN and the TL title', () => {
    const spec = pagesFor('supervisor').find((p) => p.path.endsWith('/guide'))!
    for (const t of ['Supervisors Portal — Guide', 'Gabay sa Supervisors Portal']) expect(new RegExp(spec.marker, 'i').test(t)).toBe(true)
  })
  it('/dashboard/documents is smoked for every role', () => {
    for (const r of ['guard', 'sa', 'supervisor'] as const) expect(pagesFor(r).some((p) => p.path === '/dashboard/documents' && p.marker === 'My Documents' && p.renderWrites)).toBe(true)
  })
})

describe('expandPath', () => {
  it('fills {det} and {selfEmployeeId}', () => {
    expect(expandPath('/x?det={det}', { det: 'D1' })).toBe('/x?det=D1')
    expect(expandPath('/t?as={selfEmployeeId}', { selfEmployeeId: 'E1' })).toBe('/t?as=E1')
  })
  it('throws on an unresolved variable instead of visiting a literal {det}', () => {
    expect(() => expandPath('/x?det={det}', {})).toThrow(/det/)
  })
})

describe('selectPages', () => {
  it('excludes render writers by default and says why', () => {
    const { pages, refused } = selectPages({ role: 'guard' })
    expect(pages.some((p) => p.path === '/dashboard/training')).toBe(false)
    expect(refused).toEqual([])
  })
  it('refuses a render writer named in --only without the flag', () => {
    const { pages, refused } = selectPages({ role: 'guard', only: '/dashboard/training' })
    expect(pages).toEqual([])
    expect(refused[0]).toMatchObject({ path: '/dashboard/training' })
    expect(refused[0].reason).toMatch(/--allow-render-writes/)
  })
  it('admits it with --allow-render-writes', () => {
    const { pages } = selectPages({ role: 'guard', only: '/dashboard/training', allowRenderWrites: true })
    expect(pages.map((p) => p.path)).toEqual(['/dashboard/training'])
  })
  it('refuses an --only path with no spec (no marker = cannot judge)', () => {
    const { pages, refused } = selectPages({ role: 'sa', only: '/dashboard/nowhere' })
    expect(pages).toEqual([])
    expect(refused[0].reason).toMatch(/no page spec/)
  })
})

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import ts from 'typescript'
import { execFileSync } from 'node:child_process'
import { mapActionIds, READ_ONLY_ACTIONS, isBlockedRequest, CARD_ERROR_RE } from '../lib/smoke-hydration.mjs'
import { analyzeFile } from '../../__tests__/helpers/action-calls'

const ID = '7f' + 'a'.repeat(40)
const ID2 = '40' + 'b'.repeat(40)

describe('mapActionIds', () => {
  it('reads the minified Next 15.5 createServerReference shape', () => {
    const chunk = `x=(0,s.createServerReference)("${ID}",s.callServer,void 0,s.findSourceMapURL,"pollSaUirCount");` +
      `y=(0,s.createServerReference)("${ID2}",s.callServer,void 0,s.findSourceMapURL,"saveWidget")`
    expect(mapActionIds(chunk)).toEqual(new Map([[ID, 'pollSaUirCount'], [ID2, 'saveWidget']]))
  })
  it('reads the dev (unminified, spaced) shape', () => {
    const chunk = `createServerReference)( "${ID}", callServer, void 0, findSourceMapURL, "pollSaUirCount" )`
    expect(mapActionIds(chunk).get(ID)).toBe('pollSaUirCount')
  })
  it('ignores short ids and non-reference strings', () => {
    expect(mapActionIds(`createServerReference)("abc",s.callServer,void 0,s.f,"x")`).size).toBe(0)
    expect(mapActionIds(`"${ID}","pollSaUirCount"`).size).toBe(0)
  })
})

describe('isBlockedRequest', () => {
  const names = new Map([[ID, 'pollSaUirCount'], [ID2, 'saveWidget']])
  const req = (method: string, headers: Record<string, string> = {}, url = 'https://x/dashboard') => ({ method, headers, url })
  it('passes plain GET, HEAD (badge counts) and OPTIONS (preflight)', () => {
    for (const m of ['GET', 'HEAD', 'OPTIONS']) expect(isBlockedRequest(req(m), names).blocked).toBe(false)
  })
  it('blocks POST, PUT, PATCH, DELETE', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(isBlockedRequest(req(m), names).blocked).toBe(true)
  })
  it('blocks the touch_last_seen RPC (a POST)', () => {
    expect(isBlockedRequest(req('POST', {}, 'https://p.supabase.co/rest/v1/rpc/touch_last_seen'), names).blocked).toBe(true)
  })
  it('allows an allow-listed read-only action, by name', () => {
    expect(isBlockedRequest(req('POST', { 'next-action': ID }), names)).toMatchObject({ blocked: false, action: 'pollSaUirCount' })
  })
  it('blocks a mapped write action and names it', () => {
    expect(isBlockedRequest(req('POST', { 'next-action': ID2 }), names)).toMatchObject({ blocked: true, action: 'saveWidget' })
  })
  it('blocks an UNMAPPED action id as unknown — never allows it', () => {
    const r = isBlockedRequest(req('POST', { 'next-action': '7f' + 'c'.repeat(40) }), names)
    expect(r.blocked).toBe(true)
    expect(r.reason).toMatch(/unknown action/)
  })
  it('never throws: a malformed url on a write method blocks as malformed', () => {
    expect(isBlockedRequest(req('POST', {}, 'not a url'), names)).toEqual({ blocked: true, reason: 'malformed url' })
    expect(isBlockedRequest(req('DELETE', {}, ''), names).blocked).toBe(true)
  })
  it('blocks a Next-Action header even on GET', () => {
    expect(isBlockedRequest(req('GET', { 'next-action': ID2 }), names).blocked).toBe(true)
  })
})

// ── source-check helpers ─────────────────────────────────────────────────────
// The rpc() scans tolerate a generic ('.rpc<T>(') and a line-split call, and count
// EVERY '.rpc(' so a non-literal first argument shows up as calls > names.length.
// Raw text, comments included: over-strict by design (fails closed, loudly).
const RPC_CALL = String.raw`\.rpc\s*(?:<[^()]*>)?\s*\(`
function scanRpc(text: string): { calls: number; names: string[] } {
  return {
    calls: (text.match(new RegExp(RPC_CALL, 'g')) ?? []).length,
    names: [...text.matchAll(new RegExp(RPC_CALL + String.raw`\s*(['"])(\w+)\1`, 'g'))].map((m) => m[2]),
  }
}

// Repo-relative files a module imports (or re-exports from): './x' and '@/x' (the
// alias is the repo root). Type-only imports are skipped; bare packages and next/*
// are skipped. A local specifier that does not resolve THROWS (fail closed).
function localImports(file: string): string[] {
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const out: string[] = []
  for (const st of sf.statements) {
    const isImport = ts.isImportDeclaration(st)
    const isReexport = ts.isExportDeclaration(st) && st.moduleSpecifier !== undefined
    if (!isImport && !isReexport) continue
    if (isImport && st.importClause?.isTypeOnly) continue
    if (isReexport && st.isTypeOnly) continue
    const spec = (st.moduleSpecifier as ts.StringLiteral).text
    const base = spec.startsWith('@/') ? spec.slice(2) : spec.startsWith('.') ? join(dirname(file), spec) : null
    if (base === null) continue
    const hit = ['.ts', '.tsx', '/index.ts', '/index.tsx'].map((x) => base + x).find((p) => existsSync(p))
    if (!hit) throw new Error(file + ': cannot resolve local import ' + spec)
    out.push(hit)
  }
  return [...new Set(out)]
}

// Every exported function of a module (and the same-module helpers it reaches) that
// reaches a write. Known limits are action-calls.ts's: no object-method helpers, and
// calls made at module top level (outside a function) are not seen.
const WRITES = ['insert', 'update', 'upsert', 'delete', 'revalidatePath', 'revalidateTag']
function writesIn(file: string): string[] {
  const a = analyzeFile(file)
  return a.actions.flatMap((fn) => WRITES.filter((w) => a.reaches(fn, w)).map((w) => fn + ' reaches ' + w))
}

describe('source-check helpers', () => {
  it('scanRpc counts generics, line splits and non-literals', () => {
    expect(scanRpc(`db.rpc('a', {})`)).toEqual({ calls: 1, names: ['a'] })
    expect(scanRpc(`db.rpc<Row[]>('b')`)).toEqual({ calls: 1, names: ['b'] })
    expect(scanRpc(`db.rpc<Map<string, X>>(\n  "c",\n)`)).toEqual({ calls: 1, names: ['c'] })
    expect(scanRpc(`(s as any)\n  .rpc(\n 'd')`)).toEqual({ calls: 1, names: ['d'] })
    expect(scanRpc('db.rpc(name, {})')).toEqual({ calls: 1, names: [] })
    expect(scanRpc('db.rpc(`x_${y}`)')).toEqual({ calls: 1, names: [] })
    expect(scanRpc('db.rpcs(1); rpc("x")').calls).toBe(0)
  })
  it('localImports resolves @/ and relative specifiers and skips types and packages', () => {
    const got = localImports('lib/offline/offline-identity.ts')
    expect(got).toContain('lib/soundoff/prescribed-matrix-cache.ts')
    expect(got).toContain('lib/offline/identity.ts')
    expect(got).toContain('lib/dashboard/role-home/fetchers/guard/streak.ts')
    expect(got.some((f) => f.startsWith('node_modules') || f.includes('next/'))).toBe(false)
  })
})

describe('READ_ONLY_ACTIONS source check', () => {
  // Every allow-listed export must (a) live in the named 'use server' file and be
  // the ONLY export of that name across all 'use server' files (the allow-list is
  // keyed by name, because that is all a chunk tells us), (b) be an action the
  // TypeScript parser sees, (c) never reach a write or a revalidate through its own
  // body or a same-file helper, (d) have EVERY module its file imports (one level)
  // free of writes in any exported function — the action runs server-side on
  // production, where the browser-side blocker cannot see a helper's write — unless
  // the entry lists that module in importAllow with evidence, and (e) call rpc() only
  // by literal names, the union over the file and its imports being within rpcAllow.
  // An rpcAllow name is itself checked below (STABLE in its newest migration).
  const useServerFiles = execFileSync('git', ['grep', '-l', '-E', "^['\"]use server['\"]", '--', 'app', 'lib', 'components'], { encoding: 'utf8' })
    .trim().split('\n')
  for (const [name, entry] of READ_ONLY_ACTIONS) {
    it(`${name} is unique, lives in ${entry.file}, and never reaches a write`, () => {
      const owners = useServerFiles.filter((f) =>
        new RegExp(`export\\s+(async\\s+)?function\\s+${name}\\b|export\\s+const\\s+${name}\\b`).test(readFileSync(f, 'utf8')))
      expect(owners).toEqual([entry.file])
      const analysis = analyzeFile(entry.file)
      expect(analysis.actions).toContain(name)
      for (const w of WRITES) expect(analysis.reaches(name, w), `${name} reaches ${w}`).toBe(false)
    })
    it(`${name}: every imported module is write-free and every rpc is allowed`, () => {
      const imports = localImports(entry.file)
      const allowed = new Map((entry.importAllow ?? []).map((x) => [x.file, x.reason]))
      for (const f of allowed.keys()) expect(imports, `importAllow ${f} is not imported by ${entry.file}`).toContain(f)
      for (const f of imports) {
        if (allowed.has(f)) continue
        expect(writesIn(f), `${name}: imported module ${f}`).toEqual([])
      }
      const seen = new Set<string>()
      for (const f of [entry.file, ...imports]) {
        const { calls, names } = scanRpc(readFileSync(f, 'utf8'))
        expect(names.length, `a non-literal rpc() argument in ${f} cannot be allow-listed`).toBe(calls)
        for (const r of names) { seen.add(r); expect(entry.rpcAllow ?? [], `${name}: ${f} calls rpc ${r}`).toContain(r) }
      }
      // an rpcAllow name nothing calls is a stale exception
      for (const r of entry.rpcAllow ?? []) expect([...seen], `rpcAllow ${r} is not called by ${entry.file} or its imports`).toContain(r)
    })
  }
  // The newest migration defining `rpc` must declare it STABLE.
  function stableHeader(rpc: string): string {
    const def = new RegExp(`create\\s+(or\\s+replace\\s+)?function\\s+(public\\.)?${rpc}\\s*\\(`, 'i')
    const files = readdirSync('supabase/migrations').filter((f) => f.endsWith('.sql'))
      .filter((f) => def.test(readFileSync(join('supabase/migrations', f), 'utf8'))).sort()
    expect(files.length, `no migration defines ${rpc}`).toBeGreaterThan(0)
    const newest = join('supabase/migrations', files[files.length - 1])
    const text = readFileSync(newest, 'utf8')
    const start = [...text.matchAll(new RegExp(def.source, 'gi'))].pop()!.index!
    return text.slice(start, text.indexOf('$', start))
  }
  it('every rpcAllow name is STABLE in the newest migration that defines it', () => {
    // Empty since the offline seeder's getOfflineIdentity left the list for GET
    // /api/offline/identity; the canary below keeps the check itself honest.
    const names = [...new Set([...READ_ONLY_ACTIONS.values()].flatMap((e) => e.rpcAllow ?? []))]
    for (const rpc of names) expect(stableHeader(rpc), rpc).toMatch(/\bstable\b/i)
  })
  it('the STABLE check tells a STABLE function from a volatile one', () => {
    expect(stableHeader('prescribed_hours_matrix')).toMatch(/\bstable\b/i)
    expect(stableHeader('touch_last_seen')).not.toMatch(/\bstable\b/i)
  })
})

describe('CARD_ERROR_RE', () => {
  it('matches the CardErrorBoundary console line only', () => {
    expect(CARD_ERROR_RE.test('[CardErrorBoundary] lacking-relievers Error: x')).toBe(true)
    expect(CARD_ERROR_RE.test('CardErrorBoundary mounted')).toBe(false)
  })
})

import { judgePage, revokeAll, HYDRATION_RE } from '../lib/smoke-hydration.mjs'

const spec = { path: '/dashboard/reports/guard/soundoff', marker: 'Sound-off History', role: 'heading' as const }
const ok = { status: 200, finalPath: spec.path, markerVisible: true, hydrationErrors: [], cardErrors: [] }

describe('judgePage', () => {
  it('passes a rendered page', () => expect(judgePage(ok, spec)).toEqual({ pass: true, reasons: [] }))
  it('accepts 304', () => expect(judgePage({ ...ok, status: 304 }, spec).pass).toBe(true))
  it('fails a navigation timeout', () => {
    const r = judgePage({ ...ok, navError: 'Timeout 90000ms exceeded', status: null, finalPath: null, markerVisible: false }, spec)
    expect(r.pass).toBe(false); expect(r.reasons.join()).toMatch(/navigation/)
  })
  it.each([404, 500, 307, null])('fails status %s', (status) => {
    expect(judgePage({ ...ok, status }, spec).pass).toBe(false)
  })
  it.each([
    ['/login', /session not accepted/], ['/pending', /profile not active/], ['/profile-setup', /profile setup/],
    ['/accessibility/new', /accessibility/], ['/dashboard/training', /training gate/], ['/dashboard', /role-denied/],
  ])('names the redirect to %s', (finalPath, why) => {
    const r = judgePage({ ...ok, finalPath }, spec)
    expect(r.pass).toBe(false); expect(r.reasons.join()).toMatch(why)
  })
  it('fails a wrong-role redirect that lands on another portal home', () => {
    const r = judgePage({ ...ok, finalPath: '/dashboard/reports/guard' }, spec)
    expect(r.pass).toBe(false); expect(r.reasons.join()).toMatch(/redirected/)
  })
  it('accepts only the listed allowedFinal', () => {
    const home = { path: '/dashboard', marker: 'x', role: 'text' as const, allowedFinal: ['/dashboard/supervisors-portal'] }
    expect(judgePage({ ...ok, finalPath: '/dashboard/supervisors-portal' }, home).pass).toBe(true)
    expect(judgePage({ ...ok, finalPath: '/dashboard/reports/guard' }, home).pass).toBe(false)
  })
  it('ignores the query string when comparing paths', () => {
    expect(judgePage({ ...ok, finalPath: spec.path }, { ...spec, path: spec.path + '?det=D1' }).pass).toBe(true)
  })
  it('fails when no final URL was recorded, even without a navError (fail closed)', () => {
    const r = judgePage({ ...ok, finalPath: null }, spec)
    expect(r.pass).toBe(false); expect(r.reasons.join()).toMatch(/no final URL/)
  })
  it('does not double-report a null finalPath already explained by navError', () => {
    const r = judgePage({ ...ok, navError: 'boom', status: null, finalPath: null }, spec)
    expect(r.reasons.join()).not.toMatch(/no final URL/)
  })
  it('passes when finalPath carries a query string (compared on the pathname)', () => {
    expect(judgePage({ ...ok, finalPath: spec.path + '?as=E1' }, spec)).toEqual({ pass: true, reasons: [] })
    expect(judgePage({ ...ok, finalPath: spec.path + '?as=E1' }, { ...spec, path: spec.path + '?det=D1' }).pass).toBe(true)
  })
  it('still fails a different path that merely carries a query', () => {
    expect(judgePage({ ...ok, finalPath: '/login?next=' + spec.path }, spec).pass).toBe(false)
  })
  it('fails a missing marker', () => {
    const r = judgePage({ ...ok, markerVisible: false }, spec)
    expect(r.pass).toBe(false); expect(r.reasons.join()).toMatch(/marker/)
  })
  it('fails a hydration error and a card error', () => {
    expect(judgePage({ ...ok, hydrationErrors: ['Minified React error #418'] }, spec).pass).toBe(false)
    expect(judgePage({ ...ok, cardErrors: ['[CardErrorBoundary] x'] }, spec).pass).toBe(false)
  })
})

describe('HYDRATION_RE', () => {
  it.each(['Minified React error #418', 'Hydration failed because', "Cannot read properties of null (reading 'parentNode')", '$RS is not defined'])(
    'matches %s', (s) => expect(HYDRATION_RE.test(s)).toBe(true))
  it('does not match an unrelated error', () => expect(HYDRATION_RE.test('Failed to fetch')).toBe(false))
})

describe('revokeAll', () => {
  const minted = [{ label: 'a', accessToken: 'A' }, { label: 'b', accessToken: 'B' }, { label: 'c', accessToken: 'C' }]
  it('revokes everything on the happy path', async () => {
    const seen: string[] = []
    const r = await revokeAll(minted, async (t) => { seen.push(t); return { error: null } })
    expect(seen).toEqual(['A', 'B', 'C']); expect(r).toEqual({ minted: 3, revoked: 3, failed: [] })
  })
  it('reports a failed revocation and still attempts the rest', async () => {
    const seen: string[] = []
    const r = await revokeAll(minted, async (t) => { seen.push(t); return { error: t === 'B' ? new Error('x') : null } })
    expect(seen).toEqual(['A', 'B', 'C']); expect(r).toEqual({ minted: 3, revoked: 2, failed: ['b'] })
  })
  it('treats a thrown signOut as a failure, not a crash', async () => {
    const r = await revokeAll(minted, async (t) => { if (t === 'A') throw new Error('net'); return { error: null } })
    expect(r.failed).toEqual(['a']); expect(r.revoked).toBe(2)
  })
  it('handles an empty registry', async () => {
    expect(await revokeAll([], async () => ({ error: null }))).toEqual({ minted: 0, revoked: 0, failed: [] })
  })
})

import { SCENARIOS } from '../lib/smoke-hydration.mjs'
describe('SCENARIOS', () => {
  it('covers desktop chromium, iPhone/WebKit and Android/Chromium', () => {
    const keys = SCENARIOS.map((s) => `${s.browser}:${s.device ?? 'desktop'}`)
    expect(keys).toContain('chromium:desktop')
    expect(keys.some((k) => k.startsWith('webkit:iPhone'))).toBe(true)
    expect(keys.some((k) => k.startsWith('chromium:Pixel'))).toBe(true)
  })
  it('every phone scenario uses en-PH + Asia/Manila at least once with a true clock', () => {
    const phones = SCENARIOS.filter((s) => s.device)
    expect(phones.some((s) => s.locale === 'en-PH' && s.tz === 'Asia/Manila' && s.skewMs === 0)).toBe(true)
  })
  it('names are unique (they key --scenarios)', () => {
    expect(new Set(SCENARIOS.map((s) => s.name)).size).toBe(SCENARIOS.length)
  })
})

import { selectScenarios, selfTestControls } from '../lib/smoke-hydration.mjs'
describe('selectScenarios', () => {
  it('returns every scenario when no filter is given', () => {
    expect(selectScenarios(undefined)).toEqual({ scenarios: SCENARIOS, unknown: [] })
  })
  it('filters by name, in table order', () => {
    const r = selectScenarios('android-manila,iphone-manila')
    expect(r.scenarios.map((s) => s.name)).toEqual(['iphone-manila', 'android-manila'])
    expect(r.unknown).toEqual([])
  })
  it('reports unknown names instead of silently dropping them', () => {
    const r = selectScenarios('iphone-manila, nope')
    expect(r.unknown).toEqual(['nope'])
  })
  it('an empty filter selects nothing (never "everything")', () => {
    expect(selectScenarios(',').scenarios).toEqual([])
  })
})

describe('selfTestControls', () => {
  const controls = (role: 'guard' | 'sa' | 'supervisor') => selfTestControls(role)
  it('has the five controls, each naming the reason it must fail with', () => {
    for (const role of ['guard', 'sa', 'supervisor'] as const) {
      const c = controls(role)
      expect(c.map((x) => x.control)).toEqual(['404', 'login bounce', 'wrong role', 'missing marker', 'nav timeout'])
      for (const x of c) expect(x.expectReason).toBeTruthy()
    }
  })
  it('wrong-role control uses a page the role is really denied', () => {
    expect(controls('guard').find((x) => x.control === 'wrong role')?.spec.path).toBe('/dashboard/supervisors-portal')
    expect(controls('sa').find((x) => x.control === 'wrong role')?.spec.path).toBe('/dashboard/admin/users')
    expect(controls('supervisor').find((x) => x.control === 'wrong role')?.spec.path).toBe('/dashboard/admin/users')
  })
  it('only the login-bounce control drops cookies; only nav-timeout hangs', () => {
    const c = controls('guard')
    expect(c.filter((x) => x.noCookies).map((x) => x.control)).toEqual(['login bounce'])
    expect(c.filter((x) => x.hang).map((x) => x.control)).toEqual(['nav timeout'])
  })
  it('missing-marker control targets the second non-renderWrites page with a marker nothing renders', () => {
    // sa / supervisor: that page is the role home; guard: /dashboard/reports/guard is the home but index 0, so the target is the Sound-off page.
    const expected = {
      guard: '/dashboard/reports/guard/soundoff',
      sa: '/dashboard/reports/securityassistant',
      supervisor: '/dashboard/supervisors-portal',
    } as const
    for (const role of ['guard', 'sa', 'supervisor'] as const) {
      const x = controls(role).find((c) => c.control === 'missing marker')!
      const nonWriters = pagesFor(role).filter((p) => !p.renderWrites)
      expect(x.spec.path).toBe(nonWriters[1].path)
      expect(x.spec.path).toBe(expected[role])
      expect(x.spec.marker).toBe('__no_such_marker__')
    }
  })
  it('never targets a renderWrites page, whatever index it sits at (E4)', () => {
    const list = [
      { path: '/dashboard', marker: 'a', role: 'heading' as const },
      { path: '/writer', marker: 'w', role: 'heading' as const, renderWrites: true as const },
      { path: '/home', marker: 'h', role: 'heading' as const },
    ]
    const c = selfTestControls('sa', list)
    const x = c.find((k) => k.control === 'missing marker')!
    expect(x.spec.path).toBe('/home')
    for (const k of c) expect(k.spec.path).not.toBe('/writer')
  })
  it('throws naming the role when fewer than two non-writer pages exist (E4)', () => {
    const list = [
      { path: '/dashboard', marker: 'a', role: 'heading' as const },
      { path: '/writer', marker: 'w', role: 'heading' as const, renderWrites: true as const },
    ]
    expect(() => selfTestControls('supervisor', list)).toThrow(/supervisor/)
  })
  it('no control spec expands a {var} (they must run without --det)', () => {
    for (const role of ['guard', 'sa', 'supervisor'] as const)
      for (const x of controls(role)) expect(x.spec.path).not.toMatch(/\{/)
  })
})

import { onceAsync } from '../lib/smoke-hydration.mjs'
describe('judgePage service-worker check', () => {
  const sw = { path: '/dashboard', marker: 'x', role: 'heading' as const }
  const base = { status: 200, finalPath: '/dashboard', markerVisible: true, hydrationErrors: [], cardErrors: [] }
  it('passes when no service worker controls the page', () => {
    expect(judgePage({ ...base, swControlled: false }, sw).pass).toBe(true)
  })
  it('fails when a service worker controls the page (writes could bypass the blocker)', () => {
    const r = judgePage({ ...base, swControlled: true }, sw)
    expect(r.pass).toBe(false); expect(r.reasons.join()).toMatch(/service worker controls/)
  })
  it('fails closed when the state could not be read after a good navigation', () => {
    const r = judgePage({ ...base, swControlled: null }, sw)
    expect(r.pass).toBe(false); expect(r.reasons.join()).toMatch(/service worker state/)
  })
  it('does not pile a second reason on a navigation error', () => {
    const r = judgePage({ ...base, navError: 'x', status: null, finalPath: null, markerVisible: false, swControlled: null }, sw)
    expect(r.reasons.join()).not.toMatch(/service worker/)
  })
})

describe('onceAsync', () => {
  it('runs fn once and hands every caller the same result', async () => {
    let n = 0
    const f = onceAsync(async () => { n++; return { revoked: n } })
    const [a, b] = await Promise.all([f(), f()])
    expect(n).toBe(1); expect(a).toBe(b)
    expect(await f()).toBe(a); expect(n).toBe(1)
  })
  it('memoises a rejection too (a retry must not run the work twice)', async () => {
    let n = 0
    const f = onceAsync(async () => { n++; throw new Error('x') })
    await expect(f()).rejects.toThrow('x'); await expect(f()).rejects.toThrow('x')
    expect(n).toBe(1)
  })
})

// ── PR 7a review fixes: signal-safe minting, strict flags, narrow swap gate, engines ──
import {
  createMintTracker, trackedMint, enginesNeeded, validateFlags, createGate, SWAP_ACTION,
} from '../lib/smoke-hydration.mjs'

describe('createMintTracker / trackedMint', () => {
  const tick = () => new Promise((r) => setTimeout(r, 5))
  it('drain waits for an in-flight mint, and the session is registered before drain resolves', async () => {
    const t = createMintTracker()
    const minted: { label: string, accessToken: string }[] = []
    let release!: () => void
    const gateP = new Promise<void>((r) => { release = r })
    const p = trackedMint(t, minted, 'target', async () => { await gateP; return { accessToken: 'tok' } })
    t.beginClose() // a signal landed mid-mint
    let drained = false
    const d = t.drain().then(() => { drained = true })
    await tick()
    expect(drained).toBe(false)
    expect(minted).toEqual([])
    release()
    await d
    expect(drained).toBe(true)
    expect(minted).toEqual([{ label: 'target', accessToken: 'tok' }]) // revocation reading `minted` now sees it
    await expect(p).resolves.toEqual({ accessToken: 'tok' })
  })
  it('refuses to START a mint once closing, without calling the mint function', async () => {
    const t = createMintTracker()
    t.beginClose()
    let called = false
    await expect(trackedMint(t, [], 'x', async () => { called = true; return { accessToken: 'a' } })).rejects.toThrow(/shutting down/)
    expect(called).toBe(false)
  })
  it('a failed mint registers nothing and does not wedge drain', async () => {
    const t = createMintTracker()
    const minted: { label: string, accessToken: string }[] = []
    const p = trackedMint(t, minted, 'x', async () => { await tick(); throw new Error('verifyOtp failed') })
    await expect(p).rejects.toThrow('verifyOtp failed')
    await t.drain()
    expect(minted).toEqual([])
  })
  it('drain gives up after its cap instead of hanging a shutdown', async () => {
    const t = createMintTracker()
    void trackedMint(t, [], 'x', () => new Promise<{ accessToken: string }>(() => {})).catch(() => {})
    const t0 = Date.now()
    await t.drain(30)
    expect(Date.now() - t0).toBeLessThan(1000)
  })
})

describe('enginesNeeded', () => {
  const sc = (browser: 'chromium' | 'webkit') => ({ name: 'x', browser, tz: 'UTC', locale: 'en-US', skewMs: 0 })
  it('lists each engine the chosen scenarios use, once', () => {
    expect(enginesNeeded({ scenarios: [sc('webkit'), sc('chromium'), sc('webkit')] })).toEqual(['chromium', 'webkit'])
    expect(enginesNeeded({ scenarios: [sc('chromium')] })).toEqual(['chromium'])
  })
  it('self-test needs only chromium, whatever scenarios were chosen', () => {
    expect(enginesNeeded({ scenarios: [sc('webkit')], selfTest: true })).toEqual(['chromium'])
  })
  it('impersonate mode adds chromium (the swap runs on desktop-manila)', () => {
    expect(enginesNeeded({ scenarios: [sc('webkit')], impersonate: true })).toEqual(['chromium', 'webkit'])
  })
})

describe('validateFlags', () => {
  const spec = { booleans: ['skip-build', 'headed'], valued: ['json', 'scenarios'] }
  const ok = () => true
  it('accepts bare flags and real values', () => {
    expect(validateFlags({ 'skip-build': 'true', json: 'out.json' }, spec, { dirExists: ok })).toEqual([])
    expect(validateFlags({}, spec, { dirExists: ok })).toEqual([])
  })
  it.each(['foo', 'false', '1', ''])('rejects a boolean flag given the value %j', (v) => {
    const errs = validateFlags({ 'skip-build': v }, spec, { dirExists: ok })
    expect(errs.join()).toMatch(/--skip-build is a flag/)
  })
  it('rejects a valued option given no value (parseArgs turns that into "true")', () => {
    expect(validateFlags({ json: 'true' }, spec, { dirExists: ok }).join()).toMatch(/--json needs a value/)
    expect(validateFlags({ scenarios: 'true' }, spec, { dirExists: ok }).join()).toMatch(/--scenarios needs a value/)
  })
  it('rejects a --json whose directory does not exist, and checks the directory part only', () => {
    const seen: string[] = []
    const errs = validateFlags({ json: '/nope/deeper/out.json' }, spec, { dirExists: (d: string) => { seen.push(d); return false } })
    expect(errs.join()).toMatch(/--json directory does not exist: \/nope\/deeper/)
    expect(seen).toEqual(['/nope/deeper'])
    expect(validateFlags({ json: 'out.json' }, spec, { dirExists: (d: string) => d === '.' })).toEqual([])
  })
  it('reports every problem, not just the first', () => {
    expect(validateFlags({ headed: 'x', json: 'true' }, spec, { dirExists: ok }).length).toBe(2)
  })
})

describe('createGate (impersonate allowances)', () => {
  const SWAP_ID = 'a'.repeat(42), STOP_ID = 'b'.repeat(42), OTHER_ID = 'c'.repeat(42)
  // Stop is a server-component form action: never mapped from a chunk (see SWAP_ACTION's comment).
  const names = () => new Map([[SWAP_ID, SWAP_ACTION], [OTHER_ID, 'deleteEverything']])
  const req = (id: string | undefined, referer = 'http://x/dashboard/admin/settings?tab=super-admin') =>
    ({ method: 'POST', url: 'http://x/dashboard/admin/settings', headers: { ...(id ? { 'next-action': id } : {}), referer } })
  it('the swap action name is the real export of impersonation-actions.ts, called from a client component', () => {
    const src = readFileSync(join(__dirname, '../../app/dashboard/admin/settings/impersonation-actions.ts'), 'utf8')
    expect(src).toMatch(new RegExp(`export async function ${SWAP_ACTION}\\b`))
    const tab = readFileSync(join(__dirname, '../../app/dashboard/admin/settings/SuperAdminTab.tsx'), 'utf8')
    expect(tab).toMatch(/^'use client'/m) // client chunk => createServerReference(id, …, "startImpersonation")
    expect(tab).toContain(SWAP_ACTION)
  })
  it('lets the swap action through once, from the settings page', () => {
    const g = createGate(names())
    expect(g.swapFired).toBe(false)
    expect(g.gate(req(SWAP_ID))).toBe('continue')
    expect(g.swapFired).toBe(true)
    expect(g.gate(req(SWAP_ID))).toBeUndefined() // only once
  })
  it('does NOT let any other server action through, even with a settings referer', () => {
    const g = createGate(names())
    expect(g.gate(req(OTHER_ID))).toBeUndefined()
    expect(g.gate(req('d'.repeat(42)))).toBeUndefined() // unmapped id
    expect(g.gate(req(STOP_ID))).toBeUndefined()        // an unmapped id (the Stop form) is not allowed during the swap phase
    expect(g.swapFired).toBe(false)
  })
  it('does not let the swap action through from another page', () => {
    const g = createGate(names())
    expect(g.gate(req(SWAP_ID, 'http://x/dashboard'))).toBeUndefined()
    expect(g.gate(req(SWAP_ID, ''))).toBeUndefined()
  })
  it('ignores requests with no Next-Action header', () => {
    expect(createGate(names()).gate(req(undefined))).toBeUndefined()
  })
  it('after the swap phase nothing is allowed until Stop is armed, then exactly one action, once', () => {
    const g = createGate(names())
    g.setPhase('smoke')
    expect(g.gate(req(SWAP_ID))).toBeUndefined()
    expect(g.gate(req(STOP_ID))).toBeUndefined()
    g.armStop()
    expect(g.gate(req(STOP_ID, 'http://x/dashboard'))).toBe('continue') // the unmapped server-component form action
    expect(g.gate(req(OTHER_ID, 'http://x/dashboard'))).toBeUndefined() // budget spent
    expect(g.gate(req(SWAP_ID))).toBeUndefined()
    expect(g.gate(req(undefined))).toBeUndefined()
  })
})

// ── PR 7 final-review fixes ──────────────────────────────────────────────────
import {
  strayTokens, actionMapProblem, normalizeEmail, pickByEmail, resolveExistingUser, resolveTarget,
  makeRevoker, describeUnrevoked, STOP_BUTTON_NAME,
} from '../lib/smoke-hydration.mjs'

describe('stray positional arguments (item 1)', () => {
  it('flags a leading positional (a forgotten --target)', () => {
    expect(strayTokens(['employee:9ba3625b-e721-4845-a13b-b5907264c1ed'])).toEqual(['employee:9ba3625b-e721-4845-a13b-b5907264c1ed'])
  })
  it('accepts options, their consumed values and bare flags', () => {
    expect(strayTokens(['--target', 'guard:1', '--headed', '--json', 'o.json', '--self-test'])).toEqual([])
    expect(strayTokens([])).toEqual([])
  })
  it('flags a second token after a valued option and a token after a mid-line flag', () => {
    expect(strayTokens(['--only', '/a', '/b'])).toEqual(['/b'])
    expect(strayTokens(['--json', 'o.json', 'extra', '--headed'])).toEqual(['extra'])
  })
  it('validateFlags turns a stray token into an error naming it and hinting --target', () => {
    const errs = validateFlags({}, { booleans: ['headed'], valued: ['target'], argv: ['employee:abc'] })
    expect(errs.join()).toMatch(/unexpected argument "employee:abc"/)
    expect(errs.join()).toMatch(/--target/)
  })
  it('validateFlags stays clean for well-formed argv', () => {
    expect(validateFlags({ target: 'guard:1', headed: 'true' }, { booleans: ['headed'], valued: ['target'], argv: ['--target', 'guard:1', '--headed'] })).toEqual([])
  })
})

describe('real /dashboard specs pin the role-home redirects (item 2)', () => {
  const GUARD_HOME = '/dashboard/reports/guard'
  const SA_HOME = '/dashboard/reports/securityassistant'
  const SP_HOME = '/dashboard/supervisors-portal'
  const dash = (role: 'guard' | 'sa' | 'supervisor') => pagesFor(role).find((s) => s.path === '/dashboard')!
  it('sa may land on the supervisors portal or its own home, nothing else', () => {
    expect([...dash('sa').allowedFinal!].sort()).toEqual([SP_HOME, SA_HOME].sort())
  })
  it('supervisor may land only on the supervisors portal', () => {
    expect(dash('supervisor').allowedFinal).toEqual([SP_HOME])
  })
  it('guard may land only on the guard home or the training gate', () => {
    expect(dash('guard').allowedFinal).toEqual([GUARD_HOME, '/dashboard/training'])
  })
  it('no role allows another role\'s home unless explicitly expected (sa -> supervisors portal only)', () => {
    const homes = { guard: GUARD_HOME, sa: SA_HOME, supervisor: SP_HOME } as const
    const expected: Record<string, string[]> = { guard: [], sa: [SP_HOME], supervisor: [] }
    for (const role of ['guard', 'sa', 'supervisor'] as const) {
      const foreign: string[] = Object.entries(homes).filter(([r]) => r !== role).map(([, h]) => h)
      for (const s of pagesFor(role)) {
        const leaked = (s.allowedFinal ?? []).filter((f) => foreign.includes(f) && !expected[role].includes(f))
        expect(leaked, `${role} ${s.path}`).toEqual([])
      }
    }
  })
  it('judgePage FAILS an SA /dashboard that ends on the guard home (redirected)', () => {
    const r = judgePage({ status: 200, finalPath: GUARD_HOME, markerVisible: true, hydrationErrors: [], cardErrors: [], swControlled: false }, dash('sa'))
    expect(r.pass).toBe(false)
    expect(r.reasons.join()).toMatch(/redirected to \/dashboard\/reports\/guard/)
  })
  it('judgePage still passes an SA /dashboard that ends on the SA home', () => {
    expect(judgePage({ status: 200, finalPath: SA_HOME, markerVisible: true, hydrationErrors: [], cardErrors: [], swControlled: false }, dash('sa')).pass).toBe(true)
  })
})

describe('actionMapProblem (item 3)', () => {
  it('mapped 0 after pages ran -> the blind-allow-list problem', () => {
    expect(actionMapProblem({ mapped: 0, ranAnyPage: true })).toBe('no action ids mapped — chunk format changed?')
  })
  it('mapped 0 but no page ran -> no problem of its own (other failures already carry the exit code)', () => {
    expect(actionMapProblem({ mapped: 0, ranAnyPage: false })).toBeNull()
  })
  it('mapped > 0 -> none', () => {
    expect(actionMapProblem({ mapped: 3, ranAnyPage: true })).toBeNull()
    expect(actionMapProblem({ mapped: 1, ranAnyPage: false })).toBeNull()
  })
})

describe('--admin-email must be an existing user (item 4)', () => {
  it('normalizeEmail trims and lower-cases', () => expect(normalizeEmail('  Ian@X.ph ')).toBe('ian@x.ph'))
  it('pickByEmail matches case-insensitively and demands exactly one hit', () => {
    expect(pickByEmail([{ id: '1', email: 'Ian@X.ph' }], 'ian@x.PH')).toEqual({ id: '1', email: 'Ian@X.ph' })
    expect(pickByEmail([], 'a@b.c')).toBeNull()
    expect(pickByEmail([{ id: '1', email: 'other@x.ph' }], 'a@b.c')).toBeNull()
    expect(pickByEmail([{ id: '1', email: 'a@b.c' }, { id: '2', email: 'A@B.C' }], 'a@b.c')).toBeNull() // ambiguous
    expect(pickByEmail([{ id: '1', email: '' }], '')).toBeNull()
  })
  // A fake service-role client: the profiles query and auth.admin.getUserById.
  const fakeAdmin = (rows: unknown[], authEmail: string | null, err: unknown = null) => {
    const calls: string[] = []
    const q: any = { select: () => q, ilike: (_c: string, v: string) => { calls.push(`ilike ${v}`); return q }, limit: () => Promise.resolve({ data: rows, error: err }) }
    return { calls, from: (t: string) => { calls.push(`from ${t}`); return q }, auth: { admin: { getUserById: async (id: string) => { calls.push(`getUserById ${id}`); return { data: { user: authEmail ? { id, email: authEmail } : null } } } } } }
  }
  it('resolves a profile whose auth user has the same email', async () => {
    const a = fakeAdmin([{ id: 'u1', email: 'ian@x.ph' }], 'ian@x.ph')
    await expect(resolveExistingUser(a, 'Ian@X.ph')).resolves.toEqual({ id: 'u1', email: 'ian@x.ph' })
  })
  it('throws (exit 2 upstream) when no profile has that email — a magic link would CREATE the user', async () => {
    await expect(resolveExistingUser(fakeAdmin([], null), 'nobody@x.ph')).rejects.toThrow(/no existing user/)
  })
  it('throws when the profile exists but its auth user is gone or has a different email', async () => {
    await expect(resolveExistingUser(fakeAdmin([{ id: 'u1', email: 'a@x.ph' }], null), 'a@x.ph')).rejects.toThrow(/no existing user/)
    await expect(resolveExistingUser(fakeAdmin([{ id: 'u1', email: 'a@x.ph' }], 'b@x.ph'), 'a@x.ph')).rejects.toThrow(/no existing user/)
  })
  it('throws on a query error and on a blank email, never resolving', async () => {
    await expect(resolveExistingUser(fakeAdmin([], null, { message: 'boom' }), 'a@x.ph')).rejects.toThrow(/boom/)
    await expect(resolveExistingUser(fakeAdmin([], null), '   ')).rejects.toThrow()
  })
  it('escapes LIKE wildcards so a _ in the address cannot match another user', async () => {
    const a = fakeAdmin([], null)
    await resolveExistingUser(a, 'a_b%@x.ph').catch(() => {})
    expect(a.calls).toContain('ilike a\\_b\\%@x.ph')
  })
})

describe('resolveTarget (item 6)', () => {
  const mk = (emp: unknown, empErr: unknown, authEmail: string | null, dets: unknown[] = []) => {
    const eq: string[] = []
    const emps: any = { select: () => emps, eq: (c: string, v: string) => { eq.push(`${c}=${v}`); return emps }, maybeSingle: async () => ({ data: emp, error: empErr }) }
    const detq: any = { select: () => detq, eq: () => detq, order: () => detq, limit: async () => ({ data: dets }) }
    return { eq, from: (t: string) => (t === 'employees' ? emps : detq), auth: { admin: { getUserById: async () => ({ data: { user: authEmail ? { email: authEmail } : null } }) } } }
  }
  const emp = { id: 'e1', full_name: 'A B', user_id: 'u1', employee_type: 'supervisor' }
  it('resolves a guard-code target (eq guard_code) and the primary login email', async () => {
    const a = mk({ ...emp, employee_type: 'guard' }, null, 'g@x.ph')
    const r = await resolveTarget(a, { kind: 'guard', code: '777' })
    expect(a.eq).toEqual(['guard_code=777'])
    expect(r).toMatchObject({ role: 'guard', targetEmail: 'g@x.ph', det: undefined })
  })
  it('an employee target uses id; a supervisor gets a detachment unless --det is given', async () => {
    const a = mk(emp, null, 's@x.ph', [{ detachment_id: 'D9' }])
    expect((await resolveTarget(a, { kind: 'employee', id: 'e1' }, { withDet: true })).det).toBe('D9')
    expect(a.eq).toEqual(['id=e1'])
    expect((await resolveTarget(a, { kind: 'employee', id: 'e1' }, { withDet: true, det: 'D1' })).det).toBe('D1')
    expect((await resolveTarget(a, { kind: 'employee', id: 'e1' })).det).toBeUndefined() // cold-start: no lookup
  })
  it('throws for: not found, no login, a non-portal role, a login with no email', async () => {
    await expect(resolveTarget(mk(null, null, 'x'), { kind: 'guard', code: '1' })).rejects.toThrow(/Target not found/)
    await expect(resolveTarget(mk({ ...emp, user_id: null }, null, 'x'), { kind: 'guard', code: '1' })).rejects.toThrow(/Target not found/)
    await expect(resolveTarget(mk({ ...emp, employee_type: 'office' }, null, 'x'), { kind: 'guard', code: '1' })).rejects.toThrow(/not a portal role/)
    await expect(resolveTarget(mk(emp, null, null), { kind: 'guard', code: '1' })).rejects.toThrow(/no email/)
  })
})

describe('makeRevoker + describeUnrevoked (items 6, 7)', () => {
  it('revokes once, applies the result, and flags a failure through onResult', async () => {
    const minted = [{ label: 'target login', accessToken: 'A' }, { label: 'bootstrap admin', accessToken: 'B' }]
    const mints = createMintTracker()
    const seen: string[] = []
    const results: unknown[] = []
    const rv = makeRevoker({ mints, minted, signOut: async (t: string) => { seen.push(t); return { error: t === 'B' ? new Error('x') : null } }, onResult: (r: unknown) => results.push(r) })
    const [a, b] = await Promise.all([rv.revoke(), rv.revoke()])
    expect(a).toBe(b)
    expect(seen).toEqual(['A', 'B'])
    expect(mints.closing).toBe(true)
    expect(results).toEqual([{ minted: 2, revoked: 1, failed: ['bootstrap admin'] }])
    expect(rv.unrevoked()).toEqual(['bootstrap admin'])
  })
  it('unrevoked() lists every registered session until its signOut succeeds', async () => {
    const minted = [{ label: 'one', accessToken: 'A' }]
    const rv = makeRevoker({ mints: createMintTracker(), minted, signOut: () => new Promise(() => {}), onResult: () => {} })
    void rv.revoke()
    await new Promise((r) => setTimeout(r, 5))
    expect(rv.unrevoked()).toEqual(['one'])
  })
  it('describeUnrevoked says how many and which, and is empty-safe', () => {
    expect(describeUnrevoked(['target login', 'bootstrap admin'])).toMatch(/2 session\(s\)[\s\S]*target login, bootstrap admin[\s\S]*revoke/i)
    expect(describeUnrevoked([])).toMatch(/0 session\(s\)|all sessions/i)
  })
})

describe('Stop button name (item 5)', () => {
  it('is the exact label ImpersonationBanner renders inside the stopImpersonation form', () => {
    const src = readFileSync(join(__dirname, '../../components/ImpersonationBanner.tsx'), 'utf8')
    expect(src).toContain('<form action={stopImpersonation}>')
    expect(src).toMatch(new RegExp(`>\\s*${STOP_BUTTON_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*<`))
  })
})

// smoke-cold-start.mjs visits its pages without selectPages, so its own selection must never carry a
// render writer (guard /dashboard can land on /dashboard/training, which writes during GET).
import { coldStartPages } from '../lib/smoke-hydration.mjs'
describe('coldStartPages', () => {
  it.each(['guard', 'sa', 'supervisor'] as const)('%s: two pages, none a render writer', (role) => {
    const specs = coldStartPages(role)
    expect(specs).toHaveLength(2)
    expect(specs.filter((s) => s.renderWrites)).toEqual([])
  })
  it('guard skips /dashboard (a render writer) and starts at the guard home', () => {
    expect(coldStartPages('guard').map((s) => s.path)).toEqual(['/dashboard/reports/guard', '/dashboard/reports/guard/soundoff'])
  })
})
