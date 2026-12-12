import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
import ImportHistoryList from '../ImportHistoryList'
import type { ClientIdImportHistoryRow } from '../history'

afterEach(cleanup)

const ROWS: ClientIdImportHistoryRow[] = [
  { at: '2026-10-20T01:00:00Z', actorName: 'Ana Admin', companiesChanged: 3, groupsCreated: 1, importId: 'imp-1' },
  { at: '2026-10-19T16:30:00Z', actorName: 'System', companiesChanged: 1, groupsCreated: 0, importId: null },
]

describe('ImportHistoryList', () => {
  it('shows the empty state', () => {
    render(<ImportHistoryList rows={[]} isSuperAdmin={false} />)
    expect(screen.getByRole('heading', { name: 'Recent imports' })).toBeTruthy()
    expect(screen.getByText('No imports yet.')).toBeTruthy()
  })

  it('says the history could not be loaded (never "No imports yet.") when it is unavailable', () => {
    render(<ImportHistoryList rows={null} isSuperAdmin={false} />)
    expect(screen.getByText('Couldn’t load import history.')).toBeTruthy()
    expect(screen.queryByText('No imports yet.')).toBeNull()
  })

  it('renders when, who, companies updated and groups created, in Manila time', () => {
    render(<ImportHistoryList rows={ROWS} isSuperAdmin={false} />)
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(within(items[0]).getByText('Oct 20, 2026, 9:00 AM')).toBeTruthy()
    expect(within(items[0]).getByText('Ana Admin')).toBeTruthy()
    expect(within(items[0]).getByText('3 companies updated')).toBeTruthy()
    expect(within(items[0]).getByText('1 group created')).toBeTruthy()
    expect(within(items[1]).getByText('Oct 20, 2026, 12:30 AM')).toBeTruthy()
    expect(within(items[1]).getByText('1 company updated')).toBeTruthy()
    expect(within(items[1]).getByText('0 groups created')).toBeTruthy()
  })

  it('shows no audit-log link to a non-super-admin', () => {
    render(<ImportHistoryList rows={ROWS} isSuperAdmin={false} />)
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('links each row with an import id to the filtered audit log for a super admin', () => {
    render(<ImportHistoryList rows={ROWS} isSuperAdmin />)
    const links = screen.getAllByRole('link')
    expect(links).toHaveLength(1)
    expect(links[0].getAttribute('href')).toBe('/dashboard/admin/audit-log?q=client.ids.import&resource=client_import%3Aimp-1')
  })
})
