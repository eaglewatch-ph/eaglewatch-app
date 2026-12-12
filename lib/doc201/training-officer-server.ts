// lib/doc201/training-officer-server.ts
// Service-role read of the training-officer settings (app_settings is admin-RLS, so a session client would quietly return []). Fail-soft like
// backlog-target-server.ts: any failure resolves to the directory contact, so a notice is never blocked by an unreadable setting.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { allTrainingOfficerKeys, DIRECTORY_TRAINING_OFFICER, resolveTrainingOfficer, type TrainingOfficer } from './training-officer'

export async function loadTrainingOfficer(): Promise<TrainingOfficer> {
  try {
    const sb = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (sb as any).from('app_settings').select('key, value').in('key', allTrainingOfficerKeys())
    if (error) {
      console.error('[doc201] loadTrainingOfficer', { error })
      return DIRECTORY_TRAINING_OFFICER
    }
    return resolveTrainingOfficer((data ?? []) as { key: string; value: string | null }[])
  } catch {
    return DIRECTORY_TRAINING_OFFICER
  }
}
