/** @vitest-environment jsdom */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ChartCard } from '@/components/stats/ChartCard'
import { StatsBasisProvider } from '@/components/stats/BasisProvider'
import type { BasisSpec } from '@/lib/stats/basis'

const table = { columns: ['Month', 'CIs'], rows: [['Aug', 3]] as (string | number | null)[][] }

function renderCard(spec: BasisSpec, pageBasis: Parameters<typeof StatsBasisProvider>[0]['pageBasis'], opts?: { showTable?: boolean }) {
  return render(
    <StatsBasisProvider lookup={() => spec} pageBasis={pageBasis}>
      <ChartCard id="ttr" title="Time to resolve" summary="Median nine days." table={table}
        showTable={opts?.showTable ?? false} onToggleTable={() => {}}>
        <div data-testid="chart" />
      </ChartCard>
    </StatsBasisProvider>,
  )
}

describe('the basis declaration reaches all three readers', () => {
  it('puts a work card on the card FACE', () => {
    renderCard({ kind: 'work', basis: 'resolved' }, 'incident')
    // The face phrase is short; the full sentence is the accessible text below.
    expect(screen.getByText('by date resolved')).toBeTruthy()
  })

  it('puts the full sentence in the ACCESSIBLE summary, alongside the caller’s own', () => {
    renderCard({ kind: 'work', basis: 'resolved' }, 'incident')
    expect(screen.getByText(/Measures staff work/)).toBeTruthy()
    // The caller's summary must still be findable by its exact text — the two are
    // separate text nodes for exactly this reason.
    expect(screen.getByText('Median nine days.')).toBeTruthy()
  })

  it('puts the full sentence in the TABLE TWIN as a caption', () => {
    const { container } = renderCard({ kind: 'work', basis: 'resolved' }, 'incident', { showTable: true })
    const caption = container.querySelector('caption')
    expect(caption).toBeTruthy()
    expect(caption!.textContent).toMatch(/Measures staff work/)
    // ...and it really is the table twin, not the chart.
    expect(screen.getByRole('table')).toBeTruthy()
  })

  it('leaves the face clean for a cohort card on the default basis, but still declares to the other two', () => {
    const { container } = renderCard({ kind: 'cohort' }, 'incident', { showTable: true })
    expect(screen.queryByText(/^by date /)).toBeNull()
    expect(container.querySelector('caption')!.textContent).toMatch(/default basis/)
    // TWO matches on purpose: the caption and the sr-only summary. A clean face does not
    // mean a silent card — that is the whole point of the null-face rule.
    expect(screen.getAllByText(/the date the incident happened/)).toHaveLength(2)
  })

  it('moves a cohort card onto the face as soon as the page basis is not the default', () => {
    renderCard({ kind: 'cohort' }, 'resolved')
    expect(screen.getByText('by date resolved')).toBeTruthy()
  })

  it('says a stock ignores the date window', () => {
    renderCard({ kind: 'stock', ignores: 'the stage filter' }, 'incident')
    expect(screen.getByText('as of now · date filters do not apply')).toBeTruthy()
    expect(screen.getByText(/Every filter applies except the date window and the stage filter/)).toBeTruthy()
  })

  it('declares nothing at all outside a provider, rather than asserting a basis it cannot know', () => {
    const { container } = render(
      <ChartCard id="ttr" title="t" summary="s" table={table} showTable onToggleTable={() => {}}><div /></ChartCard>,
    )
    expect(container.querySelector('caption')).toBeNull()
    expect(container.querySelector('[data-basis]')).toBeNull()
    expect(screen.getByText('s')).toBeTruthy()
  })

  it('keys table headers by index, so a repeated column name raises no duplicate-key warning', () => {
    // uir-stats' TargetsCard shipped ['Target','Actual','Target'] for months. Both
    // headers render either way — a duplicate React key is a console warning, not a
    // render failure — so the ONLY thing that measures the fix is the warning itself.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      render(
        <ChartCard id="x" title="t" table={{ columns: ['Target', 'Actual', 'Target'], rows: [[1, 2, 3]] }} showTable onToggleTable={() => {}}>
          <div />
        </ChartCard>,
      )
      expect(screen.getAllByRole('columnheader', { name: 'Target' })).toHaveLength(2)
      const dup = spy.mock.calls.map((c) => String(c[0])).filter((m) => /same key|duplicate key/i.test(m))
      expect(dup).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })
})
