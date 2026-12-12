import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ATTACHMENT_COLUMNS } from '@/lib/movements/attachment-ref'
import {
  ACTIONS, attachmentColumns, buildPlan, classifyCas, decideDestination, enumerateRefs, planRef, reconcileListing, refKey, residualReport,
} from '../lib/movement-attachment-move.mjs'

const BASE = 'https://proj.supabase.co/storage/v1/object/public/photos/'
const url = (path: string, host = BASE) => `${host}${path}`
const src = (...names: string[]) => new Map(names.map((n) => [n, { size: 100 }]))
const ctx = (source: Map<string, { size: number }>, dest = new Map<string, { size: number }>()) => ({ source, dest })
const ref = (value: string, o: Record<string, unknown> = {}) => ({ table: 'guard_movement_reports', id: 'm1', column: 'el_attachment_url', kind: 'scalar', scope: 'movement', value, ...o })

describe('attachmentColumns / enumerateRefs', () => {
  it('lists exactly the 22 allowlisted columns (parity with ATTACHMENT_COLUMNS) with the right scope and kind', () => {
    const cols = attachmentColumns()
    expect(cols).toHaveLength(22)
    expect(cols.filter((c: { kind: string }) => c.kind === 'array').map((c: { column: string }) => c.column)).toEqual(['photo_urls'])
    expect(cols.filter((c: { scope: string }) => c.scope === 'ias').map((c: { table: string; column: string }) => `${c.table}.${c.column}`)).toEqual(['ias_records.guard_explanation_url'])
    expect(cols.length).toBe(
      Object.values(ATTACHMENT_COLUMNS).reduce((n, c) => n + c.scalar.length + c.array.length, 0),
    )
  })

  it('reads scalars, array elements and ias_records.guard_explanation_url; skips null / empty; collapses a duplicate array element', () => {
    const a = url('guard-movements/s/u/1.jpg')
    const b = url('guard-movements/s/u/2.jpg')
    const refs = enumerateRefs('guard_movement_reports', [
      { id: 'm1', el_attachment_url: a, sl_attachment_url: null, tl_attachment_url: '', photo_urls: [a, b, b, null] },
    ])
    expect(refs.map((r: { column: string; value: string }) => `${r.column}=${r.value}`)).toEqual([
      `el_attachment_url=${a}`, `photo_urls=${a}`, `photo_urls=${b}`,
    ])
    const ias = enumerateRefs('ias_records', [{ id: 'i1', guard_explanation_url: url('discipline/ias_guard_explanation/u/x.pdf') }])
    expect(ias).toEqual([expect.objectContaining({ table: 'ias_records', column: 'guard_explanation_url', scope: 'ias' })])
    expect(enumerateRefs('leave_3rd_day_status', [{ id: 't1', attachment_url: null }])).toEqual([])
  })
})

