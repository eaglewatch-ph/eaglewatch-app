import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import DiffPreview from '../DiffPreview'
import type { ImportPlan, NormalizedStoreRow } from '@/lib/mcdo-stores/import/types'

afterEach(cleanup)

// Fully synthetic stores — no real chart data.
const nrow = (store_code: string, store_name: string): NormalizedStoreRow => ({
  store_code, store_name, region: null, pc: null,
  om_name: null, om_phone: null, om_email: null,
  oc_name: null, oc_phone: null, oc_email: null,
  rgm_name: null, rgm_contact: null, rgm_email: null,
})

const plan: ImportPlan = {
  quarter: '2026-Q3',
  newRows: [
    {
      key: '5002|echo test hub', row: nrow('5002', 'Echo Test Hub'), forcedNew: true,
      pairableWith: { id: 'id-echo', store_code: '5001', store_name: 'Echo Test Hub' },
    },
    {
      key: '6001|foxtrot new', row: nrow('6001', 'Foxtrot New'),
      reusesCodeOf: {
        id: 'id-fox', store_code: '6001', store_name: 'Foxtrot Old', closedAlready: false,
        detachmentId: 'det-1', detachmentName: 'Foxtrot Test Detachment',
      },
    },
    {
      key: '7001|golf new', row: nrow('7001', 'Golf New'),
      reusesCodeOf: { id: 'id-golf', store_code: '7001', store_name: 'Golf Old', closedAlready: true, detachmentId: null },
    },
  ],
  changedClean: [
    {
      key: '1036|alpha test mall', id: 'id-alpha', row: nrow('1064', 'Alpha Test Mall'),
      fileKey: '1064|alpha test mall', pairedBy: 'recode', changes: [], recode: { from: '1036', to: '1064' }, reopen: false,
    },
    {
      key: '2050|bravo old name', id: 'id-bravo', row: nrow('2050', 'Bravo Test Plaza'),
      fileKey: '2050|bravo test plaza', pairedBy: 'rename',
      changes: [{ field: 'store_name', from: 'Bravo Old Name', to: 'Bravo Test Plaza' }], reopen: false,
    },
    // Exact match with a field change: never pairable, so no toggle.
    {
      key: '8001|hotel exact', id: 'id-hotel', row: nrow('8001', 'Hotel Exact'),
      changes: [{ field: 'region', from: 'North', to: 'South' }], reopen: false,
    },
  ],
  changedConflict: [],
  reopened: [],
  closed: [],
  unchangedCount: 0,
  warnings: [],
  completeness: { parsedPresent: 6, currentActive: 6, closuresPaused: false, closeConfirmRequired: false },
  columnBlanking: [],
  blanksApplied: [],
  layoutSuspectSheets: [],
}

const norm = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()

function renderPreview(onRevise = vi.fn(), canEdit = true) {
  render(
    <DiffPreview
      plan={plan} decisions={new Map()} onDecision={vi.fn()}
      confirmClose={false} onConfirmClose={vi.fn()} onRevise={onRevise}
      busy={false} revisedKeys={new Set()} blanksApplied={new Set()}
      onApplyBlanks={vi.fn()} canEdit={canEdit}
    />,
  )
  return onRevise
}

describe('DiffPreview import-as-new-store', () => {
  it('offers the toggle on recode- and rename-paired rows and sends the asNew op with the FILE key', () => {
    const onRevise = renderPreview()
    fireEvent.click(screen.getByRole('button', { name: 'Import Alpha Test Mall as new store' }))
    expect(onRevise).toHaveBeenCalledWith({ type: 'asNew', key: '1064|alpha test mall', on: true })
    fireEvent.click(screen.getByRole('button', { name: 'Import Bravo Test Plaza as new store' }))
    expect(onRevise).toHaveBeenCalledWith({ type: 'asNew', key: '2050|bravo test plaza', on: true })
  })

  it('does not offer it on an exactly-matched row', () => {
    renderPreview()
    expect(screen.queryByRole('button', { name: 'Import Hotel Exact as new store' })).toBeNull()
  })

  it('does not offer it to a read-only viewer', () => {
    renderPreview(vi.fn(), false)
    expect(screen.queryByRole('button', { name: /as new store/ })).toBeNull()
  })

  it('offers "Pair with <existing name> again" on a forced new row and sends on:false', () => {
    const onRevise = renderPreview()
    const btn = screen.getByRole('button', { name: 'Pair Echo Test Hub with Echo Test Hub again' })
    expect(norm(btn)).toBe('Pair with Echo Test Hub again')
    fireEvent.click(btn)
    expect(onRevise).toHaveBeenCalledWith({ type: 'asNew', key: '5002|echo test hub', on: false })
  })

  it('shows the reused-code hint, with the detachment sentence only when one is linked', () => {
    renderPreview()
    const fox = screen.getByText(/Uses code 6001/)
    expect(norm(fox)).toBe(
      "Uses code 6001, last used by Foxtrot Old (closed by this import). If it is the same site, re-link Foxtrot Test Detachment's store in Reconcile after importing.",
    )
    const golf = screen.getByText(/Uses code 7001/)
    expect(norm(golf)).toBe('Uses code 7001, last used by Golf Old (closed).')
  })
})
