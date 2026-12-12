// @vitest-environment jsdom
// A rejected save (network drop, deploy invalidating the action id, server crash) must show a
// message, release the busy state and repaint once: datePriorStint is a single update that may
// have committed with only the response lost. The success path keeps exactly one refresh.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'

const h = vi.hoisted(() => ({
  refresh: vi.fn(),
  datePriorStint: vi.fn(),
  editEpisodeDates: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/app/dashboard/admin/human-resources/experience/backfill/actions', () => ({
  datePriorStint: (...a: unknown[]) => h.datePriorStint(...a),
}))
vi.mock('@/app/dashboard/admin/human-resources/employees/[id]/episode-actions', () => ({
  editEpisodeDates: (...a: unknown[]) => h.editEpisodeDates(...a),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

import { EpisodeEditDialog } from '../EpisodeEditDialog'

function openMarkerDialog() {
  render(
    <EpisodeEditDialog
      episodeId="ep-1" startDate={null} endDate={null} exitReason={null}
      source="legacy_array" otherRanges={[]}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Edit episode dates' }))
  const [start, end] = Array.from(document.querySelectorAll('input[type="date"]')) as HTMLInputElement[]
  fireEvent.change(start, { target: { value: '2019-01-01' } })
  fireEvent.change(end, { target: { value: '2020-01-01' } })
}

const saveBtn = () => screen.getByRole('button', { name: /^(Save|Saving…)$/ }) as HTMLButtonElement

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  vi.mocked(toast.error).mockClear()
  h.refresh.mockReset()
  h.datePriorStint.mockReset()
  h.editEpisodeDates.mockReset()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('EpisodeEditDialog: the save call itself rejects', () => {
  it('prior stint: shows a message, re-enables Save and refreshes once', async () => {
    h.datePriorStint.mockRejectedValue(new Error('network'))
    openMarkerDialog()
    fireEvent.click(saveBtn())

    expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringMatching(/Save failed — check your connection and try again/))
    expect(h.datePriorStint).toHaveBeenCalledWith('ep-1', { start: '2019-01-01', end: '2020-01-01' })
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(saveBtn().disabled).toBe(false))
    expect(saveBtn().textContent).toBe('Save')
  })

  it('server unreachable: no refresh, the unsaved-edits toast is shown, the fixed text stays and Save unlocks', async () => {
    ping.setReachable(false)
    h.datePriorStint.mockRejectedValue(new Error('network'))
    openMarkerDialog()
    fireEvent.click(saveBtn())

    expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringMatching(/Save failed — check your connection and try again/))
    await waitFor(() => expect(saveBtn().disabled).toBe(false))
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(UNSAVED_EDITS_TOAST_TEXT)
    expect(screen.getByRole('alert').textContent).toMatch(/Save failed/)
  })

  it('a returned error after an unreachable rejection repaints once (the refresh was owed)', async () => {
    ping.setReachable(false)
    h.datePriorStint.mockRejectedValueOnce(new Error('network'))
    openMarkerDialog()
    fireEvent.click(saveBtn())
    await screen.findByRole('alert')
    await waitFor(() => expect(saveBtn().disabled).toBe(false))
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    h.datePriorStint.mockResolvedValue({ ok: false, error: 'Overlaps another stint' })
    fireEvent.click(saveBtn())
    expect(await screen.findByText('Overlaps another stint')).toBeTruthy()
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('date correction: a rejected editEpisodeDates also shows a message and refreshes once', async () => {
    h.editEpisodeDates.mockRejectedValue(new Error('network'))
    render(
      <EpisodeEditDialog
        episodeId="ep-2" startDate="2019-01-01" endDate="2020-01-01" exitReason="Resigned"
        source="movement" otherRanges={[]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Edit episode dates' }))
    const [start] = Array.from(document.querySelectorAll('input[type="date"]')) as HTMLInputElement[]
    fireEvent.change(start, { target: { value: '2019-02-01' } })
    fireEvent.click(saveBtn())

    expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringMatching(/Save failed/))
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(saveBtn().disabled).toBe(false))
  })
})

describe('EpisodeEditDialog: existing behaviour is unchanged', () => {
  it('success refreshes exactly once and closes the dialog', async () => {
    h.datePriorStint.mockResolvedValue({ ok: true })
    openMarkerDialog()
    fireEvent.click(saveBtn())

    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('a returned { ok:false } shows the error, keeps the dialog open and does not refresh', async () => {
    h.datePriorStint.mockResolvedValue({ ok: false, error: 'Overlaps another stint' })
    openMarkerDialog()
    fireEvent.click(saveBtn())

    expect(await screen.findByText('Overlaps another stint')).toBeTruthy()
    expect(h.refresh).not.toHaveBeenCalled()
    await waitFor(() => expect(saveBtn().disabled).toBe(false))
  })
})
