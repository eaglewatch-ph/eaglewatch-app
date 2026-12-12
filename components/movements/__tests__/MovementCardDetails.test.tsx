// The phone card's Details region: everything the trimmed card face dropped. Each case names the failure it catches.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const MOVEMENT = '8b1a3f5e-0000-4000-8000-000000000002'
const full = vi.hoisted(() => ({ value: {} as Record<string, unknown>, from: vi.fn() }))
vi.mock('@/lib/supabase/client', () => {
  const chain = (table: string) => {
    full.from(table)
    const q: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'order', 'in']) q[m] = () => q
    q.maybeSingle = async () => ({ data: table === 'guard_movement_reports' ? full.value : null })
    q.then = (cb: (r: { data: unknown[] }) => unknown) => cb({ data: [] })
    return q
  }
  return { createClient: () => ({ from: chain }) }
})
vi.mock('@/components/movements/MovementStatusActions', () => ({ default: () => <div>status widget</div> }))
vi.mock('@/components/training/TrainingEligibilityWarning', () => ({ default: () => null }))

import MovementCardDetails, { type MovementCardDetailsProps } from '../MovementCardDetails'

afterEach(() => { cleanup(); full.from.mockClear(); full.value = {} })

const row = (over: Record<string, unknown> = {}) => ({
  id: MOVEMENT, movement_type: 'on_sick_leave', guard_id: 'g1', guard_name: 'Dela Cruz, Juan', guard_code: 'G-001',
  guard_position: 'Security Guard', guard_contact_number: '09000000001', review_status: 'acknowledged',
  effective_date: '2026-11-17', expected_return: '2026-11-25', detachment_id: 'd1', detachment_name: 'Alpha',
  supervisor_name: 'Sup One', created_at: '2026-11-17T00:00:00Z', ...over,
}) as never

const props = (over: Partial<MovementCardDetailsProps> = {}): MovementCardDetailsProps => ({
  row: row(), tab: 'out-guards', id: 'gm-card-details-1', viewerIsAdmin: true, guardProfileBase: '/dashboard/admin/human-resources/employees',
  canEdit: true, basePath: '/dashboard/admin/deployment/guard-movement', today: '2026-11-29', ...over,
})

