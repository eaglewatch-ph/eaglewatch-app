// lib/mcdo-stores/import/lifecycle-notify.ts
// Server-only: renders and sends ONE commit-time notification of a McDo import from the facts the commit stored (ImportNoticesV1, notices.ts): the SA contact-change notice (per
// affected detachment), the admin closed-store offboarding notice (when closed stores still have active guards), the dropped-column notice and the layout-suspect notice.
// notice-outbox.ts calls these one item at a time. A renderer RETURNS the notifier's result and never swallows a throw: the outbox decides from it whether the item was DELIVERED
// (an inbox copy written, or none expected), so a failed send is never counted as sent (#3152). Texts, kinds, priorities and payloads are unchanged.
import 'server-only'
import { createHash } from 'node:crypto'
import type { createAdminClient } from '@/lib/supabase/admin'
import { IMPORT_FIELD_LABELS } from './types'
import { describeContactChanges } from './contact-changes'
import type { ContactNotice, ImportNoticesV1, NoticeItem } from './notices'
import { notifySupervisors, type SupervisorNotifyResult } from '@/lib/notifications/supervisor-notify'
import { notifyAdmins, type AdminNotifyResult } from '@/lib/notifications/admin-notify'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

type Admin = ReturnType<typeof createAdminClient>

const CONTACT_KIND = 'mcdo_import.contact_changed'
const CLOSED_KIND = 'mcdo_store.closed_needs_offboarding'
const COLUMN_DROPPED_KIND = 'mcdo_import.column_dropped'
const LAYOUT_SUSPECT_KIND = 'mcdo_import.layout_suspect'

/** What one item's delivery produced. `none` = there was nothing to send (no closed store still closed and linked, no guards, a post that is gone): an explicit delivered outcome. */
export type NoticeOutcome =
  | { kind: 'none' }
  | { kind: 'admin'; result: AdminNotifyResult }
  | { kind: 'contact'; result: SupervisorNotifyResult }

/** `idempotencyBase` is stable per (import, item): an email re-sent within the provider's 24 h window with unchanged content is collapsed. `restrictChannels` = ['in_app'] on an
 *  ADMIN item's retry whose email was already accepted (the emailed marker). A contact item never gets it: its audience is the store's current post, so its retry relies on the
 *  per-recipient provider key (the original post's emails collapse, a relinked post's supervisors get theirs). */
export type RenderOpts = {
  idempotencyBase: string
  restrictChannels?: ('in_app' | 'email')[]
  /** Epoch ms every email of the item must end by (the cron route's limit minus a margin); handed to the notifier as `notAfter`. */
  notAfter?: number
}

const channelsOf = (o: RenderOpts) => ({
  ...(o.restrictChannels ? { restrictChannels: o.restrictChannels } : {}),
  ...(o.notAfter !== undefined ? { notAfter: o.notAfter } : {}),
})

/** Pure: was the item DELIVERED, and was its email accepted while its inbox copy was not written (the retry then asks for the inbox copy only)?
 *  Admin item: the inbox copy was written, or none was expected and the email did not FAIL (an email-only kind has no inbox copy to prove delivery: `emailFailed`).
 *  Contact item: the inbox copy was written, or none was expected (kind off, in-app off, everyone opted out; a written `[no supervisors]` stand-in counts as written). */
export function judgeOutcome(o: NoticeOutcome): { delivered: boolean; emailAccepted: boolean } {
  if (o.kind === 'none') return { delivered: true, emailAccepted: false }
  if (o.kind === 'admin') {
    const r = o.result
    const delivered = r.inAppExpected ? r.inAppRowId !== null : r.emailFailed !== true
    return { delivered, emailAccepted: r.emailSent && r.inAppExpected && r.inAppRowId === null }
  }
  const r = o.result
  return { delivered: !r.inAppExpected || r.inAppWritten, emailAccepted: r.emailSent && r.inAppExpected && !r.inAppWritten }
}

/** Is an inbox copy carrying this notice key already stored for the post (a supervisor row, or the `[no supervisors]` admin stand-in)? A read that errors THROWS: the item
 *  retries, and an unreadable inbox is never taken as "not written". The outbox allows one deliverer per import at a time, so read-then-write is enough. */
