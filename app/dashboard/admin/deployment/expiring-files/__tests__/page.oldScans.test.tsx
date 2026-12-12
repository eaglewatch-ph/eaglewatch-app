import { beforeEach, describe, expect, it, vi } from 'vitest'

// page.tsx wiring of the Old Scans tab: it needs Human Resources view (the panel's loader is service role), so a Deployment-only viewer's
// ?tab=old-scans resolves to the default tab on the server and the slot is never built.
const h = vi.hoisted(() => ({ hr: true }))

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: () => ({ select: () => ({}) }) }) }))
vi.mock('@/lib/employees/document-types', () => ({ listDocumentTypes: async () => [] }))
vi.mock('../records-query', async (orig) => {
  const real = await orig<typeof import('../records-query')>()
  return { ...real, applyRecordFilters: (q: unknown) => q, applyRecordSort: () => ({ range: async () => ({ data: [], count: 0 }) }) }
})
vi.mock('../records-copy', () => ({ loadCopyFilteredRecordsPage: vi.fn(), loadCopyForRecords: vi.fn() }))
vi.mock('../ExpiringFilesClient', () => ({ default: () => null }))
vi.mock('../missing/MissingDocsView', () => ({ default: () => null }))
vi.mock('../training/RecertExpiryView', () => ({ default: () => null }))
vi.mock('../overview/OverviewTab', () => ({ default: () => null }))
vi.mock('../renewals/RenewalsTab', () => ({ default: () => null }))
vi.mock('../renewals/queries', () => ({ countPendingSubmissions: async () => 0 }))
vi.mock('../export-actions', () => ({ exportExpiringFilesRows: async () => [] }))
vi.mock('@/components/doc201/OldScansPanel', () => ({ default: () => null }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({}),
  canViewSection: (_a: unknown, key: string) => key === 'human-resources' && h.hr,
  canEditSection: () => false,
}))
vi.mock('@/lib/training/recert-admin', () => ({ countRecertsDue: async () => ({}), getRecertBadgesForEmployees: async () => ({}) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-14' }))
vi.mock('@/lib/doc201/record-generations', () => ({ loadRecordGenerations: async () => new Map() }))

import Page from '../page'

const props = async (sp: Record<string, string>) => ((await Page({ searchParams: Promise.resolve(sp) })) as any).props.children.props

beforeEach(() => { h.hr = true })

describe('201 Files Audit page, ?tab=old-scans', () => {
  it('with Human Resources view: builds the Old Scans slot (h2) and enables the tab', async () => {
    const p = await props({ tab: 'old-scans' })
    expect(p.canViewOldScans).toBe(true)
    expect(p.oldScansSlot?.props.headingLevel).toBe('h2')
    expect(p.overviewSlot).toBeUndefined()
  })

  it('without Human Resources view: the tab is off, no slot, and the default tab (Overview) is served', async () => {
    h.hr = false
    const p = await props({ tab: 'old-scans' })
    expect(p.canViewOldScans).toBe(false)
    expect(p.oldScansSlot).toBeUndefined()
    expect(p.overviewSlot).toBeTruthy()
  })
})
