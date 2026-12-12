// app/dashboard/admin/clients/companies/logos/actions.ts
'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { logoPathFromPublicUrl } from '@/lib/clients/logo'
import { isPathUnderScope } from '@/lib/storage/path-scope'
import { writeFailure, thrownFailure } from '@/lib/supabase/action-failure'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'

// Every surface that renders client logos and is statically revalidatable.
// (The client portal is force-dynamic; the detachments page re-reads per request.)
// The showcase preview is force-dynamic too, but its consent toggle relies on this revalidate to repaint (the action response re-renders the page the
// user is on, hard-rules h21), so it is named here rather than followed by a router.refresh().
const PATHS = [
  '/dashboard/admin/clients/companies',
  '/dashboard/admin/clients/companies/logos',
  '/dashboard/admin/clients/detachments',
  '/dashboard/admin/showcase/preview',
]
function revalidateLogoSurfaces() {
  for (const p of PATHS) revalidatePath(p)
}

type Result = { ok: true } | { error: string; uncertain?: true }

async function gateClientsEdit(): Promise<{ error: string } | null> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }
  return null
}

/**
 * Record a freshly-uploaded logo (browser-direct via uploadWithProgress) on
 * the client row, then best-effort delete the replaced object.
 */
export async function setClientLogo(
  clientId: string,
  path: string,
): Promise<{ ok: true; url: string } | { error: string }> {
  const denied = await gateClientsEdit()
  if (denied) return denied
  // The upload control builds paths as `${clientId}/logo-<ts>.<ext>` — reject
  // anything else so one client's row can never point into another's folder.
  // The shape regex stays (it is stricter than any prefix check can be); the
  // ownership half now goes through the shared helper, so this minter and the
  // employee-document ones answer "is this path mine?" with one definition.
  if (!/^[0-9a-f-]{36}\/logo-\d+\.(png|jpg|webp)$/.test(path) || !isPathUnderScope(path, clientId)) {
    return { error: 'Invalid logo path' }
  }
  const supabase = await createClient()
  const { data: existing, error: readErr } = await supabase
    .from('clients').select('logo_url').eq('id', clientId).maybeSingle()
  if (readErr) return { error: readErr.message }
  if (!existing) return { error: 'Client not found' }

  const url = supabase.storage.from('client-logos').getPublicUrl(path).data.publicUrl
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from('clients').update({ logo_url: url }).eq('id', clientId)
  if (error) return { error: error.message }

  // Cleanup the replaced object (best-effort — a stray old file is harmless).
  // The path is DERIVED from the stored logo_url rather than validated on the
  // way in, and .remove() runs service-role, so scope it before deleting: the
  // only object this action may delete is one inside this client's own folder.
  const oldPath = (existing as { logo_url: string | null }).logo_url
    ? logoPathFromPublicUrl((existing as { logo_url: string | null }).logo_url!)
    : null
  if (oldPath && oldPath !== path && isPathUnderScope(oldPath, clientId)) {
    try {
      await createAdminClient().storage.from('client-logos').remove([oldPath])
    } catch { /* ignore */ }
  }
  revalidateLogoSurfaces()
  return { ok: true, url }
}

/** Clear a client's logo (monogram fallback takes over) and delete the object. */
export async function removeClientLogo(clientId: string): Promise<Result> {
  // `wrote` is set immediately before the update is issued: an exception after that point may follow a committed
  // update (response lost), so it is reported uncertain; one before it wrote nothing.
  let wrote = false
  try {
    const denied = await gateClientsEdit()
    if (denied) return denied
    const supabase = await createClient()
    const { data: existing, error: readErr } = await supabase
      .from('clients').select('logo_url').eq('id', clientId).maybeSingle()
    // A read wrote nothing: redact, no uncertain flag.
    if (readErr) return { error: userFacingDbError(readErr, 'Could not remove the logo — try again.') }
    if (!existing) return { error: 'Client not found' }

    wrote = true
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error, status } = await (supabase as any).from('clients').update({ logo_url: null }).eq('id', clientId)
    if (error) {
      return writeFailure(error, status, { verb: 'Remove', done: 'removed', refused: 'Could not remove the logo — try again.' })
    }

    // Same scoping as setClientLogo's cleanup — a derived path handed to a
    // service-role .remove() must be proved to live under this client's folder.
    const oldPath = (existing as { logo_url: string | null }).logo_url
      ? logoPathFromPublicUrl((existing as { logo_url: string | null }).logo_url!)
      : null
    if (oldPath && isPathUnderScope(oldPath, clientId)) {
      try {
        await createAdminClient().storage.from('client-logos').remove([oldPath])
      } catch { /* ignore */ }
    }
    revalidateLogoSurfaces()
    return { ok: true }
  } catch (e) {
    return thrownFailure(e, { verb: 'Remove', done: 'removed', wrote })
  }
}

/** Toggle consent to show the logo on public-facing pages. */
export async function setClientLogoPublic(clientId: string, isPublic: boolean): Promise<Result> {
  const denied = await gateClientsEdit()
  if (denied) return denied
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('clients').update({ logo_public: isPublic }).eq('id', clientId)
  if (error) return { error: error.message }
  revalidateLogoSurfaces()
  return { ok: true }
}

/** Set (or clear) the partner-since date. Expects YYYY-MM-DD or null. */
export async function setClientPartnerSince(clientId: string, date: string | null): Promise<Result> {
  const denied = await gateClientsEdit()
  if (denied) return denied
  if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: 'Invalid date' }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('clients').update({ partner_since: date }).eq('id', clientId)
  if (error) return { error: error.message }
  revalidateLogoSurfaces()
  return { ok: true }
}
