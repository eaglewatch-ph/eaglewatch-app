import { getNotificationMeta } from './registry'

/** Decide which notification kinds may email per the registry (enabled AND
 *  email in channels). Pure-ish: takes the meta resolver so tests can inject.
 *  Moved out of app/api/cron/process-notification-emails/route.ts — route
 *  files must only export route handlers/config. */
export async function emailableKindsForRows(
  kinds: string[],
  resolve: (key: string) => Promise<{ enabled: boolean; channels: string[] }> = (k) =>
    getNotificationMeta('personal', k),
): Promise<Set<string>> {
  const out = new Set<string>()
  for (const k of [...new Set(kinds)]) {
    const meta = await resolve(k)
    if (meta.enabled && meta.channels.includes('email')) out.add(k)
  }
  return out
}
