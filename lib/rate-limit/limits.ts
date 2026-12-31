// Centralized rate-limit registry. Tune limits without touching action code.
// See docs/superpowers/specs/2026-05-28-rate-limiting-design.md §2.1.

export const RATE_LIMITS = {
  // Named per-user limits (Layer 1)
  soundoff_submit:           { limit: 75,  windowSeconds: 3600 },
  uir_submit:                { limit: 30,  windowSeconds: 3600 },
  photo_upload:              { limit: 150, windowSeconds: 3600 },
  dtr_edit:                  { limit: 750, windowSeconds: 3600 },
  dtr_confirm:               { limit: 750, windowSeconds: 3600 },
  movement_submit:           { limit: 300, windowSeconds: 3600 },
  soundoff_bulk_confirm:     { limit: 75,  windowSeconds: 3600 },
  owner_announcement_post:   { limit: 45,  windowSeconds: 3600 },
  owner_announcement_modify: { limit: 45,  windowSeconds: 3600 },
  guard_request_decision:    { limit: 300, windowSeconds: 3600 },
  // Co-guard votes: keyed per user AND request (a co-guard needs a handful of votes on one request, never hundreds); each changed vote
  // can notify the supervisor and the admin pool.
  guard_request_vote:        { limit: 20,  windowSeconds: 3600 },

  // Plan 4 — training auth + kiosk
  training_invite_send:    { limit: 60,  windowSeconds: 3600 },
  training_invite_consume: { limit: 30,  windowSeconds: 3600 },
  // Guard-invite drive — unauthenticated, keyed PER INVITE TOKEN (not per
  // user/IP): landing = mint-on-click magic-link generation (a guard
  // re-clicking their own email is fine; a leaked link can't be hammered);
  // code_request = sends an email per consumption, so it gets a tight cap.
  training_invite_landing: { limit: 20, windowSeconds: 3600 },
  training_code_request:   { limit: 5,  windowSeconds: 3600 },
  training_kiosk_action:   { limit: 600, windowSeconds: 3600 },

  // Plan 5 — HR dashboard
  training_nudge:       { limit: 100, windowSeconds: 3600 },
  training_bulk_invite: { limit: 200, windowSeconds: 3600 },
  // "Nudge all pending" on an active module chip. ONE consumption per bulk
  // operation, not per guard — the fan-out is already bounded by the filter
  // (and deduped to one notification per detachment), so metering it per guard
  // would let a single legitimate click exhaust `training_nudge`'s 100/hr.
  // Tight cap for the same reason as training_force_retake: it fans out.
  training_bulk_nudge:  { limit: 10,  windowSeconds: 3600 },

  // Plan 6 — completion-gate settings (rarely-changed admin toggle)
  training_gate_settings: { limit: 20, windowSeconds: 3600 },

  // Guard-employment-history — bulk prior-employment date import. ONE
  // consumption per batch (≤500 rows), not per row: metering per row would
  // let one legitimate 1,005-row import exhaust the catch-all
  // default_server_action (450/60s). Same one-per-bulk-operation reasoning
  // as training_bulk_nudge.
  episode_import_batch: { limit: 30, windowSeconds: 3600 },

  // Module re-certification (PR2). Retake = guard self-service write (one module at a time);
  // one force-retake reopens a module for many guards (and may bump the module version),
  // so the admin side gets a tighter dedicated cap than the catch-all default_server_action.
  training_module_retake: { limit: 30, windowSeconds: 3600 },
  training_force_retake:  { limit: 10, windowSeconds: 3600 },

  // Map E3 (Fit engine) — these call the PAID Google geocoding API, so cap
  // them even though the actions are admin-gated (defense in depth vs hammering
  // / runaway cost). geocode_pool allows the one-time assignable-pool backfill
  // (~13 runs of 150) to finish in one window while blocking abuse beyond it.
  geocode_pool:    { limit: 20, windowSeconds: 300 }, // batch: up to 150 external calls per run
  geocode_single:  { limit: 40, windowSeconds: 60 },  // one home geocode per guard view / address save

  // Map E4 (Roster builder) — compute-heavy pool scan (full employee table +
  // signals RPC + coverage queries); cap per user per minute to bound server load.
  roster_build:    { limit: 30, windowSeconds: 60 },  // compute-heavy pool scan; allows UI mode-toggle rebuilds

  // Website-leads proposal email — renders a PDF + makes an outbound Resend call,
  // so it deserves a tighter dedicated limit than the catch-all.
  proposal_email:  { limit: 10, windowSeconds: 60 },  // generous for a few proposals per session, blocks hammering

  // Share-link emailers (inspection / UIR / CI) — outbound Resend to an
  // operator-typed address, the audit's one abuse vector. Mirrors proposal_email.
  share_link_email: { limit: 10, windowSeconds: 60 },

  // Deployment statistics "email me a copy" buttons (the weekly digest and the monthly PDF) — one Resend call per press, always to the
  // caller's OWN profile address (no recipient argument), so the abuse vector is cost and a runaway client loop, not somebody else's inbox.
  // Each action also holds a 10-minute per-caller claimEmailThrottle (about 6 an hour per button); this is the per-user wall in front of it.
  // One shared bucket for both buttons: a person asking for a few copies in a sitting stays far below it.
  stats_email_self: { limit: 12, windowSeconds: 3600 },

  // Single-post recon → IAS bulk escalation. ONE consumption per bulk operation,
  // not per guard — same accounting as training_bulk_nudge, and for the same
  // reason: metering per item would let one legitimate click exhaust the bucket.
  // Tight because escalateSinglePostBulk loops a CLIENT-SUPPLIED array with no
  // server-side cap (its peers use a BULK_CAP), and every iteration inserts an
  // ias_records row, burns a blotter number and fans out an admin notification.
  // The cap is the real fix; this limit bounds the blast radius meanwhile.
  ias_escalate_bulk: { limit: 10, windowSeconds: 3600 },

  // AWOL PR5 — pipeline-backfill commit (one-time-style workbench that stays
  // as a reconcile surface; the geocode_pool dedicated-limit precedent). Each
  // run inserts up to 200 cases with per-row gate computation.
  awol_backfill: { limit: 10, windowSeconds: 3600 },

  // Post Inspections PR3 — supervisor files one check per post per round; the
  // ANE worst case is ~24 required checks per 12h shift, so 75/hr (matching
  // soundoff_submit) is generous headroom while still blocking hammering.
  // Also shared by the SA field-inspection forms (McDo/PS store + detachment
  // inspections, accessibility reports, "other activity" logs) — same person,
  // same phone, same class of per-site report.
  inspection_submit: { limit: 75, windowSeconds: 3600 },

  // Operational EXCEPTION reports filed from the field: Beyond-12-Hours (guard)
  // and Augmentation / Temporary Reduction (supervisor). Deliberately its own
  // bucket rather than sharing soundoff_submit: sound-offs feed DTR and payroll,
  // so a flood of exception reports must never be able to exhaust the quota a
  // guard needs to file the sound-off that pays them. 75/hr matches the peer
  // field-submission limits — far above the real rate (a handful per shift).
  field_report_submit: { limit: 75, windowSeconds: 3600 },

  // SA Payroll Approval queue decisions (approve / deny / send back), single and
  // bulk. Matches guard_request_decision — same shape of work, a reviewer working
  // a queue. Bulk consumes ONE unit per bulk call, not one per DMC: the same
  // accounting as training_bulk_nudge / ias_escalate_bulk, and for the same
  // reason (one legitimate "approve this whole period" click must not be able to
  // exhaust the bucket). Approve is a client-driven run of <= 60-id batch calls, so
  // an N-row Approve spends ceil(N/60) units (a 240-row run spends 4 of the 300).
  sa_payroll_decision: { limit: 300, windowSeconds: 3600 },

  // SA payroll day-review ticks / undos (one per day page click, or one "mark all remaining" call). Its OWN bucket so reviewing days can never
  // eat the Approve budget above. Sized for a review day: ~16 days per DMC x ~50 DMCs an admin might walk through in an hour = 800, plus undos
  // and re-ticks; 1200 leaves headroom while still stopping a runaway loop.
  sa_payroll_day_tick: { limit: 1200, windowSeconds: 3600 },

  // "Nudge the SA" — a button that makes an outbound Resend call per click.
  // Tighter than the decision limit for the same reason share_link_email and
  // proposal_email are: the abuse vector is somebody else's inbox, not our DB.
  // The sender already dedups to one reminder per SA per PHT day, so this is the
  // backstop against hammering across many SAs, not against a double-click.
  sa_payroll_nudge: { limit: 30, windowSeconds: 3600 },

  // "Notify SA" on the store-shifts Data-quality Fix dialog — an in-app (and, once the
  // owner enables it, email) message to a store's SA per click. The sender already
  // refuses a repeat for the same store + shift within 7 days, so this is the backstop
  // against hammering across many stores, same shape and size as sa_payroll_nudge.
  dq_notify_sa: { limit: 30, windowSeconds: 3600 },

  // Bulk "Ask SAs" on the store-shifts dashboard — up to 100 stores (one in-app card per SA
  // login each, plus email when that channel is open) per click. A handful of bulk sends an
  // hour is plenty for a human (the claim table already refuses a repeat per store + shift
  // within 7 days); this is the wall against a loop.
  dq_notify_sa_bulk: { limit: 5, windowSeconds: 3600 },

  // SA "Submit for approval" — one real submit per pay period, but a blocked SA
  // retries after each sound-off fix, and every attempt runs ~9 strict ledger
  // reads. Generous for a human, a wall for a loop.
  sa_payroll_submit: { limit: 30, windowSeconds: 3600 },

  // SA sound-off corrections (Fix / Revert / Retry / Cancel on the admin pages) — a human
  // working through a backlog of open duties; each attempt is one strict ledger read per
  // affected window. Generous for a person, a wall for a loop. Previews count too (one fix =
  // preview + apply), so 120 is ~60 fixes/hour (owner, PR #1433 Q3).
  sa_payroll_correction: { limit: 120, windowSeconds: 3600 },

  // An SA asking for a sound-off correction (and cancelling one) from their own payroll page. An SA files at most a handful
  // per period; each attempt runs one strict preview = ~9 reads per affected window.
  sa_soundoff_correction_request: { limit: 20, windowSeconds: 3600 },

  // The SA dialog's read-only "what would this change" preview. It re-runs when the SA changes the time (debounced client side),
  // each run is one strict preview (~9 reads per affected window), so it gets its own bucket and never starves the real Send.
  sa_soundoff_correction_preview: { limit: 120, windowSeconds: 3600 },

  // Client exam summary — per-CELL autosave on a spreadsheet-style grid, so the
  // legitimate rate is high: an SA encoding a fresh quarter for their ~26
  // stores types roughly 300 cells in a sitting, and a whole-client admin pass
  // is ~950. Sized above dtr_edit for that reason; it is a small integer write
  // with no fan-out, so the ceiling is about catching a runaway client loop.
  client_exam_encode: { limit: 1500, windowSeconds: 3600 },

  // Opening / closing an exam quarter — an admin-only toggle on the same page.
  // A handful of clicks is the honest ceiling; this is a settings-shaped write,
  // not an encoding one, so it does not share the grid's generous bucket.
  client_exam_period_toggle: { limit: 60, windowSeconds: 3600 },

  // Manpower slot linking — one click per unlinked slot; bulk counts as one.
  slot_link: { limit: 300, windowSeconds: 3600 },

  // Picking an EXISTING employee into a Manpower slot (saveSlot's employee path). The slot then holds that guard's contact number, so
  // this is the one way an SA can learn a number outside the picker's own-client scope (#2448, owner decision F: accepted, bounded here;
  // every pick also writes a guard_slot_history row). A busy sitting is a few dozen picks.
  slot_guard_pick: { limit: 120, windowSeconds: 3600 },

  // Store-group edits (move / reassign / rename) from Manpower, Sound-off and
  // Master Lists. One click per change; a busy reorganising session is a few
  // dozen. Generous for every real sitting, caps a stuck client loop.
  store_group_edit: { limit: 300, windowSeconds: 3600 },

  // SA territory proposals (Territories tab): one click per store move, rename, discard or import. Importing a
  // spreadsheet is ONE call however many rows it holds; a long what-if session is a few hundred clicks.
  sa_territory_edit: { limit: 600, windowSeconds: 3600 },

  // DAR draft autosave — the supervisor's per-card debounced save-as-you-go
  // (components/dar/DARMobileCards.tsx, 3s debounce + blur + "Save now").
  // Sized to dtr_edit, its nearest sibling: both are per-cell attendance-grid
  // writes by one person working one day's roster. The honest ceiling is far
  // below it — the largest DAR-enabled detachment has 21 posts, so a full
  // day is 42 cards, and even ten saves per card is ~420 — which is the point:
  // generous for every real sitting, while a client stuck in a save loop is
  // capped at 750/hr instead of the 359,950/hr the 2026-09-04 incident ran at.
  dar_draft_save: { limit: 750, windowSeconds: 3600 },

  // Post Proposals — saveProposalDraft (lib/post-proposals/actions.ts) replaces
  // ALL of a proposal's item rows (up to ~134 for Store 126) on every call,
  // and a supervisor working the editor can press Save repeatedly. Sized to
  // dar_draft_save, its nearest sibling: same shape of write (a per-cell/per-row
  // attendance-style grid, saved by one person working one detachment's table
  // in one sitting), same honest ceiling far below the cap.
  post_proposal_save: { limit: 750, windowSeconds: 3600 },

  // DAR handover note — the OTHER debounced autosave on the same supervisor
  // page (components/dar/SupervisorHandoverPanel.tsx, 4s debounce + blur, two
  // textareas: DS and NS). Deliberately NOT sharing dar_draft_save: a runaway
  // loop in the notes textarea must not be able to exhaust the quota the
  // attendance cards need, which is the same reasoning that split
  // field_report_submit off soundoff_submit. Sized for a supervisor revising
  // notes across a whole shift — ~60 saves per textarea per hour is already
  // pessimistic, so 250 is roughly double the honest ceiling.
  dar_handover_save: { limit: 250, windowSeconds: 3600 },

  // DMC DAR-vs-sound-off conflict resolve (lib/dmc/resolve-conflict.ts) — one
  // click per disputed cell, each a locking RPC. Deliberately NOT sharing
  // dar_draft_save (the autosave quota the DAR cards need). A busy admin
  // clearing a whole period of conflicts resolves a few dozen cells an hour;
  // 250 is several times that and still caps a stuck client.
  dmc_conflict_resolve: { limit: 250, windowSeconds: 3600 },

  // Per-user admin-dashboard state: section/launchpad collapse, "my sites"
  // pins, inbox acknowledge / restore / priority filter, announcement dismiss.
  // All self-scoped single-row writes keyed on the caller's own user_id, all
  // driven by a click — so the only thing worth bounding is a component stuck
  // in a re-render loop firing one of them forever. Generous because a person
  // toggling sections and pins genuinely clicks a lot: seven classification
  // sections plus the launchpad, pins, and per-notification acks.
  dashboard_pref_write: { limit: 600, windowSeconds: 3600 },

  // Guard <-> supervisor reclassification (lib/employees/reclassify.ts). Flips
  // employees.employee_type, mirrors supervisor_profiles and appends an
  // employee_classification_changes history row, via the service-role client.
  // A handful per sitting is the honest ceiling for an HR admin, and every run
  // leaves a permanent history row, so this gets a tight dedicated cap rather
  // than the catch-all.
  employee_reclassify: { limit: 30, windowSeconds: 3600 },

  // Filing / editing one IAS record from the movement form. Tight because a
  // create BURNS A BLOTTER NUMBER (next_ias_blotter_no) — a scarce sequential
  // resource that cannot be reclaimed, so a runaway client would leave
  // permanent gaps in the blotter. Sits between ias_escalate_bulk (10/hr, fans
  // out) and the ordinary decision limits.
  ias_record_save: { limit: 30, windowSeconds: 3600 },

  // Officer signature upload / removal on App Settings (6 slots, a handful of changes
  // in a sitting). Dedicated and tight rather than the catch-all: every upload is a
  // 2 MB private-bucket object that is never deleted (a frozen DDO snapshot may point
  // at it) plus a sharp decode, so a runaway client would grow storage and burn CPU.
  signature_write: { limit: 30, windowSeconds: 3600 },

  // Catch-all applied by withRateLimit(null, handler)
  default_server_action:     { limit: 450, windowSeconds: 60 },

  // Per-IP (Layer 2)
  auth_callback:             { limit: 60,  windowSeconds: 60 },
  unsubscribe:               { limit: 300, windowSeconds: 60 },
  client_portal:             { limit: 60,  windowSeconds: 60 },
  uir_share:                 { limit: 60,  windowSeconds: 60 }, // public read-only UIR share link — IP-scoped
  ci_share:                  { limit: 60,  windowSeconds: 60 }, // public read-only CI share link — IP-scoped
  insp_share:                { limit: 60,  windowSeconds: 60 }, // public read-only inspection share link — IP-scoped
  applicant_status_lookup:   { limit: 20,  windowSeconds: 60 }, // public status checker — IP-scoped
  applicant_offer_accept:    { limit: 5,   windowSeconds: 60 }, // public offer-accept write — IP-scoped
  applicant_documents_upload: { limit: 20, windowSeconds: 60 }, // sign+record × ≤3 files, with headroom

  // Applicants line (public /apply). Many applicants share one office WIFI, so only the sign-up and the screen key are
  // per IP; a phone already in line is limited per its own session and never by the others.
  apply_register:   { limit: 200, windowSeconds: 3600 }, // per IP; also slows room code guessing
  apply_number:     { limit: 10,  windowSeconds: 900 },  // per phone session; room code tries
  apply_state:      { limit: 60,  windowSeconds: 60 },   // per phone session; the page polls every 10 s
  apply_screen_key: { limit: 30,  windowSeconds: 60 },   // per IP; typing the room screen key
  apply_screen_read: { limit: 120, windowSeconds: 60 },  // per IP; a TV asks every 5 s: room for several and reloads
  // Applicants page (HR), per user: one busy interviewer's calls, statuses, notes and searches in an hour.
  applicant_desk:   { limit: 600, windowSeconds: 3600 },
  // Public uptime-monitor endpoint (/api/public/health) — IP-scoped. Sentry Uptime polls it once a
  // minute per region; 30/min leaves headroom for several probe IPs behind one address and for a
  // human refreshing it, while capping a loop at 30 service-role reads a minute per IP.
  health_check:              { limit: 30,  windowSeconds: 60 },

  // AI grammar review (PR 2b). review = getGrammarReview (route-only, lib/ai-grammar/review-entry.ts), which may
  // reserve budget and make a PAID model call (also budget-capped); write = apply
  // + reject (an RPC / insert each, never a model call).
  ai_grammar_review: { limit: 30, windowSeconds: 60 },
  ai_grammar_write:  { limit: 60, windowSeconds: 60 },
  // Filing-time check (PR 2c, spec §17.5.2) — one model call per submit attempt
  // at most; 20/hr per user covers every legitimate retry-after-edit without
  // opening a cost-multiplication path for a scripted client.
  ai_grammar_filing: { limit: 20, windowSeconds: 3600 },

  // Reserved for the public PAGASA route + the sibling site PR. NOT yet enforced in
  // app/api/public/pagasa/route.ts — that route is shielded by ISR + a 15-min in-process
  // memo (which also caches failures), so the upstream is never hammered. Wire via gate()
  // if the route ever needs per-IP protection against CDN-bypass hits.
  pagasa_fetch: { limit: 60, windowSeconds: 60 },
} as const

