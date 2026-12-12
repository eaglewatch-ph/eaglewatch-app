import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import type { TierRow } from '@/lib/allowance/types'
import TiersEditor from '../TiersEditor'

const { save } = vi.hoisted(() => ({ save: vi.fn() }))
vi.mock('../actions', () => ({ saveTierVersion: save }))

// The date input's default value must come from the server-computed `today`
// prop, never from Date.now()/new Date() read during render — otherwise the
// server HTML and the device clock can disagree and fail hydration (#418).
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}))

describe('TiersEditor', () => {
  afterEach(() => vi.useRealTimers())

  it('seeds the effective-from date input from the `today` prop, not the device clock', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'))
    const { container } = render(
      <TiersEditor current={[]} currentVersion={null} today="2026-05-04" />,
    )
    const input = container.querySelector('input[type="date"]') as HTMLInputElement
    expect(input.value).toBe('2026-05-04')
  })

  // The failure caught: a cleared box was saved as a 0 allowance (Number('') === 0), a repeated guard count or a date before the open
  // version made the save fail halfway, and nothing told the admin before the call.
  describe('refuses bad input before calling the action', () => {
    const tier = (threshold: number, amount: number): TierRow => ({ version: 3, effective_from: '2027-01-01', effective_to: null, threshold, amount, per_guard_addl: 100 })
    const current = [tier(5, 1000), tier(10, 2000)]
    const renderEditor = () => render(<TiersEditor current={current} currentVersion={3} today="2027-02-01" />)
    const save_ = () => fireEvent.click(screen.getByRole('button', { name: 'Save as new version' }))

    it('a blank amount is refused, not saved as 0', () => {
      renderEditor()
      fireEvent.change(screen.getAllByRole('textbox')[1], { target: { value: '' } })
      save_()
      expect(screen.getByText(/Fill in every guard count/)).toBeInTheDocument()
      expect(save).not.toHaveBeenCalled()
    })

    it('a negative amount, a repeated guard count and a date before the current start are refused', () => {
      renderEditor()
      const boxes = screen.getAllByRole('textbox')
      fireEvent.change(boxes[1], { target: { value: '-5' } })
      save_()
      expect(screen.getByText(/cannot be negative/)).toBeInTheDocument()
      fireEvent.change(boxes[1], { target: { value: '1000' } })
      fireEvent.change(boxes[3], { target: { value: '5' } })
      save_()
      expect(screen.getByText(/same guard count/)).toBeInTheDocument()
      fireEvent.change(boxes[3], { target: { value: '10' } })
      fireEvent.change(document.querySelector('input[type="date"]') as HTMLInputElement, { target: { value: '2026-12-31' } })
      save_()
      expect(screen.getByText(/before the date the current tiers start/)).toBeInTheDocument()
      expect(save).not.toHaveBeenCalled()
    })
  })

  // The failure caught: after a refused save the page refreshes and brings the newer version as a prop, while the editor keeps the old
  // draft; the second save sent that old draft with the NEW version, so the database's stale-editor check passed and overwrote the other
  // admin's tiers.
  it('after a refusal and a refresh to a newer version, the next save still sends the version the draft was based on', async () => {
    const tier = (version: number, threshold: number, amount: number): TierRow => ({ version, effective_from: '2027-01-01', effective_to: null, threshold, amount, per_guard_addl: 100 })
    save.mockReset()
    save.mockResolvedValue({ error: 'The tier schedule was changed since this page was opened. Reload the page and try again.' })
    const { rerender } = render(<TiersEditor current={[tier(7, 5, 1000)]} currentVersion={7} today="2027-02-01" />)
    const saveBtn = () => screen.getByRole('button', { name: /Save as new version|Saving/ })
    fireEvent.click(saveBtn())
    await waitFor(() => expect(screen.getByText(/changed since this page was opened/)).toBeInTheDocument())
    await waitFor(() => expect(saveBtn()).toBeEnabled())
    rerender(<TiersEditor current={[tier(8, 5, 9999)]} currentVersion={8} today="2027-02-01" />)
    fireEvent.click(saveBtn())
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save.mock.calls[1][0].expectedVersion).toBe(7)
  })
})
