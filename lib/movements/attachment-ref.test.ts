import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import {
  ATTACHMENT_COLUMNS, MOVEMENT_ATTACHMENT_COLS, attachmentFileName, iasAttachmentHref, isLegacyUrl, isOwnIasRef, isPrivateRef,
  movementAttachmentHref, inScope, ownPublicPhotosUrl, parseAttachmentRef, privateRef, thirdDayAttachmentHref,
} from './attachment-ref'

const BASE = 'http://127.0.0.1:54321/storage/v1/object/public/photos/'
const TABLES = ['guard_movement_reports', 'leave_3rd_day_status', 'ias_records'] as const

// The SAME table-driven fixture runs through the SQL parse (scripts/sql-arms/20261019122100-movement-documents.mjs): one grammar, two implementations.
describe('parseAttachmentRef == movement_ref_parse (shared fixture)', () => {
  const cases = JSON.parse(fs.readFileSync('lib/movements/attachment-ref.fixture.json', 'utf8')) as Array<{ name: string; ref: string; kind: string; path?: string }>
  it('has the cases the security review asked for', () => {
    const names = cases.map((c) => c.name).join('|')
    for (const w of ['literal %41', 'encoded slash', 'trailing space', 'leading space', 'query', 'fragment', 'foreign host', 'legacy http', 'dot-dot', 'double prefix', 'uppercase prefix', 'empty key']) expect(names).toContain(w)
  })
  for (const c of cases) {
    it(c.name, () => {
      const p = parseAttachmentRef(c.ref)
      const kind = p === null ? 'empty' : p.kind
      expect(kind).toBe(c.kind)
      if (p?.kind === 'private') expect(p.key).toBe(c.path)
      if (p?.kind === 'legacy') expect(p.path).toBe(c.path)
    })
  }
})

describe('parseAttachmentRef helpers', () => {
  it('privateRef round-trips; isLegacyUrl / isPrivateRef follow the parse', () => {
    expect(parseAttachmentRef(privateRef('ias/u/x.pdf'))).toEqual({ kind: 'private', key: 'ias/u/x.pdf' })
    expect(isPrivateRef(privateRef('k/x'))).toBe(true)
    expect(isPrivateRef(`${BASE}k`)).toBe(false)
    expect(isLegacyUrl(`${BASE}k/x.jpg`)).toBe(true)
    expect(isLegacyUrl(`${BASE}k/x.jpg?x=1`)).toBe(false)
    expect(isLegacyUrl(null)).toBe(false)
  })
  it('isOwnIasRef accepts only ias/<own uid>/<file>', () => {
    expect(isOwnIasRef('movement-documents/ias/u1/f.pdf', 'u1')).toBe(true)
    expect(isOwnIasRef('movement-documents/ias/u2/f.pdf', 'u1')).toBe(false)
    expect(isOwnIasRef('movement-documents/guard-movements/s/u1/f.pdf', 'u1')).toBe(false)
    expect(isOwnIasRef('movement-documents/ias/u1/a/f.pdf', 'u1')).toBe(false)
    expect(isOwnIasRef(`${BASE}ias/u1/f.pdf`, 'u1')).toBe(false)
  })
  it('namespace per column (the route 404s a mismatch); a moved IAS key keeps its source folder', () => {
    const p = (v: string) => parseAttachmentRef(v)
    expect(inScope(p('movement-documents/guard-movements/s/u/a.jpg'), 'movement')).toBe(true)
    expect(inScope(p('movement-documents/guard-movements/s/u/a.jpg'), 'ias')).toBe(false)
    expect(inScope(p('movement-documents/ias/u/a.pdf'), 'ias')).toBe(true)
    expect(inScope(p('movement-documents/ias/u/a.pdf'), 'movement')).toBe(false)
    expect(inScope(p('movement-documents/discipline/ias_guard_explanation/u/a.pdf'), 'ias')).toBe(false)
    expect(inScope(p('movement-documents/discipline/ias_guard_explanation/u/a.pdf'), 'ias', true)).toBe(true)
    expect(inScope(p(`${BASE}guard-movements/u/a.jpg`), 'movement')).toBe(true)
    expect(inScope(p(`${BASE}discipline/ias_guard_explanation/u/a.pdf`), 'ias')).toBe(true)
    expect(inScope(p(`${BASE}discipline/ias_guard_explanation/u/a.pdf`), 'movement')).toBe(false)
    expect(inScope(null, 'movement')).toBe(false)
  })
  it('ownPublicPhotosUrl uses the project origin and the raw stored path, never the stored host', () => {
    const p = parseAttachmentRef('https://evil.example/storage/v1/object/public/photos/guard-movements/u/a%2541.jpg')
    expect(p?.kind).toBe('legacy')
    expect(ownPublicPhotosUrl('https://proj.supabase.co/', p as { path: string })).toBe('https://proj.supabase.co/storage/v1/object/public/photos/guard-movements/u/a%2541.jpg')
  })
})

