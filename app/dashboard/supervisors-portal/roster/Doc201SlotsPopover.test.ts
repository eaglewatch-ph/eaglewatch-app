// @vitest-environment jsdom
import { createElement } from 'react'
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Doc201SlotsPopover, { slotsFor } from './Doc201SlotsPopover'
import type { GuardRow } from './types'

afterEach(cleanup)

describe('slotsFor', () => {
  it('merges a mixed guard (one of each state) in canonical doc order', () => {
    const slots = slotsFor({
      doc201Expired: [{ key: 'nbi_clearance', expiryLabel: 'Mar 6, 2026', daysOverdue: 142, overdueLabel: '142d overdue' }],
      doc201Expiring: [{ key: 'drug_test', expiryLabel: 'Aug 7, 2026', daysLeft: 12, dueLabel: 'in 12d' }],
      doc201Ok: [{ key: 'neuro_psych', expiry: '2027-01-01' }],
      doc201Missing: ['barangay_clearance', 'police_clearance', 'medical_cert', 'chest_xray'],
      doc201Pending: [],
    })
    // Canonical order: neuro_psych, drug_test, nbi_clearance, barangay_clearance, police_clearance, medical_cert, chest_xray.
    expect(slots.map((s) => s.key)).toEqual([
      'neuro_psych', 'drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance',
      'medical_cert', 'chest_xray',
    ])
    expect(slots.map((s) => s.state)).toEqual(['ok', 'expiring', 'expired', 'missing', 'missing', 'missing', 'missing'])

    const ok = slots.find((s) => s.key === 'neuro_psych')!
    expect(ok.state).toBe('ok')
    expect(ok.expiryLabel).toBe('Jan 1, 2027') // formatted client-side from the raw ISO date

    const expiring = slots.find((s) => s.key === 'drug_test')!
    expect(expiring.detail).toBe('in 12d')

    const expired = slots.find((s) => s.key === 'nbi_clearance')!
    expect(expired.detail).toBe('142d overdue')

    for (const key of ['barangay_clearance', 'police_clearance', 'medical_cert', 'chest_xray'] as const) {
      const missing = slots.find((s) => s.key === key)!
      expect(missing.expiryLabel).toBeNull()
      expect(missing.detail).toBeNull()
    }
  })

  it('renders a guard with zero records on file as seven missing slots, in canonical order', () => {
    const slots = slotsFor({
      doc201Expired: [],
      doc201Expiring: [],
      doc201Ok: [],
      doc201Missing: [
        'neuro_psych', 'drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance',
        'medical_cert', 'chest_xray',
      ],
      doc201Pending: [],
    })
    expect(slots.map((s) => s.key)).toEqual([
      'neuro_psych', 'drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance',
      'medical_cert', 'chest_xray',
    ])
    expect(slots.every((s) => s.state === 'missing')).toBe(true)
  })

  it('never renders a doc type twice even if it somehow appeared in two buckets', () => {
    // Defensive case: NBI shows up as both expired and (erroneously) ok. The
    // map keys by canonical doc key, so the later write (ok) wins and there is
    // exactly one NBI slot, not two.
    const slots = slotsFor({
      doc201Expired: [{ key: 'nbi_clearance', expiryLabel: 'Mar 6, 2026', daysOverdue: 142, overdueLabel: '142d overdue' }],
      doc201Expiring: [],
      doc201Ok: [{ key: 'nbi_clearance', expiry: '2027-01-01' }],
      doc201Missing: [],
      doc201Pending: [],
    })
    const nbiSlots = slots.filter((s) => s.key === 'nbi_clearance')
    expect(nbiSlots).toHaveLength(1)
    expect(nbiSlots[0].state).toBe('ok')
  })

  it('keeps canonical order regardless of input order across buckets', () => {
    const slots = slotsFor({
      doc201Expired: [{ key: 'police_clearance', expiryLabel: 'Jan 1, 2026', daysOverdue: 206, overdueLabel: '206d overdue' }],
      doc201Expiring: [{ key: 'neuro_psych', expiryLabel: 'Aug 1, 2026', daysLeft: 6, dueLabel: 'in 6d' }],
      doc201Ok: [{ key: 'barangay_clearance', expiry: '2027-01-01' }],
      doc201Missing: ['drug_test', 'nbi_clearance', 'medical_cert', 'chest_xray'],
      doc201Pending: [],
    })
    expect(slots.map((s) => s.key)).toEqual([
      'neuro_psych', 'drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance',
      'medical_cert', 'chest_xray',
    ])
  })

  // A doc with a submitted-and-awaiting-review renewal is excluded from
  // doc201Ok/doc201Missing (buildDoc201Slots, roster/doc201-slots.ts) — it
  // must still occupy its slot here, as a distinct 'pending' state, not
  // silently vanish from the 5-slot picture.
  it('surfaces a pending doc key as a distinct pending slot, not ok or missing', () => {
    const slots = slotsFor({
      doc201Expired: [],
      doc201Expiring: [],
      doc201Ok: [{ key: 'drug_test', expiry: '2027-01-01' }],
      doc201Missing: ['barangay_clearance', 'police_clearance', 'neuro_psych', 'medical_cert', 'chest_xray'],
      doc201Pending: ['nbi_clearance'],
    })
    expect(slots.map((s) => s.key)).toEqual([
      'neuro_psych', 'drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance',
      'medical_cert', 'chest_xray',
    ])
    const nbi = slots.find((s) => s.key === 'nbi_clearance')!
    expect(nbi.state).toBe('pending')
    expect(nbi.label).toBe('NBI') // formatted here from the key, not shipped as text
    expect(nbi.expiryLabel).toBe('renewal pending')
    expect(nbi.detail).toBeNull()
  })

  it('slots several pending docs into canonical order alongside the other states', () => {
    const slots = slotsFor({
      doc201Expired: [{ key: 'police_clearance', expiryLabel: 'Jan 1, 2026', daysOverdue: 206, overdueLabel: '206d overdue' }],
      doc201Expiring: [],
      doc201Ok: [],
      doc201Missing: ['drug_test', 'medical_cert', 'chest_xray'],
      doc201Pending: ['neuro_psych', 'nbi_clearance', 'barangay_clearance'],
    })
    expect(slots.map((s) => s.key)).toEqual([
      'neuro_psych', 'drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance',
      'medical_cert', 'chest_xray',
    ])
    expect(slots.map((s) => s.state)).toEqual([
      'pending', 'missing', 'pending', 'pending', 'expired', 'missing', 'missing',
    ])
  })
})

