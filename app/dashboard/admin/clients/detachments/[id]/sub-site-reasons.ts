// Why a site is (not) in the "Add sub-detachments" picker. Pure: the search action in sub-detachment-actions.ts reads
// the facts, this decides the one sentence. The rules are the DB trigger's (trg_detachments_pool_integrity,
// POOL_COPY in lib/detachments/pool-copy.ts) plus the picker's own live filter (sub-candidates.ts) - nothing new.
// Kept apart from sub-candidates.ts, which is server-only, so the panel's tests and the action can both import it.

export type SiteFacts = {
  id: string
  name: string
  status: string
  end_date: string | null
  is_main_office: boolean
  client_id: string | null
  client_name: string | null
  area: string | null
  parent_detachment_id: string | null
  /** Name of `parent_detachment_id`'s row, when it is set and readable. */
  parent_name: string | null
  /** The site is itself a main (some other detachment points at it). */
  has_subs: boolean
}

export type MainFacts = {
  id: string; name: string; client_id: string | null; client_name: string | null; area: string | null
  status: string; end_date: string | null
}

export type SiteVerdict =
  | { kind: 'listed'; text: string; href: null; linkLabel: null }
  /** `href` is the page holding the blocking setting (the site's own page, or the other main's). */
  | { kind: 'blocked'; text: string; href: string | null; linkLabel: string | null }

export const SITE_PAGE = (id: string): string => `/dashboard/admin/clients/detachments/${id}`

const LISTED_TEXT = "It's in the list above."

function pooledFirstStep(site: SiteFacts, field: 'client' | 'area'): string {
  if (site.parent_detachment_id) return `it is a sub-detachment of ${site.parent_name ?? 'another main detachment'}, so unlink it there first, then change its ${field}.`
  if (site.has_subs) return `it has sub-detachments of its own, so unlink those first, then change its ${field}.`
  return `change its ${field} first.`
}

/**
 * One reason per site, checked in this order: closed/ended, main office, this main itself, already a sub of this main,
 * this main closed, different client,
 * different area, already has sub-sites, already a sub of another main. No reason = it is a candidate.
 * `today` is the server's request day (never read a clock here); a detachment is live like the trigger's v_new_live:
 * not terminated and no end date in the past.
 */
export function explainSubSite(site: SiteFacts, main: MainFacts, today: string): SiteVerdict {
  const own = SITE_PAGE(site.id)
  const blocked = (text: string, href: string | null, linkLabel: string | null = href ? `Open ${site.name}` : null): SiteVerdict =>
    ({ kind: 'blocked', text, href, linkLabel })
  // The trigger refuses a client/area change on a site that is a sub (to differ from its main) or has subs, so the first
  // step there is the unlink, on the pool's page.
  const pooledLink = (): [string, string | null] =>
    site.parent_detachment_id
      ? [SITE_PAGE(site.parent_detachment_id), `Open ${site.parent_name ?? 'the main detachment'}`]
      : [own, `Open ${site.name}`]

  if (site.status === 'terminated' || (site.end_date !== null && site.end_date < today)) {
    return blocked(`${site.name} is closed or has ended, so it can't be added.`, own)
  }
  if (site.is_main_office) {
    return blocked(`${site.name} is the Eaglewatch main office, which can't be part of a main/sub group.`, null)
  }
  if (site.id === main.id) {
    return blocked(`That's this detachment (${main.name}) — it can't be its own sub-detachment.`, null)
  }
  // A current member of this main is by design not in the checklist: say it is already here, never "unlink it".
  if (site.parent_detachment_id === main.id) {
    return blocked(`${site.name} is already a sub-detachment of this detachment (${main.name}).`, null)
  }
  // The trigger needs a live main for a live sub; the picker doesn't hide that, so say it before blaming the site.
  if (main.status === 'terminated' || (main.end_date !== null && main.end_date < today)) {
    return blocked(`${main.name} is closed or has ended, so no site can be added under it — reactivate it first.`, SITE_PAGE(main.id), `Open ${main.name}`)
  }
  // The picker offers nothing for a main with no client or area, so say that instead of blaming the other site.
  if (!main.client_id) return blocked(`${main.name} has no client yet — set its client first.`, SITE_PAGE(main.id), `Open ${main.name}`)
  if (!main.area) return blocked(`${main.name} has no area yet — set its area first.`, SITE_PAGE(main.id), `Open ${main.name}`)
  if (site.client_id !== main.client_id) {
    const theirs = site.client_name ? `client ${site.client_name}` : 'no client'
    return blocked(`${site.name} is under ${theirs}, not ${main.client_name ?? 'this detachment’s client'} — ${pooledFirstStep(site, 'client')}`, ...pooledLink())
  }
  if (site.area !== main.area) {
    const theirs = site.area ? `area ${site.area}` : 'no area'
    return blocked(`${site.name} is in ${theirs}, not ${main.area} — ${pooledFirstStep(site, 'area')}`, ...pooledLink())
  }
  if (site.has_subs) {
    return blocked(`${site.name} already has sub-detachments of its own, so it can't become one — unlink those first.`, own)
  }
  if (site.parent_detachment_id) {
    return blocked(
      `${site.name} is already a sub-detachment of ${site.parent_name ?? 'another main detachment'} — unlink it there first.`,
      SITE_PAGE(site.parent_detachment_id),
      `Open ${site.parent_name ?? 'the main detachment'}`,
    )
  }
  return { kind: 'listed', text: LISTED_TEXT, href: null, linkLabel: null }
}
