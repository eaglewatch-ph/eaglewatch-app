// lib/notifications/admin-notify.ts
//
// NOT a 'use server' module, deliberately. This is an internal fan-out helper
// called by other server actions and by cron — never by a client. It used to
// carry the directive, which compiled `notifyAdmins` into its own POST endpoint
// with a stable id, callable by anyone holding a session. It has no auth check
// of its own (none of these helpers do), and its `audienceOverride` parameter is
// honoured in place of the registry audience with no check that the caller may
// override it — so `{ t: 'specific_users', ids: [<any profile uuid>] }` resolved
// to that user and sent them a REAL email from Eagle Watch's sending identity
// with an attacker-authored subject and body. Unregistered `type` values fall
// back to `{ enabled: true, channels: ['in_app'], audience: [] }`, so the in-app
// broadcast fired unconditionally too.
//
// `server-only` is what keeps that from coming back: importing this from a
// client component is now a build error rather than a silent new endpoint. All
// 62 existing importers are server modules, so nothing else changes.
// Found by scripts/check-action-authz.mjs; see .github/workflows/README.md.
import 'server-only';
import { randomUUID } from 'node:crypto';

import { createAdminClient } from '@/lib/supabase/admin';
import { sendEmail, type SendEmailArgs, type SendEmailResult } from './email';
import { enqueueEmailRetryOutcome, recipientsAlreadyQueued } from './email-retry';
import { logEmailSend } from './email-log';
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log';
import { getNotificationMeta, getNotificationMetaStrict } from './registry';
import { planAudience } from './audience';
import { resolveAudience, type AudienceContext } from './resolve-audience';
import { renderAdminEmailBody } from './admin-email-body';
import { effectiveChannels } from './channels';
import { fanoutCapExceeded, logCappedBlast } from './fanout-cap';
import { kindOptedOut } from './kind-opt-out';
import { notificationIdempotencyKey } from './idempotency';
import type { AudienceTarget, NotificationMetaRow } from './registry-types';

/** A cron-health alert episode: the persisted alert state and last-alert stamp the notice was sent for. */
export type CronEpisode = { state: string; lastAlertAt: string };

export type AdminNotifyInput = {
  type: string;
  priority: 'critical' | 'high' | 'medium' | 'low';
  detachmentId?: string;
  resourceType?: string;
  resourceId?: string;
  title: string;
  body: string;
  payload?: Record<string, unknown>;
  /** Optional subtractive channel restriction (e.g. ['in_app'] to suppress the
   *  email copy while keeping the in-app broadcast). Intersected with the
   *  registry's channels — can never add a channel the registry forbids. */
  restrictChannels?: ('in_app' | 'email')[];
  /** Optional per-call audience, used IN PLACE OF the registry's `meta.audience`
   *  (after the `meta.enabled` gate). Still resolved via planAudience/resolveAudience,
   *  and only the email branch is scoped by it (the in-app row is a broadcast).
   *  Omit ⇒ registry default. Used by the cron-health per-cron audience overrides. */
  audienceOverride?: AudienceTarget[];
  /** The app_settings key the `audienceOverride` preset was read from (the cron-health watchdog). Kept on a queued email copy so the email-retry cron
   *  re-reads that setting and follows a preset switch made after the failure, as the watchdog does at each dispatch. */
  audienceKey?: string;
  /** The cron-health episode this alert belongs to (the watchdog: the alert state and `lastAlertAt` it persists for the pass). Kept on a queued email
   *  copy so the email-retry cron drops it once the job recovered or a newer episode began (#3165). Needs `audienceKey` (the cron's setting namespace). */
  episode?: CronEpisode;
  /** For callers that hold a once-per-window claim: read the registry strictly. A failed read THROWS (no last-good copy, no
   *  in-app-only default) so the caller can give its claim back and report the failure, instead of a silent partial send. */
  strictRegistry?: boolean;
  /** For a windowed notice whose caller may retry the same window (a cadence-gated digest that gives its slot back, #1953):
   *  a stable base such as `<kind>:<ISO week or day>`. Each recipient's email then carries the provider Idempotency-Key
   *  `<base>:<recipient id>:<payload hash>` (see idempotency.ts), so an identical retry is delivered once even when the first
   *  attempt's response was lost and the slot was released (#1995). The payload hash keeps a changed retry from being rejected
   *  (a lost notice): it gets a new key and may duplicate. Omit for one-shot notices (no key, today's behaviour). */
  idempotencyBase?: string;
  /** REQUIRED: what happens when EVERY recipient's email send failed (#3107; owner decision 2026-12-07).
   *  - 'queue': a one-shot notice with no whole-notice retry. Each failed recipient is parked for the email-retry cron exactly as in a partial
   *    success, and the email leg then counts as handled (emailSent true): the queue owns delivery.
   *  - 'caller-retries': the caller itself re-sends the whole notice when emailSent is false (a cadence digest that releases its slot, a cursor
   *    that does not advance). Nothing is queued: a queued copy as well would reach a recipient twice.
   *  A partial success queues its failed recipients in both modes. Pick 'caller-retries' only after reading that the caller really re-sends;
   *  when unsure, 'queue'. */
  allFailed: 'queue' | 'caller-retries';
  /** Local epoch ms every recipient's email must end by (a cron route's limit minus a margin); passed to each sendEmail as `notAfter`.
   *  A send cut by it is an ordinary unsuccessful one, so `allFailed` decides what happens next. Omit for the default send bounds. */
  notAfter?: number;
};

