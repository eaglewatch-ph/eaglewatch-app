// components/cmdk/CmdKResults.tsx
'use client'

import { useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useOptionalFavourites } from '@/components/nav/FavouritesProvider'
import { CommandEmpty, CommandGroup, CommandList } from '@/components/ui/command'
import { useCmdK } from './CmdKProvider'
import { CmdKItem, FAV_HINT_ID, FAV_HINT_TEXT, PIN_HINT_ID, PIN_HINT_TEXT } from './CmdKItem'
import { useCommandActions, useCommandAvailable } from './useCommandActions'
import { searchEmployees } from '@/lib/employee-search'
import { searchDetachments } from '@/lib/detachment-search'
import { searchClients } from '@/lib/client-search'
import { searchPortalEntities } from '@/lib/cmdk/portal-search'
import type { PaletteItem } from '@/lib/cmdk/types'
import { commandMatches, pageMatches, pageMeta } from '@/lib/cmdk/match'
import { pinnedValue } from '@/lib/cmdk/pinned-value'
import { parseScopedQuery, scopesForPages } from '@/lib/cmdk/scoped-query'

/** Pinned rows shown in the empty state; the rest sit behind "+N more". */
const PINNED_ROWS = 5

const COMPANIES_HREF = '/dashboard/admin/clients/companies'

