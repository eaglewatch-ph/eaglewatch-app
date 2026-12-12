import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

const tables = vi.hoisted(() => ({
  detachment_shift_audit: [] as Record<string, unknown>[],
  detachment_shift_audit_reviews: [] as Record<string, unknown>[],
  profiles: [] as Record<string, unknown>[],
}))
const ctl = vi.hoisted(() => ({ errors: {} as Record<string, unknown>, inSizes: [] as { table: string; n: number }[] }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'order', 'limit', 'range']) q[m] = () => q
      q.in = (_col: string, ids: unknown[]) => {
        ctl.inSizes.push({ table: t, n: ids.length })
        return q
      }
      q.then = (resolve: (v: unknown) => unknown) =>
        resolve(ctl.errors[t] ? { data: null, error: ctl.errors[t] } : { data: tables[t as keyof typeof tables] ?? [], error: null })
      return q
    },
  }),
}))
import { ShiftAuditList } from '../DetachmentShiftAuditTimeline'

beforeEach(() => {
  ctl.errors = {}
  ctl.inSizes = []
  tables.detachment_shift_audit = [
    { id: 'a1', changed_at: '2026-10-05T02:00:00Z', changed_by: 'u-sa', changed_fields: ['duty_ds_start'], old_row: { duty_ds_start: '06:00:00' }, new_row: { duty_ds_start: '07:00:00' } },
    { id: 'a2', changed_at: '2026-10-04T02:00:00Z', changed_by: 'u-sa', changed_fields: ['duty_ds_end'], old_row: { duty_ds_end: '18:00:00' }, new_row: { duty_ds_end: '19:00:00' } },
  ]
  tables.detachment_shift_audit_reviews = [{ audit_id: 'a2', reviewed_by: 'u-ad', reviewed_at: '2026-10-06T01:00:00Z' }]
  tables.profiles = [{ id: 'u-sa', full_name: 'Sally SA' }, { id: 'u-ad', full_name: 'Adam Admin' }]
})

describe('ShiftAuditList', () => {
  it('shows a read-only "Reviewed by …" line on reviewed changes only', async () => {
    const html = renderToStaticMarkup(await ShiftAuditList({ detachmentId: 'd1' }))
    expect(html.match(/Reviewed by Adam Admin/g)).toHaveLength(1)
    expect(html).not.toContain('<button')
  })

  it('a review whose reviewer account is gone reads "Reviewed by a former user"', async () => {
    tables.detachment_shift_audit_reviews = [{ audit_id: 'a2', reviewed_by: null, reviewed_at: '2026-10-06T01:00:00Z' }]
    const html = renderToStaticMarkup(await ShiftAuditList({ detachmentId: 'd1' }))
    expect(html).toContain('Reviewed by a former user')
    expect(html).not.toContain('Unknown user')
  })

  it('shows no review line when the viewer reads zero review rows (non-admin under RLS)', async () => {
    tables.detachment_shift_audit_reviews = []
    expect(renderToStaticMarkup(await ShiftAuditList({ detachmentId: 'd1' }))).not.toContain('Reviewed by')
  })
  it('a failed review read logs a constant message, drops the labels and says so honestly', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    ctl.errors.detachment_shift_audit_reviews = { message: 'boom' }
    const html = renderToStaticMarkup(await ShiftAuditList({ detachmentId: 'd1' }))
    expect(spy).toHaveBeenCalledWith('[shift-audit-timeline] review read failed', expect.objectContaining({ detachmentId: 'd1' }))
    expect(html).not.toContain('Reviewed by')
    expect(html).toContain('Review status could not be loaded')
    expect(html).not.toContain('boom')
    expect(html).toContain('Sally SA')
    spy.mockRestore()
  })

  it('shows no failure note when the review read succeeds', async () => {
    expect(renderToStaticMarkup(await ShiftAuditList({ detachmentId: 'd1' }))).not.toContain('could not be loaded')
  })

  it('reads profile names in chunks, never one .in() of 100 ids', async () => {
    tables.detachment_shift_audit = Array.from({ length: 50 }, (_, i) => ({
      id: `a${i}`, changed_at: '2026-10-05T02:00:00Z', changed_by: `c${i}`, changed_fields: ['duty_ds_start'],
      old_row: { duty_ds_start: '06:00:00' }, new_row: { duty_ds_start: '07:00:00' },
    }))
    tables.detachment_shift_audit_reviews = Array.from({ length: 50 }, (_, i) => ({ audit_id: `a${i}`, reviewed_by: `r${i}`, reviewed_at: '2026-10-06T01:00:00Z' }))
    tables.profiles = []
    await ShiftAuditList({ detachmentId: 'd1' })
    const sizes = ctl.inSizes.filter((x) => x.table === 'profiles').map((x) => x.n)
    expect(sizes.length).toBeGreaterThan(1)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(50)
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(100)
  })

  it('a failed audit read is never "No shift-time changes recorded yet"', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    ctl.errors.detachment_shift_audit = { message: 'boom' }
    const html = renderToStaticMarkup(await ShiftAuditList({ detachmentId: 'd1' }))
    expect(spy).toHaveBeenCalledWith('[shift-audit-timeline] audit read failed', expect.objectContaining({ detachmentId: 'd1' }))
    expect(html).toContain('role="status"')
    expect(html).toContain('Shift-time history could not be loaded. Reload to try again.')
    expect(html).not.toContain('No shift-time changes recorded yet')
    expect(html).not.toContain('boom')
    spy.mockRestore()
  })

  it('a failed names lookup degrades to "Unknown user" with a note instead of throwing', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    ctl.errors.profiles = { message: 'boom' }
    const html = renderToStaticMarkup(await ShiftAuditList({ detachmentId: 'd1' }))
    expect(spy).toHaveBeenCalledWith('[shift-audit-timeline] names read failed', expect.objectContaining({ detachmentId: 'd1' }))
    expect(html).toContain('Unknown user')
    expect(html).toContain('Names could not be loaded')
    expect(html).toContain('Day shift start')
    expect(html).not.toContain('boom')
    spy.mockRestore()
  })

  it('shows no names note when the lookup succeeds', async () => {
    expect(renderToStaticMarkup(await ShiftAuditList({ detachmentId: 'd1' }))).not.toContain('Names could not be loaded')
  })
})
