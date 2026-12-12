import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { ContactsStrip, SupervisorListNumber } from '../DetachmentContactsStrip'
import type { DetachmentPanelData } from '../panel-data'

type Contacts = DetachmentPanelData['contacts']

const base: Contacts = {
  detachmentPhone: null,
  phoneFailed: false,
  commanders: [],
  others: [],
  supervisorsFailed: false,
  numbersFailed: false,
  otherNumbersVisible: true,
  canOpenProfile: false,
}

const DC = { id: 'e1', name: 'Vokan, Zirel T.', contact: '0900 123 4567' }
const SPV = { id: 'e2', name: 'Santos, R', position: 'Supervisor', shift: 'NS', contact: '0900 765 4321' }

describe('ContactsStrip', () => {
  it('shows the commander with a tap-to-call number and the site phone', () => {
    render(<ContactsStrip id="d1" onRetry={vi.fn()} contacts={{
      ...base, detachmentPhone: '(02) 8888-0000', commanders: [DC], canOpenProfile: true,
    }} />)
    expect(screen.getByRole('link', { name: 'Vokan, Zirel T.' }).getAttribute('href'))
      .toBe('/dashboard/admin/human-resources/employees/e1')
    expect(screen.getByRole('link', { name: '0900 123 4567' }).getAttribute('href')).toBe('tel:09001234567')
    expect(screen.getByRole('link', { name: '(02) 8888-0000' }).getAttribute('href')).toBe('tel:0288880000')
  })

  it('renders names as plain text when the viewer cannot open profiles', () => {
    render(<ContactsStrip id="d1" onRetry={vi.fn()} contacts={{
      ...base, commanders: [{ ...DC, contact: null }],
    }} />)
    expect(screen.queryByRole('link', { name: 'Vokan, Zirel T.' })).toBeNull()
    expect(screen.getByText('No number on file')).toBeTruthy()
  })

  it('links empty slots to the profile tab that fills them', () => {
    render(<ContactsStrip id="d1" onRetry={vi.fn()} contacts={base} />)
    expect(screen.getByRole('link', { name: 'Assign →' }).getAttribute('href'))
      .toBe('/dashboard/admin/clients/detachments/d1?tab=supervisors')
    expect(screen.getByRole('link', { name: 'Add →' }).getAttribute('href'))
      .toBe('/dashboard/admin/clients/detachments/d1?tab=basic')
  })

  it('says a failed read failed — never "none" — and offers a retry', () => {
    const onRetry = vi.fn()
    render(<ContactsStrip id="d1" onRetry={onRetry} contacts={{
      ...base, supervisorsFailed: true, phoneFailed: true, others: [SPV],
    }} />)
    expect(screen.queryByText(/None assigned/)).toBeNull()
    expect(screen.queryByText(/Not on file/)).toBeNull()
    expect(screen.queryByRole('button', { name: /Other supervisors/ })).toBeNull()
    const retries = screen.getAllByRole('button', { name: 'Retry' })
    expect(retries).toHaveLength(2)
    fireEvent.click(retries[0])
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('flags a failed number lookup instead of "No number on file"', () => {
    render(<ContactsStrip id="d1" onRetry={vi.fn()} contacts={{
      ...base, commanders: [{ ...DC, contact: null }], numbersFailed: true,
    }} />)
    expect(screen.queryByText('No number on file')).toBeNull()
    expect(screen.getByText(/Number couldn.t load/)).toBeTruthy()
  })

  it('lists the other supervisors collapsed, expanding on click', () => {
    render(<ContactsStrip id="d1" onRetry={vi.fn()} contacts={{ ...base, commanders: [DC], others: [SPV] }} />)
    const toggle = screen.getByRole('button', { name: /Other supervisors \(1\)/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Santos, R')).toBeNull()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('Santos, R')).toBeTruthy()
    expect(screen.getByText('Supervisor · NS')).toBeTruthy()
    expect(screen.getByRole('link', { name: '0900 765 4321' }).getAttribute('href')).toBe('tel:09007654321')
  })

  it('shows other supervisors without numbers to viewers without HR access', () => {
    render(<ContactsStrip id="d1" onRetry={vi.fn()} contacts={{
      ...base, commanders: [DC], others: [{ ...SPV, contact: null }], otherNumbersVisible: false,
    }} />)
    fireEvent.click(screen.getByRole('button', { name: /Other supervisors \(1\)/ }))
    expect(screen.getByText('Santos, R')).toBeTruthy()
    expect(screen.queryByText('No number on file')).toBeNull()
    // the DC's own number is unaffected
    expect(screen.getByRole('link', { name: '0900 123 4567' })).toBeTruthy()
  })

  it('hides the other supervisors where the host already lists them', () => {
    render(<ContactsStrip id="d1" onRetry={vi.fn()} showOthers={false} contacts={{ ...base, commanders: [DC], others: [SPV] }} />)
    expect(screen.queryByRole('button', { name: /Other supervisors/ })).toBeNull()
  })
})

// The Command Drawer's Supervisors list reuses the strip's numbers.
describe('SupervisorListNumber', () => {
  it('shows a loaded number as tap-to-call', () => {
    render(<SupervisorListNumber personId="e2" onRetry={vi.fn()} contacts={{ ...base, commanders: [DC], others: [SPV] }} />)
    expect(screen.getByRole('link', { name: '0900 765 4321' }).getAttribute('href')).toBe('tel:09007654321')
  })

  it('reports a failed lookup with a retry instead of showing nothing', () => {
    const onRetry = vi.fn()
    render(<SupervisorListNumber personId="e2" onRetry={onRetry} contacts={{
      ...base, others: [{ ...SPV, contact: null }], numbersFailed: true,
    }} />)
    expect(screen.getByText(/Number couldn't load/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('stays silent when the number was never going to be read for this viewer', () => {
    const { container } = render(<SupervisorListNumber personId="e2" onRetry={vi.fn()} contacts={{
      ...base, commanders: [{ ...DC, contact: null }], others: [{ ...SPV, contact: null }],
      numbersFailed: true, otherNumbersVisible: false,
    }} />)
    expect(container.textContent).toBe('')
  })

  it('still reports the DC lookup failure to a viewer without HR access', () => {
    render(<SupervisorListNumber personId="e1" onRetry={vi.fn()} contacts={{
      ...base, commanders: [{ ...DC, contact: null }], numbersFailed: true, otherNumbersVisible: false,
    }} />)
    expect(screen.getByText(/Number couldn't load/)).toBeTruthy()
  })

  it('renders nothing when the number is simply not on file', () => {
    const { container } = render(<SupervisorListNumber personId="e2" onRetry={vi.fn()} contacts={{
      ...base, others: [{ ...SPV, contact: null }],
    }} />)
    expect(container.textContent).toBe('')
  })
})
