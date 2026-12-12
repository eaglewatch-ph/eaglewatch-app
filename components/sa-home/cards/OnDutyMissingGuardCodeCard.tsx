import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getOnDutyGuardsMissingGuardCode } from '@/lib/dashboard/onduty-missing-guard-code'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const PREVIEW_LIMIT = 6

/**
 * SA-home card: guards in the SA's own scope who are on duty (or borrowed) but
 * have no guard code on file. The code keys every attendance record, so their
 * sound-offs and manhours silently detach until it's filled in. SAs can't edit
 * the employee record themselves, so this is an awareness surface — the SA sees
 * it without waiting for it to surface downstream, and escalates to admin.
 */
export default async function OnDutyMissingGuardCodeCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()

  let rows
  try {
    rows = await getOnDutyGuardsMissingGuardCode(supabase, { detachmentIds: ctx.detachmentIds })
  } catch {
    return (
      <CardShell cardKey="sa-onduty-missing-guard-code" title="Guards without a guard code" subtitle="on duty, no code">
        <p className="text-sm text-gray-400 py-1">Couldn&apos;t load this right now.</p>
      </CardShell>
    )
  }

  const count = rows.length
  const preview = rows.slice(0, PREVIEW_LIMIT)

  return (
    <CardShell
      cardKey="sa-onduty-missing-guard-code"
      title="Guards without a guard code"
      subtitle="on duty, no code"
      heroNum={count}
      severity={count > 0 ? 'warn' : 'ok'}
    >
      {count === 0 ? (
        <p className="text-sm text-gray-400 py-1">All your on-duty guards have a guard code.</p>
      ) : (
        <div className="space-y-1.5 py-0.5">
          <ul className="space-y-1">
            {preview.map((g) => (
              <li key={g.id} className="text-sm leading-tight">
                <span className="font-medium text-gray-900">{g.full_name ?? '(no name)'}</span>
                {g.detachment_name && (
                  <span className="text-gray-500"> — {g.detachment_name}</span>
                )}
              </li>
            ))}
          </ul>
          {count > preview.length && (
            <p className="text-xs text-gray-400">+{count - preview.length} more</p>
          )}
          <p className="text-xs text-amber-700 pt-1">
            No guard code means their sound-offs and manhours don&apos;t count — ask an admin to add it on the employee record.
          </p>
        </div>
      )}
    </CardShell>
  )
}
