# McDo form sender — how a Microsoft Forms submit works

Proven 2026-11-12 on the EagleWatch **test copy** of McDo's "UIR FORM (SECURITY TEAM)"
(plan `docs/superpowers/plans/2026-11-12-uir-mcdo-autosend.md`, Task 1). No form ids, tokens
or cookies are recorded here: McDo's form address lives only in Vercel Production env
`MCDO_FORM_URL`; the test form's address lives in `mcdo_form_targets` (target `test`).
Probe: `scripts/mcdo-form/probe-submit.mjs` (refuses any form whose live title lacks
`TEST COPY`).

## Result: a plain server-side submit works

An anonymous form accepts a submit from a bare `fetch` — **no cookie, no
`__requestverificationtoken`, no browser state, no captcha**. Headers sent:
`content-type: application/json`, `accept: application/json`. Nothing else.

## 1. Definition (GET)

```
GET https://forms.office.com/handlers/ResponsePageStartup.ashx?id=<formId>&mobile=false
```

- `200` JSON. Open form: `data.form` with `id`, `title`, `ownerTenantId`, `ownerId`,
  `settings` (JSON string: `IsAnonymous`, `RequiresUniqueResponse`, …), `status`
  (`Active`), `questions[]`.
- Each question: `id`, `title`, `type` (`Question.Choice` / `Question.TextField` /
  `Question.DateTime`), `required`, `order`, `questionInfo` (JSON string). Choice texts and
  branching are in `questionInfo.Choices[]`: `Description` (the exact text that is sent) and
  `BranchInfo.TargetQuestionId` (which question the choice jumps to).
- **Closed form** ("not accepting responses"): still `200`, but `data.error` =
  `{ code: "5000", message: "This form is closed." }` and no `data.form`. A missing `data.form`, like any
  other unreadable or changed definition, is a **bad read** (issue 2649): the first two in a row (the streak at most 30 minutes old, kept in
  `app_settings` key `mcdo_form.definition_suspect` as `{first_at, count, reason, fingerprint}`) only back off 2 minutes; the 3rd pauses
  sending (`form_changed`) and raises the notice. The streak is cleared on the pause and by any good read.
- The form id inside the URL encodes the owner, so question ids differ per form copy; match
  questions by **title** (whitespace-collapsed, case-folded) and send the live choice text
  byte-exact.

McDo's form has 22 questions in this order: DATE REPORTED (date, optional) · Restaurant
Regional Organization (choice: North / South / VisMin+ RRO, branches to one of the three PC
questions) · NORTH / SOUTH / VISMIN+ RRO PROFIT CENTER (choice, all branch to STORE NUMBER)
· STORE NUMBER · STORE NAME · COLOR CODE OF THE INCIDENT (choice, branches to one of the four
TYPE questions) · TYPE OF CODE BLUE / RED / ORANGE / GREEN (choice, all branch to Who) ·
Who · When · Where · Why · What · How · NAME OF THE RESTAURANT GENERAL MANAGER · NAME OF THE
STORE MANAGER OR SECURITY AGENCY (choice) · REPORTED BY · STATUS OF INCIDENT (choice).
A response answers **17** (one PC question, one TYPE question).

## 2. Submit (POST)

```
POST https://forms.guest.usercontent.microsoft/formapi/api/<ownerTenantId>/users/<ownerId>/forms('<formId>')/responses
content-type: application/json

{ "startDate": "<ISO>", "submitDate": "<ISO>",
  "answers": "[{\"questionId\":\"r…\",\"answer1\":\"…\"}, …]" }   // answers is a JSON STRING
```

- `ownerTenantId` / `ownerId` come from the definition.
- **Branch questions not taken are simply left out** of `answers`; the form stores them as
  `""` (22 stored, 17 filled).
- **DATE REPORTED wire format: `YYYY-MM-DD`.** (Typing a date in the browser is read
  day-first in the en-GB locale; the sender always sends ISO.)
- Free text is stored byte-exact (em dash and other UTF-8 kept).

### Replies

| Case | HTTP | Body | Stored? |
|---|---|---|---|
| Valid response | `201` | JSON, `id` = per-form sequential **integer** response number (the receipt), plus `Location: …/responses(<id>)` | yes |
| Required answer missing | `201` | normal | **yes — not validated** |
| Choice answer not one of the choices | `201` | normal | **yes — not validated** |
| Unknown question id in `answers` | `400` | `error.code "620"` "Form schema mismatch" | no |
| Wrong / unknown form id | `400` | `error.code "1001"` "Invalid form id" | no |
| Form closed | `403` | `error.code "5000"` "This form is closed." | no |

Consequences for the sender (plan Tasks 3, 4, 9):

- **Microsoft does not validate answers.** `buildAnswers` is the only guard: every required
  answer present, every choice answer byte-exact from the live definition, else hold — never
  POST a partial or off-list response.
- `rejected` (row back to `queued`, sending paused) only for `400` with a JSON `error.code`,
  and `403` code `5000` (form closed → `form_changed`); these store nothing.
- `201` without a numeric `id`, a non-JSON body, any 3xx, 5xx, reset or timeout →
  `uncertain` (may have been stored; never auto-resent).
- The receipt stored in `mcdo_receipts.response_id` is the integer `id` (as text). It is
  unique per form only, so receipts are scoped by target.
- Not yet observed: a throttling reply (`429` + `Retry-After`) — keep the plan's handling.

## 3. From a Vercel function

Proven: the same plain `fetch` from a Vercel Node function (preview, region `sin1`) → `201`, response id `5`, 361 ms. No IP block, no browser state. Vercel previews sit behind deployment protection; reach a preview route with `vercel curl <path> --deployment <url>` from a folder linked to the `eaglewatch` project (`vercel link --project eaglewatch --scope <team>` — without `--project` the CLI creates a NEW project named after the folder).

## Proof log (2026-11-12, test copy, synthetic data)

1. Test copy created in the EagleWatch Microsoft account by script from McDo's live
   definition: 22 questions, identical order / type / required / title / choices / branch
   targets (compared programmatically: 0 differences); anonymous, no unique-response rule, no
   captcha, accepting responses.
2. Browser submit captured (response `1`).
3. Plain Node `fetch` replay, no cookies/token: `201`, response `2`; owner's read-back shows
   all 17 answers exactly as sent.
4. Error replies as in the table (responses `3`, `4` stored; the `400`/`403` attempts stored
   nothing — owner read-back count 4).
5. Vercel preview function (temporary preview-only route, removed after the run): `201`, response `5`. Test form now holds 5 test responses — delete them before switch-on.

## Legacy incident times (read-only prod count, 2026-11-12)

Approved, non-deleted McDo UIRs: 15,495. Incident time later than filing time by more than
5 minutes: **305** (May 46 · Jun 73 · Jul 37 · Aug 54 · Sep 33 · Oct 38 · Nov 24 — still
happening, so mostly typos, not only the old UTC bug). Of these, **72** put the incident on a
later PHT day than the filing day; 233 are a later time on the same day (101 within an hour).
**Owner decision (D19):** hold only the 72 later-day ones as `incident_time_suspect`; the
same-day ones send as written.

