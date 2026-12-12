// app/api/offline/picker-seed-scope/route.ts
//
// GET -> getPickerSeedScope() ({ accessibleDetachmentIds, canSeedEmployees }).
// Fetched by the field-role PickerCacheSeeder on every dashboard mount. A route
// handler, not a Server Action — see ../identity/route.ts.
import { getPickerSeedScope } from '@/lib/offline/picker-seed-scope'
import { json } from '@/lib/http/route-guard'

export const dynamic = 'force-dynamic'

// authz-ok: delegates to getPickerSeedScope (lib/offline/picker-seed-scope.ts), which calls requireSAScope (lib/dtr-scope.ts: session
//   required, admin tier/SA/supervisor only, else empty) and returns only the caller's own accessible detachment ids. Read-only GET.
export async function GET() {
  try {
    return json(await getPickerSeedScope())
  } catch (e) {
    console.error('[offline] picker-seed-scope route failed', e)
    return json({ error: 'Picker scope unavailable.' }, 500)
  }
}
