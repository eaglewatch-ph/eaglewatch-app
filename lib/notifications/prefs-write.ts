// lib/notifications/prefs-write.ts
//
// Merge-and-write for user_notification_preferences without lost updates and without a migration.
//
// Both writers of this table (the Settings save and the public unsubscribe link) used to read the stored prefs, merge in JS, then upsert the WHOLE
// object, so a write landing between the read and the upsert was silently overwritten (two tabs, or an unsubscribe during a save). This helper
// writes with optimistic concurrency on `updated_at`: the UPDATE only matches the row version that was read, and an INSERT of a first row can
// lose to a concurrent first insert (23505). Either conflict re-reads the fresh row and runs `build` again, so the merge always runs against the
// row it replaces. Works with the cookie client (Settings, RLS own_prefs_all) and the admin client (unsubscribe).

/** The stored row as `build` sees it; null = no row yet. */
export type StoredPrefsRow = {
  prefs: Record<string, unknown> | null
  channel_email: boolean | null
  phone_number: string | null
}

/** The columns to write; a column left out keeps its stored value (a new row takes the table default). */
export type PrefsColumns = {
  prefs: Record<string, boolean>
  channel_email?: boolean
  phone_number?: string | null
}

export type PrefsWriteResult =
  | { ok: true }
  /** read: the stored row could not be read (nothing written). refused: `build` returned null (nothing written).
   *  conflict: the row kept changing under us for every attempt. write: a database error on the write itself. */
  | { ok: false; reason: 'read' | 'refused' | 'conflict' }
  | { ok: false; reason: 'write'; error: unknown }

// The only thing this helper needs from a Supabase client; the callers hold differently typed clients.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SupabaseLike = { from: (table: string) => any }

const TABLE = 'user_notification_preferences'

/**
 * The version an UPDATE writes: the app clock, but never at or behind the stored version. The table has no touch trigger, so without this a write
 * could leave `updated_at` equal to what a concurrent writer read (same millisecond, or a clock behind the stored value) and that writer's
 * `.eq('updated_at', …)` would still match: a lost update. Postgres timestamptz keeps microseconds while Date.parse keeps milliseconds, so a stored
 * 01:00:00.123456 parses to .123; +1 ms gives .124, which is still strictly greater than .123456. An unparsable stored value falls back to the clock.
 */
function nextVersion(storedUpdatedAt: unknown): string {
  const now = Date.now()
  const stored = typeof storedUpdatedAt === 'string' ? Date.parse(storedUpdatedAt) : Number.NaN
  return new Date(Number.isFinite(stored) ? Math.max(now, stored + 1) : now).toISOString()
}

type Attempt = { kind: 'done' } | { kind: 'conflict' } | { kind: 'fail'; result: PrefsWriteResult }

/**
 * Read the row (strictly), let `build` decide the columns from it, write them only if the row is still the version that was read.
 * Retries a conflict up to `attempts` times, then gives up with reason 'conflict'. Constant log messages only (h14).
 */
export async function writeNotificationPrefsMerged(
  sb: SupabaseLike,
  userId: string,
  build: (stored: StoredPrefsRow | null) => PrefsColumns | null,
  { attempts = 3 }: { attempts?: number } = {},
): Promise<PrefsWriteResult> {
  for (let i = 0; i < attempts; i++) {
    const outcome = await attemptOnce(sb, userId, build)
    if (outcome.kind === 'done') return { ok: true }
    if (outcome.kind === 'fail') return outcome.result
  }
  console.error('[notification-prefs] write gave up after repeated conflicts')
  return { ok: false, reason: 'conflict' }
}

async function attemptOnce(
  sb: SupabaseLike,
  userId: string,
  build: (stored: StoredPrefsRow | null) => PrefsColumns | null,
): Promise<Attempt> {
  let read: { data: (StoredPrefsRow & { updated_at: string }) | null; error?: unknown; status?: number }
  try {
    read = await sb
      .from(TABLE)
      .select('prefs, channel_email, phone_number, updated_at')
      .eq('user_id', userId)
      .maybeSingle()
  } catch {
    console.error('[notification-prefs] the stored row read threw')
    return { kind: 'fail', result: { ok: false, reason: 'read' } }
  }
  // A returned error and a network failure ({ error, status: 0 }) are both FAILED reads; a missing row is { data: null } and a real answer.
  if (read.error || read.status === 0) {
    console.error('[notification-prefs] the stored row read failed')
    return { kind: 'fail', result: { ok: false, reason: 'read' } }
  }
  const stored = read.data ?? null

  const cols = build(stored)
  if (!cols) return { kind: 'fail', result: { ok: false, reason: 'refused' } }

  try {
    if (stored) {
      const { data, error, status } = await sb
        .from(TABLE)
        .update({ ...cols, updated_at: nextVersion(stored.updated_at) })
        .eq('user_id', userId)
        .eq('updated_at', stored.updated_at)
        .select('user_id')
      if (error) return { kind: 'fail', result: { ok: false, reason: 'write', error } }
      // A network failure can arrive as { error: null, status: 0 }: not a saved write, and not a conflict to retry.
      if (status === 0) return { kind: 'fail', result: { ok: false, reason: 'write', error: new Error('status 0') } }
      // No row matched = someone wrote after our read (or deleted the row): re-read and merge again.
      return Array.isArray(data) && data.length > 0 ? { kind: 'done' } : { kind: 'conflict' }
    }
    const { error, status } = await sb.from(TABLE).insert({ user_id: userId, ...cols, updated_at: new Date().toISOString() })
    if (!error && status === 0) return { kind: 'fail', result: { ok: false, reason: 'write', error: new Error('status 0') } }
    if (!error) return { kind: 'done' }
    // Insert-own: a concurrent first insert wins the primary key; ours becomes an update of that row on the next pass (h20).
    if ((error as { code?: string }).code === '23505') return { kind: 'conflict' }
    return { kind: 'fail', result: { ok: false, reason: 'write', error } }
  } catch (error) {
    return { kind: 'fail', result: { ok: false, reason: 'write', error } }
  }
}