export type RateLimitName = keyof typeof RATE_LIMITS

export const USER_MESSAGES: Partial<Record<RateLimitName, string>> = {
  ai_grammar_review:
    "You've run a lot of grammar checks in the last minute. Please wait a moment and try again.",
  ai_grammar_write:
    "You're saving grammar corrections very quickly. Please wait a moment and try again.",
  ai_grammar_filing:
    "You've triggered a lot of grammar checks in the last hour. Filing still works — just without the suggestion step.",
  photo_upload:
    "You've uploaded a lot of photos recently. Please wait before adding more.",
  soundoff_submit:
    "You've submitted many sound-offs in the last hour. Please slow down.",
  uir_submit:
    "You've submitted many UIRs in the last hour. Please slow down.",
  dtr_edit:
    "You've made a lot of DTR edits in the last hour. Please slow down.",
  client_exam_encode:
    "You've saved a lot of exam scores in the last hour. Please slow down — nothing already saved is lost.",
  movement_submit:
    "You've submitted many movements in the last hour. Please slow down.",
  geocode_pool:
    "The geocode pool has been run several times just now. Please wait a moment before running it again.",
  geocode_single:
    "Home addresses are being geocoded very quickly. Please slow down for a moment.",
  sa_payroll_decision:
    "You've decided a lot of payroll DMCs in the last hour. Please wait a moment before continuing.",
  sa_payroll_day_tick:
    "You've reviewed a lot of payroll days in the last hour. Please wait a moment before continuing.",
  stats_email_self:
    "You've asked for a lot of statistics emails in the last hour. Please wait a while before asking again.",
  sa_payroll_nudge:
    "A lot of payroll reminders have gone out in the last hour. Please wait before sending more.",
  dq_notify_sa:
    "A lot of SA notifications have gone out in the last hour. Please wait before sending more.",
  dq_notify_sa_bulk:
    "You've asked SAs in bulk several times in the last hour. Please wait before sending more.",
  sa_payroll_submit:
    "You've tried to submit payroll many times in the last hour. Please wait a moment and try again.",
  sa_payroll_correction:
    "You've applied many corrections in the last hour. Please wait a moment and try again.",
  sa_soundoff_correction_request:
    "You've sent many correction requests in the last hour. Please wait a moment and try again.",
  sa_soundoff_correction_preview:
    "You've checked the effect many times in the last hour. Please wait a moment and try again.",
  slot_link:
    "Too many link operations — wait a bit and continue.",
  slot_guard_pick:
    "Too many guards picked in the last hour — wait a bit and continue.",
  dar_draft_save:
    "This DAR is saving very often. Please wait a moment — nothing already saved is lost.",
  dar_handover_save:
    "The handover note is saving very often. Please wait a moment — nothing already saved is lost.",
  dmc_conflict_resolve:
    "You've resolved a lot of DMC conflicts in the last hour. Please wait a moment before continuing.",
  dashboard_pref_write:
    "You've changed a lot of dashboard settings just now. Please wait a moment before continuing.",
  employee_reclassify:
    "You've reclassified several employees in the last hour. Please wait before doing more.",
  ias_record_save:
    "You've saved a lot of IAS records in the last hour. Please wait a moment before filing another.",
  signature_write:
    "You've changed a lot of signatures in the last hour. Please wait a moment before continuing.",
}
