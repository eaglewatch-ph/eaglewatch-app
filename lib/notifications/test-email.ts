// lib/notifications/test-email.ts
// Build a faithful "test copy" of any registry kind: real template + sample data.
// Pure + synchronous (buildEmailContent and renderAdminEmailBody are DB-free).
import 'server-only'
import type { NotificationMetaRow } from './registry-types'
import { buildEmailContent, type EmailTemplatePayload, type EmailTemplateRequest } from './templates'
import { renderAdminEmailBody } from './admin-email-body'
import type { AdminNotifyInput } from './admin-notify'
import type { NotificationKind } from '@/lib/guard-requests/types'

/** Amber in-body banner marking a diagnostic test copy. Exported so other
 *  test-send actions (e.g. the discipline nudge test) share one source of truth. */
export const TEST_BANNER =
  '<div style="background:#fef3c7;color:#92400e;font-family:system-ui,sans-serif;font-size:12px;padding:8px 12px;margin:0 0 12px;border-radius:6px">' +
  'This is a <strong>test copy</strong> sent to you on request. No action is needed.</div>'

function sampleRequest(): EmailTemplateRequest {
  return {
    id: 'sample-request-id',
    request_type: 'vacation_leave',
    start_date: '2026-07-01',
    end_date: '2026-07-05',
    status: 'approved',
    guard_full_name: 'Juan dela Cruz (sample)',
    detachment_name: 'Greenbelt 5 (sample)',
    supervisor_full_name: 'Maria Santos (sample)',
    admin_note: 'Sample note for the test copy.',
  }
}

function samplePayload(): EmailTemplatePayload {
  return {
    event: 'test',
    voter_name: 'A co-guard (sample)',
    actor_name: 'An admin (sample)',
    actor_role: 'admin',
    movement_type: 'on_vacation_leave',
    request_type: 'swap_day_off',
  }
}

const PRIORITY_BY_SEVERITY: Record<string, AdminNotifyInput['priority']> = {
  critical: 'critical', high: 'high', medium: 'medium', low: 'low',
}

export function buildTestEmail(
  row: NotificationMetaRow,
  recipientUserId: string,
  appUrl: string,
): { subject: string; html: string } {
  const inboxUrl = `${appUrl}/dashboard/admin/notifications`
  let subject: string
  let html: string

  if (row.source === 'admin') {
    // Admin/digest kinds render from a title/body string (renderAdminEmailBody).
    const input: AdminNotifyInput = {
      type: row.key,
      priority: PRIORITY_BY_SEVERITY[row.severity] ?? 'medium',
      allFailed: 'queue', // required by the type; this input is only rendered, never sent
      title: row.label,
      body: row.description || `Sample "${row.label}" notification with example data (3 items).`,
    }
    subject = row.label
    html = renderAdminEmailBody(input, inboxUrl)
  } else {
    // personal / supervisor kinds render via buildEmailContent (generic fallback for unknowns).
    const c = buildEmailContent(
      row.key as NotificationKind, samplePayload(), sampleRequest(), inboxUrl, recipientUserId, appUrl,
    )
    subject = c.subject
    html = c.html
  }

  return { subject: `[TEST] ${subject}`, html: `${TEST_BANNER}${html}` }
}
