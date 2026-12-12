// lib/dashboard/anomalies/rules/__tests__/terminal-guard-activity.test.ts
// The standing check for the adjacent-code shape — an operational movement
// filed against a guard who had already left. The load-bearing distinction is
// terminal→terminal: re-recording or correcting an exit is legitimate admin
// work (7 such rows exist on prod), and flagging it would park the card at a
// permanent, unclearable count.
import { describe, it, expect } from 'vitest'
import { terminalGuardActivityRule } from '../terminal-guard-activity'

const movement = (over: Record<string, unknown> = {}) => ({
  id: 'mv-1',
  guard_id: 'emp-1',
  movement_type: 'on_sick_leave',
  prior_status: 'resigned',
  effective_date: '2026-07-26',
  employees: { full_name: 'Tavolo, Quenti V.', guard_code: '14600' },
  detachments: { name: 'East Gallery Place' },
  ...over,
})

const request = (over: Record<string, unknown> = {}) => ({
  id: 'rq-1',
  request_type: 'vacation_leave',
  subject_guard_id: 'emp-2',
  start_date: '2026-08-20',
  employees: { full_name: 'Morvel, Brisa P.', guard_code: '14601', status: 'dismissed' },
  detachments: { name: 'East Gallery Place' },
  ...over,
})

/** Minimal PostgREST-shaped double: every filter returns `this`, and the
 *  builder itself is awaitable. Keyed by table so the two queries can differ. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fakeSupabase = (byTable: Record<string, { data?: unknown[]; error?: unknown }>): any => ({
  from(table: string) {
    const res = byTable[table] ?? { data: [] }
    const builder: Record<string, unknown> = {
      then: (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ data: res.data ?? null, error: res.error ?? null }).then(resolve),
    }
    for (const m of ['select', 'in', 'eq', 'is', 'neq']) builder[m] = () => builder
    return builder
  },
})

const compute = (byTable: Record<string, { data?: unknown[]; error?: unknown }>) =>
  terminalGuardActivityRule.compute({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    supabase: fakeSupabase(byTable) as any,
    today: '2026-08-12',
  })

describe('terminalGuardActivityRule', () => {
  it('flags the adjacent-code shape — a leave filed against a resigned record', async () => {
    const res = await compute({ guard_movement_reports: { data: [movement()] } })
    expect(res.count).toBe(1)
    expect(res.severity).toBe('danger')
    expect(res.items[0].name).toBe('Tavolo, Quenti V.')
    expect(res.items[0].severity).toBe('danger')
    expect(res.items[0].subText).toContain('Sick Leave')
    expect(res.items[0].subText).toContain('Resigned')
  })

  it('does NOT flag terminal → terminal exit corrections', async () => {
    // Re-recording a dismissal, or marking a resigned guard deceased. Real work.
    const res = await compute({
      guard_movement_reports: {
        data: [
          movement({ id: 'a', movement_type: 'dismissed', prior_status: 'dismissed' }),
          movement({ id: 'b', movement_type: 'resigned', prior_status: 'resigned' }),
          movement({ id: 'c', movement_type: 'deceased', prior_status: 'resigned' }),
        ],
      },
    })
    expect(res.count).toBe(0)
    expect(res.severity).toBe('ok')
  })

  it('does NOT flag re-enrolment types against a terminal record', async () => {
    // dismissed → for_interview is a real pattern (seen on a real record).
    const res = await compute({
      guard_movement_reports: {
        data: [
          movement({ id: 'a', movement_type: 'for_interview', prior_status: 'dismissed' }),
          movement({ id: 'b', movement_type: 'new_guard', prior_status: 'backout' }),
        ],
      },
    })
    expect(res.count).toBe(0)
  })

  it('flags an assignment order — re-enrol first, the AO goes on the new record', async () => {
    const res = await compute({
      guard_movement_reports: { data: [movement({ movement_type: 'assignment_order' })] },
    })
    expect(res.count).toBe(1)
  })

  it('flags an approved request whose guard has since gone terminal', async () => {
    const res = await compute({ guard_requests: { data: [request()] } })
    expect(res.count).toBe(1)
    expect(res.items[0].subText).toContain('Vacation Leave request')
    expect(res.items[0].subText).toContain('Dismissed')
    // A request has a real detail page to cancel it from.
    expect(res.items[0].href).toBe('/dashboard/admin/deployment/guard-request/rq-1')
  })

  it('links a movement into the queue filtered to that guard, profile if codeless', async () => {
    const withCode = await compute({ guard_movement_reports: { data: [movement()] } })
    expect(withCode.items[0].href).toBe('/dashboard/admin/deployment/guard-movement?q=14600')

    const noCode = await compute({
      guard_movement_reports: {
        data: [movement({ employees: { full_name: 'No Code', guard_code: null } })],
      },
    })
    expect(noCode.items[0].href).toBe('/dashboard/admin/human-resources/employees/emp-1')
  })

  it('keeps movement and request ids from colliding', async () => {
    const res = await compute({
      guard_movement_reports: { data: [movement({ id: 'same' })] },
      guard_requests: { data: [request({ id: 'same' })] },
    })
    expect(res.count).toBe(2)
    expect(new Set(res.items.map((i) => i.id)).size).toBe(2)
  })

  it('degrades to unavailable when a query errors, never crashing the card', async () => {
    const res = await compute({ guard_movement_reports: { error: { message: 'boom' } } })
    expect(res.unavailable).toBe(true)
    expect(res.count).toBe(0)
    expect(res.severity).toBe('ok')
  })

  it('is quiet — no subtitle, ok severity — when nothing is wrong', async () => {
    const res = await compute({})
    expect(res.count).toBe(0)
    expect(res.severity).toBe('ok')
    expect(res.subtitle).toBeUndefined()
  })
})
