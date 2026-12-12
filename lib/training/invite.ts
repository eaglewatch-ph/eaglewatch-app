// lib/training/invite.ts
import { createHash, randomBytes } from 'crypto'

/** A long, URL-safe, cryptographically-random invite token (raw — emailed, never stored). */
export function generateInviteToken(): string {
  return randomBytes(32).toString('base64url')
}

/** sha256 hex of the raw token. Only the hash is stored in training_invites.token_hash. */
export function hashInviteToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}

/** Absolute base URL for links we EMAIL to guards.
 *
 *  Falls back to PRODUCTION, matching every other absolute-URL site in this
 *  repo (lib/notifications/*, lib/movements/notifications.ts,
 *  lib/guard-requests/notifications.ts, the cron routes, …). It must NOT fall
 *  back to localhost: `NEXT_PUBLIC_APP_URL` is flagged *sensitive* on Vercel,
 *  so it cannot be read back with `vercel env pull` / `vercel env run` to
 *  confirm it is set. A localhost default therefore fails INVISIBLY — the
 *  invite send still reports `sent`, the row and the Resend message id both
 *  exist, and only the guard ever discovers the link is dead. The two invite
 *  email paths were the only sites in the repo carrying that default.
 *
 *  Trailing slash is trimmed so `${base}/auth/…` can never become `//auth/…`
 *  (same guard as lib/training/stuck-sweep.ts). */
export function inviteAppUrl(): string {
  return (
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.APP_URL ||
    'https://ewiapp.eaglewatch.ph'
  ).replace(/\/+$/, '')
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

export interface TrainingInviteEmailInput {
  guardName: string
  /** Mint-on-click landing URL (/auth/training-invite?invite=…) — the emailed
   *  link carries only OUR invite token; the Supabase magic link is generated
   *  fresh when the guard clicks, so the invite can outlive the 24h OTP cap. */
  inviteUrl: string
  /** Fallback: /auth/training-code?invite=… — page can email a one-time code. */
  codeEntryUrl: string
  expiresDays: number
}

/** Branded, Gmail-safe (inline-styled) invite email. Mint-on-click link primary;
 *  the training-code page (request a fresh 6-digit code) as fallback. */
export function buildTrainingInviteEmailHtml(input: TrainingInviteEmailInput): string {
  const name = escapeHtml(input.guardName)
  const link = escapeHtml(input.inviteUrl)
  const codeUrl = escapeHtml(input.codeEntryUrl)
  const days = escapeHtml(String(input.expiresDays))
  return `<!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:'Source Sans 3',Arial,sans-serif;color:#0f172a">
  <div style="max-width:480px;margin:0 auto;padding:24px">
    <div style="background:#ffffff;border-radius:12px;padding:28px">
      <h1 style="font-size:20px;margin:0 0 8px;color:#4F46E5">Your Eaglewatch guard portal is ready</h1>
      <p style="font-size:15px;line-height:1.5;margin:0 0 20px">Hi ${name}, your personal Eaglewatch account is set up. Activate it to start your training modules and access your records — right from your phone, no password needed.</p>
      <a href="${link}" style="display:inline-block;background:#4F46E5;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:8px;font-size:15px">Activate my account</a>
      <p style="font-size:13px;line-height:1.5;color:#475569;margin:22px 0 4px">Button not working? Copy this link into your browser:</p>
      <p style="font-size:12px;line-height:1.5;margin:0 0 12px;word-break:break-all"><a href="${link}" style="color:#4F46E5">${link}</a></p>
      <p style="font-size:13px;line-height:1.5;color:#475569;margin:0">Prefer a code? Request a one-time sign-in code at <a href="${codeUrl}" style="color:#4F46E5">${codeUrl}</a>.</p>
      <p style="font-size:12px;color:#94a3b8;margin:24px 0 0">This link expires in ${days} days and can be used once. If you didn't expect this, you can ignore it.</p>
    </div>
  </div></body></html>`
}

export interface TrainingCodeEmailInput {
  guardName: string
  otpCode: string
  codeEntryUrl: string
}

/** Small follow-up email carrying a fresh 6-digit sign-in code (requested from
 *  the training-code page). The code is a Supabase email OTP — valid 24h. */
export function buildTrainingCodeEmailHtml(input: TrainingCodeEmailInput): string {
  const name = escapeHtml(input.guardName)
  const otp = escapeHtml(input.otpCode)
  const codeUrl = escapeHtml(input.codeEntryUrl)
  return `<!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:'Source Sans 3',Arial,sans-serif;color:#0f172a">
  <div style="max-width:480px;margin:0 auto;padding:24px">
    <div style="background:#ffffff;border-radius:12px;padding:28px">
      <h1 style="font-size:20px;margin:0 0 8px;color:#4F46E5">Your Eaglewatch sign-in code</h1>
      <p style="font-size:15px;line-height:1.5;margin:0 0 16px">Hi ${name}, enter this code at <a href="${codeUrl}" style="color:#4F46E5">${codeUrl}</a> together with this email address:</p>
      <p style="font-size:26px;letter-spacing:4px;font-weight:700;margin:0;color:#0f172a">${otp}</p>
      <p style="font-size:12px;color:#94a3b8;margin:24px 0 0">The code expires in 24 hours. If you didn't request it, you can ignore this email.</p>
    </div>
  </div></body></html>`
}
