'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { isValidEmail } from '@/lib/mcdo-stores/validation'
import { MCDO_CLIENT_ID } from '@/lib/mcdo-stores/constants'
import { resolveDerivedForDetachments } from '@/lib/mcdo-stores/derived'
import { isUuid } from '@/lib/uuid'
import { rpcRetryOnDeadlock, DEADLOCK } from '@/lib/mcdo-stores/rpc-deadlock-retry'
import { EDITABLE_FIELDS, EMAIL_FIELDS, type EditableField } from './types'

const PATH = '/dashboard/reports/securityassistant/mcdonalds/stores'
const RECON_PATH = `${PATH}/reconcile`
const NOT_MCDO = 'That detachment is not a McDonald’s detachment.'
const RELOAD = 'Reload the page and try again.'
const STORE_GONE = 'That store no longer exists. Reload the page.'
const LINK_CHANGED = 'Someone changed this store’s link a moment ago. Reload the page to see it, then try again.'
const POST_FRANCHISE = 'That post is marked franchise, so it cannot be linked to a store from here. Change its classification on Reconcile first.'
const SAVE_STATUSES = ['ok', 'not_mcdo', 'store_not_found', 'detachment_taken', 'classified', 'changed'] as const   // bad_input is a caller bug: it falls to the logged retry text
type SaveRpc = {
  status: (typeof SAVE_STATUSES)[number]
  agency?: string | null
  detachment_id?: string | null
  prior_detachment_id?: string | null
  agency_changed?: boolean
  taken_by_code?: string | null
  taken_by_name?: string | null
}

type UpdateInput = {
  id: string
  patch: Partial<Record<EditableField, string>>
  // undefined = unchanged · null = unlink · uuid = link to this detachment
  detachmentId?: string | null
  // The post the editor saw this store on (null = unlinked). Required, uuid or null, whenever detachmentId is sent: the save is refused when the store is on another post now.
  expectedDetachmentId?: string | null
}
type DerivedData = {
  agency: string | null
  detachment_id: string | null
  detachment_name: string | null
  sa_name: string | null
}
type Result = { ok: true; data: DerivedData } | { error: string }

