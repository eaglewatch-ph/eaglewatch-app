import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import TrainingModuleChecklist from '../TrainingModuleChecklist'
import type { TrainingDashboardRow } from '@/lib/training/dashboard-loader'
import type { ModuleProgressEntry } from '@/lib/training/module-progress'

function row(moduleProgress: ModuleProgressEntry[]): TrainingDashboardRow {
  return {
    employeeId: 'e1', guardCode: 'EW-1', fullName: 'Juan Dela Cruz', status: 'on_duty',
    detachmentId: null, detachmentName: null, dateHired: null,
    assignedAt: '2026-01-01T00:00:00Z', completedAt: null, enrollmentStatus: 'in_progress',
    requiredModulesTotal: moduleProgress.length,
    requiredModulesComplete: moduleProgress.filter((m) => m.complete).length,
    overallPct: 50, requiredComplete: false, lastActivityAt: null, daysStuck: 3, state: 'on_track',
    curriculumId: 'c1', curriculumName: 'New Guard Onboarding', moduleProgress,
  }
}

describe('TrainingModuleChecklist', () => {
  it('lists each module with its completion state and date', () => {
    render(<TrainingModuleChecklist row={row([
      { moduleId: 'm1', title: 'Attendance & Leaves', complete: true, completedAt: '2026-07-15T02:00:00Z' },
      { moduleId: 'm2', title: 'Code of Discipline', complete: false, completedAt: null },
    ])} />)
    expect(screen.getByText('Attendance & Leaves')).toBeInTheDocument()
    expect(screen.getByText('Code of Discipline')).toBeInTheDocument()
    expect(screen.getByText('Pending')).toBeInTheDocument()
    expect(screen.getByText('1/2 complete')).toBeInTheDocument()
  })

  it('renders the completion date in PHT, not the runtime zone', () => {
    // 2026-07-15T18:00Z is already 2026-07-16 in Manila (UTC+8). Formatting in
    // UTC would print "Jul 15" on the server and "Jul 16" in the browser →
    // hydration #418 plus an off-by-a-day date. See CLAUDE.md invariant #5.
    render(<TrainingModuleChecklist row={row([
      { moduleId: 'm1', title: 'Late Night Module', complete: true, completedAt: '2026-07-15T18:00:00Z' },
    ])} />)
    expect(screen.getByText('Jul 16, 2026')).toBeInTheDocument()
  })

  it('falls back to "Completed" when a complete module carries no timestamp', () => {
    // Happens for a zero-step module: nothing contributed a date, but it still
    // counts as done (mirrors the view). Showing a blank cell would read as a bug.
    render(<TrainingModuleChecklist row={row([
      { moduleId: 'm1', title: 'Stepless Module', complete: true, completedAt: null },
    ])} />)
    expect(screen.getByText('Completed')).toBeInTheDocument()
  })

  it('explains an empty checklist instead of rendering a bare box', () => {
    render(<TrainingModuleChecklist row={row([])} />)
    expect(screen.getByText(/No required modules are published for New Guard Onboarding yet/)).toBeInTheDocument()
  })

  it('exposes the ✓/✗ state to screen readers, not just as an icon', () => {
    render(<TrainingModuleChecklist row={row([
      { moduleId: 'm1', title: 'Done Module', complete: true, completedAt: '2026-07-15T02:00:00Z' },
      { moduleId: 'm2', title: 'Todo Module', complete: false, completedAt: null },
    ])} />)
    expect(screen.getByText('completed')).toBeInTheDocument()
    expect(screen.getByText('not yet completed')).toBeInTheDocument()
  })
})
