// scripts/guides/world/notifications.mjs
//
// The guide supervisor's inbox (supervisor_notifications, read by
// /dashboard/supervisors-portal/notifications): ten notifications across the
// last few days for the three guide detachments, five unread (blue dot, the
// bell and bottom-nav badge count them) and five read (faded). Every row uses a
// kind the supervisor registry knows, with the title and body the app's own
// writer produces (lib/awol/confirm-notify-content.ts, lib/movements/
// flag-notify-content.ts, the DAR deadline cron, the 201 backlog digest …) and
// a payload shaped so lib/notifications/supervisor-notification-href.ts
// resolves a real portal screen for the tap-through.
//
// Priorities are mixed on purpose so the left borders differ. The app's
// writers send high/medium/low to supervisors; the one critical row (the AWOL
// confirmation) is there because the inbox and the guide both describe the red
// critical border and the table's CHECK allows it. Times are "N hours ago"
// from the moment of seeding, so the "2h ago" labels read right on the day of
// capture. No guard-request or arrival sound-off rows: those go to other tables
// (personal notifications / admin inbox), never to this one.

import {
  DETACHMENTS, GUIDE_ADMIN, GUIDE_SUPERVISOR, addDays, displayName, guardsAt, guideId,
} from '../guide-world.mjs'

const hq = DETACHMENTS.harborview
const lake = DETACHMENTS.lakeside
const bay = DETACHMENTS.bayfront

const nid = (n) => guideId('b1a1', n)

// The guards the notifications talk about: ordinary roster people, so the
// names in the inbox match the roster, DAR and training figures.
const hv = guardsAt('harborview')
const bayGuards = guardsAt('bayfront')
const awolGuard = hv[7]
const flaggedGuard = hv[3]
const stuckGuard = bayGuards[1]

const ago = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString()

