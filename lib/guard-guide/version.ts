// lib/guard-guide/version.ts
//
// Client-safe constants and the saved-copy payload type. Imports only types, so a browser file can read the guide
// version without pulling in the server-only guide content (guard-guide.ts).
import type { Audience, Section } from './guard-guide'
import type { Contact } from './contacts'
import type { GuardProfile } from './template-engine'

// Bump only for a real content change: the guide home shows it as "Last updated", and it also resets the
// checklist ticks (they are keyed by it), so a cosmetic bump wipes every reader's progress.
export const GUIDE_VERSION = '2026-11-17'

/** Shape version of the saved offline copy; a stored copy with another schema is refused. */
export const GUIDE_OFFLINE_SCHEMA = 1

/** What GET /api/offline/guard-guide returns: the viewer's own sections, the contacts they use, and their profile. */
export type GuideOfflinePayload = {
  schema: typeof GUIDE_OFFLINE_SCHEMA
  userId: string
  audience: Audience
  guideVersion: string
  viewer: { roles: string[]; supervisorPosition: boolean }
  sections: Section[]
  directory: Contact[]
  profile: GuardProfile
}
