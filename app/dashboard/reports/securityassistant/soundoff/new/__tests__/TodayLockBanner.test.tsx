import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import TodayLockBanner from '../TodayLockBanner'
import type { TodayLock } from '@/lib/sa-payroll/today-lock'

afterEach(cleanup)

const lock = (state: 'pending' | 'decided', reason: 'today' | 'open_start'): TodayLock =>
  ({ state, reason, periodLabel: 'NOV-A', periodId: 'p-1' })

describe('TodayLockBanner', () => {
  it('renders nothing for open and for no lock', () => {
    expect(render(<TodayLockBanner lock={{ state: 'open' }} />).container).toBeEmptyDOMElement()
    cleanup()
    expect(render(<TodayLockBanner lock={null} />).container).toBeEmptyDOMElement()
  })

  it('pending today: red alert with the Withdraw submission steps and a link to the locked period', () => {
    render(<TodayLockBanner lock={lock('pending', 'today')} />)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Payroll period NOV-A is already submitted, so a sound-off filed today will be refused.')
    expect(alert).toHaveTextContent('Open SA Payroll and tap Withdraw submission, file your sound-off, then submit again.')
    expect(alert.className).toMatch(/red/)
    const link = screen.getByRole('link', { name: /SA Payroll/ })
    expect(link).toHaveAttribute('href', '/dashboard/reports/securityassistant/payroll?period=p-1')
    expect(link.className).toMatch(/min-h-\[44px\]/)
    expect(link.className).toMatch(/inline-flex/)
  })

  it('decided today: reviewer copy, no Withdraw step', () => {
    render(<TodayLockBanner lock={lock('decided', 'today')} />)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Payroll period NOV-A has already been reviewed, so a sound-off filed today will be refused.')
    expect(alert).toHaveTextContent('Ask a reviewer to send it back, or request a correction from SA Payroll.')
    expect(alert).not.toHaveTextContent('Withdraw submission')
    expect(screen.getByRole('link', { name: /SA Payroll/ })).toHaveAttribute('href', '/dashboard/reports/securityassistant/payroll?period=p-1')
  })

  it('pending open duty: End of Duty copy', () => {
    render(<TodayLockBanner lock={lock('pending', 'open_start')} />)
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Your open duty started in payroll period NOV-A, which is already submitted, so End of Duty will be refused. Open SA Payroll and tap Withdraw submission, file your End, then submit again.',
    )
  })

  it('decided open duty: End of Duty copy', () => {
    render(<TodayLockBanner lock={lock('decided', 'open_start')} />)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Your open duty started in payroll period NOV-A, which has already been reviewed, so End of Duty will be refused.')
    expect(alert).toHaveTextContent('Ask a reviewer to send it back, or request a correction from SA Payroll.')
  })

  it('unknown: amber status, no claim either way, no link', () => {
    render(<TodayLockBanner lock={{ state: 'unknown' }} />)
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent("Couldn't check whether today's payroll period is already submitted. If it is, you'll be told when you send your sound-off.")
    expect(status.className).toMatch(/amber/)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
  })
})