/** What notifyAdmins did for the in-app leg. Existing callers ignore it; cron
 *  jobs that advance a cursor on delivery use it to detect a dropped insert
 *  (insertNotificationRow logs + returns null rather than throwing).
 *  `inAppExpected` = the in_app channel was in effect for this call (false when
 *  the registry kind is disabled or the channel was restricted away).
 *  `skipped: 'disabled'` is set ONLY when the registry kind is switched off and nothing at all
 *  was delivered; callers that claim a once-per-window slot before sending use it to give the
 *  slot back instead of inferring "disabled" from inAppExpected.
 *  `emailSent` = the email provider accepted at least one email in THIS call. False when nothing went out: kind disabled, email channel
 *  not in effect, 0 recipients resolved, every recipient lacked an address or opted out, the fan-out cap suppressed the blast, or every
 *  send failed under `allFailed: 'caller-retries'` (under 'queue' the failed sends are parked for the email-retry cron and this is true). A caller holding a once-per-window EMAIL slot (digest cadence) gives it back on false so a retry can still email; see
 *  releaseCadenceWhenNoEmail. Not set when notifyAdmins THROWS (then nobody can tell whether an email left).
 *  `emailFailed` (set only when true) = the email channel was in effect and its leg failed with nobody holding the email: the recipient / role lookup
 *  failed, OR at least one send was attempted, none was accepted, at least one failed for real (not suppressed or held) and the email-retry queue holds
 *  no copy (not queued: a failed or skipped insert, quota, or `allFailed: 'caller-retries'`). "Nobody to email" (0 recipients, everyone opted out or
 *  without an address, the fan-out cap), a suppressed or held send (throttle, pause, daily reserve, the email feature flag switched off: dropped on purpose) and a disabled kind are NOT
 *  failures. A cursor-advancing caller of an EMAIL-ONLY kind (no in-app row to check) reads it through adminNoticeDelivered (notice-delivered.ts). */
export type AdminNotifyResult = { inAppExpected: boolean; inAppRowId: string | null; skipped?: 'disabled'; emailSent: boolean; emailFailed?: boolean };

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph';

/** The legacy pool a `retain` audience emails (notifyByRoles). One constant for the sender and the email-retry cron's re-check. */
// admin-literal-ok: kept for the admin-role retirement's R2 recipient-parity step (owner ruling 2026-10-08)
const LEGACY_ADMIN_POOL = ['admin'];

/** What a queued admin email keeps so the email-retry cron can re-run the dispatcher's own audience decision: the per-call override and the
 *  exact resolution context notifyAdmins used (stored on email_retry_queue.audience_context). */
export type AdminAudienceContext = { audienceOverride?: AudienceTarget[]; audienceKey?: string; episode?: CronEpisode; ctx: AudienceContext };

/** The plan notifyAdmins emails by: the per-call override in place of the registry audience. Shared with the email-retry cron. */
function adminAudiencePlan(audience: AudienceTarget[], audienceOverride?: AudienceTarget[]) {
  return planAudience(audienceOverride ?? audience);
}

