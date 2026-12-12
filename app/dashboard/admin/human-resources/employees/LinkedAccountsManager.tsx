// app/dashboard/admin/human-resources/employees/LinkedAccountsManager.tsx
'use client'

import { useMemo, type ReactNode } from 'react'
import SearchableSelect from '@/components/SearchableSelect'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type LinkedAccountMeta = {
  id: string
  email: string | null
  fullName: string | null
  lastActivity: string | null
  lastSeen: string | null
}

type AvailableProfile = { id: string; email: string; full_name: string | null }

interface Props {
  /** The posted primary user_id ('' when none). */
  primaryUserId: string
  /** The posted alias user_ids. */
  aliasUserIds: string[]
  /** Replace the whole link-set (parent stores it in state + serializes it). */
  onChange: (next: { primaryUserId: string; aliasUserIds: string[] }) => void
  /** Server-loaded metadata for the employee's currently-linked accounts. */
  linkedMeta: LinkedAccountMeta[]
  /** Unlinked profiles available to add as a new alias/primary. */
  availableProfiles: AvailableProfile[]
  /** Hydration-safe relative-time anchor (server Date.now()). */
  now: number
  /** Fold an account's email into the emails[] widget (keeps the link alive). */
  onAddEmail: (email: string) => void
  /** Drop an account's email from emails[] (so the auto-linker won't re-add it). */
  onRemoveEmail: (email: string) => void
  /** Rendered between the login cards and the action row: the emails still waiting for a first Google sign-in. */
  waiting: ReactNode
  /** The "+ Add email" action: the parent adds an editable blank email to its waiting list. */
  onAddBlankEmail: () => void
}

/** Emails (trimmed, lowercased) of the currently-linked logins, resolved the same way the cards resolve them. */
export function linkedLoginEmails(
  primaryUserId: string,
  aliasUserIds: string[],
  linkedMeta: LinkedAccountMeta[],
  availableProfiles: AvailableProfile[],
): Set<string> {
  const out = new Set<string>()
  for (const id of [...(primaryUserId ? [primaryUserId] : []), ...aliasUserIds]) {
    const email = linkedMeta.find((a) => a.id === id)?.email ?? availableProfiles.find((p) => p.id === id)?.email ?? null
    if (email?.trim()) out.add(email.trim().toLowerCase())
  }
  return out
}

// Same hydration-safe formatter used on the Users page (UsersSection.relTime).
function relTime(iso: string | null, now: number): string {
  if (!iso) return 'no activity'
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return 'no activity'
  const ms = now - t
  const day = 86_400_000
  if (ms < day) return 'active today'
  const days = Math.floor(ms / day)
  if (days < 7) return `active ${days}d ago`
  if (days < 30) return `active ${Math.floor(days / 7)}w ago`
  if (days < 365) return `active ${Math.floor(days / 30)}mo ago`
  return `active ${Math.floor(days / 365)}y ago`
}

