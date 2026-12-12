import { describe, it, expect } from 'vitest'
import { buildSupervisorBacklogDigests, type BacklogRow } from '@/lib/doc201/backlog-digest'
import type { Doc201GridKey } from '@/lib/doc201/expiry'
import { DOCS } from '../guides/world/home.mjs'
import { EXAMPLES } from '../guides/world/licences.mjs'
import { rows } from '../guides/world/notifications.mjs'
import { DETACHMENTS, addDays, displayName } from '../guides/guide-world.mjs'

// The inbox's seeded 201 backlog digest must read exactly as the real builder words it for the guide world's expired
// documents, or the figure contradicts the app (#2245). The rows below are what the weekly cron's query would hand the
// builder: every expired document record plus the guard's expired security licence (the LESC key).

const today = '2026-11-17'
const hq = DETACHMENTS.harborview

type Guard = { employeeId: string; last: string; first: string; middle: string }
const nameOf = (g: Guard) => displayName(g.last, g.first, g.middle)

describe('guide world: seeded 201 backlog digest', () => {
  it('matches buildSupervisorBacklogDigests for the world\'s expired documents', () => {
    const expiredDocs: BacklogRow[] = (DOCS as { guard: Guard & { detachment: string }; key: string; inDays: number }[])
      .filter((d) => d.inDays < 0 && d.guard.detachment === 'harborview')
      .map((d) => ({
        employeeId: d.guard.employeeId,
        guardName: nameOf(d.guard),
        detachmentId: hq.id,
        docKey: d.key as Doc201GridKey,
        expiryDate: addDays(today, d.inDays),
      }))
    const lic = EXAMPLES.expired
    const licenceRow: BacklogRow = {
      employeeId: lic.guard.employeeId, guardName: nameOf(lic.guard), detachmentId: hq.id,
      docKey: 'lesc', expiryDate: addDays(today, lic.days),
    }

    const built = buildSupervisorBacklogDigests([...expiredDocs, licenceRow], today).get(hq.id)
    const seeded = rows(today).find((r: { kind: string }) => r.kind === 'doc201.expired_backlog_digest')

    expect(built).toBeDefined()
    expect(seeded).toBeDefined()
    expect(seeded.title).toBe(built!.title)
    expect(seeded.body).toBe(built!.body)
    expect(seeded.title).toContain('(5 documents, oldest 42 days overdue)')
    expect(seeded.body.split('\n').at(-1)).toBe('Licences: 1 expired — see the Licences list')
  })
})
