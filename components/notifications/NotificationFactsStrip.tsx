'use client'
import Link from 'next/link'
import type { NotificationFacts } from '@/lib/notifications/facts'

export function NotificationFactsStrip({ facts }: { facts?: NotificationFacts }) {
  if (!facts) return null
  const F = ({ k, v, href, warn }: { k: string; v: React.ReactNode; href?: string; warn?: boolean }) => {
    const inner = (
      <>
        <span className="text-[10px] uppercase tracking-wide text-muted-foreground font-semibold">{k}</span>
        <span className={`font-bold ${warn ? 'text-amber-600 dark:text-amber-400' : ''}`}>{v}</span>
      </>
    )
    const cls = 'inline-flex items-center gap-1.5 text-[11.5px] rounded-md border bg-muted/60 px-2 py-0.5'
    return href ? <Link href={href} className={cls + ' hover:bg-muted'}>{inner}</Link> : <span className={cls}>{inner}</span>
  }
  const c = facts.coverage
  return (
    <div className="flex flex-wrap gap-1.5 mt-2">
      {facts.detachmentName && <F k="Detachment" v={facts.detachmentName}
        href={facts.detachmentId ? `/dashboard/admin/clients/detachments/${facts.detachmentId}` : undefined} />}
      {facts.supervisorName && <F k="Supervisor" v={facts.supervisorName} />}
      {facts.guardName && <F k="Guard" v={facts.guardName}
        href={facts.guardId ? `/dashboard/admin/human-resources/employees/${facts.guardId}` : undefined} />}
      {facts.dateStart && <F k="Dates" v={`${facts.dateStart}${facts.dateEnd ? ` → ${facts.dateEnd}` : ''}${facts.lengthDays ? ` (${facts.lengthDays}d)` : ''}`} />}
      {facts.priorStatus && <F k="Prior status" v={facts.priorStatus} />}
      {facts.originDetachment && <F k="Transfer" v={`${facts.originDetachment} → ${facts.destinationDetachment ?? ''}`} />}
      {facts.effectiveDate && <F k="Effective" v={facts.effectiveDate} />}
      {facts.relieverName && <F k="Reliever" v={`${facts.relieverName}${facts.relieverHomeDetachment ? ` (${facts.relieverHomeDetachment})` : ''}`} />}
      {c?.onDayOff != null && <F k="On day-off" v={`${c.onDayOff}${c.dayOffAllowed != null ? ` / ${c.dayOffAllowed}` : ''}`} warn={c.dayOffAllowed != null && c.onDayOff > c.dayOffAllowed} />}
      {c?.unmannedPosts != null && <F k="Unmanned" v={c.unmannedPosts} warn={c.unmannedPosts > 0} />}
      {(c?.mdbddoRequired != null) && <F k="MDBDDO" v={`${c.mdbddoRequired} req · ${c.mdbddoPresent ?? '—'} present`} />}
      {facts.iasCaseNo && <F k="Case" v={facts.iasCaseNo} />}
      {facts.offense && <F k="Offense" v={facts.offense} />}
    </div>
  )
}
