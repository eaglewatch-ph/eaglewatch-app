// Part A (PR #1533): MovementDetailsBody links every attachment through /api/movements/attachment (the files are private), whatever the
// stored form: a private reference or a legacy public photos URL (the route redirects the latter to the project's own origin).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'

const MOVEMENT = '8b1a3f5e-0000-4000-8000-000000000001'
const full = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('@/lib/supabase/client', () => {
  const chain = (table: string) => {
    const q: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'order', 'in']) q[m] = () => q
    q.maybeSingle = async () => ({ data: table === 'guard_movement_reports' ? full.value : null })
    q.then = (cb: (r: { data: unknown[] }) => unknown) => cb({ data: [] })
    return q
  }
  return { createClient: () => ({ from: chain }) }
})
vi.mock('@/components/movements/MovementStatusActions', () => ({ default: () => null }))
vi.mock('@/components/movements/DisciplineCasePill', () => ({ default: () => null }))
vi.mock('@/components/training/TrainingEligibilityWarning', () => ({ default: () => null }))

import MovementDetailsBody from '../MovementDetailsBody'

afterEach(cleanup)

const row = (type: string) => ({
  id: MOVEMENT, movement_type: type, guard_id: 'g1', guard_name: 'Dela Cruz, Juan', review_status: 'pending', effective_date: '2026-10-05',
  detachment_name: 'Alpha', created_at: '2026-10-05T00:00:00Z',
}) as never

describe('MovementDetailsBody attachment links', () => {
  it('sick leave: legacy and private references both render the route href; the stored value is never an href', async () => {
    full.value = {
      id: MOVEMENT, movement_type: 'on_sick_leave',
      sl_attachment_url: 'https://old.example/storage/v1/object/public/photos/guard-movements/u-1/1-a.png',
      scr_texted_attachment_url: 'movement-documents/guard-movements/scr_texted_attachment/u-1/1-b.png',
      scr_called_attachment_url: null,
    }
    const { container } = render(<MovementDetailsBody row={row('on_sick_leave')} showHeader={false} />)
    await waitFor(() => expect(screen.getAllByText('View attachment').length).toBe(2))
    const hrefs = screen.getAllByText('View attachment').map((a) => a.getAttribute('href')).sort()
    expect(hrefs).toEqual([
      `/api/movements/attachment?m=${MOVEMENT}&col=scr_texted_attachment_url`,
      `/api/movements/attachment?m=${MOVEMENT}&col=sl_attachment_url`,
    ])
    for (const a of container.querySelectorAll('a')) {
      expect(a.getAttribute('href') ?? '').not.toMatch(/photos\/|movement-documents\//)
    }
  })

  it('an empty column renders no link', async () => {
    full.value = { id: MOVEMENT, movement_type: 'awol_confirmed', awol_attachment_url: null }
    render(<MovementDetailsBody row={row('awol_confirmed')} showHeader={false} />)
    await waitFor(() => expect(screen.getByText('AWOL Verified')).toBeTruthy()) // the section rendered, with nothing to link
    expect(screen.queryByText('View attachment')).toBeNull()
  })
})