async function inboxCopyExists(admin: Admin, detachmentId: string, noticeKey: string): Promise<boolean> {
  for (const table of ['supervisor_notifications', 'admin_notifications']) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (admin as any).from(table).select('id').eq('detachment_id', detachmentId).eq('payload->>notice_key', noticeKey).limit(1)
    if (error) {
      console.error('[mcdo-import] inbox copy check errored', { op: 'notices_inbox_check', code: typeof error.code === 'string' ? error.code : undefined })
      throw new Error('contact notice inbox check errored')
    }
    if (Array.isArray(data) && data.length > 0) return true
  }
  return false
}

/** SA notification for the stores of one group whose RGM/OM/OC changed. The audience is each store's CURRENT post, read now (a relink since the commit moves the notice to the new
 *  post's supervisors, as the closed-store notice does: #2967); a store that is unlinked or gone since is left out, and a post deleted since is a legitimate skip (nothing left to
 *  notify, and the supervisor / stand-in insert would fail on its foreign key forever). Any other read failure throws, so the item is retried. Normally every store is still on one post
 *  and ONE notice goes out; stores that now sit on different posts get one notice per post. The provider key carries the post id and a short hash of the post's store set, so a post's key does not change when another post joins a retry, and changes when the post's own stores do. */
export async function renderContactChange(admin: Admin, g: ContactNotice, o: RenderOpts): Promise<NoticeOutcome> {
  let current: { id: string; detachment_id: string | null }[]
  let posts: { id: string }[]
  try {
    current = await selectAllInChunks<{ id: string; detachment_id: string | null }>(
      g.stores.map((s) => s.storeId),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (admin as any).from('mcdo_stores').select('id, detachment_id').in('id', chunk),
    )
    const detIds = [...new Set(current.map((s) => s.detachment_id).filter((d): d is string => !!d))]
    posts = await selectAllInChunks<{ id: string }>(
      detIds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (admin as any).from('detachments').select('id').in('id', chunk),
    )
  } catch {
    throw new Error('contact notice audience read failed')
  }
  const existing = new Set(posts.map((p) => p.id))
  const postOf = new Map(current.map((s) => [s.id, s.detachment_id]))
  const byPost = new Map<string, ContactNotice['stores']>()
  let skipped = 0
  for (const s of g.stores) {
    const det = postOf.get(s.storeId)
    if (!det || !existing.has(det)) { skipped += 1; continue }
    const arr = byPost.get(det)
    if (arr) arr.push(s); else byPost.set(det, [s])
  }
  if (skipped > 0) console.error('[mcdo-import] contact-change notice skipped for stores with no post now', { op: 'notices_post_gone' })
  if (byPost.size === 0) return { kind: 'none' }

  const results: SupervisorNotifyResult[] = []
  for (const [detachmentId, stores] of byPost) {
    const storeCount = stores.length
    // Once-only inbox copy per (import item, post, the post's current store set), however often another post's refusal makes the item retry (#3222): the key rides in the
    // inbox payload. A store that joined the post since an earlier attempt changes the set, so its supervisors get a new copy that covers it (an unchanged set keeps its key).
    const storeSet = createHash('sha256').update(stores.map((s) => s.storeId).sort().join(',')).digest('hex').slice(0, 8)
    const noticeKey = `${o.idempotencyBase}:${detachmentId}:${storeSet}`
    const inboxWritten = (!o.restrictChannels || o.restrictChannels.includes('in_app')) && await inboxCopyExists(admin, detachmentId, noticeKey)
    const result = await notifySupervisors({
      allFailed: 'queue',
      type: CONTACT_KIND,
      priority: 'low',
      detachmentId,
      title: storeCount === 1 ? 'Store contact updated' : `${storeCount} store contacts updated`,
      body: `The latest org-chart import updated client contacts for: ${describeContactChanges(stores.map((s) => ({ storeId: s.storeId, storeCode: s.storeCode, storeName: s.storeName, changes: s.fields.map((field) => ({ field, from: null, to: null })) })))}.`,
      payload: { notice_key: noticeKey, stores: stores.map((s) => ({ store_code: s.storeCode, store_name: s.storeName, fields: s.fields })) },
      strictLookup: true,
      idempotencyBase: noticeKey,
      ...channelsOf(o),
      // The inbox copy is already there: this pass only re-runs the email leg (the worker may have died between its inbox write and its send; the provider key collapses a repeat).
      ...(inboxWritten ? { restrictChannels: ['email' as const] } : {}),
    })
    results.push(inboxWritten ? { ...result, inAppExpected: true, inAppWritten: true } : result)
  }
  // One item, one outcome: delivered only when EVERY post's inbox copy is (a retry then repeats the ones already written: delivery is at-least-once), and an email counts as accepted
  // only when every post's was (the retry asks for the inbox copies only).
  const result: SupervisorNotifyResult = results.length === 1 ? results[0]! : {
    emailSent: results.every((r) => r.emailSent),
    inAppExpected: results.some((r) => r.inAppExpected),
    inAppWritten: results.every((r) => !r.inAppExpected || r.inAppWritten),
  }
  return { kind: 'contact', result }
}