export const updateMcdoStore = withRateLimit(
  null,
  async (user, input: UpdateInput): Promise<Result> => {
    const supabase = await createClient()

    // Re-check edit authority server-side — never trust the client.
    const { data: profile } = await supabase
      .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
    const roles = activeRolesOf(profile)
    if (!(isAdminRole(roles) || roles.includes('supervisor'))) {
      return { error: 'You do not have permission to edit stores.' }
    }

    // isAdminRole()/supervisor check above proves the role; requireSectionEdit
    // is the classification axis on top — { ok: true } for every non-admin (so
    // supervisors pass through untouched), narrowing only an admin whose
    // classification is read-only on 'reports-sa', the section this McDonald's
    // Stores page lives under (it writes mcdo_stores/detachments, but the
    // classification key tracks the calling page, not the table).
    const gate = await requireSectionEdit('reports-sa')
    if (!gate.ok) return { error: gate.error }

    // Whitelist + trim the patch; validate any email field.
    const patch: Record<string, string | null> = {}
    for (const key of Object.keys(input.patch ?? {}) as EditableField[]) {
      if (!EDITABLE_FIELDS.includes(key)) continue
      const raw = (input.patch[key] ?? '').trim()
      if (EMAIL_FIELDS.includes(key) && raw !== '' && !isValidEmail(raw)) {
        return { error: `Invalid email in ${key.replaceAll('_', ' ')}.` }
      }
      patch[key] = raw === '' ? null : raw
    }

    const linkChange = input.detachmentId !== undefined
    if (Object.keys(patch).length === 0 && !linkChange) {
      return { error: 'Nothing to update.' }
    }

    // store_name trims to '' then coerces to null above — null here means the
    // user tried to blank a NOT NULL column.
    if ('store_name' in patch && patch.store_name === null) {
      return { error: 'Store name is required.' }
    }

    // Server-action input is not type-checked at runtime: the store id and, when a link is asked for, the detachment id must be real uuids
    // before they reach the database (a non-string id such as 5 or {} counts as a link request here, so it is refused too).
    if (!isUuid(input.id)) return { error: STORE_GONE }
    // undefined = keep · null = unlink · anything else = link.
    const link = input.detachmentId === undefined ? 'keep' : input.detachmentId === null ? 'unlink' : 'link'
    if (link === 'link' && !isUuid(input.detachmentId)) return { error: NOT_MCDO }
    // A link or unlink must say which post the editor saw (uuid or null); without it the database could not tell a stale save from a current one.
    if (link !== 'keep' && input.expectedDetachmentId !== null && !isUuid(input.expectedDetachmentId)) return { error: RELOAD }

    // ONE database function does the whole save (mcdo_save_store, migrations 20261127100000 and 20261226100000): the McDonald's check of the target, the store
    // update (fields, link keep / link / unlink, the Eaglewatch agency default), the detachment copy (a trigger on mcdo_stores) and the recon
    // row, in one transaction in the shared lock order. As separate writes two editors could leave a wrong or missing store_code (#2012).
    const admin = createAdminClient()
    // (admin as any): the generated Database type has no entry for this RPC yet.
    // One retry when Postgres picked this save as the deadlock victim (40P01): it rolled the whole call back, so it may be sent once more. A link or unlink carries
    // the post the editor saw (p_expected_detachment_id): if another editor committed this store onto a post before the rerun, the rerun reads that as a change and answers
    // 'changed' instead of overwriting (link) or clearing (unlink) it. Fields-only saves send neither new argument.
    const saveStore = () => (admin as any).rpc('mcdo_save_store', {
      p_store_id: input.id,
      p_client_id: MCDO_CLIENT_ID,
      p_fields: patch,
      p_link: link,
      p_detachment_id: link === 'link' ? input.detachmentId : null,
      p_editor: user.id,
      ...(link === 'keep' ? {} : { p_expected_detachment_id: input.expectedDetachmentId ?? null, p_check_expected: true }),
    })
    const { data, error } = await rpcRetryOnDeadlock(saveStore)
    const res = data as SaveRpc | null
    if (error || !res || !(SAVE_STATUSES as readonly string[]).includes(res.status)) {
      // The screen only shows the fixed retry text, so say why here (missing function / grant after a deploy, lock timeout, status
      // mismatch). Allowlisted keys only, never the error message.
      console.error('[mcdo-stores] mcdo_save_store failed', {
        code: typeof error?.code === 'string' ? error.code : undefined,
        status: typeof res?.status === 'string' ? res.status.slice(0, 40) : undefined,
      })
      // A second deadlock: someone else's save of the same posts won twice. Their change is in; this one is not.
      if (error?.code === DEADLOCK) return { error: 'Someone saved this store at the same moment. Reload and try again.' }
      return { error: 'Could not save changes. Please try again.' }
    }
    if (res.status === 'not_mcdo') return { error: NOT_MCDO }
    if (res.status === 'changed') return { error: LINK_CHANGED }   // another editor changed this store's link first: nothing was written
    if (res.status === 'store_not_found') return { error: STORE_GONE }
    if (res.status === 'classified') return { error: POST_FRANCHISE }   // the post is classified franchise: nothing was written
    if (res.status === 'detachment_taken') {
      const holder = [res.taken_by_code, res.taken_by_name].filter((p): p is string => typeof p === 'string' && p !== '').join(' ')
      return {
        error: holder
          ? `That detachment is already linked to store ${holder}. Unlink it there first, or use Reconcile.`
          : 'That detachment was just linked to another store. Reload the page and try again.',
      }
    }

    // Audit: field NAMES only — never log contact-info VALUES (PII rule). detachment_id only when the link really changed (a link to the
    // detachment the store is already on is a fields-only save); agency when the link logic changed it.
    const changed = Object.keys(patch)
    if (linkChange && (res.detachment_id ?? null) !== (res.prior_detachment_id ?? null)) changed.push('detachment_id')
    if (res.agency_changed === true) changed.push('agency')
    await logAuditEvent({
      action: AUDIT_ACTIONS.mcdo_store.update,
      resourceType: 'mcdo_store',
      resourceId: input.id,
      metadata: { changed },
    })

    // A link or unlink from here changes the Reconcile queue too (the detachment leaves / joins it).
    revalidatePath(PATH)
    revalidatePath(RECON_PATH)

    // Recompute derived fields from the persisted row so the client updates in
    // place (uniform for link / unlink / text-only edits).
    const { data: fresh } = await admin
      .from('mcdo_stores').select('agency, detachment_id').eq('id', input.id)
      .single<{ agency: string | null; detachment_id: string | null }>()
    // A failed re-read falls back to what the save itself answered (never null: that would show a linked store as unlinked).
    const finalAgency = fresh ? fresh.agency ?? null : res.agency ?? null
    const finalDetId = fresh ? fresh.detachment_id ?? null : res.detachment_id ?? null
    // The posts this edit touches (the one the store left, the one it is on now, every roving post that lists it) were already re-decided by
    // mcdo_save_store INSIDE its transaction (R3-B1), under the app.mcdo_store_edit marker that leaves the reports of the OTHER stores of a roving
    // post alone while their pick and chain group are unchanged (#2524, #2722). A second invalidate_mcdo_sends from here runs outside that marker and would reset them, so it is not repeated. A failed re-check rolls the
    // save back and answers the retry text above; the hourly hold sweep stays the backstop.
    let detachment_name: string | null = null
    let sa_name: string | null = null
    if (finalDetId) {
      const derived = await resolveDerivedForDetachments(supabase, [finalDetId])
      const d = derived.get(finalDetId)
      detachment_name = d?.detachment_name ?? null
      sa_name = d?.sa_name ?? null
    }
    return {
      ok: true,
      data: { agency: finalAgency, detachment_id: finalDetId, detachment_name, sa_name },
    }
  },
)