describe('planRef: the source object comes from the PARSED path, never from the stored host', () => {
  it('moves a legacy URL: source = the parsed path, destination name = source name byte-for-byte', () => {
    const p = planRef(ref(url('guard-movements/s/u/1.jpg')), ctx(src('guard-movements/s/u/1.jpg')))
    expect(p).toMatchObject({ action: 'move', source: 'guard-movements/s/u/1.jpg', newValue: 'movement-documents/guard-movements/s/u/1.jpg', destExists: false })
  })

  it('ignores the stored host (an attacker host still resolves to the project object named by the path)', () => {
    const p = planRef(ref(url('guard-movements/s/u/1.jpg', 'https://evil.example/storage/v1/object/public/photos/')), ctx(src('guard-movements/s/u/1.jpg')))
    expect(p.action).toBe('move')
    expect(JSON.stringify(p)).not.toContain('evil.example')
  })

  it('a literal %41 object is read RAW first: raw exists -> that exact name is the source and the destination keeps the %41', () => {
    const p = planRef(ref(url('guard-movements/s/u/a%41.jpg')), ctx(src('guard-movements/s/u/a%41.jpg')))
    expect(p).toMatchObject({ action: 'move', source: 'guard-movements/s/u/a%41.jpg', newValue: 'movement-documents/guard-movements/s/u/a%41.jpg' })
  })

  it('only the DECODED reading exists -> that decoded name is the source (and a destination ref the grammar refuses is reported, not written)', () => {
    const p = planRef(ref(url('guard-movements/s/u/a%20b.jpg')), ctx(src('guard-movements/s/u/a b.jpg')))
    expect(p).toMatchObject({ action: 'dest-ref-invalid', source: 'guard-movements/s/u/a b.jpg' })   // a space is not URL-safe: never a stored private ref
    const q = planRef(ref(url('guard-movements/s/u/a%41.jpg')), ctx(src('guard-movements/s/u/aA.jpg')))
    expect(q).toMatchObject({ action: 'move', source: 'guard-movements/s/u/aA.jpg' })
  })

  it('raw AND decoded exist as DISTINCT objects -> skip and report, nothing is planned to move', () => {
    const p = planRef(ref(url('guard-movements/s/u/a%41.jpg')), ctx(src('guard-movements/s/u/a%41.jpg', 'guard-movements/s/u/aA.jpg')))
    expect(p).toEqual({ action: 'both-exist', raw: 'guard-movements/s/u/a%41.jpg', decoded: 'guard-movements/s/u/aA.jpg' })
    const plan = buildPlan([ref(url('guard-movements/s/u/a%41.jpg'))], ctx(src('guard-movements/s/u/a%41.jpg', 'guard-movements/s/u/aA.jpg')))
    expect(plan.copies).toEqual([])
    expect(plan.reports).toEqual([expect.objectContaining({ action: 'both-exist' })])
  })

  it('reports a missing source, an out-of-namespace URL, an invalid value; skips an already private reference', () => {
    expect(planRef(ref(url('guard-movements/s/u/gone.jpg')), ctx(src())).action).toBe('source-missing')
    expect(planRef(ref(url('soundoffs/u/x.jpg')), ctx(src('soundoffs/u/x.jpg'))).action).toBe('out-of-scope')
    expect(planRef(ref(url('discipline/ias_guard_explanation/u/x.pdf')), ctx(src('discipline/ias_guard_explanation/u/x.pdf'))).action).toBe('out-of-scope')   // movement column, ias namespace
    expect(planRef(ref('https://x/storage/v1/object/public/photos/guard-movements/a.jpg?token=1'), ctx(src())).action).toBe('invalid')
    expect(planRef(ref('movement-documents/guard-movements/s/u/1.jpg'), ctx(src())).action).toBe('already-private')
  })

  it('an IAS explanation keeps its discipline/ias_guard_explanation/ name in the private bucket', () => {
    const name = 'discipline/ias_guard_explanation/u1/9-x.pdf'
    const p = planRef(ref(url(name), { table: 'ias_records', column: 'guard_explanation_url', scope: 'ias' }), ctx(src(name)))
    expect(p).toMatchObject({ action: 'move', source: name, newValue: `movement-documents/${name}` })
  })

  it('restart is idempotent: a rewritten row is already-private, an existing destination is planned as destExists (verified later, never overwritten)', () => {
    const name = 'guard-movements/s/u/1.jpg'
    const dest = new Map([[name, { size: 100 }]])
    expect(planRef(ref(url(name)), ctx(src(name), dest))).toMatchObject({ action: 'move', destExists: true, dstSize: 100 })
    expect(planRef(ref(`movement-documents/${name}`), ctx(src(name), dest)).action).toBe('already-private')
  })
})

describe('buildPlan', () => {
  it('copies each distinct source once, with every reference to it', () => {
    const name = 'guard-movements/s/u/1.jpg'
    const refs = [ref(url(name), { id: 'm1' }), ref(url(name), { id: 'm2', column: 'photo_urls', kind: 'array' })]
    const plan = buildPlan(refs, ctx(src(name)))
    expect(plan.copies).toHaveLength(1)
    expect(plan.copies[0].refs).toHaveLength(2)
    expect(plan.counts.move).toBe(2)
  })
})

