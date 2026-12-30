import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

vi.mock('../actions', () => ({ addStoreType: vi.fn(), updateStoreType: vi.fn(), deleteStoreType: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))

import StoreTypesTable from '../StoreTypesTable'
import type { StoreType } from '@/types/master-lists'

afterEach(cleanup)

const type = (id: string, name: string) => ({ id, name, client_id: null }) as unknown as StoreType
const mall = type('t1', 'Mall')
const mallBranch = type('t2', 'Mall Branch')

// router.refresh() re-renders the page with fresh `initialData`; an undo that brings a store type back must SHOW it.
// `rerender` with new props is exactly what that does to a client component (Codex recheck P2).
describe('StoreTypesTable follows its initialData prop', () => {
  it('a restored store type appears after a refresh, and an open edit form stays open', () => {
    const { rerender } = render(<StoreTypesTable initialData={[mall]} clients={[]} />)
    fireEvent.click(screen.getByRole('button', { name: /edit/i }))
    expect((screen.getByPlaceholderText(/Store type e\.g\./) as HTMLInputElement).value).toBe('Mall')
    expect(screen.queryByText('Mall Branch')).toBeNull()

    rerender(<StoreTypesTable initialData={[mall, mallBranch]} clients={[]} />)

    expect(screen.getByText('Mall Branch')).toBeTruthy()                                       // the restored row is VISIBLE
    expect((screen.getByPlaceholderText(/Store type e\.g\./) as HTMLInputElement).value).toBe('Mall')   // the edit form survived the refresh
    expect(screen.getByText('Editing:')).toBeTruthy()
  })

  it('when the row being edited is merged away by the refresh, the edit form closes and the Add button is back', () => {
    const { rerender } = render(<StoreTypesTable initialData={[mall, mallBranch]} clients={[]} />)
    fireEvent.click(screen.getAllByRole('button', { name: /edit/i })[0])
    expect(screen.getByText('Editing:')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add store type' })).toBeNull()       // hidden while an edit is open

    rerender(<StoreTypesTable initialData={[mallBranch]} clients={[]} />)

    expect(screen.queryByText('Editing:')).toBeNull()
    expect(screen.queryByPlaceholderText(/Store type e\.g\./)).toBeNull()
    expect(screen.getByRole('button', { name: 'Add store type' })).toBeTruthy()       // gated on the derived row, not the stale id
  })

  it('a stale edit id is cleared: when the edited row returns after a refresh without it, its edit form does NOT reopen', () => {
    const { rerender } = render(<StoreTypesTable initialData={[mall, mallBranch]} clients={[]} />)
    fireEvent.click(screen.getAllByRole('button', { name: /edit/i })[0])
    expect((screen.getByPlaceholderText(/Store type e\.g\./) as HTMLInputElement).value).toBe('Mall')

    rerender(<StoreTypesTable initialData={[mallBranch]} clients={[]} />)       // Mall merged away: the form closes
    expect(screen.queryByText('Editing:')).toBeNull()

    rerender(<StoreTypesTable initialData={[mall, mallBranch]} clients={[]} />)  // Mall restored (an undo): still closed
    expect(screen.getByText('Mall')).toBeTruthy()
    expect(screen.queryByText('Editing:')).toBeNull()
    expect(screen.queryByPlaceholderText(/Store type e\.g\./)).toBeNull()
    expect(screen.getByRole('button', { name: 'Add store type' })).toBeTruthy()
  })

  it('an open Add form survives a refresh', () => {
    const { rerender } = render(<StoreTypesTable initialData={[mall]} clients={[]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add store type' }))
    const input = screen.getByPlaceholderText(/Store type e\.g\./) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Typed' } })
    rerender(<StoreTypesTable initialData={[mall, mallBranch]} clients={[]} />)
    expect(screen.getByPlaceholderText(/Store type e\.g\./)).toBe(input)
    expect(input.value).toBe('Typed')
  })
})
