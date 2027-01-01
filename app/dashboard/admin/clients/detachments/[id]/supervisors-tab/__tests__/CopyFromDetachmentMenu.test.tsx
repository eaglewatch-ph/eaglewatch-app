import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest'
import { act, render, screen, cleanup, fireEvent } from '@testing-library/react'

vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn(), noteServerReached: () => false, UNSAVED_EDITS_TOAST_TEXT: '' }))
vi.mock('../mutations', () => ({ saveSupervisorAmounts: vi.fn() }))
vi.mock('../load-actions', () => ({ loadCopySource: vi.fn() }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange: (site: { id: string; name: string }) => void }) => (
    <>{['A', 'B'].map((x) => <button key={x} type="button" onClick={() => onChange({ id: x, name: `Site ${x}` })}>Pick {x}</button>)}</>
  ),
}))

import CopyFromDetachmentMenu from '../CopyFromDetachmentMenu'
import { loadCopySource } from '../load-actions'
import { computedRow } from './people-fixtures'

const amounts = (employee_id: string, client_subsidized: string) => ({ employee_id, client_subsidized, agency_subsidized: null })
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const mount = () => render(<CopyFromDetachmentMenu targetDetachmentId="omega" rows={[computedRow()]} onClose={vi.fn()} />)

beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)

describe('copying the amounts of another detachment', () => {
  // Failure caught: one site's amounts confirmed and saved as copied from another picked while they loaded.
  it('drops the answer for a site that is no longer picked', async () => {
    let answer!: (rows: ReturnType<typeof amounts>[]) => void
    vi.mocked(loadCopySource).mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    mount()
    press('Pick A')
    press('Next')
    press('Pick B')
    await act(async () => answer([amounts('e1', '1111')]))

    expect(screen.queryByRole('button', { name: 'Copy values' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
  })

  // Failure caught: someone the list leaves out being copied to, which refuses every copy or writes unseen amounts.
  it('leaves out anyone the list does not show', async () => {
    vi.mocked(loadCopySource).mockResolvedValue([amounts('e1', '1111'), amounts('gone', '2222')])
    mount()
    press('Pick A')
    await act(async () => press('Next'))

    expect(screen.getByText('Ana Cruz')).toBeInTheDocument()
    expect(screen.queryByText('2222')).toBeNull()
  })
})