describe('route hrefs', () => {
  it('builds relative and absolute links', () => {
    expect(movementAttachmentHref('m1', 'sl_attachment_url')).toBe('/api/movements/attachment?m=m1&col=sl_attachment_url')
    expect(movementAttachmentHref('m1', 'photo_urls', 2, 'https://x.test')).toBe('https://x.test/api/movements/attachment?m=m1&col=photo_urls&i=2')
    expect(thirdDayAttachmentHref('t1')).toBe('/api/movements/attachment?t=t1')
    expect(iasAttachmentHref('i1')).toBe('/api/movements/attachment?ias=i1')
  })
  it('attachmentFileName reads the last segment of either form', () => {
    expect(attachmentFileName('movement-documents/guard-movements/s/u/12-ab.pdf')).toBe('12-ab.pdf')
    expect(attachmentFileName(`${BASE}guard-movements/u/my%20file.jpg`)).toBe('my file.jpg')
    expect(attachmentFileName(null)).toBe('attachment')
  })
})

// The TS list, R's registry and A's CAS allowlist are three copies of one fact: they may never drift.
describe('ATTACHMENT_COLUMNS parity with the SQL', () => {
  const rows = (sql: string) => [...sql.matchAll(/\(\s*'([a-z_0-9]+)'\s*,\s*'([a-z_0-9]+)'\s*,\s*'(scalar|array)'(?:\s*,\s*'[a-z-]+')?\s*\)/g)].map((m) => `${m[1]}.${m[2]}.${m[3]}`)
  const ts = TABLES.flatMap((t) => [
    ...ATTACHMENT_COLUMNS[t].scalar.map((c) => `${t}.${c}.scalar`),
    ...ATTACHMENT_COLUMNS[t].array.map((c) => `${t}.${c}.array`),
  ]).sort()

  it('equals the registry of 20261019121900 for the three tables', () => {
    const reg = fs.readFileSync('supabase/migrations/20261019121900_storage_retirements.sql', 'utf8')
    const body = reg.slice(reg.indexOf('FUNCTION public.storage_reference_arms()'), reg.indexOf('FUNCTION public.storage_ref_candidates'))
    const fromSql = rows(body).filter((r) => TABLES.some((t) => r.startsWith(`${t}.`))).sort()
    expect(ts.length).toBe(22)
    expect(ts).toEqual(fromSql)
  })

  it('equals the CAS allowlist of 20261019122100', () => {
    const mig = fs.readFileSync('supabase/migrations/20261019122100_movement_documents_private.sql', 'utf8')
    const body = mig.slice(mig.indexOf('FUNCTION public.movement_attachment_cas'), mig.indexOf(') AS w(tbl, col, kind)'))
    expect(rows(body).sort()).toEqual(ts)
  })

  it('the route allowlist is the movement table columns only', () => {
    expect(MOVEMENT_ATTACHMENT_COLS).toHaveLength(20)
    expect(MOVEMENT_ATTACHMENT_COLS).toContain('photo_urls')
    expect(MOVEMENT_ATTACHMENT_COLS).not.toContain('attachment_url')
    expect(MOVEMENT_ATTACHMENT_COLS).not.toContain('guard_explanation_url')
  })
})
