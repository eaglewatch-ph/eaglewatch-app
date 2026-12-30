import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import type { TierRow } from '@/lib/allowance/types'
import TiersEditor from '../TiersEditor'
import { tierTimeline } from '@/lib/allowance/tier-draft'
import { dialog, dialogBtn, deferred } from '@/__tests__/helpers/confirm-dialog'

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
      <TiersEditor current={[]} currentVersion={null} today="2026-05-04" timeline={tierTimeline([], '2026-05-04')} />,
    )
    const input = container.querySelector('input[type="date"]') as HTMLInputElement
    expect(input.value).toBe('2026-05-04')
  })

  // The failure caught: a cleared box was saved as a 0 allowance (Number('') === 0), a repeated guard count or a date before the open
  // version made the save fail halfway, and nothing told the admin before the call.
  describe('refuses bad input before calling the action', () => {
    const tier = (threshold: number, amount: number): TierRow => ({ version: 3, effective_from: '2027-01-01', effective_to: null, threshold, amount, per_guard_addl: 100 })
    const current = [tier(5, 1000), tier(10, 2000)]
    const renderEditor = () => render(<TiersEditor current={current} currentVersion={3} today="2027-02-01" timeline={tierTimeline(current, '2027-02-01')} />)
    const save_ = () => fireEvent.click(screen.getByRole('button', { name: 'Save as new version' }))

    const box = (name: string) => screen.getByRole('textbox', { name })
    const nothingSent = () => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(save).not.toHaveBeenCalled()
    }

    it('a blank amount is refused, not saved as 0', () => {
      renderEditor()
      fireEvent.change(box('Amount for tier 1'), { target: { value: '' } })
      save_()
      expect(box('Amount for tier 1')).toHaveAttribute('aria-invalid', 'true')
      expect(box('Amount for tier 1')).toHaveAccessibleDescription('Amount: enter a number.')
      expect(box('Amount for tier 1')).toHaveFocus()
      expect(box('Amount for tier 2')).not.toHaveAttribute('aria-invalid')
      nothingSent()
    })

    // The failure caught: the confirm list showed ₱1,200.00 while 1200.004 was saved into a version that cannot be edited.
    it('an amount with more than two decimal places is refused', () => {
      renderEditor()
      fireEvent.change(box('Amount for tier 1'), { target: { value: '1200.004' } })
      save_()
      expect(box('Amount for tier 1')).toHaveAccessibleDescription('Amount: use at most two decimal places.')
      nothingSent()
    })

    it('a negative amount, a repeated guard count and a date before the current start are refused', () => {
      renderEditor()
      fireEvent.change(box('Amount for tier 1'), { target: { value: '-5' } })
      save_()
      expect(screen.getByText(/cannot be negative/)).toBeInTheDocument()
      expect(box('Amount for tier 1')).toHaveAttribute('aria-invalid', 'true')
      fireEvent.change(box('Amount for tier 1'), { target: { value: '1000' } })
      fireEvent.change(box('Guards for tier 2'), { target: { value: '5' } })
      save_()
      expect(screen.getAllByText(/same guard count/)).toHaveLength(2)
      expect(box('Guards for tier 1')).toHaveAttribute('aria-invalid', 'true')
      expect(box('Guards for tier 2')).toHaveAttribute('aria-invalid', 'true')
      fireEvent.change(box('Guards for tier 2'), { target: { value: '10' } })
      const date = document.querySelector('input[type="date"]') as HTMLInputElement
      fireEvent.change(date, { target: { value: '2026-12-31' } })
      save_()
      expect(screen.getByText(/before the date the current tiers start/)).toBeInTheDocument()
      expect(date).toHaveAttribute('aria-invalid', 'true')
      nothingSent()
    })
  })

  // The failure caught: a replaced or never-used version was taken as the one in use, so the editor refused (or allowed) start dates
  // the database answers differently.
  it('takes the version covering today as in use, not a finished, never-used or later one', () => {
    const row = (version: number, effective_from: string, effective_to: string | null) => ({ version, effective_from, effective_to })
    expect(tierTimeline([
      row(5, '2027-02-01', null), row(5, '2027-02-01', null),
      row(4, '2027-01-20', '2027-01-20'),
      row(3, '2027-03-01', '2027-03-01'),
      row(2, '2027-01-10', '2027-02-01'),
      row(1, '2026-01-01', '2027-01-10'),
    ], '2027-01-25')).toEqual({ inForce: { version: 2, start: '2027-01-10' }, upcoming: [{ version: 5, start: '2027-02-01' }] })
  })

  // The failure caught: a version set to start later was given a too-late date, and the editor refused every earlier one, so the date
  // could never be corrected.
  describe('with a version set to start later', () => {
    const current: TierRow[] = [{ version: 8, effective_from: '2027-03-01', effective_to: null, threshold: 5, amount: 1000, per_guard_addl: 100 }]
    const renderEditor = () => render(
      <TiersEditor current={current} currentVersion={8} today="2027-02-01"
        timeline={{ inForce: { version: 7, start: '2027-01-01' }, upcoming: [{ version: 8, start: '2027-03-01' }] }} />,
    )
    const saveBtn = () => screen.getByRole('button', { name: /Save as new version|Saving/ })
    const dateBox = () => document.querySelector('input[type="date"]') as HTMLInputElement
    const startOn = (ymd: string) => fireEvent.change(dateBox(), { target: { value: ymd } })

    it('accepts a date before it, names it as replaced, and after the save names the version just saved instead', async () => {
      save.mockReset()
      save.mockResolvedValue({ ok: true, data: { version: 9 } })
      renderEditor()
      startOn('2027-02-15')
      fireEvent.click(saveBtn())
      expect(await dialog()).toHaveTextContent('Version 8 was set to start on March 1, 2027, so it will no longer be used on any date.')
      expect(await dialog()).not.toHaveTextContent('starts on the same day')
      fireEvent.click(await dialogBtn('Save new version'))
      await waitFor(() => expect(screen.getByText('Saved as version 9.')).toBeInTheDocument())
      await waitFor(() => expect(saveBtn()).not.toHaveAttribute('aria-disabled'))
      fireEvent.click(saveBtn())
      expect(await dialog()).toHaveTextContent('Version 9 was set to start on February 15, 2027, so it will no longer be used on any date.')
      expect(await dialog()).not.toHaveTextContent('Version 8 was set to start')
    })

    // The failure caught: the version in use is not the open one, and replacing it from its own first day was not said.
    it('on the first day of the version in use, names both it and the later one, one sentence each', async () => {
      renderEditor()
      startOn('2027-01-01')
      fireEvent.click(saveBtn())
      expect(await dialog()).toHaveTextContent('Version 7 starts on the same day, so it will no longer be used on any date.')
      expect(await dialog()).toHaveTextContent('Version 8 was set to start on March 1, 2027')
      expect(await dialog()).not.toHaveTextContent('Version 8 starts on the same day')
    })

    it('refuses a date before the version in use starts', () => {
      save.mockReset()
      renderEditor()
      startOn('2026-12-31')
      fireEvent.click(saveBtn())
      expect(screen.getByText(/before the date the current tiers start/)).toBeInTheDocument()
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(save).not.toHaveBeenCalled()
    })
  })

  // The failure caught: with no version in use (the last one finished, the next starting later) the editor had no floor, so a date
  // inside the finished version was offered for saving, also after this form's own save of a later version.
  it('with no version in use, refuses a date before the finished one ended, also after saving a later version', async () => {
    save.mockReset()
    save.mockResolvedValue({ ok: true, data: { version: 9 } })
    const finished = { version: 7, effective_from: '2026-01-01', effective_to: '2027-01-31', threshold: 5, amount: 1000, per_guard_addl: 100 }
    const later: TierRow = { version: 8, effective_from: '2027-03-01', effective_to: null, threshold: 5, amount: 1000, per_guard_addl: 100 }
    render(<TiersEditor current={[later]} currentVersion={8} today="2027-02-01" timeline={tierTimeline([finished, later], '2027-02-01')} />)
    const saveBtn = () => screen.getByRole('button', { name: /Save as new version|Saving/ })
    const startOn = (ymd: string) => fireEvent.change(document.querySelector('input[type="date"]') as HTMLInputElement, { target: { value: ymd } })
    const refused = () => {
      startOn('2027-01-22')
      fireEvent.click(saveBtn())
      expect(screen.getByText('The start date cannot be before the date the previous tiers ended.')).toBeInTheDocument()
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    }

    refused()
    startOn('2027-02-15')
    fireEvent.click(saveBtn())
    fireEvent.click(await dialogBtn('Save new version'))
    await waitFor(() => expect(screen.getByText('Saved as version 9.')).toBeInTheDocument())
    await waitFor(() => expect(saveBtn()).not.toHaveAttribute('aria-disabled'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    refused()
    expect(save).toHaveBeenCalledTimes(1)
    // The end date itself is allowed.
    startOn('2027-01-31')
    fireEvent.click(saveBtn())
    expect(await dialog()).toHaveTextContent('Version 9 was set to start on February 15, 2027')
  })

  // The failure caught: a saved version cannot be edited or removed, and one press saved it; a slip in an amount was then permanent.
  it('saves only from the dialog, which lists what changes; Cancel saves nothing and a second press while saving sends nothing', async () => {
    save.mockReset()
    // Settled at the end: React entangles async transitions, so one left open holds every later save pending.
    const answer = deferred<{ ok: true; data: { version: number } }>()
    save.mockReturnValue(answer.promise)
    const row = { version: 3, effective_from: '2027-01-01', effective_to: null, threshold: 5, amount: 1000, per_guard_addl: 100 }
    render(<TiersEditor current={[row]} currentVersion={3} today="2027-02-01" timeline={tierTimeline([row], '2027-02-01')} />)
    const saveBtn = () => screen.getByRole('button', { name: /Save as new version|Saving/ })
    fireEvent.change(screen.getByRole('textbox', { name: 'Amount for tier 1' }), { target: { value: '1200.50' } })

    // An added tier is listed with everything it will hold.
    fireEvent.click(screen.getByRole('button', { name: 'Add tier' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Guards for tier 2' }), { target: { value: '20' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Amount for tier 2' }), { target: { value: '2000' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Extra per guard for tier 2' }), { target: { value: '150' } })

    fireEvent.click(saveBtn())
    expect(await dialog()).toHaveTextContent('5 guards: ₱1,000 → ₱1,200.50')
    expect(await dialog()).toHaveTextContent('New: 20 guards, ₱2,000, extra per guard ₱150')
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(save).not.toHaveBeenCalled()

    fireEvent.click(saveBtn())
    fireEvent.click(await dialogBtn('Save new version'))
    await waitFor(() => expect(saveBtn()).toHaveAttribute('aria-disabled', 'true'))
    fireEvent.click(saveBtn())
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith({
      effectiveFrom: '2027-02-01', expectedVersion: 3, rows: [{ threshold: 5, amount: 1200.5, per_guard_addl: 100 }, { threshold: 20, amount: 2000, per_guard_addl: 150 }],
    })
    answer.resolve({ ok: true, data: { version: 4 } })
    await waitFor(() => expect(saveBtn()).not.toHaveAttribute('aria-disabled'))
  })

  // The failure caught: after a refused save the page refreshes and brings the newer version as a prop, while the editor keeps the old
  // draft; the second save sent that old draft with the NEW version, so the database's stale-editor check passed and overwrote the other
  // admin's tiers.
  it('after a refusal and a refresh to a newer version, the next save still sends the version the draft was based on', async () => {
    const tier = (version: number, threshold: number, amount: number): TierRow => ({ version, effective_from: '2027-01-01', effective_to: null, threshold, amount, per_guard_addl: 100 })
    save.mockReset()
    save.mockResolvedValue({ error: 'The tier schedule was changed since this page was opened. Reload the page and try again.' })
    const { rerender } = render(<TiersEditor current={[tier(7, 5, 1000)]} currentVersion={7} today="2027-02-01" timeline={tierTimeline([tier(7, 5, 1000)], '2027-02-01')} />)
    const saveBtn = () => screen.getByRole('button', { name: /Save as new version|Saving/ })
    fireEvent.click(saveBtn())
    fireEvent.click(await dialogBtn('Save new version'))
    await waitFor(() => expect(screen.getByText(/changed since this page was opened/)).toBeInTheDocument())
    await waitFor(() => expect(saveBtn()).not.toHaveAttribute('aria-disabled'))
    rerender(<TiersEditor current={[tier(8, 5, 9999)]} currentVersion={8} today="2027-02-01" timeline={tierTimeline([tier(8, 5, 9999)], '2027-02-01')} />)
    fireEvent.click(saveBtn())
    fireEvent.click(await dialogBtn('Save new version'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save.mock.calls[1][0].expectedVersion).toBe(7)
  })

  // The failure caught (#498): the save went in but its re-read did not come back, and the heading still said the old version was "In use".
  it('after this form saves version 4, a read that does not come back shows Version 4, not Version 3', async () => {
    save.mockReset()
    save.mockResolvedValue({ ok: true, data: { version: 4 } })
    const row = { version: 3, effective_from: '2027-01-01', effective_to: null, threshold: 5, amount: 1000, per_guard_addl: 100 }
    const { rerender } = render(<TiersEditor current={[row]} currentVersion={3} today="2027-02-01" timeline={tierTimeline([row], '2027-02-01')} />)
    fireEvent.click(screen.getByRole('button', { name: 'Save as new version' }))
    fireEvent.click(await dialogBtn('Save new version'))
    await waitFor(() => expect(screen.getByText('Saved as version 4.')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save as new version' })).not.toHaveAttribute('aria-disabled'))
    rerender(<TiersEditor current={null} currentVersion={null} today="2027-02-01" timeline={tierTimeline([], '2027-02-01')} />)
    expect(screen.getByRole('heading', { name: /Version 4/ })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /Version 3/ })).not.toBeInTheDocument()
  })

  // The failure caught: a re-read that did not come back after a refused save took the editor away, with the typed tiers and the message.
  it('a tiers read that does not come back keeps the typed draft and the message of the refused save', async () => {
    save.mockReset()
    save.mockResolvedValue({ error: 'Could not save the new tier version. Please try again.' })
    const row = { version: 3, effective_from: '2027-01-01', effective_to: null, threshold: 5, amount: 1000, per_guard_addl: 100 }
    const { rerender } = render(<TiersEditor current={[row]} currentVersion={3} today="2027-02-01" timeline={tierTimeline([row], '2027-02-01')} />)
    const amount = () => screen.getByRole('textbox', { name: 'Amount for tier 1' })
    fireEvent.change(amount(), { target: { value: '1300' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save as new version' }))
    fireEvent.click(await dialogBtn('Save new version'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save as new version' })).not.toHaveAttribute('aria-disabled'))
    rerender(<TiersEditor current={null} currentVersion={null} today="2027-02-01" timeline={tierTimeline([], '2027-02-01')} />)
    expect(amount()).toHaveValue('1300')
    expect(screen.getByText('Could not save the new tier version. Please try again.')).toBeInTheDocument()
    expect(screen.getByText(/load the allowance tiers/)).toBeInTheDocument()
  })
})
