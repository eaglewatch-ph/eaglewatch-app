// lib/doc201/training-officer.ts
// Pure resolver for the training-officer contact the licence notices print ("Contact the training officer ... for assistance").
// The Admin Settings fields (app_settings keys below) override the directory contact in the Guard Guide
// (lib/guard-guide/contacts.ts, id `training-officer`), which is also the fallback when nothing is set or the read fails.
// Reader: training-officer-server.ts. No Supabase, no clock, no React.
import { CONTACTS } from '@/lib/guard-guide/contacts'

export type TrainingOfficer = { name: string | null; phone: string | null }

export const TRAINING_OFFICER_KEYS = {
  name: 'doc201_training_officer_name',
  phone: 'doc201_training_officer_phone',
} as const

export function allTrainingOfficerKeys(): string[] {
  return [TRAINING_OFFICER_KEYS.name, TRAINING_OFFICER_KEYS.phone]
}

/** The directory contact: no personal name (the entry is the office role), the number guards are told to call. */
export const DIRECTORY_TRAINING_OFFICER: TrainingOfficer = {
  name: null,
  phone: CONTACTS.find((c) => c.id === 'training-officer')?.phones[0]?.display ?? null,
}

function clean(v: string | null | undefined): string | null {
  const t = typeof v === 'string' ? v.trim() : ''
  return t === '' ? null : t
}

/** Each field falls back to the directory on its own: a name set without a number still shows the directory number. */
export function resolveTrainingOfficer(rows: { key: string; value: string | null }[] | null | undefined): TrainingOfficer {
  const byKey = new Map((rows ?? []).map((r) => [r.key, r.value]))
  return {
    name: clean(byKey.get(TRAINING_OFFICER_KEYS.name)) ?? DIRECTORY_TRAINING_OFFICER.name,
    phone: clean(byKey.get(TRAINING_OFFICER_KEYS.phone)) ?? DIRECTORY_TRAINING_OFFICER.phone,
  }
}
