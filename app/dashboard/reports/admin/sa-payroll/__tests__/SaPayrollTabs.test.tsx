import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'

vi.mock('next/link', () => ({ default: ({ href, children, ...p }: { href: string; children: ReactNode }) => <a href={href} {...p}>{children}</a> }))

import SaPayrollTabs from '../SaPayrollTabs'

const nav = () => screen.getByRole('navigation', { name: 'SA payroll views' })
const labels = () => Array.from(nav().children).map((c) => c.textContent)

describe('SaPayrollTabs', () => {
  it('renders the four views in order', () => {
    render(<SaPayrollTabs active="queue" />)
    expect(labels()).toEqual(['Approval queue', 'Compliance', 'Open duties', 'Corrections'])
  })

  it.each([
    ['queue', 'Approval queue'], ['compliance', 'Compliance'], ['open-duties', 'Open duties'], ['corrections', 'Corrections'],
  ] as const)('%s active: only that tab is aria-current="page"', (active, label) => {
    render(<SaPayrollTabs active={active} />)
    const current = nav().querySelectorAll('[aria-current="page"]')
    expect(current).toHaveLength(1)
    expect(current[0].textContent).toBe(label)
  })

  it('counts.corrections = 3 renders "Corrections (3)" (on the active tab and on a link)', () => {
    const { unmount } = render(<SaPayrollTabs active="corrections" counts={{ corrections: 3 }} />)
    expect(labels()[3]).toBe('Corrections (3)')
    unmount()
    render(<SaPayrollTabs active="queue" counts={{ corrections: 3 }} />)
    expect(screen.getByRole('link', { name: 'Corrections (3)' }).getAttribute('href')).toBe('/dashboard/reports/admin/sa-payroll/corrections')
  })

  it.each([[null], [undefined], [0]])('counts.corrections = %s renders no number (unknown is not zero, and zero needs no badge)', (n) => {
    render(<SaPayrollTabs active="queue" counts={{ corrections: n }} />)
    expect(labels()[3]).toBe('Corrections')
  })

  it('no counts prop renders no number', () => {
    render(<SaPayrollTabs active="queue" />)
    expect(labels()[3]).toBe('Corrections')
  })
})