export function rows(today) {
  const yesterday = addDays(today, -1)
  const twoDaysAgo = addDays(today, -2)
  const base = { recipient_user_id: GUIDE_SUPERVISOR.userId, dismissed_at: null, email_sent_at: null }
  const mk = (n, hoursAgo, read, r) => ({
    ...base,
    id: nid(n),
    created_at: ago(hoursAgo),
    read_at: read ? ago(Math.max(0.1, hoursAgo - 3)) : null,
    ...r,
  })

  return [
    // 1 · critical · unread — the red border.
    mk(1, 0.6, false, {
      kind: 'awol_confirmed', priority: 'critical', detachment_id: hq.id,
      title: 'A guard at your detachment was confirmed AWOL',
      body: `${displayName(awolGuard.last, awolGuard.first, awolGuard.middle)} (${awolGuard.guardCode}) at ${hq.name} was confirmed AWOL by Deployment. `
        + 'The post is effectively vacated — please arrange a reliever or augmentation and update the roster.',
      payload: { guard_id: awolGuard.employeeId },
    }),
    // 2 · high · unread — the DAR deadline cron's own wording.
    mk(2, 2, false, {
      kind: 'dar.deadline_missed', priority: 'high', detachment_id: lake.id,
      title: 'DAR deadline missed',
      body: 'Today\'s Daily Activity Report was not submitted by the deadline. Please file it now.',
      payload: { detachment_id: lake.id, work_date: yesterday, mandatory: true },
    }),
    // 3 · high · unread — a movement the supervisor filed, flagged by an admin.
    mk(3, 5, false, {
      kind: 'movement_flagged', priority: 'high', detachment_id: hq.id,
      title: '⚠ Movement you filed was flagged',
      body: `${GUIDE_ADMIN.fullName} flagged the Assignment Order movement you filed for `
        + `${displayName(flaggedGuard.last, flaggedGuard.first, flaggedGuard.middle)} (${flaggedGuard.guardCode}). `
        + 'Reason: The effective date is earlier than the order date. Please correct it and re-file.',
      payload: { guard_id: flaggedGuard.employeeId, movement_type: 'assignment_order' },
    }),
    // 4 · high · unread — the training Nudge's wording.
    mk(4, 20, false, {
      kind: 'training.guard_stuck', priority: 'high', detachment_id: bay.id,
      title: 'Guard stuck in onboarding training',
      body: `${displayName(stuckGuard.last, stuckGuard.first, stuckGuard.middle)} has not completed required onboarding training. Please follow up.`,
      payload: { guard_id: stuckGuard.employeeId },
    }),
    // 5 · medium · unread — a 201 backlog digest, rendered as the structured card. Title and body are exactly what
    // buildSupervisorBacklogDigests (lib/doc201/backlog-digest.ts) builds for Harborview's expired rows in this world
    // (home.mjs DOCS + licences.mjs EXAMPLES.expired); scripts/__tests__/guide-world-backlog-digest.test.ts checks it. The
    // headline counts the licence row (5 documents); the bands list only the other documents; the licence row is the count line.
    mk(5, 27, false, {
      kind: 'doc201.expired_backlog_digest', priority: 'medium', detachment_id: hq.id,
      title: '3 guards with expired 201 documents (5 documents, oldest 42 days overdue)',
      body: [
        '— Under a year (3 guards) —',
        `${displayName(hv[14].last, hv[14].first, hv[14].middle)} — NBI, Barangay (2 documents) — worst 42 days overdue`,
        `${displayName(hv[20].last, hv[20].first, hv[20].middle)} — Drug Test — worst 19 days overdue`,
        `${displayName(hv[11].last, hv[11].first, hv[11].middle)} — Police — worst 6 days overdue`,
        'Licences: 1 expired — see the Licences list',
      ].join('\n'),
      payload: {},
    }),
    // 6 · high · read
    mk(6, 49, true, {
      kind: 'crosscheck.audit_pending', priority: 'high', detachment_id: hq.id,
      title: 'Crosscheck: discrepancies need your review',
      body: `Period ${addDays(today, -16)}–${addDays(today, -2)}. Please review and justify before the response deadline.`,
      payload: { period_start: addDays(today, -16), period_end: addDays(today, -2) },
    }),
    // 7 · medium · read
    mk(7, 52, true, {
      kind: 'post_proposal_reviewed', priority: 'medium', detachment_id: lake.id,
      title: `Post table approved · ${lake.name}`,
      body: 'It is now the live DAR roster.',
      payload: { detachment_id: lake.id, approved: true, reject_reason: null },
    }),
    // 8 · medium · read
    mk(8, 74, true, {
      kind: 'dar.late_submission', priority: 'medium', detachment_id: hq.id,
      title: `DAR submitted late · ${twoDaysAgo}`,
      body: 'Submitted past the deadline. Reason given: Network outage at the guardhouse until after the cut-off.',
      payload: { work_date: twoDaysAgo, detachment_id: hq.id, late_reason: 'Network outage at the guardhouse until after the cut-off.' },
    }),
    // 9 · medium · read
    mk(9, 79, true, {
      kind: 'doc201_renewal.decided', priority: 'medium', detachment_id: bay.id,
      title: `Renewal approved — ${displayName(bayGuards[3].last, bayGuards[3].first, bayGuards[3].middle)}`,
      body: `NBI Clearance renewal (new expiry ${addDays(today, 330)}) was verified and applied.`,
      payload: { outcome: 'approved' },
    }),
    // 10 · low · read — the faintest border.
    mk(10, 100, true, {
      kind: 'accessibility.overdue_digest', priority: 'low', detachment_id: hq.id,
      title: 'Guards overdue on accessibility reports',
      body: `${displayName(hv[5].last, hv[5].first, hv[5].middle)} and 2 other guards at ${hq.name} have not filed their accessibility report this cycle.`,
      payload: {},
    }),
  ]
}

export async function seed({ sb, run, today }) {
  await run('supervisor_notifications', sb.from('supervisor_notifications').upsert(rows(today), { onConflict: 'id' }))
}

export async function revert({ sb, run }) {
  const ids = Array.from({ length: 10 }, (_, i) => nid(i + 1))
  await run('supervisor_notifications', sb.from('supervisor_notifications').delete().in('id', ids))
}
