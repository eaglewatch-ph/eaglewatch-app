// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

const loadLastImport = vi.fn()
vi.mock('@/lib/deployment-stats/last-import', () => ({ loadLastImport: (...a: unknown[]) => loadLastImport(...a) }))
import LastImportStrip from '../LastImportStrip'

describe('LastImportStrip', () => {
  it('renders the summary text and one "See changes" link', async () => {
    loadLastImport.mockResolvedValueOnce({
      runDay: '2026-11-06', windowEnd: '2026-11-05', coveredThrough: '2026-11-05', awaitingDays: 4,
      text: 'Last roster import: sheet of 5 Nov, imported 6 Nov · covered through 5 Nov · 4 days awaiting',
      changesHref: '/dashboard/admin/deployment/guard-movement?from=2026-11-06&to=2026-11-06',
    })
    const html = renderToStaticMarkup(await LastImportStrip({ today: '2026-11-10' }))
    expect(loadLastImport).toHaveBeenCalledWith('2026-11-10')
    expect(html).toContain('Last roster import: sheet of 5 Nov, imported 6 Nov · covered through 5 Nov · 4 days awaiting')
    expect(html).toContain('href="/dashboard/admin/deployment/guard-movement?from=2026-11-06&amp;to=2026-11-06"')
    expect(html).toContain('See changes')
  })

  it('renders nothing when there is no summary (non-admin viewer, no import yet, read error)', async () => {
    loadLastImport.mockResolvedValueOnce(null)
    expect(await LastImportStrip({ today: '2026-11-10' })).toBeNull()
  })
})
