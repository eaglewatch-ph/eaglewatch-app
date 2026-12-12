// lib/notifications/admin-email-body.ts
// Plain (non-'use server') module so it can be imported by both admin-notify.ts
// and the test-email builder. A 'use server' file may only export async fns.
//
// The line-by-line body renderer moved to ./email-body-lines so the supervisor
// twin can share it — it had the same run-on-paragraph bug this file fixed in
// #695, and the supervisor document-expiry digest was rendering as one
// paragraph as a result.
import 'server-only'
import type { AdminNotifyInput } from './admin-notify'
import { renderBodyLines, escapeHtml } from './email-body-lines'

export { escapeHtml }

export function renderAdminEmailBody(input: AdminNotifyInput, inboxUrl: string): string {
  return `
    <div style="font-family:system-ui,-apple-system,sans-serif; max-width:600px; margin:0 auto">
      <h2 style="margin:0 0 12px; font-size:18px">${escapeHtml(input.title)}</h2>
      <div style="margin:0 0 16px">${renderBodyLines(input.body)}</div>
      <p style="margin:24px 0">
        <a href="${inboxUrl}" style="background:#0f172a; color:#fff; padding:8px 14px; border-radius:6px; text-decoration:none; font-size:14px">
          Open admin inbox
        </a>
      </p>
      <p style="color:#94a3b8; font-size:12px">Eaglewatch · ${escapeHtml(input.type)}</p>
    </div>`;
}