describe('decideDestination: an existing destination is accepted only when size AND sha256 match', () => {
  const ok = { srcSize: 100, srcSha: 'aa', dstSize: 100, dstSha: 'aa' }
  it('verified when both match', () => expect(decideDestination(ok)).toBe('verified'))
  it('conflict when the sha differs or the size differs (a pre-existing foreign object is never adopted)', () => {
    expect(decideDestination({ ...ok, dstSha: 'bb' })).toBe('conflict')
    expect(decideDestination({ ...ok, dstSize: 99 })).toBe('conflict')
  })
  it('verify-failed for a copy this run made that does not match; a missing hash never verifies', () => {
    expect(decideDestination({ ...ok, dstSha: 'bb', fresh: true })).toBe('verify-failed')
    expect(decideDestination({ ...ok, srcSha: '', dstSha: '' })).toBe('conflict')
  })
})

describe('classifyCas: a conflict or a retired source leaves the row legacy for the next pass', () => {
  it('true -> rewritten', () => expect(classifyCas({ data: true, error: null })).toBe('rewritten'))
  it('false (row changed since the plan) -> replan', () => expect(classifyCas({ data: false, error: null })).toBe('replan-changed'))
  it('EW410 -> replan (the source was claimed for removal between plan and rewrite)', () => {
    expect(classifyCas({ data: null, error: { code: 'EW410', message: 'storage_ref_retired' } })).toBe('replan-retired')
    expect(classifyCas({ data: null, error: { message: 'storage_ref_retired', details: 'x' } })).toBe('replan-retired')
  })
  it('any other error is an error', () => expect(classifyCas({ data: null, error: { code: '22023', message: 'not an attachment column' } })).toBe('error'))
})

describe('residualReport', () => {
  const objs = ['guard-movements/s/u/1.jpg', 'guard-movements/s/u/2.jpg', 'discipline/ias_guard_explanation/u/3.pdf', 'guard-movements/s/u/2.jpg.thumb.jpg']
    .map((name) => ({ name, size: 5 }))
  it('splits referenced (blocker vs pending move), unreferenced (the cron removes) and unmatched values', () => {
    const refs = [
      ref(url('guard-movements/s/u/1.jpg'), { id: 'm1' }),
      ref(url('guard-movements/s/u/missing.jpg'), { id: 'm9' }),
      ref('movement-documents/guard-movements/s/u/2.jpg', { id: 'm2' }),
    ]
    const pending = new Set([refKey(refs[0])])
    const r = residualReport([...objs, { name: 'guard-movements/.emptyFolderPlaceholder', size: 0 }, { name: 'guard-movements/s', size: null }], refs, pending)
    expect(r.referenced).toEqual([{ name: 'guard-movements/s/u/1.jpg', refs: ['guard_movement_reports.el_attachment_url.m1'], pending: true }])
    expect(r.unreferenced).toEqual(['discipline/ias_guard_explanation/u/3.pdf', 'guard-movements/s/u/2.jpg', 'guard-movements/s/u/2.jpg.thumb.jpg'])
    expect(r.unmatched).toEqual([expect.objectContaining({ reason: 'no object' })])
    expect(residualReport(objs, refs).referenced[0].pending).toBe(false)   // not planned this pass = a blocker
  })
  it('a decoded-reading reference also blocks its object', () => {
    const r = residualReport([{ name: 'guard-movements/s/u/aA.jpg', size: 5 }], [ref(url('guard-movements/s/u/a%41.jpg'), { id: 'm3' })])
    expect(r.referenced).toEqual([expect.objectContaining({ name: 'guard-movements/s/u/aA.jpg', refs: ['guard_movement_reports.el_attachment_url.m3'] })])
  })
})

describe('reconcileListing', () => {
  it('ok only when the listed rows equal the database count', () => {
    expect(reconcileListing(10, '10').ok).toBe(true)
    expect(reconcileListing(9, 10).ok).toBe(false)
    expect(reconcileListing(0, null).ok).toBe(false)
  })
})

