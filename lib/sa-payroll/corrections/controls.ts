// lib/sa-payroll/corrections/controls.ts  (SERVER-ONLY: the own-record lookup uses the service role)
//
// saId -> may this viewer Fix / Revert / Retry / Cancel for that SA? ONE rule for every page that draws those buttons (Corrections
// page, sound-off detail page, Open duties tab): admin tier + reports-admin EDIT + never the viewer's own record, through the
// pure correctionControlsVisible. The own-record lookup is a single service-role read for ALL the SAs; a viewer who could not
// pass anyway triggers no read, and if the lookup cannot run (no service-role env) or fails, every SA is false: the buttons
// fail closed (the actions re-check and would refuse anyway).
import 'server-only'
import { canEditSection, type AdminAccess } from '@/lib/admin-rbac/access'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'
import { correctionControlsVisible, CORRECTOR_SECTION } from './gate'

export async function loadCorrectionControls(access: AdminAccess | null, saIds: string[]): Promise<Record<string, boolean>> {
  const ids = [...new Set(saIds)]
  const out: Record<string, boolean> = {}
  if (ids.length === 0) return out
  const mayEdit = !!access && access.isAdmin && canEditSection(access, CORRECTOR_SECTION)
  const own = mayEdit && hasAdminClient() ? await loadOwnEmployeeIds(createAdminClient(), access!.userId) : ({ ok: false } as const)
  for (const saId of ids) out[saId] = correctionControlsVisible({ access, saId, own })
  return out
}
