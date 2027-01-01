# Review checklist: what past reviews of this repository kept finding

Distilled from about 1,500 accepted findings on 328 pull requests (December 2026). Check your change against it before you commit. The rules themselves are in `CLAUDE.md`; this is where changes still slip.

- **Stale screen:** a save, approve, undo or delete sends the version the user saw, and the write compares it inside the same database transaction, after the lock. A check before the write, or a version re-read on click, protects nothing.
- **Confirmation = effect:** the dialog names exactly what will change (rows, amounts, dates, people). If that moved since it opened, refuse and show the new state; never apply the new state silently.
- **Unknown is not none:** when a query fails, gets no answer or returns no count, the page must not claim there are 0 or none, and a guarded action must not go through. Tell the user the data is not available.
- **Lost reply:** a write whose answer never came may have saved. Do not say it was not saved or that nothing changed; make the retry safe to repeat (same operation id) and re-read.
- **Two at once:** think of two tabs, two users and a cron on the same row. Lock first, then read, take locks in the existing order, and write the audit row in the same transaction. A lock does not refresh a REPEATABLE READ snapshot: where the read after the lock must be fresh, refuse anything but READ COMMITTED.
- **Typed text survives:** a refresh, retry, refused save, tab change or second tab never discards or overwrites what someone is typing, including text typed while a save is running.
- **Selections expire:** clear or re-check ticks, picked people and open dialogs when the filter, page, site, tab or row behind them changes. Nothing off screen gets acted on.
- **Pending search:** Clear, Back, a tab click, another filter and Export must each cancel or include the search still waiting in its debounce.
- **Right person, right record:** inside the app match by id, never by display name, a reused code or "the newest one" (an outside sheet without ids follows the guard-code order in `CLAUDE.md`). An End, undo or approval names the exact Start, document or request it belongs to.
- **Around midnight:** check night shifts, a save that crosses midnight, a slow or wrong phone clock, date-only values stored as noon, and the day a period opens or closes.
- **Same rule everywhere:** the screen, server action, database function, export and count use one definition. A count equals the list it links to, and its label says what it counts (guards, rows or sites).
- **Who may see or do it:** check every path (link, export, e-mail, notification, direct call), for the site and dates that user covers, at the moment of sending. Do not show a button or link the viewer will be refused.
- **Caller input is a claim:** the server checks ids, old values, versions and permissions against the database before it trusts them; null, omitted and non-boolean arguments are refused, not treated as "no".
- **Messy values:** blank and non-breaking spaces, impossible dates, repeated URL parameters, rounding and mixed-case ids behave the same in the form, the server and the database.
- **Silent limits:** a first-200 list, a 1,000-row read or paging by offset while rows move loses records without a word. Page by a unique key and say when a list is cut.
- **Notices:** a lookup that fails or a missing key never marks a notice as sent, one bad item never blocks the rest, a retry never sends twice, and an old notice is checked again before it goes out.
- **Deploy gap:** old app with new database, new app with old database, previews opened and reports queued before the update: each must work or refuse clearly. Say in the PR which goes first.
- **Undo and cleanup:** reverse only what this action did, only if nobody changed it since, and include rows split off or added later.
- **Code that reads code:** a static guard over TypeScript uses the TypeScript parser, not a regular expression. When a second finding shows one more shape it misses, change how the guard works instead of patching that shape. The finding itself still gets an answer.
- **Every caller:** grep for the tests, pinned lists, guide pages, comments and sibling screens that name what you renamed or changed. Old headings in e2e specs and pinned counts break most often.
- **Tests:** each fails without the fix, does not depend on today's date, and a race test shows that one session really waited. Count pgTAP assertions against the plan.
- **Phone width:** open the change at phone size. Buttons stay on screen, long names wrap, touch targets keep their height, focus returns when a dialog closes.