describe('the source is never touched before the copy is verified, and a rerun is idempotent (#1961, #1985, #2019, #2035)', () => {
  it('a destination is accepted only after size AND sha256 match: a missing or different hash is never verified', () => {
    expect(decideDestination({ srcSize: 5, srcSha: 'a', dstSize: 5, dstSha: 'a' })).toBe('verified')
    for (const bad of [{ dstSha: 'b' }, { dstSha: undefined }, { dstSize: 4 }, { srcSha: '', dstSha: '' }]) {
      expect(decideDestination({ srcSize: 5, srcSha: 'a', dstSize: 5, dstSha: 'a', ...bad } as never)).not.toBe('verified')
    }
  })

  it('in the script the copy is checked (decideDestination) before any row is rewritten, and a non-verified copy skips the rewrite', () => {
    const script = readFileSync(new URL('../storage-cleanup/move-movement-attachments.mjs', import.meta.url), 'utf8')
    const copy = script.indexOf('.copy(')
    const verdict = script.indexOf('decideDestination({')
    const skip = script.indexOf("if (verdict !== 'verified')")
    const cas = script.indexOf("rpc('movement_attachment_cas'")
    expect(copy).toBeGreaterThan(-1)
    expect(copy).toBeLessThan(verdict)
    expect(verdict).toBeLessThan(skip)
    expect(skip).toBeLessThan(cas)
    expect(script.slice(skip, cas)).toMatch(/continue/)   // not verified: the references stay legacy, the CAS is never reached
    expect(script).not.toMatch(/SOURCE_BUCKET\)\.(remove|move)\(/)   // and nothing removes or moves the source at all
  })

  it('a rerun is idempotent: after the rows are rewritten the same plan has nothing to move, and a pre-existing destination is only verified', () => {
    const refs = [ref(url('guard-movements/s1/u1/a.pdf'), { id: 'm1' }), ref(url('guard-movements/s1/u1/b.pdf'), { id: 'm2' })]
    const first = buildPlan(refs, ctx(src('guard-movements/s1/u1/a.pdf', 'guard-movements/s1/u1/b.pdf')))
    expect(first.copies.map((c: { source: string }) => c.source)).toEqual(['guard-movements/s1/u1/a.pdf', 'guard-movements/s1/u1/b.pdf'])
    expect(first.copies.every((c: { destExists: boolean }) => c.destExists === false)).toBe(true)
    // pass 1 copied and rewrote both rows (the source stays in photos for the cron to remove later)
    const rewritten = first.copies.flatMap((c: { refs: Array<Record<string, unknown>>; newValue: string }) => c.refs.map((r) => ({ ...r, value: c.newValue })))
    const second = buildPlan(rewritten, ctx(src('guard-movements/s1/u1/a.pdf', 'guard-movements/s1/u1/b.pdf'), src('guard-movements/s1/u1/a.pdf', 'guard-movements/s1/u1/b.pdf')))
    expect(second.copies).toEqual([])
    expect(second.counts['already-private']).toBe(2)
    expect(second.counts.move).toBe(0)
    // a crash between copy and rewrite: the rows are still legacy but the destination exists -> planned as destExists (verified, never re-copied)
    const crashed = buildPlan(refs, ctx(src('guard-movements/s1/u1/a.pdf'), src('guard-movements/s1/u1/a.pdf')))
    expect(crashed.copies[0]).toMatchObject({ source: 'guard-movements/s1/u1/a.pdf', destExists: true })
    // planning is a pure function of its input
    expect(JSON.stringify(buildPlan(refs, ctx(src('guard-movements/s1/u1/a.pdf', 'guard-movements/s1/u1/b.pdf'))).copies)).toBe(JSON.stringify(first.copies))
  })
})

describe('never deletes', () => {
  it('no planned action is a delete, and the script has no remove / delete call at all', () => {
    expect(ACTIONS.filter((a: string) => /delete|remove/.test(a))).toEqual([])
    const script = readFileSync(new URL('../storage-cleanup/move-movement-attachments.mjs', import.meta.url), 'utf8')
    const code = script.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
    expect(code).not.toMatch(/\.remove\(|\.delete\(|\.rm\(|unlink|DELETE\s/i)
    expect(code).toContain('movement_attachment_cas')
    expect(code).toMatch(/\.copy\(/)
  })
})
