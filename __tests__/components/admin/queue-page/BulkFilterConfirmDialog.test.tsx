// __tests__/components/admin/queue-page/BulkFilterConfirmDialog.test.tsx
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import BulkFilterConfirmDialog from '@/components/admin/queue-page/BulkFilterConfirmDialog'

const baseAction = { label: 'Change status', tone: 'warning' as const }

describe('BulkFilterConfirmDialog', () => {
  it('shows the filter summary and the (captured) count', () => {
    render(
      <BulkFilterConfirmDialog
        open action={baseAction} noun="guard"
        filterSummary="Status: Active · Area: NCR" capturedCount={42}
        confirmThreshold={25} onConfirm={() => {}} onClose={() => {}}
      />,
    )
    expect(screen.getByText(/Status: Active · Area: NCR/)).toBeTruthy()
    expect(screen.getByText(/42 guards/)).toBeTruthy()
  })

  it('requires the typed count above the threshold', () => {
    const onConfirm = vi.fn()
    render(
      <BulkFilterConfirmDialog
        open action={baseAction} noun="guard"
        filterSummary="Status: Active" capturedCount={42}
        confirmThreshold={25} onConfirm={onConfirm} onClose={() => {}}
      />,
    )
    const confirm = screen.getByRole('button', { name: /change status/i })
    expect((confirm as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(/type 42 to confirm/i), { target: { value: '42' } })
    expect((confirm as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(confirm)
    expect(onConfirm).toHaveBeenCalledWith(undefined)
  })

  it('does not gate small sets (no typed-count input below threshold)', () => {
    const onConfirm = vi.fn()
    render(
      <BulkFilterConfirmDialog
        open action={baseAction} noun="detachment"
        filterSummary="Status: Operational" capturedCount={5}
        confirmThreshold={25} onConfirm={onConfirm} onClose={() => {}}
      />,
    )
    expect(screen.queryByLabelText(/type .* to confirm/i)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /change status/i }))
    expect(onConfirm).toHaveBeenCalled()
  })

  it('requires a reason when requiresReason is set', () => {
    const onConfirm = vi.fn()
    render(
      <BulkFilterConfirmDialog
        open action={{ ...baseAction, requiresReason: true }} noun="guard"
        filterSummary="Status: Active" capturedCount={3}
        confirmThreshold={25} onConfirm={onConfirm} onClose={() => {}}
      />,
    )
    const confirm = screen.getByRole('button', { name: /change status/i })
    expect((confirm as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(/reason/i), { target: { value: 'bulk correction' } })
    expect((confirm as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(confirm)
    expect(onConfirm).toHaveBeenCalledWith('bulk correction')
  })

  it('recounts on open when a recount fn is provided', async () => {
    const recount = vi.fn().mockResolvedValue(40)
    render(
      <BulkFilterConfirmDialog
        open action={baseAction} noun="guard"
        filterSummary="Status: Active" capturedCount={42}
        confirmThreshold={25} recount={recount} onConfirm={() => {}} onClose={() => {}}
      />,
    )
    await waitFor(() => expect(recount).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByText(/40 guards/)).toBeTruthy())
  })

  it('recountSelection is called with the real filter-mode selection and its number drives the title and the typed gate', async () => {
    const recountSelection = vi.fn().mockResolvedValue(30)
    const recount = vi.fn().mockResolvedValue(5)
    render(
      <BulkFilterConfirmDialog
        open action={baseAction} noun="guard"
        filterSummary="Status: Active" capturedCount={12}
        confirmThreshold={25} filter={{ status: "active" }} excludedIds={["a", "b"]}
        recount={recount} recountSelection={recountSelection}
        onConfirm={() => {}} onClose={() => {}}
      />,
    )
    await waitFor(() => expect(recountSelection).toHaveBeenCalledWith({ mode: "filter", filter: { status: "active" }, excludedIds: ["a", "b"] }))
    expect(recount).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByText(/30 guards/)).toBeTruthy())
    expect(screen.getByLabelText(/type 30 to confirm/i)).toBeTruthy()
  })

  it('a recount REFUSAL ({ error }) drops the captured count from the title: neutral action-only title, the refusal shown, Confirm disabled', async () => {
    const recountSelection = vi.fn().mockResolvedValue({ error: 'Too many movements match (more than 5,000). Refine the filter.' })
    render(
      <BulkFilterConfirmDialog
        open action={baseAction} noun="movement"
        filterSummary="Everything" capturedCount={9000}
        confirmThreshold={25} filter={{}} recountSelection={recountSelection}
        onConfirm={() => {}} onClose={() => {}}
      />,
    )
    // while the recount runs the captured count is still the placeholder
    expect(screen.getByRole('heading').textContent).toContain('9000 movements')
    expect(await screen.findByText('Too many movements match (more than 5,000). Refine the filter.')).toBeTruthy()
    const title = screen.getByRole('heading').textContent
    expect(title).toBe('Change status?')
    expect(title).not.toMatch(/9000|movements/)
    expect((screen.getByRole('button', { name: 'Change status' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it("a failed recount fails closed: inline alert, Confirm disabled, Retry re-runs it and the new count gates Confirm", async () => {
    const recountSelection = vi.fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(26)
    const onConfirm = vi.fn()
    render(
      <BulkFilterConfirmDialog
        open action={baseAction} noun="guard"
        filterSummary="Status: Active" capturedCount={25}
        confirmThreshold={25} filter={{}} excludedIds={[]}
        recountSelection={recountSelection} onConfirm={onConfirm} onClose={() => {}}
      />,
    )
    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toMatch(/Couldn.t recount the selection — try again\./)
    // Captured 25 is at the threshold (no typed gate) — that stale number must NOT unlock Confirm.
    const confirm = screen.getByRole("button", { name: /change status/i }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    fireEvent.click(confirm)
    expect(onConfirm).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(recountSelection).toHaveBeenCalledTimes(2))
    const typed = await screen.findByLabelText(/type 26 to confirm/i)
    expect(screen.queryByRole("alert")).toBeNull()
    expect(confirm.disabled).toBe(true)
    fireEvent.change(typed, { target: { value: "26" } })
    expect(confirm.disabled).toBe(false)
    fireEvent.click(confirm)
    expect(onConfirm).toHaveBeenCalled()
  })

  it("the plain recount path fails closed too (no silent fallback to the captured count)", async () => {
    const recount = vi.fn().mockRejectedValue(new Error("denied"))
    render(
      <BulkFilterConfirmDialog
        open action={baseAction} noun="guard"
        filterSummary="Status: Active" capturedCount={5}
        confirmThreshold={25} filter={{ a: "b" }} recount={recount}
        onConfirm={() => {}} onClose={() => {}}
      />,
    )
    expect((await screen.findByRole("alert")).textContent).toMatch(/Couldn.t recount/)
    expect((screen.getByRole("button", { name: /change status/i }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy()
    expect(recount).toHaveBeenCalledWith({ a: "b" })
  })

  it('Retry re-runs the recount without wiping a typed reason', async () => {
    const recountSelection = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(3)
    const onConfirm = vi.fn()
    render(
      <BulkFilterConfirmDialog
        open action={{ ...baseAction, requiresReason: true }} noun='guard'
        filterSummary='Status: Active' capturedCount={3}
        confirmThreshold={25} filter={{}} excludedIds={[]}
        recountSelection={recountSelection} onConfirm={onConfirm} onClose={() => {}}
      />,
    )
    fireEvent.change(screen.getByLabelText(/reason/i), { target: { value: 'bulk correction' } })
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(recountSelection).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect((screen.getByLabelText(/reason/i) as HTMLTextAreaElement).value).toBe('bulk correction')
    const confirm = screen.getByRole('button', { name: /change status/i }) as HTMLButtonElement
    await waitFor(() => expect(confirm.disabled).toBe(false))
    fireEvent.click(confirm)
    expect(onConfirm).toHaveBeenCalledWith('bulk correction')
  })
})

describe('BulkFilterConfirmDialog — a definitive recount refusal ({ error })', () => {
  const MSG = 'Too many movements match (more than 5,000). Refine the filter.'
  const mount = (recountSelection: () => Promise<number | { error: string }>) => render(
    <BulkFilterConfirmDialog
      open action={baseAction} noun="movement" filterSummary="All" capturedCount={9000}
      confirmThreshold={25} recountSelection={recountSelection} onConfirm={() => {}} onClose={() => {}}
    />,
  )

  it('shows the returned message, keeps Confirm disabled (even once the count is typed), and offers no Retry', async () => {
    mount(async () => ({ error: MSG }))
    expect(await screen.findByText(MSG)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.queryByText(/Couldn.t recount/)).toBeNull()
    expect(screen.queryByLabelText(/to confirm/i)).toBeNull()
    expect((screen.getByRole('button', { name: /change status/i }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('a genuine rejection still shows the generic alert + Retry, not a message', async () => {
    mount(async () => { throw new Error('network') })
    expect(await screen.findByText(/Couldn.t recount the selection/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.queryByText(MSG)).toBeNull()
  })

  it('a plain number keeps working (other consumers unchanged)', async () => {
    mount(async () => 30)
    expect(await screen.findByLabelText(/type 30 to confirm/i)).toBeTruthy()
  })
})