/** Is `personId` among the people notifyAdmins would email NOW for a notice with this stored context? The same decision path as the dispatcher: the
 *  current registry audience (or the stored override), the legacy pool for a `retain` plan, resolveAudience (STRICT) for the rest. Resolves false on
 *  a definite "no"; THROWS when a read fails so the email-retry cron keeps the row. `admin` is the service-role client. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function adminEmailAudienceIncludes(admin: any, meta: Pick<NotificationMetaRow, 'audience'>, stored: AdminAudienceContext, personId: string): Promise<boolean> {
  const plan = adminAudiencePlan(meta.audience, stored.audienceOverride);
  if (plan.retain) {
    const { data, error } = await admin.from('profiles').select('id').overlaps('roles', LEGACY_ADMIN_POOL).eq('status', 'active').eq('id', personId).limit(1);
    if (error) throw new Error('admin audience read failed');
    return (data ?? []).length > 0;
  }
  return (await resolveAudience(plan, stored.ctx, true)).includes(personId);
}

/** Insert the broadcast admin_notifications row + audit. Returns the row id, or
 *  null on failure. Service-role: admin_notifications has no INSERT policy for the
 *  cookie client (SELECT/UPDATE are admin-scoped; INSERT must be service-role). */
async function insertNotificationRow(input: AdminNotifyInput): Promise<string | null> {
  const admin = createAdminClient();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: inserted, error: insErr } = await (admin as any)
    .from('admin_notifications').insert({
      type: input.type,
      priority: input.priority,
      detachment_id: input.detachmentId ?? null,
      resource_type: input.resourceType ?? null,
      resource_id: input.resourceId ?? null,
      title: input.title,
      body: input.body,
      payload: input.payload ?? {},
    }).select('id').single();
  if (insErr) {
    console.error('[notifyAdmins] insert failed', insErr);
    return null;
  }
  void logAuditEvent({
    action: AUDIT_ACTIONS.admin_notification.create,
    resourceType: 'admin_notifications',
    resourceId: inserted.id,
    metadata: { type: input.type, priority: input.priority, detachment_id: input.detachmentId },
  }).catch(() => {});
  return inserted.id;
}

/** Mark the broadcast admin_notifications row as emailed (drives "Last sent" in the panel). */
async function stampAdminEmailSent(id: string): Promise<void> {
  const admin = createAdminClient();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (admin as any).from('admin_notifications')
    .update({ email_sent_at: new Date().toISOString() }).eq('id', id)
    .then(({ error }: { error: unknown }) => { if (error) console.error('[notifyAdmins] stamp email_sent_at failed', error); });
}

/** Is this kind a registry-MANDATORY admin kind? Mandatory wins over a personal switch (the inbox view and getInboxHiddenKinds apply the same rule),
 *  as supervisor-notify's keepOptedIn does. Read straight from notification_registry rather than meta.mandatory: metaOrDefault() gives an UNSEEDED
 *  kind mandatory:true, but the view treats it as switchable (COALESCE(r.mandatory, false)), so an unseeded kind has no row here and stays
 *  switchable. A failed read is UNKNOWN: treat as mandatory, i.e. deliver to everyone (supervisor-notify's failed-read direction: one extra
 *  optional email beats silently dropping a notice). Constant log text only (h14). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function registryMandatory(admin: any, kind: string): Promise<boolean> {
  try {
    const reg = await admin.from('notification_registry').select('key')
      .eq('source', 'admin').eq('key', kind).eq('mandatory', true) as
      { data: { key: string }[] | null; error?: unknown; status?: number }
    if (reg.error || reg.status === 0 || !Array.isArray(reg.data)) {
      console.error('[notifyAdmins] registry mandatory read failed; honouring no personal opt-outs')
      return true
    }
    return reg.data.length > 0
  } catch {
    console.error('[notifyAdmins] registry mandatory read failed; honouring no personal opt-outs')
    return true
  }
}

/** `accepted`: the provider took at least one send (what `admin_notifications.email_sent_at` records). `queued`: every send failed and at least one
 *  copy sits in the email-retry queue. A caller's `emailSent` is `accepted || queued`. `failed`: the leg failed and nobody holds the email (see
 *  AdminNotifyResult.emailFailed); never true together with `accepted` or `queued`. */
type EmailLegResult = { accepted: boolean; queued: boolean; failed: boolean };
const NOT_EMAILED: EmailLegResult = { accepted: false, queued: false, failed: false };
const EMAIL_FAILED: EmailLegResult = { accepted: false, queued: false, failed: true };

