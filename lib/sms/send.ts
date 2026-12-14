// lib/sms/send.ts — SMS sender for Eaglewatch (Semaphore, the PH provider whose
// shape matches the existing sms_api_key / sms_sender_name settings).
//
// DORMANT BY DESIGN (spec §4 "SMS seam"): returns a no-op {ok:false} until the
// owner enables SMS and pastes an API key in Admin → Settings (app_settings
// keys sms_enabled / sms_api_key / sms_sender_name). No code change is needed to
// go live — fill the settings + set a recipient (website_leads.sms_recipient).
import 'server-only'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'

/** `not_sent`: the provider definitely did not accept the text, so a retry is safe.
 *  `unknown`: the request may have reached the provider (lost reply, 5xx), so a retry could text twice. */
export type SmsDelivery = 'not_sent' | 'unknown'
export type SendSmsResult = { ok: true } | { ok: false; error: string; delivery: SmsDelivery }

// undici's `TypeError: fetch failed` carries the underlying error as `cause.code`. Only errors raised while the
// connection was being set up (DNS, refused/unreachable, connect timeout, TLS certificate) prove nothing was sent.
const NOT_SENT_CAUSE_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID',
])

/** Classify a thrown fetch error: anything not clearly a connection-setup failure is `unknown`. */
export function smsFailureDelivery(e: unknown): SmsDelivery {
  const code = (e as { cause?: { code?: unknown } } | null)?.cause?.code
  return typeof code === 'string' && NOT_SENT_CAUSE_CODES.has(code) ? 'not_sent' : 'unknown'
}

const SEMAPHORE_URL = 'https://api.semaphore.co/api/v4/messages'

async function readSmsSettings(): Promise<{ enabled: boolean; apiKey: string; sender: string }> {
  if (!hasAdminClient()) return { enabled: false, apiKey: '', sender: 'EAGLEWATCH' }
  const admin = createAdminClient()
  const { data } = await (admin as any).from('app_settings').select('key, value')
    .in('key', ['sms_enabled', 'sms_api_key', 'sms_sender_name'])
  const map = new Map<string, string>((data ?? []).map((r: { key: string; value: string }) => [r.key, r.value]))
  return {
    enabled: map.get('sms_enabled') === 'true',
    apiKey: (map.get('sms_api_key') ?? '').trim(),
    sender: (map.get('sms_sender_name') || 'EAGLEWATCH').trim(),
  }
}

export async function sendSms(args: { to: string; body: string }): Promise<SendSmsResult> {
  const { enabled, apiKey, sender } = await readSmsSettings()
  if (!enabled) return { ok: false, error: 'SMS disabled (sms_enabled != true)', delivery: 'not_sent' }
  if (!apiKey) return { ok: false, error: 'SMS provider not configured (sms_api_key missing)', delivery: 'not_sent' }
  try {
    const res = await fetch(SEMAPHORE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apikey: apiKey, sendername: sender, number: args.to, message: args.body }),
    })
    if (!res.ok) {
      // Classify from the status first: only a 4xx is a definite refusal (a 3xx or 5xx proves nothing), and a
      // body that cannot be read must not change that.
      const delivery: SmsDelivery = res.status >= 400 && res.status < 500 ? 'not_sent' : 'unknown'
      const t = await res.text().catch(() => '')
      console.error('[sms] Semaphore error', res.status, t)
      return { ok: false, error: `Semaphore ${res.status}: ${t.slice(0, 160)}`, delivery }
    }
    return { ok: true }
  } catch (e) {
    const delivery = smsFailureDelivery(e)
    console.error('[sms] fetch failed', { error: e, delivery })
    return { ok: false, error: 'SMS request failed before a provider reply', delivery }
  }
}
