// lib/training/settings.ts
export type TrainingGateMode = 'off' | 'soft' | 'hard'
export const TRAINING_GATE_MODE_DEFAULT: TrainingGateMode = 'soft'

export interface TrainingDashboardSettings {
  stuckThresholdDays: number
  softDeadlineDays: number
  gateMode: TrainingGateMode
  recertSweepMaxPerRun: number
  stuckSweepMaxPerRun: number
  refresherDueSoonDays: number
  retroEnforcementMode: TrainingGateMode
  retroGraceDays: number
  retroScheduledHardAt: string | null
}
export const TRAINING_SETTINGS_DEFAULTS: TrainingDashboardSettings = {
  stuckThresholdDays: 7,
  softDeadlineDays: 14,
  gateMode: TRAINING_GATE_MODE_DEFAULT,
  recertSweepMaxPerRun: 500,
  stuckSweepMaxPerRun: 200,
  refresherDueSoonDays: 14,
  retroEnforcementMode: TRAINING_GATE_MODE_DEFAULT,
  retroGraceDays: 14,
  retroScheduledHardAt: null,
}

/** Default + bounds for the tunable "due soon" window (days before a refresher's due date
 *  that it starts showing as due_soon). Kept next to the setting so the reader, the parser,
 *  and the admin action all clamp identically. */
export const REFRESHER_DUE_SOON_DAYS_DEFAULT = 14
export const REFRESHER_DUE_SOON_DAYS_MIN = 1
export const REFRESHER_DUE_SOON_DAYS_MAX = 365
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

export function parseTrainingSettings(rows: { key: string; value: string }[]): TrainingDashboardSettings {
  const map = new Map(rows.map((r) => [r.key, r.value]))
  const num = (k: string, dflt: number) => {
    const v = Number.parseInt(map.get(k) ?? '', 10)
    return Number.isFinite(v) ? v : dflt
  }
  const rawMode = map.get('training.gate_mode')
  const gateMode: TrainingGateMode =
    rawMode === 'off' || rawMode === 'soft' || rawMode === 'hard'
      ? rawMode
      : TRAINING_GATE_MODE_DEFAULT

  const rawRetro = map.get('training.retro_enforcement_mode')
  const retroEnforcementMode: TrainingGateMode =
    rawRetro === 'off' || rawRetro === 'soft' || rawRetro === 'hard' ? rawRetro : TRAINING_GATE_MODE_DEFAULT

  const rawSched = map.get('training.retro_enforcement_scheduled_hard_at')

  return {
    stuckThresholdDays: clamp(num('training.stuck_threshold_days', 7), 1, 365),
    softDeadlineDays: clamp(num('training.soft_deadline_days', 14), 1, 365),
    gateMode,
    recertSweepMaxPerRun: clamp(num('training.refresher_sweep_max_per_run', 500), 1, 100000),
    // 0 disables the cap (see capHits). Upper bound is generous — the point is
    // to stop a first-backfill run from blasting four figures of notifications
    // in one go, not to ration steady-state alerting.
    stuckSweepMaxPerRun: clamp(num('training.stuck_sweep_max_per_run', 200), 0, 100000),
    refresherDueSoonDays: clamp(
      num('training.refresher_due_soon_days', REFRESHER_DUE_SOON_DAYS_DEFAULT),
      REFRESHER_DUE_SOON_DAYS_MIN, REFRESHER_DUE_SOON_DAYS_MAX,
    ),
    retroEnforcementMode,
    retroGraceDays: clamp(num('training.retro_grace_days', 14), 0, 365),
    retroScheduledHardAt: rawSched && rawSched.trim() ? rawSched : null,
  }
}

const readSettingRows = (sb: any) => sb
  .from('app_settings')
  .select('key,value')
  .in('key', ['training.stuck_threshold_days', 'training.soft_deadline_days', 'training.gate_mode', 'training.refresher_sweep_max_per_run', 'training.stuck_sweep_max_per_run', 'training.refresher_due_soon_days', 'training.retro_enforcement_mode', 'training.retro_grace_days', 'training.retro_enforcement_scheduled_hard_at'])

/** A read that does not load falls back to the defaults: right for the gate and the sweeps. */
export async function getTrainingDashboardSettings(sb: any): Promise<TrainingDashboardSettings> {
  const { data } = await readSettingRows(sb)
  return parseTrainingSettings((data ?? []) as { key: string; value: string }[])
}

/** For a screen that reports states: a read that does not load THROWS, because the default 7 / 14 days would show wrong Overdue rows. */
export async function getTrainingDashboardSettingsStrict(sb: any): Promise<TrainingDashboardSettings> {
  const { data, error, status } = await readSettingRows(sb)
  // An error-less status 0 reply is a network failure, not an empty table.
  if (error || status === 0) throw new Error('The training settings did not load', { cause: error })
  return parseTrainingSettings((data ?? []) as { key: string; value: string }[])
}

const readDueSoonRow = (sb: any) => sb.from('app_settings').select('value').eq('key', 'training.refresher_due_soon_days').maybeSingle()

export function parseDueSoonDays(value: unknown): number {
  const v = Number.parseInt((value ?? '') as string, 10)
  return Number.isFinite(v)
    ? clamp(v, REFRESHER_DUE_SOON_DAYS_MIN, REFRESHER_DUE_SOON_DAYS_MAX)
    : REFRESHER_DUE_SOON_DAYS_DEFAULT
}

/** Focused reader for the tunable "due soon" window — reads just the one key so hot paths
 *  (per-employee profile chip, expiring-files badges) don't over-fetch the whole settings
 *  bundle. Falls back to the default (clamped) when unset/invalid. */
export async function getRefresherDueSoonDays(sb: any): Promise<number> {
  const { data } = await readDueSoonRow(sb)
  return parseDueSoonDays(data?.value)
}

/** The window as stored, null when unset. A read that does not load THROWS. */
export async function readRefresherDueSoonValueStrict(sb: any): Promise<string | null> {
  const { data, error, status } = await readDueSoonRow(sb)
  // An error-less status 0 reply is a network failure, not an unset value.
  if (error || status === 0) throw new Error('The due-soon window did not load', { cause: error })
  return data?.value ?? null
}

/** For a screen that lists states: a read that does not load THROWS, because the default window would show wrong Due soon rows. */
export async function getRefresherDueSoonDaysStrict(sb: any): Promise<number> {
  return parseDueSoonDays(await readRefresherDueSoonValueStrict(sb))
}