export default function LinkedAccountsManager({
  primaryUserId,
  aliasUserIds,
  onChange,
  linkedMeta,
  availableProfiles,
  now,
  onAddEmail,
  onRemoveEmail,
  waiting,
  onAddBlankEmail,
}: Props) {
  // Resolve metadata for any linked id from server meta first, then from the
  // available-profiles list (covers an account just added in this session).
  const metaById = useMemo(() => {
    const m = new Map<string, LinkedAccountMeta>()
    for (const a of linkedMeta) m.set(a.id, a)
    for (const p of availableProfiles) {
      if (!m.has(p.id)) m.set(p.id, { id: p.id, email: p.email, fullName: p.full_name, lastActivity: null, lastSeen: null })
    }
    return m
  }, [linkedMeta, availableProfiles])

  const metaFor = (id: string): LinkedAccountMeta =>
    metaById.get(id) ?? { id, email: null, fullName: null, lastActivity: null, lastSeen: null }

  const rows: Array<LinkedAccountMeta & { isPrimary: boolean }> = [
    ...(primaryUserId ? [{ ...metaFor(primaryUserId), isPrimary: true }] : []),
    ...aliasUserIds.map((id) => ({ ...metaFor(id), isPrimary: false })),
  ]

  const linkedSet = new Set<string>([...(primaryUserId ? [primaryUserId] : []), ...aliasUserIds])

  const pickable = availableProfiles.filter((p) => !linkedSet.has(p.id))

  function makePrimary(id: string) {
    if (id === primaryUserId) return
    // Self-heal: guarantee the promoted account's email is in the emails[] set
    // so pruneStaleLinks can't drop the new primary on save (mirrors linkAnother).
    const meta = metaFor(id)
    if (meta.email) onAddEmail(meta.email)
    const nextAliases = [
      ...(primaryUserId ? [primaryUserId] : []), // old primary becomes an alias
      ...aliasUserIds.filter((a) => a !== id),   // keep other aliases, drop the promoted one
    ]
    onChange({ primaryUserId: id, aliasUserIds: nextAliases })
  }

  function unlink(id: string) {
    const meta = metaFor(id)
    if (meta.email) onRemoveEmail(meta.email)
    if (id === primaryUserId) {
      // Promote the most-recently-active remaining alias to primary (or none).
      const ranked = [...aliasUserIds].sort(
        (a, b) => activityRank(metaFor(b).lastActivity) - activityRank(metaFor(a).lastActivity),
      )
      const promoted = ranked[0] ?? ''
      onChange({ primaryUserId: promoted, aliasUserIds: ranked.slice(1) })
    } else {
      onChange({ primaryUserId, aliasUserIds: aliasUserIds.filter((a) => a !== id) })
    }
  }

  function linkAnother(id: string) {
    if (!id || linkedSet.has(id)) return
    const meta = metaFor(id)
    if (meta.email) onAddEmail(meta.email)
    if (!primaryUserId) onChange({ primaryUserId: id, aliasUserIds })
    else onChange({ primaryUserId, aliasUserIds: [...aliasUserIds, id] })
  }

  return (
    <div className="space-y-2">
      {/* Hidden form inputs — serialize the staged link-set. The sentinel tells
          updateEmployee the manager was active (so it may clear all aliases). */}
      <input type="hidden" name="user_id" value={primaryUserId} />
      <input type="hidden" name="linked_user_ids_present" value="1" />
      {aliasUserIds.map((id) => (
        <input key={id} type="hidden" name="linked_user_ids[]" value={id} />
      ))}

      {rows.length === 0 && (
        <p className="text-sm text-gray-500">No accounts linked yet.</p>
      )}

      {rows.map((r) => (
        <div
          key={r.id}
          className="flex items-center gap-2 rounded-md border border-gray-200 bg-white px-3 py-2"
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-medium text-gray-900">
                {r.email ?? '(no email on profile)'}
              </span>
              {r.isPrimary && (
                <span className="inline-flex items-center rounded-full bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-blue-700 border border-blue-200">
                  Primary
                </span>
              )}
            </div>
            <div className="text-xs text-gray-500">
              {r.fullName ?? '—'} · <span className="text-gray-400">{relTime(r.lastActivity, now)}</span>
            </div>
          </div>
          {!r.isPrimary && (
            <button
              type="button"
              onClick={() => makePrimary(r.id)}
              className={cn(TAP_MD, 'whitespace-nowrap rounded px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50')}
            >
              Make primary
            </button>
          )}
          <button
            type="button"
            onClick={() => unlink(r.id)}
            className={cn(TAP_MD, 'whitespace-nowrap rounded px-2 py-1 text-xs text-red-600 hover:bg-red-50 hover:text-red-800')}
          >
            × Unlink
          </button>
        </div>
      ))}

      {waiting}

      {/* Two stacked rows on the cards' left edge: the add-email button, then the full-width account search. */}
      <div className="pt-1">
        <button
          type="button"
          onClick={onAddBlankEmail}
          className={cn(TAP_MD, 'whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 text-sm font-medium text-blue-600 hover:bg-gray-50 hover:text-blue-800')}
        >
          + Add email
        </button>
      </div>
      <div>
        <label htmlFor="employee-link-existing-account" className="mb-1 block text-xs font-medium text-gray-600">Link existing account</label>
        <SearchableSelect
          id="employee-link-existing-account"
          value=""
          onChange={linkAnother}
          options={pickable.map((p) => ({ value: p.id, label: p.email, hint: p.full_name ?? undefined }))}
          placeholder="— Search unlinked accounts —"
          emptyText="No matching unlinked accounts."
        />
      </div>

      <p className="text-xs text-gray-500">
        Linked logins can sign in now. A waiting email links automatically the first time that person signs in with Google.
        Unlinking also removes that email so it doesn&apos;t re-link.
      </p>
    </div>
  )
}

function activityRank(iso: string | null): number {
  if (!iso) return -Infinity
  const t = Date.parse(iso)
  return Number.isNaN(t) ? -Infinity : t
}