describe('MovementCardDetails', () => {
  it('shows the detachment, then the supervisor (with "Number unavailable"), then coverage', async () => {
    // Catches: phone Details showing less than today's card did (supervisor line / coverage dropped).
    const r = row({ supervisor_contact: { name: 'R. Bautista', position: 'Detachment Commander', phone: null, phoneUnavailable: true } })
    render(<MovementCardDetails {...props({ row: r })} />)
    const text = screen.getByRole('region', { name: 'Details for Dela Cruz, Juan' }).textContent ?? ''
    const at = (s: string) => text.indexOf(s)
    expect(at('Detachment')).toBeGreaterThanOrEqual(0)
    expect(at('Detachment')).toBeLessThan(at('R. Bautista'))
    expect(text).toContain('Number unavailable')
    expect(at('R. Bautista')).toBeLessThan(at('Coverage'))
    await waitFor(() => expect(full.from).toHaveBeenCalled())
  })

  it('says "now at <site>" beside the supervisor only when the guard has moved from the report site', () => {
    // Catches: a transferred guard's supervisor shown as if they belonged to the row's (old) site.
    const sc = { name: 'B. Supervisor', position: 'Detachment Commander', phone: null, phoneUnavailable: true }
    const moved = row({ supervisor_contact: sc, current_detachment_id: 'd2', current_detachment_name: 'Bravo' })
    const { unmount } = render(<MovementCardDetails {...props({ row: moved })} />)
    expect(screen.getByText('now at Bravo')).toBeInTheDocument()
    unmount()
    const same = row({ supervisor_contact: sc, current_detachment_id: 'd1', current_detachment_name: 'Alpha' })
    render(<MovementCardDetails {...props({ row: same })} />)
    expect(screen.queryByText(/now at/)).toBeNull()
  })

  it('a moved guard whose new site has no supervisor still shows "now at", and an unnamed new site shows "another site"', () => {
    // Catches: "<report site> / No supervisor assigned" read as the report site having no supervisor (R1-B1/F1).
    const moved = row({ supervisor_contact: null, current_detachment_id: 'd2', current_detachment_name: 'Bravo' })
    const { unmount } = render(<MovementCardDetails {...props({ row: moved })} />)
    expect(screen.getByText('No supervisor assigned')).toBeInTheDocument()
    expect(screen.getByText('now at Bravo')).toBeInTheDocument()
    // Catches: with no contact the note ran into the status ("No supervisor assignednow at Bravo").
    expect(screen.getByText('now at Bravo')).toHaveClass('ml-2')
    unmount()
    const unnamed = row({ supervisor_contact: null, current_detachment_id: 'd2', current_detachment_name: null })
    render(<MovementCardDetails {...props({ row: unnamed })} />)
    expect(screen.getByText('now at another site')).toBeInTheDocument()
  })

  it('a row with no movement record opens with detachment and supervisor and never fetches by id', () => {
    // Catches: Details on a status-only / no-report row crashing or querying with an empty id.
    const r = row({ id: '', is_status_only: true, supervisor_contact_unavailable: true })
    render(<MovementCardDetails {...props({ row: r })} />)
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    expect(screen.getByText('Supervisor unavailable')).toBeInTheDocument()
    expect(screen.getByText('Nobody filed one')).toBeInTheDocument()
    expect(full.from).not.toHaveBeenCalled()
  })

  it('the supervisor portal sees no admin routes: no report/print/editor/AWOL/origin links, detachment is plain text', async () => {
    // Catches: admin-only routes leaking to the supervisor portal.
    const r = row({
      movement_type: 'assignment_order', open_awol_case: { href: '/x/awol', sequence: 1 }, origin_request: { id: 'q1', type: 'transfer' },
    })
    render(<MovementCardDetails {...props({ row: r, viewerIsAdmin: false, canEdit: false })} />)
    await waitFor(() => expect(full.from).toHaveBeenCalled())
    for (const name of [/View full report/, /Print/, /AWOL case/, /from .* request/, /Open Full Editor/]) {
      expect(screen.queryByRole('link', { name })).toBeNull()
    }
    expect(screen.queryByRole('link', { name: 'Alpha' })).toBeNull()
    expect(screen.getByText('Alpha')).toBeInTheDocument()
  })

  it('Records hides Change Status (§10.4); a read-only admin never gets it on Out Guards either', async () => {
    // Catches: the hidden status block coming back on Records, or transition buttons offered to a viewer.
    const { unmount } = render(<MovementCardDetails {...props({ tab: 'records', hideChangeStatus: true })} />)
    await waitFor(() => expect(full.from).toHaveBeenCalled())
    expect(screen.queryByText('Change Status')).toBeNull()
    unmount()
    render(<MovementCardDetails {...props({ row: row({ review_status: 'pending' }), canEdit: false })} />)
    await waitFor(() => expect(full.from).toHaveBeenCalled())
    expect(screen.queryByText('Change Status')).toBeNull()
    expect(screen.queryByText('status widget')).toBeNull()
  })

  it('an editor on Out Guards with a pending row still sees Change Status (control)', async () => {
    // Catches: the gate hiding the widget from the people who need it.
    render(<MovementCardDetails {...props({ row: row({ review_status: 'pending' }) })} />)
    expect(await screen.findByText('Change Status')).toBeInTheDocument()
  })

  it('a cancelled Assignment Order still prints its void copy for an admin, and not for the portal', async () => {
    // Catches: void orders losing their print path.
    const r = row({ movement_type: 'assignment_order', review_status: 'cancelled' })
    const { unmount } = render(<MovementCardDetails {...props({ row: r })} />)
    expect(screen.getByRole('link', { name: 'Print Assignment Order' })).toHaveAttribute('href', `/dashboard/admin/deployment/guard-movement/${MOVEMENT}/print`)
    unmount()
    render(<MovementCardDetails {...props({ row: r, viewerIsAdmin: false })} />)
    expect(screen.queryByRole('link', { name: 'Print Assignment Order' })).toBeNull()
  })

  it('an Assignment Order shows its control number from the lazy read', async () => {
    // Catches: the AO control number missing from Details.
    full.value = { id: MOVEMENT, movement_type: 'assignment_order', ao_control_no: 'AO-2026-0042' }
    render(<MovementCardDetails {...props({ row: row({ movement_type: 'assignment_order' }) })} />)
    expect(await screen.findByText('AO-2026-0042')).toBeInTheDocument()
    expect(screen.getByText('AO control number')).toBeInTheDocument()
  })

  describe('Queue Proof block (#2609 PR 3b-2b)', () => {
    const file = (over: Record<string, unknown> = {}) => ({
      href: '/api/movements/attachment?m=m1&col=rbtd_proof_attachment_url', label: 'Proof presented', image: true, fromLeave: false, ...over,
    })
    const waiting = (proof: unknown) => row({ movement_type: 'request_back_to_duty', review_status: 'pending', rbtd_proof: proof })
    const queue = (r: unknown) => props({ row: r as never, tab: 'queue' })

    it('a thumbnail whose image is refused (no access, gone, expired) becomes an "Open" link', () => {
      // Catches: a broken-image icon with no way to open the file when the viewer is denied access or the signed link expired.
      render(<MovementCardDetails {...queue(waiting({ count: 1, files: [file()] }))} />)
      const img = screen.getByRole('img', { name: 'Proof presented' })
      expect(img).toHaveAttribute('loading', 'lazy')
      fireEvent.error(img)
      expect(screen.queryByRole('img', { name: 'Proof presented' })).toBeNull()
      expect(screen.getByRole('link', { name: 'Open Proof presented' })).toHaveAttribute('target', '_blank')
    })

    it('a pdf is a link, never an <img>', () => {
      // Catches: the browser asked to draw a pdf as a picture (a blank box that looks like missing proof).
      render(<MovementCardDetails {...queue(waiting({ count: 1, files: [file({ image: false, label: 'Attachment' })] }))} />)
      expect(screen.queryByRole('img')).toBeNull()
      expect(screen.getByRole('link', { name: 'Open Attachment' })).toBeInTheDocument()
    })

    it('an unknown count says so and still lists the files that are known', () => {
      // Catches: an unknown count shown as "no proof", or the known files hidden with it.
      render(<MovementCardDetails {...queue(waiting({ count: null, files: [file()] }))} />)
      expect(screen.getByText(/Couldn.t count the proof files/)).toBeInTheDocument()
      expect(screen.getByRole('img', { name: 'Proof presented' })).toBeInTheDocument()
    })

    it('a row that is not a waiting return request shows no Proof block', () => {
      // Catches: an empty "Proof" row on every leave / report card, or on a return request that is no longer waiting (rbtd_proof null).
      const { unmount } = render(<MovementCardDetails {...queue(row({ rbtd_proof: null }))} />)
      expect(screen.queryByText('Proof')).toBeNull()
      unmount()
      render(<MovementCardDetails {...queue(row({ movement_type: 'request_back_to_duty', review_status: 'approved_back_to_duty', rbtd_proof: null }))} />)
      expect(screen.queryByText('Proof')).toBeNull()
    })
  })
})