/** Email a set of recipient user-ids, honoring each user's channel_email pref and,
 *  for an OPTIONAL kind (OPTIONAL_NOTIFICATIONS), their per-kind prefs[kind] === false
 *  opt-out. Mandatory kinds ignore prefs. A prefs read error fails open (everyone
 *  with an address is emailed), as it always has for channel_email.
 *  Reads pools via the SERVICE-ROLE client (NOT the cookie client): recipients
 *  are resolved independent of who triggered the notify, and since RLS
 *  status-gating (PR #160) the cookie client only returns rows the CALLER can
 *  see — a pending/inactive caller (e.g. onboarding's "account needs linking"
 *  alert) would otherwise resolve an empty pool and silently send no email.
 *  Fire-and-forget per recipient; sendEmail no-ops unless email is enabled. */
async function emailRecipients(
  input: AdminNotifyInput, recipientIds: string[], meta: NotificationMetaRow, audienceContext: AdminAudienceContext,
): Promise<EmailLegResult> {
  if (recipientIds.length === 0) return NOT_EMAILED;
  const admin = createAdminClient();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: people, error: pplErr } = await (admin as any)
    .from('profiles').select('id, email').in('id', recipientIds);
  if (pplErr) {
    console.error('[notifyAdmins] recipient email lookup failed', pplErr);
    return EMAIL_FAILED;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: prefs, error: prefErr } = await (admin as any)
    .from('user_notification_preferences').select('user_id, channel_email, prefs').in('user_id', recipientIds);
  if (prefErr) {
    console.error('[notifyAdmins] prefs lookup failed; using channel_email default true', prefErr);
  }
  const prefByUser = new Map<string, boolean>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (prefs ?? []).map((p: any) => [p.user_id, p.channel_email]),
  );
  let optedOutIds = new Set<string>(
    ((prefs ?? []) as { user_id: string; prefs: Record<string, unknown> | null }[])
      .filter((p) => kindOptedOut(p.prefs, input.type)).map((p) => p.user_id),
  );
  // Only look the registry up when someone actually opted out (the common path costs nothing extra).
  if (optedOutIds.size > 0 && await registryMandatory(admin, input.type)) optedOutIds = new Set();

  const emails: { id: string; email: string }[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const p of (people ?? []) as any[]) {
    if (!p.email) {
      void logEmailSend({ to: `(user ${p.id})`, subject: `[${input.priority.toUpperCase()}] ${input.title}`, source: 'admin', kind: input.type, status: 'suppressed', reason: 'no_address' })
      continue
    }
    if ((prefByUser.get(p.id) ?? true) === false) continue;  // default true
    if (optedOutIds.has(p.id)) continue;
    emails.push({ id: p.id, email: p.email });
  }

  // Fan-out cap (PR4): over the kind's cap → suppress the WHOLE blast (one
  // summary log row); in-app is untouched, so nothing is lost silently.
  // `meta` is REQUIRED (not optional): an optional param would let a future
  // caller silently bypass the cap by omitting it — the same footgun email.ts's
  // explicit `throttle` arg avoids. getNotificationMeta is cache()-memoized,
  // so threading it costs nothing.
  if (fanoutCapExceeded(meta.email_fanout_cap, emails.length)) {
    await logCappedBlast('admin', input.type, emails.length, `[${input.priority.toUpperCase()}] ${input.title}`);
    return NOT_EMAILED;
  }

  const inboxUrl = `${APP_URL}/dashboard/admin/notifications`;
  const subject = `[${input.priority.toUpperCase()}] ${input.title}`;
  const html = renderAdminEmailBody(input, inboxUrl);
  // A keyed notice whose rendered content drifted since an earlier attempt gets a different provider key, so a replay would double a copy that already
  // sits in the retry queue (pending or delivered): that recipient is handled by the queue (#3172). A failed read sends as before.
  const alreadyQueued = input.idempotencyBase ? await recipientsAlreadyQueued(input.idempotencyBase, emails) : new Set<string>();
  const toSend = emails.filter((e) => !alreadyQueued.has(e.id));
  const skippedQueued = emails.length - toSend.length;
  if (toSend.length === 0) return skippedQueued > 0 ? { accepted: false, queued: true, failed: false } : NOT_EMAILED;
  const attempted: { args: SendEmailArgs; result: SendEmailResult }[] = [];
  const results = await Promise.all(toSend.map(async ({ id, email: to }) => {
    const args: SendEmailArgs = {
      to,
      subject,
      html,
      // Stable per (window, recipient, payload): a released-slot retry of the same window cannot double-send (#1995).
      // A one-shot notice (no base) still gets a random key: if the provider accepts the send but the response is lost, the queued retry reuses it
      // and cannot deliver a second copy (#2288).
      idempotencyKey: input.idempotencyBase ? notificationIdempotencyKey(input.idempotencyBase, id, subject, html, to) : `notice:${randomUUID()}`,
      log: { source: 'admin', kind: input.type, resourceType: input.resourceType, resourceId: input.resourceId },
      throttle: { source: 'admin', kind: input.type },
      ...(input.notAfter !== undefined ? { notAfter: input.notAfter } : {}),
    }
    try {
      const result = await sendEmail(args)
      attempted.push({ args, result })
      return result
    } catch (err) {
      console.error('[notifyAdmins] email failed', { recipientId: id, kind: input.type, error: err })
      // A rejected send is a failed recipient like any other: it carries a key, so queueing it for retry is safe either way.
      const result = { ok: false as const, error: 'send failed' }
      attempted.push({ args, result })
      return result
    }
  }));
  const anyAccepted = results.some((r) => r.ok);
  // Partial success: the caller treats "any accepted" as the email leg done, so the recipients whose own send failed would never be mailed
  // again; park them for the email-retry cron (#2288). When EVERY send failed, only a 'queue' sender parks them (#3107): a 'caller-retries'
  // sender re-sends the whole notice itself (cadence slot released, cursor not advanced), and a queued copy as well would reach a recipient twice.
  // A held or suppressed send (throttle, pause, daily reserve) is never queued: enqueueEmailRetry skips it.
  if (anyAccepted) {
    await Promise.all(attempted.map((a) => enqueueEmailRetryOutcome(a.args, a.result, { audienceContext })));
    return { accepted: true, queued: false, failed: false };
  }
  const failedForReal = attempted.filter((a) => !a.result.ok && !a.result.suppressed);
  // The queue holds a skipped recipient's copy and nobody failed for real (the rest were suppressed): the queue owns that delivery, so a caller must not re-send.
  if (skippedQueued > 0 && failedForReal.length === 0) return { accepted: false, queued: true, failed: false };
  if (input.allFailed === 'queue' && failedForReal.length > 0) {
    const stored = await Promise.all(attempted.map((a) => enqueueEmailRetryOutcome(a.args, a.result, { audienceContext })));
    // The queue now owns delivery, as for the failed recipients of a partial success. Only a row that was really inserted counts: a deliberate skip
    // (channel off, quota, a suppressed recipient) or a failed insert leaves nobody holding the email, so report not sent.
    // One recipient's stored copy does not cover another's: EVERY recipient whose send failed for real needs its own stored row. A 'failed' insert or a
    // 'skipped' one (e.g. monthly quota has no retry plan) leaves that recipient with no copy anywhere, so the email-only caller must retain the notice.
    const queued = attempted.every((a, i) => a.result.ok || a.result.suppressed || stored[i] === 'queued');
    return { accepted: false, queued, failed: !queued };
  }
  // 'caller-retries' (nothing queued) with a real failure: nobody holds the email. Everything suppressed or held is not a failure.
  return failedForReal.length > 0 ? EMAIL_FAILED : NOT_EMAILED;
}

