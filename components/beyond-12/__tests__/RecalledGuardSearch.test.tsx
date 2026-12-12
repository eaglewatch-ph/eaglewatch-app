/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Beyond12GuardHit } from '@/lib/beyond-12/action-types'

const m = vi.hoisted(() => ({ search: vi.fn() }))
vi.mock('@/lib/beyond-12/actions', () => ({ searchBeyond12Guards: m.search }))

import RecalledGuardSearch from '../RecalledGuardSearch'

const DET = '11111111-1111-4111-8111-111111111111'
const HIT: Beyond12GuardHit = { id: 'g1', full_name: 'Gabriel Synth', guard_code: 'G-1', detachment_id: DET, detachment_name: 'Alpha', in_detachment: true }

afterEach(() => { cleanup(); m.search.mockReset() })

describe('RecalledGuardSearch', () => {
  it('a reply that lands after the query dropped below 2 letters shows nothing (no stale hits, no "No guard found")', async () => {
    let resolve: (hits: Beyond12GuardHit[]) => void = () => {}
    m.search.mockReturnValue(new Promise<Beyond12GuardHit[]>((r) => { resolve = r }))
    render(<RecalledGuardSearch label="Recalled guard" detachmentId={DET} value={null} onChange={() => {}} />)
    const input = screen.getByPlaceholderText('Type a name or guard code')

    fireEvent.change(input, { target: { value: 'Ga' } })
    await waitFor(() => expect(m.search).toHaveBeenCalledTimes(1)) // the debounced search is now in flight
    fireEvent.change(input, { target: { value: 'G' } })
    resolve([HIT])
    await new Promise((r) => setTimeout(r, 20))

    expect(screen.queryByText('Gabriel Synth')).toBeNull()
    expect(screen.queryByText(/No guard found/)).toBeNull()
  })

  it('a reply to an empty box that resolves with no guards shows no "No guard found" either', async () => {
    let resolve: (hits: Beyond12GuardHit[]) => void = () => {}
    m.search.mockReturnValue(new Promise<Beyond12GuardHit[]>((r) => { resolve = r }))
    render(<RecalledGuardSearch label="Recalled guard" detachmentId={DET} value={null} onChange={() => {}} />)
    const input = screen.getByPlaceholderText('Type a name or guard code')
    fireEvent.change(input, { target: { value: 'Ga' } })
    await waitFor(() => expect(m.search).toHaveBeenCalledTimes(1))
    fireEvent.change(input, { target: { value: '' } })
    resolve([])
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByText(/No guard found/)).toBeNull()
  })

  it('a current reply still lands', async () => {
    m.search.mockResolvedValue([HIT])
    render(<RecalledGuardSearch label="Recalled guard" detachmentId={DET} value={null} onChange={() => {}} />)
    fireEvent.change(screen.getByPlaceholderText('Type a name or guard code'), { target: { value: 'Ga' } })
    expect(await screen.findByText('Gabriel Synth')).toBeTruthy()
  })
})