// Failure caught: a guard with expired AND expiring docs has no route left from the roster to the expiring ones.
describe('Doc201SlotsPopover links', () => {
  it('each expired or expiring row opens the matching 201 Files view; other rows are not links', () => {
    const g = {
      id: 'g1', detachmentId: 'd1', fullName: 'Test Guard',
      doc201Expired: [{ key: 'nbi_clearance', expiryLabel: 'Mar 6, 2026', daysOverdue: 142, overdueLabel: '142d overdue' }],
      doc201Expiring: [{ key: 'drug_test', expiryLabel: 'Aug 7, 2026', daysLeft: 12, dueLabel: 'in 12d' }],
      doc201Ok: [{ key: 'neuro_psych', expiry: '2027-01-01' }],
      doc201Missing: ['police_clearance'],
      doc201Pending: [],
    } as unknown as GuardRow
    render(createElement(Doc201SlotsPopover, { g }))
    fireEvent.click(screen.getByRole('button'))
    const base = '/dashboard/supervisors-portal/expiring-files?det=d1&guard=g1&tab='
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([`${base}expiring`, `${base}expired`])
  })
})


// Failure caught: a keyboard user opens "+N more" and Tab leaves the portalled panel before reaching its links.
describe('Doc201SlotsPopover keyboard', () => {
  const guard = (urgent: boolean) => ({
    id: 'g1', detachmentId: 'd1', fullName: 'Test Guard',
    doc201Expired: urgent ? [{ key: 'nbi_clearance', expiryLabel: 'Mar 6, 2026', daysOverdue: 142, overdueLabel: '142d overdue' }] : [],
    doc201Expiring: urgent ? [{ key: 'drug_test', expiryLabel: 'Aug 7, 2026', daysLeft: 12, dueLabel: 'in 12d' }] : [],
    doc201Ok: [{ key: 'neuro_psych', expiry: '2027-01-01' }],
    doc201Missing: ['police_clearance'],
    doc201Pending: [],
  }) as unknown as GuardRow

  async function openByKeyboard(g: GuardRow) {
    const user = userEvent.setup()
    render(createElement(Doc201SlotsPopover, { g }))
    const trigger = screen.getByRole('button')
    trigger.focus()
    await user.keyboard('{Enter}')
    await screen.findByRole('group')
    return { user, trigger }
  }

  it('focuses the first link on open and Escape returns focus to the trigger', async () => {
    const { user, trigger } = await openByKeyboard(guard(true))
    expect(document.activeElement).toBe(screen.getAllByRole('link')[0])
    await user.keyboard('{Escape}')
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    expect(screen.queryByRole('group')).toBeNull()
  })

  it('keeps focus on the trigger when the panel has no link', async () => {
    const { trigger } = await openByKeyboard(guard(false))
    expect(screen.queryByRole('link')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })
})
