import { describe, expect, it } from 'vitest'
import { existsResultToBool, planBackfill, reconcile, settleAfterUpload, skipReason, trustThumb } from '../lib/photo-thumb-backfill.mjs'

type Row = { name: string; size: number | null; created_at: string; owner_id: string | null; mimetype: string | null }
const row = (name: string, o: Partial<Row> = {}): Row => ({ name, size: 1000, created_at: '2026-10-01T00:00:00Z', owner_id: 'u1', mimetype: 'image/jpeg', ...o })

describe('skipReason', () => {
  it('candidate for an ordinary image', () => {
    expect(skipReason(row('sound/u1/1.jpg'))).toBeNull()
    expect(skipReason(row('sound/u1/1.png', { mimetype: 'image/png' }))).toBeNull()
    expect(skipReason(row('sound/u1/1.jpg', { mimetype: null }))).toBeNull()   // type from the extension
  })
  it('skips folders, thumbnails, guard-movements/ and non-images, each for exactly one reason', () => {
    expect(skipReason(row('sound/.emptyFolderPlaceholder', { size: 0 }))).toBe('folder')
    expect(skipReason(row('sound', { size: null }))).toBe('folder')
    expect(skipReason(row('a/b.jpg.thumb.jpg'))).toBe('thumb')
    expect(skipReason(row('guard-movements/s1/u1/m.jpg.thumb.jpg'))).toBe('thumb')
    expect(skipReason(row('guard-movements/s1/u1/m.jpg'))).toBe('guard-movements')
    expect(skipReason(row('a/b.pdf', { mimetype: 'application/pdf' }))).toBe('not-image')
    expect(skipReason(row('a/b.heic', { mimetype: 'image/heic' }))).toBe('not-image')
    expect(skipReason(row('a/b.pdf', { mimetype: null }))).toBe('not-image')
  })
})

describe('trustThumb (trusted iff original exists AND (thumb owner null OR equals the original owner))', () => {
  const orig = row('a/b.jpg', { owner_id: 'u1' })
  it('trusts a service-role thumbnail and a same-owner thumbnail of an existing original', () => {
    expect(trustThumb(row('a/b.jpg.thumb.jpg', { owner_id: null }), orig)).toEqual({ trusted: true, reason: 'service-role' })
    expect(trustThumb(row('a/b.jpg.thumb.jpg', { owner_id: 'u1' }), orig)).toEqual({ trusted: true, reason: 'same-owner' })
  })
  it('refuses a thumbnail with no original, a foreign owner, an owner on a null-owner original, and guard-movements/', () => {
    expect(trustThumb(row('a/gone.jpg.thumb.jpg', { owner_id: null }), undefined)).toEqual({ trusted: false, reason: 'no-original' })
    expect(trustThumb(row('a/b.jpg.thumb.jpg', { owner_id: 'u2' }), orig)).toEqual({ trusted: false, reason: 'owner-mismatch' })
    expect(trustThumb(row('a/b.jpg.thumb.jpg', { owner_id: 'u1' }), row('a/b.jpg', { owner_id: null }))).toEqual({ trusted: false, reason: 'owner-mismatch' })
    expect(trustThumb(row('guard-movements/s/u/m.jpg.thumb.jpg', { owner_id: null }), row('guard-movements/s/u/m.jpg'))).toEqual({ trusted: false, reason: 'refused-name' })
  })
})

describe('planBackfill', () => {
  const rows = [
    row('a/1.jpg'),                                                      // needs a thumbnail
    row('a/2.jpg'), row('a/2.jpg.thumb.jpg', { owner_id: null }),        // done (trusted, service role)
    row('a/3.jpg'), row('a/3.jpg.thumb.jpg', { owner_id: 'u9' }),        // planted: foreign owner -> deleted + regenerated
    row('a/orphan.jpg.thumb.jpg', { owner_id: null }),                   // thumbnail without an original -> deleted only
    row('guard-movements/s1/u1/m.jpg'),                                  // excluded
    row('a/doc.pdf', { mimetype: 'application/pdf' }),                   // excluded
    row('a/.emptyFolderPlaceholder', { size: 0 }),                       // excluded
    row('b/4.png', { mimetype: 'image/png' }),                           // needs a thumbnail
  ]
  const plan = planBackfill(rows)
  it('plans the originals without a trusted thumbnail, in name order', () => {
    expect(plan.todo.map((t: { name: string }) => t.name)).toEqual(['a/1.jpg', 'a/3.jpg', 'b/4.png'])
    expect(plan.todo.map((t: { thumb: string | null }) => t.thumb)).toEqual(['a/1.jpg.thumb.jpg', 'a/3.jpg.thumb.jpg', 'b/4.png.thumb.jpg'])
    expect(plan.todo.map((t: { replace: boolean }) => t.replace)).toEqual([false, true, false])
    expect(plan.alreadyDone).toBe(1)
  })
  it('reports the untrusted thumbnails with a reason', () => {
    expect(plan.untrusted).toEqual([
      { name: 'a/3.jpg.thumb.jpg', reason: 'owner-mismatch' },
      { name: 'a/orphan.jpg.thumb.jpg', reason: 'no-original' },
    ])
  })
  it('never plans guard-movements/, thumbnails, folders or non-images', () => {
    for (const t of plan.todo as Array<{ name: string }>) {
      expect(t.name.startsWith('guard-movements/')).toBe(false)
      expect(t.name.endsWith('.thumb.jpg')).toBe(false)
      expect(t.name.endsWith('.pdf')).toBe(false)
    }
    expect(plan.skipped).toEqual({ folder: 1, thumb: 3, 'guard-movements': 1, 'not-image': 1 })
  })
  it('every row is a candidate or skipped exactly once: listed + skipped === rows', () => {
    expect(plan.listed + plan.skippedTotal).toBe(rows.length)
    expect(plan.rows).toBe(rows.length)
  })
  it('is idempotent: once the missing thumbnails exist (service role), nothing is left to do', () => {
    const after = [...rows.filter((r) => r.name !== 'a/3.jpg.thumb.jpg' && r.name !== 'a/orphan.jpg.thumb.jpg'),
      row('a/1.jpg.thumb.jpg', { owner_id: null }), row('a/3.jpg.thumb.jpg', { owner_id: null }), row('b/4.png.thumb.jpg', { owner_id: null })]
    const second = planBackfill(after)
    expect(second.todo).toEqual([])
    expect(second.untrusted).toEqual([])
  })
})

