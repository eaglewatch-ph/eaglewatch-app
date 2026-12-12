// lib/sms/send.ts — SMS sender for Eaglewatch (Semaphore, the PH provider whose
// shape matches the existing sms_api_key / sms_sender_name settings).
//
// DORMANT BY DESIGN (spec §4 "SMS seam"): returns a no-op {ok:false} until the
// owner enables SMS and pastes an API key in Admin → Settings (app_settings
// keys sms_enabled / sms_api_key / sms_sender_name). No code change is needed to
// go live — fill the settings + set a recipient (website_leads.sms_recipient).
import 'server-only'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'

export type SendSmsResult = { ok: true } | { ok: false; error: string }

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
  if (!enabled) return { ok: false, error: 'SMS disabled (sms_enabled != true)' }
  if (!apiKey) return { ok: false, error: 'SMS provider not configured (sms_api_key missing)' }
  try {
    const res = await fetch(SEMAPHORE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apikey: apiKey, sendername: sender, number: args.to, message: args.body }),
    })
    if (!res.ok) {
      const t = await res.text()
      console.error('[sms] Semaphore error', res.status, t)
      return { ok: false, error: `Semaphore ${res.status}: ${t.slice(0, 160)}` }
    }
    return { ok: true }
  } catch (e) {
    const msg = (e as Error).message
    console.error('[sms] fetch failed', msg)
    return { ok: false, error: msg }
  }
}