/** Admin notification when this import closed stores whose linked detachment still has active guards. The stores' CURRENT post is read now (a relink since the commit
 *  moves the check to the new post: #2967); a store reopened since is left out. Nothing to send (no store still closed and linked, no guards) is a delivered outcome. */
export async function renderClosedStoreOffboarding(admin: Admin, storeIds: string[], o: RenderOpts): Promise<NoticeOutcome> {
  let stillClosed: { id: string; detachment_id: string }[]
  let guards: { id: string; detachment_id: string }[]
  try {
    // Paged and strict: a failed or truncated read must never read as "no stores" or "no guards", because this alert cannot fire again for this import.
    const stores = await selectAllInChunks<{ id: string; detachment_id: string | null }>(
      storeIds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (admin as any).from('mcdo_stores').select('id, detachment_id').in('id', chunk).not('closed_at', 'is', null),
    )
    stillClosed = stores.filter((s): s is { id: string; detachment_id: string } => !!s.detachment_id)
    const detIds = [...new Set(stillClosed.map((s) => s.detachment_id))]
    if (detIds.length === 0) return { kind: 'none' }
    guards = await selectAllInChunks<{ id: string; detachment_id: string }>(
      detIds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (admin as any).from('employees')
        .select('id, detachment_id')
        .in('detachment_id', chunk)
        .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`),
    )
  } catch (error) {
    // The check could not be completed: say so rather than staying silent, with the same alert kind and no guessed numbers.
    console.error('[mcdo-import] closed-store guard check failed', { op: 'closed_guard_check', count: storeIds.length, code: typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : undefined })
    const closedCount = storeIds.length
    const result = await notifyAdmins({
      allFailed: 'queue',
      type: CLOSED_KIND,
      priority: 'high',
      title: 'Closed McDonald\'s stores: guard check failed',
      body: `${closedCount} McDonald's store${closedCount === 1 ? '' : 's'} closed in the latest import, but the check for guards still assigned to ${closedCount === 1 ? 'it' : 'them'} could not be completed. Open the closed stores and review any guards still assigned for reassignment or offboarding.`,
      payload: { storeCount: closedCount, guardCheckFailed: true },
      strictRegistry: true,
      idempotencyBase: o.idempotencyBase,
      ...channelsOf(o),
    })
    return { kind: 'admin', result }
  }
  if (guards.length === 0) return { kind: 'none' }

  const affectedDetIds = new Set(guards.map((g) => g.detachment_id))
  const storeCount = stillClosed.filter((s) => affectedDetIds.has(s.detachment_id)).length
  const guardCount = guards.length

  const result = await notifyAdmins({
    allFailed: 'queue',
    type: CLOSED_KIND,
    priority: 'high',
    title: `${guardCount} guard${guardCount === 1 ? '' : 's'} need offboarding review`,
    body: `${storeCount} McDonald's store${storeCount === 1 ? '' : 's'} closed in the latest import ${storeCount === 1 ? 'has' : 'have'} ${guardCount} active guard${guardCount === 1 ? '' : 's'} still assigned. Review them for reassignment or offboarding.`,
    payload: { storeCount, guardCount },
    strictRegistry: true,
    idempotencyBase: o.idempotencyBase,
    ...channelsOf(o),
  })
  return { kind: 'admin', result }
}

