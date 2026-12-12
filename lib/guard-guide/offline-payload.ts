// lib/guard-guide/offline-payload.ts
//
// The viewer's OWN offline copy of the Guard Guide (#2428): their sections, the directory entries those sections use, and
// their profile, as one JSON payload. Server only (it reads guard-guide.ts, the supervisor-only sections included), and
// never imported by a client-reachable file (lib/guard-guide/__tests__/imports.test.ts).
//
// The answer is one of four kinds, and the route maps them to 200/304, 403, 503, 503:
//   allowed         -> the payload
//   denied          -> a CONFIRMED "this viewer may not have the guide" (switch off, inactive, restricted): the phone deletes its copy
//   unauthenticated -> no user here (a race behind middleware; never evidence of a lost session)
//   unknown         -> any authorization READ that failed or got no answer, or any throw: the phone keeps its copy
// A failed read is NEVER a deny (it would wipe a good copy) and NEVER a narrower payload (it would replace a complete one).
// No argument: nothing in the request chooses the audience.
import 'server-only'
import { createHash } from 'node:crypto'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { getAuthUser } from '@/lib/auth'
import { isSupervisorPosition } from '@/lib/employees'
import { employeeForUser } from '@/lib/employees/employee-for-user'
import { createClient } from '@/lib/supabase/server'
import { guideAudience } from './audience'
import { CONTACTS, type Contact } from './contacts'
import { isGuardGuideEnabled } from './enabled'
import { getSections } from './guard-guide'
import { canShowGuideLink } from './link-visibility'
import { loadGuardProfile } from './profile'
import { GUIDE_OFFLINE_SCHEMA, GUIDE_VERSION, type GuideOfflinePayload } from './version'

export type GuideOfflineResult =
  | { kind: 'allowed'; payload: GuideOfflinePayload }
  | { kind: 'denied' }
  | { kind: 'unauthenticated' }
  | { kind: 'unknown' }

/** The directory entries the returned sections use: a `contacts` block's ids and a template's contact recipients. */
function directoryFor(sections: GuideOfflinePayload['sections']): Contact[] {
  const used = new Set<string>()
  for (const section of sections) {
    for (const block of section.blocks) {
      if (block.type === 'contacts') for (const id of block.ids) used.add(id)
      else if (block.type === 'template') for (const r of block.template.sendTo) used.add(r)
    }
  }
  return CONTACTS.filter((c) => used.has(c.id))
}

export async function buildGuideOfflinePayload(): Promise<GuideOfflineResult> {
  try {
    const user = await getAuthUser()
    if (!user) return { kind: 'unauthenticated' }

    // CC1: nothing is saved while the switch is off, the admin tier included (unlike canReachGuide). No other read is made.
    if (!isGuardGuideEnabled()) return { kind: 'denied' }

    const access = await getAdminAccess()
    if (!access) return { kind: 'unauthenticated' }
    // A failed profile read (or a dead connection, status 0) is not a deactivation.
    if (access.profileReadFailed) return { kind: 'unknown' }
    if (!access.isActive || !canShowGuideLink(access.roles, access)) return { kind: 'denied' }

    const supabase = await createClient()
    // ONE employee read decides both the supervisor position and the profile's employee, so they can never come from different rows.
    // Two primary rows for one login are ordered by id, so the pick is the same on every refresh. A failed read would drop
    // the position (a thinner audience) and degrade the profile to {}, replacing a complete copy.
    const { row, error } = await employeeForUser<{ id: string; position: string | null }>(supabase, access.userId, 'position', {
      order: { column: 'id' },
    })
    if (error) return { kind: 'unknown' }
    // Roles that already give the supervisor view carry no position flag (same rule as the online page).
    const supervisorPosition = guideAudience(access.roles) !== 'supervisor' && isSupervisorPosition(row?.position)
    // A failed profile sub-read throws (strict) and lands in the catch below: unknown, the phone keeps its copy.
    const profile = await loadGuardProfile(supabase, row?.id ?? null, { strict: true })

    const audience = guideAudience(access.roles, supervisorPosition)
    const sections = [...getSections(audience)]
    return {
      kind: 'allowed',
      payload: {
        schema: GUIDE_OFFLINE_SCHEMA,
        userId: access.userId,
        audience,
        guideVersion: GUIDE_VERSION,
        viewer: { roles: [...access.roles], supervisorPosition },
        sections,
        directory: directoryFor(sections),
        profile,
      },
    }
  } catch {
    return { kind: 'unknown' }
  }
}

/** Strong validator over the exact body: `"<first 32 hex of sha256>"`. */
export function guideEtag(body: string): string {
  return `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`
}

/** Does an If-None-Match header (a comma list, weak `W/` prefix ignored) name this etag? */
export function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false
  return header.split(',').some((part) => part.trim().replace(/^W\//, '') === etag)
}
