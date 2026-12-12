// app/dashboard/admin/users/MultipleLoginsSection.tsx
'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { suggestLoginToKeep, type LoginSuggestion, type MultiLoginEmployee, type ResolvedAccount } from '@/lib/account-links/multi-login'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import TableToolbar from './TableToolbar'
import TablePager from './TablePager'
import TableShell, { TH, TD, MOBILE_CARD, PIN_HEAD, PIN_CELL, PIN_BG } from './TableShell'
import { AccountStatusChip, employeeStatusLabel } from './UsersSection'

// Hydration-safe relative time (mirrors UsersSection.relTime).
function relTime(iso: string | null, now: number): string {
  if (!iso) return 'never'
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return 'never'
  const ms = now - t
  const day = 86_400_000
  if (ms < day) return 'today'
  const days = Math.floor(ms / day)
  if (days < 7) return `${days}d ago`
  if (days < 30) return `${Math.floor(days / 7)}w ago`
  if (days < 365) return `${Math.floor(days / 30)}mo ago`
  return `${Math.floor(days / 365)}y ago`
}

// One compact line per linked Google account — primary first: marker · email · tags · last active.
// "Keep" / "Remove?" come from suggestLoginToKeep; an account status chip shows only when the
// login is not Active. Shared between the desktop "Accounts" cell and the mobile card.
function AccountList({ accounts, now, suggestion }: { accounts: ResolvedAccount[]; now: number; suggestion: LoginSuggestion }) {
  return (
    <ul className="space-y-0.5">
      {accounts.map((a) => (
        <li key={a.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs leading-5">
          <span className="text-gray-400">{a.isPrimary ? '★' : '·'}</span>
          <span className="truncate text-gray-800">{a.email ?? '(no email)'}</span>
          {a.isPrimary && (
            <span className="text-[10px] font-semibold uppercase tracking-wide text-blue-600">primary</span>
          )}
          {suggestion.keepId !== null && a.id === suggestion.keepId && (
            <span className="rounded-full border border-green-200 bg-green-50 px-1.5 text-[10px] font-semibold text-green-700">Keep</span>
          )}
          {suggestion.unusedIds.includes(a.id) && (
            <span className="rounded-full border border-amber-200 bg-amber-50 px-1.5 text-[10px] font-semibold text-amber-700">Remove?</span>
          )}
          {a.accountStatus && a.accountStatus !== 'active' && <AccountStatusChip status={a.accountStatus} />}
          <span className="text-gray-400">
            active {relTime(a.lastActivity, now)}
            {a.lastSeen && <> · seen {relTime(a.lastSeen, now)}</>}
          </span>
        </li>
      ))}
    </ul>
  )
}

// One line for the Suggestion column, e.g. "Keep a@x.com; 2 unused".
function suggestionText(accounts: ResolvedAccount[], s: LoginSuggestion): string {
  if (s.keepId === null) return 'No active login'
  const keep = accounts.find((a) => a.id === s.keepId)
  const n = s.unusedIds.length
  return `Keep ${keep?.email ?? '(no email)'}${n > 0 ? `; ${n} unused` : ''}`
}

export default function MultipleLoginsSection({
  anchorId,
  rows,
  now,
}: {
  anchorId: string
  rows: MultiLoginEmployee[]
  now: number
}) {
  const [query, setQuery] = useState('')
  const [pageSize, setPageSize] = useState<number>(10)
  const [page, setPage] = useState(1)

  // Filter by guard name, guard code, or any linked account email.
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return rows
    return rows.filter((r) => {
      const name = (r.fullName ?? '').toLowerCase()
      const code = (r.guardCode ?? '').toLowerCase()
      const emails = r.accounts.map((a) => (a.email ?? '').toLowerCase())
      return (
        name.includes(q) ||
        code.includes(q) ||
        emails.some((e) => e.includes(q))
      )
    })
  }, [rows, query])

  const total = filtered.length
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const safePage = Math.min(page, pageCount)
  const start = (safePage - 1) * pageSize
  const pageRows = filtered.slice(start, start + pageSize)

  // Reset to page 1 when a filter / size change shrinks total below current page.
  if (page !== safePage) setPage(safePage)

  const suggestions = useMemo(
    () => new Map(rows.map((r) => [r.employeeId, suggestLoginToKeep(r.accounts, now)])),
    [rows, now],
  )

  const editHref = (employeeId: string) =>
    `/dashboard/admin/human-resources/employees/${employeeId}/edit`

  return (
    // Same scroll-margin + header treatment as UsersSection so the three
    // sections in the Active tab read as one consistent set.
    <section id={anchorId} className="scroll-mt-28 md:scroll-mt-20">
      <TableToolbar
        title="Multiple logins"
        shown={filtered.length}
        total={rows.length}
        query={query}
        onQuery={(q) => { setQuery(q); setPage(1) }}
      />

      {rows.length === 0 ? (
        <div className="bg-white rounded-xl border border-gray-200 p-6 text-center text-sm text-gray-400">
          No employees with more than one login.
        </div>
      ) : filtered.length === 0 ? (
        <div className="bg-white rounded-xl border border-gray-200 p-6 text-center text-sm text-gray-400">
          No employees match this filter.
        </div>
      ) : (
        <>
          {/* Mobile: stacked cards (mirrors UsersSection.UserCard shell). */}
          <div className="space-y-3 md:hidden">
            {pageRows.map((r, i) => (
              <div key={r.employeeId} className={MOBILE_CARD}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-semibold text-gray-900">
                      <span className="text-gray-400 mr-2">{start + i + 1}.</span>
                      <Link
                        href={editHref(r.employeeId)}
                        className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-700 hover:text-blue-900 hover:underline')}
                      >
                        {r.fullName ?? '(no name)'}
                      </Link>
                    </p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-gray-500">
                      {r.guardCode ? <span className="font-mono">#{r.guardCode}</span> : <span>—</span>}
                      <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[11px] text-gray-600">
                        {r.accounts.length} logins
                      </span>
                    </p>
                    <p className="mt-0.5 text-xs text-gray-500">
                      {employeeStatusLabel(r.employeeStatus)} · {r.detachmentName ?? '—'}
                    </p>
                  </div>
                  <Link
                    href={editHref(r.employeeId)}
                    className={cn(TAP_MD, 'inline-flex items-center shrink-0 self-start rounded-md border border-blue-200 bg-blue-50 px-3 py-1.5 text-sm font-medium text-blue-700 hover:bg-blue-100')}
                  >
                    Manage →
                  </Link>
                </div>
                <AccountList accounts={r.accounts} now={now} suggestion={suggestions.get(r.employeeId)!} />
                <p className="text-xs text-gray-600">{suggestionText(r.accounts, suggestions.get(r.employeeId)!)}</p>
              </div>
            ))}
          </div>

          <TableShell
            minWidth={1180}
            head={
              <>
                <th className={`${TH} w-10`}>#</th>
                <th className={TH}>Guard name</th>
                <th className={TH}>Guard code</th>
                <th className={TH}>Employee status</th>
                <th className={TH}>Detachment</th>
                <th className={TH}>Logins</th>
                <th className={TH}>Accounts</th>
                <th className={TH}>Suggestion</th>
                <th className={`${TH} ${PIN_HEAD}`}>Action</th>
              </>
            }
          >
                {pageRows.map((r, i) => (
                  <tr key={r.employeeId} className="group/row align-top transition-colors hover:bg-gray-50/70">
                    <td className={`${TD} text-gray-400 text-xs tabular-nums`}>{start + i + 1}</td>
                    <td className={`${TD} font-medium text-gray-900`}>
                      {/* `TAP_MD` is INERT here, exactly as on the Manage link two cells
                          along: this <table> is only ever rendered inside a static
                          `hidden md:block`, so there is no box to size below `md` and
                          from `md` up the constant reverts. Constant rather than a
                          desktop-only opt-out marker — that claim has shipped FALSE twice
                          (#1004, #1009). This anchor sits in flow content inside its
                          `<td>` (the Manage one already carries `inline-flex`), so it
                          needs the box spelled out for the min-height to bind if the
                          table is ever rendered on a phone; `md:inline` keeps the
                          desktop cell byte-identical. */}
                      <Link
                        href={editHref(r.employeeId)}
                        className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-700 hover:text-blue-900 hover:underline')}
                      >
                        {r.fullName ?? '(no name)'}
                      </Link>
                    </td>
                    <td className={`${TD} text-gray-600 font-mono text-xs`}>
                      {r.guardCode ? `#${r.guardCode}` : '—'}
                    </td>
                    <td className={`${TD} text-gray-600 text-xs`}>{employeeStatusLabel(r.employeeStatus)}</td>
                    <td className={`${TD} text-gray-600 text-xs`}>{r.detachmentName ?? '—'}</td>
                    <td className={`${TD} text-gray-600 text-xs tabular-nums`}>{r.accounts.length}</td>
                    <td className={TD}>
                      <AccountList accounts={r.accounts} now={now} suggestion={suggestions.get(r.employeeId)!} />
                    </td>
                    <td className={`${TD} text-xs text-gray-600`}>{suggestionText(r.accounts, suggestions.get(r.employeeId)!)}</td>
                    <td className={`${TD} min-w-[140px] ${PIN_CELL} ${PIN_BG}`}>
                      {/* `TAP_MD` is INERT here: this <table> is only ever rendered
          inside a static `hidden md:block` and the phone gets the same link
          inside the mobile card above, so below `md` there is
          no box to size and from `md` up it reverts. It carries the constant
          rather than a a desktop-only opt-out marker because that claim has shipped
          FALSE twice (#1004, #1009) — see RankedSection.tsx's SortHeader doc
          comment. If this is ever rendered on a phone it is 44px that day.
                          The Link already carries `inline-flex`, so the
                          min-height binds with no other change. */}
                      <Link
                        href={editHref(r.employeeId)}
                        className={cn(TAP_MD, 'inline-flex rounded-md border border-blue-200 bg-blue-50 px-3 py-1.5 text-sm font-medium text-blue-700 hover:bg-blue-100')}
                      >
                        Manage →
                      </Link>
                    </td>
                  </tr>
                ))}
          </TableShell>

          <TablePager total={total} page={safePage} pageSize={pageSize} onPageSize={(n) => { setPageSize(n); setPage(1) }} onPage={setPage} />
        </>
      )}
    </section>
  )
}
