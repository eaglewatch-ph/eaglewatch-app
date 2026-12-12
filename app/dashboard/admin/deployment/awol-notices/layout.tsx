import { requireAdminSection } from '@/lib/admin-rbac/require'
import AwolNoticesTabBar from '@/components/nav/AwolNoticesTabBar'
import { sectionTitle } from '@/lib/tab-title'
import { createClient } from '@/lib/supabase/server'
import { getAwolTabCounts } from '@/lib/awol/tab-counts'

export const metadata = { title: sectionTitle('AWOL Notices') }


export default async function Layout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('deployment')
  // Two head-only COUNT queries. They run on every tab in the section, which
  // is the point — the badge is how you see the Review backlog while standing
  // on Resolved.
  const sb: any = await createClient()
  const counts = await getAwolTabCounts(sb)
  return (
    <>
      <AwolNoticesTabBar counts={counts} />
      {children}
    </>
  )
}
