import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import GuardManpowerView from '../GuardManpowerView'
import type { GuardManpowerClient, GuardManpowerData, GuardManpowerSlot } from '@/lib/guard-manpower/load'

afterEach(() => cleanup())

const slot = (n: number, name: string | null, isMe = false): GuardManpowerSlot => ({ slot: n, name, filled: !!name, isMe })

function client(over: Partial<GuardManpowerClient> = {}): GuardManpowerClient {
  return {
    client: 'McDonalds',
    label: "McDonald's",
    stats: { totalBranches: 2, totalRequired: 3, vacancies: 1, tempOut: 1 },
    sas: [
      {
        saKey: 'e-ana', saLabel: 'Ana Reyes',
        buckets: [{
          key: 'g-1', label: 'Group 1 · Iloilo', reliever: slot(5, 'Rita Reliever'),
          branches: [{
            id: 'm1', name: 'McD Alpha', singlePost: false, isOwnStore: true,
            ds: { label: '6AM-6PM', hours: '12h' }, ns: null, required: 2, filled: 1,
            slots: [slot(1, 'Guard One', true), slot(2, null), slot(3, null), slot(4, null)], augment: null,
          }],
        }],
      },
      {
        saKey: 'e-ben', saLabel: 'Ben Cruz',
        buckets: [{
          key: 'ungrouped', label: 'Ungrouped', reliever: slot(5, null),
          branches: [{
            id: 'm3', name: 'McD Charlie', singlePost: true, isOwnStore: false,
            ds: null, ns: { label: '6PM-6AM', hours: '12h' }, required: 1, filled: 1,
            slots: [slot(1, 'Ben Area Guard'), slot(2, null), slot(3, null), slot(4, null)], augment: null,
          }],
        }],
      },
    ],
    tempOuts: [{ id: 't1', guardName: 'Temp Out Guy', branchName: 'McD Alpha', startDate: '2026-11-10', endDate: null }],
    ...over,
  }
}
const data = (clients: GuardManpowerClient[], over: Partial<GuardManpowerData> = {}): GuardManpowerData =>
  ({ hasAssignment: true, groupsUnavailable: false, clients, ...over })

describe('GuardManpowerView', () => {
  it('a filled slot with no name (phone-only, number hidden from the guard) shows (no name), not Vacant', () => {
    const noName: GuardManpowerSlot = { slot: 3, name: null, filled: true, isMe: false }
    const c = client({
      sas: [{
        saKey: 'e-ana', saLabel: 'Ana Reyes',
        buckets: [{
          key: 'g-1', label: 'Group 1', reliever: { slot: 5, name: null, filled: true, isMe: false },
          branches: [{
            id: 'm1', name: 'McD Alpha', singlePost: false, isOwnStore: true, ds: null, ns: null, required: 1, filled: 1,
            slots: [noName, slot(2, null), slot(3, null), slot(4, null)].slice(0, 4), augment: null,
          }],
        }],
      }],
      tempOuts: [{ id: 't9', guardName: null, branchName: 'McD Alpha', startDate: null, endDate: null }],
    })
    render(<GuardManpowerView data={data([c])} />)
    // slot tile + reliever pill + temp-out row
    expect(screen.getAllByText(/\(no name\)/)).toHaveLength(3)
    expect(screen.getByText('Reliever: (no name)')).toBeTruthy()
  })

  it('renders SA headers, groups, stores, shifts, slot and temp-out names, and the stat cards', () => {
    const { container } = render(<GuardManpowerView data={data([client()])} />)
    for (const text of ['Ana Reyes', 'Ben Cruz', 'Group 1 · Iloilo', 'McD Alpha', 'McD Charlie', '6AM-6PM', 'Ben Area Guard',
      'Reliever: Rita Reliever', 'Reliever: Vacant', 'Temp Out Guy', 'Total Lacking', 'Temporary Out']) {
      expect(container.textContent).toContain(text)
    }
    expect(screen.getByText('Your store')).toBeTruthy()
    expect(screen.getByText('You')).toBeTruthy()
  })

  it('does not show a temp-out guard\'s reason (R1-F3: free text a colleague should not see)', () => {
    const { container } = render(<GuardManpowerView data={data([client()])} />)
    expect(container.textContent).toContain('Temp Out Guy')
    expect(container.textContent).not.toContain('Medical')
  })

  it('has no edit or admin control at all: no buttons, inputs, links, or form fields', () => {
    const { container } = render(<GuardManpowerView data={data([client()])} />)
    expect(container.querySelectorAll('button, input, select, textarea, a, form, fieldset')).toHaveLength(0)
  })

  it('shows no phone-like text', () => {
    const { container } = render(<GuardManpowerView data={data([client()])} />)
    expect(container.textContent).not.toMatch(/\d{4}[-\s]?\d{3}[-\s]?\d{4}|\+63|09\d{9}/)
  })

  it('shows the friendly empty state for a guard with no slot', () => {
    render(<GuardManpowerView data={{ hasAssignment: false, groupsUnavailable: false, clients: [] }} />)
    expect(screen.getByText("You're not assigned to a store yet")).toBeTruthy()
  })

  it('shows one block per client, with the Augment slot for Planet Sports', () => {
    const ps = client({
      client: 'Planet Sports', label: 'Planet Sports',
      sas: [{
        saKey: 'e-ana', saLabel: 'Ana Reyes',
        buckets: [{ key: 'g-7', label: 'Group 7', reliever: slot(5, null), branches: [{
          id: 'p1', name: 'PS Foxtrot', singlePost: false, isOwnStore: false, ds: { label: '10AM-10PM', hours: '12h' }, ns: null,
          required: 1, filled: 0, slots: [slot(1, null), slot(2, null), slot(3, null), slot(4, null)], augment: slot(6, 'Aug Guard'),
        }] }],
      }],
    })
    const { container } = render(<GuardManpowerView data={data([client(), ps])} />)
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual(["McDonald's manpower", 'Planet Sports manpower'])
    expect(container.textContent).toContain('Augment')
    expect(container.textContent).toContain('Aug Guard')
  })
})
