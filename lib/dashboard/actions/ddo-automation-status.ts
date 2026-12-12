'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getDdoAutogenSettings, getDdoReminderDay, getDdoAutoEmailMaster } from '@/lib/ddo/settings'
import { buildAutomationStatusLines, type AutomationStatusLines } from '@/lib/ddo/automation-status'

const RUN_KEY = 'ddo.autogen.last_run_date'
const FIRED_KEY = 'ddo.overdue_digest.last_fired_date'
const REMINDER_KEY = 'ddo.overdue_digest.last_reminder_date'
const HEARTBEAT_KEY = 'ddo.automation.last_cron_at'
const DIGEST_COUNT_KEY = 'ddo.overdue_digest.last_count'
const REMINDER_COUNT_KEY = 'ddo.overdue_digest.last_reminder_count'

export type DdoAutomationStatusData = AutomationStatusLines & { heroNum: number; asOfMs: number }

export async function getDdoAutomationStatus(): Promise<DdoAutomationStatusData> {
  await requireAdmin()
  const supabase = await createClient()
  const sb = supabase as any
  const today = getRequestTodayPHT()

  const [{ enabled, day: autogenDay }, reminderDay, autoEmailMaster, cursorRes, runRes] = await Promise.all([
    getDdoAutogenSettings(supabase),
    getDdoReminderDay(supabase),
    getDdoAutoEmailMaster(supabase),
    sb.from('app_settings').select('key, value')
      .in('key', [RUN_KEY, FIRED_KEY, REMINDER_KEY, HEARTBEAT_KEY, DIGEST_COUNT_KEY, REMINDER_COUNT_KEY]),
    sb.from('ddo_bulk_runs')
      .select('generated_count, skipped_count, failed_count, created_at')
      .eq('run_type', 'cron').order('created_at', { ascending: false }).limit(1).maybeSingle(),
  ])
  const cur = new Map<string, string>((cursorRes.data ?? []).map((r: any) => [r.key, r.value]))
  const run = runRes.data
    ? {
        generated: runRes.data.generated_count ?? 0,
        skipped: runRes.data.skipped_count ?? 0,
        failed: runRes.data.failed_count ?? 0,
        createdAt: runRes.data.created_at as string,
      }
    : null

  const now = Date.now()
  const lines = buildAutomationStatusLines({
    today,
    autoEmailMaster,
    autogenEnabled: enabled,
    autogenDay,
    lastRunDate: cur.get(RUN_KEY) || null,
    lastCronAt: cur.get(HEARTBEAT_KEY) || null,
    reminderDay,
    lastFiredDate: cur.get(FIRED_KEY) || null,
    lastReminderDate: cur.get(REMINDER_KEY) || null,
    digestCount: cur.has(DIGEST_COUNT_KEY) ? Number(cur.get(DIGEST_COUNT_KEY)) : null,
    reminderCount: cur.has(REMINDER_COUNT_KEY) ? Number(cur.get(REMINDER_COUNT_KEY)) : null,
    lastCronRun: run,
    nowMs: now,
  })

  return { ...lines, heroNum: run?.generated ?? 0, asOfMs: now }
}
