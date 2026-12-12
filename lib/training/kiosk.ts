import 'server-only'

export interface OpenKioskSession { id: string; employee_id: string; operator_user_id: string }

/** Returns the OPEN kiosk session iff it is owned by `callerUserId`, else null. `admin` is service-role. */
export async function resolveOpenKioskSession(
  admin: any, sessionId: string, callerUserId: string,
): Promise<OpenKioskSession | null> {
  const { data } = await admin.from('training_kiosk_sessions')
    .select('id, employee_id, operator_user_id, ended_at')
    .eq('id', sessionId).maybeSingle()
  if (!data || data.ended_at || data.operator_user_id !== callerUserId) return null
  return { id: data.id, employee_id: data.employee_id, operator_user_id: data.operator_user_id }
}
