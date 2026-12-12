import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { DDO_AUTOGEN_MAX_PER_RUN } from './automation'

export const DDO_DUE_DAY_KEY = 'ddo_due_day'
export const DDO_DUE_DAY_DEFAULT = 7

/** Pure: coerce a raw app_settings value to a valid day-of-month (1–31),
 *  falling back to the default for blank / non-numeric / out-of-range input. */
export function parseDueDay(raw: string | null | undefined): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return DDO_DUE_DAY_DEFAULT
  const rounded = Math.round(n)
  return rounded >= 1 && rounded <= 31 ? rounded : DDO_DUE_DAY_DEFAULT
}

/** Read the configured DDO grace cutoff day (default 7). */
export async function getDdoDueDay(supabase: SupabaseClient): Promise<number> {
  const { data } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', DDO_DUE_DAY_KEY)
    .maybeSingle()
  return parseDueDay(data?.value ?? null)
}

export const DDO_AUTOGEN_ENABLED_KEY = 'ddo_autogen_enabled'
export const DDO_AUTOGEN_DAY_KEY = 'ddo_autogen_day'
export const DDO_AUTOGEN_DAY_DEFAULT = 1

/** Pure: an app_settings boolean. Canonical storage is 'true'/'false', but a
 *  raw valueless checkbox can submit 'on' — accept it too (defense-in-depth). */
export function parseAutogenEnabled(raw: string | null | undefined): boolean {
  return raw === 'true' || raw === 'on'
}

/** Pure: coerce a raw app_settings value to a day-of-month (1–31), default 1. */
export function parseAutogenDay(raw: string | null | undefined): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return DDO_AUTOGEN_DAY_DEFAULT
  const rounded = Math.round(n)
  return rounded >= 1 && rounded <= 31 ? rounded : DDO_AUTOGEN_DAY_DEFAULT
}

/** Read the autogen config (enabled flag + day-of-month). One round-trip. */
export async function getDdoAutogenSettings(
  supabase: SupabaseClient,
): Promise<{ enabled: boolean; day: number }> {
  const { data } = await (supabase as any)
    .from('app_settings')
    .select('key, value')
    .in('key', [DDO_AUTOGEN_ENABLED_KEY, DDO_AUTOGEN_DAY_KEY])
  const map = new Map<string, string>((data ?? []).map((r: any) => [r.key, r.value]))
  return {
    enabled: parseAutogenEnabled(map.get(DDO_AUTOGEN_ENABLED_KEY) ?? null),
    day: parseAutogenDay(map.get(DDO_AUTOGEN_DAY_KEY) ?? null),
  }
}

export const DDO_EMAIL_PAUSED_KEY = 'ddo_email_paused'

/** Pure: an app_settings boolean for the global DDO-email pause switch.
 *  Canonical storage is 'true'/'false'; accept the raw checkbox 'on' too. */
export function parseEmailPaused(raw: string | null | undefined): boolean {
  return raw === 'true' || raw === 'on'
}

/** Read the global "pause all DDO emails" switch (default false = not paused). */
export async function isDdoEmailPaused(supabase: SupabaseClient): Promise<boolean> {
  const { data } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', DDO_EMAIL_PAUSED_KEY)
    .maybeSingle()
  return parseEmailPaused(data?.value ?? null)
}

export const DDO_REMINDER_DAY_KEY = 'ddo_reminder_day'

/** Pure: the post-cutoff second-reminder day. 0 = disabled (the default);
 *  1–31 selects the day. Unlike parseDueDay/parseAutogenDay, 0 is valid here. */
export function parseReminderDay(raw: string | null | undefined): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return 0
  const rounded = Math.round(n)
  return rounded >= 1 && rounded <= 31 ? rounded : 0
}

/** Read the configured second-reminder day (0 = off). */
export async function getDdoReminderDay(supabase: SupabaseClient): Promise<number> {
  const { data } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', DDO_REMINDER_DAY_KEY)
    .maybeSingle()
  return parseReminderDay(data?.value ?? null)
}

export const DDO_AUTOGEN_MAX_PER_RUN_KEY = 'ddo_autogen_max_per_run'
/** Default per-run autogen cap (mirrors the automation fallback). */
export const DDO_AUTOGEN_MAX_DEFAULT = DDO_AUTOGEN_MAX_PER_RUN // 150

