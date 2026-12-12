# GADC / McDonald's curriculum — Taglish register + safe-edit rules

> Canonical style note for curriculum `gadc_mcdonalds` ("McDonald's (GADC) Client Track").
> Applies to **all 5 modules / 59 exam questions**. Register applied to module 4 first,
> then to modules 1, 2, 3 and 5 on **2026-08-18** (47 questions rewritten in place).
> Not dated-snapshot material — keep this current; it is the reference future edits are held to.

**Why this file exists:** the question bank was originally authored in formal, academic
Tagalog. It was rewritten into the Taglish that guards actually speak. Nothing in the
schema records that decision, so the next person to touch these questions would have no
reason not to write formal Tagalog again. This is that record.

---

## 1. Scope and stakes

| | |
|---|---|
| Curriculum key | `gadc_mcdonalds` |
| Modules | 5, all `published`, all `content_language = 'tl'` |
| Questions | 59 total — M1:10, M2:12, M3:15, M4:12, M5:10 |
| Assignment | **client-wide** to McDonald's (`training_curriculum_assignments.client_id`), not per-detachment |
| Reach | every guard at a McDonald's detachment (~197 at the time of the rewrite) |
| Recorded history | 155 exam attempts · 8 guards attempted · 6 passed · 21 module completions (as of 2026-08-18) |

Because the assignment is client-wide, anything that invalidates this curriculum
invalidates it for the whole McDonald's population at once. Edits here are not low-stakes.

---

## 2. The register

**Audience:** Filipino security guards deployed at McDonald's. Many are not academic
readers. Content must stay *identical in meaning* — only the **register** changes.

### Golden rule

**Nothing about the answer may change.** You rewrite wording only. If a rewrite would make
a wrong option arguably right, or the right option arguably wrong, it is wrong — rewrite it
differently.

### Formal → guard Taglish

| Formal Tagalog (avoid) | Guard Taglish (use) |
|---|---|
| `Bagama't mahalaga…` | `Mahalaga nga…, pero…` |
| `upang` | `para` |
| `samantalang` | `pero` |
| `sapagkat` / `subalit` / `datapwat` | `kasi` / `pero` |
| `ay nagsisilbing X` | `X ito` / `ginagamit ito bilang X` |
| `ang pakahulugan / kahulugan ng` | `ang ibig sabihin ng` |
| `ipinagbabawal` | `bawal` |
| `pinahihintulutan` | `puwede` |
| `nagbibigay ng oportunidad para sa pagnanakaw` | `madaling manakaw` |
| `isinasagawa ang pagsusuri` | `sinusuri mo` |
| `ang isang security personnel` | `ikaw` / `ang guard` |

### Rules

1. **Second person — talk to the guard.** `mo`, `mong`, `ikaw`, `ka`.
   "Ano ang dapat **mong** gawin?" not "Ano ang dapat gawin ng security guard?"
2. **Everyday connectors:** `kasi`, `pero`, `tapos`, `gaya ng`, `kahit`, `nga`.
3. **Keep the English words guards actually say.** `shift`, `report`, `customer`, `counter`,
   `parking`, `drawer`, `safe`, `store`, `policy`, `ID`, `CCTV`, `manager`, `security`.
   Do **not** deep-Tagalog these.
4. **Keep GADC / legal / named terms verbatim.** `Republic Act 5487`, `UIR`, `Pershing cap`,
   `Anthropometry`, `Initial / Primary / Secondary Descriptive Point`, `Count Back Procedure`,
   `large bills`, `skimming`, `pilferage`, `qualified theft`, `Salisi`, `Budol Budol`,
   `Laglag Barya`, `Palit Barya`, `Usog Upuan`, `S Formation`, `Code Blue`, `Tickler`,
   `MIC`, `Shift Leader`, `RGM`, `MDS`, `HAVI`.
5. **Short sentences.** Break long formal clauses into two.
6. **`Puwede` / `Bawal`** for permission and prohibition.
7. **Professional, not sloppy.** No slang (`grabe`, `sobrang`), no txtspk, no `po` / `sir`.

Single-word or proper-noun options (`Sincerity`, `Service`, `Courtesy`, job titles,
durations like `5 minuto`, named techniques) are **left verbatim** — there is no formal
register to strip, and rewording them risks the answer key. Roughly a third of options
across the bank are legitimately unchanged for this reason.

### Frozen structure

- `position` — unchanged (this bank is **1-based**; see §3).
- `options` — exactly 4, keys `A` `B` `C` `D` **in that order**. The option at key `B` stays
  at key `B`, rewritten in place. Never reorder, swap or renumber.
- Each option must still assert the **same proposition** it asserted before.
- `correct_key` — never written. The option at that key must remain correct.
- `explanation` — exact shape:

  ```
  <one or two plain sentences saying why the right answer is right>

  Bakit hindi ang ibang sagot:
  • A — <why A is wrong>
  • C — <why C is wrong>
  • D — <why D is wrong>
  ```

  Bullets cover **only the three wrong options**, in A→D order, skipping the correct key.
  Bullet char `•`, separator em dash `—`, and the blank line before the header is required.
- `hint` — one short sentence nudging toward the answer without naming it.

### Reference example (live module 4, position 6)