describe('reconcile', () => {
  const plan = planBackfill([row('a/1.jpg'), row('a/1.jpg.thumb.jpg', { owner_id: null }), row('guard-movements/x/y/z.jpg')])
  it('ok only when listed + skipped equals the count AND the number of rows read', () => {
    expect(reconcile(plan, 3).ok).toBe(true)
    expect(reconcile(plan, '3').ok).toBe(true)       // bigint-ish counts arrive as numbers or strings
    expect(reconcile(plan, 4).ok).toBe(false)         // a row missing from the listing
    expect(reconcile(plan, 2).ok).toBe(false)         // the bucket shrank / duplicates in the walk
  })
})

describe('settleAfterUpload (R12-B1: a thumbnail must not outlive an original that retention claimed)', () => {
  const t = { name: 'guard-soundoffs/u/a.jpg', thumb: 'guard-soundoffs/u/a.jpg.thumb.jpg' }
  const io = (o: { exists?: boolean | Error; ledger?: object | null | Error; removeFails?: boolean }) => {
    const removed: string[] = []
    return {
      removed,
      originalExists: async () => { if (o.exists instanceof Error) throw o.exists; return o.exists ?? true },
      ledgerRow: async () => { if (o.ledger instanceof Error) throw o.ledger; return o.ledger ?? null },
      removeThumb: async (n: string) => { if (o.removeFails) throw new Error('remove failed'); removed.push(n) },
    }
  }
  it('keeps the thumbnail while the original exists and has no ledger row', async () => {
    const x = io({})
    expect(await settleAfterUpload(t, x)).toEqual({ kept: true })
    expect(x.removed).toEqual([])
  })
  it('removes its own thumbnail when the original was claimed or retired (a ledger row, any state)', async () => {
    for (const state of ['claimed', 'removed', 'marked']) {
      const x = io({ ledger: { state } })
      expect(await settleAfterUpload(t, x)).toEqual({ kept: false, reason: 'original-retired' })
      expect(x.removed).toEqual([t.thumb])
    }
  })
  it('removes its own thumbnail when the original is already gone from storage', async () => {
    const x = io({ exists: false })
    expect(await settleAfterUpload(t, x)).toEqual({ kept: false, reason: 'original-gone' })
    expect(x.removed).toEqual([t.thumb])
  })
  it('fails closed: when the re-check errors the thumbnail is removed and the error is thrown', async () => {
    const x = io({ ledger: new Error('boom') })
    await expect(settleAfterUpload(t, x)).rejects.toThrow(/re-check failed, thumbnail removed: boom/)
    expect(x.removed).toEqual([t.thumb])
  })
  it('surfaces a failed removal instead of reporting the thumbnail as handled', async () => {
    await expect(settleAfterUpload(t, io({ ledger: { state: 'claimed' }, removeFails: true }))).rejects.toThrow('remove failed')
  })
})

describe('existsResultToBool (R13-F1: the storage client returns { data: false, error } for a missing object)', () => {
  it('returns true for { data: true, error: null }', () => {
    expect(existsResultToBool({ data: true, error: null })).toBe(true)
  })
  it('returns false, without throwing, for { data: false, error: <StorageError> } (object is gone)', () => {
    expect(existsResultToBool({ data: false, error: { name: 'StorageApiError', message: 'Not Found', status: 404 } })).toBe(false)
  })
  it('returns false for { data: false, error: null }', () => {
    expect(existsResultToBool({ data: false, error: null })).toBe(false)
  })
  it('throws on a real error ({ data: null, error })', () => {
    expect(() => existsResultToBool({ data: null, error: { message: 'permission denied' } })).toThrow(/exists: permission denied/)
  })
  it('makes settleAfterUpload report original-gone (not a failure) for a missing original', async () => {
    const removed: string[] = []
    const res = await settleAfterUpload({ name: 'a/b.jpg', thumb: 'a/b.jpg.thumb.jpg' }, {
      originalExists: async () => existsResultToBool({ data: false, error: { message: 'Not Found', status: 404 } }),
      ledgerRow: async () => null,
      removeThumb: async (th: string) => { removed.push(th) },
    })
    expect(res).toEqual({ kept: false, reason: 'original-gone' })
    expect(removed).toEqual(['a/b.jpg.thumb.jpg'])
  })
})
