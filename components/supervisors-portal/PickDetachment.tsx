import Link from 'next/link'
import { redirect } from 'next/navigation'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { portalScopeHref } from '@/components/nav/portal-nav-config'
import { singleDetachmentDefault } from '@/lib/supervisors-portal/scope'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

type Access = {
  isAdmin: boolean
  isSupervisor: boolean
  detachmentIds: string[]
  detachments: { id: string; name: string }[]
}

/**
 * What a single-detachment portal page renders when it was reached without
 * ?det= (see `singleDetachmentDefault`):
 *  - a supervisor with ONE detachment is redirected straight to it — through
 *    the URL, so the header picker and every tab link pick it up too;
 *  - a supervisor with several gets them as one-tap choices;
 *  - an admin keeps the "use the header" prompt.
 *
 * `params` is the page's whole query — every key rides along to the redirect
 * and the choices, so nothing the caller arrived with is dropped.
 */
export default function PickDetachment({
  access, path, params, title, body,
}: {
  access: Access
  path: string
  params: Record<string, string | undefined>
  title: string
  body: string
}) {
  const choice = singleDetachmentDefault(access)
  if (choice.kind === 'sole') {
    redirect(portalScopeHref(path, params, { ...params, det: choice.detId }))
  }
  if (choice.kind === 'choose') {
    const nameById = new Map(access.detachments.map((d) => [d.id, d.name]))
    const options = choice.detIds
      .map((id) => ({ id, name: nameById.get(id) ?? 'Detachment' }))
      .sort((a, b) => a.name.localeCompare(b.name))
    return (
      <EmptyState title={title} body="Which detachment?">
        <ul className="flex flex-wrap justify-center gap-2">
          {options.map((d) => (
            <li key={d.id}>
              <Link
                href={portalScopeHref(path, params, { ...params, det: d.id })}
                className={`inline-flex items-center rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-sm font-medium text-blue-700 hover:bg-blue-100 ${TAP_ALWAYS}`}
              >
                {d.name}
              </Link>
            </li>
          ))}
        </ul>
      </EmptyState>
    )
  }
  return <EmptyState title={title} body={body} />
}