/** Explicit-role path — PRIVATE. Only notifyAdmins' retain fallback uses it.
 *  Do NOT re-export: it bypasses the registry enabled/channels/audience gate. */
async function notifyByRoles(
  roles: string[], input: AdminNotifyInput, meta: NotificationMetaRow, audienceContext: AdminAudienceContext,
): Promise<{ id: string | null; emailSent: boolean; inAppExpected: boolean; emailFailed: boolean }> {
  // restrictChannels is honoured here too (#2235): a retry that already emailed passes ['in_app'] and must not email the pool again.
  // The legacy path still ignores the registry's own channels; only the caller's subtractive restriction applies.
  const inAppExpected = !input.restrictChannels || input.restrictChannels.includes('in_app');
  const wantEmail = !input.restrictChannels || input.restrictChannels.includes('email');
  const id = inAppExpected ? await insertNotificationRow(input) : null;
  if (inAppExpected && !id) return { id: null, emailSent: false, inAppExpected, emailFailed: false };
  if (!wantEmail) return { id, emailSent: false, inAppExpected, emailFailed: false };
  const admin = createAdminClient();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin as any)
    .from('profiles').select('id').overlaps('roles', roles).eq('status', 'active');
  if (error) {
    console.error('[notifyAdmins] role pool lookup failed', error);
    return { id, emailSent: false, inAppExpected, emailFailed: true };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sent = await emailRecipients(input, (data ?? []).map((r: any) => r.id), meta, audienceContext);
  if (sent.accepted && id) await stampAdminEmailSent(id);
  return { id, emailSent: sent.accepted || sent.queued, inAppExpected, emailFailed: sent.failed };
}

