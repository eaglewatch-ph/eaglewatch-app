// types/training-auth.ts

export interface TrainingInvite {
  id: string
  employee_id: string
  channel: 'email' | 'sms'
  sent_to: string | null
  sent_at: string
  expires_at: string
  consumed_at: string | null
  invited_by: string | null
}

export interface KioskSession {
  id: string
  operator_user_id: string
  employee_id: string
  started_at: string
  ended_at: string | null
  exam_supervised: boolean
}

export type ActionResult<T = undefined> =
  | { ok: true; data?: T }
  | { ok: false; error: string }
