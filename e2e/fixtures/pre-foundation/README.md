# Pre-foundation shell fixture (e2e scenario 2)

`uir-new.html` is a small SYNTHETIC document with a unique marker (`PRE-FOUNDATION-SHELL-MARKER-7f3a9c21`) and no real data.
It stands in for a cold-open form shell cached by a build from before the shared-phone foundation, under the old cache name
`offline-form-shells`.

It was NOT captured from a build of the base commit, on purpose (no second build or server in the e2e job). Why a synthetic
document proves the same thing:

- The new service worker's rule and its cleanup are cache-NAME based: rule 7b reads only `offline-form-shells-v2`, and the
  `activate` handler deletes the literal `offline-form-shells`. Neither looks at what is inside a cached response, so a synthetic
  document in the OLD cache name exercises "never served, old cache deleted" exactly as a captured shell would.
- The draft and the queued item the scenario seeds are plain localStorage / IndexedDB records the activation must not touch.

How scenario 2 (`e2e/offline/upgrade.spec.ts`) uses it: it loads a page with the app's own service-worker registration held
back, writes this document into `offline-form-shells`, saves a draft and a queued item, and only then registers the new worker,
so the new worker's real `activate` runs against that state.

Limit (stated in the test too): the old cache is seeded by the test, not written by an old build's worker, and the page that
seeds it already runs the new build's code. The genuine cross-build upgrade (old worker + old page -> new worker) cannot run in
one build and is step 1 of the owner's phone checklist in
`docs/superpowers/plans/2026-11-11-offline-shared-phone-foundation.md`.