/** Pure: coerce a raw app_settings value to a per-run cap (1–1000), default 150. */
export function parseAutogenMax(raw: string | null | undefined): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return DDO_AUTOGEN_MAX_DEFAULT
  const rounded = Math.round(n)
  return rounded >= 1 && rounded <= 1000 ? rounded : DDO_AUTOGEN_MAX_DEFAULT
}

/** Read the configured per-run autogen cap (default 150). */
export async function getDdoAutogenMax(supabase: SupabaseClient): Promise<number> {
  const { data } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', DDO_AUTOGEN_MAX_PER_RUN_KEY)
    .maybeSingle()
  return parseAutogenMax(data?.value ?? null)
}

export const DDO_AUTO_EMAIL_ENABLED_KEY = 'ddo_auto_email_enabled'

/** Pure: global master for cadence auto-email. Canonical 'true'/'false'; accept
 *  the raw checkbox 'on' too (mirrors parseAutogenEnabled). */
export function parseAutoEmailMaster(raw: string | null | undefined): boolean {
  return raw === 'true' || raw === 'on'
}

/** Read the global "auto-email DDOs on a per-client schedule" master (default false). */
export async function getDdoAutoEmailMaster(supabase: SupabaseClient): Promise<boolean> {
  const { data } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', DDO_AUTO_EMAIL_ENABLED_KEY)
    .maybeSingle()
  return parseAutoEmailMaster(data?.value ?? null)
}

export const DDO_SHOW_CUSTODIAN_KEY = 'ddo_show_custodian_signature'
export const DDO_SHOW_ADMIN_OFFICER_KEY = 'ddo_show_admin_officer_signature'

/** Pure: a signatory-visibility boolean. DEFAULT TRUE (shown) — only an explicit
 *  'false' hides the block; unset / blank / 'true' / raw-checkbox 'on' all show it.
 *  (Inverse default of the other DDO booleans, which default off.) */
export function parseSignatoryVisible(raw: string | null | undefined): boolean {
  return raw !== 'false'
}

export type DdoSignatoryVisibility = { showCustodian: boolean; showAdminOfficer: boolean }

/** Read which additional signatories (Firearms Custodian / Admin Officer) print
 *  on the DDO. Both default to shown; only an explicit 'false' hides one. One
 *  round-trip. This is a RENDER-TIME switch — it applies to every DDO print/PDF
 *  immediately (the roster/firearms stay frozen in each snapshot; only the
 *  agency signatory *display* is live). */
export async function getDdoSignatoryVisibility(
  supabase: SupabaseClient,
): Promise<DdoSignatoryVisibility> {
  const { data } = await (supabase as any)
    .from('app_settings')
    .select('key, value')
    .in('key', [DDO_SHOW_CUSTODIAN_KEY, DDO_SHOW_ADMIN_OFFICER_KEY])
  const map = new Map<string, string>((data ?? []).map((r: any) => [r.key, r.value]))
  return {
    showCustodian: parseSignatoryVisible(map.get(DDO_SHOW_CUSTODIAN_KEY) ?? null),
    showAdminOfficer: parseSignatoryVisible(map.get(DDO_SHOW_ADMIN_OFFICER_KEY) ?? null),
  }
}

export const DDO_EMAIL_MAX_PER_RUN_KEY = 'ddo_email_max_per_run'
export const DDO_EMAIL_MAX_DEFAULT = 150

/** Pure: coerce a raw app_settings value to a per-run cadence cap (1-1000), default 150. */
export function parseEmailMax(raw: string | null | undefined): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return DDO_EMAIL_MAX_DEFAULT
  const rounded = Math.round(n)
  return rounded >= 1 && rounded <= 1000 ? rounded : DDO_EMAIL_MAX_DEFAULT
}

/** Read the configured per-run cadence cap (default 150). */
export async function getDdoEmailMax(supabase: SupabaseClient): Promise<number> {
  const { data } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', DDO_EMAIL_MAX_PER_RUN_KEY)
    .maybeSingle()
  return parseEmailMax(data?.value ?? null)
}
