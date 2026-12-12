// app/dashboard/reports/guard/guide/[sectionId]/page.tsx
//
// One Guard Guide section. Gate order: admin section gate FIRST, then the role +
// release switch gate, then the lookup in the sections THIS viewer may read. A
// supervisor-only section id looked up by a guard misses and gets notFound(), the
// same answer as a bogus id, so a guard cannot tell the two apart.
//
// Metadata is static on purpose: a generateMetadata built from the section would
// put a supervisor-only title in the <title> of a page that 404s for a guard.
//
// `?audience=guard` (admin-only preview, see the home page) narrows the lookup to the guard sections, so a
// supervisor section under it is a 404, and the Back link carries it. Anyone else's param is ignored.
//
// Wide screens (xl) get a topic list beside the article; every size gets Previous / Next at the end.
//
// Counting: a non-admin open is recorded once per day per topic ("online opens"), never under the preview, and
// only after the lookup above succeeded; see lib/guard-guide/record-open.ts.
//
// The viewer's own position is read once (an SIC with only the guard role gets the supervisor topics); the profile
// (own name, detachment, supervisor) is read only for sections that
// contain a template card; every other section gets an empty one.
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { getMyEmployeeId } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { isGuardGuideEnabled } from '@/lib/guard-guide/enabled'
import { GUIDE_BREADCRUMB_SEGMENT, canReachGuide, guideTitle, previewQuery, resolveGuideAudience } from '@/lib/guard-guide/audience'
import { CONTACTS } from '@/lib/guard-guide/contacts'
import { getSections } from '@/lib/guard-guide/guard-guide'
import { GUIDE_VERSION } from '@/lib/guard-guide/version'
import { loadGuardProfile, loadViewerSupervisorPosition } from '@/lib/guard-guide/profile'
import type { GuardProfile } from '@/lib/guard-guide/template-engine'
import { recordGuideOpen } from '@/lib/guard-guide/record-open'
import { guardGuideTopicPageKey } from '@/lib/page-views'
import { GuideBlocks } from '@/components/guard-guide/GuideBlocks'
import { GuideContactsButton } from '@/components/guard-guide/GuideContactsButton'
import { GuideIcon } from '@/components/guard-guide/icons'
import { GuidePrevNext, GuideTopicNav } from '@/components/guard-guide/GuideTopicNav'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export const metadata = { title: 'Guard Guide' }

export const dynamic = 'force-dynamic'

export default async function GuardGuideSectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ sectionId: string }>
  searchParams: Promise<{ audience?: string | string[] }>
}) {
  // Roles come from the gate's own AdminAccess (a non-active profile has none), not a second read without that filter.
  const { roles, userId } = await requireSectionViewPage('reports-guard')
  if (!canReachGuide(roles, isGuardGuideEnabled())) notFound()

  const [{ sectionId }, { audience: requested }] = await Promise.all([params, searchParams])
  // An SIC who signs in with only the guard role reads the supervisor topics: from their OWN employee row's position.
  const supabase = await createClient()
  const supervisorPosition = await loadViewerSupervisorPosition(supabase, userId, roles)
  const { audience, previewGuard } = resolveGuideAudience(roles, requested, supervisorPosition)
  const topics = getSections(audience)
  const section = topics.find((s) => s.id === sectionId)
  if (!section) notFound()
  await recordGuideOpen({ roles, previewGuard, userId, pageKey: guardGuideTopicPageKey(section.id) })

  let profile: GuardProfile = {}
  if (section.blocks.some((b) => b.type === 'template')) {
    profile = await loadGuardProfile(supabase, await getMyEmployeeId())
  }
  const query = previewQuery(previewGuard)

  return (
    <div className="w-full max-w-6xl px-4 py-4 pb-24 sm:px-6 sm:py-6 md:pb-8 xl:flex xl:items-start xl:gap-10">
      <BreadcrumbName value={GUIDE_BREADCRUMB_SEGMENT} label={guideTitle(audience)} />
      <BreadcrumbName value={section.id} label={section.title} />
      <article className="min-w-0 max-w-3xl flex-1 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link
            href={`/dashboard/reports/guard/guide${query}`}
            className={`inline-flex items-center text-sm font-medium text-blue-600 hover:text-blue-800 ${TAP_ALWAYS}`}
          >
            ← All topics
          </Link>
          {section.id !== 'contacts' && topics.some((t) => t.id === 'contacts') && (
            <GuideContactsButton href={`/dashboard/reports/guard/guide/contacts${query}`} />
          )}
        </div>
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-700">
            <GuideIcon name={section.icon} className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <h1 className="text-2xl font-bold text-gray-900">{section.title}</h1>
            <p className="text-base text-gray-600">{section.summary}</p>
          </div>
        </div>
        <GuideBlocks
          sectionId={section.id}
          blocks={section.blocks}
          profile={profile}
          viewer={{ roles, previewGuard, supervisorPosition }}
          viewerId={userId}
          guideVersion={GUIDE_VERSION}
          topicIds={topics.map((t) => t.id)}
          directory={CONTACTS}
        />
        <GuidePrevNext topics={topics} currentId={section.id} query={query} />
      </article>
      <GuideTopicNav topics={topics} currentId={section.id} query={query} />
    </div>
  )
}
