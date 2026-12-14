import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { DmcScanHistory, type DmcScanHistoryRow } from '../DmcScanHistory'

afterEach(cleanup)

const row = (over: Partial<DmcScanHistoryRow>): DmcScanHistoryRow => ({
  id: 'r1', type: 'payroll', signedBy: 'Sample Signer', signedAt: '2027-01-05T00:00:00Z', method: 'paper', source: 'admin',
  uploadedAt: '2027-01-06T01:00:00Z', url: 'https://example.test/old', current: false, ...over,
})

describe('DmcScanHistory', () => {
  // Failure caught: only copies of a redone sheet exist, the section returns null and hides them.
  it('shows the earlier-versions group with a View link when only redone-sheet copies exist', () => {
    render(<DmcScanHistory rows={[row({ fromVoidedSheet: true, sheetVoidedAt: '2027-01-10T02:00:00Z' })]} />)
    expect(screen.getByRole('heading', { name: 'Signed copy history' })).toBeTruthy()
    expect(screen.getByText('From earlier versions of this sheet')).toBeTruthy()
    expect(screen.getByText(/redone on/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'View' }).getAttribute('href')).toBe('https://example.test/old')
  })

  it('renders nothing when both groups are empty, and no earlier-versions heading without such copies', () => {
    const { container, rerender } = render(<DmcScanHistory rows={[]} />)
    expect(container.innerHTML).toBe('')
    rerender(<DmcScanHistory rows={[row({ current: true })]} />)
    expect(screen.queryByText('From earlier versions of this sheet')).toBeNull()
    expect(screen.getByText(/current/)).toBeTruthy()
  })
})
