// lib/training/reopen.ts
import 'server-only'
import { logId } from '@/lib/uuid'

/**
 * A guard's own retake: open a fresh completion cycle for a (guard, module). The work is one database
 * transaction (reopen_training_module): retire the completed cycle, open the next one, reset the scoped
 * lesson progress and flip the curriculum enrollment back to in_progress. Acknowledgements are NOT reset
 * (a fresh signature is only required on a content_version bump). `admin` is a service-role client.
 * No-ops with an error if the module isn't currently completed for the guard.
 */
export async function reopenModule(
  admin: any, employeeId: string, moduleId: string,
  opts: { source: 'retake' | 'recert' },
): Promise<{ ok: true } | { ok: false; error: string }> {
  // The function answers NULL for a missing or unpublished module, else { reopened: <guards reopened>, replayed }.
  const { data, error } = await admin.rpc('reopen_training_module', {
    p_module_id: moduleId, p_source: opts.source, p_employee_id: employeeId,
  })
  if (error) {
    console.error('[reopenModule] reopen failed', { employeeId: logId(employeeId), moduleId: logId(moduleId), code: error.code })
    return { ok: false, error: 'Could not reopen the module. Please try again.' }
  }
  if (data === null) return { ok: false, error: 'Module not available.' }
  if (data.reopened === 0) return { ok: false, error: 'This module is not completed yet.' }
  return { ok: true }
}
