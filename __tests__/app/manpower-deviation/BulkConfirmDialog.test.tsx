// __tests__/app/manpower-deviation/BulkConfirmDialog.test.tsx
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import BulkConfirmDialog from '@/app/dashboard/admin/manhour/manpower-deviation/BulkConfirmDialog'

describe('BulkConfirmDialog', () => {
  it('small mode (≤5): Confirm button is enabled immediately', () => {
    const onConfirm = vi.fn()
    render(
      <BulkConfirmDialog
        open mode="small" count={3} action="approve"
        sharedNote="Approve routine extensions" onConfirm={onConfirm} onClose={() => {}}
      />,
    )
    const confirmBtn = screen.getByRole('button', { name: /confirm approve/i })
    expect(confirmBtn).not.toBeDisabled()
    fireEvent.click(confirmBtn)
    expect(onConfirm).toHaveBeenCalled()
  })

  it('large mode (>5): Confirm disabled until count is typed', () => {
    const onConfirm = vi.fn()
    render(
      <BulkConfirmDialog
        open mode="large" count={12} action="deny"
        sharedNote="Bulk deny — out of policy" onConfirm={onConfirm} onClose={() => {}}
      />,
    )
    const confirmBtn = screen.getByRole('button', { name: /confirm deny/i })
    expect(confirmBtn).toBeDisabled()
    fireEvent.change(screen.getByPlaceholderText(/type 12 to confirm/i), { target: { value: '12' } })
    expect(confirmBtn).not.toBeDisabled()
    fireEvent.click(confirmBtn)
    expect(onConfirm).toHaveBeenCalled()
  })

  it('large mode: wrong count still disabled', () => {
    render(
      <BulkConfirmDialog
        open mode="large" count={12} action="approve"
        sharedNote="x" onConfirm={() => {}} onClose={() => {}}
      />,
    )
    fireEvent.change(screen.getByPlaceholderText(/type 12 to confirm/i), { target: { value: '11' } })
    expect(screen.getByRole('button', { name: /confirm approve/i })).toBeDisabled()
  })

  it('single mode: dialog title mentions the row label', () => {
    render(
      <BulkConfirmDialog
        open mode="single" count={1} action="approve" singleLabel="Extension for Juan Cruz"
        sharedNote="" onConfirm={() => {}} onClose={() => {}}
      />,
    )
    expect(screen.getByRole('dialog')).toHaveTextContent(/Extension for Juan Cruz/)
  })

  it('closed when open=false', () => {
    render(
      <BulkConfirmDialog
        open={false} mode="small" count={1} action="approve"
        sharedNote="" onConfirm={() => {}} onClose={() => {}}
      />,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
