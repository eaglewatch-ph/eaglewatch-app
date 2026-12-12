import React from 'react'
import { describe, expect, it, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { NO_DATE_COUNT_PARAMS, noDateLicenceHref, noDateLicenceLabel } from './due-by-month-links'
import NoDateLicenceLink from './NoDateLicenceLink'
import { parseLicenceListParams } from '@/lib/doc201/licence-list'

const TODAY = '2026-11-16'
afterEach(cleanup)

describe('no-licence-date link (F5c)', () => {
  it('opens the Licences tab on window=nodate, renewals in review left out', () => {
    expect(noDateLicenceHref()).toBe('?tab=licences&window=nodate&pending=0')
  })

  it('the href parses to the no-date population, and NO_DATE_COUNT_PARAMS reads the very same filter the link opens', () => {
    const fromHref = parseLicenceListParams(Object.fromEntries(new URLSearchParams(noDateLicenceHref().slice(1))), TODAY)
    expect(fromHref).toMatchObject({ noDate: true, from: null, to: null, expiredOnly: false, includePending: false })
    expect(parseLicenceListParams({ ...NO_DATE_COUNT_PARAMS }, TODAY)).toEqual(fromHref)
  })

  it('label: singular / plural; nothing for an unknown or zero count (never a false 0)', () => {
    expect(noDateLicenceLabel(1)).toBe('1 guard with no licence date')
    expect(noDateLicenceLabel(36)).toBe('36 guards with no licence date')
    expect(noDateLicenceLabel(0)).toBeNull()
    expect(noDateLicenceLabel(null)).toBeNull()
  })

  it('renders a link with the figure; renders nothing without one', () => {
    const { container, rerender } = render(<NoDateLicenceLink count={36} />)
    const a = screen.getByRole('link')
    expect(a.getAttribute('href')).toBe('?tab=licences&window=nodate&pending=0')
    expect(a.textContent).toContain('36 guards with no licence date')
    rerender(<NoDateLicenceLink count={null} />)
    expect(container.textContent).toBe('')
  })
})
