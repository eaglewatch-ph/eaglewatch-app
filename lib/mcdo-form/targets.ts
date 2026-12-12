// Form target addresses for the UIR → McDo auto-send (plan
// docs/superpowers/plans/2026-11-12-uir-mcdo-autosend.md, "The real McDo form is reachable
// only from Production"). Nothing here logs: form URLs and ids are never written anywhere.

import type { FormTargetConfig } from './types'

export const ALLOWED_FORM_HOSTS: readonly string[] = ['forms.office.com', 'forms.cloud.microsoft', 'forms.microsoft.com']

export type FormUrlError = 'invalid_url' | 'not_https' | 'host_not_allowed' | 'missing_id' | 'same_as_mcdo'

function parseUrl(url: string): URL | null {
  try {
    return new URL(url.trim())
  } catch {
    return null
  }
}

/** The `id` query parameter of a Forms response-page URL, or null. */
export function formIdFromUrl(url: string): string | null {
  const id = parseUrl(url)?.searchParams.get('id')?.trim()
  return id ? id : null
}

function checkFormsUrl(url: string): { ok: true; formId: string; formUrl: string } | { ok: false; error: FormUrlError } {
  const parsed = parseUrl(url)
  if (!parsed) return { ok: false, error: 'invalid_url' }
  if (parsed.protocol !== 'https:') return { ok: false, error: 'not_https' }
  if (!ALLOWED_FORM_HOSTS.includes(parsed.hostname)) return { ok: false, error: 'host_not_allowed' }
  const formId = parsed.searchParams.get('id')?.trim()
  if (!formId) return { ok: false, error: 'missing_id' }
  return { ok: true, formId, formUrl: parsed.toString() }
}

/**
 * The real McDo form, from env `MCDO_FORM_URL` (set only in Vercel Production). Null anywhere
 * else, or when the URL is missing or is not a Microsoft Forms URL.
 */
export function mcdoTargetConfig(): FormTargetConfig | null {
  if (process.env.VERCEL_ENV !== 'production') return null
  const raw = process.env.MCDO_FORM_URL
  if (!raw) return null
  const checked = checkFormsUrl(raw)
  if (!checked.ok) return null
  return { target: 'mcdo', formId: checked.formId, formUrl: checked.formUrl }
}

/**
 * Validate an EagleWatch-owned test form address: https, an allowed Forms host, an `id`
 * parameter, and never McDo's own form (ids compared case-insensitively, the safer way round).
 */
export function validateTestFormUrl(
  url: string,
  mcdoFormId: string | null,
): { ok: true; cfg: FormTargetConfig } | { ok: false; error: FormUrlError } {
  const checked = checkFormsUrl(url)
  if (!checked.ok) return checked
  if (mcdoFormId && checked.formId.toLowerCase() === mcdoFormId.trim().toLowerCase()) return { ok: false, error: 'same_as_mcdo' }
  return { ok: true, cfg: { target: 'test', formId: checked.formId, formUrl: checked.formUrl } }
}
