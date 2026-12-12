import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import ExpiringStripSection from './ExpiringStripSection'
import { expiringLicenceHref, expiringRecordsHref } from './due-by-month-links'
import { expiringTile } from './headline-tiles'

afterEach(cleanup)

const STRIP = { 7: { total: 3, byType: {} }, 14: { total: 8, byType: {} }, 30: { total: 21, byType: {} } }

describe('ExpiringStripSection total chips', () => {
  it('R2-F1: each ≤Nd chip opens the record documents only, the same list as the "Expiring in 30 days" headline tile for ≤30d', () => {
    render(<ExpiringStripSection strip={STRIP} typeIdByKey={{}} />)
    for (const [w, n] of [[7, 3], [14, 8], [30, 21]] as const) {
      expect(screen.getByRole('link', { name: `≤${w}d · ${n}` }).getAttribute('href')).toBe(expiringRecordsHref(w))
    }
    expect(screen.getByRole('link', { name: '≤30d · 21' }).getAttribute('href')).toBe(expiringTile(STRIP).href)
    expect(screen.getByRole('link', { name: '≤30d · 21' }).getAttribute('title')).toBeNull()
  })

  it('R3-F2: a total that includes licences says how many records the chip opens', () => {
    const withLicence = { ...STRIP, 30: { total: 21, byType: { lesc: 3 } } }
    render(<ExpiringStripSection strip={withLicence} typeIdByKey={{}} />)
    expect(screen.getByRole('link', { name: '≤30d · 21' }).getAttribute('title')).toBe('Opens 18 records; licence dates come from the employee record')
    expect(screen.getByRole('link', { name: '≤7d · 3' }).getAttribute('title')).toBeNull()
  })

  it('R4-S1: the licence gap is visible beside the chip (not only on hover), singular for one record', () => {
    const strip = { 7: { total: 2, byType: { lesc: 1 } }, 14: { total: 8, byType: {} }, 30: { total: 21, byType: { lesc: 3 } } }
    render(<ExpiringStripSection strip={strip} typeIdByKey={{}} />)
    expect(screen.getByTestId('strip-opens-30')).toHaveTextContent('opens 18 (documents only)')
    expect(screen.getByTestId('strip-opens-7')).toHaveTextContent('opens 1 (documents only)')
    expect(screen.queryByText(/no licence/)).toBeNull()
    expect(screen.queryByTestId('strip-opens-14')).toBeNull()
    expect(screen.getByRole('link', { name: '≤7d · 2' }).getAttribute('title')).toBe('Opens 1 record; licence dates come from the employee record')
  })

  it('the licence count is a "Licence: N →" link to the Licences list for that window, keeping renewals in review', () => {
    const strip = { 7: { total: 2, byType: { lesc: 1 } }, 14: { total: 8, byType: { lesc: 2 } }, 30: { total: 21, byType: { lesc: 3 } } }
    render(<ExpiringStripSection strip={strip} typeIdByKey={{}} />)
    for (const [w, n] of [[7, 1], [14, 2], [30, 3]] as const) {
      const link = screen.getByRole('link', { name: `Licence: ${n} guard${n === 1 ? '' : 's'} due within ${w} days, open the Licences list` })
      expect(link.getAttribute('href')).toBe(expiringLicenceHref(w))
      expect(link.textContent).toBe(`Licence: ${n} →`)
    }
  })

  it('a window with no licence has no licence link and no gap note', () => {
    render(<ExpiringStripSection strip={STRIP} typeIdByKey={{}} />)
    expect(screen.queryByText(/Licence:/)).toBeNull()
    expect(screen.queryByTestId('strip-opens-30')).toBeNull()
  })
})
