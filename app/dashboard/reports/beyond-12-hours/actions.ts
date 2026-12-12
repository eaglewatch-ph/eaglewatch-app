'use server'

import { throwSignedOut } from '@/lib/auth/signed-out'
import { createClient } from '@/lib/supabase/server'

// Guards no longer file this report: the supervisor files it for them (lib/beyond-12/actions.ts, one record in two stages).
// This export stays because a phone may still hold a queued item for the old 'beyond-12-hours' form, and the offline replay handler
// calls it by name: the refusal is what that item then shows. It never writes. (The old acknowledgeBeyond12Hours is gone: the two
// departments acknowledge through acknowledgeBeyond12.)

// authz-ok: retired — refuses every caller and writes nothing; only the signed-in check runs (a dead session throws, never redirects, #2034).
export async function submitBeyond12Hours(
  _prevState: { error?: string },
  _formData: FormData
): Promise<{ error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throwSignedOut()
  return { error: 'Guards no longer file this report. Tell your Supervisor or SIC — they file it in EagleWatch.' }
}
