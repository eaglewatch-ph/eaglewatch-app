import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import ImportReturnsChip from '../ImportReturnsChip'

afterEach(cleanup)

const SPAN = { from: '2026-10-28T03:00:00.5+00:00', to: '2026-10-28T03:09:41+00:00' }

describe('ImportReturnsChip', () => {
  it('names the import by its PHT start day', () => {
    render(<ImportReturnsChip span={SPAN} searchParams={{}} />)
    expect(screen.getByText('Returns filed by the 28 Oct import')).toBeTruthy()
  })

  it('the remove link keeps every other param and drops source, created_from and created_to', () => {
    render(
      <ImportReturnsChip
        span={SPAN}
        searchParams={{ source: 'roster-import-returns', created_from: SPAN.from, created_to: SPAN.to, det: 'd1', per_page: '25' }}
      />,
    )
    const remove = screen.getByRole('link', { name: 'Remove filter: Returns filed by the 28 Oct import' })
    const url = new URL(remove.getAttribute('href') ?? '', 'http://x')
    expect(url.pathname).toBe('/dashboard/admin/deployment/guard-movement')
    expect(url.searchParams.get('det')).toBe('d1')
    expect(url.searchParams.get('per_page')).toBe('25')
    expect(url.searchParams.has('source')).toBe(false)
    expect(url.searchParams.has('created_from')).toBe(false)
    expect(url.searchParams.has('created_to')).toBe(false)
  })

  it('removing the only filter keeps view=none so the saved default view is not re-applied', () => {
    render(
      <ImportReturnsChip
        span={SPAN}
        searchParams={{ source: 'roster-import-returns', created_from: SPAN.from, created_to: SPAN.to }}
      />,
    )
    const href = screen.getByRole('link').getAttribute('href') ?? ''
    expect(new URL(href, 'http://x').searchParams.get('view')).toBe('none')
  })
})
