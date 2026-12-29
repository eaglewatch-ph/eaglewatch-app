import { describe, it, expect, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from '@/__tests__/helpers/sonner-mock'
import TrainingModuleChips from '../TrainingModuleChips'
import type { TrainingDashboardModule } from '@/lib/training/dashboard-loader'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const onboarding = (id: string, title: string, position: number): TrainingDashboardModule => ({
  id, title, position, curriculumId: 'c-onboarding', curriculumName: 'New Guard Onboarding',
})

const MODULES: TrainingDashboardModule[] = [
  onboarding('m1', 'Attendance & Leaves', 1),
  onboarding('m2', 'Code of Discipline', 2),
]
const COUNTS = { m1: 153, m2: 0 }

describe('TrainingModuleChips', () => {
  it('renders nothing when there are no modules', () => {
    const { container } = render(
      <TrainingModuleChips modules={[]} pendingCounts={{}} activeModuleId={null} onToggle={vi.fn()} />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('renders one chip per module with its pending count', () => {
    render(<TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId={null} onToggle={vi.fn()} />)
    expect(screen.getByRole('button', { name: /Attendance & Leaves/ })).toBeInTheDocument()
    expect(screen.getByText('153')).toBeInTheDocument()
    expect(screen.getByText('0')).toBeInTheDocument()
  })

  it('sets the module filter on click and clears it when the active chip is clicked again', async () => {
    const onToggle = vi.fn()
    const user = userEvent.setup()
    const { rerender } = render(
      <TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId={null} onToggle={onToggle} />,
    )
    await user.click(screen.getByRole('button', { name: /Attendance & Leaves/ }))
    expect(onToggle).toHaveBeenCalledWith('m1')

    onToggle.mockClear()
    rerender(<TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId="m1" onToggle={onToggle} />)
    await user.click(screen.getByRole('button', { name: /Attendance & Leaves/ }))
    expect(onToggle).toHaveBeenCalledWith(null)
  })

  it('marks the active chip with aria-pressed', () => {
    render(<TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId="m1" onToggle={vi.fn()} />)
    expect(screen.getByRole('button', { name: /Attendance & Leaves/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Code of Discipline/ })).toHaveAttribute('aria-pressed', 'false')
  })

  it('disables a 0-pending chip so a click cannot strand the user on an empty table', () => {
    render(<TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId={null} onToggle={vi.fn()} />)
    expect(screen.getByRole('button', { name: /Code of Discipline/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Attendance & Leaves/ })).toBeEnabled()
  })

  it('keeps the ACTIVE chip clickable even at 0 pending, so the filter can be cleared', () => {
    // A chip can reach 0 while it is the active filter (the last guard finishes
    // mid-session). Disabling it then would trap the user on an empty table.
    render(<TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId="m2" onToggle={vi.fn()} />)
    expect(screen.getByRole('button', { name: /Code of Discipline/ })).toBeEnabled()
  })

  it('offers a "Clear module filter" escape only while a filter is active', async () => {
    const onToggle = vi.fn()
    const { rerender } = render(
      <TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId={null} onToggle={onToggle} />,
    )
    expect(screen.queryByRole('button', { name: 'Clear module filter' })).toBeNull()

    rerender(<TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId="m1" onToggle={onToggle} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Clear module filter' }))
    expect(onToggle).toHaveBeenCalledWith(null)
  })

  describe('Nudge all', () => {
    const picked = (moduleId: string, run: () => Promise<{ ok: true; data: { guards: number; detachments: number; skipped: number } }>) => (
      <TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId={moduleId} onToggle={vi.fn()}
        bulkNudge={{ guardCount: 7, run, scopeKey: moduleId }} />
    )
    const nudged = { ok: true as const, data: { guards: 7, detachments: 2, skipped: 0 } }

    // The failure caught: after one nudge, another module keeps the old "Nudged …" line and offers no button.
    it('offers Nudge all again when another module is picked', async () => {
      const user = userEvent.setup()
      const run = vi.fn().mockResolvedValue(nudged)
      const view = render(picked('m1', run))
      await user.click(screen.getByRole('button', { name: /Nudge all 7/ }))
      await user.click(screen.getByRole('button', { name: 'Confirm' }))
      expect(await screen.findByText('Nudged 2 detachments for 7 guards')).toBeInTheDocument()

      view.rerender(picked('m2', run))
      expect(screen.getByRole('button', { name: /Nudge all 7/ })).toBeInTheDocument()
      expect(screen.queryByText(/Nudged 2/)).not.toBeInTheDocument()
    })

    // The failure caught: changing the module while a nudge is being sent throws its result away.
    it('still reports a nudge that was being sent when another module was picked', async () => {
      const user = userEvent.setup()
      let land!: (r: typeof nudged) => void
      const run = vi.fn(() => new Promise<typeof nudged>((r) => { land = r }))
      const view = render(picked('m1', run))
      await user.click(screen.getByRole('button', { name: /Nudge all 7/ }))
      await user.click(screen.getByRole('button', { name: 'Confirm' }))
      view.rerender(picked('m2', run))
      await act(async () => { land(nudged) })

      expect(screen.getByText('Nudged 2 detachments for 7 guards')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Nudge all 7/ })).toBeEnabled()
    })

    /** Sends from m1, clears the filter (the button goes) while the send is in flight, then settles it. */
    const settleAfterFilterCleared = async (result: Record<string, unknown>) => {
      const user = userEvent.setup()
      let land!: (r: any) => void
      const run = vi.fn(() => new Promise<any>((r) => { land = r }))
      const view = render(picked('m1', run))
      await user.click(screen.getByRole('button', { name: /Nudge all 7/ }))
      await user.click(screen.getByRole('button', { name: 'Confirm' }))
      view.rerender(<TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId={null} onToggle={vi.fn()} />)
      await act(async () => { land(result) })
    }

    // The failure caught: clearing the filter mid-send removes the button, so the skipped guards are never reported.
    it('toasts the result when the filter was cleared while the nudge was being sent', async () => {
      await settleAfterFilterCleared({ ok: true, data: { guards: 7, detachments: 2, skipped: 3 } })
      expect(toast.success).toHaveBeenCalledWith('Nudged 2 detachments for 7 guards · 3 skipped')
    })

    // The failure caught: a nudge that failed after the filter was cleared reads as sent.
    it('toasts the failure when the filter was cleared while the nudge was being sent', async () => {
      await settleAfterFilterCleared({ ok: false, error: 'Too many nudges — try again later' })
      expect(toast.error).toHaveBeenCalledWith('Too many nudges — try again later')
    })

    const nudgeProps = (run: () => Promise<any>) => ({
      modules: MODULES, pendingCounts: COUNTS, activeModuleId: 'm1', onToggle: vi.fn(),
      bulkNudge: { guardCount: 153, run },
    })

    it('is hidden until a module filter is active', () => {
      render(<TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId={null} onToggle={vi.fn()}
        bulkNudge={{ guardCount: 153, run: vi.fn() }} />)
      expect(screen.queryByRole('button', { name: /Nudge all/ })).toBeNull()
    })

    it('is absent on a surface that did not wire it (the supervisors\' portal)', () => {
      render(<TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId="m1" onToggle={vi.fn()} />)
      expect(screen.queryByRole('button', { name: /Nudge all/ })).toBeNull()
    })

    it('requires a second click to confirm before firing — no accidental fan-out', async () => {
      const run = vi.fn().mockResolvedValue({ ok: true, data: { guards: 153, detachments: 42, skipped: 0 } })
      const user = userEvent.setup()
      render(<TrainingModuleChips {...nudgeProps(run)} />)

      await user.click(screen.getByRole('button', { name: /Nudge all 153/ }))
      expect(run).not.toHaveBeenCalled()
      expect(screen.getByText(/Nudge supervisors for 153 guards\?/)).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Confirm' }))
      expect(run).toHaveBeenCalledTimes(1)
      expect(await screen.findByText('Nudged 42 detachments for 153 guards')).toBeInTheDocument()
    })

    it('cancels without firing', async () => {
      const run = vi.fn()
      const user = userEvent.setup()
      render(<TrainingModuleChips {...nudgeProps(run)} />)
      await user.click(screen.getByRole('button', { name: /Nudge all 153/ }))
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(run).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: /Nudge all 153/ })).toBeInTheDocument()
    })

    it('reports skipped guards rather than claiming everyone was nudged', async () => {
      const run = vi.fn().mockResolvedValue({ ok: true, data: { guards: 150, detachments: 40, skipped: 3 } })
      const user = userEvent.setup()
      render(<TrainingModuleChips {...nudgeProps(run)} />)
      await user.click(screen.getByRole('button', { name: /Nudge all 153/ }))
      await user.click(screen.getByRole('button', { name: 'Confirm' }))
      expect(await screen.findByText('Nudged 40 detachments for 150 guards · 3 skipped')).toBeInTheDocument()
    })

    it('surfaces the error and offers a retry', async () => {
      const run = vi.fn().mockResolvedValue({ ok: false, error: 'Too many nudges — try again later' })
      const user = userEvent.setup()
      render(<TrainingModuleChips {...nudgeProps(run)} />)
      await user.click(screen.getByRole('button', { name: /Nudge all 153/ }))
      await user.click(screen.getByRole('button', { name: 'Confirm' }))
      expect(await screen.findByText(/Too many nudges/)).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Retry' }))
      expect(screen.getByRole('button', { name: /Nudge all 153/ })).toBeInTheDocument()
    })

    it('says "1 guard" for a single pending guard', async () => {
      const run = vi.fn().mockResolvedValue({ ok: true, data: { guards: 1, detachments: 1, skipped: 0 } })
      const user = userEvent.setup()
      render(<TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId="m1" onToggle={vi.fn()}
        bulkNudge={{ guardCount: 1, run }} />)
      await user.click(screen.getByRole('button', { name: /Nudge all 1/ }))
      expect(screen.getByText(/Nudge supervisors for 1 guard\?/)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Confirm' }))
      expect(await screen.findByText('Nudged 1 detachment for 1 guard')).toBeInTheDocument()
    })
  })

  it('labels chips by curriculum only when more than one curriculum is on screen', () => {
    const { rerender } = render(
      <TrainingModuleChips modules={MODULES} pendingCounts={COUNTS} activeModuleId={null} onToggle={vi.fn()} />,
    )
    expect(screen.queryByText('New Guard Onboarding')).toBeNull()

    rerender(
      <TrainingModuleChips
        modules={[...MODULES, { id: 'm9', title: 'Critical Reminders', position: 1, curriculumId: 'c-fl', curriculumName: 'Foot Locker Track' }]}
        pendingCounts={{ ...COUNTS, m9: 45 }}
        activeModuleId={null}
        onToggle={vi.fn()}
      />,
    )
    expect(screen.getByText('New Guard Onboarding')).toBeInTheDocument()
    expect(screen.getByText('Foot Locker Track')).toBeInTheDocument()
  })

  it('groups interleaved curricula into one row each, not one per adjacent run', () => {
    // The loader sorts modules by `position` ACROSS curricula, so a multi-track
    // dashboard interleaves them: every track has a position 1, 2, 3… Grouping
    // only adjacent runs gave several groups sharing one curriculumId, which
    // duplicated the React key (and so the curriculum label) and let React omit
    // or duplicate chip rows. Each curriculum must appear exactly once.
    const interleaved: TrainingDashboardModule[] = [
      onboarding('m1', 'Attendance & Leaves', 1),
      { id: 's1', title: 'Supervisor Part 1', position: 1, curriculumId: 'c-sup', curriculumName: 'EWI Supervisor Training' },
      onboarding('m2', 'Code of Discipline', 2),
      { id: 's2', title: 'Supervisor Part 2', position: 2, curriculumId: 'c-sup', curriculumName: 'EWI Supervisor Training' },
    ]
    render(
      <TrainingModuleChips
        modules={interleaved}
        pendingCounts={{ m1: 5, m2: 3, s1: 2, s2: 1 }}
        activeModuleId={null}
        onToggle={vi.fn()}
      />,
    )
    // getAllByText would find two of each if the runs were grouped separately.
    expect(screen.getAllByText('New Guard Onboarding')).toHaveLength(1)
    expect(screen.getAllByText('EWI Supervisor Training')).toHaveLength(1)
    // Every module still gets its chip — grouping must not drop any.
    for (const title of ['Attendance & Leaves', 'Code of Discipline', 'Supervisor Part 1', 'Supervisor Part 2']) {
      expect(screen.getByRole('button', { name: new RegExp(title) })).toBeInTheDocument()
    }
  })
})
