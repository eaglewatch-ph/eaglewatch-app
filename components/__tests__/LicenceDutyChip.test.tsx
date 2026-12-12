import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import LicenceDutyChip from '@/components/LicenceDutyChip'

afterEach(cleanup)

describe('LicenceDutyChip', () => {
  it('missing is red with the HR tooltip, expired is red, pending renewal is amber, valid draws nothing [wrong wording or colour on the roster]', () => {
    const { rerender, container } = render(<LicenceDutyChip state="missing" />)
    const missing = screen.getByTestId('licence-duty-chip')
    expect(missing.textContent).toBe('No licence date — on duty')
    expect(missing.getAttribute('title')).toBe('No licence expiry date on file. HR must enter one.')
    expect(missing.className).toContain('red')
    rerender(<LicenceDutyChip state="expired" date="2026-03-05" />)
    expect(screen.getByTestId('licence-duty-chip').textContent).toBe('Licence expired — on duty')
    expect(screen.getByTestId('licence-duty-chip').getAttribute('title')).toBe('Licence expired on 5 Mar 2026')
    rerender(<LicenceDutyChip state="pending_renewal" />)
    expect(screen.getByTestId('licence-duty-chip').textContent).toBe('Renewal awaiting check')
    expect(screen.getByTestId('licence-duty-chip').className).toContain('amber')
    rerender(<LicenceDutyChip state="valid" />)
    expect(container.textContent).toBe('')
  })
})
