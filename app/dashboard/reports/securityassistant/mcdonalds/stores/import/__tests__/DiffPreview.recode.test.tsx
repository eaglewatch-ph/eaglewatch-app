import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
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
  newRows: [],
  changedClean: [
    // Recode only: same store, new chart code, no field changes.
    {
      key: '1036|alpha test mall', id: 'id-alpha', row: nrow('1064', 'Alpha Test Mall'),
      fileKey: '1064|alpha test mall', changes: [], recode: { from: '1036', to: '1064' }, reopen: false,
    },
    // Plain rename: the normal store-name field change, no recode.
    {
      key: '2050|bravo old name', id: 'id-bravo', row: nrow('2050', 'Bravo Test Plaza'),
      fileKey: '2050|bravo test plaza',
      changes: [{ field: 'store_name', from: 'Bravo Old Name', to: 'Bravo Test Plaza' }], reopen: false,
    },
  ],
  changedConflict: [
    {
      key: '3001|charlie test square', id: 'id-charlie', row: nrow('3002', 'Charlie Test Square'),
      fileKey: '3002|charlie test square',
      changes: [{ field: 'region', from: 'North', to: 'South' }],
      recode: { from: '3001', to: '3002' }, reopen: false,
    },
  ],
  reopened: [
    {
      key: '4001|delta test point', id: 'id-delta', row: nrow('4002', 'Delta Test Point'),
      fileKey: '4002|delta test point', changes: [], recode: { from: '4001', to: '4002' },
    },
  ],
  closed: [],
  unchangedCount: 0,
  warnings: [],
  completeness: { parsedPresent: 4, currentActive: 4, closuresPaused: false, closeConfirmRequired: false },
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

/** The element holding a "Code: from → to" line (the struck-through old code's parent). */
const codeLine = (from: string, to: string): Element => {
  const hits = Array.from(document.querySelectorAll('.line-through'))
    .map((el) => el.parentElement!)
    .filter((p) => norm(p).startsWith(`Code: ${from} → ${to}`))
  expect(hits).toHaveLength(1)
  return hits[0]
}

describe('DiffPreview store-code changes', () => {
  it('shows the recode on a clean changed row with no field changes', () => {
    renderPreview()
    const line = codeLine('1036', '1064')
    expect(norm(line)).toBe('Code: 1036 → 1064')
    expect(line.querySelector('.line-through')?.textContent).toBe('1036')
    // It sits under the Alpha row in the Changed section.
    expect(line.closest('details')?.textContent).toContain('Alpha Test Mall')
  })

  it('shows the recode on a reopened row', () => {
    renderPreview()
    const line = codeLine('4001', '4002')
    expect(norm(line)).toBe('Code: 4001 → 4002')
    const section = line.closest('details')!
    expect(within(section).getByText('Reopened')).toBeTruthy()
    expect(section.textContent).toContain('Delta Test Point')
  })

  it('shows the code line on a conflict card, noting it applies either way', () => {
    renderPreview()
    const line = codeLine('3001', '3002')
    expect(norm(line)).toContain('applied either way')
    const section = line.closest('details')!
    expect(within(section).getByText('Needs review')).toBeTruthy()
    // The conflicting field still gets its mine/file comparison.
    expect(within(section).getByText('Region')).toBeTruthy()
  })

  it('counts every recoded row (clean + conflict + reopened) in the summary', () => {
    renderPreview()
    const summary = screen.getByLabelText('Import summary')
    expect(within(summary).getByText('3 recoded')).toBeTruthy()
    expect(within(summary).getByText('2 changed')).toBeTruthy()
    expect(within(summary).getByText('1 reopened')).toBeTruthy()
  })

  it('shows a plain rename as a store-name change, without a code line', () => {
    renderPreview()
    const changed = screen.getByRole('button', { name: 'Edit Bravo Test Plaza' }).closest('div[class="flex flex-wrap items-center text-sm text-gray-700"]')!.parentElement!
    expect(norm(changed)).toContain('Store name: Bravo Old Name → Bravo Test Plaza')
    expect(norm(changed)).not.toContain('Code:')
  })

  it('removes a recoded row by its file key, not the existing store key', () => {
    const onRevise = renderPreview()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Alpha Test Mall' }))
    expect(onRevise).toHaveBeenCalledWith({ type: 'remove', key: '1064|alpha test mall' })
    // Conflict and reopened rows do the same.
    fireEvent.click(screen.getByRole('button', { name: 'Remove Charlie Test Square' }))
    expect(onRevise).toHaveBeenCalledWith({ type: 'remove', key: '3002|charlie test square' })
    fireEvent.click(screen.getByRole('button', { name: 'Remove Delta Test Point' }))
    expect(onRevise).toHaveBeenCalledWith({ type: 'remove', key: '4002|delta test point' })
  })

  it('edits a recoded row by its file key', () => {
    const onRevise = renderPreview()
    fireEvent.click(screen.getByRole('button', { name: 'Edit Alpha Test Mall' }))
    // The edit form opens for the row; saving it revises the FILE row.
    fireEvent.click(screen.getByRole('button', { name: /save|apply/i }))
    expect(onRevise).toHaveBeenCalledTimes(1)
    expect(onRevise.mock.calls[0][0]).toMatchObject({ type: 'edit', key: '1064|alpha test mall' })
  })
})