/** Registry-driven admin notify. Consults notification_registry to decide
 *  whether to fire (enabled), on which channels, and (for email) to whom. */
export async function notifyAdmins(input: AdminNotifyInput, ctx: AudienceContext = {}): Promise<AdminNotifyResult> {
  const meta = input.strictRegistry
    ? await getNotificationMetaStrict('admin', input.type)
    : await getNotificationMeta('admin', input.type);
  if (!meta.enabled) return { inAppExpected: false, inAppRowId: null, skipped: 'disabled', emailSent: false };  // e.g. dar.dc_reminder admin copy (owner decision #9)

  // Per-call audience override (e.g. a cron routed to one department) wins over the
  // registry audience; both flow through the same plan/resolve/channel path.
  const plan = adminAudiencePlan(meta.audience, input.audienceOverride);
  const resolveCtx: AudienceContext = { detachmentId: input.detachmentId ?? null, ...ctx };
  const audienceContext: AdminAudienceContext = {
    ...(input.audienceOverride ? { audienceOverride: input.audienceOverride } : {}), ...(input.audienceKey ? { audienceKey: input.audienceKey } : {}),
    ...(input.episode ? { episode: input.episode } : {}), ctx: resolveCtx,
  };

  // `retain` = un-migrated caller: keep the legacy all-admin behavior.
  if (plan.retain) {
    // The legacy path writes the in-app broadcast row unless the caller restricted it away.
    const legacy = await notifyByRoles(LEGACY_ADMIN_POOL, input, meta, audienceContext);
    return { inAppExpected: legacy.inAppExpected, inAppRowId: legacy.id, emailSent: legacy.emailSent, ...(legacy.emailFailed ? { emailFailed: true } : {}) };
  }

  const channels = effectiveChannels(meta.channels, input.restrictChannels);
  // A strict caller (it retries a notice that was not delivered) resolves the audience BEFORE anything is written, and a failed lookup THROWS: nothing is half-sent, so the retry cannot
  // repeat an inbox copy, and a lookup that failed open to a smaller audience is never read as delivered (#3152).
  const strictAudience = input.strictRegistry === true && channels.includes('email') ? await resolveAudience(plan, resolveCtx, true) : null;

  // In-app: one broadcast row, visible to all admins via RLS (no per-row
  // targeting in Phase 1). Insert only when the in_app channel is configured.
  const inAppExpected = channels.includes('in_app');
  let rowId: string | null = null;
  if (inAppExpected) {
    rowId = await insertNotificationRow(input);
  }

  // Email: scoped to the resolved audience.
  let emailSent = false;
  let emailFailed = false;
  if (channels.includes('email')) {
    // With no in-app row in effect (an email-only notice) a failed audience lookup is read strictly: the default resolve swallows it into a smaller or
    // empty list, which a cursor-advancing caller could not tell from "nobody to email" (#3196). A successful empty result stays a valid skip.
    let recipientIds: string[] = [];
    let lookupFailed = false;
    if (strictAudience) {
      recipientIds = strictAudience;
    } else if (inAppExpected) {
      recipientIds = await resolveAudience(plan, resolveCtx);
    } else {
      try {
        recipientIds = await resolveAudience(plan, resolveCtx, true);
      } catch (err) {
        console.error('[notifyAdmins] recipient lookup failed', err);
        lookupFailed = true;
      }
    }
    if (lookupFailed) {
      emailFailed = true;
    } else if (recipientIds.length === 0) {
      // Enabled + email channel but nobody resolved → likely a misconfigured
      // audience. Do NOT fall back to the legacy all-admin pool (reserved for
      // `retain`) — that would email every admin for a deliberately-narrow notice.
      console.warn('[notifyAdmins] enabled with an email channel but resolved 0 recipients — check its audience config', { type: input.type });
    } else {
      const sent = await emailRecipients(input, recipientIds, meta, audienceContext);
      if (sent.accepted && rowId) await stampAdminEmailSent(rowId);
      emailSent = sent.accepted || sent.queued;
      emailFailed = sent.failed;
    }
  }
  return { inAppExpected, inAppRowId: rowId, emailSent, ...(emailFailed ? { emailFailed: true } : {}) };
}


