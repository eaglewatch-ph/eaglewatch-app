// lib/notifications/supervisor-email-body.ts
// Plain (non-'use server') module so it can be imported by both
// supervisor-notify.ts and any future test-email builder. Mirrors
// admin-email-body.ts, pointing at the supervisor inbox instead.
//
// Body rendering goes through the shared renderBodyLines. It previously dumped
// the whole body into a single <p>, so every multi-line supervisor digest
// collapsed into one run-on paragraph — the exact bug #695 fixed on the admin
// side but never carried across. The live document-expiry supervisor digest has
// been rendering that way ever since; the guard-fatigue digest would have too.
import 'server-only'
import type { SupervisorNotifyInput } from './supervisor-notify'
import { renderBodyLines, escapeHtml } from './email-body-lines'

export function renderSupervisorEmailBody(input: SupervisorNotifyInput, inboxUrl: string, opts: { appUrl?: string } = {}): string {
  return `
    <div style="font-family:system-ui,-apple-system,sans-serif; max-width:600px; margin:0 auto">
      <h2 style="margin:0 0 8px; font-size:18px">${escapeHtml(input.title)}</h2>
      <div style="margin:0 0 16px">${renderBodyLines(input.body, { appUrl: opts.appUrl })}</div>
      <p style="margin:24px 0">
        <a href="${inboxUrl}" style="background:#0f172a; color:#fff; padding:8px 14px; border-radius:6px; text-decoration:none; font-size:14px">
          Open supervisor inbox
        </a>
      </p>
      <p style="color:#94a3b8; font-size:12px">Eaglewatch · ${escapeHtml(input.type)}</p>
    </div>`;
}
