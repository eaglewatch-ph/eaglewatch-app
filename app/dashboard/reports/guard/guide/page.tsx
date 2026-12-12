// app/dashboard/reports/guard/guide/page.tsx
//
// Guard Guide home: one card per section the viewer may read, grouped by audience, with topic search. The admin
// section gate runs FIRST (before any other read); then the role + release
// switch gate (canReachGuide). A viewer who is not allowed gets notFound(), the
// same answer as a page that does not exist.
//
// `?audience=guard` is an ADMIN-ONLY preview ("view as guard"): it narrows the list to the guard
// sections and is carried on every link. Anyone else's param is ignored. It is read after the gates.
//
// An SIC (Supervisor Reliever / Assistant Detachment Commander ...) who signs in with only the guard role gets the
// supervisor view from their OWN employee row's position (loadViewerSupervisorPosition); the roles stay the gate.
//
// The search text of each section is built here, from the sections THIS viewer may read, and handed to the
// client as plain strings: a guard's page never carries supervisor text. The same goes for the template titles
// ("Message templates only") and the "What changed" lines, which are filtered for the resolved audience.
//
// An open is counted (guard_page_views, "online opens") for non-admin viewers only, never under the preview,
// and only after the gates passed; the write runs after the response.
import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { isAdminRole } from '@/lib/roles'
import { isGuardGuideEnabled } from '@/lib/guard-guide/enabled'
import { GUIDE_BREADCRUMB_SEGMENT, canReachGuide, guideTitle, previewQuery, resolveGuideAudience } from '@/lib/guard-guide/audience'
import { CONTACTS } from '@/lib/guard-guide/contacts'
import { getLatestGuideChange, getSections } from '@/lib/guard-guide/guard-guide'
import { GUIDE_VERSION } from '@/lib/guard-guide/version'
import { loadViewerSupervisorPosition } from '@/lib/guard-guide/profile'
import { isWithinChangesWindow } from '@/lib/guard-guide/changes'
import { recordGuideOpen } from '@/lib/guard-guide/record-open'
import { sectionSearchText, templateTitles } from '@/lib/guard-guide/search'
import { GUARD_GUIDE_PAGE_KEY } from '@/lib/page-views'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { PhtDate } from '@/components/datetime/PhtDate'
import { GuideAdminBar } from '@/components/guard-guide/GuideAdminBar'
import { GuideChanges } from '@/components/guard-guide/GuideChanges'
import { GuideContactsButton } from '@/components/guard-guide/GuideContactsButton'
import { GuideIndex } from '@/components/guard-guide/GuideIndex'
import { GuideSavedLine } from '@/components/guard-guide/GuideSavedLine'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'

// Static on purpose: the heading and breadcrumb follow the audience, but the audience of a guard-role SIC needs their own
// employee row (loadViewerSupervisorPosition), an uncached read a generateMetadata would repeat.
export const metadata = { title: 'Guard Guide' }

export const dynamic = 'force-dynamic'

export default async function GuardGuideHomePage({
  searchParams,
}: { searchParams: Promise<{ audience?: string | string[] }> }) {
  // Roles come from the gate's own AdminAccess (a non-active profile has none), not a second read without that filter.
  const { roles, userId } = await requireSectionViewPage('reports-guard')
  const guideEnabled = isGuardGuideEnabled()
  if (!canReachGuide(roles, guideEnabled)) notFound()

  const { audience: requested } = await searchParams
  // A guard-role account whose own employee row is a supervisor position (an SIC) reads the supervisor topics too.
  const supervisorPosition = await loadViewerSupervisorPosition(await createClient(), userId, roles)
  const { audience, previewGuard } = resolveGuideAudience(roles, requested, supervisorPosition)
  const items = getSections(audience).map((s) => ({
    id: s.id,
    audience: s.audience,
    title: s.title,
    summary: s.summary,
    icon: s.icon,
    text: sectionSearchText(s, { roles, previewGuard, supervisorPosition }, CONTACTS),
    templates: templateTitles(s),
  }))
  await recordGuideOpen({ roles, previewGuard, userId, pageKey: GUARD_GUIDE_PAGE_KEY })

  const query = previewQuery(previewGuard)
  // The note shows only while the server's PHT day is within 14 days of the version date, and only if the newest
  // entry has a line for this audience.
  const change = getLatestGuideChange(audience)
  const showChanges = change !== null && isWithinChangesWindow(change.version, getRequestTodayPHT())

  return (
    <div className="w-full max-w-6xl space-y-5 px-4 py-4 pb-24 sm:px-6 sm:py-6 md:pb-8">
      <BreadcrumbName value={GUIDE_BREADCRUMB_SEGMENT} label={guideTitle(audience)} />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h1 className="text-2xl font-bold text-gray-900">{guideTitle(audience)}</h1>
          <p className="text-base text-gray-600">The rules, the steps, and ready-to-send text formats for your duty.</p>
          <p className="text-xs text-gray-500">
            Last updated <PhtDate ymd={GUIDE_VERSION} />
          </p>
          {guideEnabled && !previewGuard && <GuideSavedLine />}
        </div>
        {items.some((i) => i.id === 'contacts') && (
          <GuideContactsButton href={`/dashboard/reports/guard/guide/contacts${query}`} />
        )}
      </div>
      {showChanges && change && <GuideChanges items={change.items} query={query} />}
      {isAdminRole(roles) && <GuideAdminBar previewGuard={previewGuard} guideEnabled={guideEnabled} />}
      <GuideIndex items={items} query={query} />
    </div>
  )
}
