// app/dashboard/training/__tests__/PortalHome.test.tsx
//
// PortalHome is rendered on the server AND hydrated on a guard's phone. Its
// "Tenure" figure (tenureFrom) and "Refresher due in Nd" label (daysUntil)
// used to read new Date()/Date.now() during render, so the server HTML and a
// skewed guard phone could disagree — a hydration mismatch (#418). Both now
// take the server-computed `today` / `nowMs` props; this asserts the FIRST
// render is identical no matter what the device clock says.
//
// previewAs is passed so ModuleCard's RetakeButton (which calls next/navigation's
// useRouter — not mountable outside an app-router context) never renders.

import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderToString } from 'react-dom/server'
import { PortalHome } from '../PortalHome'
import type { GuardPortalHome, GuardModuleView, GuardCurriculumBlock } from '@/types/training'

const BASE_MODULE = {
  id: 'mod-1', curriculum_id: 'curr-1', title: 'Fire Safety', description: null,
  position: 1, is_required: true, status: 'published' as const,
  refresher_interval_value: 6, refresher_interval_unit: 'months' as const,
  refresher_scope: 'full' as const, content_language: 'en', notebooklm_url: null,
  version: 1, created_at: '2026-01-01T00:00:00Z', created_by: null, updated_at: '2026-01-01T00:00:00Z',
}

function buildHome(overrides: Partial<GuardPortalHome> = {}): GuardPortalHome {
  const module: GuardModuleView = {
    ...BASE_MODULE,
    lessons: [], hasExam: false, examPassPct: null, examId: null,
    progress: { moduleId: 'mod-1', state: 'complete', stepsDone: 3, stepsTotal: 3 },
    resumeLessonId: null,
    completedAt: '2026-03-01T00:00:00Z',
    cycle: 1,
    dueAt: '2026-09-20T00:00:00Z', // due_soon relative to nowMs below
    recertState: 'due_soon',
    cadenceSource: 'module',
  }
  const block: GuardCurriculumBlock = {
    curriculumId: 'curr-1', name: 'Core Track', description: null,
    overallPct: 100, requiredComplete: true, modules: [module],
  }
  return {
    identity: {
      employeeId: 'emp-1', fullName: 'Juan Dela Cruz', guardCode: 'EW-1234',
      position: 'Guard', status: 'on_duty', detachmentName: 'Ayala North',
      startDate: '2024-03-15', supervisorName: 'Maria Santos',
    },
    employmentHistory: { employments: [], totalDays: null, allDated: false, hasPrior: false },
    curricula: [block],
    overallPct: 100, requiredComplete: true,
    continueLessonId: null, continueExamModuleId: null,
    preview: true, isAdmin: false,
    ...overrides,
  }
}

describe('PortalHome', () => {
  afterEach(() => vi.useRealTimers())

  it('renders the same markup whatever the device clock says', () => {
    const home = buildHome()
    const props = { home, previewAs: 'emp-1', today: '2026-09-10', nowMs: Date.parse('2026-09-10T04:00:00Z') }

    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-09-10T04:00:00Z'))
    const a = renderToString(<PortalHome {...props} />)
    vi.setSystemTime(Date.parse('2027-06-01T00:00:00Z'))
    const b = renderToString(<PortalHome {...props} />)

    expect(b).toBe(a)
    // Tenure: 2024-03-15 → 2026-09-10 today is 30 calendar months (2 yr 6 mo).
    expect(a).toContain('2 yr 6 mo')
    // dueAt 2026-09-20 vs nowMs 2026-09-10T04:00Z → ceil(9.83) = 10 days.
    expect(a).toContain('Refresher due in 10 days')
  })

  it('a later nowMs (still before dueAt) yields fewer days — proves it reads the prop, not a frozen value', () => {
    const home = buildHome()
    const html = renderToString(
      <PortalHome home={home} previewAs="emp-1" today="2026-09-18" nowMs={Date.parse('2026-09-18T04:00:00Z')} />,
    )
    expect(html).toContain('Refresher due in 2 days')
  })

  it('"New" tenure for a guard hired under a month ago', () => {
    const home = buildHome({
      identity: {
        employeeId: 'emp-2', fullName: 'Bagong Guard', guardCode: null,
        position: null, status: 'on_duty', detachmentName: null,
        startDate: '2026-09-01', supervisorName: null,
      },
    })
    const html = renderToString(
      <PortalHome home={home} previewAs="emp-2" today="2026-09-10" nowMs={Date.parse('2026-09-10T04:00:00Z')} />,
    )
    expect(html).toContain('New')
  })
})