> **stem:** `May dumating na nag-aangkin ng nawalang gamit. Ano ang dapat mong gawin bago mo ito ibigay?`
> **hint:** `Dalawa ang kailangan mo: patunay na kanya nga, at kopya ng ID niya.`
> **explanation:** `Ang detalyadong description at ang litrato ng ID ang proteksyon ng store para hindi mapunta sa maling tao ang gamit.\n\nBakit hindi ang ibang sagot:\n• A — Bawal humingi o tumanggap ng pera — paglabag ito sa bribery at ethics policy.\n• C — Hindi patunay ang basta pagturo lang; nalalaktawan nito ang mahalagang verification.\n• D — Sapat na ang naka-duty na MIC o Shift Leader bilang saksi — hindi kailangang hintayin ang RGM.`

---

## 3. ⚠️ How to edit these questions safely

**Do not use the admin exam-import textarea on this curriculum without reading this.**

`/dashboard/admin/training` → module → exam import box calls `importExam`
(`app/dashboard/admin/training/actions.ts:233`). To change one word it re-imports the whole
bank, and it **deletes every question row then re-inserts** (`actions.ts:264`). On this
curriculum that has four consequences:

1. **Every question gets a new UUID.** `training_exam_attempts.drawn_question_ids` and
   `.answers` are plain jsonb holding those UUIDs with **no foreign key**
   (`20260608120000_training_exam_attempts_and_draw.sql:13-14`). Nothing cascades and nothing
   errors — the 155 recorded attempts simply end up pointing at IDs that no longer exist, so
   their answer review silently goes blank. This is the failure mode to avoid.
2. **Positions get renumbered 0-based.** The importer writes `position: i` from `0`
   (`actions.ts:266`); this bank is stored **1-based** because it was seeded directly by
   service role, not through the importer. A re-import shifts every position by one.
3. **`hint` and `explanation` survive only if re-pasted.** They are parsed from optional
   `Hint:` / `Explanation:` lines. Anything not in the paste is dropped to `null`.
4. **The delete is not transactional.** If the insert fails, the bank is already empty
   (the action says so in its own error string).

### The safe path — targeted in-place `UPDATE`

Edit by `id`, writing only the text fields:

```
update training_exam_questions
   set stem = …, options = …, hint = …, explanation = …
 where id = '<existing row id>'
```

Never write `correct_key`, `position`, `exam_id`, `active` or `language`. This preserves
question IDs, so attempt history and answer review stay intact. This is how the 2026-08-18
rewrite was applied (47 rows, verified zero drift).

### Never bump the version

Leave `training_modules.version` and `training_exams.version` alone. Bumping either
re-opens the module for everyone the curriculum reaches — a client-wide McDonald's re-sign
and retake. A pure wording change is **not** a content-version change. The 2026-08-18
rewrite deliberately held all five modules at `version = 1`.

---

## 4. Two real defects this register has already caused

Both were caught in review, before writing. Worth knowing because both are easy to repeat.

**Losing a load-bearing word.** M2 q4 asks who may break a delivery seal. The source read
"Sino **lamang** ang **tanging** authorized person…"; a first-pass rewrite softened it to
"Sino lang ang may authority…". The exclusivity is what makes exactly one option correct —
dropping it makes several options defensible. Restored to "Sino lang ang **tanging** may
authority…".

**Rewriting a term into a different claim.** M3 q2 bullet D explained that large bills go in
the secured drawer area "bago ang skimming" — *before the scheduled cash pickup*. A first-pass
rewrite made it "para maiwasan ang skimming" — *to prevent skimming* — which inverts the
meaning of a cash-handling term guards are being taught. Simplifying language must not
re-define vocabulary.

---

## 5. Checklist before applying any edit here

- [ ] Editing by `id` with a targeted `UPDATE` — **not** the import textarea.
- [ ] `correct_key`, `position`, `exam_id`, `active`, `language` untouched.
- [ ] Option keys still `A B C D` in order; each option asserts what it asserted before.
- [ ] The option at `correct_key` is still unambiguously correct; no distractor became defensible.
- [ ] Negations (`HINDI`, `MALI`) and exclusivity words (`lamang`, `tanging`) preserved.
- [ ] Numbers, durations, denominations, legal references, named techniques unchanged.
- [ ] `explanation` keeps the exact shape; bullets = the three **wrong** keys in A→D order.
- [ ] No formal markers left: `bagama't`, `upang`, `samantalang`, `sapagkat`, `subalit`,
      `ipinagbabawal`, `pinahihintulutan`, `pakahulugan`.
- [ ] `training_modules.version` and `training_exams.version` unchanged.
- [ ] Re-read the rows back and diff against a pre-edit backup to confirm zero drift.

---

## Related

- `docs/training/curriculum-content-inventory-2026-06-15.md` — where GADC content came from
  (Drive folders, per-module source material).
- `app/dashboard/admin/training/actions.ts` — `importExam` (§3 hazard), `updateModule`, `setModuleStatus`.
- `supabase/migrations/20260606120500_training_lms_schema.sql` — LMS schema. Note there is **no**
  admin-only notes column on `training_curricula` / `training_modules`; every free-text field
  (`description`, `hint`, `explanation`) is guard-facing, which is why this note lives in the repo.
