import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import FreshnessNote from './FreshnessNote'
import { computeDoc201Freshness } from '@/lib/doc201/freshness'

const IMPORT_HREF = '/dashboard/admin/deployment/expiring-files/import'

const freshness = computeDoc201Freshness([
  { importDate: '2026-10-28', fileDate: '2026-10-28', absentColumns: [] },
])
const none = computeDoc201Freshness([])

afterEach(cleanup)

function renderNote(props: Partial<React.ComponentProps<typeof FreshnessNote>> = {}) {
  return render(<FreshnessNote freshness={freshness} today="2026-10-30" typeIdByKey={{}} {...props} />)
}

describe('FreshnessNote — counts line', () => {
  it('appends the recorded counts to the data-as-of line', () => {
    renderNote({
      newestStats: { rowsRead: 1234, recordsCreated: 10, licensesCreated: 2, recordsUpdated: 300, licensesUpdated: 40 },
    })
    expect(
      screen.getByText(/Data as of .*\(2 days ago\) — 1,234 rows read · 12 created · 340 updated/),
    ).toBeTruthy()
  })

  it('renders no counts when the batch carries none', () => {
    renderNote({ newestStats: null })
    expect(screen.queryByText(/rows read/)).toBeNull()
    renderNote({ newestStats: { recordsCreated: 4 } })
    expect(screen.queryByText(/rows read/)).toBeNull()
  })
})

describe('FreshnessNote — unfinished notice', () => {
  it('shows with a link for an editor even when nothing was ever imported', () => {
    renderNote({ freshness: none, unfinished: { stopped: 1, superseded: 0 }, canEdit: true })
    expect(screen.getByText('No 201 list imported yet')).toBeTruthy()
    expect(screen.getByText(/An import didn't finish/)).toBeTruthy()
    const link = screen.getByRole('link', { name: 'finish it' })
    expect(link.getAttribute('href')).toBe(IMPORT_HREF)
  })

  it('shows beside the data-as-of line when there are committed imports', () => {
    renderNote({ unfinished: { stopped: 2, superseded: 0 }, canEdit: true })
    expect(screen.getByText(/Data as of/)).toBeTruthy()
    expect(screen.getByText(/2 imports didn't finish/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'finish them' })).toBeTruthy()
  })

  it('superseded-only tells an editor to discard it', () => {
    renderNote({ unfinished: { stopped: 0, superseded: 1 }, canEdit: true })
    expect(screen.getByText(/An out-of-date import didn't finish/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'discard it' }).getAttribute('href')).toBe(IMPORT_HREF)
  })

  it('a viewer sees the sentence but no link', () => {
    renderNote({ freshness: none, unfinished: { stopped: 1, superseded: 0 }, canEdit: false })
    expect(
      screen.getByText("An import didn't finish — someone with edit access can finish it on the Import page"),
    ).toBeTruthy()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('renders nothing extra when no import is unfinished (saving batches are not passed in)', () => {
    renderNote({ unfinished: { stopped: 0, superseded: 0 }, canEdit: true })
    expect(screen.queryByText(/didn't finish/)).toBeNull()
    expect(screen.queryByRole('link', { name: /finish|discard/ })).toBeNull()
  })
})