export function CmdKResults({ input, commandMode }: { input: string; commandMode: boolean }) {
  const { pages, commands, recents, pinnedSites, unpinSite, pushRecent, setOpen, entitySearch, entityMode, closeFocusToMain } = useCmdK()
  const router = useRouter()
  const actions = useCommandActions()
  const available = useCommandAvailable()
  const fav = useOptionalFavourites()
  const favOn = !!fav?.persist
  const pageHrefs = useMemo(() => new Set(pages.map((p) => p.href)), [pages])
  // Company hits link into the Companies page: only searched when this viewer's (RBAC-filtered) palette lists it,
  // like the per-site scopes below (scopesForPages).
  const canSeeCompanies = pageHrefs.has(COMPANIES_HREF)
  /** Favourite props for a page row (none while viewing as someone else). */
  const favProps = (href: string) => favOn
    ? { pageHref: href, favourite: fav!.isPinned(href), onToggleFavourite: () => fav!.toggle(href) }
    : {}
  // A picked command is stored in Recents; it must not reappear once it no longer applies.
  const visibleRecents = recents.filter((r) => r.kind !== 'command' || available(r.id))
  const [people, setPeople] = useState<PaletteItem[]>([])
  const [detachments, setDetachments] = useState<PaletteItem[]>([])
  const [companies, setCompanies] = useState<PaletteItem[]>([])
  // `loading` is true from the moment the user types (through the 150ms debounce
  // and the in-flight server searches) until results land — so the palette
  // shows a "Searching…" affordance instead of a blank/stale beat. Per spec §3.1.4.
  const [loading, setLoading] = useState(false)
  // Admin mode: unscoped people/site search, Pinned, per-site scopes. Portal mode (supervisors / SAs):
  // the caller's own sites only, with hrefs built server-side — never the admin actions or admin hrefs.
  const adminMode = entitySearch && entityMode === 'admin'
  // `bio|dar|dmc <site>` re-targets detachment hits at that per-site page. Only
  // the scopes whose page this viewer's (RBAC-filtered) palette lists.
  const scopes = useMemo(
    () => (adminMode ? scopesForPages(pages.map((p) => p.href)) : []),
    [pages, adminMode],
  )
  const scoped = parseScopedQuery(input, scopes)
  const scope = scoped.scope

  // Debounced search (150ms). RequestId guard avoids out-of-order results.
  useEffect(() => {
    // Without entity search the palette is pages-only: never call the people/site searches.
    if (!entitySearch || commandMode || input.trim().length === 0) {
      setPeople([])
      setDetachments([])
      setCompanies([])
      setLoading(false)
      return
    }
    const trimmed = input.trim()
    // People keep the full text (a name may start with a keyword, e.g. "Dar …");
    // detachments search the site term when a scope is active.
    const detTerm = scope ? scoped.term : trimmed
    let cancelled = false
    setLoading(true) // immediate feedback, before the debounce + fetch resolve
    const t = setTimeout(async () => {
      try {
        if (!adminMode) {
          const res = await searchPortalEntities(trimmed, { limit: 8 })
          if (cancelled) return
          setPeople(res.people.map((p) => ({ id: p.id, label: p.label || '(unknown)', meta: p.meta, href: p.href, kind: 'employee' as const })))
          setDetachments(res.sites.map((s) => ({ id: s.id, label: s.label, meta: s.meta, href: s.href, kind: 'detachment' as const })))
          return
        }
        const [ppl, dets, cos] = await Promise.all([
          searchEmployees(trimmed, { activeOnly: false, limit: 8 }),
          searchDetachments(detTerm, { activeOnly: false, limit: 8 }),
          // Companies (by name or Client ID) are not site-scoped: a `bio|dar|dmc <site>` query skips them. A failed
          // company search must not hide the people and site hits.
          scope || !canSeeCompanies ? Promise.resolve([]) : searchClients(trimmed, { limit: 8 }).catch((error) => {
            console.error('cmdk company search failed', { error })
            return []
          }),
        ])
        if (cancelled) return
        setCompanies(
          cos.map((c) => ({
            id: c.id,
            label: c.client_number != null ? `${c.name} (${c.client_number})` : c.name,
            href: `/dashboard/admin/clients/companies?client=${c.id}`,
            kind: 'client' as const,
          })),
        )
        setPeople(
          ppl.map((p) => ({
            id: p.id,
            label: p.full_name ?? '(unknown)',
            meta: [p.guard_code, p.position].filter(Boolean).join(' · ') || undefined,
            href: `/dashboard/admin/human-resources/employees/${p.id}`,
            kind: 'employee' as const,
          })),
        )
        setDetachments(
          dets.map((d) => {
            const scopedHref = scope ? scope.hrefFor(d.id) : null
            return {
              // Distinct id so a scoped jump and the detachment page are
              // separate Recents entries (recents dedupe by id).
              id: scopedHref && scope ? `${scope.scope}:${d.id}` : d.id,
              label: d.name,
              meta: [scopedHref && scope ? scope.label : null, d.client_name, d.city, d.area].filter(Boolean).join(' · ') || undefined,
              href: scopedHref ?? `/dashboard/admin/clients/detachments/${d.id}`,
              kind: 'detachment' as const,
            }
          }),
        )
      } catch {
        // Search failed (e.g. network/auth) — leave existing results as-is.
        // The finally clears loading so the spinner never sticks forever.
      } finally {
        // Only the latest (non-cancelled) run owns the loading flag — a stale
        // run that lost the race must NOT flip it off under a newer search.
        if (!cancelled) setLoading(false)
      }
    }, 150)
    // On cancel (new keystroke) we DON'T clear loading — the next run keeps it
    // true until it resolves, so the indicator never flickers off mid-typing.
    return () => { cancelled = true; clearTimeout(t) }
  // scoped.term is derived from input, so input already covers it.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input, commandMode, scope, entitySearch, adminMode, canSeeCompanies])

  function onSelect(item: PaletteItem) {
    pushRecent(item)
    // Command actions are bound here, by id, from the client hook — never
    // stored in Recents and never passed from a server component.
    const run = item.kind === 'command' ? actions[item.id] : undefined
    // A pick that navigates must not hand focus back to an opener the
    // navigation is about to unmount: aim the palette's close at #main-content.
    // An action (it may be blocked and leave the user here) keeps the opener.
    if (!run && item.href) closeFocusToMain()
    setOpen(false)
    if (run) {
      void run()
    } else if (item.href) {
      router.push(item.href)
    }
  }

  // The "+N more" row is a link, not a site: no Recents entry for it.
  function goTo(item: PaletteItem) {
    if (item.href) closeFocusToMain()
    setOpen(false)
    if (item.href) router.push(item.href)
  }

  if (commandMode) {
    // shouldFilter={false} on <Command>: the palette filters, not cmdk — and
    // cmdk's own empty state never fires — so the empty text is explicit.
    const filteredCommands = commands.filter((c) => available(c.id) && commandMatches(c, input))
    return (
      <CommandList>
        {filteredCommands.length === 0 ? (
          <CommandEmpty>No commands match.</CommandEmpty>
        ) : (
          <CommandGroup heading="Commands">
            {filteredCommands.map((c) => (
              <CmdKItem
                key={c.id}
                item={{ id: c.id, label: c.label, kind: 'command', href: c.href }}
                onSelect={onSelect}
              />
            ))}
          </CommandGroup>
        )}
      </CommandList>
    )
  }

  const filteredPages = pages.filter((p) => pageMatches(p, input))

  const empty = input.trim().length === 0

  const showPinned = adminMode && empty && pinnedSites && pinnedSites.length > 0

  return (
    <>
    {/* The one description every pinned row points at (aria-describedby); kept
        outside the listbox so it is not a stray child of it. */}
    {showPinned && <span id={PIN_HINT_ID} className="sr-only">{PIN_HINT_TEXT}</span>}
    {favOn && (filteredPages.length > 0 || visibleRecents.some((r) => r.kind === 'page')) && (
      <span id={FAV_HINT_ID} className="sr-only">{FAV_HINT_TEXT}</span>
    )}
    <CommandList>
      {/* Loading affordance: a thin indeterminate bar that slides while the
          server searches are in flight. Shows only when actually searching
          (non-empty, non-command input). Pure CSS animation, no JS timer. */}
      {loading && !empty && (
        <div
          className="h-0.5 w-full overflow-hidden bg-blue-100"
          role="status"
          aria-label="Searching"
        >
          <div className="h-full w-1/3 animate-[cmdk-loading_1s_ease-in-out_infinite] bg-blue-500" />
          <style>{`@keyframes cmdk-loading {
            0%   { transform: translateX(-100%); }
            100% { transform: translateX(400%); }
          }`}</style>
        </div>
      )}

      {/* Hidden while the list is loading (null), failed to load, or empty —
          no spinner, so the rows below do not jump. */}
      {showPinned && pinnedSites && (
        <CommandGroup heading="Pinned">
          {pinnedSites.slice(0, PINNED_ROWS).map((p) => (
            <CmdKItem
              key={p.id}
              // Distinct from the same site's Recent row (`detachment-<id>-<label>`).
              value={pinnedValue(p.id)}
              pinId={p.id}
              item={{
                id: p.id,
                label: p.name,
                meta: [p.client_name, p.city, p.area].filter(Boolean).join(' · ') || undefined,
                kind: 'detachment',
                href: `/dashboard/admin/clients/detachments/${p.id}`,
              }}
              onSelect={onSelect}
              onUnpin={() => { void unpinSite(p.id) }}
            />
          ))}
          {pinnedSites.length > PINNED_ROWS && (
            <CmdKItem
              value="pinned-view-all"
              item={{
                id: 'pinned-view-all',
                label: `+${pinnedSites.length - PINNED_ROWS} more · View all`,
                kind: 'page',
                href: '/dashboard/admin/clients/detachments?my_sites=1',
              }}
              onSelect={goTo}
            />
          )}
        </CommandGroup>
      )}

      {empty && visibleRecents.length > 0 && (
        <CommandGroup heading="Recent">
          {visibleRecents.map((r) => (
            <CmdKItem
              key={r.id}
              item={r}
              onSelect={onSelect}
              {...(r.kind === 'page' && r.href && pageHrefs.has(r.href) ? favProps(r.href) : {})}
            />
          ))}
        </CommandGroup>
      )}

      {!empty && people.length > 0 && (
        <CommandGroup heading={`People · ${people.length}`}>
          {people.map((p) => <CmdKItem key={p.id} item={p} onSelect={onSelect} />)}
        </CommandGroup>
      )}

      {!empty && companies.length > 0 && (
        <CommandGroup heading={`Companies · ${companies.length}`}>
          {companies.map((c) => <CmdKItem key={c.id} item={c} onSelect={onSelect} />)}
        </CommandGroup>
      )}

      {!empty && detachments.length > 0 && (
        <CommandGroup heading={`${scope ? scope.label : adminMode ? 'Detachments' : 'Sites'} · ${detachments.length}`}>
          {detachments.map((d) => <CmdKItem key={d.id} item={d} onSelect={onSelect} />)}
        </CommandGroup>
      )}

      {filteredPages.length > 0 && (
        <CommandGroup heading="Pages">
          {filteredPages.map((p) => (
            <CmdKItem
              key={p.href}
              item={{
                id: p.href, label: p.label, meta: pageMeta(p), kind: 'page', href: p.href,
              }}
              onSelect={onSelect}
              {...favProps(p.href)}
            />
          ))}
        </CommandGroup>
      )}

      {/* "Searching…" row while a fetch is in flight AND nothing's rendered yet
          — replaces the brief blank/"No results" flash with honest feedback. */}
      {!empty && loading && people.length === 0 && companies.length === 0 && detachments.length === 0 && (
        <div className="flex items-center gap-2 px-3 py-6 justify-center text-sm text-gray-500">
          <svg
            className="animate-spin h-4 w-4 text-gray-400"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
          >
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 0 1 8-8v4a4 4 0 0 0-4 4H4z" />
          </svg>
          Searching…
        </div>
      )}

      {/* "No results" only AFTER the search settles — never during the in-flight
          window (otherwise it flashes before results arrive). */}
      {!empty && !loading && people.length === 0 && companies.length === 0 && detachments.length === 0 && filteredPages.length === 0 && (
        <CommandEmpty>No results.</CommandEmpty>
      )}
    </CommandList>
    </>
  )
}
