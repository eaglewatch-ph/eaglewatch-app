// The checks every McDo UIR Stats tab repeats: the section view gate (the layout already requires it; kept here because this also
// yields the access), the service-role check (the loaders read through the admin client) and the edit right.
import { notFound } from 'next/navigation'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { hasAdminClient } from '@/lib/supabase/admin'

export type McdoPageGate = { ok: true; isAdmin: boolean; canEdit: boolean; canEditAttention: boolean } | { ok: false; unavailable: React.ReactNode }

export async function gateMcdoPage(): Promise<McdoPageGate> {
  const access = await getAdminAccess()
  if (!access || !canViewSection(access, 'reports-admin')) notFound()
  if (!hasAdminClient()) {
    return {
      ok: false,
      unavailable: (
        <div className={cn(WIDE_PAGE, 'py-6')}>
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">Service role not configured - McDo UIR Stats is unavailable.</div>
        </div>
      ),
    }
  }
  const canEdit = access.isAdmin && canEditSection(access, 'reports-admin')
  // The Overview attention list's row and bulk actions also need reports-sa edit (the server actions check both); without it the buttons would only throw.
  return { ok: true, isAdmin: access.isAdmin, canEdit, canEditAttention: canEdit && canEditSection(access, 'reports-sa') }
}