---

# Runbooks (UIR → McDo auto-send, PR #1901)

Spec `docs/superpowers/specs/2026-11-12-uir-mcdo-autosend-design.md` (§8 and D1–D20), plan
`docs/superpowers/plans/2026-11-12-uir-mcdo-autosend.md`. Nothing is sent until an admin turns a lane on: both
switches ship OFF. Every admin step below is on **Admin → McDo UIR Stats** (`/dashboard/admin/mcdo-uir-stats`, admin tier +
`reports-admin`), a tabbed area: Overview (status, AI budget, today, what needs attention), Progress, Held, Franchise (reports from franchise stores, never sent; see "Franchise list"), Settings (switches, pace, form
definitions, type mapping, test send, workbook import) and Alerts (`/progress`, `/held`, `/franchise`, `/settings`, `/alerts`). Never put real McDo form addresses, form ids, keys or response data in git, chat or logs.

## A. Switch-on runbook (owner)

Do the steps in order. Each "ask" is a stop: do not continue without the owner's answer.

1. **Raise the AI budget.** Backlog tidy-up costs about $64 (p90 $94) on single calls. In the AI grammar Settings tab raise the
   app-wide cap from $130 to **$400** (owner's go). Two API keys feed it (spec D18): set `ANTHROPIC_API_KEY` (Account 1) and
   `ANTHROPIC_API_KEY_2` (Account 2) in **Vercel Production** env, never in chat or git. Each account holds a $200 monthly cap;
   key 1 is used until its cap, then the pool switches to key 2 (also on a credit/billing/auth error). The old
   `ANTHROPIC_API_KEY_UIR` is the second account (owner confirmed 11-13): its past spend is counted to slot 2 by migration
   `20261119100200`. Check the Settings tab shows both slots "active" and $200 each.
2. **Set `MCDO_FORM_URL` in Vercel Production only** (owner, or with the owner's go). Never Preview, Development, CI or the
   repo. The code refuses the `mcdo` target unless `VERCEL_ENV === 'production'` and the URL is set, and the switches refuse
   to turn on anywhere else ("This is not the live site").
3. **Prod migrations, one at a time, each with the owner's explicit go** (AskUserQuestion), via `apply_migration`, after a dry
   run in `begin; … rollback;`, then verify the EFFECT (`pg_proc.prosrc`, `has_function_privilege`, the table or column),
   before the code that needs them is merged. Never `supabase db push`. Order:
   `20261119100000_uir_mcdo_sends` → `20261119100100_mcdo_type_mappings_seed` → `20261119100200_ai_grammar_key_slots` →
   `20261119100300_ai_grammar_apply_system` → `20261119100400_uir_mcdo_progress`.
4. **Refresh and approve McDo's form definition** (Form definition card, "McDo's form"): Refresh, read the diff against the
   questions the sender needs, then Approve. The switches refuse until a definition is approved and unchanged.
5. **Store links.** Fix as many of the unlinked McDo posts as possible on the McDonald's stores reconcile screen
   (`/dashboard/reports/securityassistant/mcdonalds/stores/reconcile`); every link, unlink, bulk confirm and store edit
   releases the held UIRs (`invalidate_mcdo_sends`). Review the held count on the progress page.
6. **Import McDo's responses export** (Workbook import card; File › Export › CSV/XLSX from McDo's SharePoint workbook). The
   file is reduced IN THE BROWSER to store number, dates, McDo type, agency and response id; narrative columns never
   leave the browser. Read the summary, then **Confirm import** with its match rate (matched / EAGLEWATCH rows). The backlog
   switch refuses without a confirmed import. Re-import right before the backlog switch-on so hand-filed entries made since
   are caught. Ambiguous matches are sent as normal (spec D4).
7. **Delete the test responses from the test form** (the Task 1 proof left 5; Test sends add more).
8. **Test form run** (Test send panel, up to 20 UIRs, posts to the EagleWatch test copy only, never changes a UIR's state):
   one UIR per colour, all three regions, a long text, empty boxes (N/A), a held type with bulk confirm. Compare each test
   response with the payload shown. Note: AI fixes applied during a test are applied to the real UIR text.
9. **Ask the owner about a heads-up to McDo before the backlog is switched on** (D13). McDo's form had ~16,300 responses on
   11-12; Microsoft stops showing the summary and individual-response views past 50,000 (data stays, Excel still works).
   Our backlog (~8–9k after duplicate and repeat skips, estimate) plus ~2,000–2,500 new a month brings that forward to about
   mid-2027.
10. **Switch the new lane on first** (Switches card; confirm dialog). Watch a day: new UIRs appear as "Sent to McDo" within
    about a minute of the 60-second approve window, any hour. Turning "new" on moves any unsent new-lane rows created before it to the backlog.
11. **Then the backlog** (needs steps 1–6 done). Day 1 sends about 50 in the 07:00–21:00 PHT window, oldest incident day first.
    When the day-1 allowance is used up the owner gets a "first sends ready to check" notice: check them in McDo's form, then
    press **Continue** (Pauses card). The ramp is 50 on day 1, 200 on days 2–4, 600 after; hours, ramp and the new-lane
    safety caps (20 per run, 400 per PHT day) are editable on the Pace card.
12. **Day 2 "continue".** Day 2 does not start until an admin presses Continue. In the code `backlog_continue_at` is set once
    and never cleared, so one press releases day 2 and every later day; Pause backlog is the brake.

## B. Failure runbook

**First move when anything looks wrong: switch the lanes off** (Switches card). `mcdo_send_begin_attempt` re-checks the
switches and every pause flag under lock, so a switch-off takes effect before the next POST, even mid-run. **Rollback = switches
off.** Never drop tables, attempts or receipts: they are the record of what is in McDo's form.

What each stop means and how to clear it (banners on the progress page and the admin page; alerts also arrive in-app and by
email as admin-source notices with keys `mcdo_form.<kind>`):

| Stop | Meaning | Clear it |
|---|---|---|
| **Send paused** (`send_paused_at`) | Reason shown: `rejected_by_form` (a 400 with an error code: nothing stored, the row went back to the queue), `uncertain_streak` (two unclear replies in a row), `form_changed` (see the Form changed row for when it pauses), `new_cap_reached`. | Fix the cause, then **Resume sending**. It refuses while McDo's form differs from the approved version. A row rejected again after a resume becomes `failed`. |
| **AI paused** (`ai_paused_at`, D15) | The AI tidy-up failed systemically (provider errors after retries, 60 s timeout, budget used up, no key slot with room, missing key, grammar check switched off). Both lanes stop; nothing is ever sent untidied; no auto-resume. | Fix the cause (raise the cap, set the key, switch the grammar check back on, wait out the provider), then **Resume the AI tidy-up**. It pauses again if the cause is still there. |
| **Form changed** | The live form's fingerprint (all questions, choices, required flags, accepting/dates) no longer equals the approved one, or it stopped accepting responses, or its questions could not be resolved, or the definition could not be read (not found, closed, unparseable), on the **3rd bad read in a row within 30 minutes** (one or two odd reads only back off 2 minutes; streak in `app_settings` `mcdo_form.definition_suspect`). Two cases pause on the **first** occurrence (notice `reads: 1`): `submit_form_closed` (the form answered a submit as closed) and `no_approved_hash` (no approved copy exists to compare with). A definition fetch that fails with `http_error` only backs off 2 minutes and does not count toward the streak, so repeated HTTP failures never pause by themselves. The notice payload carries `reason` (which check failed), `fingerprint`, `approved_hash` and `reads`. Queued rows are invalidated. | Refresh the definition, read the diff, **Approve** (rows held `form_changed` are re-checked), then resume sending. |
| **New-lane cap** | More than 20 new UIRs in one run or 400 in one PHT day: sending pauses and an alert is sent. | Check why (a flood, or a loop), raise the cap on the Pace card if legitimate, then resume. |
| **Backoff** | McDo's form said slow down (429 or a proven pre-send network failure). Wait `max(Retry-After, min(2^n, 60) min)`. | Clears itself. Resume sending clears it early. |
| **Waiting for Continue** | Backlog day 2+ and no one has pressed Continue (see A12). | Press Continue. |
| **Stalled** (watchdog, one alert per 6 h) | **Per lane.** New lane: a sendable row has waited over 30 minutes at any hour. Backlog: window-aware, so no progress for one full sending day, counted only inside the 07:00–21:00 PHT window, and only when nothing else blocks it (switch on, not paused, not awaiting Continue, allowance left, inside the window). Neither lane counts as stalled while sending or AI is paused. | Open the admin page: read the block reasons card, the failed and uncertain lists and the cron-health entry `mcdo-form-send`. |

Per-UIR states that need a person:

- **Uncertain** (a request may have reached McDo and the reply was lost or unreadable). Never auto-resent. Resolve by
  re-importing McDo's export (a one-to-one match marks it sent) or by hand on the admin lists: look in McDo's form, then
  "sent" with the response id (stores a manual receipt) or "not sent" (goes back through the checks and is tidied again).
- **Duplicate** (matched a hand-filed entry): wrong match → **Clear** (reason recorded); the report goes back through the
  checks and is sent.
- **Failed:** **Retry** puts it back in the queue (the AI runs again).
- **AI tidy-up failed** (the AI refused or garbled this one report twice): fix the text and re-approve, or **Send without
  tidy-up** (admin only, reason recorded; it goes out exactly as written).
- **Held:** held by reason on the progress page links to the held list (admin: the Held tab; SA: `/uir/mcdo/held`): bulk-confirm AI-suggested McDo
  types, fix store links, add missing store details. The held sweep (every 10 minutes, 500 rows, oldest check first; it stops early when the run is short of time) re-checks held rows as a backstop.
- **Repeat — not sent:** later reports of the same ongoing equipment problem; **Send anyway** forces one.
- A locked row (sent, duplicate, uncertain, or mid-POST) never unlocks by editing, rejecting, deleting or re-approving; the UIR
  panel shows "edited after sending" or "no longer approved after sending".
- **Franchise store: not sent** (`skipped_franchise`): the report's post is marked franchise. It is never sent, and it is not
  counted as held, backlog or remaining. See "Franchise posts" below.

### Franchise posts (never sent)

A McDonald's post whose store is a franchise (not in McDo's corporate form) is marked **franchise**, either on Reconcile (queue
card, or **Change** / **Return to queue** on a classified card) or with **McDo store type** on the new/edit post form. The decision
is a row in `mcdo_detachment_recon` with `classification = 'franchise'`.

- **One write path.** Every classification change goes through `mcdo_change_classification` (compare-and-set: the caller sends the
  value it saw, a changed post answers `stale`, a linked post answers `linked`, an unchanged value writes nothing); a store link
  only ever clears a non-franchise row. The app side is
  `changeClassificationCore` in `lib/mcdo-stores/classify-detachment.ts`. The post form needs clients edit AND reports-sa edit,
  checked before any write; the post is saved first, then the type (a refusal says the post was saved).
- **Reset in the same transaction.** Trigger `trg_mcdo_recon_franchise_reset` on `mcdo_detachment_recon` calls
  `invalidate_mcdo_sends(..., 'franchise')` whenever a row enters or leaves franchise (insert, delete, change), so the post's
  unlocked reports go back to `received` and are decided again. A franchise post is never linked: both link writers (the
  Reconcile / import link `mcdo_link_store` and the Stores-page save `mcdo_save_store`) refuse it and write nothing, so change or
  return it on Reconcile first. Locked reports (sent, duplicate, uncertain, mid-POST) keep their state. A claimed report that has not started
  its POST is reset and never reaches McDo; the sender also re-checks franchise after a claim.
- **The classifier decides franchise first.** `settleFranchise` (`lib/mcdo-form/classify.ts`) moves a franchise post's received
  and held reports to `skipped_franchise` before the corporate form definition is needed, so it works even while the definition
  is unreadable. The approval kick decides franchise per report only.
- **Refused link.** When a Reconcile link is undone because the store is closed, the undo restores the post's previous
  classification inside the same transaction (`mcdo_link_store` returns `prior_recon`; `mcdo_unlink_store` takes it as
  `p_restore_recon`).
- **Post moved off McDonald's.** The franchise row is kept but does nothing while the post belongs to another client; if the post
  returns to McDonald's it is franchise again.
- **Rollback.** `docs/runbooks/2026-12-26-mcdo-franchise-rollback.sql`: a pre-use section, and a post-use section (database first,
  in one quiesced transaction, then the app). An app-only revert is not safe once a `skipped_franchise` report exists.

### Franchise list (read side)

Franchise reports are listed, not sent: the admin **Franchise** tab (`/dashboard/admin/mcdo-uir-stats/franchise`, badge = the count) and the
SA address `/dashboard/reports/securityassistant/uir/mcdo/franchise`. Each has a post and month filter, a pager and **Export CSV**
(`.../franchise/export`; narrative columns included, `when_text` and `actions_taken` too). Overview shows "N Franchise (not sent)" and
Progress a one-line count when N > 0.

- **One loader, session client, one scope.** `lib/mcdo-form/franchise-load.ts` (`loadFranchisePage`, `loadFranchiseAll`, `countFranchise`)
  always takes the caller's SESSION client; there is no service-role read and no in-memory widening. The `uir_mcdo_sends` row policy is the
  scope: an admin tier sees every franchise report. An SA profile holds `guard, supervisor, sa`, and the policy's supervisor arm admits whatever the
  SA can already read in `guard_uirs` (own posts, a temporary-coverage window, headed-client posts). **Owner answer (a):** the SA sees every
  franchise report they can already open (the same narrative is on the UIR page they can open); there is no loader-side narrowing, and the page
  copy says so. A different scope would be a policy change, proven in `supabase/tests/rls_uir_mcdo_sends.test.sql`.
- **Light read, then memory.** The loader reads every visible franchise report's light columns once (a bounded set, past the 1000-row cap),
  works out the effective post (`detachment_id`, else its store's post: the sender's rule), then filters, sorts (incident date newest first, id as
  tiebreak), counts and pages in memory, so a post with any number of stores still filters. The post picker comes from that same read
  (`loadFranchisePage` returns `posts`). The export reads narratives for the chosen ids in chunks under 100. The month is
  `uir_mcdo_sends.incident_day` (the PHT date).
- **Count.** The tab badge (`loadTabCounts`, which keeps the service-role client for Held and Needs attention) and the Progress line use
  `countFranchise(session client)`: a head count on `uir_mcdo_sends` with `state = 'skipped_franchise'`, never the full read.
- **Filters are strict.** `parseFranchiseFilter`: absent is no filter; a post that is not a uuid, a month that is not `YYYY-MM`, an empty value
  or a repeated key is invalid, never "no filter". The page then shows "That filter is not valid." with no data and no export link; the export
  route answers 400 and never calls the loader. Routes build their record with `searchParamsRecord` (`getAll` per key), never `Object.fromEntries`.
  The filter form is a small client component that leaves an unselected control out of the URL.
- **Who may open which address.** Admin tab and admin export: `gateMcdoPage()` (reports-admin view) and the admin tier; the export is
  `requireAdmin()` plus the reports-admin view, else 403. The SA address and SA export are for a non-admin SA: an admin who can view
  reports-admin is redirected (the export: 307) to the admin address with the same query before any read; any other admin-tier caller (including
  the `sa`-role exception) gets 404 / 403, so the SA address never falls through to the admin-wide row arm. The SA Progress franchise line shows only
  for a non-admin caller.

### Roving posts (store picked per report)

A **roving** post is one guard covering several McDonald's stores (`mcdo_detachment_recon.classification = 'roving'`). Its reports are sent to the
store each report is about, not to a store linked to the post.

- **Store resolution (the effective pick).** `guard_uirs.mcdo_store_id` is the report's pick. It counts only while the report's effective post
  (`detachment_id`, else its site's post) is classified roving AND the (post, store) pair is on that post's list (`mcdo_roving_stores`); otherwise it
  is ignored and kept as history. Defined once in SQL (`mcdo_effective_pick`) and mirrored in `lib/mcdo-form/load.ts` (`facts.roving`: null = not a roving
  post, else `{ pickedStoreId }`; the store is read by id, so a store linked to a post of its own can be picked). Roving with an effective pick sends to that
  store; roving without one is held **`no_roving_pick`** ("Store not picked (roving)", `payload.ts` `noStoreHold`), never `no_store_link`; franchise and every
  other post resolve exactly as before. A pick for a store later removed from the list stops counting, so an unsent report goes back to held.
- **Repeat chains.** With an effective pick the chain key is `store:<pick>|<colour>|<type>` (`mcdo_chain_group`, 4 arguments), so a report for store A is never
  a repeat or update of store B's case. Without one the key is exactly the old one. A store on a roving list that also has its own post gets two chains (accepted).
- **Two guards on the pick column.** `guard_uirs_mcdo_pick_insert` (BEFORE INSERT) drops a pick that is not effective (the report still files, so a guard
  never loses a report to a stale pick, offline replays included). `guard_uirs_mcdo_pick_keep` (BEFORE UPDATE OF `mcdo_store_id`) lets no session role change it
  (42501); every later change goes through `mcdo_set_uir_store`.
- **RPCs (SECURITY DEFINER, service_role only).** `mcdo_edit_roving_store(p_detachment_id, p_client_id, p_store_id, p_add, p_actor)` adds or removes one listed store
  and re-decides the post's unlocked reports in the same transaction (answers `not_mcdo | not_roving | no_store | closed | ok` + `changed`; a change that changes nothing
  resets nothing). `mcdo_set_uir_store(p_uir_id, p_expected, p_store_id, p_actor)` is the compare-and-set pick: `p_expected` is the RAW stored value, a sent, uncertain
  or mid-POST report answers `locked` and is never re-sent (answers `ok | missing | not_roving | not_on_list | stale | locked`). The app callers are below (Held batch, UIR page).
  `mcdo_roving_pick_counts_by_detachment()` counts held `no_roving_pick` reports per post.
- **Picking the store (Held tab, UIR page).** `saveHeldStores(items)` (batch, at most 200, reasons shown as "Store not picked (roving)") and `setUirMcdoStore(uirId, expected, storeId | null)`
  in `uir/mcdo/actions.ts` call `savePicksCore` (`lib/mcdo-form/roving-pick.ts`): one `mcdo_set_uir_store` per item, answers mapped to saved / stale / refused / failed (audit
  `mcdo_send.pick_store`). Both take the role + `reports-sa` edit gate and the caller's OWN row scope (a covering SA reads but never re-points a report); the batch checks scope
  for every item before any write. The Held rows carry the post's stores from `loadRovingOptions`, which also returns the RAW stored pick (`stored`): the UI sends it as
  `p_expected`, so a report whose store left the list (effective pick null) can still be re-picked. The UIR page shows the same choice (`McdoStorePickField`, any review
  status) and a read-only line once the report is sent; the approve step says "Pick the store above." for a roving report with no store.
- **Guard form picker.** `guard/uir/new` reads each roving post's open list with the guard's session client (rides the page data like the post list, so it works offline) and the
  form shows a required "Which store?" select (`mcdo_store_id`) once a roving post is chosen; switching post clears it. The choice travels in the form data, so the offline queue
  item carries it; `submitGuardUIR` inserts it when it is a uuid, and the BEFORE INSERT guard drops a stale one (the report still files). The field is conditional, so a restored
  draft cannot refill it: the guard picks the store again. A failed list read shows the form without the picker (the report is then held as not picked).
- **Recon trigger widened.** `trg_mcdo_recon_franchise_reset` now also fires for roving: entering or leaving roving re-decides the post's unlocked reports, and
  leaving roving deletes the post's list first (a Reconcile link, a Stores-page save and a reclassification all do it). `trg_stores_zz_mcdo_post_move` re-decides
  the fallback reports of a site that moves between posts. A list edit and both triggers wait out in-flight approvals of the post's reports (row locks in id order)
  so a report approved at the same moment is decided with the new list.
- **Reconcile list.** On **Reconcile > Intentionally unlinked**, a roving card has **Stores this post covers**: add (search over every open store, linked or not)
  and remove, for admins and supervisors with reports-sa edit (`editRovingStore` in `reconcile/actions.ts` -> `editRovingStoreCore`, `lib/mcdo-stores/roving.ts`;
  audit `mcdo_recon.roving_store`). The card shows "N held: store not picked" linking to the Held tab filtered to that reason. The store-import **Undo** refuses without changing
  anything when an imported store is on a roving list or picked on a report (the foreign keys are RESTRICT: the one-transaction delete raises 23503 and rolls back).
- **Lock order.** `mcdo_stores` -> `detachments` -> recon row -> roving rows -> `guard_uirs` -> `uir_mcdo_sends` -> chain marks last. Proof: `npm run test:mcdo-lock-order`
  (`scripts/mcdo-form/lock-order-concurrency.mjs`, not part of `verify`).
- **Lock order of the store RPCs (`20270116100200`, #2529 #2549 #2550 #2551 #2552).** Stores first (ascending id), then the post, then the recon/list rows, report rows and send rows:
  `mcdo_save_store`, `mcdo_link_store`, `mcdo_unlink_store` (restore mode locks its own store and the listed stores in one ascending loop) and `mcdo_delete_stores` all lock the post
  `FOR NO KEY UPDATE`. `mcdo_link_store`, `mcdo_unlink_store` and `mcdo_save_store` with `p_link = 'link'` then re-check its client under that lock (`not_mcdo`, nothing written);
  `mcdo_delete_stores` takes only store ids and re-checks nothing, and `mcdo_save_store` re-checks only when it links. `mcdo_lock_send_rows` takes a save's send-row locks without writing. On `40P01` the app retries once a
  keep (fields-only) store save and the token-mode unlink RPC; `mcdo_link_store` gets one attempt; since `20270118150000` (issue 2895) a link or unlink store save carries the post the editor saw (`p_expected_detachment_id`, `p_check_expected`) and is retried once like the others: a rerun that finds another editor's link answers `changed` instead of overwriting it, and a second deadlock shows the same-moment text. Residuals E1/E1b/E2/E3 (issue 2840)/E4 (issue 2866) are listed in the migration header; E4 is closed: the import confirm and the import Undo are one transaction each under one shared advisory lock (below), no longer unordered chunked updates.
  **Import commit (`20270120110000`, issue 2866, plan 2026-12-04-mcdo-import-split PR B1).** `mcdo_import_commit` (service_role only, SECURITY INVOKER) is the whole import confirm in one transaction: advisory lock (only this function and `mcdo_import_revert` take it, always first, so confirms and Undos run one at a time) -> import row `FOR UPDATE` -> the written stores ascending `FOR NO KEY UPDATE` -> the posts of stores whose code changes ascending `FOR NO KEY UPDATE` -> writes. It answers `committed | stale | payload_changed | not_preview | legacy_partial`; `stale` = the store list the app read (count + every row contained in `to_jsonb(row)`) or the newest committed import id moved. It builds the Undo record (`pre_image`) from the locked rows, takes `committed_at` from the database (strictly after every earlier one) and is idempotent per `commit_attempt`. A `set` key present with null writes null. Since PR B2 the import confirm calls it once per attempt. Proof: pgTAP `mcdo_import_commit.test.sql`, probe cases I1-I5 of `npm run test:mcdo-lock-order` (I3 has the red control).
  **Import fence and one-transaction Undo (`20270120130000`, issues 2866 and 3076, PR B2).** Confirm and Undo are ONE transaction each, both taking the SAME advisory lock first (`pg_advisory_xact_lock(hashtext('public.mcdo_import_commit'))`): no commit can land in the middle of an Undo (a commit landing mid-Undo was overwritten yet stayed committed), and no half-applied import can be made any more. `mcdo_import_revert(p_import_id, p_actor, p_attempt, p_audit)` (service_role only, SECURITY INVOKER; idempotent per attempt like the commit: `mcdo_store_imports.revert_attempt` records the call that reverted the row, the same attempt again answers `reverted` (its counts are the Undo record's lengths, not the real ones) and writes nothing; the `mcdo_import.revert` audit_log row is written INSIDE the Undo transaction from `p_audit` = `{actor_email, actor_role, ip, user_agent}` (the app resolves the actor, who must still be admin-tier; the function counts `detachmentsSkipped` itself after locking the stores, audits it and answers it; `anonymous`/`system` refused with P0001 before any write; an insert failure rolls the Undo back; the replay and every non-reverting answer write none); the immediate held-send re-check stays in the app and is best effort, the 10-minute hold sweep (`sweepHeld`, run by the mcdo-form-send cron) is the backstop, any other call on a reverted row answers `not_committed`) takes: advisory lock -> import row `FOR UPDATE` -> the inserted and updated stores ascending `FOR UPDATE` -> their linked posts ascending `FOR NO KEY UPDATE`; deletes the inserted stores in ONE statement (a RESTRICT reference raises 23503 and everything rolls back, the import stays committed), restores each updated store (a key present in the Undo record is written, null included; an absent key is left alone; only the `StoreBefore` columns), and marks the row reverted. Answers `reverted {deleted, restored} | not_committed {import_status} | no_undo | bad_version | newer`; P0002 for an unknown import; 55P03 when the advisory lock waits longer than 5 s. The fence (`mcdo_store_imports_fence`, a BEFORE UPDATE trigger) refuses with 55000 a `pre_image` change on any transition except preview -> committed, and a `parsed_payload` change on a non-preview row or without `payload_rev` + 1, so a request of the old app (pre-image save, unchecked Revise) can no longer half-apply an import or replace a committed Undo record; it was applied BEFORE B2 merged (cutover: fence, 15-minute drain, zero previews holding a pre-image, and no import Undo started or in flight on the old app across the switch (admins reload the Import page): an old-app Undo writes the stores without the lock and ends with a status-only update the fence lets through, so one overlapping a new Confirm would overwrite it; merge). A legacy preview that holds a pre-image (stopped half-way) makes every confirm answer `legacy_partial`; the owner discards it under Import history (status -> discarded, which the fence allows; the stores it already changed stay as they are). Proof: pgTAP `mcdo_import_commit.test.sql` (`fence_*`, `revert_*`), probe case I5 of `npm run test:mcdo-lock-order` (a commit holding the lock blocks the Undo of the previous import, which then answers `newer`).
  **Import history row and notice outbox (`20270122110200`, issues 3152, 3012, 2967).** `mcdo_import_commit` now takes `p_actor`, `p_audit`, `p_notices` (12 arguments; the 9-argument function is dropped, so no audit-free commit stays callable). Inside the commit transaction it checks the actor exactly as `mcdo_import_revert` does (active, admin-tier, profile row locked; `P0001 mcdo_import_commit_bad_audit` / `mcdo_import_commit_actor_not_admin`), validates the whole V1 notices skeleton (`22023`), stores `notices` on the committed row and inserts the ONE `mcdo_import.commit` audit_log row; a failed insert rolls the commit back, the same-attempt replay writes nothing. Six columns on `mcdo_store_imports`: `notices`, `notices_done` and `notices_emailed` (integer[] of item indices), `notices_claim`, `notices_claimed_at`, `notices_sent_at`. Delivery (`lib/mcdo-stores/import/notice-outbox.ts`): a token claim with a 15-minute lease, then per item a token-guarded dispatch UPDATE, the send, and a token-guarded progress write; a failure is never counted as delivered (`judgeOutcome`), a failing item does not stop the others, the Undo trigger `mcdo_store_imports_notices_on_revert` cancels what is still owed. Delivery is at-least-once (one item may repeat after a crash; the provider key collapses an unchanged email). Who delivers: `afterCommit` (items start only in the action's first 20 s) and the mcdo-form-send cron, which runs `step('import-notices')` first in the deferred phase on EVERY tick (an item starts only while 20 s remain to the 60-s limit; a row owed over 30 minutes that the run could not finish is a step error on Cron health). Switch: unmarked, auto-applied after the merge; until the new deploy is live the OLD app's Confirm gets PGRST202 and answers "did not go through", nothing half-written. Rollback: `2027-01-22-mcdo-import-commit-audit-rollback.sql` (generated; ACCESS EXCLUSIVE lock first, refuses with P0001 while a notice is owed; rehearsed by `mcdo_import_commit_audit_rollback.test.sql`).
  Rollback order, newest first: `2027-01-22-mcdo-import-commit-audit-rollback.sql` (waits until nothing is owed, app rolled back first), `2027-01-20-mcdo-import-fence-rollback.sql` (app rolled back first; refuses while the 12-argument `mcdo_import_commit` exists), `2027-01-20-mcdo-import-commit-rollback.sql`, `2027-01-18-mcdo-save-expected-rollback.sql` (app rolled back first), `2027-01-16-mcdo-roving-lock-order-rollback.sql` (refuses while the 8-argument `mcdo_save_store` exists), `2027-01-12-mcdo-store-edit-keeps-unchanged-rollback.sql`, `2027-01-08-mcdo-keep-unchanged-pick-held-rollback.sql`,
  then the roving runbook below (the 2027-01-16 and 2027-01-08 generated ones guard their order in SQL: 01-08 refuses while the 01-16 or the 01-12 objects exist; the 2027-01-12 one has no guard, so follow this order by hand; the roving runbook's roll-forward re-applies all eight migrations in filename order and ends with a catalog check).
- **Rollback.** `docs/runbooks/2026-12-28-mcdo-roving-rollback.sql` (migration `20261228100200_mcdo_roving_stores.sql`): revert the app deploy FIRST, always (Reconcile and the store-import undo
  read `mcdo_roving_stores` on every load, so a database-first rollback breaks them even with no list yet; once a list or pick exists the worker also writes
  `no_roving_pick` before it checks the pause), wait for the in-flight run, then the database transaction. Make no store-import undo between the two steps. The
  migration is re-runnable from the rolled-back state (roll-forward steps in the runbook header).

**Operator SQL.** Manual changes to `guard_uirs`: one statement per id, in ascending id order (never a multi-row UPDATE), while McDo
sending is on. Why: the statement-level sync triggers (`trg_mcdo_send_sync_ins` / `_upd`, via `mcdo_sync_guard_rows`) and the app
writers (`lib/uir/bulk.ts`, waves of 8) all lock rows in id order, and an ad hoc multi-row UPDATE can take its locks in a different
order and deadlock with them. The database cannot enforce this, so it is a rule for whoever runs the SQL (issue 2256).

## C. Reading the progress page

`/dashboard/reports/securityassistant/uir/mcdo` (card "Sent to McDo" on the approved UIR page) is the SA's read-only view: an SA sees
counts for their own UIR scope. An admin who can see the reports-admin section is redirected to the admin Progress tab
(`/dashboard/admin/mcdo-uir-stats/progress`), which shows every store; `/uir/mcdo/held` redirects to the Held tab the same way. Pace and estimate always use the GLOBAL numbers, so an
SA's estimate equals the admin's.

- **Backlog bar:** "N of M sent" (sent + duplicates + repeats are done) with the percentage in words. The thinner bar below is
  **held**: stuck items stay visible and are not counted as done.
- **Backlog done up to <date>:** the day before the oldest incident day still unfinished (received, awaiting AI, queued,
  sending, uncertain or failed). An older held row does not hold it back; "N held, not counted" says how many are set aside.
- **Estimate:** remaining ÷ planned daily limit over sending-window days, assuming Continue is pressed. It shows the reason
  instead when the backlog is off, paused or blocked.
- **Tiles:** sent today vs today's limit, daily limit and backlog day, 7-day average, failed + unsure.
- **Daily chart:** sent per day for the last 30 PHT days, backlog vs new, failures marked (with a table toggle).
- **Panels:** by state; held by reason (each links to the held list); by incident month (sent vs remaining, for checking
  month by month); by McDo colour; stores with the most still to send; New UIRs (sent today, last 7 days, average minutes
  from approval to sent); AI tidy-up.
- **AI panel:** counts tidied / no fixes needed / waiting for the AI / failed on this report. **Dollars are admin-only**
  (owner 11-13): admins see this month's spend against the cap plus one bar per API account; everyone else sees only a banner
  once spend passes 80 % (and the "budget used up" banner at 100 %).
- **Banners:** not production, send paused, AI paused, form changed, backlog paused, awaiting Continue, backlog off, new-lane
  cap, backoff, stalled (new / backlog), AI budget unreadable or high.
- Test sends are labelled "Test send — not in McDo's form" and are excluded from every count.

### Send as CASE CLOSED (per-type tick)

The Mapping editor has a "Send as CASE CLOSED" tick per type (`mcdo_type_mappings.send_case_closed`, migration `20261216110000`). A ticked
type goes to McDo as CASE CLOSED even when the incident is 30 days old or less; unticked types stay FOR FOLLOW-UP until day 31. Precedence
(`defaultStatus` in `lib/mcdo-form/status.ts`): an SA-chosen status wins; an open ongoing-equipment chain keeps FOR FOLLOW-UP / PROGRESS
REPORT TO FOLLOW; otherwise ticked means CASE CLOSED; otherwise the 30-day rule. The status is computed when the payload is built, and a
tick change goes through `mcdo_save_type_mapping` (new last argument `p_case_closed`), so it re-checks that type's unsent reports like any
mapping change. The seed ticks the non-incident types (information, policy violations, complaints, cash and uniform matters, and so on);
accidents such as "Other Accident" stay unticked. A per-report McDo type override uses the tick of the report's own mapping row (false when it has none).
The held sweep that re-checks every held report after a tick (or any mapping or store change) runs every 10 minutes (UTC minute 0, 10, 20 ...), 500 rows per pass, oldest check first, and stops early when the run is short of time, so about 3,000 held rows are all re-checked within roughly an hour rather than a day.

## D. Where the code lives

| Area | Files |
|---|---|
| Cron | `app/api/cron/mcdo-form-send/route.ts` (every minute, `maxDuration` 60, `withCronHealth(mcdoFormSend)`, `vercel.json`); the work is `runSender` in `lib/mcdo-form/sender.ts` |
| Engine | `lib/mcdo-form/`: `franchise-load.ts` and `franchise-csv.ts` (the Franchise list read side), `classify.ts` (holds, chains, dry payload), `repeats.ts`, `status.ts`, `mapping.ts`, `payload.ts`, `definition.ts`, `incident-time.ts`, `store-number.ts`, `ai-presend.ts`, `ai-type-suggest.ts`, `pace.ts` (allowance, quota, estimate, stalled), `forms-client.ts` + `targets.ts` (prod-only guard), `events.ts` (audit + notices), `load.ts` |
| Approve step | `lib/mcdo-form/approval.ts`, `approve-preview.ts`, `colour-hints.ts`; `components/reports/McdoApproveFields.tsx`; `uir/actions.ts` (`setUirStatus`, `setUirStatusBulk`) |
| UIR screens | `components/reports/McdoSendChip.tsx`, `McdoSendPanel.tsx`; `app/dashboard/reports/securityassistant/uir/mcdo/` (`page.tsx`, `McdoProgressView.tsx`, `actions.ts` row actions incl. the roving pick, `held/` with its in-row store picker, `franchise/` with its `export/` route and `FranchiseView.tsx`); `lib/mcdo-form/progress.ts`; `lib/mcdo-form/roving-pick.ts` (pick options + save core), `uir/[id]/McdoStorePickField.tsx`; guard form: `app/dashboard/reports/guard/uir/new/` (`page.tsx`, `GuardUirNewForm.tsx`) and `guard/uir/actions.ts` |
| Admin | `app/dashboard/admin/mcdo-uir-stats/` (`page.tsx`, `McdoSettingsClient.tsx`, `OverviewBody.tsx`, `McdoSendingTabs.tsx`, `franchise/` (tab and export), `load-page.ts`, `actions.ts`, `SendLists.tsx`, `MappingEditor.tsx`, `TestSendPanel.tsx`, `McdoImportCard.tsx`, `block-reasons.ts`) |
| Import | `lib/mcdo-form/import/` (`reduce-workbook.ts` browser-side, `match.ts`, `chunks.ts`, `apply.ts`) |
| Store screens | `lib/mcdo-stores/mcdo-sends.ts` (`invalidateMcdoSendsForDetachments`, `loadRovingPickCounts`), called from the McDonald's stores reconcile and store-edit actions; `lib/mcdo-stores/roving.ts` (a roving post's store list edit; UI `reconcile/RovingStoresEditor.tsx`), `lib/mcdo-stores/classify-detachment.ts` (franchise and other classifications), `post-store-type.ts` (post form) |
| AI keys | `lib/ai-grammar/keys.ts`, `key-pool.ts`, `runModelAs` in `review.ts` |
| Database | migrations `20261119100000`–`100400` (tables, trigger, attempt/receipt/claim RPCs, mapping seed, key slots, `ai_grammar_apply_system`, `uir_mcdo_progress`); `20261226100000` (franchise: state, trigger, `mcdo_change_classification`, link/unlink restore); pgTAP in `supabase/tests/*mcdo*`; `20261228100200` (roving: `mcdo_roving_stores`, `guard_uirs.mcdo_store_id`, effective pick, both pick guards, list and pick RPCs; rollback `docs/runbooks/2026-12-28-mcdo-roving-rollback.sql`) |

Safety model in one paragraph: one cron run at a time under a lease; a row is claimed, an immutable attempt is written BEFORE
the POST, the receipt goes in `mcdo_receipts` after it; a crash between the two leaves the row `uncertain`, never resent. Rows
with a receipt or an unresolved attempt are locked against every edit path. Microsoft does not validate answers, so
`buildAnswers` is the only guard (see section 2).

## Looser duplicate matcher (issue 2387)

The exact import matcher (`lib/mcdo-form/import/match.ts`: same store, same day, same McDo type, one-to-one) leaves most hand-filed EAGLEWATCH responses unpaired. A second, opt-in tier pairs them by store + day + a description fingerprint. It never overrides tier 1 and sends nothing to McDo.

- **No narrative leaves the browser.** `desc-sig.ts` (shared by browser and server, so the same text gives the same hashes) turns "What happened" + "How did it happen" (the two answers the sender fills, joined by `composeDescription`) into a bottom-64 MinHash of word 3-shingles (signed 32-bit, ascending, `FORMAT_VERSION` stored) plus the normalised numbers / times / amounts (`desc_nums`, max 32; overflow flags `nums_overflow` and the row never loose-matches). Only EAGLEWATCH rows carry them: `chunks.ts` validates every field and refuses a fingerprint on another agency's row; the table CHECKs repeat it. Missing description columns mean "unavailable", never zero.
- **Matcher (`match-loose.ts`, pure).** Day key = the When date (else DATE REPORTED), type ignored. Hard rejects: different number sets (an empty side against a non-empty one included), a When time more than 90 minutes from the UIR's PHT incident time, an unusable / template / too-short text. Then Jaccard over the bottom-k of the union >= 0.35, unique best both ways, margin >= 0.15 on both sides.
- **Two populations (`loose.ts`).** The comparison population is EVERY non-deleted McDo-client UIR of that store + day in any review or send state (read from `guard_uirs`, not only `uir_mcdo_sends`: a pending-approval twin has no send row). Only the mutation subset is ever applied: unlocked, not `uncertain`, no receipt, not a repeat-chain member (`skipped_repeat` rows and their whole chain stay out, because `repeats.ts` cannot let a later anchor suppress an earlier queued member). Sent / uncertain / other matches are listed, never touched ("already sent: probably entered twice in McDo, ask McDo to delete one").
- **Preview, apply, undo.** `previewLooseDuplicates` stores the reviewed pairs as proposal columns on `mcdo_form_import_rows` under a fresh `preview_id` (`mcdo_loose_preview_store`). `applyLooseDuplicates(importId, previewId)` claims that generation atomically (`mcdo_loose_apply_claim`: one apply per generation; a re-check mints a new id, so an older tab is refused), re-computes the pairs, and writes only reviewed pairs that still hold through `mcdo_import_apply_match(..., p_link_kind => 'duplicate_loose')` (pinned to the previewed `input_rev`; refuses `uncertain` and chain rows). The receipt stays `source = 'duplicate'`; the link kind carries the provenance. `undoLooseDuplicates` proves each link under lock (`mcdo_loose_undo_link`: the import row, the UIR, `link_kind = 'duplicate_loose'` and the receipt THIS row wrote via `mcdo_receipts.import_row_id`) and refuses anything changed since. The call is also bound to the link the caller read: `mcdo_loose_undo_link(p_import_id, p_response_id, p_uir, p_actor, p_preview_id)` compares `p_preview_id` with the row's `preview_id` under the row lock (`undoLooseLinks` reads it with the links), so a pair re-checked and re-applied since is not cleared by a delayed call; a call without the id (NULL, the old app's four-argument call, kept resolvable through the default) answers `changed` and does nothing. The bulk undo is NOT a rejection (#2721, migration `20270113100100`): `mcdo_loose_undo_link` deletes the pair that `mcdo_clear_duplicate` and the undone trigger just recorded, in the same transaction (only a row written by that transaction), so the next check can propose it again; only a single clear from a report page records a rejection. `mcdo_clear_duplicate` also clears the import-row link of a LOOSE (`duplicate_loose`) match, so the response can pair with its true UIR next time; a tier-1 link stays (base behaviour), so a cleared exact match is not re-applied by the next cumulative workbook import (migration `20261224100200`).
- **Gates.** All three actions carry `requireAdminSectionEdit('reports-admin')`, the rate limit, UUID validation and an audit row (counts only). The card's tick "Also skip N likely duplicates" defaults OFF; the owner reviews counts and a spread of sample pairs (lowest scores always included) before applying.
- **Rollback.** `scripts/mcdo-form/gen-loose-duplicates-rollback.mjs` generates `docs/runbooks/2026-12-24-mcdo-loose-duplicates-rollback.sql` (remap loose links, restore the CHECK, the 7-argument apply function, the old `mcdo_clear_duplicate`); the same generator also writes `docs/runbooks/2026-12-24-mcdo-clear-duplicate-keep-tier1-rollback.sql`, which undoes only migration `20261224100200`. Run the FULL runbook (`2026-12-24-mcdo-loose-duplicates-rollback.sql`) before the lock-order rollback, which now refuses while the 8-argument apply function exists. The full order is: `2027-01-08-mcdo-duplicate-rejections-rollback.sql`, then `2027-01-13-mcdo-loose-bulk-undo-rollback.sql`, then the FULL runbook, then the lock-order rollback; step 1 of the FULL runbook enforces the first part (it refuses while the duplicate-rejections migration `20270108100700` is live), checked by the same arm (`20270114100100-mcdo-keep-tier1-rollback-order`). The small runbook has its own order, enforced by a precondition (arm `20270114100100-mcdo-keep-tier1-rollback-order`): run it AFTER `2027-01-08-mcdo-duplicate-rejections-rollback.sql` when that migration is live, and never after the full runbook (the full one already restores the base body).
- **After deploy.** Old import rows have no fingerprint: one fresh workbook import is needed before the check can measure anything.

## Reports survive a store edit, and hand-cleared pairs stay cleared (issues 2524, 2722, 2399)

- **Store-edit marker (`app.mcdo_store_edit`).** A Stores-page save (`mcdo_save_store`) and a roving-list edit (`mcdo_edit_roving_store`) re-decide the reports of the posts they touch inside their own transaction. They set the transaction-local setting `app.mcdo_store_edit` (the store id) for those re-decisions, and `mcdo_apply_state_rules` then leaves a report whose effective pick is a valid DIFFERENT store, and whose stored `chain_group` equals the one the rules compute, completely alone in EVERY unlocked state (no update, no event; its hold, `ai_tidy`, `prepared_input_rev`, `ai_failures` and `input_rev` stay, so an admin's "send without tidy-up" is not undone, #2722; a report held `ai_failed` is left alone first, as before); if the group differs it is re-decided keeping its `ai_failures`; a report whose pick is the edited store, or that has none, is reset as before. Separately, `mcdo_change_classification` takes the store ids the Reconcile card showed (`p_seen_stores`, NULL = no check) and answers `list_changed` instead of deleting a roving post's list that differs from it; the card re-reads itself. The post form sends an empty list, so it cannot drop a non-empty roving list. The marker is cleared before the call answers. `updateMcdoStore` does NOT call `invalidate_mcdo_sends` again after the save: a second call outside the transaction has no marker and would release those held reports.
- **`mcdo_duplicate_rejections(response_id, uir_id, cleared_by, cleared_at)`.** `mcdo_clear_duplicate` records every LOOSE pair it clears (a tier-1 link is kept and not recorded). The loose preview never proposes a recorded pair (`previouslyCleared`; such a pair is not also counted as "too different"), and `mcdo_import_apply_match` refuses it for EVERY link kind under the send-row lock with `pair_rejected` (a later exact match, or a concurrent import whose preview predates the clear); `applyImport` adds it to its `stale` tally, not its error tally. RLS on, no policies; service_role reads and inserts. The migration backfills the pairs still readable from import rows with `proposal_outcome = 'undone'` (`cleared_by` null); clears whose import row a later preview already wiped cannot be recovered. An AFTER UPDATE trigger on `mcdo_form_import_rows` (`mcdo_import_row_undone_rejection`) records the pair whenever a row becomes `undone`, so a clear that ran the old body during the migration is recorded too (the bulk undo's pair is removed again by `mcdo_loose_undo_link`, #2721); the migration locks the table (SHARE ROW EXCLUSIVE) before the backfill. A second trigger, BEFORE UPDATE OF `linked_uir_id` (`mcdo_import_rows_refuse_rejected_link`, function `mcdo_import_row_refuse_rejected_link`), raises P0001 (`cannot link a rejected pair`) on any UPDATE that changes `linked_uir_id` to a non-null report whose (response, report) pair is recorded, whoever runs it, not only `mcdo_import_apply_match`. An INSERT, or an UPDATE that keeps the existing link, does not fire it. A new code path that UPDATEs a row's link to a recorded pair (for example a "take a rejection back" action) must delete the `mcdo_duplicate_rejections` row first, in the same transaction, or it gets that P0001.
- **Rollback.** The migration that adds `p_preview_id` (`20270113100100`) goes live BEFORE the app that sends it (the old app's bulk undo answers `changed` until then), and its rollback runbook runs only AFTER that app is rolled back (it drops the five-argument signature, so the new app's call would fail with function-not-found). `scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs` (`--check` in CI) generates `docs/runbooks/2027-01-08-mcdo-keep-unchanged-pick-held-rollback.sql` (`mcdo_apply_state_rules`, `mcdo_edit_roving_store`, `mcdo_save_store` back to their `20261228100200` bodies), `docs/runbooks/2027-01-12-mcdo-store-edit-keeps-unchanged-rollback.sql` (`mcdo_apply_state_rules` back to its `20270108100600` body, `mcdo_change_classification` back to its 6-argument `20261226100000` body), `docs/runbooks/2027-01-08-mcdo-duplicate-rejections-rollback.sql` (`mcdo_clear_duplicate` and `mcdo_import_apply_match` back to their `20261224100200` / `20261224100000` bodies, and both triggers, `mcdo_import_rows_undone_rejection` and `mcdo_import_rows_refuse_rejected_link`, dropped with their functions; the table stays) and `docs/runbooks/2027-01-13-mcdo-loose-bulk-undo-rollback.sql` (`mcdo_loose_undo_link` back to its four-argument `20261224100100` body, the five-argument one dropped). Fix the generator, never the runbooks.
