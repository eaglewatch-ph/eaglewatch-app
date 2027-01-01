// The "last upload" line of the Originals received card. Synthetic data only.
import { describe, expect, it, vi } from 'vitest'
import { makeFakeAdmin, type Handler } from '@/app/dashboard/admin/deployment/expiring-files/import/__tests__/fake-admin'
import { loadOriginalsLastUpload } from './originals-last-upload'

vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))

const chunk = (id: number, run: string, marked: number) =>
  ({ id, resource_id: run, created_at: `2026-12-2${id}T01:00:00Z`, actor_id: 'u1', actor_email: 'hr+synthetic@example.test', metadata: { marked } })
/** Newest first, as the log answers the "latest row" read; a read narrowed to one run gets that run's rows only. */
const dates = { ...chunk(1, 'run-new', 0), id: 4, metadata: { changed: 12 } }
const LOG = [chunk(3, 'run-new', 7), chunk(2, 'run-new', 200), dates, chunk(1, 'run-old', 90)]

const log: Handler = (table, calls) => {
  if (table === 'profiles') return { data: { full_name: 'Synthetic Uploader' } }
  const run = calls.find(([op, args]) => op === 'eq' && args[0] === 'resource_id')?.[1][1]
  return { data: run ? LOG.filter((r) => r.resource_id === run) : LOG[0] }
}

describe('loadOriginalsLastUpload', () => {
  it('adds up every chunk of the newest run, and none of an older one', async () => {
    expect(await loadOriginalsLastUpload(makeFakeAdmin(log).admin)).toEqual({ at: '2026-12-23T01:00:00Z', by: 'Synthetic Uploader', marked: 207, changed: 12 })
  })

  it('tells a failed read apart from no upload yet', async () => {
    expect(await loadOriginalsLastUpload(makeFakeAdmin(() => ({ data: null })).admin)).toBeNull()
    expect(await loadOriginalsLastUpload(makeFakeAdmin(() => ({ data: null, error: { message: 'down' } })).admin)).toBe('failed')
    // The newest row read, the run's rows not: no half-summed figure.
    const half = makeFakeAdmin((table, calls) => (calls.some(([op]) => op === 'range') ? { data: null, error: { message: 'down' } } : log(table, calls)))
    expect(await loadOriginalsLastUpload(half.admin)).toBe('failed')
  })
})