/** Admin notification when a committed import did not carry a column. Deliberately reports the SAFE outcome first — "nothing was blanked" — because the natural fear on
 *  reading the title is that data was lost, and the actual ask is a template fix at source. */
export async function renderDroppedColumns(n: ImportNoticesV1, o: RenderOpts): Promise<NoticeOutcome> {
  const absent = n.droppedColumns
  if (absent.length === 0) return { kind: 'none' }

  const labels = absent.map((c) => IMPORT_FIELD_LABELS[c.field])
  const who = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}` : labels[0]
  const kept = absent.reduce((total, c) => total + c.blanked, 0)
  const repeat = absent.filter((c) => c.alsoMissingLastImport)

  const result = await notifyAdmins({
    allFailed: 'queue',
    type: COLUMN_DROPPED_KIND,
    // A second consecutive quarter means the template change is permanent, not
    // a one-off export glitch — that is a different urgency.
    priority: repeat.length > 0 ? 'high' : 'medium',
    title: `Org chart import did not carry ${who}`,
    body: [
      `The ${n.quarter} McDonald's org-chart import was committed without the ${who} column${labels.length === 1 ? '' : 's'}.`,
      kept > 0
        ? `Nothing was blanked — ${kept} store value${kept === 1 ? '' : 's'} were kept as they were.`
        : 'No store currently holds a value for it, so nothing was lost.',
      repeat.length > 0
        ? `${repeat.map((c) => IMPORT_FIELD_LABELS[c.field]).join(', ')} ${repeat.length === 1 ? 'was' : 'were'} also missing from the previous import.`
        : '',
      'Re-importing the same file will not fix this — the column has to be restored in McDonald\'s export template.',
    ].filter(Boolean).join(' '),
    payload: { quarter: n.quarter, fields: absent.map((c) => c.field), kept, repeat: repeat.map((c) => c.field) },
    strictRegistry: true,
    idempotencyBase: o.idempotencyBase,
    ...channelsOf(o),
  })
  return { kind: 'admin', result }
}

/** Admin notification when a committed import skipped a tab for a shifted layout. Severity is high rather than medium because, unlike a dropped
 *  column, this tab's stores did not refresh at all this quarter. */
export async function renderLayoutSuspect(n: ImportNoticesV1, o: RenderOpts): Promise<NoticeOutcome> {
  const sheets = n.layoutSuspect
  if (sheets.length === 0) return { kind: 'none' }

  const names = sheets.map((s) => `“${s.sheet}”`)
  const which = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]
  const stores = sheets.reduce((total, s) => total + s.storeCount, 0)

  const result = await notifyAdmins({
    allFailed: 'queue',
    type: LAYOUT_SUSPECT_KIND,
    priority: 'high',
    title: `Org chart tab skipped — ${which}`,
    body: [
      `The ${n.quarter} McDonald's org-chart import skipped ${sheets.length === 1 ? 'a tab whose columns' : `${sheets.length} tabs whose columns`} no longer line up: ${which}.`,
      `${stores} store${stores === 1 ? '' : 's'} on ${sheets.length === 1 ? 'it' : 'them'} were not imported and were NOT closed — their existing details are untouched.`,
      'This usually means a column was inserted into the export template. Re-uploading the same file will not fix it; the template has to be corrected at source.',
    ].join(' '),
    payload: { quarter: n.quarter, sheets: sheets.map((s) => s.sheet), stores },
    strictRegistry: true,
    idempotencyBase: o.idempotencyBase,
    ...channelsOf(o),
  })
  return { kind: 'admin', result }
}

/** One outbox item → its renderer. */
export function renderNoticeItem(admin: Admin, n: ImportNoticesV1, item: NoticeItem, o: RenderOpts): Promise<NoticeOutcome> {
  switch (item.kind) {
    case 'layout_suspect': return renderLayoutSuspect(n, o)
    case 'dropped_columns': return renderDroppedColumns(n, o)
    case 'closed': return renderClosedStoreOffboarding(admin, n.closed, o)
    case 'contact': return renderContactChange(admin, item.group, o)
  }
}
